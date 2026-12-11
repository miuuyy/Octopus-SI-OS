use super::job::{checked, owned, ProcessJob};
use super::LaunchPolicy;
use std::ffi::{OsStr, OsString};
use std::io;
use std::mem::size_of;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, OwnedHandle};
use std::path::Path;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{
    DuplicateHandle, DUPLICATE_SAME_ACCESS, HANDLE, WAIT_OBJECT_0,
};
use windows_sys::Win32::Security::Isolation::{
    CreateAppContainerProfile, DeleteAppContainerProfile,
};
use windows_sys::Win32::Security::*;
use windows_sys::Win32::System::Console::{
    GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
};
use windows_sys::Win32::System::SystemServices::SE_GROUP_ENABLED;
use windows_sys::Win32::System::Threading::*;
use windows_sys::Win32::System::WindowsProgramming::{
    PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT, PROCESS_CREATION_CHILD_PROCESS_RESTRICTED,
};

pub struct Profile {
    name: Vec<u16>,
    sid: PSID,
    capabilities: Vec<Capability>,
    live: bool,
}

struct Capability(Box<[u32; SECURITY_MAX_SID_SIZE as usize / 4]>);

impl Capability {
    fn new(kind: WELL_KNOWN_SID_TYPE) -> Result<Self, String> {
        let mut value = Self(Box::new([0; SECURITY_MAX_SID_SIZE as usize / 4]));
        let mut size = SECURITY_MAX_SID_SIZE;
        checked(unsafe {
            CreateWellKnownSid(kind, null_mut(), value.0.as_mut_ptr().cast(), &mut size)
        })
        .map_err(|err| format!("cannot create Windows capability SID: {err}"))?;
        Ok(value)
    }

    fn enabled(&self) -> SID_AND_ATTRIBUTES {
        SID_AND_ATTRIBUTES {
            Sid: self.0.as_ptr().cast_mut().cast(),
            Attributes: SE_GROUP_ENABLED as u32,
        }
    }
}

impl Profile {
    pub fn new(network: bool) -> Result<Self, String> {
        let capabilities = if network {
            vec![
                Capability::new(WinCapabilityInternetClientSid)?,
                Capability::new(WinCapabilityInternetClientServerSid)?,
                Capability::new(WinCapabilityPrivateNetworkClientServerSid)?,
            ]
        } else {
            vec![]
        };
        let caps: Vec<_> = capabilities.iter().map(Capability::enabled).collect();
        let name: Vec<_> = format!("Octopus.{}", uuid::Uuid::new_v4().simple())
            .encode_utf16()
            .chain([0])
            .collect();
        let mut sid: PSID = null_mut();
        let status = unsafe {
            CreateAppContainerProfile(
                name.as_ptr(),
                name.as_ptr(),
                name.as_ptr(),
                if caps.is_empty() {
                    null()
                } else {
                    caps.as_ptr()
                },
                caps.len() as u32,
                &mut sid,
            )
        };
        if status < 0 || sid.is_null() {
            return Err(format!(
                "cannot create Windows AppContainer profile ({status:#x})"
            ));
        }
        Ok(Self {
            name,
            sid,
            capabilities,
            live: true,
        })
    }

    pub fn sid(&self) -> PSID {
        self.sid
    }

    pub fn remove(mut self) -> Result<(), String> {
        self.delete()
    }

    fn delete(&mut self) -> Result<(), String> {
        if self.live {
            let status = unsafe { DeleteAppContainerProfile(self.name.as_ptr()) };
            if status < 0 {
                return Err(format!(
                    "cannot remove Windows AppContainer profile ({status:#x})"
                ));
            }
            self.live = false;
        }
        Ok(())
    }

    pub fn launch(
        &self,
        program: &Path,
        args: impl Iterator<Item = OsString>,
        policy: &LaunchPolicy,
        verify: super::delegation::Verify,
        access: &super::access::Access,
    ) -> Result<u32, String> {
        let line = command_line(program, args)?;
        self.spawn(program, line, policy, verify, access)
            .map_err(|e| {
                format!(
                    "cannot run '{}' inside Windows AppContainer: {e}",
                    program.display()
                )
            })
    }

    fn spawn(
        &self,
        program: &Path,
        mut command: Vec<u16>,
        policy: &LaunchPolicy,
        verify: super::delegation::Verify,
        access: &super::access::Access,
    ) -> io::Result<u32> {
        let mut caps: Vec<_> = self.capabilities.iter().map(Capability::enabled).collect();
        let security = SECURITY_CAPABILITIES {
            AppContainerSid: self.sid,
            Capabilities: if caps.is_empty() {
                null_mut()
            } else {
                caps.as_mut_ptr()
            },
            CapabilityCount: caps.len() as u32,
            Reserved: 0,
        };
        let program_wide: Vec<_> = program.as_os_str().encode_wide().chain([0]).collect();
        let stdin = inherit_stdio(STD_INPUT_HANDLE)?;
        let stdout = inherit_stdio(STD_OUTPUT_HANDLE)?;
        let stderr = inherit_stdio(STD_ERROR_HANDLE)?;
        let mut handles = vec![
            stdin.as_raw_handle(),
            stdout.as_raw_handle(),
            stderr.as_raw_handle(),
        ];
        let broker = super::broker::Endpoint::create()?;
        broker.inherit(&mut handles);
        let publications = if policy.publications.is_empty() {
            None
        } else {
            let endpoint = octopus_file_storage::windows::publication::Endpoint::new(
                policy.publications.clone(),
            )?;
            endpoint.inherit(&mut handles)?;
            Some(endpoint)
        };
        let deny_children = !policy.delegate
            && !policy.application_launch
            && policy
                .execute
                .iter()
                .chain(&policy.execute_exact)
                .all(|path| {
                    path == program
                        || !path
                            .extension()
                            .is_some_and(|e| e.eq_ignore_ascii_case("exe"))
                            && !path.is_dir()
                });
        let child = PROCESS_CREATION_CHILD_PROCESS_RESTRICTED;
        let opt_out = PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT;
        let mut attributes = Attributes::new(if deny_children { 4 } else { 3 })?;
        attributes.set(PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &security)?;
        attributes.set(
            PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY,
            &opt_out,
        )?;
        checked(unsafe {
            UpdateProcThreadAttribute(
                attributes.ptr(),
                0,
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                handles.as_ptr().cast(),
                std::mem::size_of_val(handles.as_slice()),
                null_mut(),
                null(),
            )
        })?;
        if deny_children {
            attributes.set(PROC_THREAD_ATTRIBUTE_CHILD_PROCESS_POLICY, &child)?;
        }
        let mut startup = STARTUPINFOEXW::default();
        startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdInput = handles[0];
        startup.StartupInfo.hStdOutput = handles[1];
        startup.StartupInfo.hStdError = handles[2];
        startup.lpAttributeList = attributes.ptr();
        let job = if policy.delegate {
            ProcessJob::new_allow_breakaway()?
        } else {
            ProcessJob::new()?
        };
        let mut info = PROCESS_INFORMATION::default();
        checked(unsafe {
            CreateProcessW(
                program_wide.as_ptr(),
                command.as_mut_ptr(),
                null(),
                null(),
                1,
                EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW | CREATE_SUSPENDED,
                null(),
                null(),
                &startup.StartupInfo,
                &mut info,
            )
        })?;
        drop((stdin, stdout, stderr));
        let process = owned(info.hProcess)?;
        let thread = owned(info.hThread)?;
        if let Err(error) = job.assign(&process) {
            unsafe { TerminateProcess(process.as_raw_handle(), 1) };
            return Err(error);
        }
        access.verify_existing_access(&process)?;
        let delegation = if policy.delegate && policy.owner_sid.is_none() {
            Some(super::delegation::Host::new(
                policy,
                &job,
                self.sid(),
                verify,
            )?)
        } else {
            None
        };
        if let Some(endpoint) = publications {
            endpoint.start()?;
        }
        broker.start(&process, policy, delegation)?;
        if unsafe { ResumeThread(thread.as_raw_handle()) } != 1 {
            return Err(io::Error::other(
                "Windows process refused to resume within its job",
            ));
        }
        drop(thread);
        if unsafe { WaitForSingleObject(process.as_raw_handle(), INFINITE) } != WAIT_OBJECT_0 {
            return Err(io::Error::last_os_error());
        }
        let mut status = 0;
        checked(unsafe { GetExitCodeProcess(process.as_raw_handle(), &mut status) })?;
        if job.active_processes()? != 0 {
            job.terminate(1)?;
            while job.active_processes()? != 0 {
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
        }
        Ok(status)
    }
}

impl Drop for Profile {
    fn drop(&mut self) {
        if let Err(err) = self.delete() {
            eprintln!("Windows process authority: {err}");
        }
        unsafe { FreeSid(self.sid) };
    }
}

fn inherit_stdio(id: u32) -> io::Result<OwnedHandle> {
    let process = unsafe { GetCurrentProcess() };
    let mut result: HANDLE = null_mut();
    checked(unsafe {
        DuplicateHandle(
            process,
            GetStdHandle(id),
            process,
            &mut result,
            0,
            1,
            DUPLICATE_SAME_ACCESS,
        )
    })?;
    owned(result)
}

struct Attributes(Vec<usize>);

impl Attributes {
    fn new(count: u32) -> io::Result<Self> {
        let mut bytes = 0;
        unsafe { InitializeProcThreadAttributeList(null_mut(), count, 0, &mut bytes) };
        if bytes == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut words = vec![0usize; bytes.div_ceil(size_of::<usize>())];
        checked(unsafe {
            InitializeProcThreadAttributeList(words.as_mut_ptr().cast(), count, 0, &mut bytes)
        })?;
        Ok(Self(words))
    }

    fn ptr(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.0.as_mut_ptr().cast()
    }

    fn set<T>(&mut self, key: u32, value: &T) -> io::Result<()> {
        checked(unsafe {
            UpdateProcThreadAttribute(
                self.ptr(),
                0,
                key as usize,
                std::ptr::from_ref(value).cast(),
                size_of::<T>(),
                null_mut(),
                null(),
            )
        })
    }
}

impl Drop for Attributes {
    fn drop(&mut self) {
        unsafe { DeleteProcThreadAttributeList(self.ptr()) };
    }
}

fn command_line(program: &Path, args: impl Iterator<Item = OsString>) -> Result<Vec<u16>, String> {
    const QUOTE: u16 = b'"' as u16;
    const SLASH: u16 = 92;
    fn quoted(text: &OsStr, line: &mut Vec<u16>) {
        line.push(QUOTE);
        let mut slashes = 0;
        for unit in text.encode_wide() {
            if unit == SLASH {
                slashes += 1;
            } else {
                let prefix = if unit == QUOTE {
                    slashes * 2 + 1
                } else {
                    slashes
                };
                line.extend(std::iter::repeat_n(SLASH, prefix));
                line.push(unit);
                slashes = 0;
            }
        }
        line.extend(std::iter::repeat_n(SLASH, slashes * 2));
        line.push(QUOTE);
    }

    let mut output = Vec::new();
    quoted(program.as_os_str(), &mut output);
    for argument in args {
        output.push(b' ' as u16);
        quoted(&argument, &mut output);
    }
    if output.contains(&0) || output.len() >= 32767 {
        return Err("malformed or oversized Windows command line".into());
    }
    output.push(0);
    Ok(output)
}
