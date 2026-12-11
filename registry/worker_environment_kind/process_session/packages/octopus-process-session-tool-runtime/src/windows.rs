use super::*;
use octopus_file_storage::windows as storage;
use octopus_verifiers::windows_process::ProcessJob;
use std::fs::File;
use std::io;

#[derive(PartialEq, Eq)]
pub(super) struct PrimaryFileIdentity {
    id: (u64, u64),
    size: u64,
    changed: i64,
}

fn snapshot(file: &File) -> io::Result<PrimaryFileIdentity> {
    let metadata = file.metadata()?;
    if !metadata.is_file() || storage::links(file)? != 1 {
        return Err(io::Error::other(
            "tool-process input must be a regular file with exactly one link",
        ));
    }
    Ok(PrimaryFileIdentity {
        id: storage::identity(file)?,
        size: metadata.len(),
        changed: storage::change_time(file)?,
    })
}

fn read_input(mut file: &File, maximum: u64) -> Result<(Vec<u8>, PrimaryFileIdentity), String> {
    let before = snapshot(file).map_err(|e| e.to_string())?;
    if before.size > maximum {
        return Err("tool-process primary input exceeds its bound".into());
    }
    let mut bytes = Vec::new();
    Read::by_ref(&mut file)
        .take(maximum.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if before.size != bytes.len() as u64 || before != snapshot(file).map_err(|e| e.to_string())? {
        return Err("tool-process primary input changed during verification".into());
    }
    Ok((bytes, before))
}

impl ToolProcessPrimaryInput {
    pub(super) fn read_file(
        &self,
        name: &std::ffi::OsStr,
        maximum: u64,
    ) -> Result<(Vec<u8>, PrimaryFileIdentity), String> {
        let file = storage::open_child(&self.directory, name, false).map_err(|e| e.to_string())?;
        read_input(&file, maximum)
    }

    pub(super) fn retire(self) -> Result<(), String> {
        let mut handles = Vec::with_capacity(self.files.len());
        for (name, hash, expected) in &self.files {
            let file = storage::open_child_for_removal(&self.directory, name)
                .map_err(|e| e.to_string())?;
            let (bytes, observed) = read_input(&file, expected.size)?;
            if observed != *expected || ContentHash::of_bytes(&bytes) != *hash {
                return Err("tool-process primary input changed before retirement".into());
            }
            handles.push(file);
        }
        for file in handles {
            storage::unlink_handle(&file)
                .map_err(|e| format!("tool-process input retirement: {e}"))?;
        }
        octopus_file_storage::sync_ordered(&self.directory).map_err(|e| e.to_string())
    }
}

pub(super) struct ToolProcessOwnerLease {
    _file: File,
    name: String,
}

pub(super) struct ToolJob {
    job: ProcessJob,
    _lease: ToolProcessOwnerLease,
}

impl ToolJob {
    pub(super) fn new(
        lease: ToolProcessOwnerLease,
        allow_breakaway: bool,
    ) -> Result<Self, ToolProcessInvokeError> {
        let job = ProcessJob::new_named(&lease.name, allow_breakaway).map_err(|e| {
            ToolProcessInvokeError::Unavailable(format!("tool process job creation failed: {e}"))
        })?;
        Ok(Self { job, _lease: lease })
    }

    pub(super) fn start(
        &self,
        child: &tokio::process::Child,
    ) -> Result<(), ToolProcessInvokeError> {
        use std::os::windows::io::BorrowedHandle;
        let handle = child.raw_handle().ok_or_else(|| {
            ToolProcessInvokeError::Unavailable("tool launch lost its child handle".into())
        })?;
        let process = unsafe { BorrowedHandle::borrow_raw(handle) };
        self.job.assign_and_resume(&process).map_err(|e| {
            ToolProcessInvokeError::Unavailable(format!("tool process job attachment failed: {e}"))
        })
    }

    pub(super) async fn stop(&self) -> Result<(), String> {
        if self.job.active_processes().map_err(|e| e.to_string())? > 0 {
            self.job
                .terminate(1)
                .map_err(|e| format!("tool process job termination failed: {e}"))?;
            let deadline = tokio::time::Instant::now()
                + std::time::Duration::from_millis(TOOL_PROCESS_OWNER_KILL_GRACE_MS);
            while self.job.active_processes().map_err(|e| e.to_string())? > 0 {
                if tokio::time::Instant::now() >= deadline {
                    return Err("tool process job still owns live descendants".into());
                }
                tokio::time::sleep(std::time::Duration::from_millis(TOOL_PROCESS_OWNER_POLL_MS))
                    .await;
            }
        }
        Ok(())
    }
}

pub(super) fn try_acquire_tool_process_owner_lease(
    generation: &Path,
) -> Result<Option<ToolProcessOwnerLease>, String> {
    let path = generation.join(TOOL_PROCESS_OWNER_LOCK_FILE);
    let dir = storage::open_directory(generation).map_err(|e| e.to_string())?;
    let (volume, index) = storage::identity(&dir).map_err(|e| e.to_string())?;
    let name = format!(r"Local\OctopusTool-{volume:016x}-{index:016x}");
    let file = storage::open_or_create(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    if storage::links(&file).map_err(|e| e.to_string())? != 1 {
        return Err("tool process owner lock has multiple hard links".into());
    }
    match file.try_lock() {
        Ok(()) => {}
        Err(std::fs::TryLockError::WouldBlock) => return Ok(None),
        Err(error) => return Err(format!("tool process owner lock: {error}")),
    }
    let current_dir = storage::open_directory(generation).map_err(|e| e.to_string())?;
    let current_lock =
        storage::open_child(&current_dir, TOOL_PROCESS_OWNER_LOCK_FILE.as_ref(), false)
            .map_err(|e| e.to_string())?;
    if storage::identity(&current_dir).map_err(|e| e.to_string())? != (volume, index)
        || storage::identity(&current_lock).map_err(|e| e.to_string())?
            != storage::identity(&file).map_err(|e| e.to_string())?
    {
        return Err("tool process owner directory or lock changed during acquisition".into());
    }
    if ProcessJob::exists(&name).map_err(|e| format!("tool process job lookup failed: {e}"))? {
        return Ok(None);
    }
    Ok(Some(ToolProcessOwnerLease { _file: file, name }))
}

pub(super) async fn quiesce_tool_process_owner_generation(
    generation: &Path,
    expected: &ToolProcessOwnerRecord,
) -> Result<(), String> {
    let deadline = tokio::time::Instant::now()
        + std::time::Duration::from_millis(
            TOOL_PROCESS_OWNER_TERM_GRACE_MS + TOOL_PROCESS_OWNER_KILL_GRACE_MS,
        );
    loop {
        if let Some(_lease) = try_acquire_tool_process_owner_lease(generation)? {
            if read_tool_process_owner_record(generation)?.as_ref() != Some(expected) {
                return Err("tool process generation ownership changed before recovery".into());
            }
            return Ok(());
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(format!(
                "tool process generation '{}' still has a live Windows owner",
                generation.display()
            ));
        }
        tokio::time::sleep(std::time::Duration::from_millis(TOOL_PROCESS_OWNER_POLL_MS)).await;
    }
}

pub(super) fn ensure_private_directory(path: &Path) -> Result<(), String> {
    match storage::create_private_directory(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
            storage::verify_private_directory(path).map_err(|e| format!("{}: {e}", path.display()))
        }
        Err(error) => Err(format!(
            "could not create private directory '{}': {error}",
            path.display()
        )),
    }
}

pub(super) fn open_private_read_source(
    root: &Path,
    declaration: &str,
    optional: bool,
) -> Result<Option<File>, String> {
    let components = private_read_components(declaration)?;
    let mut file = storage::open_directory(root).map_err(|e| format!("{}: {e}", root.display()))?;
    for (i, name) in components.iter().enumerate() {
        file = match storage::open_child(&file, name, i + 1 < components.len()) {
            Ok(next) => next,
            Err(e) if optional && e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => {
                return Err(format!(
                    "private input '{declaration}' could not be opened: {error}"
                ));
            }
        };
    }
    Ok(Some(file))
}

pub(super) fn materialize_private_read_source(
    process_var_dir: &Path,
    declaration: &str,
    max_bytes: u64,
    source: &mut File,
) -> Result<(PathBuf, blake3::Hash, u64), String> {
    let components = private_read_components(declaration)?;
    let (leaf, parents) = components.split_last().ok_or("empty private read path")?;
    let mut parent = process_var_dir.to_path_buf();
    for name in parents {
        parent.push(name);
        ensure_private_directory(&parent)?;
    }
    let target = parent.join(leaf);
    let sequence = PRIVATE_READ_SNAPSHOT_TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let temporary = parent.join(format!(
        ".octopus-private-read.{}.{sequence}.tmp",
        std::process::id()
    ));
    let mut file = storage::create_private_file(&temporary)
        .map_err(|e| format!("{}: {e}", temporary.display()))?;
    let copy = (|| -> io::Result<_> {
        let before = storage::change_time(source)?;
        let size = source.metadata()?.len();
        if size > max_bytes {
            return Err(io::Error::other(
                "private input exceeds the declared byte limit",
            ));
        }
        let mut hasher = blake3::Hasher::new();
        let mut bytes = [0u8; 8192];
        let mut copied = 0;
        loop {
            let count = source.read(&mut bytes)?;
            if count == 0 {
                break;
            }
            copied += count as u64;
            if copied > size {
                return Err(io::Error::other("private input grew while being copied"));
            }
            hasher.update(&bytes[..count]);
            file.write_all(&bytes[..count])?;
        }
        if copied != size || before != storage::change_time(source)? {
            return Err(io::Error::other("private input changed while being copied"));
        }
        file.sync_all()?;
        storage::rename(&temporary, &target, false)?;
        Ok((target, hasher.finalize(), copied))
    })();
    if copy.is_err() {
        let _ = storage::remove_file(&temporary);
    }
    copy.map_err(|error| format!("private input '{declaration}' could not be retained: {error}"))
}
