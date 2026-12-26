use std::fs::File;
#[cfg(not(windows))]
use std::fs::OpenOptions;
use std::io::{self, Read, Seek, Write};
use std::path::Path;

#[cfg(target_vendor = "apple")]
mod compression;

pub mod publication;
pub mod metadata;
#[cfg(windows)]
pub mod windows;

pub fn canonicalize(path: impl AsRef<Path>) -> io::Result<std::path::PathBuf> {
    #[cfg(windows)]
    if windows::restricted()? {
        return windows::canonicalize(path.as_ref());
    }
    std::fs::canonicalize(path)
}

pub fn sync_ordered(file: &File) -> io::Result<()> {
    #[cfg(target_vendor = "apple")]
    {
        use std::os::fd::AsRawFd;
        if unsafe { libc::fcntl(file.as_raw_fd(), libc::F_BARRIERFSYNC) } == -1 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
    #[cfg(windows)]
    { windows::sync(file) }
    #[cfg(not(any(windows, target_vendor = "apple")))]
    {
        file.sync_all()
    }
}

pub fn sync_filesystem_ordered(file: &File) -> io::Result<bool> {
    #[cfg(target_os = "linux")]
    {
        use std::os::fd::AsRawFd;
        if unsafe { libc::syncfs(file.as_raw_fd()) } == 0 {
            return Ok(true);
        }
        let error = io::Error::last_os_error();
        if matches!(
            error.raw_os_error(),
            Some(libc::ENOSYS | libc::EPERM | libc::EOPNOTSUPP | libc::EINVAL)
        ) {
            return Ok(false);
        }
        Err(error)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = file;
        Ok(false)
    }
}

pub fn sync_directory_ordered(path: &Path) -> io::Result<()> {
    #[cfg(windows)]
    { windows::sync_at(path, &windows::ancestor(path)?) }
    #[cfg(not(windows))]
    { sync_ordered(&File::open(path)?) }
}

pub fn sync_directory_all(path: &Path) -> io::Result<()> {
    #[cfg(windows)]
    { sync_directory_ordered(path) }
    #[cfg(not(windows))]
    { File::open(path)?.sync_all() }
}

pub fn write_new(path: &Path, bytes: &[u8]) -> io::Result<File> {
    #[cfg(target_vendor = "apple")]
    let prepared = {
        let parent = path
            .parent()
            .ok_or_else(|| io::Error::other("new file has no parent"))?;
        let directory = if parent.as_os_str().is_empty() {
            Path::new(".")
        } else {
            parent
        };
        compression::FileCompression::open(directory)?
            .map(|compression| compression.prepare(path, bytes))
            .transpose()?
            .flatten()
    };
    #[cfg(not(target_vendor = "apple"))]
    let prepared: Option<File> = None;
    let mut file = match prepared {
        Some(file) => file,
        None => {
            #[cfg(windows)]
            let mut file = windows::create_new(path)?;
            #[cfg(not(windows))]
            let mut file = OpenOptions::new()
                .read(true)
                .write(true)
                .create_new(true)
                .open(path)?;
            if let Err(error) = file.write_all(bytes) {
                drop(file);
                let _ = std::fs::remove_file(path);
                return Err(error);
            }
            file
        }
    };
    let verified = (|| {
        file.rewind()?;
        let mut buffer = [0u8; 65536];
        for chunk in bytes.chunks(buffer.len()) {
            file.read_exact(&mut buffer[..chunk.len()])?;
            if buffer[..chunk.len()] != *chunk {
                return Err(io::Error::other("new file failed exact byte verification"));
            }
        }
        if file.read(&mut buffer[..1])? != 0 {
            return Err(io::Error::other("new file contains additional bytes"));
        }
        Ok(())
    })();
    if let Err(error) = verified {
        drop(file);
        let _ = std::fs::remove_file(path);
        return Err(error);
    }
    Ok(file)
}
