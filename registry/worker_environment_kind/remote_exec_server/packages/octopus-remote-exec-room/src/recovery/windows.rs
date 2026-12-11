use super::*;
use octopus_file_storage::windows as fs;
use std::ffi::OsStr;
use std::fs::File;
use std::io::{self, ErrorKind};

impl Drop for RecoveryStateGuard<'_> {
    fn drop(&mut self) {
        let _ = self.state_lock.unlock();
    }
}

fn failure(path: &Path, error: impl std::fmt::Display) -> String {
    format!("remote exec durable state '{}': {error}", path.display())
}

pub(super) fn ensure_private_directory(path: &Path) -> Result<(), String> {
    match fs::create_private_directory(path) {
        Ok(()) => octopus_file_storage::sync_directory_ordered(
            path.parent().ok_or("remote exec state has no parent")?,
        ),
        Err(error) if error.kind() == ErrorKind::AlreadyExists => {
            fs::verify_private_directory(path)
        }
        Err(error) => Err(error),
    }
    .map_err(|error| failure(path, error))
}

pub(super) fn open_private_directory_fd(path: &Path) -> Result<File, String> {
    let directory = fs::open_directory(path).map_err(|error| failure(path, error))?;
    fs::verify_private_directory_handle(&directory).map_err(|error| failure(path, error))?;
    Ok(directory)
}

fn validate_held_directory(directory: &File, display: &Path) -> io::Result<()> {
    fs::verify_private_directory_handle(directory)?;
    if fs::identity(&fs::open_directory(display)?)? != fs::identity(directory)? {
        return Err(io::Error::other("the opened state directory moved"));
    }
    Ok(())
}

fn sync(directory: &File, display: &Path) -> io::Result<()> {
    validate_held_directory(directory, display)?;
    octopus_file_storage::sync_directory_ordered(display)?;
    validate_held_directory(directory, display)
}

pub(super) fn ensure_private_subdirectory_at(
    parent: &File,
    display: &Path,
    name: &str,
) -> Result<File, String> {
    let child = display.join(name);
    let result = || {
        validate_held_directory(parent, display)?;
        let dir = match fs::create_private_child(parent, name.as_ref(), true) {
            Ok(dir) => {
                sync(parent, display)?;
                dir
            }
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {
                fs::open_child(parent, name.as_ref(), true)?
            }
            Err(error) => return Err(error),
        };
        validate_held_directory(&dir, &child)?;
        Ok(dir)
    };
    result().map_err(|error| failure(&child, error))
}

fn checked_file(file: File) -> io::Result<File> {
    fs::verify_private_file(&file)?;
    if fs::links(&file)? != 1 {
        return Err(io::Error::other("state file has extra links"));
    }
    Ok(file)
}

pub(super) fn open_state_lock(directory: &File, display: &Path) -> Result<File, String> {
    let name = OsStr::new(STATE_LOCK_FILE);
    let result = || {
        validate_held_directory(directory, display)?;
        let file = match fs::create_private_child(directory, name, false) {
            Ok(file) => {
                file.sync_all()?;
                sync(directory, display)?;
                file
            }
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {
                fs::open_child(directory, name, false)?
            }
            Err(error) => return Err(error),
        };
        checked_file(file)
    };
    result().map_err(|error| failure(&display.join(name), error))
}

pub(super) fn lock_state_file(file: &File) -> Result<(), String> {
    file.lock()
        .map_err(|error| format!("remote exec durable state lock cannot be acquired: {error}"))
}

fn opened(directory: &File, name: &OsStr) -> io::Result<File> {
    checked_file(fs::open_child(directory, name, false)?)
}

fn stable(file: &File) -> io::Result<((u64, u64), u64, i64)> {
    Ok((
        fs::identity(file)?,
        file.metadata()?.len(),
        fs::change_time(file)?,
    ))
}

pub(super) fn read_json_at<T: for<'de> Deserialize<'de>>(
    directory: &File,
    display: &Path,
    leaf_text: &str,
) -> Result<Option<T>, String> {
    let name = OsStr::new(leaf_text);
    let result = || {
        validate_held_directory(directory, display)?;
        let mut file = match opened(directory, name) {
            Ok(file) => file,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
        let before = stable(&file)?;
        if before.1 > MAX_RECORD_BYTES {
            return Err(io::Error::other("record exceeds maximum durable size"));
        }
        let mut bytes = Vec::new();
        (&mut file)
            .take(MAX_RECORD_BYTES + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() as u64 != before.1
            || stable(&file)? != before
            || stable(&opened(directory, name)?)? != before
        {
            return Err(io::Error::other("file changed during read"));
        }
        validate_held_directory(directory, display)?;
        serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(io::Error::other)
    };
    result().map_err(|error| failure(&display.join(name), error))
}

pub(super) fn write_json_at<T: Serialize>(
    directory: &File,
    display: &Path,
    leaf_text: &str,
    value: &T,
) -> Result<(), String> {
    let bytes = serde_json::to_vec(value).map_err(|error| error.to_string())?;
    if bytes.len() as u64 > MAX_RECORD_BYTES {
        return Err(format!(
            "remote exec record exceeds {MAX_RECORD_BYTES} bytes"
        ));
    }
    let sequence = NEXT_TEMP
        .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |value| {
            value.checked_add(1)
        })
        .map_err(|_| "remote exec temporary record sequence is exhausted")?;
    let temporary = format!(
        ".write.{}.{}.{sequence}.tmp",
        safe_fragment(leaf_text),
        std::process::id()
    );
    let staged = OsStr::new(&temporary);
    let name = OsStr::new(leaf_text);
    let result = || {
        validate_held_directory(directory, display)?;
        let mut file = checked_file(fs::create_private_child(directory, staged, false)?)?;
        let identity = fs::identity(&file)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        drop(file);
        let staged_record = opened(directory, staged)?;
        if fs::identity(&staged_record)? != identity
            || staged_record.metadata()?.len() != bytes.len() as u64
        {
            return Err(io::Error::other("staged record changed before publication"));
        }
        match opened(directory, name) {
            Ok(_) => {}
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        fs::rename_child(directory, staged, name, true)?;
        let published = opened(directory, name)?;
        if fs::identity(&published)? != identity
            || published.metadata()?.len() != bytes.len() as u64
        {
            return Err(io::Error::other(
                "published record differs from staged record",
            ));
        }
        sync(directory, display)
    };
    result().map_err(|error| failure(&display.join(name), error))
}

pub(super) fn remove_record_at(
    directory: &File,
    display: &Path,
    leaf_text: &str,
) -> Result<(), String> {
    let name = OsStr::new(leaf_text);
    let result = || {
        validate_held_directory(directory, display)?;
        let opened_record = match opened(directory, name) {
            Ok(file) => file,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error),
        };
        if stable(&opened_record)? != stable(&opened(directory, name)?)? {
            return Err(io::Error::other("file changed before removal"));
        }
        drop(opened_record);
        fs::remove_child(directory, name)?;
        sync(directory, display)
    };
    result().map_err(|error| failure(&display.join(name), error))
}

pub(super) fn read_directory_names(
    directory: &File,
    display: &Path,
) -> Result<Vec<String>, String> {
    validate_held_directory(directory, display).map_err(|error| failure(display, error))?;
    let names = fs::names(directory, usize::MAX).map_err(|error| failure(display, error))?;
    validate_held_directory(directory, display).map_err(|error| failure(display, error))?;
    names
        .into_iter()
        .map(|name| {
            name.into_string()
                .map_err(|_| failure(display, "non-UTF-8 record name"))
        })
        .collect()
}
