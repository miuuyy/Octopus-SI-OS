use super::job::{checked, owned, ProcessJob};
use super::{broker, LaunchPolicy};
use crate::process_authority::PreparedProcess;
use octopus_file_storage::windows::{self as storage, publication::AuthorizedFile};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsString;
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::windows::ffi::OsStringExt;
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::{AsRawHandle, OwnedHandle};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::ptr::{null, null_mut};
use std::sync::{Arc, Mutex};
use windows_sys::Win32::Foundation::{
    DuplicateHandle, LocalFree, DUPLICATE_SAME_ACCESS, ERROR_IO_PENDING, HANDLE, WAIT_OBJECT_0,
    WAIT_TIMEOUT,
};
use windows_sys::Win32::Security::{Authorization::ConvertSidToStringSidW, PSID};
use windows_sys::Win32::Storage::FileSystem::{
    GetFileType, WriteFile, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ, FILE_TYPE_PIPE,
};
use windows_sys::Win32::System::Console::{
    GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
};
use windows_sys::Win32::System::JobObjects::IsProcessInJob;
use windows_sys::Win32::System::Threading::*;
use windows_sys::Win32::System::IO::{GetOverlappedResult, OVERLAPPED};

pub(super) const HELPER: &str = "--relay-verified-tool";
pub(super) const OWNER_SID: &str = "OCTOPUS_WINDOWS_AUTHORITY_OWNER_SID";
const MAX_ERROR: usize = 8192;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DelegateRequest {
    pub tool: String,
    pub movement_seq: u64,
    pub generation: String,
}

pub struct DelegatedLaunch {
    pub prepared: PreparedProcess,
    pub cwd: PathBuf,
    pub environment: BTreeMap<OsString, OsString>,
    pub publications: Vec<AuthorizedFile>,
}

pub(super) type Verify = fn(&DelegateRequest) -> Result<DelegatedLaunch, String>;

fn normalized(path: &Path) -> Result<PathBuf, String> {
    storage::normalize(path)
        .map_err(|e| format!("invalid authority path '{}': {e}", path.display()))
}

impl LaunchPolicy {
    pub(super) fn check_publications(&self, files: &[AuthorizedFile]) -> Result<(), String> {
        let targets = self
            .write_exact
            .difference(&self.metadata_parents)
            .map(|path| normalized(path))
            .collect::<Result<BTreeSet<_>, _>>()?;
        let mut authorized = BTreeSet::new();
        for file in files {
            let path = normalized(&file.path)?;
            if file.operation_id.is_empty() || file.max_bytes == 0 {
                return Err("a publication requires an operation and byte bound".into());
            }
            for root in &self.write {
                if path.starts_with(normalized(root)?) {
                    return Err(
                        "a publication target cannot also have direct write authority".into(),
                    );
                }
            }
            if let Some(destination) = &file.directory_destination {
                let destination = normalized(destination)?;
                let mut below_writable = false;
                for root in &self.write {
                    let root = normalized(root)?;
                    if destination != root && destination.starts_with(&root) {
                        below_writable = true;
                    }
                }
                if !file.remove || !below_writable {
                    return Err("directory retirement exceeds the private writable roots".into());
                }
            }
            authorized.insert(path);
        }
        if targets != authorized {
            return Err("authorized publications differ from the exact invocation paths".into());
        }
        Ok(())
    }
}

impl PreparedProcess {
    fn windows_policy(&self) -> Result<LaunchPolicy, String> {
        if self.program != super::launcher()?
            || self.args.get(1).map(Path::new) != Some(&self.executable)
        {
            return Err("delegation requires the prepared Windows authority launcher".into());
        }
        let manifest = self
            .args
            .first()
            .and_then(|a| a.to_str())
            .ok_or("missing launcher policy")?;
        serde_json::from_str(manifest).map_err(|e| format!("invalid launcher policy: {e}"))
    }

    pub fn authorize_publications(
        &mut self,
        publications: Vec<AuthorizedFile>,
    ) -> Result<(), String> {
        let mut policy = self.windows_policy()?;
        policy.check_publications(&publications)?;
        policy.publications = publications;
        self.args[0] = serde_json::to_string(&policy)
            .map_err(|e| e.to_string())?
            .into();
        Ok(())
    }
}

pub struct Delegation(DelegateRequest);

pub fn delegate(
    request: DelegateRequest,
    prepared: &mut PreparedProcess,
) -> Result<Delegation, String> {
    if !super::restricted_parent().map_err(|e| e.to_string())? {
        return Err("Windows delegated tool request requires a confined parent".into());
    }
    prepared.windows_policy()?;
    super::bind_private_acl_peers().map_err(|e| e.to_string())?;
    prepared.args = vec![HELPER.into()];
    Ok(Delegation(request))
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Attach {
    request: DelegateRequest,
    process: usize,
    generation_job: usize,
    input: usize,
    output: usize,
}

fn duplicate(source: HANDLE, handle: usize, target: HANDLE) -> io::Result<HANDLE> {
    if handle as isize <= 0 {
        return Err(io::Error::other("invalid Windows delegation handle"));
    }
    let mut result = null_mut();
    checked(unsafe {
        DuplicateHandle(
            source,
            handle as HANDLE,
            target,
            &mut result,
            0,
            0,
            DUPLICATE_SAME_ACCESS,
        )
    })?;
    Ok(result)
}

pub(super) fn local(source: HANDLE, handle: usize) -> io::Result<OwnedHandle> {
    owned(duplicate(source, handle, unsafe { GetCurrentProcess() })?)
}

fn pipe(source: HANDLE, handle: usize) -> io::Result<File> {
    let handle = local(source, handle)?;
    if unsafe { GetFileType(handle.as_raw_handle()) } != FILE_TYPE_PIPE {
        return Err(io::Error::other(
            "delegated process transport requires pipes",
        ));
    }
    Ok(handle.into())
}

impl Delegation {
    pub fn attach(
        self,
        child: &impl AsRawHandle,
        job: &ProcessJob,
        stdin: &impl AsRawHandle,
    ) -> Result<(), String> {
        self.bind(child.as_raw_handle(), job, stdin.as_raw_handle())
            .map_err(|e| format!("cannot bind delegated Windows tool process: {e}"))
    }

    fn bind(self, child: HANDLE, job: &ProcessJob, stdin: HANDLE) -> io::Result<()> {
        let (input, relay_writer) = broker::channel()?;
        let (relay_reader, output) = broker::channel()?;
        let current = unsafe { GetCurrentProcess() };
        let control = pipe(current, stdin as usize)?;
        let mut header = [0u8; 16];
        for (bytes, file) in header.chunks_exact_mut(8).zip([relay_reader, relay_writer]) {
            let handle = duplicate(current, file.as_raw_handle() as usize, child)?;
            bytes.copy_from_slice(&(handle as u64).to_le_bytes());
        }
        write_control(&control, &header)?;
        broker::attach(Attach {
            request: self.0,
            process: child as usize,
            generation_job: job.0.as_raw_handle() as usize,
            input: input.as_raw_handle() as usize,
            output: output.as_raw_handle() as usize,
        })
    }
}

fn write_control(control: &File, header: &[u8; 16]) -> io::Result<()> {
    let event = owned(unsafe { CreateEventW(null(), 1, 0, null()) })?;
    let mut operation = OVERLAPPED {
        hEvent: (event.as_raw_handle() as usize | 1) as HANDLE,
        ..Default::default()
    };
    let mut completed = 0;
    let stream = control.as_raw_handle();
    let started = unsafe {
        WriteFile(
            stream,
            header.as_ptr(),
            header.len() as u32,
            &mut completed,
            &mut operation,
        )
    };
    if started == 0 {
        let error = io::Error::last_os_error();
        if error.raw_os_error() != Some(ERROR_IO_PENDING as i32) {
            return Err(error);
        }
        checked(unsafe { GetOverlappedResult(stream, &operation, &mut completed, 1) })?;
    }
    if completed as usize != header.len() {
        return Err(io::Error::other(
            "delegated Windows control header was incomplete",
        ));
    }
    Ok(())
}

fn u64_from(file: &mut File) -> io::Result<u64> {
    let mut bytes = [0; 8];
    file.read_exact(&mut bytes)?;
    Ok(u64::from_le_bytes(bytes))
}

pub(super) fn relay() -> io::Result<u32> {
    let current = unsafe { GetCurrentProcess() };
    let mut stdin = pipe(current, unsafe { GetStdHandle(STD_INPUT_HANDLE) } as usize)?;
    let mut reply = pipe(current, u64_from(&mut stdin)? as usize)?;
    let mut signal = pipe(current, u64_from(&mut stdin)? as usize)?;
    for stream in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
        signal.write_all(&(unsafe { GetStdHandle(stream) } as u64).to_le_bytes())?;
    }
    let status = u64_from(&mut reply)?;
    if let Ok(status) = u32::try_from(status) {
        return Ok(status);
    }
    let length = (status & u64::from(u32::MAX)) as usize;
    if status >> 32 != 1 || length > MAX_ERROR {
        return Err(io::Error::other("invalid Windows launch error frame"));
    }
    let mut reason = vec![0; length];
    reply.read_exact(&mut reason)?;
    Err(io::Error::other(
        String::from_utf8_lossy(&reason).into_owned(),
    ))
}

pub(super) fn sid_string(sid: PSID) -> io::Result<String> {
    let mut ptr = null_mut();
    checked(unsafe { ConvertSidToStringSidW(sid, &mut ptr) })?;
    let mut size = 0;
    while unsafe { *ptr.add(size) } != 0 {
        size += 1;
    }
    let text = String::from_utf16(unsafe { std::slice::from_raw_parts(ptr, size) });
    unsafe { LocalFree(ptr.cast()) };
    text.map_err(io::Error::other)
}

fn pin_program(path: &Path) -> io::Result<File> {
    let file = storage::open_regular(path)?;
    let pinned = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    if storage::identity(&file)? != storage::identity(&pinned)? {
        return Err(io::Error::other(
            "Windows executable changed during delegation",
        ));
    }
    Ok(pinned)
}

struct Authority {
    verify: Verify,
    owner: String,
    job: ProcessJob,
    launcher: File,
    allowed: BTreeMap<PathBuf, File>,
    generations: Mutex<BTreeSet<String>>,
}

pub(super) struct Host(Arc<Authority>);

struct Generation {
    owner: Arc<Authority>,
    key: String,
}

impl Drop for Generation {
    fn drop(&mut self) {
        if let Ok(mut generations) = self.owner.generations.lock() {
            generations.remove(&self.key);
        }
    }
}

impl Host {
    pub(super) fn owner(&self) -> &str {
        &self.0.owner
    }

    pub(super) fn new(
        policy: &LaunchPolicy,
        job: &ProcessJob,
        sid: PSID,
        verify: Verify,
    ) -> io::Result<Self> {
        let launcher = pin_program(&std::env::current_exe()?)?;
        let mut allowed = BTreeMap::new();
        for path in policy.execute.iter().chain(&policy.execute_exact) {
            if path
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
                && path.is_file()
            {
                allowed.insert(storage::normalize(path)?, pin_program(path)?);
            }
        }
        Ok(Self(Arc::new(Authority {
            verify,
            owner: sid_string(sid)?,
            job: ProcessJob(job.0.try_clone()?),
            launcher,
            allowed,
            generations: Mutex::default(),
        })))
    }

    pub(super) fn accept(&self, door: &OwnedHandle, attach: Attach) -> io::Result<()> {
        let source = door.as_raw_handle();
        let relay = local(source, attach.process)?;
        if unsafe { GetProcessId(relay.as_raw_handle()) } == unsafe { GetProcessId(source) } {
            return Err(io::Error::other("cannot use the door as its own relay"));
        }
        let generation = ProcessJob(local(source, attach.generation_job)?);
        let input = pipe(source, attach.input)?;
        let mut output = pipe(source, attach.output)?;
        let key = attach.request.generation.clone();
        if key.len() != 64
            || !key
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err(io::Error::other("invalid Windows tool generation"));
        }
        if !self
            .0
            .generations
            .lock()
            .map_err(|_| io::Error::other("Windows generation owner failed"))?
            .insert(key.clone())
        {
            return Err(io::Error::from(io::ErrorKind::AlreadyExists));
        }
        let active = Generation {
            owner: Arc::clone(&self.0),
            key,
        };
        std::thread::Builder::new()
            .name("octopus-delegated-tool".into())
            .spawn(move || {
                let result = active.owner.serve(attach.request, relay, generation, input);
                drop(active);
                let _ = match result {
                    Ok(status) => output.write_all(&u64::from(status).to_le_bytes()),
                    Err(error) => {
                        let reason = error.to_string();
                        let bytes = &reason.as_bytes()[..reason.len().min(MAX_ERROR)];
                        output
                            .write_all(&((1u64 << 32) | bytes.len() as u64).to_le_bytes())
                            .and_then(|()| output.write_all(bytes))
                    }
                };
            })?;
        Ok(())
    }
}

fn require_job(process: HANDLE, job: &ProcessJob) -> io::Result<()> {
    let mut member = 0;
    checked(unsafe { IsProcessInJob(process, job.0.as_raw_handle(), &mut member) })?;
    if member == 0 {
        return Err(io::Error::other("Windows relay is outside its owning job"));
    }
    Ok(())
}

impl Authority {
    fn serve(
        &self,
        request: DelegateRequest,
        relay: OwnedHandle,
        generation: ProcessJob,
        mut input: File,
    ) -> io::Result<u32> {
        let process = relay.as_raw_handle();
        let streams = [
            u64_from(&mut input)?,
            u64_from(&mut input)?,
            u64_from(&mut input)?,
        ];
        require_job(process, &self.job)?;
        require_job(process, &generation)?;
        let mut name = vec![0u16; 32768];
        let mut length = name.len() as u32;
        checked(unsafe { QueryFullProcessImageNameW(process, 0, name.as_mut_ptr(), &mut length) })?;
        let image = OsString::from_wide(&name[..length as usize]);
        let launcher = storage::identity(&self.launcher)?;
        if storage::identity(&storage::open_regular(Path::new(&image))?)? != launcher {
            return Err(io::Error::other("unexpected Windows tool relay executable"));
        }

        let mut launch = (self.verify)(&request).map_err(io::Error::other)?;
        let prepared = &mut launch.prepared;
        if storage::identity(&storage::open_regular(&prepared.program)?)? != launcher {
            return Err(io::Error::other("unverified delegated launcher"));
        }
        let program = storage::normalize(&prepared.executable)?;
        let authorized = self.allowed.get(&program).ok_or_else(|| {
            io::Error::other(format!(
                "door has no exact execution authority for '{}'",
                program.display()
            ))
        })?;
        if storage::identity(authorized)? != storage::identity(&storage::open_regular(&program)?)? {
            return Err(io::Error::other("verified tool image has changed"));
        }
        let mut policy = prepared.windows_policy().map_err(io::Error::other)?;
        if policy.owner_sid.is_some() {
            return Err(io::Error::other(
                "delegated tool already has an owning AppContainer",
            ));
        }
        policy
            .check_publications(&launch.publications)
            .map_err(io::Error::other)?;
        for file in &launch.publications {
            if let Some(path) = &file.directory_destination {
                let root = launch
                    .environment
                    .get(std::ffi::OsStr::new("OCTOPUS_TOOL_PROCESS_DURABLE_VAR_DIR"))
                    .ok_or_else(|| {
                        io::Error::other("directory removal requires durable storage")
                    })?;
                let root = storage::normalize(Path::new(root))?;
                let path = storage::normalize(path)?;
                if path == root || !path.starts_with(&root) {
                    return Err(io::Error::other(
                        "directory removal exceeds durable storage",
                    ));
                }
            }
        }
        policy.owner_sid = Some(self.owner.clone());
        policy.publications = launch.publications;
        prepared.args[0] = serde_json::to_string(&policy)
            .map_err(io::Error::other)?
            .into();
        let mut command = prepared.command();
        command
            .env_clear()
            .envs(launch.environment)
            .envs(&prepared.environment)
            .env_remove("OCTOPUS_PRIVATE_PIPE_TRANSPORT")
            .env_remove("OCTOPUS_PRIVATE_PUBLICATION_TRANSPORT")
            .env_remove(OWNER_SID)
            .env_remove(super::LOCAL_VOLUMES)
            .current_dir(&launch.cwd)
            .stdin(Stdio::from(pipe(process, streams[0] as usize)?))
            .stdout(Stdio::from(pipe(process, streams[1] as usize)?))
            .stderr(Stdio::from(pipe(process, streams[2] as usize)?))
            .creation_flags(CREATE_SUSPENDED | CREATE_NO_WINDOW);
        if unsafe { WaitForSingleObject(process, 0) } != WAIT_TIMEOUT {
            return Err(io::Error::other(
                "Windows launch relay exited before tool startup",
            ));
        }
        let mut child = command.spawn()?;
        drop(command);
        if let Err(error) = self
            .job
            .assign(&child)
            .and_then(|()| generation.assign_and_resume(&child))
        {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }
        drop(generation);
        let wait = [child.as_raw_handle(), process];
        if unsafe { WaitForMultipleObjects(2, wait.as_ptr(), 0, INFINITE) } != WAIT_OBJECT_0 {
            let _ = child.kill();
            let _ = child.wait();
            return Err(io::Error::other(
                "Windows relay exited before its delegated tool",
            ));
        }
        child
            .wait()?
            .code()
            .map(|code| code as u32)
            .ok_or_else(|| io::Error::other("no Windows tool exit code"))
    }
}
