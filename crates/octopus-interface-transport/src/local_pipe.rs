use std::io;
use std::os::windows::io::{IntoRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::time::Duration;

use octopus_verifiers::windows_process::{LocalPipeMode, open_local_pipe, pipe};
use tokio::net::windows::named_pipe::{NamedPipeClient, NamedPipeServer};
use tokio::sync::Mutex;
use windows_sys::Win32::Foundation::{
    ERROR_BROKEN_PIPE, ERROR_NO_DATA, ERROR_PIPE_BUSY, ERROR_PIPE_NOT_CONNECTED,
};

pub fn name(path: impl AsRef<Path>) -> io::Result<String> {
    pipe::name(path.as_ref())
}

fn open(path: &Path, mode: LocalPipeMode) -> io::Result<OwnedHandle> {
    match open_local_pipe(path, mode)? {
        Some(handle) => Ok(handle),
        None => pipe::open(path, mode),
    }
}

fn open_server(path: &Path, mode: LocalPipeMode) -> io::Result<NamedPipeServer> {
    let handle = open(path, mode)?;
    unsafe { NamedPipeServer::from_raw_handle(handle.into_raw_handle()) }
}

pub struct LocalListener {
    path: PathBuf,
    pending: Mutex<NamedPipeServer>,
}

impl LocalListener {
    pub fn bind(path: impl AsRef<Path>) -> io::Result<Self> {
        let path = path.as_ref().to_path_buf();
        let pending = Mutex::new(open_server(&path, LocalPipeMode::Bind)?);
        Ok(Self { path, pending })
    }

    pub async fn accept(&self) -> io::Result<(NamedPipeServer, ())> {
        let mut pending = self.pending.lock().await;
        loop {
            let connected = pending.connect().await;
            let next = loop {
                match open_server(&self.path, LocalPipeMode::Accept) {
                    Ok(server) => break server,
                    Err(error) if error.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) => {
                        tokio::time::sleep(Duration::from_millis(25)).await;
                    }
                    Err(error) => return Err(error),
                }
            };
            let accepted = std::mem::replace(&mut *pending, next);
            match connected {
                Ok(()) => return Ok((accepted, ())),
                Err(error)
                    if matches!(
                        error.raw_os_error().map(|n| n as u32),
                        Some(ERROR_BROKEN_PIPE | ERROR_NO_DATA | ERROR_PIPE_NOT_CONNECTED)
                    ) =>
                {
                    continue;
                }
                Err(error) => return Err(error),
            }
        }
    }
}

pub async fn connect(path: impl AsRef<Path>) -> io::Result<NamedPipeClient> {
    loop {
        match open(path.as_ref(), LocalPipeMode::Connect) {
            Ok(handle) => {
                return unsafe { NamedPipeClient::from_raw_handle(handle.into_raw_handle()) };
            }
            Err(error) if error.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) => {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            Err(error) => return Err(error),
        }
    }
}
