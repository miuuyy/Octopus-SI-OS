use super::job::{checked, owned};
use super::{validate_path, LaunchPolicy};
use octopus_file_storage::windows as storage;
use std::collections::BTreeMap;
use std::ffi::c_void;
use std::fs::{File, OpenOptions};
use std::io;
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::os::windows::io::{AsRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{LocalFree, ERROR_SUCCESS};
use windows_sys::Win32::Security::Authorization::*;
use windows_sys::Win32::Security::*;
use windows_sys::Win32::Storage::FileSystem::*;
use windows_sys::Win32::System::Threading::OpenProcessToken;

struct Allocation(*mut c_void);

impl Drop for Allocation {
    fn drop(&mut self) {
        unsafe { LocalFree(self.0) };
    }
}

fn status(value: u32) -> io::Result<()> {
    if value == ERROR_SUCCESS {
        Ok(())
    } else {
        Err(io::Error::from_raw_os_error(value as i32))
    }
}

enum Target {
    Owned(File),
    External(File),
}

fn target(path: &Path, user: PSID) -> io::Result<Target> {
    let metadata = std::fs::symlink_metadata(path)?;
    let checked = if metadata.is_dir() {
        storage::open_directory(path)?
    } else {
        storage::open_regular(path)?
    };
    let mut owner = null_mut();
    let mut descriptor = null_mut();
    status(unsafe {
        GetSecurityInfo(
            checked.as_raw_handle(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION,
            &mut owner,
            null_mut(),
            null_mut(),
            null_mut(),
            &mut descriptor,
        )
    })?;
    let _descriptor = Allocation(descriptor);
    if owner.is_null() || unsafe { EqualSid(owner, user) } == 0 {
        return Ok(Target::External(checked));
    }
    let directory_access = if metadata.is_dir() {
        FILE_LIST_DIRECTORY | FILE_TRAVERSE
    } else {
        0
    };
    let file = OpenOptions::new()
        .access_mode(READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES | directory_access)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)?;
    if file.metadata()?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || storage::identity(&file)? != storage::identity(&checked)?
    {
        return Err(io::Error::other(
            "process authority path changed while preparing access",
        ));
    }
    Ok(Target::Owned(file))
}

fn change(
    file: &File,
    sid: PSID,
    mode: ACCESS_MODE,
    mask: u32,
    inheritance: ACE_FLAGS,
) -> io::Result<()> {
    let _lock = storage::lock_acl_changes()?;
    let mut dacl = null_mut();
    let mut descriptor = null_mut();
    status(unsafe {
        GetSecurityInfo(
            file.as_raw_handle(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            &mut dacl,
            null_mut(),
            &mut descriptor,
        )
    })?;
    let _descriptor = Allocation(descriptor);
    if dacl.is_null() || unsafe { IsValidAcl(dacl) } == 0 {
        return Err(io::Error::other(
            "cannot confine a process to a resource without a valid DACL",
        ));
    }
    if mode == REVOKE_ACCESS {
        use windows_sys::Win32::System::SystemServices::{ACCESS_ALLOWED_ACE_TYPE, ACCESS_DENIED_ACE_TYPE};
        let mut changed = false;
        for index in (0..u32::from(unsafe { (*dacl).AceCount })).rev() {
            let mut raw = null_mut();
            checked(unsafe { GetAce(dacl, index, &mut raw) })?;
            let header = unsafe { &*raw.cast::<ACE_HEADER>() };
            if !matches!(u32::from(header.AceType), ACCESS_ALLOWED_ACE_TYPE | ACCESS_DENIED_ACE_TYPE)
                || u32::from(header.AceFlags) & INHERITED_ACE != 0
                || usize::from(header.AceSize) < std::mem::size_of::<ACCESS_ALLOWED_ACE>()
            {
                continue;
            }
            let trustee = unsafe { std::ptr::addr_of_mut!((*raw.cast::<ACCESS_ALLOWED_ACE>()).SidStart).cast() };
            if unsafe { EqualSid(trustee, sid) } != 0 {
                checked(unsafe { DeleteAce(dacl, index) })?;
                changed = true;
            }
        }
        if !changed {
            return Ok(());
        }
        return status(unsafe {
            SetSecurityInfo(
                file.as_raw_handle(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
                null_mut(), null_mut(), dacl, null(),
            )
        });
    }
    let entry = EXPLICIT_ACCESS_W {
        grfAccessPermissions: mask,
        grfAccessMode: mode,
        grfInheritance: inheritance,
        Trustee: TRUSTEE_W {
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_UNKNOWN,
            ptstrName: sid.cast(),
            ..Default::default()
        },
    };
    let mut new_acl = null_mut();
    status(unsafe { SetEntriesInAclW(1, &entry, dacl, &mut new_acl) })?;
    let _acl = Allocation(new_acl.cast());
    status(unsafe {
        SetSecurityInfo(
            file.as_raw_handle(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            new_acl,
            null(),
        )
    })
}

pub struct Access {
    sid: PSID,
    applied: Vec<(PathBuf, File, u32)>,
    external: Vec<(PathBuf, File, u32)>,
    registrations: Vec<OwnedHandle>,
    file_readers: BTreeMap<PathBuf, OwnedHandle>,
}

impl Access {
    pub(super) fn authorized_volumes(&self) -> io::Result<String> {
        let granted = self
            .applied
            .iter()
            .chain(&self.external)
            .filter(|(_, _, mask)| *mask != 0)
            .map(|(path, _, _)| path);
        storage::authorized_volumes(granted)
    }

    pub fn verify_existing_access(&self, process: &OwnedHandle) -> io::Result<()> {
        if self.external.is_empty() {
            return Ok(());
        }
        let mut raw = null_mut();
        checked(unsafe {
            OpenProcessToken(
                process.as_raw_handle(),
                TOKEN_DUPLICATE | TOKEN_QUERY,
                &mut raw,
            )
        })?;
        let token = owned(raw)?;
        let mut raw = null_mut();
        checked(unsafe {
            DuplicateToken(token.as_raw_handle(), SecurityIdentification, &mut raw)
        })?;
        let client = owned(raw)?;
        let mapping = GENERIC_MAPPING {
            GenericRead: FILE_GENERIC_READ,
            GenericWrite: FILE_GENERIC_WRITE,
            GenericExecute: FILE_GENERIC_EXECUTE,
            GenericAll: FILE_ALL_ACCESS,
        };
        for (path, file, desired) in &self.external {
            let mut descriptor = null_mut();
            let mut acl = null_mut();
            status(unsafe {
                GetSecurityInfo(
                    file.as_raw_handle(),
                    SE_FILE_OBJECT,
                    OWNER_SECURITY_INFORMATION
                        | GROUP_SECURITY_INFORMATION
                        | DACL_SECURITY_INFORMATION,
                    null_mut(),
                    null_mut(),
                    &mut acl,
                    null_mut(),
                    &mut descriptor,
                )
            })?;
            let _descriptor = Allocation(descriptor);
            if acl.is_null() {
                return Err(io::Error::other(
                    "external resource has no access control list",
                ));
            }
            let mut privileges = [0u64; 64];
            let mut length = std::mem::size_of_val(&privileges) as u32;
            let mut granted = 0;
            let mut allowed = 0;
            checked(unsafe {
                AccessCheck(
                    descriptor,
                    client.as_raw_handle(),
                    *desired,
                    &mapping,
                    privileges.as_mut_ptr().cast(),
                    &mut length,
                    &mut granted,
                    &mut allowed,
                )
            })?;
            if allowed == 0 || granted & desired != *desired {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    format!(
                        "AppContainer does not have the declared access to '{}'",
                        path.display()
                    ),
                ));
            }
        }
        Ok(())
    }

    pub fn release(mut self) -> Result<(), String> {
        self.clear()
    }

    fn release_file_reader(&mut self, path: &Path, pinned: &File) -> io::Result<()> {
        let _lock = storage::lock_acl_changes()?;
        self.file_readers.remove(path);
        let security = storage::PrivateSecurity::new()?;
        match target(path, security.user_sid()) {
            Ok(Target::Owned(current)) => {
                if !current.metadata()?.is_file() {
                    return Err(io::Error::other("file read slot now names a directory"));
                }
                if storage::identity(&current)? != storage::identity(pinned)? {
                    change(&current, self.sid, REVOKE_ACCESS, 0, 0)?;
                }
                Ok(())
            }
            Ok(Target::External(_)) => Err(io::Error::other("file read slot changed owner")),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e),
        }
    }

    fn clear(&mut self) -> Result<(), String> {
        let mut errors = Vec::new();
        while let Some((path, file, _)) = self.applied.pop() {
            if self.file_readers.contains_key(&path) {
                if let Err(error) = self.release_file_reader(&path, &file) {
                    errors.push(format!("cannot release file reader '{}': {error}", path.display()));
                }
            }
            if let Err(error) = change(&file, self.sid, REVOKE_ACCESS, 0, 0) {
                errors.push(format!(
                    "cannot release '{}' from AppContainer: {error}",
                    path.display()
                ));
            }
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.join("; "))
        }
    }
}

impl Drop for Access {
    fn drop(&mut self) {
        if let Err(error) = self.clear() {
            eprintln!("Windows process authority: {error}");
        }
    }
}

#[derive(Default)]
struct AccessRule {
    tree: u32,
    object: u32,
    protected: bool,
}

fn ensure_directory(path: &Path) -> io::Result<()> {
    let mut missing = Vec::new();
    let mut current = path;
    loop {
        match storage::open_directory(current) {
            Ok(_) => break,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                missing.push(current);
                current = current.parent().ok_or(error)?;
            }
            Err(error) => return Err(error),
        }
    }
    for target in missing.into_iter().rev() {
        match storage::create_private_directory(target) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                storage::open_directory(target)?;
            }
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

pub fn acquire(policy: &LaunchPolicy, program: &Path, sid: PSID) -> Result<Access, String> {
    if !policy.directories.is_subset(&policy.write) {
        return Err("Windows directory preparation exceeds writable roots".to_string());
    }
    for path in policy.directories.iter().filter(|_| policy.delegated_profile.is_none()) {
        ensure_directory(path)
            .map_err(|err| format!("cannot prepare writable root '{}': {err}", path.display()))?;
    }
    let mut rules = BTreeMap::<PathBuf, AccessRule>::new();
    for path in &policy.read {
        rules.entry(path.clone()).or_default().tree |= FILE_GENERIC_READ;
    }
    for path in &policy.write {
        rules.entry(path.clone()).or_default().tree |=
            FILE_GENERIC_WRITE | FILE_GENERIC_READ | DELETE;
    }
    for path in &policy.execute {
        rules.entry(path.clone()).or_default().tree |= FILE_GENERIC_EXECUTE | FILE_GENERIC_READ;
    }
    for path in &policy.read_exact {
        if !policy.publications.is_empty() && policy.write_exact.contains(path) {
            continue;
        }
        rules.entry(path.clone()).or_default().object |= FILE_GENERIC_READ;
    }
    for path in policy.write_exact.difference(&policy.metadata_parents) {
        if !policy.publications.is_empty() {
            continue;
        }
        rules.entry(path.clone()).or_default().object |=
            FILE_GENERIC_WRITE | FILE_GENERIC_READ | DELETE;
    }
    for path in policy
        .execute_exact
        .iter()
        .map(PathBuf::as_path)
        .chain([program])
    {
        rules.entry(path.to_path_buf()).or_default().object |=
            FILE_GENERIC_EXECUTE | FILE_GENERIC_READ;
    }
    if policy.delegate {
        rules.entry(super::launcher()?).or_default().object |= FILE_GENERIC_READ;
    }
    for path in &policy.deny_write {
        rules.entry(path.clone()).or_default().protected = true;
    }
    let mut granted = Access {
        sid,
        applied: vec![],
        external: vec![],
        registrations: vec![],
        file_readers: BTreeMap::new(),
    };
    let security = storage::PrivateSecurity::new().map_err(|e| e.to_string())?;
    for (path, rule) in rules {
        validate_path(&path)?;
        if path.parent().is_none() {
            return Err(format!(
                "AppContainer cannot change permissions on a drive root '{}'",
                path.display()
            ));
        }
        let read_slot = policy.delegate && policy.owner_sid.is_none()
            && policy.delegated_profile.is_none() && !rule.protected
            && rule.tree == FILE_GENERIC_READ && rule.object & !FILE_GENERIC_READ == 0
            && policy.delegated_read_slots.values().any(|root| *root == path);
        let _binding = if read_slot {
            Some(storage::lock_acl_changes().map_err(|e| e.to_string())?)
        } else {
            None
        };
        let file = match target(&path, security.user_sid()) {
            Ok(Target::Owned(file)) => file,
            Ok(Target::External(file)) => {
                let mut mask = rule.tree | rule.object;
                if rule.protected || mask & !(FILE_GENERIC_READ | FILE_GENERIC_EXECUTE) != 0 {
                    return Err(format!(
                        "cannot change access to externally owned '{}'",
                        path.display()
                    ));
                }
                if file.metadata().map_err(|e| e.to_string())?.is_dir() {
                    mask |= FILE_TRAVERSE;
                }
                granted.external.push((path, file, mask));
                continue;
            }
            Err(error)
                if error.kind() == io::ErrorKind::NotFound
                    && rule.tree == 0
                    && rule.object == FILE_GENERIC_READ
                    && !policy.write.iter().any(|root| path.starts_with(root)) =>
            {
                continue
            }
            Err(error) => {
                return Err(format!(
                    "cannot bind '{}' to AppContainer: {error}",
                    path.display()
                ))
            }
        };
        let directory = file.metadata().map_err(|e| e.to_string())?.is_dir();
        if directory && rule.object & FILE_GENERIC_WRITE & !FILE_GENERIC_READ != 0 {
            return Err(format!(
                "cannot grant exact directory creation authority on '{}'",
                path.display()
            ));
        }
        let error = |err| {
            format!(
                "cannot configure AppContainer access to '{}': {err}",
                path.display()
            )
        };
        if policy.delegated_profile.is_some() {
            let mask = rule.tree | rule.object;
            if mask != 0 {
                granted.external.push((path, file, mask));
            }
            continue;
        }
        if read_slot {
            if directory {
                granted.registrations.push(super::peers::register_reader(sid, &file).map_err(error)?);
            } else {
                let scope = super::peers::register_file_reader(sid, &path).map_err(error)?;
                granted.file_readers.insert(path.clone(), scope);
            }
        }
        if policy.private_environment_roots.contains(&path) {
            let writable = policy.write.contains(&path);
            let mask = if writable {
                FILE_GENERIC_READ | FILE_GENERIC_WRITE | DELETE
            } else {
                FILE_GENERIC_READ
            };
            if !directory || policy.owner_sid.is_some() || rule.protected
                || rule.tree != mask || rule.object & !mask != 0
            {
                return Err(format!("invalid private environment authority on '{}'", path.display()));
            }
            granted.registrations.push(
                super::peers::register_environment(sid, &file, writable).map_err(error)?
            );
        }
        granted
            .applied
            .push((path.clone(), file, rule.tree | rule.object));
        let file = &granted.applied.last().unwrap().1;
        let inheritance = if directory {
            SUB_CONTAINERS_AND_OBJECTS_INHERIT
        } else {
            0
        };
        if rule.tree != 0 || !directory {
            let mask = rule.tree | if directory { 0 } else { rule.object };
            if mask != 0 {
                change(file, sid, GRANT_ACCESS, mask, inheritance).map_err(error)?;
                if directory && mask & FILE_TRAVERSE == 0 {
                    change(
                        file,
                        sid,
                        GRANT_ACCESS,
                        mask | FILE_TRAVERSE,
                        SUB_CONTAINERS_ONLY_INHERIT,
                    )
                    .map_err(error)?;
                }
            }
        }
        if directory && rule.object & !rule.tree != 0 {
            change(file, sid, GRANT_ACCESS, rule.object | FILE_TRAVERSE, 0).map_err(error)?;
        }
        if rule.protected {
            change(
                file,
                sid,
                DENY_ACCESS,
                (FILE_GENERIC_WRITE & !FILE_GENERIC_READ) | DELETE | FILE_DELETE_CHILD,
                inheritance,
            )
            .map_err(error)?;
        }
    }
    Ok(granted)
}
