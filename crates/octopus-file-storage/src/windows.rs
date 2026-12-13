use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::io;
use std::mem::{offset_of, size_of};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::fs::MetadataExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use std::path::{Component, Path, PathBuf, Prefix};
use std::ptr::{null, null_mut};

use windows_sys::Wdk::Foundation::OBJECT_ATTRIBUTES;
use windows_sys::Wdk::Storage::FileSystem as nt;
use windows_sys::Win32::Foundation::{
    ERROR_ACCESS_DENIED, ERROR_LOCK_VIOLATION, ERROR_SHARING_VIOLATION,
    GENERIC_WRITE, INVALID_HANDLE_VALUE, OBJ_CASE_INSENSITIVE, OBJ_DONT_REPARSE,
    RtlNtStatusToDosError, STATUS_NO_MORE_FILES, UNICODE_STRING,
};
use windows_sys::Win32::Storage::FileSystem::*;
use windows_sys::Win32::System::IO::{DeviceIoControl, IO_STATUS_BLOCK};
use windows_sys::Win32::System::Ioctl::FSCTL_GET_REPARSE_POINT;
use windows_sys::Win32::System::SystemServices::IO_REPARSE_TAG_SYMLINK;

pub mod publication;
pub use publication::{
    delegated_preimage, delegated_remove_empty, has_publication_broker,
    is_delegated_publication_target,
};
mod security;
pub(crate) use security::install_publication_access;
pub(crate) use security::restricted;
pub use security::{
    PrivateSecurity, file_reader_name, lock_acl_changes, private_directory_blocks_inheritance, verify_kernel_owner,
    register_private_acl_peer_check, verify_private_directory,
    verify_private_directory_handle, verify_private_file, verify_running_directory, with_running_file,
    verify_private_host_directory, verify_private_host_file,
};
mod lock;
pub(crate) use lock::ObjectLock;
pub use lock::{
    bind_publication_lock, bound_publication_lock_path, prepare_publication_lock,
    publication_lock_path,
};

const SHARING: u32 = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
const QUERY: u32 = FILE_READ_ATTRIBUTES | SYNCHRONIZE;

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

pub(crate) fn operation(path: &Path, action: &str, error: io::Error) -> io::Error {
    io::Error::new(
        error.kind(),
        format!("{action} '{}': {error}", path.display()),
    )
}

fn checked(status: i32) -> io::Result<()> {
    if status < 0 {
        return Err(io::Error::from_raw_os_error(
            unsafe { RtlNtStatusToDosError(status) } as i32,
        ));
    }
    Ok(())
}

fn info(file: &File) -> io::Result<BY_HANDLE_FILE_INFORMATION> {
    let mut value = BY_HANDLE_FILE_INFORMATION::default();
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut value) } == 0 {
        let error = io::Error::last_os_error();
        return Err(io::Error::new(
            error.kind(),
            format!("GetFileInformationByHandle failed: {error}"),
        ));
    }
    Ok(value)
}

pub fn identity(file: &File) -> io::Result<(u64, u64)> {
    let value = info(file)?;
    let index = u64::from(value.nFileIndexHigh) << 32 | u64::from(value.nFileIndexLow);
    if index == 0 {
        return Err(invalid("filesystem returned no file index"));
    }
    Ok((value.dwVolumeSerialNumber.into(), index))
}

pub fn canonicalize(path: &Path) -> io::Result<PathBuf> {
    let absolute = if path.is_absolute() {
        normalize(path)?
    } else {
        normalize(&std::env::current_dir()?.join(path))?
    };
    let file = open_path(&absolute, 0, None)
        .map_err(|e| operation(&absolute, "open canonical object", e))?;
    let mut data = vec![0u32; 16385];
    let mut status = IO_STATUS_BLOCK::default();
    checked(unsafe {
        nt::NtQueryInformationFile(
            file.as_raw_handle(),
            &mut status,
            data.as_mut_ptr().cast(),
            size_of_val(data.as_slice()) as u32,
            nt::FileNameInformation,
        )
    })
    .map_err(|e| operation(path, "query volume-relative name", e))?;
    let size = data[0] as usize;
    if size < 2
        || size % 2 != 0
        || size + size_of::<u32>() > status.Information
        || size > size_of_val(&data[1..])
    {
        return Err(invalid("invalid native filename length"));
    }
    let relative = OsString::from_wide(unsafe {
        std::slice::from_raw_parts(data[1..].as_ptr().cast::<u16>(), size / 2)
    });
    let relative = relative
        .to_str()
        .ok_or_else(|| invalid("native filename is not Unicode"))?;
    if !relative.starts_with('\\') || relative.starts_with(r"\\") {
        return Err(invalid("native name is not volume relative"));
    }
    let letter = absolute.as_os_str().encode_wide().next().unwrap() as u8 as char;
    let result = PathBuf::from(format!(r"\\?\{letter}:{relative}"));
    let reopened =
        open_path(&result, 0, None).map_err(|e| operation(&result, "open canonical name", e))?;
    if identity(&reopened).map_err(|e| operation(&result, "identify canonical name", e))?
        != identity(&file).map_err(|e| operation(&absolute, "identify original name", e))?
    {
        return Err(invalid(
            "canonical name no longer matches the opened object",
        ));
    }
    Ok(result)
}

pub fn final_path(file: &File) -> io::Result<PathBuf> {
    handle_path(file, FILE_NAME_NORMALIZED)
}

fn handle_path(file: &File, flags: GETFINALPATHNAMEBYHANDLE_FLAGS) -> io::Result<PathBuf> {
    let container = restricted()?;
    let flags = if container {
        flags | VOLUME_NAME_NT
    } else {
        flags
    };
    let mut buffer = vec![0u16; 32768];
    let size = unsafe {
        GetFinalPathNameByHandleW(
            file.as_raw_handle(),
            buffer.as_mut_ptr(),
            buffer.len() as u32,
            flags,
        )
    };
    if size == 0 {
        return Err(io::Error::last_os_error());
    }
    if size as usize >= buffer.len() {
        return Err(invalid("storage path exceeds native limits"));
    }
    let actual = String::from_utf16(&buffer[..size as usize])
        .map_err(|_| invalid("storage name is not Unicode"))?;
    if container {
        for (drive, volume) in container_volumes()? {
            if let Some(relative) = actual.strip_prefix(volume).filter(|s| s.starts_with('\\')) {
                let path = normalize(Path::new(&format!("{drive}:{relative}")))?;
                if identity(&open_path(&path, 0, None)?)? != identity(file)? {
                    return Err(invalid("volume mapping changed for the opened file"));
                }
                return Ok(path);
            }
        }
        return Err(invalid(
            "opened file is outside this launch's local volumes",
        ));
    }
    normalize(Path::new(&actual))
}

pub fn links(file: &File) -> io::Result<u32> {
    Ok(info(file)?.nNumberOfLinks)
}

pub fn change_time(file: &File) -> io::Result<i64> {
    let mut value = FILE_BASIC_INFO::default();
    if unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileBasicInfo,
            (&raw mut value).cast(),
            size_of::<FILE_BASIC_INFO>() as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(value.ChangeTime)
}

fn valid_name(name: &OsStr) -> io::Result<Vec<u16>> {
    let value = name
        .to_str()
        .ok_or_else(|| invalid("path must contain valid Unicode"))?;
    if value.is_empty()
        || value.ends_with(['.', ' '])
        || value.contains(['/', '\\', ':', '"', '<', '>', '|', '?', '*'])
        || value.chars().any(|c| c.is_ascii_control())
    {
        return Err(invalid("expected one ordinary Windows path component"));
    }
    let stem = value
        .split('.')
        .next()
        .unwrap()
        .trim_end()
        .to_ascii_uppercase();
    if matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || ["COM", "LPT"].iter().any(|p| {
        stem.strip_prefix(p).is_some_and(|s| {
            matches!(
                s,
                "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
    }) {
        return Err(invalid("reserved Windows device name"));
    }
    let encoded: Vec<_> = name.encode_wide().collect();
    if encoded.len() > 255 {
        return Err(invalid(
            "filesystem component exceeds 255 UTF-16 code units",
        ));
    }
    Ok(encoded)
}

fn validate(file: File, directory: Option<bool>) -> io::Result<File> {
    let metadata = file
        .metadata()
        .map_err(|e| io::Error::new(e.kind(), format!("read storage handle attributes: {e}")))?;
    if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(invalid(
            "a reparse point is not an ordinary filesystem object",
        ));
    }
    if directory == Some(true) && !metadata.is_dir() {
        return Err(io::ErrorKind::NotADirectory.into());
    }
    if directory == Some(false) && !metadata.is_file() {
        return Err(invalid("expected an ordinary file"));
    }
    Ok(file)
}

fn raw_child(
    parent: &File,
    name: &OsStr,
    access: u32,
    disposition: u32,
    options: u32,
    security: Option<&PrivateSecurity>,
) -> io::Result<File> {
    open_native(
        Some(parent),
        &mut valid_name(name)?,
        access,
        SHARING,
        disposition,
        options,
        security,
    )
}

fn open_native(
    parent: Option<&File>,
    wide: &mut [u16],
    access: u32,
    sharing: u32,
    disposition: u32,
    options: u32,
    security: Option<&PrivateSecurity>,
) -> io::Result<File> {
    let length = u16::try_from(size_of_val(wide))
        .map_err(|_| invalid("Windows path exceeds the native name limit"))?;
    let object_name = UNICODE_STRING {
        Length: length,
        MaximumLength: length,
        Buffer: wide.as_mut_ptr(),
    };
    let attributes = OBJECT_ATTRIBUTES {
        Length: size_of::<OBJECT_ATTRIBUTES>() as u32,
        ObjectName: &object_name,
        RootDirectory: parent.map_or(null_mut(), AsRawHandle::as_raw_handle),
        Attributes: OBJ_CASE_INSENSITIVE
            | if parent.is_none() {
                OBJ_DONT_REPARSE
            } else {
                0
            },
        SecurityDescriptor: security.map_or(null(), |s| s.descriptor()),
        ..Default::default()
    };
    let mut result = null_mut();
    let mut status = IO_STATUS_BLOCK::default();
    checked(unsafe {
        nt::NtCreateFile(
            &mut result,
            access | QUERY,
            &attributes,
            &mut status,
            null(),
            FILE_ATTRIBUTE_NORMAL,
            sharing,
            disposition,
            options
                | nt::FILE_SYNCHRONOUS_IO_NONALERT
                | if disposition == nt::FILE_CREATE {
                    0
                } else {
                    nt::FILE_OPEN_REPARSE_POINT
                },
            null(),
            0,
        )
    }).map_err(|error| {
        if error.kind()!=io::ErrorKind::PermissionDenied { return error; }
        let name=String::from_utf16_lossy(wide);
        io::Error::new(error.kind(),format!("NtCreateFile denied '{name}' (access {:#x}, disposition {disposition:#x}, options {options:#x}): {error}",access|QUERY))
    })?;
    Ok(unsafe { File::from_raw_handle(result) })
}

pub fn open_child(parent: &File, name: &OsStr, directory: bool) -> io::Result<File> {
    let options = if directory {
        0
    } else {
        nt::FILE_NON_DIRECTORY_FILE
    };
    validate(
        raw_child(
            parent,
            name,
            FILE_GENERIC_READ,
            nt::FILE_OPEN,
            options,
            None,
        )?,
        Some(directory),
    )
}

pub(crate) fn inspect_child(parent: &File, name: &OsStr) -> io::Result<File> {
    raw_child(parent, name, 0, nt::FILE_OPEN, 0, None)
}

fn root_and_names(path: &Path) -> io::Result<(PathBuf, Vec<&OsStr>)> {
    let mut components = path.components();
    let drive = match components.next() {
        Some(Component::Prefix(prefix)) => match prefix.kind() {
            Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => letter,
            _ => return Err(invalid("publication requires a local drive")),
        },
        _ => return Err(invalid("publication requires an absolute drive path")),
    };
    if components.next() != Some(Component::RootDir) {
        return Err(invalid("publication requires a drive root"));
    }
    let root = PathBuf::from(format!("{}:\\", drive as char));
    let names = components
        .map(|item| match item {
            Component::Normal(name) => Ok(name),
            _ => Err(invalid("parent and current components are not valid here")),
        })
        .collect::<io::Result<_>>()?;
    Ok((root, names))
}

pub fn normalize(path: &Path) -> io::Result<PathBuf> {
    let (mut result, names) = root_and_names(path)?;
    for name in names {
        valid_name(name)?;
        result.push(name);
    }
    Ok(result)
}

pub const LOCAL_VOLUMES: &str = "OCTOPUS_WINDOWS_LOCAL_VOLUMES";
type Volumes = std::collections::BTreeMap<char, String>;

fn validate_volume(volume: &str) -> io::Result<()> {
    if !volume
        .strip_prefix(r"\Device\HarddiskVolume")
        .is_some_and(|index| !index.is_empty() && index.bytes().all(|n| n.is_ascii_digit()))
    {
        return Err(invalid(
            "storage requires a local volume, without a redirected drive",
        ));
    }
    Ok(())
}

fn drive_letter(root: &Path) -> char {
    root.as_os_str().encode_wide().next().unwrap() as u8 as char
}

fn host_volume(letter: char) -> io::Result<String> {
    let drive = [letter as u16, b':' as u16, 0];
    let mut device = [0u16; 512];
    let count =
        unsafe { QueryDosDeviceW(drive.as_ptr(), device.as_mut_ptr(), device.len() as u32) };
    if count == 0 {
        return Err(operation(
            Path::new(&format!("{letter}:")),
            "QueryDosDeviceW",
            io::Error::last_os_error(),
        ));
    }
    let end = device[..count as usize]
        .iter()
        .position(|c| *c == 0)
        .ok_or_else(|| invalid("invalid drive mapping"))?;
    let volume =
        String::from_utf16(&device[..end]).map_err(|_| invalid("invalid native volume path"))?;
    validate_volume(&volume)?;
    Ok(volume)
}

pub fn authorized_volumes<'a>(paths: impl IntoIterator<Item = &'a PathBuf>) -> io::Result<String> {
    if restricted()? {
        return Err(invalid("only the Windows host can provide a drive mapping"));
    }
    let mut volumes = Volumes::new();
    for path in paths {
        let (root, _) = root_and_names(path)?;
        let letter = drive_letter(&root);
        if let std::collections::btree_map::Entry::Vacant(slot) = volumes.entry(letter) {
            slot.insert(host_volume(letter)?);
        }
    }
    serde_json::to_string(&volumes).map_err(io::Error::other)
}

fn container_volumes() -> io::Result<&'static Volumes> {
    static VOLUMES: std::sync::OnceLock<io::Result<Volumes>> = std::sync::OnceLock::new();
    VOLUMES
        .get_or_init(|| {
            let json = std::env::var(LOCAL_VOLUMES)
                .map_err(|e| invalid(&format!("AppContainer needs the host drive mapping: {e}")))?;
            let map: Volumes = serde_json::from_str(&json).map_err(io::Error::other)?;
            for (drive, volume) in &map {
                if !drive.is_ascii_uppercase() {
                    return Err(invalid("invalid local drive letter"));
                }
                validate_volume(volume)?;
            }
            Ok(map)
        })
        .as_ref()
        .map_err(|e| io::Error::new(e.kind(), e.to_string()))
}

fn resolve_volume(letter: char) -> io::Result<String> {
    if !restricted()? {
        return host_volume(letter);
    }
    container_volumes()?.get(&letter).cloned().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("drive {letter}: is outside this launch's local volumes"),
        )
    })
}

fn open_path(path: &Path, access: u32, directory: Option<bool>) -> io::Result<File> {
    let (root, names) = root_and_names(path)?;
    let mut native: Vec<_> = resolve_volume(drive_letter(&root))?
        .encode_utf16()
        .collect();

    if names.is_empty() {
        native.push(b'\\' as u16);
    }
    for name in names {
        native.push(b'\\' as u16);
        native.extend(valid_name(name)?);
    }
    let options = if directory == Some(false) {
        nt::FILE_NON_DIRECTORY_FILE
    } else {
        0
    };
    let options = if access & FILE_WRITE_DATA != 0 {
        options | nt::FILE_WRITE_THROUGH
    } else {
        options
    };
    validate(
        open_native(None, &mut native, access, SHARING, nt::FILE_OPEN, options, None)?,
        directory,
    )
    .map_err(|e| operation(path, "validate opened storage", e))
}

fn walk(path: &Path, last_access: u32) -> io::Result<File> {
    open_path(path, last_access, Some(true))
}

pub(crate) fn ancestor(path: &Path) -> io::Result<File> {
    walk(path, 0)
}

pub(crate) fn child_ancestor(parent: &File, name: &OsStr) -> io::Result<File> {
    validate(inspect_child(parent, name)?, Some(true))
}

pub fn open_directory(path: &Path) -> io::Result<File> {
    walk(path, FILE_GENERIC_READ | FILE_TRAVERSE)
}

fn parent(path: &Path) -> io::Result<(File, &OsStr)> {
    let name = path
        .file_name()
        .ok_or_else(|| invalid("expected a child path"))?;
    Ok((walk(path.parent().unwrap(), 0)?, name))
}

pub(crate) fn inspect(path: &Path) -> io::Result<File> {
    open_path(path, 0, None)
}

pub fn open_regular(path: &Path) -> io::Result<File> {
    open_path(path, FILE_GENERIC_READ, Some(false))
}

fn wait_for_handles<T>(
    retryable: &[u32],
    mut attempt: impl FnMut() -> io::Result<T>,
) -> io::Result<T> {
    use std::time::{Duration, Instant};
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut delay = Duration::from_millis(2);
    loop {
        match attempt() {
            Err(err) if err.raw_os_error().is_some_and(|code| retryable.contains(&(code as u32)))
                && Instant::now() < deadline =>
            {
                std::thread::sleep(delay.min(deadline.saturating_duration_since(Instant::now())));
                delay = (delay * 2).min(Duration::from_millis(64));
            }
            result => return result,
        }
    }
}

pub fn open_stable_reader(path: &Path) -> io::Result<File> {
    let pinned = open_regular(path)?;
    wait_for_handles(&[ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION], || {
        try_checked_access(path, &pinned, FILE_GENERIC_READ, FILE_SHARE_READ)
    }).map_err(|error| operation(path, "open stable reader", error))
}

fn create(
    path: &Path,
    disposition: u32,
    access: u32,
    directory: bool,
    security: Option<&PrivateSecurity>,
) -> io::Result<File> {
    let (parent, name) = parent(path)?;
    let options = if directory {
        nt::FILE_DIRECTORY_FILE
    } else {
        nt::FILE_NON_DIRECTORY_FILE
    };
    validate(
        raw_child(
            &parent,
            name,
            access,
            disposition,
            options | nt::FILE_WRITE_THROUGH,
            security,
        )?,
        Some(directory),
    )
}

pub fn create_private_child(parent: &File, name: &OsStr, directory: bool) -> io::Result<File> {
    let security = PrivateSecurity::for_child(parent)?;
    let (access, options) = if directory {
        (FILE_GENERIC_READ, nt::FILE_DIRECTORY_FILE)
    } else {
        (
            FILE_GENERIC_READ | FILE_GENERIC_WRITE,
            nt::FILE_NON_DIRECTORY_FILE,
        )
    };
    let file = validate(
        raw_child(
            parent,
            name,
            access,
            nt::FILE_CREATE,
            options | nt::FILE_WRITE_THROUGH,
            Some(&security),
        )?,
        Some(directory),
    )?;
    if directory {
        verify_private_directory_handle(&file)?;
    } else {
        verify_private_file(&file)?;
    }
    Ok(file)
}

pub fn create_private_directory(path: &Path) -> io::Result<()> {
    let name = path
        .file_name()
        .ok_or_else(|| invalid("private storage needs a child path"))?;
    let dir = walk(path.parent().unwrap(), FILE_TRAVERSE | READ_CONTROL)?;
    create_private_child(&dir, name, true).map(drop)
}

pub fn create_private_temporary_child(parent: &File, name: &OsStr) -> io::Result<File> {
    let security = PrivateSecurity::for_child(parent)?;
    let file = validate(
        open_native(
            Some(parent),
            &mut valid_name(name)?,
            FILE_GENERIC_READ | FILE_GENERIC_WRITE | DELETE,
            FILE_SHARE_READ,
            nt::FILE_CREATE,
            nt::FILE_NON_DIRECTORY_FILE | nt::FILE_DELETE_ON_CLOSE,
            Some(&security),
        )?,
        Some(false),
    )?;
    verify_private_file(&file)?;
    Ok(file)
}

pub fn create_private_file(path: &Path) -> io::Result<File> {
    let name = path
        .file_name()
        .ok_or_else(|| invalid("private storage needs a child path"))?;
    let dir = walk(path.parent().unwrap(), FILE_TRAVERSE | READ_CONTROL)?;
    create_private_child(&dir, name, false)
}

pub fn rename_child(parent: &File, from: &OsStr, to: &OsStr, replace: bool) -> io::Result<()> {
    let file = mutable_child(parent, from, false)?;
    rename_at(&file, parent, to, replace)
}

pub fn remove_child(parent: &File, name: &OsStr) -> io::Result<()> {
    unlink_handle(&mutable_child(parent, name, false)?)
}

pub fn create_new(path: &Path) -> io::Result<File> {
    create(
        path,
        nt::FILE_CREATE,
        FILE_GENERIC_READ | FILE_GENERIC_WRITE,
        false,
        None,
    )
}

pub fn open_regular_rw(path: &Path) -> io::Result<File> {
    open_path(path, FILE_GENERIC_READ | FILE_GENERIC_WRITE, Some(false))
}

pub fn pin_for_reclamation(parent: &File, name: &OsStr) -> io::Result<File> {
    let current = validate(inspect_child(parent, name)?, None)?;
    let directory = current.metadata()?.is_dir();
    let expected = identity(&current)?;
    let access = if directory { DELETE | FILE_LIST_DIRECTORY | FILE_TRAVERSE } else { DELETE };
    let mut wide = valid_name(name)?;
    let handle = wait_for_handles(&[ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION], || {
        open_native(
            Some(parent),
            &mut wide,
            access,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            nt::FILE_OPEN,
            nt::FILE_WRITE_THROUGH,
            None,
        )
    })?;
    let pinned = validate(handle, Some(directory))?;
    if identity(&pinned)? != expected {
        return Err(invalid("entry changed while waiting to reclaim it"));
    }
    Ok(pinned)
}

pub fn open_child_for_removal(parent: &File, name: &OsStr) -> io::Result<File> {
    validate(
        raw_child(
            parent,
            name,
            FILE_GENERIC_READ | DELETE,
            nt::FILE_OPEN,
            nt::FILE_WRITE_THROUGH,
            None,
        )?,
        Some(false),
    )
}

pub fn open_or_create(path: &Path) -> io::Result<File> {
    create(
        path,
        nt::FILE_OPEN_IF,
        FILE_GENERIC_READ | FILE_GENERIC_WRITE,
        false,
        None,
    )
}

pub fn open_append(path: &Path) -> io::Result<File> {
    create(path, nt::FILE_OPEN_IF, FILE_APPEND_DATA, false, None)
}

pub fn create_directory(path: &Path) -> io::Result<()> {
    create(path, nt::FILE_CREATE, FILE_GENERIC_READ, true, None).map(drop)
}

pub fn names(directory: &File, limit: usize) -> io::Result<Vec<OsString>> {
    let mut entries = Vec::new();
    let mut words = vec![0u64; 8192];
    let size = size_of_val(words.as_slice());
    let mut restart = true;
    loop {
        let mut block = IO_STATUS_BLOCK::default();
        let status = unsafe {
            nt::NtQueryDirectoryFile(
                directory.as_raw_handle(),
                null_mut(),
                None,
                null(),
                &mut block,
                words.as_mut_ptr().cast(),
                size as u32,
                nt::FileNamesInformation,
                false,
                null(),
                restart,
            )
        };
        if status == STATUS_NO_MORE_FILES {
            break;
        }
        checked(status)?;
        let used = block.Information;
        if used > size || used == 0 {
            return Err(invalid("invalid directory listing size"));
        }
        let data = unsafe { std::slice::from_raw_parts(words.as_ptr().cast::<u8>(), used) };
        restart = false;
        let mut remaining = data;
        loop {
            let head = remaining
                .get(..12)
                .ok_or_else(|| invalid("incomplete directory entry"))?;
            let next = u32::from_ne_bytes(head[0..4].try_into().unwrap()) as usize;
            let len = u32::from_ne_bytes(head[8..12].try_into().unwrap()) as usize;
            if len == 0 || len > 510 || !len.is_multiple_of(2) {
                return Err(invalid("invalid directory entry name size"));
            }
            let name = remaining
                .get(12..12 + len)
                .ok_or_else(|| invalid("incomplete directory name"))?;
            let wide: Vec<_> = name
                .chunks_exact(2)
                .map(|w| u16::from_ne_bytes([w[0], w[1]]))
                .collect();
            let item = OsString::from_wide(&wide);
            if item != "." && item != ".." {
                if entries.len() >= limit {
                    return Err(invalid("directory membership exceeds its manifest bound"));
                }
                valid_name(&item)?;
                entries.push(item);
            }
            if next == 0 {
                break;
            }
            if next < 12 + len || next >= remaining.len() {
                return Err(invalid("invalid directory entry offset"));
            }
            remaining = &remaining[next..];
        }
    }
    entries.sort();
    Ok(entries)
}

pub(crate) fn link_target(parent: &File, name: &OsStr) -> io::Result<Vec<u8>> {
    let handle = inspect_child(parent, name)?;
    let mut buf = vec![0u8; 16384];
    let mut used = 0u32;
    if unsafe {
        DeviceIoControl(
            handle.as_raw_handle(),
            FSCTL_GET_REPARSE_POINT,
            null(),
            0,
            buf.as_mut_ptr().cast(),
            buf.len() as u32,
            &mut used,
            null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    if used < 20 || u32::from_ne_bytes(buf[..4].try_into().unwrap()) != IO_REPARSE_TAG_SYMLINK {
        return Err(invalid(
            "directory publication rejects non-symlink reparse points",
        ));
    }
    let offset = 20 + usize::from(u16::from_ne_bytes([buf[8], buf[9]]));
    let length = usize::from(u16::from_ne_bytes([buf[10], buf[11]]));
    if length == 0 || !(offset | length).is_multiple_of(2) || offset + length > used as usize {
        return Err(invalid("invalid reparse point data"));
    }
    let wide: Vec<_> = buf[offset..offset + length]
        .chunks_exact(2)
        .map(|w| u16::from_ne_bytes([w[0], w[1]]))
        .collect();
    let target = String::from_utf16(&wide).map_err(|_| invalid("symlink target is not Unicode"))?;
    if let Some(path) = target.strip_prefix(r"\??\") {
        if let Some(rest) = path.strip_prefix(r"UNC\") {
            return Ok(format!(r"\\{rest}").into_bytes());
        }
        if path.as_bytes().get(1) == Some(&b':') && path.as_bytes()[0].is_ascii_alphabetic() {
            return Ok(path.as_bytes().to_vec());
        }
    }
    Ok(target.into_bytes())
}

fn set_name(file: &File, dir: &File, name: &OsStr, information: i32, flags: u32) -> io::Result<()> {
    let wide = valid_name(name)?;
    let length = wide.len() * 2;
    let offset = offset_of!(nt::FILE_RENAME_INFORMATION, FileName);
    let size = (offset + length).max(size_of::<nt::FILE_RENAME_INFORMATION>());
    let mut storage = vec![0usize; size.div_ceil(size_of::<usize>())];
    let ptr = storage.as_mut_ptr().cast::<nt::FILE_RENAME_INFORMATION>();
    unsafe {
        (*ptr).Anonymous.Flags = flags;
        (*ptr).RootDirectory = dir.as_raw_handle();
        (*ptr).FileNameLength = length as u32;
        std::ptr::copy_nonoverlapping(
            wide.as_ptr(),
            storage.as_mut_ptr().cast::<u8>().add(offset).cast(),
            wide.len(),
        );
    }
    let mut result = IO_STATUS_BLOCK::default();
    checked(unsafe {
        nt::NtSetInformationFile(
            file.as_raw_handle(),
            &mut result,
            ptr.cast(),
            size as u32,
            information,
        )
    })
}

pub(crate) fn rename_at(
    source: &File,
    dest_parent: &File,
    dest_name: &OsStr,
    replace: bool,
) -> io::Result<()> {
    let flags = if replace {
        nt::FILE_RENAME_REPLACE_IF_EXISTS | nt::FILE_RENAME_POSIX_SEMANTICS
    } else {
        0
    };
    set_name(
        source,
        dest_parent,
        dest_name,
        nt::FileRenameInformationEx,
        flags,
    )
}

pub(crate) fn mutable_child(parent: &File, name: &OsStr, directory: bool) -> io::Result<File> {
    validate(
        raw_child(
            parent,
            name,
            DELETE,
            nt::FILE_OPEN,
            nt::FILE_WRITE_THROUGH,
            None,
        )?,
        Some(directory),
    )
}

pub fn publish_staged_directory(source: &Path, destination: &Path) -> io::Result<()> {
    if source.parent() != destination.parent() || source == destination {
        return Err(invalid("directory publication needs two distinct siblings"));
    }
    let (directory, name) = parent(source)?;
    let target = destination.file_name().ok_or_else(|| invalid("directory has no target name"))?;
    let staged = mutable_child(&directory, name, true)?;
    wait_for_handles(&[ERROR_ACCESS_DENIED, ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION], || {
        rename_at(&staged, &directory, target, false)
    })?;
    if identity(&staged)? != identity(&open_child(&directory, target, true)?)? {
        return Err(invalid("published directory no longer identifies the staged directory"));
    }
    Ok(())
}

pub fn rename(source: &Path, destination: &Path, replace: bool) -> io::Result<()> {
    let (src_parent, src_name) = parent(source)?;
    let src = validate(
        raw_child(
            &src_parent,
            src_name,
            DELETE,
            nt::FILE_OPEN,
            nt::FILE_WRITE_THROUGH,
            None,
        )?,
        None,
    )?;
    let (dst_parent, dst_name) = parent(destination)?;
    rename_at(&src, &dst_parent, dst_name, replace)
}

pub(crate) fn publish_link(
    stage: &Path,
    prepared: &File,
    destination: &Path,
    previous: &File,
) -> io::Result<()> {
    let _lock = lock_acl_changes()?;
    if identity(&open_regular(destination)?)? != identity(previous)? {
        return Err(invalid("publication predecessor changed during access preparation"));
    }
    security::set_publication_access(destination, stage, prepared, Some(previous))?;
    let name = destination
        .file_name()
        .ok_or_else(|| invalid("file publication requires a name"))?;
    let directory = walk(destination.parent().unwrap(), FILE_TRAVERSE)?;
    set_name(
        prepared,
        &directory,
        name,
        nt::FileLinkInformationEx,
        nt::FILE_LINK_REPLACE_IF_EXISTS | nt::FILE_LINK_POSIX_SEMANTICS,
    )
    .map_err(|e| {
        operation(
            destination,
            "FileLinkInformationEx replacing publication target",
            e,
        )
    })
}

pub fn hard_link(source: &Path, destination: &Path) -> io::Result<()> {
    let (src_parent, name) = parent(source)?;
    let handle = validate(
        raw_child(
            &src_parent,
            name,
            0,
            nt::FILE_OPEN,
            nt::FILE_WRITE_THROUGH,
            None,
        )?,
        Some(false),
    )?;
    let (dst_parent, dst_name) = parent(destination)?;
    set_name(&handle, &dst_parent, dst_name, nt::FileLinkInformation, 0)
}

pub fn unlink_handle(file: &File) -> io::Result<()> {
    let disposition = nt::FILE_DISPOSITION_INFORMATION_EX {
        Flags: nt::FILE_DISPOSITION_DELETE | nt::FILE_DISPOSITION_POSIX_SEMANTICS,
    };
    let mut result = IO_STATUS_BLOCK::default();
    checked(unsafe {
        nt::NtSetInformationFile(
            file.as_raw_handle(),
            &mut result,
            (&raw const disposition).cast(),
            size_of_val(&disposition) as u32,
            nt::FileDispositionInformationEx,
        )
    })
}

pub fn unlink_exact(
    parent: &File,
    name: &OsStr,
    directory: bool,
    expected: (u64, u64),
) -> io::Result<()> {
    let file = raw_child(
        parent,
        name,
        DELETE,
        nt::FILE_OPEN,
        nt::FILE_WRITE_THROUGH,
        None,
    )?;
    let metadata = file.metadata()?;
    if metadata.is_dir() != directory || identity(&file)? != expected {
        return Err(invalid(
            "reclamation entry differs from its original identity",
        ));
    }
    unlink_handle(&file)
}

pub fn remove_file(path: &Path) -> io::Result<()> {
    let (dir, name) = parent(path)?;
    unlink_handle(&mutable_child(&dir, name, false)?)
}

fn checked_access(path: &Path, pinned: &File, access: u32, sharing: u32) -> io::Result<File> {
    try_checked_access(path, pinned, access, sharing)
        .map_err(|error| operation(path, &format!("open pinned object with access {access:#x}"), error))
}

fn try_checked_access(path: &Path, pinned: &File, access: u32, sharing: u32) -> io::Result<File> {
    let path = normalize(path)?;
    let wide: Vec<u16> = r"\\?\"
        .encode_utf16()
        .chain(path.as_os_str().encode_wide())
        .chain([0])
        .collect();
    let raw = unsafe {
        CreateFileW(
            wide.as_ptr(),
            access | FILE_READ_ATTRIBUTES,
            sharing,
            null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            null_mut(),
        )
    };
    if raw == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    let file = validate(unsafe { File::from_raw_handle(raw) }, None)?;
    if identity(&file)? != identity(pinned)? {
        return Err(invalid(
            "storage name no longer identifies the pinned object",
        ));
    }
    Ok(file)
}

fn flush(file: &File) -> io::Result<()> {
    if unsafe { FlushFileBuffers(file.as_raw_handle()) } == 0 {
        let error = io::Error::last_os_error();
        return Err(io::Error::new(
            error.kind(),
            format!("FlushFileBuffers failed on pinned storage: {error}"),
        ));
    }
    Ok(())
}

pub(crate) fn sync_at(path: &Path, pinned: &File) -> io::Result<()> {
    flush(&checked_access(path, pinned, GENERIC_WRITE, SHARING)?)
}

pub(crate) fn sync(file: &File) -> io::Result<()> {
    let mut access = nt::FILE_ACCESS_INFORMATION::default();
    let mut status = IO_STATUS_BLOCK::default();
    checked(unsafe {
        nt::NtQueryInformationFile(
            file.as_raw_handle(),
            &mut status,
            (&raw mut access).cast(),
            size_of_val(&access) as u32,
            nt::FileAccessInformation,
        )
    })?;
    if access.AccessFlags & FILE_GENERIC_WRITE == FILE_GENERIC_WRITE {
        return flush(file);
    }
    sync_at(&handle_path(file, FILE_NAME_OPENED)?, file)
}
