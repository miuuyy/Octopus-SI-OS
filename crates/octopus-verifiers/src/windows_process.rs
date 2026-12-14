mod broker;
mod delegation;
mod peers;
pub use peers::{bind_private_acl_peers, verify_running_directory, with_running_file};
pub mod pipe;
pub use broker::open_local_pipe;
pub use delegation::{
    delegate, DelegateRequest, DelegatedChild, DelegatedLaunch, DelegatedProcess, Delegation,
};
pub use pipe::LocalPipeMode;
mod access;
mod container;
mod desktop;
mod job;

use octopus_file_storage::windows::LOCAL_VOLUMES;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::ffi::{OsStr, OsString};
use std::os::windows::ffi::OsStringExt;
use std::path::{Component, Path, PathBuf, Prefix};
use windows_sys::Win32::System::SystemInformation::GetSystemWindowsDirectoryW;

pub use job::{ProcessJob, ProcessStop};
pub(crate) const LAUNCHER_ENV: &str = "OCTOPUS_WINDOWS_PROCESS_AUTHORITY";
const AUTHORITY_BINARY: &str = "octopus-windows-process-authority.exe";

pub(crate) fn launcher() -> Result<PathBuf, String> {
    let location = match std::env::var_os(LAUNCHER_ENV) {
        Some(location) => PathBuf::from(location),
        None => std::env::current_exe()
            .map_err(|e| e.to_string())?
            .with_file_name(AUTHORITY_BINARY),
    };
    validate_path(&location)?;
    if location.file_name() != Some(OsStr::new(AUTHORITY_BINARY)) {
        return Err(format!(
            "invalid Windows authority launcher '{}'",
            location.display()
        ));
    }
    octopus_file_storage::windows::open_regular(&location).map_err(|err| {
        format!(
            "Windows process authority '{}' is unavailable: {err}",
            location.display()
        )
    })?;
    Ok(location)
}

fn local_app_data() -> Result<OsString, String> {
    use windows_sys::Win32::System::Com::CoTaskMemFree;
    use windows_sys::Win32::UI::Shell::{FOLDERID_LocalAppData, SHGetKnownFolderPath};
    let mut path = std::ptr::null_mut();
    let result =
        unsafe { SHGetKnownFolderPath(&FOLDERID_LocalAppData, 0, std::ptr::null_mut(), &mut path) };
    if result < 0 || path.is_null() {
        unsafe { CoTaskMemFree(path.cast()) };
        return Err(format!(
            "SHGetKnownFolderPath(LocalAppData) failed for the Windows account ({result:#x})"
        ));
    }
    let mut length = 0;
    while unsafe { *path.add(length) } != 0 {
        length += 1;
    }
    let value = OsString::from_wide(unsafe { std::slice::from_raw_parts(path, length) });
    unsafe { CoTaskMemFree(path.cast()) };
    if !Path::new(&value).is_absolute() {
        return Err("the Windows account has no absolute LOCALAPPDATA directory".into());
    }
    Ok(value)
}

pub fn system_environment() -> Result<BTreeMap<OsString, OsString>, String> {
    let mut buffer = [0u16; 32768];
    let n =
        unsafe { GetSystemWindowsDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) } as usize;
    if n == 0 || n >= buffer.len() {
        return Err(format!(
            "cannot locate Windows directory: {}",
            std::io::Error::last_os_error()
        ));
    }
    let root = OsString::from_wide(&buffer[..n]);
    let mut environment =
        BTreeMap::from([("SystemRoot".into(), root.clone()), ("WINDIR".into(), root)]);
    if !restricted_parent().map_err(|e| format!("cannot query Windows process token: {e}"))? {
        environment.insert("LOCALAPPDATA".into(), local_app_data()?);
    }
    Ok(environment)
}

pub(crate) fn launch_environment(
    mut policy: Option<&mut LaunchPolicy>,
) -> Result<BTreeMap<OsString, OsString>, String> {
    use octopus_file_storage::windows::{bind_publication_lock, bound_publication_lock_path};
    let mut environment = system_environment()?;
    let lock_name = "OCTOPUS_PUBLICATION_LOCK_FILE";
    let handle_error = |err| format!("Windows publication lock is unavailable: {err}");
    if bound_publication_lock_path()
        .map_err(handle_error)?
        .is_none()
    {
        if let Some(lock) = std::env::var_os(lock_name) {
            bind_publication_lock(Path::new(&lock)).map_err(handle_error)?;
        }
    }
    if let Some(lock) = bound_publication_lock_path().map_err(handle_error)? {
        if let Some(policy) = policy.as_mut() {
            policy.read_exact.insert(lock.clone());
        }
        environment.insert(lock_name.into(), lock.into_os_string());
    }
    Ok(environment)
}

pub(crate) fn validate_path(path: &Path) -> Result<(), String> {
    let invalid = || {
        format!(
            "expected a normalized local drive path, got '{}'",
            path.display()
        )
    };
    let mut components = path.components();
    match components.next() {
        Some(Component::Prefix(prefix))
            if matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)) =>
        {
            ()
        }
        _ => return Err(invalid()),
    }
    if components.next() != Some(Component::RootDir) {
        return Err(invalid());
    }
    for component in components {
        let Component::Normal(name) = component else {
            return Err(invalid());
        };
        let value = name.to_str().ok_or_else(invalid)?;
        if value.ends_with(['.', ' '])
            || value.contains([':', '<', '>', '"', '|', '/', '?', '*'])
            || value.chars().any(char::is_control)
        {
            return Err(invalid());
        }
    }
    Ok(())
}

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct LaunchPolicy {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) publications: Vec<octopus_file_storage::windows::publication::AuthorizedFile>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) owner_sid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) delegated_profile: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(crate) delegated_read_slots: BTreeMap<String, PathBuf>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub(crate) private_environment_roots: BTreeSet<PathBuf>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub(crate) connect: BTreeSet<PathBuf>,
    pub(crate) directories: BTreeSet<PathBuf>,
    pub(crate) read: BTreeSet<PathBuf>,
    pub(crate) write: BTreeSet<PathBuf>,
    pub(crate) execute: BTreeSet<PathBuf>,
    pub(crate) read_exact: BTreeSet<PathBuf>,
    pub(crate) write_exact: BTreeSet<PathBuf>,
    pub(crate) execute_exact: BTreeSet<PathBuf>,
    pub(crate) metadata_parents: BTreeSet<PathBuf>,
    pub(crate) deny_write: BTreeSet<PathBuf>,
    pub(crate) network: bool,
    pub(crate) local_ipc: bool,
    pub(crate) application_launch: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(crate) registry_read: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(crate) identity_services: bool,
    pub(crate) delegate: bool,
    pub(crate) process_signals: bool,
}

impl LaunchPolicy {
    pub(crate) fn command_arguments(
        &self,
        program: &Path,
        arguments: &[OsString],
    ) -> Result<Vec<OsString>, String> {
        validate_path(program)?;
        let mut args = vec![
            serde_json::to_string(self)
                .map_err(|e| e.to_string())?
                .into(),
            program.as_os_str().to_owned(),
        ];
        args.extend_from_slice(arguments);
        Ok(args)
    }
}

pub fn room_argv(
    readable: Vec<PathBuf>,
    writable: Vec<PathBuf>,
    protected: Vec<PathBuf>,
    allow_network: bool,
    cwd: &Path,
    argv: Vec<String>,
) -> Result<Vec<String>, String> {
    let mut command = argv.into_iter();
    let executable = command.next().ok_or("empty Windows command")?;
    let executable = crate::process_authority::resolve_executable(
        &executable,
        cwd,
        std::env::var_os("PATH").as_deref(),
    )?;
    let policy = LaunchPolicy {
        read: readable.iter().cloned().collect(),
        write: writable.iter().cloned().collect(),
        execute: readable.into_iter().chain(writable).collect(),
        deny_write: protected.into_iter().collect(),
        network: allow_network,
        ..LaunchPolicy::default()
    };
    let mut result = vec![
        launcher()?.into_os_string(),
        serde_json::to_string(&policy)
            .map_err(|e| e.to_string())?
            .into(),
        executable.into_os_string(),
    ];
    result.extend(command.map(OsString::from));
    result
        .into_iter()
        .map(|s| {
            s.into_string()
                .map_err(|_| "non-Unicode Windows command".to_string())
        })
        .collect()
}

pub fn run(verify: fn(&DelegateRequest) -> Result<DelegatedLaunch, String>) -> Result<u32, String> {
    let mut args = std::env::args_os().skip(1);
    let manifest = args.next().ok_or("missing Windows process authority")?;
    if restricted_parent().map_err(|e| e.to_string())? {
        return Err("the Windows process authority requires a trusted host".into());
    }
    if !std::env::var_os("LOCALAPPDATA").is_some_and(|path| Path::new(&path).is_absolute()) {
        return Err("the Windows authority launcher requires the account's absolute LOCALAPPDATA to create an AppContainer".into());
    }
    std::env::remove_var("OCTOPUS_PRIVATE_PUBLICATION_TRANSPORT");
    std::env::remove_var(LOCAL_VOLUMES);
    std::env::remove_var(delegation::OWNER_SID);
    let policy: LaunchPolicy = serde_json::from_str(
        manifest
            .to_str()
            .ok_or("non-Unicode Windows process authority")?,
    )
    .map_err(|err| format!("invalid Windows process authority: {err}"))?;
    if !policy.publications.is_empty() {
        policy.check_publications(&policy.publications)?;
    }
    if let Some(sid) = &policy.owner_sid {
        std::env::set_var(delegation::OWNER_SID, sid);
    }
    let program = PathBuf::from(args.next().ok_or("missing Windows executable")?);
    validate_path(&program)?;
    if !program
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
    {
        return Err("Windows process authority requires a native executable".into());
    }
    let _program_handle =
        octopus_file_storage::windows::open_regular(&program).map_err(|err| err.to_string())?;
    let profile = match (&policy.owner_sid, &policy.delegated_profile) {
        (None, None) => container::Profile::create(&policy, uuid::Uuid::new_v4())?,
        (Some(_), Some(id)) => {
            let id = uuid::Uuid::parse_str(id).map_err(|_| "invalid delegated AppContainer profile")?;
            container::Profile::attached(&policy, id)?
        }
        _ => return Err("a delegated Windows profile requires its verified owner".into()),
    };
    let access = access::acquire(&policy, &program, profile.sid())?;
    let outcome = profile.launch(&program, args, &policy, verify, &access);
    access.release()?;
    profile.remove()?;
    outcome
}

pub fn restricted_parent() -> std::io::Result<bool> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Security::{GetTokenInformation, TokenIsAppContainer, TOKEN_QUERY};
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
    let mut raw = std::ptr::null_mut();
    job::checked(unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw) })?;
    let token = job::owned(raw)?;
    let mut app_container = 0u32;
    let mut size = 0;
    job::checked(unsafe {
        GetTokenInformation(
            token.as_raw_handle(),
            TokenIsAppContainer,
            std::ptr::from_mut(&mut app_container).cast(),
            std::mem::size_of::<u32>() as u32,
            &mut size,
        )
    })?;
    if size != std::mem::size_of::<u32>() as u32 {
        return Err(std::io::Error::other(
            "invalid AppContainer token information",
        ));
    }
    Ok(app_container != 0)
}
