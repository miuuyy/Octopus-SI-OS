use std::fs::File;
use std::io;
use std::path::Path;
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
#[cfg(windows)]
use octopus_file_storage::windows;

pub(crate) fn open(path: &Path) -> io::Result<File> {
    #[cfg(unix)]
    return std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(path);
    #[cfg(windows)]
    windows::open_regular(path)
}

pub(crate) fn create(path: &Path) -> io::Result<File> {
    #[cfg(unix)]
    return std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).custom_flags(libc::O_NOFOLLOW).open(path);
    #[cfg(windows)]
    windows::create_private_file(path)
}

pub(crate) fn mkdir(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    return std::fs::DirBuilder::new().mode(0o700).create(path);
    #[cfg(windows)]
    windows::create_private_directory(path)
}

pub(crate) fn owned_directory(path: &Path, private: bool, exact: bool) -> bool {
    #[cfg(unix)]
    {
        std::fs::symlink_metadata(path).is_ok_and(|stat| stat.is_dir()
            && (!private || stat.uid() == unsafe { libc::geteuid() }
                && if exact { stat.mode() & 0o777 == 0o700 } else { stat.mode() & 0o077 == 0 }))
            && path.canonicalize().is_ok_and(|canonical| canonical == path)
    }
    #[cfg(windows)]
    {
        let _ = exact;
        if private { windows::verify_private_directory(path).is_ok() }
        else { windows::open_directory(path).is_ok() }
    }
}

pub(crate) fn open_private(path: &Path) -> io::Result<File> {
    let file = open(path)?;
    #[cfg(unix)]
    {
        let stat = file.metadata()?;
        if !stat.is_file() || stat.uid() != unsafe { libc::geteuid() }
            || stat.mode() & 0o777 != 0o600 || stat.nlink() != 1 {
            return Err(io::Error::new(io::ErrorKind::PermissionDenied, "browser file must be private and have only one link"));
        }
    }
    #[cfg(windows)]
    {
        windows::verify_private_file(&file)?;
        if windows::links(&file)? != 1 {
            return Err(io::Error::new(io::ErrorKind::PermissionDenied, "browser file must have only one link"));
        }
    }
    Ok(file)
}

pub(crate) fn publish(from: &Path, to: &Path) -> io::Result<()> {
    #[cfg(unix)]
    return std::fs::rename(from, to);
    #[cfg(windows)]
    windows::rename(from, to, true)
}
