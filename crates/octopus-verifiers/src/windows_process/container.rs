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
    CreateAppContainerProfile, DeleteAppContainerProfile, DeriveAppContainerSidFromAppContainerName,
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

fn stage(name: &'static str) -> impl FnOnce(io::Error) -> io::Error {
    move |error| io::Error::new(error.kind(), format!("{name}: {error}"))
}

pub struct Profile {
    name: Vec<u16>,
    sid: PSID,
    capabilities: Vec<Capability>,
    live: bool,
}

struct Capability(Box<[u32; SECURITY_MAX_SID_SIZE as usize / 4]>);

impl Capability {
    fn named(capability: &str) -> Result<Self, String> {
        use windows_sys::Win32::Foundation::LocalFree;
        let name: Vec<_> = capability.encode_utf16().chain([0]).collect();
        let mut groups = null_mut();
        let mut group_count = 0;
        let mut sids = null_mut();
        let mut sid_count = 0;
        checked(unsafe {
            DeriveCapabilitySidsFromName(
                name.as_ptr(), &mut groups, &mut group_count, &mut sids, &mut sid_count,
            )
        })
        .map_err(|err| format!("cannot resolve Windows {capability} capability: {err}"))?;
        let mut value = Self(Box::new([0; SECURITY_MAX_SID_SIZE as usize / 4]));
        let result = if sid_count == 1 && !sids.is_null() {
            checked(unsafe { CopySid(SECURITY_MAX_SID_SIZE, value.0.as_mut_ptr().cast(), *sids) })
                .map_err(|err| format!("cannot copy Windows {capability} capability: {err}"))
        } else {
            Err(format!("{capability} did not resolve to one Windows capability"))
        };
        for (array, count) in [(groups, group_count), (sids, sid_count)] {
            if !array.is_null() {
                unsafe {
                    for index in 0..count {
                        LocalFree(*array.add(index as usize));
                    }
                    LocalFree(array.cast());
                }
            }
        }
        result.map(|()| value)
    }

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
    pub(super) fn create(policy: &LaunchPolicy, id: uuid::Uuid) -> Result<Self, String> {
        Self::resolve(policy, id, true)
    }

    pub(super) fn attached(policy: &LaunchPolicy, id: uuid::Uuid) -> Result<Self, String> {
        Self::resolve(policy, id, false)
    }

    fn resolve(policy: &LaunchPolicy, id: uuid::Uuid, create: bool) -> Result<Self, String> {
        if policy.identity_services && (!policy.network || !policy.registry_read) {
            return Err("Windows identity services require network and registry read access".into());
        }
        let mut capabilities = if policy.network {
            vec![
                Capability::new(WinCapabilityInternetClientSid)?,
                Capability::new(WinCapabilityInternetClientServerSid)?,
                Capability::new(WinCapabilityPrivateNetworkClientServerSid)?,
            ]
        } else {
            vec![]
        };
        if policy.registry_read {
            capabilities.push(Capability::named("registryRead")?);
        }
        if policy.identity_services {
            capabilities.push(Capability::named("lpacIdentityServices")?);
        }
        let caps: Vec<_> = capabilities.iter().map(Capability::enabled).collect();
        let name: Vec<_> = format!("Octopus.{}", id.simple())
            .encode_utf16()
            .chain([0])
            .collect();
        let mut sid: PSID = null_mut();
        if !create {
            let status = unsafe { DeriveAppContainerSidFromAppContainerName(name.as_ptr(), &mut sid) };
            if status < 0 || sid.is_null() {
                return Err(format!("cannot resolve delegated Windows AppContainer ({status:#x})"));
            }
            return Ok(Self { name, sid, capabilities, live: false });
        }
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
        let stop = super::ProcessStop::take().map_err(stage("bind launch stop event"))?;
        let program_wide: Vec<_> = program.as_os_str().encode_wide().chain([0]).collect();
        let stdin = inherit_stdio(STD_INPUT_HANDLE).map_err(stage("DuplicateHandle(stdin)"))?;
        let stdout = inherit_stdio(STD_OUTPUT_HANDLE).map_err(stage("DuplicateHandle(stdout)"))?;
        let stderr = inherit_stdio(STD_ERROR_HANDLE).map_err(stage("DuplicateHandle(stderr)"))?;
        let mut handles = vec![
            stdin.as_raw_handle(),
            stdout.as_raw_handle(),
            stderr.as_raw_handle(),
        ];
        let broker =
            super::broker::Endpoint::create().map_err(stage("create local broker pipes"))?;
        broker.inherit(&mut handles);
        let publications = if policy.publications.is_empty() {
            None
        } else {
            let endpoint = octopus_file_storage::windows::publication::Endpoint::new(
                policy.publications.clone(),
            )
            .map_err(stage("bind publication grant"))?;
            endpoint
                .inherit(&mut handles)
                .map_err(stage("inherit publication pipes"))?;
            Some(endpoint)
        };
        let deny_children = !policy.application_launch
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
        let mut attributes = Attributes::new(if deny_children { 4 } else { 3 })
            .map_err(stage("InitializeProcThreadAttributeList"))?;
        attributes
            .set(PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &security)
            .map_err(stage("set AppContainer security capabilities"))?;
        attributes
            .set(
                PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY,
                &opt_out,
            )
            .map_err(stage("set restricted application packages policy"))?;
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
        })
        .map_err(stage("set inherited AppContainer handle list"))?;
        if deny_children {
            attributes
                .set(PROC_THREAD_ATTRIBUTE_CHILD_PROCESS_POLICY, &child)
                .map_err(stage("set child process policy"))?;
        }
        let mut startup = STARTUPINFOEXW::default();
        let mut desktop = super::desktop::PrivateDesktop::for_noninteractive_host(self.sid())?;
        if let Some(isolated) = desktop.as_mut() {
            startup.StartupInfo.lpDesktop = isolated.name();
        }
        let cwd = std::fs::canonicalize(std::env::current_dir()?)
            .map_err(stage("resolve AppContainer working directory"))?;
        let cwd = octopus_file_storage::windows::normalize(&cwd)?;
        let cwd: Vec<u16> = cwd.as_os_str().encode_wide().chain([0]).collect();
        startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdInput = handles[0];
        startup.StartupInfo.hStdOutput = handles[1];
        startup.StartupInfo.hStdError = handles[2];
        startup.lpAttributeList = attributes.ptr();
        let job = if policy.delegate {
            ProcessJob::new_allow_breakaway()
        } else {
            ProcessJob::new()
        }
        .map_err(stage("create AppContainer job"))?;
        let mut info = PROCESS_INFORMATION::default();
        let volumes = access
            .authorized_volumes()
            .map_err(stage("resolve granted AppContainer volumes"))?;
        std::env::set_var(super::LOCAL_VOLUMES, volumes);
        let created = checked(unsafe {
            CreateProcessW(
                program_wide.as_ptr(),
                command.as_mut_ptr(),
                null(),
                null(),
                1,
                EXTENDED_STARTUPINFO_PRESENT | DETACHED_PROCESS | CREATE_SUSPENDED,
                null(),
                cwd.as_ptr(),
                &startup.StartupInfo,
                &mut info,
            )
        });
        std::env::remove_var(super::LOCAL_VOLUMES);
        created.map_err(|error| {
            let present = |name| std::env::var_os(name).is_some_and(|s| !s.is_empty());
            io::Error::new(error.kind(), format!(
                "CreateProcessW failed (SystemRoot present={}, LOCALAPPDATA present={}, inherited handles={}): {error}",
                present("SystemRoot"), present("LOCALAPPDATA"), handles.len()
            ))
        })?;
        drop((stdin, stdout, stderr));
        let process = owned(info.hProcess)?;
        let thread = owned(info.hThread)?;
        if let Err(error) = job.assign(&process) {
            unsafe { TerminateProcess(process.as_raw_handle(), 1) };
            return Err(stage("AssignProcessToJobObject")(error));
        }
        access
            .verify_existing_access(&process)
            .map_err(stage("verify AppContainer file access"))?;
        let delegation = if policy.delegate && policy.owner_sid.is_none() {
            Some(
                super::delegation::Host::new(policy, &job, self.sid(), verify)
                    .map_err(stage("bind delegated executables"))?,
            )
        } else {
            None
        };
        if let Some(endpoint) = publications {
            endpoint
                .start()
                .map_err(stage("start publication broker"))?;
        }
        broker
            .start(&process, policy, delegation.clone())
            .map_err(stage("start local pipe broker"))?;
        let previous = unsafe { ResumeThread(thread.as_raw_handle()) };
        if previous == u32::MAX {
            return Err(stage("ResumeThread")(io::Error::last_os_error()));
        }
        if previous != 1 {
            return Err(io::Error::other(
                "Windows process refused to resume within its job",
            ));
        }
        drop(thread);
        if let Some(stop) = stop {
            if stop.wait(&process).map_err(stage("wait for launch stop"))? {
                job.terminate(1)?;
            }
        }
        if unsafe { WaitForSingleObject(process.as_raw_handle(), INFINITE) } != WAIT_OBJECT_0 {
            return Err(stage("WaitForSingleObject")(io::Error::last_os_error()));
        }
        let mut status = 0;
        checked(unsafe { GetExitCodeProcess(process.as_raw_handle(), &mut status) })
            .map_err(stage("GetExitCodeProcess"))?;
        if job.active_processes()? != 0 {
            job.terminate(1)?;
            while job.active_processes()? != 0 {
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
        }
        if let Some(host) = delegation {
            host.drain()?;
        }
        if matches!(status, 0xc0000008 | 0xc0000142) {
            let reason = if status == 0xc0000008 {
                "STATUS_INVALID_HANDLE"
            } else {
                "STATUS_DLL_INIT_FAILED"
            };
            eprintln!("Windows AppContainer process '{}' exited with {reason} ({status:#x}), private desktop={}, child restriction={deny_children}",program.display(),desktop.is_some());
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
