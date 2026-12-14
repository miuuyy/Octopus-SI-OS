use std::io;
use std::mem::size_of;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{
    GetLastError, SetLastError, ERROR_ALREADY_EXISTS, ERROR_FILE_NOT_FOUND, HANDLE,
    INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32,
};
use windows_sys::Win32::System::JobObjects::*;
use windows_sys::Win32::System::SystemServices::JOB_OBJECT_QUERY;
use windows_sys::Win32::System::Threading::{
    GetProcessId, GetProcessIdOfThread, OpenThread, ResumeThread, TerminateProcess,
    THREAD_QUERY_LIMITED_INFORMATION, THREAD_SUSPEND_RESUME,
};

#[derive(Debug)]
pub struct ProcessJob(pub(super) OwnedHandle);

pub struct ProcessStop(OwnedHandle);

impl ProcessStop {
    const VARIABLE: &'static str = "OCTOPUS_WINDOWS_LAUNCH_STOP";

    fn name(id: uuid::Uuid) -> Vec<u16> {
        format!(r"Local\Octopus.Launch.Stop.{id}").encode_utf16().chain([0]).collect()
    }

    pub fn prepare(command: &mut std::process::Command) -> io::Result<Option<Self>> {
        use windows_sys::Win32::System::Threading::CreateEventW;
        command.env_remove(Self::VARIABLE);
        if std::path::Path::new(command.get_program()).file_name()
            != Some(std::ffi::OsStr::new(super::AUTHORITY_BINARY))
        {
            return Ok(None);
        }
        let security = octopus_file_storage::windows::PrivateSecurity::new()?;
        let id = uuid::Uuid::new_v4();
        let name = Self::name(id);
        let (raw, error) = unsafe {
            SetLastError(0);
            let handle = CreateEventW(security.attributes(), 1, 0, name.as_ptr());
            (handle, GetLastError())
        };
        let handle = owned(raw)?;
        if error == ERROR_ALREADY_EXISTS {
            return Err(io::ErrorKind::AlreadyExists.into());
        }
        command.env(Self::VARIABLE, id.to_string());
        Ok(Some(Self(handle)))
    }

    pub fn request(&self) -> io::Result<()> {
        use windows_sys::Win32::System::Threading::SetEvent;
        checked(unsafe { SetEvent(self.0.as_raw_handle()) })
    }

    pub(super) fn take() -> io::Result<Option<Self>> {
        use windows_sys::Win32::Storage::FileSystem::SYNCHRONIZE;
        use windows_sys::Win32::System::Threading::OpenEventW;
        let Some(value) = std::env::var_os(Self::VARIABLE) else {
            return Ok(None);
        };
        std::env::remove_var(Self::VARIABLE);
        let id = value.to_str().and_then(|s| uuid::Uuid::parse_str(s).ok())
            .ok_or(io::ErrorKind::InvalidInput)?;
        let name = Self::name(id);
        owned(unsafe { OpenEventW(SYNCHRONIZE, 0, name.as_ptr()) }).map(Self).map(Some)
    }

    pub(super) fn wait(&self, process: &OwnedHandle) -> io::Result<bool> {
        use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
        use windows_sys::Win32::System::Threading::{WaitForMultipleObjects, INFINITE};
        let handles = [process.as_raw_handle(), self.0.as_raw_handle()];
        match unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, INFINITE) } {
            WAIT_OBJECT_0 => Ok(false),
            value if value == WAIT_OBJECT_0 + 1 => Ok(true),
            _ => Err(io::Error::last_os_error()),
        }
    }
}

pub(super) fn owned(handle: HANDLE) -> io::Result<OwnedHandle> {
    if handle.is_null() || handle == INVALID_HANDLE_VALUE {
        Err(io::Error::last_os_error())
    } else {
        Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
    }
}

pub(super) fn checked(ok: i32) -> io::Result<()> {
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

impl ProcessJob {
    pub fn new() -> io::Result<Self> {
        Self::create(None, 0)
    }

    pub fn new_allow_breakaway() -> io::Result<Self> {
        Self::create(None, JOB_OBJECT_LIMIT_BREAKAWAY_OK)
    }

    fn name(name: &str) -> io::Result<Vec<u16>> {
        if !name
            .strip_prefix("Local\\")
            .is_some_and(|suffix| !suffix.is_empty() && !suffix.contains(['\0', '\\']))
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid local process job name",
            ));
        }
        Ok(name.encode_utf16().chain([0]).collect())
    }

    pub fn new_named(name: &str, allow_breakaway: bool) -> io::Result<Self> {
        let name = Self::name(name)?;
        Self::create(
            Some(&name),
            if allow_breakaway {
                JOB_OBJECT_LIMIT_BREAKAWAY_OK
            } else {
                0
            },
        )
    }

    pub fn exists(name: &str) -> io::Result<bool> {
        let name = Self::name(name)?;
        match owned(unsafe { OpenJobObjectW(JOB_OBJECT_QUERY, 0, name.as_ptr()) }) {
            Ok(_) => Ok(true),
            Err(error) if error.raw_os_error() == Some(ERROR_FILE_NOT_FOUND as i32) => Ok(false),
            Err(error) => Err(error),
        }
    }

    fn create(name: Option<&[u16]>, flags: JOB_OBJECT_LIMIT) -> io::Result<Self> {
        let private = name
            .map(|_| octopus_file_storage::windows::PrivateSecurity::new())
            .transpose()?;
        let (raw, status) = unsafe {
            SetLastError(0);
            let handle = CreateJobObjectW(
                private
                    .as_ref()
                    .map_or(null(), |security| security.attributes()),
                name.map_or(null(), |name| name.as_ptr()),
            );
            (handle, GetLastError())
        };
        let job = Self(owned(raw)?);
        if status == ERROR_ALREADY_EXISTS {
            return Err(io::Error::from(io::ErrorKind::AlreadyExists));
        }
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | flags;
        checked(unsafe {
            SetInformationJobObject(
                job.0.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                std::ptr::from_ref(&limits).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        })?;
        Ok(job)
    }

    pub fn assign(&self, child: &impl AsRawHandle) -> io::Result<()> {
        checked(unsafe { AssignProcessToJobObject(self.0.as_raw_handle(), child.as_raw_handle()) })
    }

    pub fn assign_and_resume(&self, child: &impl AsRawHandle) -> io::Result<()> {
        if let Err(error) = self.assign(child).and_then(|_| resume_primary(child)) {
            unsafe { TerminateProcess(child.as_raw_handle(), 1) };
            return Err(error);
        }
        Ok(())
    }

    pub fn terminate(&self, code: u32) -> io::Result<()> {
        checked(unsafe { TerminateJobObject(self.0.as_raw_handle(), code) })
    }

    pub fn active_processes(&self) -> io::Result<u32> {
        let mut info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        checked(unsafe {
            QueryInformationJobObject(
                self.0.as_raw_handle(),
                JobObjectBasicAccountingInformation,
                std::ptr::from_mut(&mut info).cast(),
                size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                null_mut(),
            )
        })?;
        Ok(info.ActiveProcesses)
    }
}

pub(super) fn resume_primary(child: &impl AsRawHandle) -> io::Result<()> {
    let pid = unsafe { GetProcessId(child.as_raw_handle()) };
    if pid == 0 {
        return Err(io::Error::last_os_error());
    }
    let snapshot = owned(unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) })?;
    let mut entry = THREADENTRY32 {
        dwSize: size_of::<THREADENTRY32>() as u32,
        ..Default::default()
    };
    checked(unsafe { Thread32First(snapshot.as_raw_handle(), &mut entry) })?;
    let mut primary = None;
    loop {
        if entry.th32OwnerProcessID == pid {
            if primary.is_some() {
                return Err(io::Error::other(
                    "suspended child does not have one primary thread",
                ));
            }
            let thread = owned(unsafe {
                OpenThread(
                    THREAD_QUERY_LIMITED_INFORMATION | THREAD_SUSPEND_RESUME,
                    0,
                    entry.th32ThreadID,
                )
            })?;
            if unsafe { GetProcessIdOfThread(thread.as_raw_handle()) } != pid {
                return Err(io::Error::other("primary thread changed process identity"));
            }
            primary = Some(thread);
        }
        entry.dwSize = size_of::<THREADENTRY32>() as u32;
        if unsafe { Thread32Next(snapshot.as_raw_handle(), &mut entry) } == 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error()
                != Some(windows_sys::Win32::Foundation::ERROR_NO_MORE_FILES as i32)
            {
                return Err(error);
            }
            break;
        }
    }
    let thread =
        primary.ok_or_else(|| io::Error::other("suspended child has no primary thread"))?;
    match unsafe { ResumeThread(thread.as_raw_handle()) } {
        1 => Ok(()),
        u32::MAX => Err(io::Error::last_os_error()),
        _ => Err(io::Error::other("unexpected initial thread suspend count")),
    }
}
