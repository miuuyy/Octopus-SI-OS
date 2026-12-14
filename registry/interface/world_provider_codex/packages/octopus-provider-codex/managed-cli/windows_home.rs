use std::fs::{File, OpenOptions};
use std::io;
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::os::windows::io::AsRawHandle;
use std::path::{Component, Path, PathBuf, Prefix};

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetFileInformationByHandleEx(
        file: *mut std::ffi::c_void,
        class: i32,
        buffer: *mut std::ffi::c_void,
        length: u32,
    ) -> i32;
}

fn query<T>(directory: &File, class: i32, data: &mut [T]) -> io::Result<()> {
    let ok = unsafe {
        GetFileInformationByHandleEx(
            directory.as_raw_handle(),
            class,
            data.as_mut_ptr().cast(),
            std::mem::size_of_val(data) as u32,
        )
    };
    if ok == 0 { return Err(io::Error::last_os_error()); }
    Ok(())
}

fn open(path: &Path, directory: bool) -> io::Result<File> {
    const BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    let file = OpenOptions::new()
        .access_mode(0)
        .custom_flags(BACKUP_SEMANTICS | OPEN_REPARSE_POINT)
        .open(path)?;
    let info = file.metadata()?;
    let expected_kind = if directory { info.is_dir() } else { info.is_file() };
    if !expected_kind || info.file_attributes() & 0x400 != 0 {
        return Err(io::Error::other("Expected a plain Codex storage entry of the declared kind"));
    }
    Ok(file)
}

pub(super) fn canonicalize(path: &Path, directory: bool) -> io::Result<PathBuf> {
    const FILE_NAME_INFO: i32 = 2;
    const FILE_ID_INFO: i32 = 18;
    let drive = match path.components().next() {
        Some(Component::Prefix(prefix)) if path.is_absolute() => match prefix.kind() {
            Prefix::Disk(drive) | Prefix::VerbatimDisk(drive) => char::from(drive),
            _ => return Err(io::Error::other("Codex storage requires a local drive")),
        },
        _ => return Err(io::Error::other("Codex storage requires an absolute path")),
    };
    let pinned = open(path, directory)?;
    let mut name = vec![0u32; 16385];
    query(&pinned, FILE_NAME_INFO, &mut name)?;
    let bytes = name[0] as usize;
    if bytes < 2 || bytes % 2 != 0 || bytes > (name.len() - 1) * 4 {
        return Err(io::Error::other("Invalid Codex storage volume-relative name"));
    }
    let words = unsafe { std::slice::from_raw_parts(name[1..].as_ptr().cast::<u16>(), bytes / 2) };
    let relative = String::from_utf16(words).map_err(io::Error::other)?;
    if !relative.starts_with('\\') || relative.starts_with(r"\\") || relative.contains([':', '\0']) {
        return Err(io::Error::other("Invalid Codex storage volume-relative path"));
    }
    let canonical = PathBuf::from(format!(r"\\?\{drive}:{relative}"));
    let mut expected = [0u64; 3];
    let mut observed = [0u64; 3];
    query(&pinned, FILE_ID_INFO, &mut expected)?;
    query(&open(&canonical, directory)?, FILE_ID_INFO, &mut observed)?;
    if expected != observed {
        return Err(io::Error::other("Codex storage identity changed"));
    }
    Ok(canonical)
}
