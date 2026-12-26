use std::collections::BTreeMap;
use std::io::{BufRead, Seek};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

pub use octopus_interface_transport::{
    BoundedJsonLineReader, capture_spawned_artifact, interface_descriptor_from_process_env,
    serialize_bounded_json_line,
};
use octopus_interfaces::ledger_wake::{HostedLedgerWake, LedgerWakeSource};
#[cfg(not(target_os = "macos"))]
pub use octopus_interfaces::ledger_wake::LedgerChangeWatch;
use octopus_descriptors::InterfaceId;
use octopus_interface_transport::{
    ActivationStart, ActivationStartFn, InterfaceActivationArrival, InterfaceHostIoLimits,
    InterfaceLiftContext, InterfaceLiftFn, SpawnedEvidenceLine, SpawnedLifeEmissionArtifact,
    SpawnedLifeInput, SpawnedLifeOutput, SystemInterfaceEmission, SystemInterfaceEmissionArtifact,
    INTERFACE_HOST_IO_LIMITS_ENV, RESOLVED_INTERFACE_DESCRIPTOR_ENV, read_bounded_line,
    validate_retained_delivery_id,
};
use octopus_interfaces::{
    ArtifactBindingPayload, ArtifactBindingPayloadSet, DeliveryVerdict, InterfaceArtifactFile,
    InterfaceArtifactFileError, InterfaceArtifactManifest, InterfaceInvocationEnvelope,
    InvocationMetadata,
};
use octopus_ledger::{
    decode_durable_movement_route, ArtifactRef, ContentHash, Endpoint, Movement, MovementKind,
};
use octopus_ledger_index::{LedgerSqliteReader, AUTHORITATIVE_LEDGER_SCAN_MOVEMENT_BUDGET};
use octopus_ledger_store::DurableMovementDecoder;
use tokio_util::sync::CancellationToken;

pub async fn run_descriptor_activation_life(
    ctx: InterfaceLiftContext,
    activation_ref: &str,
    start: ActivationStartFn,
) -> Result<(), String> {
    let host_io_limits = ctx.required_host_io_limits()?;
    let loaded = octopus_interface_projection::load_interface_activation_file_in_dir(
        &ctx.interface_dir,
        &ctx.interface,
    )?;
    let artifact_root = ctx.interface_var_dir().join("activation-artifacts");
    std::fs::create_dir_all(&artifact_root).map_err(|error| {
        format!(
            "activation artifact root '{}' cannot be created: {error}",
            artifact_root.display()
        )
    })?;
    let mut tasks = Vec::new();
    let (sleep, mut sleep_offers) = octopus_interface_transport::ActivationSleep::channel();
    let mut sleeping_activations = 0usize;
    for activation in loaded
        .descriptor
        .activations
        .into_iter()
        .filter(|activation| {
            activation.enabled && activation.activation_driver_ref == activation_ref
        })
    {
        let started = start(ActivationStart {
            interface_id: ctx.interface.clone(),
            config: activation.config,
            host_io_limits,
            artifact_root: artifact_root.clone(),
            tx: ctx.arrivals.clone(),
            cancel: ctx.cancel.clone(),
            interface_var_dir: ctx.var_dir.clone(),
            root_slots: ctx.root_slots.clone(),
            sleep: sleep.clone(),
        })
        .await
        .map_err(|error| {
            format!(
                "interface '{}' activation '{}' failed: {error}",
                ctx.interface.as_str(),
                activation_ref
            )
        })?;
        if !started.is_empty() {
            sleeping_activations += 1;
        }
        tasks.extend(started);
    }
    drop(sleep);
    if tasks.is_empty() {
        return Err(format!(
            "interface '{}' declares no enabled '{}' activation",
            ctx.interface.as_str(),
            activation_ref
        ));
    }
    ctx.signal_ready().await?;
    loop {
        tokio::select! {
            _ = ctx.cancel.cancelled() => break,
            offer = sleep_offers.recv() => {
                let Some((socket, answer)) = offer else {
                    ctx.cancel.cancelled().await;
                    break;
                };
                if sleeping_activations != 1 {
                    let _ = answer.send(false);
                    continue;
                }
                ctx.fall_asleep_holding(None, vec![socket])?;
                let _ = answer.send(true);
                for task in &tasks {
                    task.abort();
                }
                return Ok(());
            }
        }
    }
    for task in tasks {
        task.abort();
    }
    Ok(())
}

pub async fn drain_bounded_stderr<R>(
    reader: R,
    maximum_bytes: u64,
    interface: InterfaceId,
    process_name: &'static str,
) -> Result<(), String>
where
    R: tokio::io::AsyncRead + Unpin,
{
    octopus_interface_transport::drain_bounded_stderr(
        reader,
        maximum_bytes,
        interface,
        process_name,
        None,
    )
    .await
}

pub async fn run_spawned_interface_life(life: InterfaceLiftFn) -> Result<(), String> {
    let (arrivals, arrival_rx) = tokio::sync::mpsc::channel(64);
    let (emissions, emission_rx) = tokio::sync::mpsc::channel(64);
    let pending = PendingRequests::default();
    let mut ctx = spawned_context_from_env(arrivals, emissions)?;
    if cfg!(any(target_os = "linux", windows)) {
        ctx.ledger_wake = LedgerWakeSource::Host(pending.ledger.clone());
    }
    let host_io_limits = ctx.required_host_io_limits()?;
    let (ctx, readiness, publication) = ctx.with_readiness_publication_channel();

    let output = pump_spawned_life_outputs(
        arrival_rx,
        emission_rx,
        readiness,
        publication,
        Arc::clone(&pending),
        host_io_limits.max_control_frame_bytes,
    );
    let input =
        pump_spawned_life_inputs(Arc::clone(&pending), host_io_limits.max_control_frame_bytes);
    let observed = ctx.clone();
    let life = life(ctx);
    tokio::pin!(output);
    tokio::pin!(input);
    tokio::pin!(life);
    let result = tokio::select! {
        result = &mut life => result,
        result = &mut output => return result,
        result = &mut input => return result,
    };
    result?;
    if let Some(declaration) = observed.sleep_declaration() {
        use std::io::Write;
        let bytes = serialize_bounded_json_line(
            &SpawnedLifeOutput::Asleep {
                through_seq: declaration.through_seq,
                sockets: declaration.sockets,
            },
            host_io_limits.max_control_frame_bytes,
            "spawned-life output frame",
        )?;
        let mut stdout = std::io::stdout();
        stdout
            .write_all(&bytes)
            .and_then(|()| stdout.flush())
            .map_err(|error| format!("spawned life sleep frame write failed: {error}"))?;
    }
    Ok(())
}

fn required_spawned_env_path(name: &str) -> Result<PathBuf, String> {
    std::env::var_os(name)
        .map(PathBuf::from)
        .ok_or_else(|| format!("{name} is required by the spawned-life env contract"))
}

fn optional_spawned_env_path(name: &str) -> PathBuf {
    std::env::var_os(name)
        .map(PathBuf::from)
        .unwrap_or_default()
}

pub fn spawned_context_from_env(
    arrivals: tokio::sync::mpsc::Sender<InterfaceActivationArrival>,
    emissions: tokio::sync::mpsc::Sender<SystemInterfaceEmission>,
) -> Result<InterfaceLiftContext, String> {
    let interface = std::env::var("OCTOPUS_INTERFACE_ID").map_err(|_| {
        "OCTOPUS_INTERFACE_ID is required by the spawned-life env contract".to_string()
    })?;
    let interface = InterfaceId::new(interface);
    let descriptor_snapshot =
        interface_descriptor_from_process_env(&interface)?.ok_or_else(|| {
            format!(
                "{RESOLVED_INTERFACE_DESCRIPTOR_ENV} is required by the spawned-life env contract"
            )
        })?;
    let interface_dir = required_spawned_env_path("OCTOPUS_INTERFACE_DIR")?;
    let var_dir = required_spawned_env_path("OCTOPUS_VAR_DIR")?;
    let host_io_limits: InterfaceHostIoLimits =
        serde_json::from_str(&std::env::var(INTERFACE_HOST_IO_LIMITS_ENV).map_err(|_| {
            format!("{INTERFACE_HOST_IO_LIMITS_ENV} is required by the spawned-life env contract")
        })?)
        .map_err(|error| format!("{INTERFACE_HOST_IO_LIMITS_ENV} is malformed: {error}"))?;
    host_io_limits.validate()?;
    let mut ctx = InterfaceLiftContext::unprivileged(
        interface,
        interface_dir,
        Some(descriptor_snapshot),
        var_dir,
        optional_spawned_env_path("OCTOPUS_MOVEMENTS_JSONL"),
        optional_spawned_env_path("OCTOPUS_BLOBS_DIR"),
        optional_spawned_env_path("OCTOPUS_LEDGER_INDEX_SQLITE"),
        serde_json::from_str(
            &std::env::var("OCTOPUS_ROOT_SLOTS_JSON").map_err(|_| "OCTOPUS_ROOT_SLOTS_JSON is required by the process env contract".to_string())?,
        )
        .map_err(|error| format!("OCTOPUS_ROOT_SLOTS_JSON is malformed: {error}"))?,
        arrivals,
        CancellationToken::new(),
    )
    .with_system_emission_sender(emissions)
    .with_host_io_limits(host_io_limits)?;
    if let Some(value) = std::env::var_os(octopus_interface_transport::BOOT_READER_ENV) {
        ctx.boot_prefix = Some(serde_json::from_str(value.to_str().ok_or("invalid boot prefix encoding")?)
            .map_err(|error| format!("invalid host boot prefix: {error}"))?);
    }
    Ok(ctx)
}

enum SpawnedReply {
    Ordinary(tokio::sync::oneshot::Sender<DeliveryVerdict>),
    Retained(tokio::sync::oneshot::Sender<Result<octopus_ledger::ArtifactDelivery, String>>),
}

#[derive(Default)]
struct SpawnedRequests {
    verdicts: tokio::sync::Mutex<BTreeMap<u64, SpawnedReply>>,
    ledger: HostedLedgerWake,
}

type PendingRequests = Arc<SpawnedRequests>;

#[cfg(test)]
#[path = "../tests/support/spawned.rs"]
mod spawned_tests;

async fn pump_spawned_life_outputs(
    arrivals: tokio::sync::mpsc::Receiver<InterfaceActivationArrival>,
    emissions: tokio::sync::mpsc::Receiver<SystemInterfaceEmission>,
    readiness: tokio::sync::oneshot::Receiver<Result<(), String>>,
    publication: octopus_interface_transport::InterfaceLifeReadyPublication,
    pending: PendingRequests,
    maximum_frame_bytes: u64,
) -> Result<(), String> {
    pump_spawned_life_outputs_to(arrivals, emissions, readiness, publication, pending, maximum_frame_bytes, &mut std::io::stdout()).await
}

async fn pump_spawned_life_outputs_to(
    mut arrivals: tokio::sync::mpsc::Receiver<InterfaceActivationArrival>,
    mut emissions: tokio::sync::mpsc::Receiver<SystemInterfaceEmission>,
    readiness: tokio::sync::oneshot::Receiver<Result<(), String>>,
    publication: octopus_interface_transport::InterfaceLifeReadyPublication,
    pending: PendingRequests,
    maximum_frame_bytes: u64,
    stdout: &mut impl std::io::Write,
) -> Result<(), String> {
    let mut next_request_id = 1_u64;
    let mut readiness = Some(readiness);
    let mut publication = Some(publication);
    loop {
        let output = tokio::select! {
            ready = async {
                readiness
                    .as_mut()
                    .expect("guarded readiness receiver")
                    .await
            }, if readiness.is_some() => {
                readiness = None;
                ready
                    .map_err(|_| "spawned life readiness channel closed".to_string())??;
                SpawnedLifeOutput::Ready
            }
            _ = pending.ledger.requested() => SpawnedLifeOutput::WaitForLedger,
            arrival = arrivals.recv() => {
                let arrival = arrival
                    .ok_or_else(|| "spawned life arrival channel closed".to_string())?;
                spawned_arrival_output(arrival, &pending, &mut next_request_id).await?
            }
            emission = emissions.recv() => {
                let emission = emission
                    .ok_or_else(|| "spawned life system-emission channel closed".to_string())?;
                spawned_system_emission_output(emission, &pending, &mut next_request_id).await?
            }
        };
        let bytes =
            serialize_bounded_json_line(&output, maximum_frame_bytes, "spawned-life output frame")?;
        let written = stdout.write_all(&bytes).and_then(|()| stdout.flush())
            .map_err(|error| format!("spawned life output write failed: {error}"));
        if matches!(output, SpawnedLifeOutput::Ready) {
            publication.take().ok_or("spawned life repeated readiness publication")?.complete(written.clone())?;
        }
        written?;
    }
}

async fn spawned_system_emission_output(
    emission: SystemInterfaceEmission,
    pending: &PendingRequests,
    next_request_id: &mut u64,
) -> Result<SpawnedLifeOutput, String> {
    let (artifact, _from_interface, source_movement_seq, to_interface, verdict_tx) =
        emission.into_parts();
    let request_id =
        register_required_spawned_verdict(pending, next_request_id, verdict_tx).await?;
    Ok(SpawnedLifeOutput::SystemEmission {
        request_id,
        artifact: match artifact {
            SystemInterfaceEmissionArtifact::Materialized(artifact) => {
                SpawnedLifeEmissionArtifact::Materialized {
                    artifact_manifest_path: artifact.manifest_path().to_path_buf(),
                }
            }
            SystemInterfaceEmissionArtifact::Reference(artifact) => {
                SpawnedLifeEmissionArtifact::Reference { artifact }
            }
        },
        source_movement_seq,
        to_interface: to_interface.as_str().to_string(),
    })
}

async fn spawned_arrival_output(
    arrival: InterfaceActivationArrival,
    pending: &PendingRequests,
    next_request_id: &mut u64,
) -> Result<SpawnedLifeOutput, String> {
    let InterfaceActivationArrival { artifact, interface: _, evidence, verdict_tx, retained } = arrival;
    let artifact_manifest_path = artifact.manifest_path().to_path_buf();
    let evidence = evidence.into_iter().map(|item| SpawnedEvidenceLine {
        interface_id: item.interface_id.as_str().to_string(),
        artifact_id: item.artifact_id.as_str().to_string(),
        label: item.label,
        bytes: item.bytes,
    }).collect();
    match (verdict_tx, retained) {
        (None, Some(retained)) => {
            validate_retained_delivery_id(&retained.id)?;
            let request_id = register_spawned_reply(pending, next_request_id, SpawnedReply::Retained(retained.reply)).await?;
            Ok(SpawnedLifeOutput::RetainedArrival { request_id, delivery_id: retained.id, artifact_manifest_path, evidence })
        }
        (verdict_tx, None) => {
            let request_id = register_spawned_verdict(pending, next_request_id, verdict_tx).await?;
            Ok(SpawnedLifeOutput::Arrival { request_id, artifact_manifest_path, evidence })
        }
        _ => Err("spawned arrival must select one acknowledgement contract".into()),
    }
}

async fn register_spawned_verdict(
    pending: &PendingRequests,
    next_request_id: &mut u64,
    verdict_tx: Option<tokio::sync::oneshot::Sender<DeliveryVerdict>>,
) -> Result<Option<u64>, String> {
    let Some(verdict_tx) = verdict_tx else {
        return Ok(None);
    };
    register_required_spawned_verdict(pending, next_request_id, verdict_tx).await.map(Some)
}

async fn register_required_spawned_verdict(
    pending: &PendingRequests,
    next_request_id: &mut u64,
    verdict_tx: tokio::sync::oneshot::Sender<DeliveryVerdict>,
) -> Result<u64, String> {
    register_spawned_reply(pending, next_request_id, SpawnedReply::Ordinary(verdict_tx)).await
}

async fn register_spawned_reply(
    pending: &PendingRequests,
    next_request_id: &mut u64,
    reply: SpawnedReply,
) -> Result<u64, String> {
    let request_id = *next_request_id;
    *next_request_id = next_request_id
        .checked_add(1)
        .ok_or_else(|| "spawned life request id overflow".to_string())?;
    match pending.verdicts.lock().await.entry(request_id) {
        std::collections::btree_map::Entry::Vacant(entry) => { entry.insert(reply); }
        std::collections::btree_map::Entry::Occupied(_) => return Err("spawned life request id already has a reply contract".into()),
    }
    Ok(request_id)
}

async fn pump_spawned_life_inputs(
    pending: PendingRequests,
    maximum_frame_bytes: u64,
) -> Result<(), String> {
    let mut lines = BoundedJsonLineReader::new(tokio::io::stdin(), maximum_frame_bytes)?;
    while let Some(line) = lines.next_line().await? {
        let input: SpawnedLifeInput = serde_json::from_str(&line)
            .map_err(|error| format!("spawned life input is malformed: {error}"))?;
        accept_spawned_life_input(&pending, input).await?;
    }
    Err("spawned life input closed".to_string())
}

async fn accept_spawned_life_input(pending: &PendingRequests, input: SpawnedLifeInput) -> Result<(), String> {
    let request_id = match &input {
        SpawnedLifeInput::LedgerChanged => return pending.ledger.acknowledge(),
        SpawnedLifeInput::DeliveryVerdict { request_id, .. } | SpawnedLifeInput::RetainedDelivery { request_id, .. } => *request_id,
    };
    let reply = pending.verdicts.lock().await.remove(&request_id)
        .ok_or_else(|| format!("spawned life received unknown request id {request_id}"))?;
    match (reply, input) {
        (SpawnedReply::Ordinary(sender), SpawnedLifeInput::DeliveryVerdict { verdict, .. }) => { let _ = sender.send(verdict); }
        (SpawnedReply::Retained(sender), SpawnedLifeInput::RetainedDelivery { delivery, .. }) => { let _ = sender.send(delivery); }
        _ => return Err("spawned life reply changed its request acknowledgement contract".into()),
    }
    Ok(())
}

pub struct OwnOutboundMovement {
    pub movement: Movement,
    metadata: Result<InvocationMetadata, String>,
    cursor: TailCursor,
}

impl OwnOutboundMovement {
    pub fn metadata(&self) -> Result<&InvocationMetadata, String> {
        self.metadata.as_ref().map_err(Clone::clone)
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct TailCursor {
    seq: u64,
    offset: u64,
}

static LEDGER_CURSOR_TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(1);

fn validate_private_cursor_path(path: &Path) -> Result<(), String> {
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => {
            return Err(format!(
                "ledger cursor '{}' cannot be inspected: {error}",
                path.display()
            ));
        }
    };
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(format!(
            "ledger cursor '{}' is not a regular non-symlink file",
            path.display()
        ));
    }
    #[cfg(windows)]
    {
        use octopus_file_storage::windows;
        windows::open_regular(path).and_then(|file| windows::verify_private_file(&file))
            .map_err(|error| format!("ledger cursor '{}' is not private: {error}", path.display()))?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        if metadata.uid() != unsafe { libc::geteuid() } {
            return Err(format!(
                "ledger cursor '{}' is owned by another user",
                path.display()
            ));
        }
        if metadata.permissions().mode() & 0o777 != 0o600 {
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).map_err(
                |error| {
                    format!(
                        "ledger cursor '{}' cannot be made owner-only: {error}",
                        path.display()
                    )
                },
            )?;
        }
    }
    Ok(())
}

fn read_bounded_ledger_line<R: BufRead>(
    reader: &mut R,
    buffer: &mut Vec<u8>,
    maximum_bytes: u64,
) -> Result<usize, String> {
    read_bounded_line(reader, buffer, maximum_bytes, "ledger row")
}

fn complete_ledger_json_line(line: &[u8]) -> Option<&[u8]> {
    line.strip_suffix(b"\n")
        .map(|line| line.strip_suffix(b"\r").unwrap_or(line))
}

pub struct LedgerTailReader {
    boot_prefix: Option<octopus_interface_transport::VerifiedReaderPrefix>,
    interface: InterfaceId,
    movements_path: PathBuf,
    decoder: DurableMovementDecoder,
    blobs_dir: PathBuf,
    host_io_limits: InterfaceHostIoLimits,
    cursor_path: PathBuf,
    cursor: TailCursor,
    pending_cursor: TailCursor,
    spotlight: Option<LedgerSqliteReader>,
    resume_without_wait: bool,
    foreign_catch_up_pending: bool,
    returned_own_through: TailCursor,
    wake_source: LedgerWakeSource,
    change_watch: Option<LedgerChangeWatch>,
}

pub struct LedgerReplayReader {
    reader: LedgerTailReader,
    end_offset: u64,
    exhausted: bool,
}

impl LedgerReplayReader {
    pub fn open(ctx: &InterfaceLiftContext) -> Result<Self, String> {
        let limits = ctx.required_host_io_limits()?;
        let end_offset = std::fs::metadata(&ctx.movements_path)
            .map_err(|error| format!("ledger replay boundary cannot be read: {error}"))?
            .len();
        Ok(Self {
            reader: LedgerTailReader::from_cursor(
                ctx,
                limits,
                TailCursor::default(),
                PathBuf::new(),
            )?,
            end_offset,
            exhausted: false,
        })
    }

    pub fn read_batch(
        &mut self,
        maximum_movements: usize,
    ) -> Result<Option<Vec<OwnOutboundMovement>>, String> {
        if maximum_movements == 0 {
            return Err("ledger replay batch must allow at least one movement".into());
        }
        if self.exhausted {
            return Ok(None);
        }
        let batch = self.reader.read_from(
            self.reader.pending_cursor,
            false,
            maximum_movements,
            Some(self.end_offset),
            false,
        )?;
        self.exhausted = !self.reader.resume_without_wait;
        Ok(Some(batch))
    }

    pub fn envelope(
        &self,
        own: &OwnOutboundMovement,
    ) -> Result<InterfaceInvocationEnvelope, String> {
        self.reader.envelope(own)
    }

    /// Capture an authoritative point-read using the same strict coordinates and
    /// bounded artifact capture as sequential replay. A cache never grants access.
    pub fn envelope_for_movement(
        &self,
        movement: Movement,
    ) -> Result<InterfaceInvocationEnvelope, String> {
        self.reader.envelope_for_movement(&movement)
    }
}

#[cfg(target_os = "macos")]
pub struct LedgerChangeWatch {
    events: tokio::sync::mpsc::UnboundedReceiver<Result<(), String>>,
    queue: std::os::fd::RawFd,
    thread: Option<std::thread::JoinHandle<()>>,
}

#[cfg(target_os = "macos")]
const KQUEUE_STOP_IDENT: libc::uintptr_t = 1;

#[cfg(target_os = "macos")]
impl Drop for LedgerChangeWatch {
    fn drop(&mut self) {
        let trigger = libc::kevent {
            ident: KQUEUE_STOP_IDENT,
            filter: libc::EVFILT_USER,
            flags: 0,
            fflags: libc::NOTE_TRIGGER,
            data: 0,
            udata: std::ptr::null_mut(),
        };
        unsafe {
            libc::kevent(
                self.queue,
                &trigger,
                1,
                std::ptr::null_mut(),
                0,
                std::ptr::null(),
            );
        }
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl LedgerTailReader {
    pub fn open(ctx: &InterfaceLiftContext) -> Result<Self, String> {
        Self::open_named(ctx, "default")
    }

    pub fn open_named(ctx: &InterfaceLiftContext, reader: &str) -> Result<Self, String> {
        let host_io_limits = ctx.required_host_io_limits()?;
        Self::open_named_with_limits(ctx, reader, host_io_limits)
    }

    pub fn open_with_limits(
        ctx: &InterfaceLiftContext,
        host_io_limits: InterfaceHostIoLimits,
    ) -> Result<Self, String> {
        Self::open_named_with_limits(ctx, "default", host_io_limits)
    }

    pub fn open_named_with_limits(
        ctx: &InterfaceLiftContext,
        reader: &str,
        host_io_limits: InterfaceHostIoLimits,
    ) -> Result<Self, String> {
        if !ctx.movements_path.is_absolute() || !ctx.blobs_dir.is_absolute() {
            return Err(format!(
                "interface '{}' ledger reader requires explicit ledger and blob read handles",
                ctx.interface.as_str()
            ));
        }
        host_io_limits.validate()?;
        let var_dir = ctx.interface_var_dir();
        #[cfg(unix)]
        std::fs::create_dir_all(&var_dir).map_err(|e| {
            format!(
                "interface '{}' var dir '{}' cannot be created: {e}",
                ctx.interface.as_str(),
                var_dir.display()
            )
        })?;
        octopus_interface_transport::ensure_owner_only_directory(&var_dir, "interface ledger reader directory")?;
        let cursor_name = reader
            .chars()
            .map(|character| {
                if character.is_ascii_alphanumeric() || character == '-' || character == '_' {
                    character
                } else {
                    '_'
                }
            })
            .collect::<String>();
        if cursor_name.trim_matches('_').is_empty() {
            return Err("ledger reader id must contain an alphanumeric character".to_string());
        }
        let cursor_path = if reader == "default" {
            var_dir.join("ledger-cursor.json")
        } else {
            var_dir.join(format!("ledger-cursor.{cursor_name}.json"))
        };
        validate_private_cursor_path(&cursor_path)?;
        let cursor = match octopus_interfaces::read_artifact_carrier_file_bounded(
            &cursor_path,
            host_io_limits.max_control_frame_bytes,
        ) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|error| {
                format!(
                    "interface '{}' ledger cursor '{}' is malformed: {error}",
                    ctx.interface.as_str(),
                    cursor_path.display()
                )
            })?,
            Err(InterfaceArtifactFileError::ReadPayload { source, .. })
                if source.kind() == std::io::ErrorKind::NotFound =>
            {
                TailCursor::default()
            }
            Err(error) => {
                return Err(format!(
                    "interface '{}' ledger cursor '{}' cannot be read: {e}",
                    ctx.interface.as_str(),
                    cursor_path.display(),
                    e = error
                ));
            }
        };
        Self::from_cursor(ctx, host_io_limits, cursor, cursor_path)
    }

    fn from_cursor(
        ctx: &InterfaceLiftContext,
        host_io_limits: InterfaceHostIoLimits,
        cursor: TailCursor,
        cursor_path: PathBuf,
    ) -> Result<Self, String> {
        if !ctx.movements_path.is_absolute() || !ctx.blobs_dir.is_absolute() {
            return Err("ledger reader requires absolute ledger and blob read handles".into());
        }
        host_io_limits.validate()?;
        let decoder = DurableMovementDecoder::for_log(&ctx.movements_path);
        Ok(Self {
            interface: ctx.interface.clone(),
            movements_path: ctx.movements_path.clone(),
            decoder,
            boot_prefix: ctx.boot_prefix.clone(),
            blobs_dir: ctx.blobs_dir.clone(),
            host_io_limits,
            cursor_path,
            cursor,
            pending_cursor: cursor,
            spotlight: LedgerSqliteReader::open(&ctx.ledger_index_path).ok(),
            resume_without_wait: false,
            foreign_catch_up_pending: false,
            returned_own_through: cursor,
            wake_source: ctx.ledger_wake.clone(),
            change_watch: None,
        })
    }

    pub fn next_seq(&self) -> u64 {
        self.cursor.seq
    }

    pub fn read_new(&mut self) -> Result<Vec<OwnOutboundMovement>, String> {
        self.read_from(self.cursor, true, usize::MAX, None, false)
    }

    pub fn read_new_uncommitted_limit(
        &mut self,
        maximum_movements: usize,
    ) -> Result<Vec<OwnOutboundMovement>, String> {
        if maximum_movements == 0 {
            return Ok(Vec::new());
        }
        self.read_from(self.pending_cursor, false, maximum_movements, None, false)
    }

    pub fn read_new_uncommitted_with_refusals_limit(
        &mut self,
        maximum_movements: usize,
    ) -> Result<Vec<OwnOutboundMovement>, String> {
        if maximum_movements == 0 {
            return Ok(Vec::new());
        }
        self.read_from(self.pending_cursor, false, maximum_movements, None, true)
    }

    fn read_from(
        &mut self,
        start: TailCursor,
        advance_empty_scan: bool,
        maximum_movements: usize,
        end_offset: Option<u64>,
        include_refusals: bool,
    ) -> Result<Vec<OwnOutboundMovement>, String> {
        let file = match std::fs::File::open(&self.movements_path) {
            Ok(file) => file,
            Err(error)
                if error.kind() == std::io::ErrorKind::NotFound && end_offset.is_none() =>
            {
                return Ok(Vec::new());
            }
            Err(error) => {
                return Err(format!(
                    "ledger '{}' cannot be opened: {error}",
                    self.movements_path.display()
                ));
            }
        };
        let mut reader = std::io::BufReader::new(file);
        let ledger_metadata = reader.get_ref().metadata().map_err(|error|
            format!("ledger metadata cannot be read: {error}"))?;
        let prefix = self.boot_prefix.as_ref().filter(|p| p.matches(&self.interface, &ledger_metadata));
        let ledger_len = ledger_metadata.len();
        let ledger_len = match end_offset {
            Some(end) if end > ledger_len => {
                return Err(format!("ledger was truncated below replay boundary {end}"));
            }
            Some(end) => end,
            None => ledger_len,
        };
        if start.offset > ledger_len {
            return Err(format!(
                "ledger '{}' was truncated below committed cursor offset {}",
                self.movements_path.display(),
                start.offset
            ));
        }
        let interval_end = start
            .seq
            .saturating_add(AUTHORITATIVE_LEDGER_SCAN_MOVEMENT_BUDGET as u64);
        let indexed_candidate_seq = self.spotlight.as_ref().and_then(|spotlight| {
            let progress = spotlight.progress().ok()?;
            if progress.watermark <= start.seq
                || progress.durable_end_offset < start.offset
                || progress.durable_end_offset > ledger_len
            {
                return None;
            }
            spotlight
                .bounded_interface_delivery_candidate(
                    self.interface.as_str(),
                    start.seq,
                    interval_end.min(progress.watermark),
                )
                .ok()
                .flatten()
                .filter(|candidate| {
                    candidate.start_offset >= start.offset
                        && candidate.end_offset <= progress.durable_end_offset
                })
                .map(|candidate| candidate.seq)
        });
        reader
            .seek(std::io::SeekFrom::Start(start.offset))
            .map_err(|error| format!("ledger seek to {} failed: {error}", start.offset))?;

        let mut scanned = start;
        let mut scanned_rows = 0_usize;
        let mut incomplete_tail = false;
        let mut own = Vec::new();
        let mut line = Vec::new();
        while scanned_rows < AUTHORITATIVE_LEDGER_SCAN_MOVEMENT_BUDGET
            && scanned.offset < ledger_len
        {
            if let Some((seq, offset)) = (!include_refusals)
                .then_some(prefix)
                .flatten()
                .and_then(|p| p.foreign_gap(scanned.seq, scanned.offset, ledger_len))
            {
                // Check the cursor/offset pair in authoritative bytes; an old or
                // malformed cursor must not turn a future delivery into an empty scan.
                read_bounded_ledger_line(&mut reader, &mut line, self.host_io_limits.max_control_frame_bytes)?;
                let row = complete_ledger_json_line(&line).ok_or("incomplete row in verified boot prefix")?;
                let route = decode_durable_movement_route(row, scanned.seq as usize).map_err(|e| e.to_string())?;
                if route.seq.0 != scanned.seq || route.kind == MovementKind::InterfaceOutbound
                    && route.to == Endpoint::Interface(self.interface.clone()) {
                    return Err("reader cursor disagrees with verified boot prefix".into());
                }
                reader.seek(std::io::SeekFrom::Start(offset)).map_err(|error| error.to_string())?;
                scanned = TailCursor { seq, offset };
                if offset == ledger_len { break; }
            }
            let row_start = scanned.offset;
            let read = read_bounded_ledger_line(
                &mut reader,
                &mut line,
                self.host_io_limits.max_control_frame_bytes,
            )?;
            if read == 0 {
                break;
            }
            let Some(json_line) = complete_ledger_json_line(&line) else {
                incomplete_tail = true;
                break;
            };
            if row_start.saturating_add(read as u64) > ledger_len {
                incomplete_tail = true;
                break;
            }
            let route = decode_durable_movement_route(json_line, scanned.seq as usize).map_err(
                |error| {
                    format!(
                        "ledger row at offset {} is not a movement (fail-closed): {error}",
                        scanned.offset
                    )
                },
            )?;
            if route.seq.0 != scanned.seq {
                return Err(format!(
                    "ledger row at offset {} carries seq {}, expected {}",
                    scanned.offset, route.seq.0, scanned.seq
                ));
            }
            scanned.offset = scanned
                .offset
                .checked_add(read as u64)
                .ok_or_else(|| "ledger cursor offset overflowed".to_string())?;
            scanned.seq = scanned
                .seq
                .checked_add(1)
                .ok_or_else(|| "ledger cursor sequence overflowed".to_string())?;
            scanned_rows += 1;
            let addressed_here = route.kind == MovementKind::InterfaceOutbound
                && matches!(&route.from, Endpoint::Interface(_))
                && matches!(&route.to, Endpoint::Interface(target) if target == &self.interface);
            let refused_here = include_refusals
                && route.kind == MovementKind::DeliveryRefused
                && matches!(&route.from, Endpoint::Interface(source) if source == &self.interface);
            if !addressed_here && !refused_here {
                continue;
            }
            let movement = self
                .decoder
                .decode(json_line, route.seq.0 as usize)
                .map_err(|error| {
                    format!(
                        "ledger row at offset {row_start} addressed to interface '{}' is invalid: {error}",
                        self.interface.as_str()
                    )
                })?;
            let metadata = strict_interface_outbound_metadata(&movement, &self.interface);
            let movement_seq = movement.seq.0;
            own.push(OwnOutboundMovement {
                movement,
                metadata,
                cursor: scanned,
            });
            if own.len() == maximum_movements
                || indexed_candidate_seq.is_some_and(|candidate| movement_seq <= candidate)
            {
                break;
            }
        }
        self.resume_without_wait = !incomplete_tail && scanned.offset < ledger_len;
        self.pending_cursor = scanned;
        if let Some(last) = own.last() {
            self.returned_own_through = last.cursor;
        }
        if advance_empty_scan && own.is_empty() {
            self.advance_scanned()?;
        }
        Ok(own)
    }

    pub fn advance_settled_scan(&mut self) -> Result<(), String> {
        if self.returned_own_through.seq > self.cursor.seq {
            return Err(format!(
                "interface '{}' cannot advance its ledger cursor past own movement {} before committing it",
                self.interface.as_str(),
                self.returned_own_through.seq.saturating_sub(1)
            ));
        }
        self.advance_scanned()
    }

    pub fn advance_scanned(&mut self) -> Result<(), String> {
        if self.resume_without_wait {
            if self.cursor != self.pending_cursor {
                self.foreign_catch_up_pending = true;
            }
        } else if self.foreign_catch_up_pending
            || self.pending_cursor.seq.saturating_sub(self.cursor.seq) >= AUTHORITATIVE_LEDGER_SCAN_MOVEMENT_BUDGET as u64 {
            self.persist_cursor(&self.pending_cursor)?;
            self.foreign_catch_up_pending = false;
        }
        self.cursor = self.pending_cursor;
        Ok(())
    }

    pub async fn wait_for_change(&mut self, cancel: &CancellationToken) -> Result<(), String> {
        if std::mem::take(&mut self.resume_without_wait) {
            tokio::task::yield_now().await;
            return Ok(());
        }
        if self.change_watch.is_none() {
            self.change_watch = Some(ledger_change_watch(&self.movements_path, &self.wake_source)?);
            return Ok(());
        }
        self.change_watch
            .as_mut()
            .expect("ledger change watch installed above")
            .wait(cancel, &self.movements_path)
            .await
    }

    pub fn commit(&mut self) -> Result<(), String> {
        self.persist_cursor(&self.pending_cursor)?;
        self.cursor = self.pending_cursor;
        self.foreign_catch_up_pending = false;
        Ok(())
    }

    pub fn commit_through(&mut self, own: &OwnOutboundMovement) -> Result<(), String> {
        if own.cursor.seq < self.cursor.seq || own.cursor.offset < self.cursor.offset {
            return Err(format!(
                "cannot move interface '{}' cursor backward from seq {} offset {} to seq {} offset {}",
                self.interface.as_str(),
                self.cursor.seq,
                self.cursor.offset,
                own.cursor.seq,
                own.cursor.offset
            ));
        }
        self.persist_cursor(&own.cursor)?;
        self.cursor = own.cursor;
        self.foreign_catch_up_pending = false;
        Ok(())
    }

    fn persist_cursor(&self, cursor: &TailCursor) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(cursor).expect("tail cursor is always serializable");
        if bytes.len() as u64 > self.host_io_limits.max_control_frame_bytes {
            return Err(format!(
                "cursor '{}' exceeds declared interface ceiling of {} bytes",
                self.cursor_path.display(),
                self.host_io_limits.max_control_frame_bytes
            ));
        }
        let parent = self.cursor_path.parent().ok_or_else(|| {
            format!(
                "cursor '{}' has no parent directory",
                self.cursor_path.display()
            )
        })?;
        let sequence = LEDGER_CURSOR_TEMP_SEQUENCE
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |value| {
                value.checked_add(1)
            })
            .map_err(|_| "ledger cursor temp sequence overflowed".to_string())?;
        let name = self
            .cursor_path
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(|| {
                format!(
                    "cursor '{}' has no UTF-8 file name",
                    self.cursor_path.display()
                )
            })?;
        let tmp = parent.join(format!(".{name}.{}.{}.tmp", std::process::id(), sequence));
        #[cfg(unix)]
        let opened = {
            use std::os::unix::fs::OpenOptionsExt;
            std::fs::OpenOptions::new().write(true).create_new(true)
                .mode(0o600).custom_flags(libc::O_NOFOLLOW).open(&tmp)
        };
        #[cfg(windows)]
        let opened = octopus_file_storage::windows::create_private_file(&tmp);
        let mut file = opened.map_err(|error| {
            format!("cursor temp '{}' cannot be created: {error}", tmp.display())
        })?;
        let result = (|| -> Result<(), String> {
            use std::io::Write;
            file.write_all(&bytes).map_err(|error| {
                format!("cursor temp '{}' cannot be written: {error}", tmp.display())
            })?;
            file.sync_all().map_err(|error| {
                format!("cursor temp '{}' cannot be synced: {error}", tmp.display())
            })?;
            drop(file);
            #[cfg(unix)]
            let renamed = std::fs::rename(&tmp, &self.cursor_path);
            #[cfg(windows)]
            let renamed = octopus_file_storage::windows::rename(&tmp, &self.cursor_path, true);
            renamed.map_err(|error| {
                format!(
                    "cursor rename '{}' failed: {error}",
                    self.cursor_path.display()
                )
            })?;
            octopus_file_storage::sync_directory_all(parent).map_err(|error| {
                format!(
                    "cursor directory '{}' cannot be synced: {error}",
                    parent.display()
                )
            })?;
            validate_private_cursor_path(&self.cursor_path)
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        result
    }

    pub fn envelope(
        &self,
        own: &OwnOutboundMovement,
    ) -> Result<InterfaceInvocationEnvelope, String> {
        own.metadata()?;
        self.envelope_for_movement(&own.movement)
    }

    pub fn envelope_for_movement(
        &self,
        movement: &Movement,
    ) -> Result<InterfaceInvocationEnvelope, String> {
        capture_envelope(&self.interface, &self.blobs_dir, self.host_io_limits, movement)
    }
}

pub fn capture_envelope(
    interface: &InterfaceId,
    blobs_dir: &Path,
    limits: InterfaceHostIoLimits,
    movement: &Movement,
) -> Result<InterfaceInvocationEnvelope, String> {
    let metadata = strict_interface_outbound_metadata(movement, interface)?;
    let artifact = movement.artifact.clone().ok_or_else(|| {
        format!(
            "outbound movement seq {} for interface '{}' carries no artifact",
            movement.seq.0,
            interface.as_str()
        )
    })?;
    let manifest_path = blobs_dir.join(artifact.content.to_hex());
    let artifact_file = InterfaceArtifactFile::new(&manifest_path)
        .map_err(|e| {
            format!(
                "outbound artifact manifest blob '{}' cannot be opened as a manifest: {e}",
                manifest_path.display()
            )
        })?
        .with_payload_cache_root(blobs_dir);
    let captured = artifact_file
        .read_bounded(limits.max_manifest_bytes, limits.max_payload_bytes)
        .map_err(|error| {
            format!(
                "outbound artifact manifest blob '{}' cannot be captured: {error}",
                manifest_path.display()
            )
        })?;
    let artifact_file = InterfaceArtifactFile::from_captured_snapshot(
        manifest_path.clone(),
        captured.manifest_bytes,
        captured.payload_bytes,
    )
    .map_err(|error| {
        format!(
            "outbound artifact manifest blob '{}' cannot be pinned as a captured carrier: {error}",
            manifest_path.display()
        )
    })?;
    let mut remaining = limits.max_payload_bytes;
    let mut artifact_binding_payloads: ArtifactBindingPayloadSet = Vec::new();
    for binding_ref in &metadata.artifact_binding_refs {
        let binding_blob_path = blobs_dir.join(binding_ref.content.to_hex());
        artifact_binding_payloads.push(resolve_artifact_binding_payload(
            &binding_blob_path,
            binding_ref,
            limits,
            &mut remaining,
        )?);
    }
    Ok(InterfaceInvocationEnvelope {
        artifact,
        artifact_file,
        artifact_binding_payloads,
        metadata: Some(metadata),
    })
}

fn strict_interface_outbound_metadata(
    movement: &Movement,
    interface: &InterfaceId,
) -> Result<InvocationMetadata, String> {
    if movement.kind != MovementKind::InterfaceOutbound
        || !matches!(&movement.from, Endpoint::Interface(_))
        || !matches!(&movement.to, Endpoint::Interface(target) if target == interface)
    {
        return Err(format!(
            "movement seq {} is not outbound to interface '{}'",
            movement.seq.0,
            interface.as_str()
        ));
    }
    let metadata = movement
        .invocation_metadata
        .as_ref()
        .and_then(|metadata| metadata.invocation())
        .cloned()
        .ok_or_else(|| {
            format!(
                "outbound movement seq {} for interface '{}' carries no invocation metadata",
                movement.seq.0,
                interface.as_str()
            )
        })?;
    let runtime = metadata.runtime().ok_or_else(|| {
        format!(
            "outbound movement seq {} for interface '{}' carries no runtime coordinates",
            movement.seq.0,
            interface.as_str()
        )
    })?;
    if &runtime.interface != interface {
        return Err(format!(
            "outbound movement seq {} for interface '{}' carries mismatched runtime coordinates",
            movement.seq.0,
            interface.as_str()
        ));
    }
    Ok(metadata)
}

#[cfg(target_os = "macos")]
impl LedgerChangeWatch {
    pub async fn wait(&mut self, cancel: &CancellationToken, path: &Path) -> Result<(), String> {
        let event = tokio::select! {
            _ = cancel.cancelled() => return Ok(()),
            event = self.events.recv() => event,
        };
        match event {
            Some(result) => result,
            None => Err(format!(
                "ledger '{}' kqueue watcher channel closed",
                path.display()
            )),
        }
    }
}

#[cfg(not(target_os = "macos"))]
pub fn ledger_change_watch(path: &Path, source: &LedgerWakeSource) -> Result<LedgerChangeWatch, String> {
    source.subscribe(path)
}

#[cfg(target_os = "macos")]
pub fn ledger_change_watch(path: &Path, _source: &LedgerWakeSource) -> Result<LedgerChangeWatch, String> {
    use std::os::fd::AsRawFd;

    let file = std::fs::File::open(path).map_err(|error| {
        format!(
            "ledger '{}' cannot be opened for kqueue: {error}",
            path.display()
        )
    })?;
    let queue = unsafe { libc::kqueue() };
    if queue < 0 {
        return Err(format!(
            "ledger '{}' kqueue cannot be created: {}",
            path.display(),
            std::io::Error::last_os_error()
        ));
    }
    let vnode_event = libc::kevent {
        ident: file.as_raw_fd() as libc::uintptr_t,
        filter: libc::EVFILT_VNODE,
        flags: libc::EV_ADD | libc::EV_CLEAR,
        fflags: libc::NOTE_WRITE
            | libc::NOTE_EXTEND
            | libc::NOTE_ATTRIB
            | libc::NOTE_RENAME
            | libc::NOTE_DELETE
            | libc::NOTE_REVOKE,
        data: 0,
        udata: std::ptr::null_mut(),
    };
    let stop_event = libc::kevent {
        ident: KQUEUE_STOP_IDENT,
        filter: libc::EVFILT_USER,
        flags: libc::EV_ADD | libc::EV_CLEAR,
        fflags: 0,
        data: 0,
        udata: std::ptr::null_mut(),
    };
    let changes = [vnode_event, stop_event];
    let result = unsafe {
        libc::kevent(
            queue,
            changes.as_ptr(),
            changes.len() as libc::c_int,
            std::ptr::null_mut(),
            0,
            std::ptr::null(),
        )
    };
    if result < 0 {
        let error = std::io::Error::last_os_error();
        unsafe {
            libc::close(queue);
        }
        return Err(format!(
            "ledger '{}' kqueue watch cannot be registered: {error}",
            path.display(),
        ));
    }
    let (tx, events) = tokio::sync::mpsc::unbounded_channel();
    let thread_path = path.to_path_buf();
    let thread = std::thread::Builder::new()
        .name("octopus-ledger-watch".to_string())
        .spawn(move || {
            let _file = file;
            loop {
                let mut event = std::mem::MaybeUninit::<libc::kevent>::uninit();
                let count = unsafe {
                    libc::kevent(
                        queue,
                        std::ptr::null(),
                        0,
                        event.as_mut_ptr(),
                        1,
                        std::ptr::null(),
                    )
                };
                if count < 0 {
                    let error = std::io::Error::last_os_error();
                    if error.kind() == std::io::ErrorKind::Interrupted {
                        continue;
                    }
                    let _ = tx.send(Err(format!(
                        "ledger '{}' kqueue read failed: {error}",
                        thread_path.display()
                    )));
                    break;
                }
                if count == 0 {
                    continue;
                }
                let event = unsafe { event.assume_init() };
                if event.filter == libc::EVFILT_USER && event.ident == KQUEUE_STOP_IDENT {
                    break;
                }
                if event.flags & libc::EV_ERROR != 0 {
                    let _ = tx.send(Err(format!(
                        "ledger '{}' kqueue event failed: {}",
                        thread_path.display(),
                        std::io::Error::from_raw_os_error(event.data as i32)
                    )));
                    break;
                }
                if tx.send(Ok(())).is_err() {
                    break;
                }
            }
            unsafe {
                libc::close(queue);
            }
        })
        .map_err(|error| {
            unsafe {
                libc::close(queue);
            }
            format!(
                "ledger '{}' kqueue watcher thread cannot start: {error}",
                path.display()
            )
        })?;
    Ok(LedgerChangeWatch {
        events,
        queue,
        thread: Some(thread),
    })
}

pub fn resolve_artifact_binding_payload(
    blob_path: &Path,
    reference: &ArtifactRef,
    limits: InterfaceHostIoLimits,
    remaining: &mut u64,
) -> Result<ArtifactBindingPayload, String> {
    let bytes = octopus_interfaces::read_artifact_carrier_file_bounded(
        blob_path,
        limits
            .max_manifest_bytes
            .max(limits.max_payload_bytes.min(*remaining)),
    )
    .map_err(|error| error.to_string())?;
    if ContentHash::of_bytes(&bytes) != reference.content {
        return Err("artifact-binding carrier differs from its exact admitted reference".into());
    }
    let cache_root = octopus_file_storage::canonicalize(
        blob_path
            .parent()
            .ok_or("artifact-binding blob has no cache root")?,
    )
    .map_err(|error| error.to_string())?;
    match serde_json::from_slice::<InterfaceArtifactManifest>(&bytes) {
        Ok(manifest) if !manifest.payload_path.as_os_str().is_empty() => {
            if bytes.len() as u64 > limits.max_manifest_bytes {
                return Err("artifact-binding manifest exceeds its declared ceiling".into());
            }
            if manifest.label.trim().is_empty() || !manifest.payload_path.is_absolute() {
                return Err(
                    "artifact-binding manifest has an empty label or non-absolute payload path"
                        .into(),
                );
            }
            match manifest.payload_content_hash.as_deref() {
                Some(hash) => {
                    let hash = ContentHash::from_hex(hash)
                        .ok_or("artifact-binding manifest has an invalid payload hash")?;
                    ArtifactBindingPayload::from_pinned_file(
                        reference.clone(),
                        cache_root.join(hash.to_hex()),
                        hash,
                        limits.max_payload_bytes,
                    )
                    .map_err(|error| error.to_string())
                }
                None => {
                    let bytes = octopus_interfaces::read_artifact_carrier_file_bounded(
                        &manifest.payload_path,
                        limits.max_payload_bytes.min(*remaining),
                    )
                    .map_err(|error| error.to_string())?;
                    *remaining -= bytes.len() as u64;
                    Ok(ArtifactBindingPayload::new(reference.clone(), bytes))
                }
            }
        }
        _ => ArtifactBindingPayload::from_pinned_file(
            reference.clone(),
            cache_root.join(reference.content.to_hex()),
            reference.content,
            limits.max_payload_bytes,
        )
        .map_err(|error| error.to_string()),
    }
}
