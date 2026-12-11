use std::io;
use std::path::Path;

use std::fs::File;
#[cfg(unix)]
use std::fs::Metadata;
use std::path::{Component, PathBuf};

pub struct RuntimeInstanceLock {
    directories: Vec<(PathBuf, File)>,
    file: File,
}

impl RuntimeInstanceLock {
    pub fn try_acquire(home: &Path) -> io::Result<Self> {
        #[cfg(unix)]
        {
            use fs2::FileExt;
            use std::os::unix::fs::OpenOptionsExt;
            if !home.is_absolute() || home.components().any(|part| !matches!(part, Component::RootDir | Component::Normal(_))) {
                return Err(invalid("runtime ownership requires an absolute normalized Home"));
            }
            let root = std::fs::OpenOptions::new().read(true)
                .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC).open("/")?;
            let mut directories = vec![(PathBuf::from("/"), root)];
            let parent = home.join("state");
            for part in parent.components() {
                let Component::Normal(name) = part else { continue; };
                let (path, held) = directories.last().unwrap();
                let directory = match open_child(held, name, libc::O_RDONLY | libc::O_DIRECTORY) {
                    Ok(directory) => directory,
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {
                        create_directory(held, name)?;
                        open_child(held, name, libc::O_RDONLY | libc::O_DIRECTORY)?
                    },
                    Err(error) => return Err(error),
                };
                directories.push((path.join(name), directory));
            }
            let held_parent = &directories.last().unwrap().1;
            let file = open_child(held_parent, std::ffi::OsStr::new("runtime-instance.lock"), libc::O_RDWR | libc::O_CREAT)?;
            if !file.metadata()?.is_file() { return Err(invalid("runtime ownership lock is not a regular file")); }
            FileExt::try_lock_exclusive(&file)?;
            let guard = Self { directories, file };
            guard.verify()?;
            guard.directories.last().unwrap().1.sync_all()?;
            Ok(guard)
        }
        #[cfg(windows)]
        {
            use std::fs::TryLockError;
            use octopus_file_storage::windows;
            let home = windows::normalize(home)?;
            if home.parent().is_none() {
                return Err(invalid("runtime ownership requires a Home below the drive root"));
            }
            let parent = home.join("state");
            let mut path = PathBuf::new();
            let mut directories = Vec::new();
            for part in parent.components() {
                path.push(part.as_os_str());
                if !matches!(part, Component::Normal(_)) { continue; }
                let directory = match hold_entry(&path, true, false) {
                    Ok(directory) => directory,
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {
                        match windows::create_private_directory(&path) {
                            Ok(()) => (),
                            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
                            Err(error) => return Err(error),
                        }
                        hold_entry(&path, true, false)?
                    }
                    Err(error) => return Err(error),
                };
                directories.push((path.clone(), directory));
            }
            let file = hold_entry(&path.join("runtime-instance.lock"), false, true)?;
            file.try_lock().map_err(|error| match error {
                TryLockError::WouldBlock => io::Error::from(io::ErrorKind::WouldBlock),
                TryLockError::Error(error) => error,
            })?;
            let guard = Self { directories, file };
            guard.verify()?;
            Ok(guard)
        }
    }

    pub fn verify(&self) -> io::Result<()> {
        #[cfg(unix)]
        {
            for (path, file) in &self.directories {
                let named = std::fs::symlink_metadata(path)?;
                if !named.is_dir() || !same_identity(&named, &file.metadata()?) {
                    return Err(invalid("runtime ownership parent was replaced while held"));
                }
            }
            let path = self.directories.last().unwrap().0.join("runtime-instance.lock");
            let named = std::fs::symlink_metadata(path)?;
            if !named.is_file() || !same_identity(&named, &self.file.metadata()?) {
                return Err(invalid("runtime ownership lock was replaced while held"));
            }
            Ok(())
        }
        #[cfg(windows)]
        {
            use octopus_file_storage::windows::identity;
            for (path, held) in &self.directories {
                if identity(&hold_entry(path, true, false)?)? != identity(held)? {
                    return Err(invalid("runtime ownership parent was replaced while held"));
                }
            }
            let path = self.directories.last().unwrap().0.join("runtime-instance.lock");
            if identity(&hold_entry(&path, false, false)?)? != identity(&self.file)? {
                return Err(invalid("runtime ownership lock was replaced while held"));
            }
            Ok(())
        }
    }
}

#[cfg(unix)]
fn same_identity(left: &Metadata, right: &Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    left.dev() == right.dev() && left.ino() == right.ino()
}

#[cfg(unix)]
fn entry_name(name: &std::ffi::OsStr) -> io::Result<std::ffi::CString> {
    std::ffi::CString::new(name.as_encoded_bytes()).map_err(|_| invalid("runtime ownership entry contains NUL"))
}

#[cfg(unix)]
fn open_child(parent: &File, name: &std::ffi::OsStr, flags: libc::c_int) -> io::Result<File> {
    use std::os::fd::{AsRawFd, FromRawFd};
    let name = entry_name(name)?;
    let descriptor = unsafe { libc::openat(parent.as_raw_fd(), name.as_ptr(),
        flags | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC, 0o600 as libc::c_uint) };
    if descriptor < 0 { return Err(io::Error::last_os_error()); }
    Ok(unsafe { File::from_raw_fd(descriptor) })
}

#[cfg(unix)]
fn create_directory(parent: &File, name: &std::ffi::OsStr) -> io::Result<()> {
    use std::os::fd::AsRawFd;
    let name = entry_name(name)?;
    if unsafe { libc::mkdirat(parent.as_raw_fd(), name.as_ptr(), 0o700) } != 0 {
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::AlreadyExists { return Err(error); }
    }
    parent.sync_all()
}

#[cfg(windows)]
fn hold_entry(path: &Path, directory: bool, create: bool) -> io::Result<File> {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_READ_ATTRIBUTES, FILE_SHARE_READ, FILE_SHARE_WRITE,
    };
    let mut options = std::fs::OpenOptions::new();
    options.share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS);
    if directory {
        options.access_mode(FILE_READ_ATTRIBUTES);
    } else {
        options.read(true).write(create).create(create).truncate(false);
    }
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || (directory && !metadata.is_dir()) || (!directory && !metadata.is_file())
    {
        return Err(invalid("runtime ownership requires a regular entry without reparse points"));
    }
    Ok(file)
}

fn invalid(message: &str) -> io::Error { io::Error::new(io::ErrorKind::InvalidData, message) }
