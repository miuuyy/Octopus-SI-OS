use octopus_file_storage::windows::{PrivateSecurity, normalize, verify_kernel_owner};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io;
use std::os::windows::io::OwnedHandle;
use std::path::Path;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{GENERIC_READ, GENERIC_WRITE};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, OPEN_EXISTING,
    PIPE_ACCESS_DUPLEX, SECURITY_IDENTIFICATION, SECURITY_SQOS_PRESENT,
};
use windows_sys::Win32::System::Pipes::{
    CreateNamedPipeW, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE,
    PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalPipeMode {
    Bind,
    Accept,
    Connect,
}

pub fn name(path: &Path) -> io::Result<String> {
    let path = normalize(path)?;
    let text = path.to_str().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "local pipe path is not Unicode",
        )
    })?;
    let digest = Sha256::digest(text.to_ascii_lowercase().as_bytes());
    Ok(format!(r"\\.\pipe\octopus-{}", hex::encode(digest)))
}

pub fn open(path: &Path, mode: LocalPipeMode) -> io::Result<OwnedHandle> {
    let name: Vec<u16> = name(path)?.encode_utf16().chain([0]).collect();
    let private = PrivateSecurity::new()?;
    let handle = match mode {
        LocalPipeMode::Connect => unsafe {
            CreateFileW(
                name.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                0,
                null(),
                OPEN_EXISTING,
                FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
                null_mut(),
            )
        },
        LocalPipeMode::Bind | LocalPipeMode::Accept => {
            let first = if mode == LocalPipeMode::Bind {
                FILE_FLAG_FIRST_PIPE_INSTANCE
            } else {
                0
            };
            unsafe {
                CreateNamedPipeW(
                    name.as_ptr(),
                    PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | first,
                    PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                    PIPE_UNLIMITED_INSTANCES,
                    65536,
                    65536,
                    0,
                    private.attributes(),
                )
            }
        }
    };
    let handle = super::job::owned(handle)?;
    if mode == LocalPipeMode::Connect {
        verify_kernel_owner(&handle, &private)?;
    }
    Ok(handle)
}
