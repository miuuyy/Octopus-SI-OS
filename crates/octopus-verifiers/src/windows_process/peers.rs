use super::job::owned;
use super::{broker, delegation, LaunchPolicy};
use octopus_file_storage::windows::{self as storage, PrivateSecurity};
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, OwnedHandle};
use std::path::Path;
use windows_sys::Win32::Foundation::{
    GetLastError, SetLastError, ERROR_ALREADY_EXISTS, ERROR_FILE_NOT_FOUND,
};
use windows_sys::Win32::Security::PSID;
use windows_sys::Win32::Storage::FileSystem::{GetFileType, FILE_TYPE_DISK, READ_CONTROL};
use windows_sys::Win32::System::Threading::{CreateMutexW, OpenMutexW};

fn name(owner: &str, peer: &str, root: &Path) -> Vec<u16> {
    let mut digest = Sha256::new();
    digest.update(owner.as_bytes());
    digest.update([0]);
    digest.update(peer.as_bytes());
    digest.update([0]);
    for unit in root.as_os_str().encode_wide() {
        digest.update(unit.to_le_bytes());
    }
    format!(
        r"Local\Octopus.ProcessAuthority.Scope.{}",
        hex::encode(digest.finalize())
    )
    .encode_utf16()
    .chain([0])
    .collect()
}

pub(super) fn register(policy: &LaunchPolicy, sid: PSID) -> io::Result<Vec<OwnedHandle>> {
    let Some(owner) = &policy.owner_sid else {
        return Ok(Vec::new());
    };
    let peer = delegation::sid_string(sid)?;
    let security = PrivateSecurity::new()?;
    let mut scopes = vec![];
    for path in &policy.write {
        let name = name(owner, &peer, &storage::normalize(path)?);
        scopes.push(register_scope(&security, &name)?);
    }
    Ok(scopes)
}

fn register_scope(security: &PrivateSecurity, name: &[u16]) -> io::Result<OwnedHandle> {
    let (handle, status) = unsafe {
        SetLastError(0);
        let handle = CreateMutexW(security.attributes(), 0, name.as_ptr());
        (handle, GetLastError())
    };
    let scope = owned(handle)?;
    if status == ERROR_ALREADY_EXISTS {
        return Err(io::Error::other("delegated private scope already exists"));
    }
    Ok(scope)
}

fn reader_name(peer: &str, directory: &File) -> io::Result<Vec<u16>> {
    let (volume, index) = storage::identity(directory)?;
    Ok(format!(r"Local\Octopus.ProcessAuthority.Reader.{volume}.{index}.{peer}")
        .encode_utf16().chain([0]).collect())
}

pub(super) fn register_reader(sid: PSID, directory: &File) -> io::Result<OwnedHandle> {
    let name = reader_name(&delegation::sid_string(sid)?, directory)?;
    register_scope(&PrivateSecurity::new()?, &name)
}

pub(super) fn register_file_reader(sid: PSID, path: &Path) -> io::Result<OwnedHandle> {
    let name = storage::file_reader_name(&delegation::sid_string(sid)?, path)?;
    register_scope(&PrivateSecurity::new()?, &name)
}

pub(super) fn registered_reader(peer: &str, directory: &File) -> io::Result<bool> {
    registered(&reader_name(peer, directory)?)
}

fn environment_name(peer: &str, directory: &File, writable: bool) -> io::Result<Vec<u16>> {
    let (volume, index) = storage::identity(directory)?;
    let mode = if writable { "Write" } else { "Read" };
    Ok(format!(r"Local\Octopus.ProcessAuthority.Environment.{mode}.{volume}.{index}.{peer}")
        .encode_utf16().chain([0]).collect())
}

pub(super) fn register_environment(sid: PSID, directory: &File, writable: bool) -> io::Result<OwnedHandle> {
    let name = environment_name(&delegation::sid_string(sid)?, directory, writable)?;
    register_scope(&PrivateSecurity::new()?, &name)
}

fn environment_access(sid: &str, root: &File, mask: u32, directory: bool) -> io::Result<bool> {
    use windows_sys::Win32::Storage::FileSystem::{DELETE, FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_TRAVERSE};
    let read = FILE_GENERIC_READ | if directory { FILE_TRAVERSE } else { 0 };
    if mask & !read == 0 && registered(&environment_name(sid, root, false)?)? {
        return Ok(true);
    }
    let write = read | FILE_GENERIC_WRITE | DELETE;
    Ok(mask & !write == 0 && registered(&environment_name(sid, root, true)?)?)
}

pub fn verify_running_directory(path: &Path) -> io::Result<()> {
    storage::verify_running_directory(&storage::open_directory(path)?, environment_access)
}

pub fn with_running_file<T>(
    path: &Path,
    name: &std::ffi::OsStr,
    read: impl FnOnce(&mut File) -> io::Result<T>,
) -> io::Result<T> {
    storage::with_running_file(&storage::open_directory(path)?, name, environment_access, read)
}

fn registered(name: &[u16]) -> io::Result<bool> {
    match owned(unsafe { OpenMutexW(READ_CONTROL, 0, name.as_ptr()) }) {
        Ok(scope) => {
            storage::verify_kernel_owner(&scope, &PrivateSecurity::new()?)?;
            Ok(true)
        }
        Err(e) if e.raw_os_error() == Some(ERROR_FILE_NOT_FOUND as i32) => Ok(false),
        Err(e) => Err(e),
    }
}

pub(super) fn allowed(
    owner: &str,
    peer: &str,
    target: &OwnedHandle,
    raw: usize,
    reader: bool,
) -> io::Result<bool> {
    if peer.len() > 128 || !peer.starts_with("S-1-15-2-") {
        return Ok(false);
    }
    let file = File::from(delegation::local(target.as_raw_handle(), raw)?);
    if unsafe { GetFileType(file.as_raw_handle()) } != FILE_TYPE_DISK {
        return Ok(false);
    }
    let path = storage::normalize(&storage::final_path(&file)?)?;
    if reader {
        if file.metadata()?.is_dir() {
            return registered_reader(peer, &file);
        }
        let parent = storage::open_directory(path.parent().ok_or_else(|| {
            io::Error::other("host file has no owning directory")
        })?)?;
        if storage::identity(&storage::open_regular(&path)?)? != storage::identity(&file)? {
            return Ok(false);
        }
        return Ok(
            registered_reader(peer, &parent)?
                || registered(&storage::file_reader_name(peer, &path)?)?,
        );
    }
    for root in path.ancestors() {
        if registered(&name(owner, peer, root))? {
            return Ok(true);
        }
    }
    Ok(false)
}

pub fn bind_private_acl_peers() -> io::Result<()> {
    if super::restricted_parent()? {
        broker::require_client()?;
        storage::register_private_acl_peer_check(broker::check_peer)?;
    }
    Ok(())
}
