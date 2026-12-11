use super::job::owned;
use super::{broker, delegation, pipe, LaunchPolicy};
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
        let (handle, status) = unsafe {
            SetLastError(0);
            let handle = CreateMutexW(security.attributes(), 0, name.as_ptr());
            (handle, GetLastError())
        };
        let scope = owned(handle)?;
        if status == ERROR_ALREADY_EXISTS {
            return Err(io::Error::other("delegated private scope already exists"));
        }
        scopes.push(scope);
    }
    Ok(scopes)
}

pub(super) fn allowed(
    owner: &str,
    peer: &str,
    target: &OwnedHandle,
    raw: usize,
) -> io::Result<bool> {
    if peer.len() > 128 || !peer.starts_with("S-1-15-2-") {
        return Ok(false);
    }
    let file = File::from(delegation::local(target.as_raw_handle(), raw)?);
    if unsafe { GetFileType(file.as_raw_handle()) } != FILE_TYPE_DISK {
        return Ok(false);
    }
    let path = storage::normalize(&storage::final_path(&file)?)?;
    for root in path.ancestors() {
        let name = name(owner, peer, root);
        match owned(unsafe { OpenMutexW(READ_CONTROL, 0, name.as_ptr()) }) {
            Ok(scope) => {
                pipe::verify_owner(&scope, &PrivateSecurity::new()?)?;
                return Ok(true);
            }
            Err(e) if e.raw_os_error() == Some(ERROR_FILE_NOT_FOUND as i32) => {}
            Err(e) => return Err(e),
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
