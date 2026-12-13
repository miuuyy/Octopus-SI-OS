use super::*;
use octopus_file_storage::windows as storage;
use octopus_verifiers::windows_process::{
    self, DelegateRequest, DelegatedLaunch, Delegation, ProcessJob,
};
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

enum Process {
    Direct(tokio::process::Child),
    Delegated(
        Arc<windows_process::DelegatedProcess>,
        std::sync::Weak<ProcessJob>,
    ),
}

pub(super) struct ToolChild {
    process: Process,
    pub(super) stdin: Option<tokio::process::ChildStdin>,
    pub(super) stdout: Option<tokio::process::ChildStdout>,
    pub(super) stderr: Option<tokio::process::ChildStderr>,
}

impl ToolChild {
    pub(super) fn direct(mut child: tokio::process::Child) -> Self {
        Self {
            stdin: child.stdin.take(),
            stdout: child.stdout.take(),
            stderr: child.stderr.take(),
            process: Process::Direct(child),
        }
    }

    pub(super) fn id(&self) -> Option<u32> {
        match &self.process {
            Process::Direct(child) => child.id(),
            Process::Delegated(child, _) => Some(child.id()),
        }
    }

    pub(super) fn try_wait(&mut self) -> io::Result<Option<std::process::ExitStatus>> {
        match &mut self.process {
            Process::Direct(child) => child.try_wait(),
            Process::Delegated(child, _) => child.try_wait(),
        }
    }

    pub(super) async fn wait(&mut self) -> io::Result<std::process::ExitStatus> {
        match &mut self.process {
            Process::Direct(child) => child.wait().await,
            Process::Delegated(child, _) => {
                let child = Arc::clone(child);
                tokio::task::spawn_blocking(move || child.wait())
                    .await
                    .map_err(io::Error::other)?
            }
        }
    }

    pub(super) fn start_kill(&mut self) -> io::Result<()> {
        match &mut self.process {
            Process::Direct(child) => child.start_kill(),
            Process::Delegated(_, job) => job
                .upgrade()
                .ok_or_else(|| io::Error::other("tool generation job was released"))?
                .terminate(1),
        }
    }

    pub(super) async fn kill(&mut self) -> io::Result<()> {
        self.start_kill()?;
        self.wait().await.map(drop)
    }
}

pub(super) struct ToolJob {
    job: Arc<ProcessJob>,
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
        Ok(Self {
            job: Arc::new(job),
            _lease: lease,
        })
    }

    pub(super) fn spawn(
        &self,
        command: &mut tokio::process::Command,
        delegation: Option<PreparedDelegation>,
    ) -> io::Result<ToolChild> {
        let Some(delegation) = delegation else {
            return command.spawn().map(ToolChild::direct);
        };
        let carrier = delegation
            .owner_decode
            .map(|(directory, bytes)| {
                let directory = storage::open_directory(&directory)?;
                let mut file = storage::create_private_temporary_child(
                    &directory,
                    OWNER_DECODE_FILE.as_ref(),
                )?;
                file.write_all(&bytes)?;
                Ok::<_, io::Error>(file)
            })
            .transpose()?;
        let child = delegation
            .launch
            .spawn(&self.job)
            .map_err(io::Error::other)?;
        drop(carrier);
        Ok(ToolChild {
            stdin: Some(tokio::process::ChildStdin::from_std(child.stdin)?),
            stdout: Some(tokio::process::ChildStdout::from_std(child.stdout)?),
            stderr: Some(tokio::process::ChildStderr::from_std(child.stderr)?),
            process: Process::Delegated(Arc::new(child.process), Arc::downgrade(&self.job)),
        })
    }

    pub(super) fn start(&self, child: &ToolChild) -> Result<(), ToolProcessInvokeError> {
        use std::os::windows::io::BorrowedHandle;
        match &child.process {
            Process::Delegated(process, _) => process
                .resume()
                .map_err(ToolProcessInvokeError::Unavailable),
            Process::Direct(child) => {
                let handle = child.raw_handle().ok_or_else(|| {
                    ToolProcessInvokeError::Unavailable("tool launch lost its child handle".into())
                })?;
                let process = unsafe { BorrowedHandle::borrow_raw(handle) };
                self.job.assign_and_resume(&process).map_err(|e| {
                    ToolProcessInvokeError::Unavailable(format!(
                        "tool process job attachment failed: {e}"
                    ))
                })
            }
        }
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

pub(super) fn remove_generation(generation: &Path, lease: &ToolProcessOwnerLease) -> io::Result<()> {
    let root = storage::open_directory(generation.parent().ok_or(io::ErrorKind::InvalidInput)?)?;
    let name = generation.file_name().ok_or(io::ErrorKind::InvalidInput)?;
    let directory = storage::pin_for_reclamation(&root, name)?;
    let lock = storage::open_child(&directory, TOOL_PROCESS_OWNER_LOCK_FILE.as_ref(), false)?;
    if storage::identity(&lock)? != storage::identity(&lease._file)? || storage::links(&lock)? != 1 {
        return Err(io::Error::other("generation changed after acquiring the owner lease"));
    }
    let mut entries = storage::names(&directory, usize::MAX)?;
    entries.sort_by_key(|name| match name.to_str() {
        Some(TOOL_PROCESS_OWNER_LOCK_FILE) => 2,
        Some(TOOL_PROCESS_OWNER_FILE) => 1,
        _ => 0,
    });
    let mut pending = vec![(directory, entries.into_iter())];
    while let Some((parent, names)) = pending.last_mut() {
        if let Some(name) = names.next() {
            let child = storage::pin_for_reclamation(parent, &name)
                .map_err(|e| io::Error::new(e.kind(), format!("cannot reclaim {name:?}: {e}")))?;
            if child.metadata()?.is_dir() {
                let descendants = storage::names(&child, usize::MAX)?;
                pending.push((child, descendants.into_iter()));
            } else {
                storage::unlink_handle(&child)?;
            }
        } else {
            storage::unlink_handle(parent)?;
            pending.pop();
        }
    }
    Ok(())
}

#[test]
fn windows_delegation_reclaims_a_quiescent_generation_after_its_last_reader_closes() {
    let temp = tempfile::tempdir().unwrap();
    let generation = temp.path().join("a".repeat(64));
    let nested = generation.join("state/invocations/bound-artifacts/input");
    std::fs::create_dir_all(&nested).unwrap();
    let payload = nested.join("payload");
    std::fs::write(&payload, b"bound").unwrap();
    std::fs::write(generation.join(TOOL_PROCESS_OWNER_FILE), b"owner").unwrap();
    let lease = try_acquire_tool_process_owner_lease(&generation).unwrap().unwrap();
    let other = temp.path().join("b".repeat(64));
    std::fs::create_dir(&other).unwrap();
    let other_lease = try_acquire_tool_process_owner_lease(&other).unwrap().unwrap();
    assert!(remove_generation(&generation, &other_lease).is_err());
    assert_eq!(std::fs::read(&payload).unwrap(), b"bound");
    let held = storage::open_stable_reader(&payload).unwrap();
    let reader = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(120));
        drop(held);
    });
    remove_generation(&generation, &lease).unwrap();
    reader.join().unwrap();
    assert!(!generation.exists());
    assert!(other.join(TOOL_PROCESS_OWNER_LOCK_FILE).is_file());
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

const OWNER_DECODE_FILE: &str = "owner-decoded-call.json";

pub(super) struct PreparedDelegation {
    launch: Delegation,
    owner_decode: Option<(PathBuf, Vec<u8>)>,
}

pub(super) enum Source<'a> {
    Invoke {
        descriptor: &'a ToolDescriptor,
        envelope: &'a ToolProcessEnvelope,
        arguments: &'a serde_json::Value,
        decoder: Option<ToolDoorArtifactDecoder>,
    },
    Release {
        movement_seq: u64,
        opening_seq: u64,
        decoder: Option<ToolDoorArtifactDecoder>,
    },
}

impl Source<'_> {
    pub(super) fn movement_seq(&self) -> u64 {
        match self {
            Self::Invoke { envelope, .. } => envelope.source_movement_seq,
            Self::Release { movement_seq, .. } => *movement_seq,
        }
    }

    fn owner_decode(
        &self,
        ctx: &InterfaceLiftContext,
        formation: &WorkerEnvironmentFormation,
        maximum: u64,
    ) -> Result<Option<Vec<u8>>, String> {
        let pins = &formation.tool_descriptor_hashes;
        match self {
            Self::Invoke {
                descriptor,
                envelope,
                arguments,
                decoder,
            } => {
                let input = envelope
                    .output_source
                    .as_ref()
                    .ok_or("delegated invocation has no door source")?;
                let target = envelope
                    .owner_target
                    .as_ref()
                    .ok_or("delegated invocation has no door target")?;
                if input.movement.seq.0 != envelope.source_movement_seq
                    || target.tool != descriptor.id.as_str()
                {
                    return Err(
                        "delegated dispatch differs from its exact source or descriptor".into(),
                    );
                }
                windows_owner_decode::capture(
                    ctx,
                    &input.movement,
                    &input.envelope,
                    *decoder,
                    pins,
                    Some((target, arguments)),
                    maximum,
                )
            }
            Self::Release {
                opening_seq,
                decoder,
                ..
            } => {
                let (source, envelope) = door_life::delegated_source(ctx, *opening_seq)?;
                windows_owner_decode::capture(
                    ctx, &source, &envelope, *decoder, pins, None, maximum,
                )
            }
        }
    }
}

fn exact_publications(
    descriptor: &ToolDescriptor,
    artifact: &ArtifactRef,
    metadata: &InvocationMetadata,
    arguments: &serde_json::Value,
    durable: &Path,
    max_bytes: u64,
) -> Result<Vec<storage::publication::AuthorizedFile>, String> {
    let operation = octopus_file_write_contract::authorized_publication_operation(
        &descriptor.process.bin,
        &descriptor.handler_config,
        &metadata.grant().artifact_verbs,
    )?;
    octopus_file_write_contract::windows_publications(
        operation, arguments, artifact, durable, max_bytes,
    )
}

pub(super) fn prepare_delegation(
    ctx: &InterfaceLiftContext,
    mut prepared: process_authority::PreparedProcess,
    source: Source<'_>,
    generation: String,
    generation_dir: &Path,
    formation: Option<&WorkerEnvironmentFormation>,
    arguments: Option<&serde_json::Value>,
    durable: Option<&Path>,
    max_bytes: u64,
) -> Result<
    (
        process_authority::PreparedProcess,
        Option<PreparedDelegation>,
    ),
    ToolProcessInvokeError,
> {
    let unavailable = ToolProcessInvokeError::Unavailable;
    let restricted =
        windows_process::restricted_parent().map_err(|error| unavailable(error.to_string()))?;
    if restricted {
        let formation =
            formation.ok_or_else(|| unavailable("delegation requires a formation".into()))?;
        let owner_decode = source
            .owner_decode(ctx, formation, max_bytes)
            .map_err(unavailable)?;
        let request = DelegateRequest {
            tool: match &source {
                Source::Invoke { descriptor, .. } => descriptor.id.as_str().to_owned(),
                Source::Release { .. } => String::new(),
            },
            movement_seq: source.movement_seq(),
            generation,
            owner_decode_hash: owner_decode
                .as_deref()
                .map(|bytes| ContentHash::of_bytes(bytes).to_hex()),
        };
        let delegation = PreparedDelegation {
            launch: windows_process::delegate(request, &mut prepared).map_err(unavailable)?,
            owner_decode: owner_decode.map(|bytes| (generation_dir.to_path_buf(), bytes)),
        };
        return Ok((prepared, Some(delegation)));
    }
    if prepared.executable != prepared.program
        && let Source::Invoke {
            descriptor,
            envelope,
            ..
        } = source
        && !descriptor.process.authority.write_argument_paths.is_empty()
    {
        let publications = exact_publications(
            descriptor,
            &envelope.artifact,
            envelope
                .metadata
                .as_ref()
                .ok_or_else(|| unavailable("missing publication metadata".into()))?,
            arguments.ok_or_else(|| unavailable("missing publication arguments".into()))?,
            durable.ok_or_else(|| unavailable("missing publication state".into()))?,
            max_bytes,
        )
        .map_err(unavailable)?;
        prepared
            .authorize_publications(publications)
            .map_err(unavailable)?;
    }
    Ok((prepared, None))
}

mod roots;

fn trusted_owner(
    ctx: &InterfaceLiftContext,
    descriptor: &ToolDescriptor,
) -> Result<ToolDoorOwner, String> {
    if descriptor.interface != ctx.interface {
        return Err("delegated tool does not belong to this interface".into());
    }
    let [kind] = descriptor.supported_worker_environment_kinds.as_slice() else {
        return Err("delegated tool must name exactly one owner".into());
    };
    Ok(ToolDoorOwner {
        worker_environment_kind: kind.clone(),
        door_interface: ctx.interface.clone(),
        max_in_flight: 16,
        private_read_max_bytes: 4096,
        root_slot_transform: None,
    })
}

struct Invocation {
    call: ToolCallArtifact,
    key: ToolProcessKey,
    formed: FormedToolWorkerEnvironment,
    owner: ToolDoorOwner,
    descriptor: ToolDescriptor,
}

fn trusted_invocation(
    ctx: &mut InterfaceLiftContext,
    envelope: &InterfaceInvocationEnvelope,
    source: &Movement,
    routing: &mut ToolProcessBrokerState,
    request: &DelegateRequest,
) -> Result<Invocation, String> {
    let proof = if let Some(hash) = request.owner_decode_hash.as_deref() {
        if request.generation.len() != 64
            || !request.generation.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err("invalid owner decode generation".into());
        }
        let path = existing_private_dir(
            &ctx.interface_var_dir(),
            &[
                ".tool-process-host-state",
                "generations",
                &request.generation,
            ],
        )?;
        let directory = storage::open_directory(&path).map_err(|e| e.to_string())?;
        let file = storage::open_child(&directory, OWNER_DECODE_FILE.as_ref(), false)
            .map_err(|e| e.to_string())?;
        let (bytes, _) = read_input(&file, ctx.required_host_io_limits()?.max_payload_bytes)?;
        Some((hash, bytes))
    } else {
        None
    };
    let (call, owner_pin, captured) = windows_owner_decode::resolve(
        ctx,
        source,
        envelope,
        proof
            .as_ref()
            .map(|(hash, bytes)| (*hash, bytes.as_slice())),
    )?;
    let descriptor = routing
        .load_effective_tool_descriptor(ctx, ctx.root_slot("registry_tool_root")?, &call.tool)?
        .ok_or("delegated tool descriptor is unavailable")?;
    if let Some(pin) = &owner_pin {
        windows_owner_decode::check_descriptor(
            pin,
            &descriptor.canonical_hash,
            &descriptor.descriptor.process,
        )?;
    }
    let owner = trusted_owner(ctx, &descriptor.descriptor)?;
    roots::trusted_door_context(ctx, &owner.worker_environment_kind)?;
    let (key, formed) = routing
        .resolve_process_key(ctx, &call.tool, &call.arguments, &captured, &owner)
        .map_err(|error| format!("delegated process authority refused: {error:?}"))?;
    if owner_pin.is_some() {
        let slots = captured
            .metadata
            .as_ref()
            .and_then(|m| m.grant().ee_root_slot_allowance_set());
        let static_declaration = narrow_process_declaration(
            &descriptor.descriptor.process,
            Some(&formed.formation),
            slots.as_ref(),
        )?;
        if key.declaration != static_declaration {
            return Err("owner-decoded arguments cannot alter process authority".into());
        }
    }
    if formed.formation.tool_descriptor_hashes.get(&call.tool) != Some(&descriptor.canonical_hash) {
        return Err("delegated tool descriptor changed during formation".into());
    }
    Ok(Invocation {
        call,
        key,
        formed,
        owner,
        descriptor: descriptor.descriptor,
    })
}

fn existing_private_dir(root: &Path, parts: &[&str]) -> Result<PathBuf, String> {
    let mut path = root.to_path_buf();
    for part in parts {
        path.push(part);
    }
    let before = storage::open_directory(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    let canonical = octopus_file_storage::canonicalize(&path).map_err(|e| e.to_string())?;
    let after = storage::open_directory(&canonical).map_err(|e| e.to_string())?;
    if storage::normalize(&path).map_err(|e| e.to_string())?
        != storage::normalize(&canonical).map_err(|e| e.to_string())?
        || storage::identity(&before).map_err(|e| e.to_string())?
            != storage::identity(&after).map_err(|e| e.to_string())?
    {
        return Err("delegated private directory identity changed".into());
    }
    Ok(canonical)
}

fn delegated_launch(
    request: &DelegateRequest,
    ctx: &InterfaceLiftContext,
    key: ToolProcessKey,
    kind: &WorkerEnvKindSpec,
    owner: &ToolDoorOwner,
    invocation: Option<(
        &InterfaceInvocationEnvelope,
        &ToolCallArtifact,
        &ToolDescriptor,
    )>,
) -> Result<DelegatedLaunch, String> {
    let expected = tool_process_generation_key_from_process_key(&key)?;
    if expected != request.generation {
        return Err("delegated tool generation differs from the authorized source".into());
    }
    let id = key
        .formation_id
        .as_ref()
        .ok_or("delegation requires a formed worker environment")?;
    let private = existing_private_dir(&ctx.interface_var_dir(), &[".tool-process-host-state"])?;
    let generation = existing_private_dir(&private, &["generations", &expected])?;
    let identity = blake3::hash(id.as_str().as_bytes()).to_hex();
    let durable = existing_private_dir(&private, &["worker-environment-state", identity.as_str()])?;
    let state_dir = existing_private_dir(&generation, &["state"])?;
    existing_private_dir(&generation, &["private"])?;
    let declaration = &key.declaration;
    let maximum = private_read_max_bytes(
        &declaration.private_read_subpaths,
        owner.private_read_max_bytes,
    )?;
    let materialized = inspect_materialized_private_generation(
        &generation,
        &declaration.private_read_subpaths,
        maximum,
        &key.private_read_snapshot_hash,
    )?;
    if state_dir != materialized.state_dir {
        return Err("delegated process state left its private directory".into());
    }
    let connections = declaration.private_read_subpaths.iter()
        .filter(|input| materialized.private_reads.contains_key(&input.path))
        .filter_map(|input| input.connect.as_ref())
        .map(|endpoint| ctx.root_slot(&endpoint.root_slot).map(|_| endpoint.clone()))
        .collect::<Result<BTreeSet<_>, _>>()?;
    let environment = effective_tool_process_environment(ctx, declaration)?;
    if tool_process_environment_hash(&environment) != key.effective_environment_hash {
        return Err("delegated tool environment changed".into());
    }
    let execution = execution_inputs::ExecutionInputCache::default().resolve(
        ctx,
        declaration,
        Some(kind),
        &environment,
    )?;
    if execution.hash != key.execution_inputs_hash {
        return Err("delegated execution inputs changed".into());
    }
    let arguments = invocation.and_then(|(_, call, _)| {
        declaration
            .authority
            .has_argument_paths()
            .then_some(&call.arguments)
    });
    if declaration.authority.has_argument_paths() && arguments.is_none() {
        return Err("cold release cannot authorize invocation argument paths".into());
    }
    let launch = PreparedToolLaunch::resolve(
        ctx,
        declaration,
        arguments,
        Some(kind),
        environment,
        execution,
        &generation,
        materialized,
        Some(&durable),
    )
    .map_err(tool_process_error_message)?;
    let publications = if !declaration.authority.write_argument_paths.is_empty() {
        let (envelope, call, descriptor) =
            invocation.ok_or("publication requires a source invocation")?;
        exact_publications(
            descriptor,
            &envelope.artifact,
            envelope.metadata().map_err(|error| error.to_string())?,
            &call.arguments,
            &durable,
            launch.host_io_limits.max_payload_bytes,
        )?
    } else {
        Vec::new()
    };
    Ok(DelegatedLaunch {
        prepared: launch.prepared,
        cwd: launch.cwd,
        environment: launch.environment,
        publications,
        connections,
    })
}

pub fn verify_windows_delegate(request: &DelegateRequest) -> Result<DelegatedLaunch, String> {
    if windows_process::restricted_parent().map_err(|e| e.to_string())? {
        return Err("a restricted caller cannot authorize another tool".into());
    }
    let (arrivals, _) = tokio::sync::mpsc::channel(1);
    let (emissions, _) = tokio::sync::mpsc::channel(1);
    let mut ctx = door_life::spawned_context_from_env(arrivals, emissions)?;
    let (source, envelope) = door_life::delegated_source(&ctx, request.movement_seq)?;
    let mut routing = ToolProcessBrokerState::default();
    if let Some(release) = decode_worker_environment_release(&envelope)? {
        if !request.tool.is_empty() {
            return Err("release movement cannot authorize a tool invocation".into());
        }
        let id = WorkerEnvironmentId::parse(&release.worker_environment_id)
            .map_err(|e| e.to_string())?;
        let records = WorkerEnvironmentRecordStore::new(ctx.interface_var_dir());
        let record = read_retained_worker_environment_record(&records, &id)?;
        if record.lifecycle == WorkerEnvironmentLifecycle::Released
            || record.last_activity_movement_seq >= source.seq.0
        {
            return Err("delegated release is outside the formation lifetime".into());
        }
        let (opening, original) = door_life::delegated_source(&ctx, record.opened_at_movement_seq)?;
        let verified = trusted_invocation(&mut ctx, &original, &opening, &mut routing, request)?;
        if verified.formed.formation != record.formation {
            return Err("release record differs from its admitted opening grant".into());
        }
        validate_worker_environment_release_runtime(&envelope, &record.formation, &verified.owner)?;
        let contract = routing.load_worker_environment_release_contract(
            &ctx,
            record.formation,
            &verified.owner,
        )?;
        let (release_ctx, key) =
            worker_environment_release_key(&ctx, &contract, verified.owner.private_read_max_bytes)?;
        return delegated_launch(
            request,
            &release_ctx,
            key,
            &contract.kind,
            &verified.owner,
            None,
        );
    }
    let verified = trusted_invocation(&mut ctx, &envelope, &source, &mut routing, request)?;
    if verified.call.tool != request.tool {
        return Err("delegated tool differs from the source movement".into());
    }
    if tool_door_has_exact_admitted_result(
        &ctx,
        &source,
        &verified.call,
        &envelope,
        default_tool_door_artifact_decoder,
    )? {
        return Err("delegated tool invocation already has an admitted result".into());
    }
    refuse_released_worker_environment(&ctx, &verified.formed.formation)?;
    delegated_launch(
        request,
        &ctx,
        verified.key,
        &verified.formed.kind,
        &verified.owner,
        Some((&envelope, &verified.call, &verified.descriptor)),
    )
}
