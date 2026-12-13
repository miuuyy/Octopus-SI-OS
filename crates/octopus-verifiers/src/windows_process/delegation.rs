use super::job::{checked, owned, ProcessJob};
use super::{broker, LaunchPolicy};
use crate::process_authority::PreparedProcess;
use octopus_file_storage::windows::{self as storage, publication::AuthorizedFile};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsString;
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::{AsHandle, AsRawHandle, OwnedHandle};
use std::os::windows::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{ChildStderr, ChildStdin, ChildStdout, ExitStatus, Stdio};
use std::ptr::null_mut;
use std::sync::{Arc, Mutex};
use windows_sys::Win32::Foundation::{
    DuplicateHandle, LocalFree, DUPLICATE_CLOSE_SOURCE, DUPLICATE_SAME_ACCESS, HANDLE,
    WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows_sys::Win32::Security::{Authorization::ConvertSidToStringSidW, PSID};
use windows_sys::Win32::Storage::FileSystem::{
    GetFileType, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ, FILE_TYPE_PIPE,
};
use windows_sys::Win32::System::JobObjects::IsProcessInJob;
use windows_sys::Win32::System::Threading::*;

pub(super) const OWNER_SID: &str = "OCTOPUS_WINDOWS_AUTHORITY_OWNER_SID";
const MAX_ERROR: usize = 8192;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DelegateRequest {
    pub tool: String,
    pub movement_seq: u64,
    pub generation: String,
    pub owner_decode_hash: Option<String>,
}

pub struct DelegatedLaunch {
    pub prepared: PreparedProcess,
    pub cwd: PathBuf,
    pub environment: BTreeMap<OsString, OsString>,
    pub publications: Vec<AuthorizedFile>,
    pub connections: BTreeSet<octopus_descriptors::ProcessRootSubpathSpec>,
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
    Ok(Delegation(request))
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Attach {
    request: DelegateRequest,
    generation_job: usize,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Attached {
    pid: u32,
    process: usize,
    stdin: usize,
    stdout: usize,
    stderr: usize,
    start: usize,
    ack: usize,
    release: usize,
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

pub struct DelegatedChild {
    pub process: DelegatedProcess,
    pub stdin: ChildStdin,
    pub stdout: ChildStdout,
    pub stderr: ChildStderr,
}

pub struct DelegatedProcess {
    handle: OwnedHandle,
    pid: u32,
    start: Mutex<Option<(File, File)>>,
    release: Mutex<Option<File>>,
}

impl DelegatedProcess {
    pub fn id(&self) -> u32 {
        self.pid
    }

    pub fn resume(&self) -> Result<(), String> {
        let (mut start, ack) = self
            .start
            .lock()
            .map_err(|_| "delegated tool start channel failed")?
            .take()
            .ok_or("delegated tool start was already requested")?;
        start
            .write_all(&[1])
            .map_err(|e| format!("cannot signal tool startup: {e}"))?;
        drop(start);
        let mut reply = Vec::new();
        ack.take(MAX_ERROR as u64 + 1)
            .read_to_end(&mut reply)
            .map_err(|e| format!("cannot confirm tool startup: {e}"))?;
        match reply.as_slice() {
            [1] => Ok(()),
            [0, reason @ ..] => Err(format!(
                "cannot resume delegated tool: {}",
                String::from_utf8_lossy(reason)
            )),
            _ => Err("delegated tool startup was not confirmed".into()),
        }
    }

    fn released(&self, blocking: bool) -> io::Result<bool> {
        use std::sync::TryLockError;
        use windows_sys::Win32::System::Pipes::PeekNamedPipe;

        drop(self.start.lock().map_err(|_| io::Error::other("tool start lock failed"))?.take());
        let mut release = if blocking {
            self.release.lock().map_err(|_| io::Error::other("tool release lock failed"))?
        } else {
            match self.release.try_lock() {
                Ok(guard) => guard,
                Err(TryLockError::WouldBlock) => return Ok(false),
                Err(TryLockError::Poisoned(_)) => return Err(io::Error::other("tool release lock failed")),
            }
        };
        let Some(reader) = release.as_mut() else {
            return Ok(true);
        };
        if !blocking {
            let mut available = 0;
            checked(unsafe {
                PeekNamedPipe(reader.as_raw_handle(), null_mut(), 0, null_mut(), &mut available, null_mut())
            })?;
            if available == 0 {
                return Ok(false);
            }
        }
        let mut reply = [0u8; 1];
        reader.read_exact(&mut reply)?;
        if reply != [1] {
            return Err(io::Error::other("host could not release the delegated tool generation"));
        }
        *release = None;
        Ok(true)
    }

    fn status(&self, timeout: u32) -> io::Result<Option<ExitStatus>> {
        let handle = self.handle.as_raw_handle();
        match unsafe { WaitForSingleObject(handle, timeout) } {
            WAIT_OBJECT_0 => {
                if !self.released(timeout != 0)? {
                    return Ok(None);
                }
                let mut code = 0;
                checked(unsafe { GetExitCodeProcess(handle, &mut code) })?;
                Ok(Some(ExitStatus::from_raw(code)))
            }
            WAIT_TIMEOUT => Ok(None),
            _ => Err(io::Error::last_os_error()),
        }
    }

    pub fn try_wait(&self) -> io::Result<Option<ExitStatus>> {
        self.status(0)
    }

    pub fn wait(&self) -> io::Result<ExitStatus> {
        self.status(INFINITE)?
            .ok_or_else(|| io::Error::other("unexpected tool wait timeout"))
    }
}

impl Delegation {
    pub fn spawn(self, job: &ProcessJob) -> Result<DelegatedChild, String> {
        self.bind(job)
            .map_err(|e| format!("cannot start delegated Windows tool process: {e}"))
    }

    fn bind(self, job: &ProcessJob) -> io::Result<DelegatedChild> {
        let grant = broker::attach(Attach {
            request: self.0,
            generation_job: job.0.as_raw_handle() as usize,
        })?;
        let values = [
            grant.process,
            grant.stdin,
            grant.stdout,
            grant.stderr,
            grant.start,
            grant.ack,
            grant.release,
        ];
        if grant.pid == 0
            || values
                .iter()
                .enumerate()
                .any(|(i, n)| *n as isize <= 0 || values[..i].contains(n))
        {
            return Err(io::Error::other("invalid Windows delegation handles"));
        }
        // Each handle was duplicated into this process by the authenticated host.
        let handle = owned(grant.process as HANDLE)?;
        let stdin = owned(grant.stdin as HANDLE)?;
        let stdout = owned(grant.stdout as HANDLE)?;
        let stderr = owned(grant.stderr as HANDLE)?;
        let start = owned(grant.start as HANDLE)?;
        let ack = owned(grant.ack as HANDLE)?;
        let release = owned(grant.release as HANDLE)?;
        if unsafe { GetProcessId(handle.as_raw_handle()) } != grant.pid
            || [&stdin, &stdout, &stderr, &start, &ack, &release]
                .iter()
                .any(|f| unsafe { GetFileType(f.as_raw_handle()) } != FILE_TYPE_PIPE)
        {
            return Err(io::Error::other("invalid Windows tool endpoint"));
        }
        Ok(DelegatedChild {
            process: DelegatedProcess {
                handle,
                pid: grant.pid,
                start: Mutex::new(Some((start.into(), ack.into()))),
                release: Mutex::new(Some(release.into())),
            },
            stdin: stdin.into(),
            stdout: stdout.into(),
            stderr: stderr.into(),
        })
    }
}

struct Delivery {
    door: HANDLE,
    pending: Vec<HANDLE>,
}

impl Delivery {
    fn grant(&mut self, handle: HANDLE, rights: Option<u32>) -> io::Result<usize> {
        let mut result = null_mut();
        checked(unsafe {
            DuplicateHandle(
                GetCurrentProcess(),
                handle,
                self.door,
                &mut result,
                rights.unwrap_or_default(),
                0,
                if rights.is_some() {
                    0
                } else {
                    DUPLICATE_SAME_ACCESS
                },
            )
        })?;
        self.pending.push(result);
        Ok(result as usize)
    }
}

impl Drop for Delivery {
    fn drop(&mut self) {
        for remote in self.pending.drain(..) {
            unsafe {
                DuplicateHandle(
                    self.door,
                    remote,
                    null_mut(),
                    null_mut(),
                    0,
                    0,
                    DUPLICATE_CLOSE_SOURCE,
                )
            };
        }
    }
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
    readable_slots: BTreeMap<String, PathBuf>,
    generations: Mutex<Generations>,
    released: std::sync::Condvar,
}

#[derive(Default)]
struct Generations {
    active: BTreeSet<String>,
    closing: bool,
    failure: Option<String>,
}

#[derive(Clone)]
pub(super) struct Host(Arc<Authority>);

struct Generation {
    owner: Arc<Authority>,
    key: String,
}

impl Drop for Generation {
    fn drop(&mut self) {
        if let Ok(mut generations) = self.owner.generations.lock() {
            generations.active.remove(&self.key);
            self.owner.released.notify_all();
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
        let mut readable_slots = BTreeMap::new();
        for (slot, root) in &policy.delegated_read_slots {
            if !policy.read.contains(root) {
                return Err(io::Error::other("delegated slot exceeds the door's read grant"));
            }
            readable_slots.insert(slot.clone(), storage::normalize(root)?);
        }
        Ok(Self(Arc::new(Authority {
            verify,
            owner: sid_string(sid)?,
            job: ProcessJob(job.0.try_clone()?),
            launcher,
            allowed,
            readable_slots,
            generations: Mutex::default(),
            released: std::sync::Condvar::new(),
        })))
    }

    pub(super) fn drain(&self) -> io::Result<()> {
        let failed = |_| io::Error::other("Windows generation owner failed");
        let mut state = self.0.generations.lock().map_err(failed)?;
        state.closing = true;
        while !state.active.is_empty() {
            state = self.0.released.wait(state).map_err(failed)?;
        }
        match state.failure.take() {
            Some(reason) => Err(io::Error::other(reason)),
            None => Ok(()),
        }
    }

    pub(super) fn accept(&self, door: &OwnedHandle, attach: Attach) -> io::Result<Attached> {
        let source = door.as_raw_handle();
        require_job(source, &self.0.job)?;
        let generation = ProcessJob(local(source, attach.generation_job)?);
        if generation.active_processes()? != 0 {
            return Err(io::Error::other("Windows tool generation job is occupied"));
        }
        let key = attach.request.generation.clone();
        if key.len() != 64
            || !key
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err(io::Error::other("invalid Windows tool generation"));
        }
        {
            let mut state = self.0.generations.lock()
                .map_err(|_| io::Error::other("Windows generation owner failed"))?;
            if state.closing || state.failure.is_some() {
                return Err(io::Error::other("Windows generation owner is closing or failed"));
            }
            if !state.active.insert(key.clone()) {
                return Err(io::Error::from(io::ErrorKind::AlreadyExists));
            }
        }
        let active = Generation {
            owner: Arc::clone(&self.0),
            key,
        };
        self.0.serve(attach.request, source, generation, active)
    }
}

fn require_job(process: HANDLE, job: &ProcessJob) -> io::Result<()> {
    let mut member = 0;
    checked(unsafe { IsProcessInJob(process, job.0.as_raw_handle(), &mut member) })?;
    if member == 0 {
        return Err(io::Error::other(
            "Windows process is outside its owning job",
        ));
    }
    Ok(())
}

impl Authority {
    fn serve(
        &self,
        request: DelegateRequest,
        door: HANDLE,
        generation: ProcessJob,
        active: Generation,
    ) -> io::Result<Attached> {
        let launcher = storage::identity(&self.launcher)?;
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
        if policy.owner_sid.is_some() || policy.delegated_profile.is_some() {
            return Err(io::Error::other(
                "delegated tool already has an owning AppContainer",
            ));
        }
        if !policy.connect.is_empty() || !launch.connections.is_empty() && !policy.local_ipc {
            return Err(io::Error::other("local connection exceeds the verified tool grant"));
        }
        for endpoint in launch.connections {
            endpoint.validate_local_endpoint().map_err(io::Error::other)?;
            let root = self.readable_slots.get(&endpoint.root_slot).ok_or_else(|| {
                io::Error::other("local connection requires a readable slot owned by the door")
            })?;
            if !super::peers::registered_reader(&self.owner, &storage::open_directory(root)?)? {
                return Err(io::Error::other("local connection lost its door's private read grant"));
            }
            let path = storage::normalize(&root.join(endpoint.relative_path))?;
            if path.parent() != Some(root.as_path()) {
                return Err(io::Error::other("local connection escaped its declared slot"));
            }
            policy.connect.insert(path);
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
        let profile_id = uuid::Uuid::new_v4();
        policy.owner_sid = Some(self.owner.clone());
        policy.delegated_profile = Some(profile_id.to_string());
        policy.publications = launch.publications;
        prepared.args[0] = serde_json::to_string(&policy)
            .map_err(io::Error::other)?
            .into();
        policy.delegated_profile = None;
        let executable = prepared.executable.clone();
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
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .creation_flags(CREATE_SUSPENDED | CREATE_NO_WINDOW);
        if unsafe { WaitForSingleObject(door, 0) } != WAIT_TIMEOUT {
            return Err(io::Error::other("Windows door exited before tool startup"));
        }
        let (mut signal, start) = broker::channel()?;
        let (ack, mut confirm) = broker::channel()?;
        let (release, mut released) = broker::channel()?;
        let mut child = command
            .spawn()
            .map_err(|e| io::Error::other(format!("cannot spawn verified launcher: {e}")))?;
        drop(command);
        let result = (|| {
            self.job
                .assign(&child)
                .map_err(|e| io::Error::other(format!("cannot join door job: {e}")))?;
            generation
                .assign(&child)
                .map_err(|e| io::Error::other(format!("cannot join generation job: {e}")))?;
            // Perform job checks here. The door only receives query-limited and wait access.
            require_job(child.as_raw_handle(), &self.job)?;
            require_job(child.as_raw_handle(), &generation)?;
            drop(generation);
            let mut transfer = Delivery {
                door,
                pending: Vec::new(),
            };
            let grant = Attached {
                pid: child.id(),
                process: transfer.grant(
                    child.as_raw_handle(),
                    Some(PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION),
                )?,
                stdin: transfer.grant(
                    child
                        .stdin
                        .as_ref()
                        .ok_or_else(|| io::Error::other("missing tool stdin"))?
                        .as_raw_handle(),
                    None,
                )?,
                stdout: transfer.grant(
                    child
                        .stdout
                        .as_ref()
                        .ok_or_else(|| io::Error::other("missing tool stdout"))?
                        .as_raw_handle(),
                    None,
                )?,
                stderr: transfer.grant(
                    child
                        .stderr
                        .as_ref()
                        .ok_or_else(|| io::Error::other("missing tool stderr"))?
                        .as_raw_handle(),
                    None,
                )?,
                start: transfer.grant(start.as_raw_handle(), None)?,
                ack: transfer.grant(ack.as_raw_handle(), None)?,
                release: transfer.grant(release.as_raw_handle(), None)?,
            };
            let observed = child.as_handle().try_clone_to_owned()?;
            std::thread::Builder::new()
                .name("octopus-delegated-tool".into())
                .spawn(move || {
                    let mut grants = None;
                    let mut byte = [0u8; 1];
                    let result = signal.read_exact(&mut byte).and_then(|()| {
                        if byte != [1] {
                            return Err(io::Error::other("invalid delegated start request"));
                        }
                        let profile = super::container::Profile::create(&policy, profile_id)
                            .map_err(io::Error::other)?;
                        let scopes = super::peers::register(&policy, profile.sid())?;
                        let access = super::access::acquire(&policy, &executable, profile.sid())
                            .map_err(io::Error::other)?;
                        grants = Some((access, scopes, profile));
                        super::job::resume_primary(&observed)
                    });
                    let started = match result {
                        Ok(()) => confirm.write_all(&[1]).is_ok(),
                        Err(err) => {
                            let reason = err.to_string();
                            let _ = confirm.write_all(&[0]).and_then(|()| {
                                confirm.write_all(&reason.as_bytes()[..reason.len().min(MAX_ERROR)])
                            });
                            false
                        }
                    };
                    drop((signal, confirm));
                    if !started {
                        unsafe { TerminateProcess(observed.as_raw_handle(), 1) };
                    }
                    let waited = unsafe { WaitForSingleObject(observed.as_raw_handle(), INFINITE) };
                    let cleanup = if let Some((access, scopes, profile)) = grants {
                        let result = access.release();
                        drop(scopes);
                        result.and(profile.remove())
                    } else {
                        Ok(())
                    };
                    let outcome = cleanup.and_then(|()| {
                        if waited == WAIT_OBJECT_0 { Ok(()) }
                        else { Err("Windows delegated launcher could not be reaped".into()) }
                    });
                    let success = outcome.is_ok();
                    if let Err(reason) = outcome {
                        if let Ok(mut state) = active.owner.generations.lock() {
                            state.failure.get_or_insert(reason);
                        }
                    }
                    drop(active);
                    let _ = released.write_all(&[u8::from(success)]);
                })?;
            transfer.pending.clear();
            Ok(grant)
        })();
        if result.is_err() {
            let _ = child.kill();
            let _ = child.wait();
        }
        result
    }
}
