use super::{
    create_private_directory, create_private_file, identity, invalid, normalize, open_regular,
    security,
};
use std::fs::File;
use std::io;
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use windows_sys::Win32::Foundation::{ERROR_LOCK_VIOLATION, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Storage::FileSystem::{
    FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ, FILE_SHARE_READ, LOCKFILE_EXCLUSIVE_LOCK,
    LOCKFILE_FAIL_IMMEDIATELY, LockFileEx, ReOpenFile, UnlockFileEx,
};
use windows_sys::Win32::System::IO::OVERLAPPED;

#[derive(PartialEq)]
struct Coordinator {
    path: PathBuf,
    identity: (u64, u64),
}

static COORDINATOR: OnceLock<Coordinator> = OnceLock::new();

fn open_coordinator(path: &Path) -> io::Result<File> {
    let file = open_regular(path)?;
    let pinned = unsafe {
        ReOpenFile(
            file.as_raw_handle(),
            FILE_GENERIC_READ,
            FILE_SHARE_READ,
            FILE_FLAG_OPEN_REPARSE_POINT,
        )
    };
    if pinned == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    let held = unsafe { File::from_raw_handle(pinned) };
    if held.metadata()?.len() != 0 || identity(&held)? != identity(&open_regular(path)?)? {
        return Err(invalid("publication lock must name the same empty file"));
    }
    Ok(held)
}

pub fn bind_publication_lock(path: &Path) -> io::Result<()> {
    let path = normalize(path)?;
    if !path.ends_with("state/publication.lock") {
        return Err(invalid(
            "publication lock must live at state/publication.lock",
        ));
    }
    let file = open_coordinator(&path)?;
    security::verify_lock(&file)?;
    let selected = Coordinator {
        path,
        identity: identity(&file)?,
    };
    if let Err(requested) = COORDINATOR.set(selected) {
        if COORDINATOR.get() != Some(&requested) {
            return Err(invalid("process already bound to another publication lock"));
        }
    }
    Ok(())
}

pub fn prepare_publication_lock(home: &Path) -> io::Result<PathBuf> {
    let home = normalize(home)?;
    let state = home.join("state");
    let path = state.join("publication.lock");
    match bind_publication_lock(&path) {
        Ok(()) => return Ok(path),
        Err(e) if e.kind() == io::ErrorKind::NotFound => (),
        Err(e) => return Err(e),
    }
    match create_private_directory(&state) {
        Ok(()) => (),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
        Err(e) => return Err(e),
    }
    match create_private_file(&path) {
        Ok(file) => file.sync_all()?,
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
        Err(e) => return Err(e),
    }
    bind_publication_lock(&path)?;
    Ok(path)
}

fn coordinator() -> io::Result<&'static Coordinator> {
    COORDINATOR
        .get()
        .ok_or_else(|| invalid("publication is not bound to a Home"))
}

pub fn bound_publication_lock_path() -> io::Result<Option<PathBuf>> {
    COORDINATOR
        .get()
        .map(|_| publication_lock_path())
        .transpose()
}

pub fn publication_lock_path() -> io::Result<PathBuf> {
    let owned = coordinator()?;
    if identity(&open_coordinator(&owned.path)?)? != owned.identity {
        return Err(invalid("publication lock changed identity"));
    }
    Ok(owned.path.clone())
}

pub(crate) struct ObjectLock {
    file: File,
    position: u64,
}

fn range(position: u64) -> OVERLAPPED {
    let mut overlap = OVERLAPPED::default();
    overlap.Anonymous.Anonymous.Offset = position as u32;
    overlap.Anonymous.Anonymous.OffsetHigh = (position >> 32) as u32;
    overlap
}

impl ObjectLock {
    pub(crate) fn acquire(
        device: u64,
        inode: u64,
        exclusive: bool,
        wait: bool,
    ) -> io::Result<Self> {
        if COORDINATOR.get().is_none() {
            let path = std::env::var_os("OCTOPUS_PUBLICATION_LOCK_FILE").ok_or_else(|| {
                invalid("missing OCTOPUS_PUBLICATION_LOCK_FILE for Windows publication")
            })?;
            bind_publication_lock(Path::new(&path))?;
        }
        let held = coordinator()?;
        let file = open_coordinator(&held.path)?;
        if identity(&file)? != held.identity {
            return Err(invalid("publication lock changed identity"));
        }
        let mut key = [0u8; 16];
        key[..8].copy_from_slice(&device.to_le_bytes());
        key[8..].copy_from_slice(&inode.to_le_bytes());
        let digest = blake3::hash(&key);
        let position = u64::from_le_bytes(digest.as_bytes()[..8].try_into().unwrap()) >> 1;
        let mut flags = 0;
        if exclusive {
            flags |= LOCKFILE_EXCLUSIVE_LOCK;
        }
        if !wait {
            flags |= LOCKFILE_FAIL_IMMEDIATELY;
        }
        if unsafe { LockFileEx(file.as_raw_handle(), flags, 0, 1, 0, &mut range(position)) } == 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() == Some(ERROR_LOCK_VIOLATION as i32) {
                return Err(io::ErrorKind::WouldBlock.into());
            }
            return Err(error);
        }
        Ok(Self { file, position })
    }
}

impl Drop for ObjectLock {
    fn drop(&mut self) {
        unsafe {
            UnlockFileEx(
                self.file.as_raw_handle(),
                0,
                1,
                0,
                &mut range(self.position),
            );
        }
    }
}
