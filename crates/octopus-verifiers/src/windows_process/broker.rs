use super::job::{checked, owned};
use super::{delegation, pipe, LaunchPolicy, LocalPipeMode};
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
const MAX_FRAME: usize = 1 << 17;
type DelegationReply = Result<delegation::Attached, String>;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
enum Request {
    Open { path: PathBuf, mode: LocalPipeMode },
    Delegate(delegation::Attach),
    Peer { sid: String, file: usize, reader: bool },
}

struct Channel {
    input: File,
    output: File,
}

pub(super) struct Endpoint {
    parent: Channel,
    child: Channel,
}

pub(super) fn channel() -> io::Result<(File, File)> {
    let mut reader = null_mut();
    let mut writer = null_mut();
    checked(unsafe { CreatePipe(&mut reader, &mut writer, null(), 0) })?;
    Ok((owned(reader)?.into(), owned(writer)?.into()))
}

impl Endpoint {
    pub fn create() -> io::Result<Self> {
        let (request_reader, request_writer) = channel()?;
        let (reply_reader, reply_writer) = channel()?;
        let parent = Channel {
            input: request_reader,
            output: reply_writer,
        };
        let child = Channel {
            input: reply_reader,
            output: request_writer,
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

    pub fn start(
        self,
        child: &OwnedHandle,
        policy: &LaunchPolicy,
        delegation: Option<delegation::Host>,
    ) -> io::Result<()> {
        std::env::remove_var(INHERITED);
        let owner = policy
            .owner_sid
            .clone()
            .or_else(|| delegation.as_ref().map(|host| host.owner().to_owned()));
        let target = child.try_clone()?;
        let roots = policy
            .write
            .iter()
            .map(|path| normalize(path))
            .collect::<io::Result<Vec<_>>>()?;
        let exact = policy
            .write_exact
            .difference(&policy.metadata_parents)
            .filter(|_| policy.publications.is_empty())
            .map(|p| normalize(p))
            .collect::<io::Result<Vec<_>>>()?;
        if !policy.connect.is_empty() && (!policy.local_ipc || policy.owner_sid.is_none()) {
            return Err(io::Error::new(io::ErrorKind::PermissionDenied, "unverified local connection"));
        }
        let connect = policy.connect.clone();
        let mut channel = self.parent;
        std::thread::Builder::new()
            .name("octopus-local-pipes".into())
            .spawn(move || {
                while let Ok(request) = channel.receive::<Request>() {
                    let answer = match request {
                        Request::Open { path, mode } => serve(path, mode, &roots, &exact, &connect, &target),
                        Request::Delegate(attach) => {
                            let reply: DelegationReply = match &delegation {
                                Some(host) => {
                                    host.accept(&target, attach).map_err(|e| e.to_string())
                                }
                                None => Err("Windows tool delegation is not authorized".into()),
                            };
                            if channel.send(&reply).is_err() {
                                break;
                            }
                            continue;
                        }
                        Request::Peer { sid, file, reader } => match &owner {
                            Some(owner) => {
                                super::peers::allowed(owner, &sid, &target, file, reader).map(usize::from)
                            }
                            None => Ok(0),
                        },
                    };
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
    path: PathBuf,
    mode: LocalPipeMode,
    roots: &[PathBuf],
    exact: &[PathBuf],
    connect: &std::collections::BTreeSet<PathBuf>,
    target: &OwnedHandle,
) -> io::Result<usize> {
    let path = normalize(&path)?;
    let declared = mode == LocalPipeMode::Connect && connect.contains(&path);
    if !declared && !roots.iter().any(|root| path.starts_with(root)) && !exact.contains(&path) {
        return Err(io::Error::from(io::ErrorKind::PermissionDenied));
    }
    let handle = pipe::open(&path, mode)?;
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

fn inherited_pipe(raw: HANDLE) -> io::Result<File> {
    if unsafe { GetFileType(raw) } != FILE_TYPE_PIPE {
        return Err(io::Error::other("invalid private pipe endpoint"));
    }
    checked(unsafe { SetHandleInformation(raw, HANDLE_FLAG_INHERIT, 0) })?;
    // The process singleton takes ownership of each inherited handle exactly once.
    Ok(owned(raw)?.into())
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
        let input = input.parse::<usize>().map_err(io::Error::other)?;
        let output = output.parse::<usize>().map_err(io::Error::other)?;
        if input == output || input as isize <= 0 || output as isize <= 0 {
            return Err(io::Error::other("invalid broker pipe pair"));
        }
        std::env::remove_var(INHERITED);
        Ok(Some(Mutex::new(Self {
            input: inherited_pipe(input as HANDLE)?,
            output: inherited_pipe(output as HANDLE)?,
        })))
    }

    fn receive<T: serde::de::DeserializeOwned>(&mut self) -> io::Result<T> {
        let mut length = [0u8; 4];
        self.input.read_exact(&mut length)?;
        let size = u32::from_le_bytes(length) as usize;
        if size > MAX_FRAME {
            return Err(io::Error::from(io::ErrorKind::InvalidData));
        }
        let mut request = vec![0; size];
        self.input.read_exact(&mut request)?;
        serde_json::from_slice(&request).map_err(io::Error::other)
    }

    fn send(&mut self, message: &impl Serialize) -> io::Result<()> {
        let bytes = serde_json::to_vec(message).map_err(io::Error::other)?;
        if bytes.len() > MAX_FRAME {
            return Err(io::Error::from(io::ErrorKind::InvalidInput));
        }
        self.output.write_all(&(bytes.len() as u32).to_le_bytes())?;
        self.output.write_all(&bytes)
    }

    fn submit(&mut self, request: Request) -> io::Result<usize> {
        self.send(&request)?;
        let mut response = [0; 8];
        self.input.read_exact(&mut response)?;
        let value = i64::from_le_bytes(response);
        if value < 0 {
            return Err(io::Error::from_raw_os_error(value.saturating_neg() as i32));
        }
        Ok(value as usize)
    }
}

fn client() -> io::Result<Option<&'static Mutex<Channel>>> {
    static CLIENT: OnceLock<io::Result<Option<Mutex<Channel>>>> = OnceLock::new();
    match CLIENT.get_or_init(Channel::inherited) {
        Err(error) => Err(io::Error::other(error.to_string())),
        Ok(channel) => Ok(channel.as_ref()),
    }
}

fn required_client() -> io::Result<&'static Mutex<Channel>> {
    client()?
        .ok_or_else(|| io::Error::other("delegation requires a private Windows authority channel"))
}

pub(super) fn require_client() -> io::Result<()> {
    required_client().map(|_| ())
}

fn submit(request: Request) -> io::Result<Option<usize>> {
    let Some(channel) = client()? else {
        return Ok(None);
    };
    channel
        .lock()
        .map_err(|_| io::Error::other("local transport unavailable"))?
        .submit(request)
        .map(Some)
}

pub(super) fn attach(request: delegation::Attach) -> io::Result<delegation::Attached> {
    let mut channel = required_client()?
        .lock()
        .map_err(|_| io::Error::other("local transport unavailable"))?;
    channel.send(&Request::Delegate(request))?;
    channel
        .receive::<DelegationReply>()?
        .map_err(io::Error::other)
}

pub(super) fn check_peer(sid: &str, file: &File, reader: bool) -> bool {
    matches!(
        submit(Request::Peer {
            sid: sid.to_owned(),
            file: file.as_raw_handle() as usize,
            reader,
        }),
        Ok(Some(1))
    )
}

pub fn open_local_pipe(path: &Path, mode: LocalPipeMode) -> io::Result<Option<OwnedHandle>> {
    let Some(value) = submit(Request::Open {
        path: normalize(path)?,
        mode,
    })?
    else {
        return Ok(None);
    };
    let raw = value as HANDLE;
    if unsafe { GetFileType(raw) } != FILE_TYPE_PIPE {
        return Err(io::Error::other(
            "local transport did not provide a pipe handle",
        ));
    }
    owned(raw).map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn broker_endpoints_read_only_the_other_side() {
        let Endpoint {
            mut parent,
            mut child,
        } = Endpoint::create().unwrap();
        // Write both directions first so accidentally looped pipes fail without hanging.
        child.output.write_all(b"Q").unwrap();
        parent.output.write_all(b"A").unwrap();
        let mut byte = [0];
        parent.input.read_exact(&mut byte).unwrap();
        assert_eq!(&byte, b"Q");
        child.input.read_exact(&mut byte).unwrap();
        assert_eq!(&byte, b"A");
    }

    #[test]
    fn delegation_frames_preserve_refusals_and_reject_excess_lengths() {
        let Endpoint {
            mut parent,
            mut child,
        } = Endpoint::create().unwrap();
        let message = "tool request rejected for Рабочая среда";
        let denied: DelegationReply = Err(message.into());
        parent.send(&denied).unwrap();
        assert_eq!(
            child.receive::<DelegationReply>().unwrap().err().as_deref(),
            Some(message)
        );
        parent
            .output
            .write_all(&((MAX_FRAME + 1) as u32).to_le_bytes())
            .unwrap();
        let failure = child.receive::<DelegationReply>().err().unwrap();
        assert_eq!(failure.kind(), io::ErrorKind::InvalidData);
    }
}
