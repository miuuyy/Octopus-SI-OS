use super::job::{checked, owned};
use super::{pipe, LaunchPolicy, LocalPipeMode};
use octopus_file_storage::windows::normalize;
use serde::{Deserialize, Serialize};
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::windows::io::{AsRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};
use std::sync::{Mutex, OnceLock};
use windows_sys::Win32::Foundation::{
    DuplicateHandle, SetHandleInformation, DUPLICATE_SAME_ACCESS, ERROR_ACCESS_DENIED, HANDLE,
    HANDLE_FLAG_INHERIT,
};
use windows_sys::Win32::Storage::FileSystem::{GetFileType, FILE_TYPE_PIPE};
use windows_sys::Win32::System::Pipes::CreatePipe;
use windows_sys::Win32::System::Threading::GetCurrentProcess;

const INHERITED: &str = "OCTOPUS_PRIVATE_PIPE_TRANSPORT";
const MAX_REQUEST: usize = 1 << 17;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    path: PathBuf,
    mode: LocalPipeMode,
}

struct Channel {
    input: File,
    output: File,
}

pub(super) struct Endpoint {
    parent: Channel,
    child: Channel,
}

fn channel() -> io::Result<(File, File)> {
    let mut reader = null_mut();
    let mut writer = null_mut();
    checked(unsafe { CreatePipe(&mut reader, &mut writer, null(), 0) })?;
    Ok((owned(reader)?.into(), owned(writer)?.into()))
}

impl Endpoint {
    pub fn create() -> io::Result<Self> {
        let (input, reply) = channel()?;
        let (request, output) = channel()?;
        let parent = Channel {
            input,
            output: reply,
        };
        let child = Channel {
            input: request,
            output,
        };
        for handle in [child.input.as_raw_handle(), child.output.as_raw_handle()] {
            checked(unsafe {
                SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)
            })?;
        }
        Ok(Self { parent, child })
    }

    pub fn inherit(&self, handles: &mut Vec<HANDLE>) {
        let input = self.child.input.as_raw_handle();
        let output = self.child.output.as_raw_handle();
        handles.extend([input, output]);
        std::env::set_var(INHERITED, format!("{}:{}", input as usize, output as usize));
    }

    pub fn start(self, child: &OwnedHandle, policy: &LaunchPolicy) -> io::Result<()> {
        let target = child.try_clone()?;
        let roots = policy
            .write
            .iter()
            .map(|path| normalize(path))
            .collect::<io::Result<Vec<_>>>()?;
        let exact = policy
            .write_exact
            .difference(&policy.metadata_parents)
            .map(|p| normalize(p))
            .collect::<io::Result<Vec<_>>>()?;
        let mut channel = self.parent;
        std::thread::Builder::new()
            .name("octopus-local-pipes".into())
            .spawn(move || {
                while let Ok(request) = channel.receive() {
                    let answer = serve(request, &roots, &exact, &target);
                    let value = match answer {
                        Ok(raw) => raw as i64,
                        Err(err) => {
                            -i64::from(err.raw_os_error().unwrap_or(ERROR_ACCESS_DENIED as i32))
                        }
                    };
                    if channel.output.write_all(&value.to_le_bytes()).is_err() {
                        break;
                    }
                }
            })?;
        Ok(())
    }
}

fn serve(
    request: Request,
    roots: &[PathBuf],
    exact: &[PathBuf],
    target: &OwnedHandle,
) -> io::Result<usize> {
    let path = normalize(&request.path)?;
    if !roots.iter().any(|root| path.starts_with(root)) && !exact.contains(&path) {
        return Err(io::Error::from(io::ErrorKind::PermissionDenied));
    }
    let handle = pipe::open(&path, request.mode)?;
    let mut remote = null_mut();
    checked(unsafe {
        DuplicateHandle(
            GetCurrentProcess(),
            handle.as_raw_handle(),
            target.as_raw_handle(),
            &mut remote,
            0,
            0,
            DUPLICATE_SAME_ACCESS,
        )
    })?;
    Ok(remote as usize)
}

fn local_copy(value: &str) -> io::Result<File> {
    let raw = value.parse::<usize>().map_err(io::Error::other)? as HANDLE;
    if unsafe { GetFileType(raw) } != FILE_TYPE_PIPE {
        return Err(io::Error::other("invalid private pipe endpoint"));
    }
    checked(unsafe { SetHandleInformation(raw, HANDLE_FLAG_INHERIT, 0) })?;
    let process = unsafe { GetCurrentProcess() };
    let mut copy = null_mut();
    checked(unsafe {
        DuplicateHandle(
            process,
            raw,
            process,
            &mut copy,
            0,
            0,
            DUPLICATE_SAME_ACCESS,
        )
    })?;
    Ok(owned(copy)?.into())
}

impl Channel {
    fn inherited() -> io::Result<Option<Mutex<Self>>> {
        let Some(pair) = std::env::var_os(INHERITED) else {
            if super::restricted_parent()? {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "AppContainer has no local transport",
                ));
            }
            return Ok(None);
        };
        if !super::restricted_parent()? {
            return Err(io::Error::other(
                "private pipe endpoints outside AppContainer",
            ));
        }
        let (input, output) = pair
            .to_str()
            .and_then(|s| s.split_once(':'))
            .ok_or_else(|| io::Error::other("corrupt private pipe endpoints"))?;
        Ok(Some(Mutex::new(Self {
            input: local_copy(input)?,
            output: local_copy(output)?,
        })))
    }

    fn receive(&mut self) -> io::Result<Request> {
        let mut length = [0u8; 4];
        self.input.read_exact(&mut length)?;
        let size = u32::from_le_bytes(length) as usize;
        if size > MAX_REQUEST {
            return Err(io::Error::from(io::ErrorKind::InvalidData));
        }
        let mut request = vec![0; size];
        self.input.read_exact(&mut request)?;
        serde_json::from_slice(&request).map_err(io::Error::other)
    }

    fn open(&mut self, path: &Path, mode: LocalPipeMode) -> io::Result<OwnedHandle> {
        let request = serde_json::to_vec(&Request {
            path: normalize(path)?,
            mode,
        })
        .map_err(io::Error::other)?;
        if request.len() > MAX_REQUEST {
            return Err(io::Error::from(io::ErrorKind::InvalidInput));
        }
        self.output
            .write_all(&(request.len() as u32).to_le_bytes())?;
        self.output.write_all(&request)?;
        let mut response = [0; 8];
        self.input.read_exact(&mut response)?;
        let value = i64::from_le_bytes(response);
        if value < 0 {
            return Err(io::Error::from_raw_os_error(value.saturating_neg() as i32));
        }
        let raw = value as HANDLE;
        if unsafe { GetFileType(raw) } != FILE_TYPE_PIPE {
            return Err(io::Error::other(
                "local transport did not provide a pipe handle",
            ));
        }
        owned(raw)
    }
}

pub fn open_local_pipe(path: &Path, mode: LocalPipeMode) -> io::Result<Option<OwnedHandle>> {
    static CLIENT: OnceLock<io::Result<Option<Mutex<Channel>>>> = OnceLock::new();
    match CLIENT.get_or_init(Channel::inherited) {
        Err(error) => Err(io::Error::other(error.to_string())),
        Ok(None) => Ok(None),
        Ok(Some(channel)) => channel
            .lock()
            .map_err(|_| io::Error::other("local transport unavailable"))?
            .open(path, mode)
            .map(Some),
    }
}
