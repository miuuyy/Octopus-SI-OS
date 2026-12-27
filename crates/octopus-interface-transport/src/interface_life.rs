use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

#[cfg(unix)]
use std::ffi::CString;
#[cfg(unix)]
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
#[cfg(unix)]
use std::os::unix::ffi::OsStrExt;

use crate::process_authority::{
    ProcessAuthoritySpecExecution, resolve_process_exact_path, resolve_required_repository_file,
};
use crate::life_process::{LifeProcess, exit_result, finish_stderr};
use octopus_descriptors::{ArtifactId, InterfaceId, ProcessAuthoritySpec};
use octopus_interfaces::{
    DeliveryVerdict, InterfaceArtifactFile, InterfaceArtifactManifest, InterfaceInvocationEnvelope,
};
use octopus_ledger::{ArtifactRef, ContentHash};
use octopus_file_storage::metadata::FileStamp;
use std::time::SystemTime;
use octopus_run_record::RunRecordsIndex;
use sha2::Sha256;
use tokio_util::sync::CancellationToken;
use tokio_util::task::AbortOnDropHandle;

use crate::{InterfaceActivationArrival, InterfaceActivationEvidence, SystemInterfaceEmission};

pub const RESOLVED_INTERFACE_DESCRIPTOR_ENV: &str = "OCTOPUS_INTERFACE_DESCRIPTOR_JSON";
pub const INTERFACE_HOST_IO_LIMITS_ENV: &str = "OCTOPUS_INTERFACE_HOST_IO_LIMITS";
static STDERR_CAPTURE_SEQUENCE: AtomicU64 = AtomicU64::new(0);
const OWNER_EXECUTABLE_PREFIX: &str = "owner://";
const INTERFACE_EXECUTABLE_PREFIX: &str = "interface://";
const IMPORTED_EXECUTABLE_BUILD_RECEIPT_FILE: &str = "build-receipt.json";
const INTERFACE_PRIVATE_ENVIRONMENT_FILE: &str = "environment.json";
const INTERFACE_PRIVATE_ENVIRONMENT_MAX_BYTES: u64 = 1024 * 1024;

const RETAINED_STDERR_CAPTURES: usize = 16;

fn retire_stderr_captures(var_dir: &Path, keep: usize) -> Result<(), String> {
    let entries = match std::fs::read_dir(var_dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(format!("life stderr captures in '{}' cannot be listed: {error}", var_dir.display())),
    };
    let mut captures = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| format!("life stderr captures in '{}' cannot be listed: {error}", var_dir.display()))?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let Some(order) = name
            .strip_prefix("interface-life.stderr.")
            .and_then(|rest| rest.strip_suffix(".log"))
            .and_then(|rest| {
                let mut parts = rest.split('.');
                let started_at = parts.next()?.parse::<u128>().ok()?;
                let pid = parts.next()?.parse::<u64>().ok()?;
                let sequence = parts.next()?.parse::<u64>().ok()?;
                parts.next().is_none().then_some((started_at, sequence, pid))
            })
        else {
            continue;
        };
        if entry.file_type().is_ok_and(|kind| kind.is_file()) {
            captures.push((order, entry.path()));
        }
    }
    captures.sort();
    let excess = captures.len().saturating_sub(keep);
    for (_, path) in captures.into_iter().take(excess) {
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("life stderr capture '{}' cannot be retired: {error}", path.display())),
        }
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InterfaceHostIoLimits {
    pub max_control_frame_bytes: u64,
    pub max_stderr_bytes: u64,
    pub max_manifest_bytes: u64,
    pub max_payload_bytes: u64,
}

impl InterfaceHostIoLimits {
    pub fn validate(self) -> Result<(), String> {
        for (name, value) in [
            ("max_control_frame_bytes", self.max_control_frame_bytes),
            ("max_stderr_bytes", self.max_stderr_bytes),
            ("max_manifest_bytes", self.max_manifest_bytes),
            ("max_payload_bytes", self.max_payload_bytes),
        ] {
            if value == 0 {
                return Err(format!(
                    "interface host I/O limit '{name}' must be positive"
                ));
            }
        }
        usize::try_from(self.max_control_frame_bytes)
            .map_err(|_| "protocol frame ceiling exceeds host address space".to_string())?;
        Ok(())
    }
}

pub struct BoundedJsonLineReader<R> {
    reader: tokio::io::BufReader<R>,
    buffer: Vec<u8>,
    maximum_bytes: usize,
    failure: Option<String>,
}

impl<R> BoundedJsonLineReader<R>
where
    R: tokio::io::AsyncRead + Unpin,
{
    pub fn new(reader: R, maximum_bytes: u64) -> Result<Self, String> {
        let maximum_bytes = usize::try_from(maximum_bytes)
            .map_err(|_| "protocol frame ceiling exceeds host address space".to_string())?;
        if maximum_bytes == 0 {
            return Err("protocol frame ceiling must be positive".to_string());
        }
        Ok(Self {
            reader: tokio::io::BufReader::new(reader),
            buffer: Vec::new(),
            maximum_bytes,
            failure: None,
        })
    }

    pub async fn next_line(&mut self) -> Result<Option<String>, String> {
        if let Some(error) = &self.failure {
            return Err(error.clone());
        }
        let result = self.read_line().await;
        if let Err(error) = &result {
            self.failure = Some(error.clone());
        }
        result
    }

    async fn read_line(&mut self) -> Result<Option<String>, String> {
        use tokio::io::AsyncBufReadExt;

        loop {
            let available = self
                .reader
                .fill_buf()
                .await
                .map_err(|error| format!("protocol output read failed: {error}"))?;
            if available.is_empty() {
                if self.buffer.is_empty() {
                    return Ok(None);
                }
                return Err("protocol output ended with an unterminated frame".to_string());
            }
            let newline = available.iter().position(|byte| *byte == b'\n');
            let take = newline.map_or(available.len(), |index| index + 1);
            if take > self.maximum_bytes.saturating_sub(self.buffer.len()) {
                return Err(format!(
                    "protocol output frame exceeds declared ceiling of {} bytes",
                    self.maximum_bytes
                ));
            }
            self.buffer.extend_from_slice(&available[..take]);
            self.reader.consume(take);
            if newline.is_some() {
                if self.buffer.last() == Some(&b'\n') {
                    self.buffer.pop();
                }
                if self.buffer.last() == Some(&b'\r') {
                    self.buffer.pop();
                }
                return self.finish_line().map(Some);
            }
        }
    }

    fn finish_line(&mut self) -> Result<String, String> {
        String::from_utf8(std::mem::take(&mut self.buffer))
            .map_err(|error| format!("protocol output is not UTF-8: {error}"))
    }
}

pub fn serialize_bounded_json_line<T: serde::Serialize>(
    value: &T,
    maximum_bytes: u64,
    name: &str,
) -> Result<Vec<u8>, String> {
    let maximum_bytes = usize::try_from(maximum_bytes)
        .map_err(|_| "protocol frame ceiling exceeds host address space".to_string())?;
    if maximum_bytes == 0 {
        return Err("protocol frame ceiling must be positive".to_string());
    }
    let mut bytes =
        serde_json::to_vec(value).map_err(|error| format!("{name} did not serialize: {error}"))?;
    bytes.push(b'\n');
    if bytes.len() > maximum_bytes {
        return Err(format!(
            "{name} exceeds declared ceiling of {maximum_bytes} bytes"
        ));
    }
    Ok(bytes)
}

pub fn read_bounded_line<R: std::io::BufRead>(
    reader: &mut R,
    buffer: &mut Vec<u8>,
    maximum_bytes: u64,
    subject: &str,
) -> Result<usize, String> {
    let maximum_bytes = usize::try_from(maximum_bytes)
        .map_err(|_| format!("{subject} ceiling exceeds host address space"))?;
    buffer.clear();
    loop {
        let available = reader
            .fill_buf()
            .map_err(|error| format!("{subject} read failed: {error}"))?;
        if available.is_empty() {
            return Ok(buffer.len());
        }
        let newline = available.iter().position(|byte| *byte == b'\n');
        let take = newline.map_or(available.len(), |index| index + 1);
        if take > maximum_bytes.saturating_sub(buffer.len()) {
            return Err(format!(
                "{subject} exceeds declared ceiling of {maximum_bytes} bytes"
            ));
        }
        buffer.extend_from_slice(&available[..take]);
        reader.consume(take);
        if newline.is_some() {
            return Ok(buffer.len());
        }
    }
}

pub async fn drain_bounded_stderr<R>(
    mut reader: R,
    maximum_bytes: u64,
    interface: InterfaceId,
    process_name: &'static str,
    private_path: Option<PathBuf>,
) -> Result<(), String>
where
    R: tokio::io::AsyncRead + Unpin,
{
    use tokio::io::AsyncReadExt;

    let mut observed = 0_u64;
    let mut digest = blake3::Hasher::new();
    let mut buffer = [0_u8; 8192];
    let mut private_file = None;
    loop {
        let read = match reader.read(&mut buffer).await {
            Ok(0) => break,
            Ok(read) => read,
            Err(error) => {
                return Err(format!(
                    "interface '{}' {process_name} stderr read failed: {error}",
                    interface.as_str()
                ));
            }
        };
        observed = observed.checked_add(read as u64).ok_or_else(|| {
            format!(
                "interface '{}' {process_name} stderr byte count overflowed",
                interface.as_str()
            )
        })?;
        digest.update(&buffer[..read]);
        if observed > maximum_bytes {
            return Err(format!(
                "interface '{}' {process_name} stderr exceeded declared ceiling of {maximum_bytes} bytes after {observed} bytes (digest {})",
                interface.as_str(),
                digest.finalize().to_hex()
            ));
        }
        if private_file.is_none()
            && let Some(path) = private_path.as_ref()
        {
            let mut options = std::fs::OpenOptions::new();
            options.create_new(true).write(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            private_file = Some(options.open(path).map_err(|error| {
                format!(
                    "interface '{}' {process_name} private stderr '{}' cannot be opened: {error}",
                    interface.as_str(),
                    path.display()
                )
            })?);
        }
        if let Some(file) = private_file.as_mut() {
            use std::io::Write;
            file.write_all(&buffer[..read]).map_err(|error| {
                format!(
                    "interface '{}' {process_name} private stderr cannot be written: {error}",
                    interface.as_str()
                )
            })?;
        }
    }
    if let Some(file) = private_file.as_mut() {
        file.sync_all().map_err(|error| {
            format!(
                "interface '{}' {process_name} private stderr cannot be synced: {error}",
                interface.as_str()
            )
        })?;
    }
    if observed > 0 {
        let digest = digest.finalize().to_hex().to_string();
        tracing::warn!(
            interface = interface.as_str(),
            process = process_name,
            stderr_digest = digest,
            observed_bytes = observed,
            private_path = private_path.as_ref().map(|path| path.display().to_string()),
            "spawned process wrote private stderr diagnostics"
        );
    }
    Ok(())
}

#[derive(Clone, Copy, Debug)]
pub struct InterfaceLedgerReadHandles<'a> {
    pub movements_path: &'a Path,
    pub ledger_index_path: &'a Path,
    pub blobs_dir: &'a Path,
    pub limits: InterfaceHostIoLimits,
}

#[derive(Clone)]
pub struct InterfaceLiftContext {
    pub interface: InterfaceId,
    pub interface_dir: PathBuf,
    pub descriptor_snapshot: Option<octopus_interfaces::InterfaceDescriptor>,
    pub var_dir: PathBuf,
    pub movements_path: PathBuf,
    pub boot_prefix: Option<crate::VerifiedReaderPrefix>,
    pub ledger_wake: octopus_interfaces::ledger_wake::LedgerWakeSource,
    pub blobs_dir: PathBuf,
    pub ledger_index_path: PathBuf,
    pub root_slots: BTreeMap<String, PathBuf>,
    pub host_io_limits: Option<InterfaceHostIoLimits>,
    pub arrivals: tokio::sync::mpsc::Sender<InterfaceActivationArrival>,
    pub(crate) emissions: tokio::sync::mpsc::Sender<SystemInterfaceEmission>,
    pub cancel: CancellationToken,
    pub(crate) readiness: InterfaceLifeReadiness,
    pub(crate) asleep: InterfaceLifeSleep,
    #[cfg(unix)]
    pub(crate) inherited_sockets: InheritedSockets,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InterfaceSleepDeclaration {
    pub through_seq: Option<u64>,
    pub sockets: Vec<PathBuf>,
}

#[derive(Clone, Default)]
pub(crate) struct InterfaceLifeSleep {
    declaration: Arc<std::sync::Mutex<Option<InterfaceSleepDeclaration>>>,
}

impl InterfaceLifeSleep {
    fn declare(&self, declaration: InterfaceSleepDeclaration) -> Result<(), String> {
        if declaration.through_seq.is_none() && declaration.sockets.is_empty() {
            return Err("a sleeping life must name a movement boundary or a socket that wakes it".to_string());
        }
        if let Some(socket) = declaration.sockets.iter().find(|socket| !socket.is_absolute()) {
            return Err(format!("sleeping life socket '{}' is not absolute", socket.display()));
        }
        let mut slot = self
            .declaration
            .lock()
            .map_err(|_| "interface life sleep lock is poisoned".to_string())?;
        if slot.is_some() {
            return Err("life declared sleep twice".to_string());
        }
        *slot = Some(declaration);
        Ok(())
    }

    pub(crate) fn declared(&self) -> Option<InterfaceSleepDeclaration> {
        self.declaration.lock().ok().and_then(|slot| slot.clone())
    }
}

#[cfg(unix)]
pub(crate) struct InheritedSocket {
    pub(crate) path: PathBuf,
    pub(crate) listener: std::os::fd::OwnedFd,
    pub(crate) connections: Vec<std::os::fd::OwnedFd>,
}

#[cfg(unix)]
#[derive(Clone, Default)]
pub(crate) struct InheritedSockets {
    sockets: Arc<std::sync::Mutex<Vec<InheritedSocket>>>,
}

#[cfg(unix)]
impl InheritedSockets {
    pub(crate) fn new(sockets: Vec<InheritedSocket>) -> Self {
        Self { sockets: Arc::new(std::sync::Mutex::new(sockets)) }
    }

    fn take(&self) -> Vec<InheritedSocket> {
        self.sockets.lock().map(|mut held| std::mem::take(&mut *held)).unwrap_or_default()
    }
}

pub const INHERITED_SOCKETS_ENV: &str = "OCTOPUS_INHERITED_SOCKETS";

#[cfg(unix)]
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct InheritedSocketDescriptors {
    listener: i32,
    connections: Vec<i32>,
}

#[cfg(unix)]
pub struct InheritedSocketHandles {
    pub listener: std::os::unix::net::UnixListener,
    pub connections: Vec<std::os::unix::net::UnixStream>,
}

#[cfg(unix)]
pub fn take_inherited_socket(path: &Path) -> Option<InheritedSocketHandles> {
    use std::os::fd::FromRawFd;
    static INHERITED: std::sync::OnceLock<std::sync::Mutex<BTreeMap<PathBuf, InheritedSocketDescriptors>>> =
        std::sync::OnceLock::new();
    let inherited = INHERITED.get_or_init(|| {
        let parsed = std::env::var(INHERITED_SOCKETS_ENV)
            .ok()
            .and_then(|value| serde_json::from_str(&value).ok())
            .unwrap_or_default();
        std::sync::Mutex::new(parsed)
    });
    let descriptors = inherited.lock().ok()?.remove(path)?;
    let is_socket = |fd: i32| {
        let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
        unsafe { libc::fstat(fd, stat.as_mut_ptr()) == 0 && stat.assume_init().st_mode & libc::S_IFMT == libc::S_IFSOCK }
    };
    if !is_socket(descriptors.listener) {
        return None;
    }
    let listener = unsafe { std::os::unix::net::UnixListener::from_raw_fd(descriptors.listener) };
    listener.set_nonblocking(true).ok()?;
    let connections = descriptors
        .connections
        .into_iter()
        .filter(|fd| is_socket(*fd))
        .map(|fd| unsafe { std::os::unix::net::UnixStream::from_raw_fd(fd) })
        .filter(|connection| connection.set_nonblocking(true).is_ok())
        .collect();
    Some(InheritedSocketHandles { listener, connections })
}

#[derive(Clone, Default)]
pub(crate) struct InterfaceLifeReadiness {
    sender: Arc<std::sync::Mutex<Option<tokio::sync::oneshot::Sender<Result<(), String>>>>>,
    publication: Option<tokio::sync::watch::Receiver<Option<Result<(), String>>>>,
}

pub struct InterfaceLifeReadyPublication {
    sender: tokio::sync::watch::Sender<Option<Result<(), String>>>,
}

impl InterfaceLifeReadyPublication {
    pub fn complete(self, result: Result<(), String>) -> Result<(), String> {
        self.sender.send(Some(result))
            .map_err(|_| "interface life readiness publication receiver was dropped".to_string())
    }
}

impl InterfaceLifeReadiness {
    pub(crate) fn channel() -> (Self, tokio::sync::oneshot::Receiver<Result<(), String>>) {
        let (sender, receiver) = tokio::sync::oneshot::channel();
        (
            Self {
                sender: Arc::new(std::sync::Mutex::new(Some(sender))),
                publication: None,
            },
            receiver,
        )
    }

    pub(crate) fn signaled(&self) -> bool {
        self.sender.lock().is_ok_and(|sender| sender.is_none())
    }

    pub(crate) fn signal(&self, result: Result<(), String>) -> Result<(), String> {
        let Some(sender) = self
            .sender
            .lock()
            .map_err(|_| "interface life readiness lock is poisoned".to_string())?
            .take()
        else {
            return Ok(());
        };
        sender
            .send(result)
            .map_err(|_| "interface life readiness receiver was dropped".to_string())
    }
}

impl InterfaceLiftContext {
    pub fn unprivileged(
        interface: InterfaceId,
        interface_dir: PathBuf,
        descriptor_snapshot: Option<octopus_interfaces::InterfaceDescriptor>,
        var_dir: PathBuf,
        movements_path: PathBuf,
        blobs_dir: PathBuf,
        ledger_index_path: PathBuf,
        root_slots: BTreeMap<String, PathBuf>,
        arrivals: tokio::sync::mpsc::Sender<InterfaceActivationArrival>,
        cancel: CancellationToken,
    ) -> Self {
        let (emissions, receiver) = tokio::sync::mpsc::channel(1);
        drop(receiver);
        Self {
            interface,
            interface_dir,
            descriptor_snapshot,
            var_dir,
            movements_path,
            boot_prefix: None,
            ledger_wake: Default::default(),
            blobs_dir,
            ledger_index_path,
            root_slots,
            host_io_limits: None,
            arrivals,
            emissions,
            cancel,
            readiness: InterfaceLifeReadiness::default(),
            asleep: InterfaceLifeSleep::default(),
            #[cfg(unix)]
            inherited_sockets: InheritedSockets::default(),
        }
    }

    pub fn fall_asleep(&self, through_seq: u64) -> Result<(), String> {
        self.asleep.declare(InterfaceSleepDeclaration { through_seq: Some(through_seq), sockets: Vec::new() })
    }

    pub fn fall_asleep_holding(&self, through_seq: Option<u64>, sockets: Vec<PathBuf>) -> Result<(), String> {
        self.asleep.declare(InterfaceSleepDeclaration { through_seq, sockets })
    }

    pub fn sleep_declaration(&self) -> Option<InterfaceSleepDeclaration> {
        self.asleep.declared()
    }

    pub fn with_readiness_channel(
        mut self,
    ) -> (Self, tokio::sync::oneshot::Receiver<Result<(), String>>) {
        let (readiness, receiver) = InterfaceLifeReadiness::channel();
        self.readiness = readiness;
        (self, receiver)
    }

    pub fn with_readiness_publication_channel(
        self,
    ) -> (Self, tokio::sync::oneshot::Receiver<Result<(), String>>, InterfaceLifeReadyPublication) {
        let (mut ctx, receiver) = self.with_readiness_channel();
        let (sender, published) = tokio::sync::watch::channel(None);
        ctx.readiness.publication = Some(published);
        (ctx, receiver, InterfaceLifeReadyPublication { sender })
    }

    pub async fn signal_ready(&self) -> Result<(), String> {
        if self.cancel.is_cancelled() {
            return Err("interface life readiness publication cancelled".into());
        }
        self.readiness.signal(Ok(()))?;
        let Some(mut publication) = self.readiness.publication.clone() else {
            return Ok(());
        };
        loop {
            if self.cancel.is_cancelled() {
                return Err("interface life readiness publication cancelled".into());
            }
            if let Some(result) = publication.borrow_and_update().clone() {
                return result;
            }
            tokio::select! {
                biased;
                _ = self.cancel.cancelled() => return Err("interface life readiness publication cancelled".into()),
                changed = publication.changed() => changed
                    .map_err(|_| "interface life readiness publisher closed without confirmation".to_string())?,
            }
        }
    }

    pub fn signal_startup_failed(&self, error: impl Into<String>) -> Result<(), String> {
        self.readiness.signal(Err(error.into()))
    }

    pub fn with_host_io_limits(mut self, limits: InterfaceHostIoLimits) -> Result<Self, String> {
        limits.validate()?;
        self.host_io_limits = Some(limits);
        Ok(self)
    }

    pub fn with_system_emission_sender(
        mut self,
        emissions: tokio::sync::mpsc::Sender<SystemInterfaceEmission>,
    ) -> Self {
        self.emissions = emissions;
        self
    }

    pub fn required_host_io_limits(&self) -> Result<InterfaceHostIoLimits, String> {
        let limits = self.host_io_limits.ok_or_else(|| {
            format!(
                "interface '{}' has no process-owned host I/O limits",
                self.interface.as_str()
            )
        })?;
        limits.validate()?;
        Ok(limits)
    }

    pub async fn hand_system_emission(
        &self,
        artifact: crate::SystemInterfaceEmissionArtifact,
        source_movement_seq: u64,
        to_interface: InterfaceId,
    ) -> Result<DeliveryVerdict, String> {
        let artifact = match artifact {
            crate::SystemInterfaceEmissionArtifact::Materialized(artifact) => {
                let limits = self.required_host_io_limits()?;
                crate::SystemInterfaceEmissionArtifact::Materialized(
                    artifact
                        .capture_bounded(limits.max_manifest_bytes, limits.max_payload_bytes)
                        .map_err(|error| {
                            format!("interface output carrier capture failed: {error}")
                        })?,
                )
            }
            artifact @ crate::SystemInterfaceEmissionArtifact::Reference(_) => artifact,
        };
        let (verdict_tx, verdict_rx) = tokio::sync::oneshot::channel();
        self.emissions
            .send(SystemInterfaceEmission::host_attested(
                artifact,
                self.interface.clone(),
                source_movement_seq,
                to_interface,
                verdict_tx,
            ))
            .await
            .map_err(|_| "system emission intake closed".to_string())?;
        verdict_rx
            .await
            .map_err(|_| "system emission verdict channel dropped".to_string())
    }

    pub fn ledger_read_handles(&self) -> Result<InterfaceLedgerReadHandles<'_>, String> {
        let limits = self.required_host_io_limits()?;
        if [&self.movements_path, &self.ledger_index_path, &self.blobs_dir]
            .into_iter()
            .any(|path| !path.is_absolute())
        {
            return Err(format!(
                "interface '{}' requires explicit ledger, index and blob read handles",
                self.interface.as_str()
            ));
        }
        Ok(InterfaceLedgerReadHandles {
            movements_path: &self.movements_path,
            ledger_index_path: &self.ledger_index_path,
            blobs_dir: &self.blobs_dir,
            limits,
        })
    }

    pub fn interface_var_dir(&self) -> PathBuf {
        self.var_dir.clone()
    }

    pub fn interface_registry_dir(&self) -> PathBuf {
        self.interface_dir.clone()
    }

    pub fn resolved_interface_descriptor(
        &self,
    ) -> Result<octopus_interfaces::InterfaceDescriptor, String> {
        resolved_interface_descriptor_from_parts(
            &self.interface,
            &self.interface_dir,
            self.descriptor_snapshot.as_ref(),
        )
    }

    fn life_process_install_root(&self) -> Result<PathBuf, String> {
        self.root_slot(crate::INTERFACE_LIFE_INSTALL_ROOT_SLOT)
            .map(Path::to_path_buf)
    }

    fn registry_install_root(&self) -> Result<PathBuf, String> {
        self.interface_dir
            .parent()
            .and_then(Path::parent)
            .and_then(Path::parent)
            .map(Path::to_path_buf)
            .ok_or_else(|| {
                format!(
                    "interface registry directory '{}' has no install root",
                    self.interface_dir.display()
                )
            })
    }

    pub fn root_slot(&self, name: &str) -> Result<&Path, String> {
        self.root_slots
            .get(name)
            .map(PathBuf::as_path)
            .ok_or_else(|| {
                format!(
                    "interface '{}' requires unbound root slot '{}'",
                    self.interface.as_str(),
                    name
                )
            })
    }

    pub async fn hand_arrival(
        &self,
        artifact: InterfaceArtifactFile,
        evidence: Vec<InterfaceActivationEvidence>,
    ) -> Result<DeliveryVerdict, String> {
        let limits = self.required_host_io_limits()?;
        let artifact = artifact
            .capture_bounded(limits.max_manifest_bytes, limits.max_payload_bytes)
            .map_err(|error| format!("interface output carrier capture failed: {error}"))?;
        let (verdict_tx, verdict_rx) = tokio::sync::oneshot::channel();
        self.arrivals
            .send(InterfaceActivationArrival {
                artifact,
                interface: self.interface.clone(),
                evidence,
                verdict_tx: Some(verdict_tx),
                retained: None,
            })
            .await
            .map_err(|_| "arrival intake closed; the spine is shutting down".to_string())?;
        verdict_rx
            .await
            .map_err(|_| "arrival verdict channel dropped before admission".to_string())
    }

    pub async fn hand_arrival_retained(
        &self,
        artifact: InterfaceArtifactFile,
        evidence: Vec<InterfaceActivationEvidence>,
        delivery_id: &str,
    ) -> Result<octopus_ledger::ArtifactDelivery, String> {
        validate_retained_delivery_id(delivery_id)?;
        let limits = self.required_host_io_limits()?;
        let artifact = artifact
            .capture_bounded(limits.max_manifest_bytes, limits.max_payload_bytes)
            .map_err(|error| format!("interface output carrier capture failed: {error}"))?;
        let (reply, result) = tokio::sync::oneshot::channel();
        self.arrivals
            .send(InterfaceActivationArrival {
                artifact,
                interface: self.interface.clone(),
                evidence,
                verdict_tx: None,
                retained: Some(crate::RetainedInterfaceArrival {
                    id: delivery_id.to_string(),
                    reply,
                }),
            })
            .await
            .map_err(|_| "arrival intake closed; the spine is shutting down".to_string())?;
        result
            .await
            .map_err(|_| "retained arrival reply channel dropped before completion".to_string())?
    }

    pub async fn hand_admitted_arrival(
        &self,
        artifact: InterfaceArtifactFile,
        evidence: Vec<InterfaceActivationEvidence>,
    ) -> Result<u64, String> {
        match self.hand_arrival(artifact, evidence).await? {
            DeliveryVerdict::Admitted { seq } => Ok(seq),
            DeliveryVerdict::Refused { reason, detail } => Err(format!(
                "runtime refused interface '{}' output as '{}': {}",
                self.interface.as_str(),
                reason.as_str(),
                detail
            )),
        }
    }

    pub fn failure_artifact(
        &self,
        source_movement_seq: u64,
        failure_class: &str,
        details: serde_json::Value,
    ) -> Result<InterfaceArtifactFile, String> {
        let payload = serde_json::to_vec(&serde_json::json!({
            "source_movement_seq": source_movement_seq,
            "failure_class": failure_class,
            "details": details,
        }))
        .map_err(|error| format!("interface failure artifact did not encode: {error}"))?;
        InterfaceArtifactFile::write(
            self.var_dir.join("failure-artifacts"),
            &format!("{}.failure", self.interface.as_str()),
            &payload,
        )
        .map_err(|error| format!("interface failure artifact did not materialize: {error}"))
    }

    pub async fn hand_admitted_failure(
        &self,
        source_movement_seq: u64,
        failure_class: &str,
        details: serde_json::Value,
    ) -> Result<u64, String> {
        let artifact = self.failure_artifact(source_movement_seq, failure_class, details)?;
        self.hand_admitted_arrival(artifact, Vec::new()).await
    }

    pub fn pinned_run_record_bytes(
        &self,
        envelope: &InterfaceInvocationEnvelope,
    ) -> Result<Vec<u8>, String> {
        if !self.blobs_dir.is_absolute() {
            return Err(format!(
                "interface '{}' requires an explicit blob read handle for the pinned run record",
                self.interface.as_str()
            ));
        }
        let runtime = envelope
            .metadata
            .as_ref()
            .and_then(|metadata| metadata.runtime.as_ref())
            .ok_or_else(|| {
                format!(
                    "interface '{}' invocation carries no runtime metadata",
                    self.interface.as_str()
                )
            })?;
        let expected = runtime
            .run_record_hash
            .as_deref()
            .and_then(ContentHash::from_hex)
            .ok_or_else(|| {
                format!(
                    "interface '{}' invocation carries no valid run_record_hash",
                    self.interface.as_str()
                )
            })?;
        let path = self.blobs_dir.join(expected.to_hex());
        let bytes = std::fs::read(&path).map_err(|error| {
            format!(
                "interface '{}' pinned run blob '{}' cannot be read: {error}",
                self.interface.as_str(),
                path.display()
            )
        })?;
        let observed = ContentHash::of_bytes(&bytes);
        if observed != expected {
            return Err(format!(
                "interface '{}' pinned run blob '{}' hashes to {}, not {}",
                self.interface.as_str(),
                path.display(),
                observed.to_hex(),
                expected.to_hex()
            ));
        }
        Ok(bytes)
    }
}

pub type InterfaceLifeFuture = Pin<Box<dyn Future<Output = Result<(), String>> + Send>>;

pub type InterfaceLiftFn = Arc<dyn Fn(InterfaceLiftContext) -> InterfaceLifeFuture + Send + Sync>;

pub fn interfaces_mentioned_in_live_runs(
    run_records_dir: &Path,
) -> Result<BTreeSet<InterfaceId>, String> {
    let mut index = RunRecordsIndex::new();
    index.catch_up(run_records_dir).map_err(|error| {
        format!(
            "run records directory '{}' cannot be indexed: {error}",
            run_records_dir.display()
        )
    })?;
    Ok(index.interfaces_requiring_life())
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SpawnLifeConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub private_environment_root_slot: Option<String>,
    pub processes: Vec<SpawnLifeCommand>,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SpawnLifeCommand {
    pub bin: String,
    pub io_limits: InterfaceHostIoLimits,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub doctor: Option<SpawnLifeDoctorCommand>,
    #[serde(default)]
    pub private_var_directories: BTreeSet<String>,
    #[serde(default)]
    pub args: Vec<SpawnLifeArgument>,
    #[serde(default)]
    pub required_files: BTreeSet<String>,
    #[serde(default)]
    pub env: std::collections::BTreeMap<String, String>,
    #[serde(default)]
    pub inherit_env: BTreeSet<String>,
    #[serde(default)]
    pub required_env: BTreeSet<String>,
    #[serde(default)]
    pub inherit_env_from_interface: BTreeSet<String>,
    pub authority: ProcessAuthoritySpec,
    #[serde(default)]
    pub coordinate_root_slots: BTreeSet<String>,
    pub read_handles: BTreeSet<InterfaceProcessReadHandle>,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SpawnLifeDoctorCommand {
    pub args: Vec<String>,
    pub timeout_ms: u64,
}

#[derive(Clone, Debug)]
pub struct ResolvedSpawnLifeExecutable {
    pub executable: PathBuf,
    pub working_directory: PathBuf,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(untagged)]
pub enum SpawnLifeArgument {
    Literal(String),
    RepositoryFile(SpawnLifeRepositoryFileArgument),
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SpawnLifeRepositoryFileArgument {
    pub repository_file: String,
}

#[derive(
    Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, serde::Serialize, serde::Deserialize,
)]
#[serde(rename_all = "snake_case")]
pub enum InterfaceProcessReadHandle {
    Ledger,
    Blobs,
    LedgerIndex,
}

#[derive(Clone, Debug)]
pub struct ResolvedSpawnLifeConfig {
    pub config: SpawnLifeConfig,
    pub fingerprint: ContentHash,
    pub interface_descriptor: octopus_interfaces::InterfaceDescriptor,
}

#[derive(Clone, Debug)]
pub struct ValidatedSpawnLifeConfig {
    pub config: SpawnLifeConfig,
    pub interface_descriptor: octopus_interfaces::InterfaceDescriptor,
}

struct LoadedSpawnLifeConfig {
    own_files: BTreeMap<String, Vec<u8>>,
    config: SpawnLifeConfig,
    interface_descriptor: octopus_interfaces::InterfaceDescriptor,
}

struct ResolvedInterfaceDescriptorFiles {
    interface_dir: PathBuf,
    own_files: BTreeMap<String, Vec<u8>>,
    descriptor: octopus_interfaces::InterfaceDescriptor,
}

fn resolve_interface_descriptor_files(
    registry_root: &Path,
    interface: &InterfaceId,
) -> Result<Option<ResolvedInterfaceDescriptorFiles>, String> {
    let interface_dir = registry_root.join("interface").join(interface.as_str());
    match std::fs::symlink_metadata(&interface_dir) {
        Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {}
        Ok(_) => {
            return Err(format!(
                "interface directory '{}' is not a regular directory",
                interface_dir.display()
            ));
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(format!(
                "interface directory '{}' cannot be inspected: {error}",
                interface_dir.display()
            ));
        }
    }
    let own_files = read_interface_json_files(&interface_dir)?;
    let descriptor_path = interface_dir.join("interface.json");
    let descriptor_bytes = own_files.get("interface.json").ok_or_else(|| {
        format!(
            "interface descriptor '{}' is absent",
            descriptor_path.display()
        )
    })?;
    let descriptor: octopus_interfaces::InterfaceDescriptor =
        octopus_descriptors::parse_strict(descriptor_bytes).map_err(|error| {
            format!(
                "interface descriptor '{}' is malformed: {error}",
                descriptor_path.display()
            )
        })?;
    if descriptor.id != *interface {
        return Err(format!(
            "interface descriptor '{}' has id '{}' instead of folder id '{}'",
            descriptor_path.display(),
            descriptor.id,
            interface
        ));
    }
    Ok(Some(ResolvedInterfaceDescriptorFiles {
        interface_dir,
        own_files,
        descriptor,
    }))
}

pub fn interface_descriptor_from_process_env(
    interface: &InterfaceId,
) -> Result<Option<octopus_interfaces::InterfaceDescriptor>, String> {
    let Some(bytes) = std::env::var_os(RESOLVED_INTERFACE_DESCRIPTOR_ENV) else {
        return Ok(None);
    };
    let bytes = bytes.into_string().map_err(|_| {
        format!(
            "{RESOLVED_INTERFACE_DESCRIPTOR_ENV} is not valid UTF-8 for interface '{}'",
            interface.as_str()
        )
    })?;
    let descriptor = octopus_descriptors::parse_strict::<octopus_interfaces::InterfaceDescriptor>(
        bytes.as_bytes(),
    )
    .map_err(|error| {
        format!(
            "{RESOLVED_INTERFACE_DESCRIPTOR_ENV} is malformed for interface '{}': {error}",
            interface.as_str()
        )
    })?;
    if descriptor.id != *interface || !descriptor.has_interface_driver() {
        return Err(format!(
            "{RESOLVED_INTERFACE_DESCRIPTOR_ENV} does not describe executable interface '{}'",
            interface.as_str()
        ));
    }
    Ok(Some(descriptor))
}

pub fn resolved_interface_descriptor_from_parts(
    interface: &InterfaceId,
    interface_dir: &Path,
    descriptor_snapshot: Option<&octopus_interfaces::InterfaceDescriptor>,
) -> Result<octopus_interfaces::InterfaceDescriptor, String> {
    if let Some(descriptor) = descriptor_snapshot {
        if descriptor.id != *interface || !descriptor.has_interface_driver() {
            return Err(format!(
                "descriptor snapshot does not describe executable interface '{}'",
                interface.as_str()
            ));
        }
        return Ok(descriptor.clone());
    }
    let registry_root = interface_dir
        .parent()
        .and_then(Path::parent)
        .ok_or_else(|| {
            format!(
                "interface directory '{}' has no registry root",
                interface_dir.display()
            )
        })?;
    resolve_interface_descriptor(registry_root, interface)?.ok_or_else(|| {
        format!(
            "interface '{}' resolves no descriptor",
            interface.as_str()
        )
    })
}

pub fn resolve_interface_descriptor(
    registry_root: &Path,
    interface: &InterfaceId,
) -> Result<Option<octopus_interfaces::InterfaceDescriptor>, String> {
    Ok(
        resolve_interface_descriptor_files(registry_root, interface)?
            .map(|resolved| resolved.descriptor),
    )
}

pub fn spawn_life_config_of(
    registry_root: &Path,
    interface: &InterfaceId,
) -> Result<Option<SpawnLifeConfig>, String> {
    Ok(resolve_spawn_life_config(registry_root, interface)?.map(|resolved| resolved.config))
}

pub fn resolve_spawn_life_config(
    registry_root: &Path,
    interface: &InterfaceId,
) -> Result<Option<ResolvedSpawnLifeConfig>, String> {
    resolve_spawn_life_config_with_verification(
        registry_root,
        interface,
        &mut ImportedExecutableVerification::default(),
    )
}

pub(crate) fn resolve_spawn_life_config_with_verification(
    registry_root: &Path,
    interface: &InterfaceId,
    verification: &mut ImportedExecutableVerification,
) -> Result<Option<ResolvedSpawnLifeConfig>, String> {
    let Some(loaded) = load_spawn_life_config(registry_root, interface)? else {
        return Ok(None);
    };
    let mut fingerprint_material = Vec::new();
    append_json_fingerprint(
        &mut fingerprint_material,
        interface.as_str(),
        &loaded.own_files,
    );
    append_life_repository_file_fingerprints(
        &mut fingerprint_material,
        registry_root,
        interface,
        &loaded.config,
    )?;
    append_owner_life_dependencies(
        &mut fingerprint_material,
        registry_root,
        interface,
        &loaded.config,
        true,
    )?;
    append_imported_life_dependency_fingerprints(
        &mut fingerprint_material,
        registry_root,
        &loaded.config,
        ImportedDependencyFingerprint::Content,
        Some(verification),
    )?;
    Ok(Some(ResolvedSpawnLifeConfig {
        config: loaded.config,
        fingerprint: ContentHash::of_bytes(&fingerprint_material),
        interface_descriptor: loaded.interface_descriptor,
    }))
}

pub fn validate_spawn_life_config(
    registry_root: &Path,
    interface: &InterfaceId,
) -> Result<Option<ValidatedSpawnLifeConfig>, String> {
    Ok(
        load_spawn_life_config(registry_root, interface)?.map(|loaded| ValidatedSpawnLifeConfig {
            config: loaded.config,
            interface_descriptor: loaded.interface_descriptor,
        }),
    )
}

fn load_spawn_life_config(
    registry_root: &Path,
    interface: &InterfaceId,
) -> Result<Option<LoadedSpawnLifeConfig>, String> {
    let Some(resolved) = resolve_interface_descriptor_files(registry_root, interface)? else {
        return Ok(None);
    };
    let ResolvedInterfaceDescriptorFiles {
        interface_dir,
        own_files,
        descriptor: resolved_descriptor,
    } = resolved;
    let (life_path, life_bytes) = match own_files.get("life.json") {
        Some(bytes) => (interface_dir.join("life.json"), bytes),
        None => return Ok(None),
    };
    if !resolved_descriptor.has_interface_driver() {
        return Err(format!(
            "interface '{}' has executable life '{}' but resolves no interface_driver_ref",
            interface.as_str(),
            life_path.display()
        ));
    }
    let config = parse_spawn_life_config(&life_path, life_bytes)?;
    for process in &config.processes {
        interface_config_env_names(&resolved_descriptor, &process.inherit_env_from_interface)?;
    }
    Ok(Some(LoadedSpawnLifeConfig {
        own_files,
        config,
        interface_descriptor: resolved_descriptor,
    }))
}

pub fn resolve_spawn_life_executable(
    registry_root: &Path,
    interface: &InterfaceId,
    installation_root: &Path,
    command: &SpawnLifeCommand,
) -> Result<ResolvedSpawnLifeExecutable, String> {
    let owner_root = registry_root.join("interface").join(interface.as_str());
    let (declared_program, working_directory) =
        resolve_executable_base(&command.bin, &owner_root, installation_root)?;
    let search_path = command
        .inherit_env
        .contains("PATH")
        .then(|| std::env::var_os("PATH"))
        .flatten();
    let executable = crate::process_authority::resolve_executable(
        &declared_program,
        &working_directory,
        search_path.as_deref(),
    )?;
    if (command.bin.starts_with(OWNER_EXECUTABLE_PREFIX)
        || command.bin.starts_with(INTERFACE_EXECUTABLE_PREFIX))
        && !executable.starts_with(&working_directory)
    {
        return Err(format!(
            "interface-owned executable '{}' escapes owner directory '{}'",
            executable.display(),
            working_directory.display()
        ));
    }
    Ok(ResolvedSpawnLifeExecutable {
        executable,
        working_directory,
    })
}

pub(crate) fn resolved_spawn_life_source_fingerprint(
    registry_root: &Path,
    interface: &InterfaceId,
    resolved: &ResolvedSpawnLifeConfig,
    verification: &mut ImportedExecutableVerification,
) -> Result<ContentHash, String> {
    let mut material = Vec::new();
    append_json_metadata_fingerprint(
        &mut material,
        &registry_root.join("interface").join(interface.as_str()),
        None,
    )?;
    let repository_root = registry_root.parent().ok_or_else(|| {
        format!(
            "registry root '{}' has no repository parent",
            registry_root.display()
        )
    })?;
    for declared in life_repository_files(&resolved.config) {
        let path = resolve_life_file(&declared, registry_root, interface, repository_root)?;
        append_path_metadata_fingerprint(
            &mut material,
            &format!("repository-file/{declared}"),
            &path,
            true,
        )?;
    }
    append_imported_life_dependency_fingerprints(
        &mut material,
        registry_root,
        &resolved.config,
        ImportedDependencyFingerprint::Source,
        Some(verification),
    )?;
    append_owner_life_dependencies(
        &mut material,
        registry_root,
        interface,
        &resolved.config,
        false,
    )?;
    Ok(ContentHash::of_bytes(&material))
}

pub(crate) fn interface_private_environment_source_fingerprint(
    var_dir: &Path,
) -> Result<ContentHash, String> {
    let path = var_dir.join(INTERFACE_PRIVATE_ENVIRONMENT_FILE);
    let mut material = Vec::new();
    append_fingerprint_part(
        &mut material,
        "interface-private-environment-path",
        path.as_os_str().as_encoded_bytes(),
    );
    let Some(bytes) = read_validated_private_environment_bytes(var_dir)? else {
        append_fingerprint_part(&mut material, "state", b"absent");
        return Ok(ContentHash::of_bytes(&material));
    };
    append_fingerprint_part(&mut material, "state", b"present");
    append_fingerprint_part(&mut material, "content", &bytes);
    Ok(ContentHash::of_bytes(&material))
}

fn read_validated_private_environment_bytes(var_dir: &Path) -> Result<Option<Vec<u8>>, String> {
    let path = var_dir.join(INTERFACE_PRIVATE_ENVIRONMENT_FILE);
    let metadata = match std::fs::symlink_metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(format!(
                "interface private environment '{}' cannot be inspected: {error}",
                path.display()
            ));
        }
    };
    let var_dir_metadata = std::fs::symlink_metadata(var_dir).map_err(|error| {
        format!(
            "interface private directory '{}' cannot be inspected: {error}",
            var_dir.display()
        )
    })?;
    validate_private_environment_directory_metadata(var_dir, &var_dir_metadata)?;
    validate_private_environment_file_metadata(&path, &metadata)?;
    #[cfg(windows)]
    let bytes = read_windows_private_environment(var_dir, metadata.len())?;
    #[cfg(not(windows))]
    let bytes = std::fs::read(&path).map_err(|error| {
        format!(
            "interface private environment '{}' cannot be read: {error}",
            path.display()
        )
    })?;
    Ok(Some(bytes))
}

pub(crate) fn interface_private_environment_source_fingerprint_with_owner(
    var_dir: &Path,
    interface: &str,
    root_slots: &BTreeMap<String, PathBuf>,
    owner_slot: Option<&str>,
) -> Result<ContentHash, String> {
    let own = interface_private_environment_source_fingerprint(var_dir)?;
    let Some((owner_dir, owner_interface)) =
        resolve_private_environment_owner_dir(var_dir, interface, root_slots, owner_slot)?
    else {
        return Ok(own);
    };
    if owner_interface == interface {
        return Ok(own);
    }
    let owner = interface_private_environment_source_fingerprint(&owner_dir)?;
    let mut material = Vec::new();
    append_fingerprint_part(&mut material, "own-private-environment", own.to_hex().as_bytes());
    append_fingerprint_part(
        &mut material,
        "owner-private-environment-slot",
        owner_slot.unwrap_or_default().as_bytes(),
    );
    append_fingerprint_part(
        &mut material,
        "owner-private-environment",
        owner.to_hex().as_bytes(),
    );
    Ok(ContentHash::of_bytes(&material))
}

fn append_json_metadata_fingerprint(
    material: &mut Vec<u8>,
    dir: &Path,
    selected: Option<&[&str]>,
) -> Result<(), String> {
    let entries = std::fs::read_dir(dir).map_err(|error| {
        format!(
            "interface directory '{}' cannot be read for freshness: {error}",
            dir.display()
        )
    })?;
    let selected = selected.map(|names| names.iter().copied().collect::<BTreeSet<_>>());
    let mut paths = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| {
            format!(
                "interface directory '{}' contains an unreadable entry during freshness: {error}",
                dir.display()
            )
        })?;
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        if path.extension().and_then(|extension| extension.to_str()) != Some("json")
            || selected
                .as_ref()
                .is_some_and(|selected| !selected.contains(name))
        {
            continue;
        }
        paths.push(path);
    }
    paths.sort();
    for path in paths {
        let name = path
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(|| format!("interface JSON '{}' has a non-UTF-8 name", path.display()))?;
        append_path_metadata_fingerprint(material, name, &path, true)?;
    }
    Ok(())
}

fn append_path_metadata_fingerprint(
    material: &mut Vec<u8>,
    name: &str,
    path: &Path,
    read_unsettled: bool,
) -> Result<(), String> {
    let observed = SystemTime::now();
    let metadata = std::fs::symlink_metadata(path).map_err(|error| {
        format!(
            "interface life dependency '{}' cannot be inspected: {error}",
            path.display()
        )
    })?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(format!(
            "interface life dependency '{}' is not a regular file",
            path.display()
        ));
    }
    let modified = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or_default();
    append_fingerprint_part(material, name, path.as_os_str().as_encoded_bytes());
    append_fingerprint_part(material, "length", &metadata.len().to_le_bytes());
    append_fingerprint_part(material, "modified", &modified.to_le_bytes());
    #[cfg(unix)]
    for value in executable_file_stamp(&metadata) {
        append_fingerprint_part(material, "file-state", &value.to_le_bytes());
    }
    #[cfg(unix)]
    let stamp = FileStamp::of(&metadata);
    #[cfg(windows)]
    let stamp = {
        let file = octopus_file_storage::windows::open_regular(path).map_err(|error| error.to_string())?;
        let ((volume, index), changed) = windows_version(&file).map_err(|error| error.to_string())?;
        for value in [volume, index, changed as u64] {
            append_fingerprint_part(material, "file-state", &value.to_le_bytes());
        }
        FileStamp::from_file(&file).map_err(|error| error.to_string())?
    };
    if read_unsettled && !stamp.is_settled(observed) {
        let digest = ImportedExecutableVerification::default().digest(path, &metadata)?;
        append_fingerprint_part(material, "unsettled-content", digest.sha256.as_bytes());
    }
    Ok(())
}

fn append_life_repository_file_fingerprints(
    material: &mut Vec<u8>,
    registry_root: &Path,
    interface: &InterfaceId,
    config: &SpawnLifeConfig,
) -> Result<(), String> {
    let repository_root = registry_root.parent().ok_or_else(|| {
        format!(
            "registry root '{}' has no repository parent",
            registry_root.display()
        )
    })?;
    for declared in life_repository_files(config) {
        let path = resolve_life_file(&declared, registry_root, interface, repository_root)?;
        let metadata = std::fs::symlink_metadata(&path).map_err(|error| error.to_string())?;
        let digest = ImportedExecutableVerification::default().digest(&path, &metadata)?;
        append_fingerprint_part(
            material,
            &format!("repository-file/{declared}"),
            digest.sha256.as_bytes(),
        );
    }
    Ok(())
}

fn life_repository_files(config: &SpawnLifeConfig) -> BTreeSet<String> {
    let mut declared_files = BTreeSet::new();
    for process in &config.processes {
        declared_files.extend(process.required_files.iter().cloned());
        declared_files.extend(process.args.iter().filter_map(|argument| match argument {
            SpawnLifeArgument::RepositoryFile(argument) => Some(argument.repository_file.clone()),
            SpawnLifeArgument::Literal(value) if value.starts_with(OWNER_EXECUTABLE_PREFIX) => {
                Some(value.clone())
            }
            SpawnLifeArgument::Literal(_) => None,
        }));
    }
    declared_files
}

fn resolve_life_file(
    declared: &str,
    registry_root: &Path,
    interface: &InterfaceId,
    repository_root: &Path,
) -> Result<PathBuf, String> {
    let Some(relative) = declared.strip_prefix(OWNER_EXECUTABLE_PREFIX) else {
        return resolve_required_repository_file(declared, repository_root);
    };
    let interface_root = std::fs::canonicalize(registry_root.join("interface"))
        .map_err(|error| error.to_string())?;
    let owner = std::fs::canonicalize(interface_root.join(interface.as_str()))
        .map_err(|error| error.to_string())?;
    if owner != interface_root.join(interface.as_str())
        || !Path::new(relative).starts_with("packages")
    {
        return Err(format!(
            "owner life file '{declared}' escapes its exact interface package"
        ));
    }
    let file = resolve_required_repository_file(relative, &owner)?;
    if file != owner.join(relative) {
        return Err(format!(
            "owner life file '{declared}' traverses a symbolic link"
        ));
    }
    Ok(file)
}

fn append_owner_life_dependencies(
    material: &mut Vec<u8>,
    registry_root: &Path,
    interface: &InterfaceId,
    config: &SpawnLifeConfig,
    content: bool,
) -> Result<(), String> {
    let root = registry_root
        .parent()
        .ok_or("interface registry has no installation parent")?;
    let files = config
        .processes
        .iter()
        .map(|process| &process.bin)
        .filter(|bin| bin.starts_with(OWNER_EXECUTABLE_PREFIX))
        .collect::<BTreeSet<_>>();
    for declared in files {
        let file = resolve_life_file(&declared, registry_root, interface, root)?;
        crate::process_authority::resolve_executable(
            file.to_str().ok_or("life executable path is not UTF-8")?,
            root,
            None,
        )?;
        append_path_metadata_fingerprint(material, &declared, &file, !content)?;
        if content {
            let metadata = std::fs::symlink_metadata(&file).map_err(|error| error.to_string())?;
            let digest = ImportedExecutableVerification::default().digest(&file, &metadata)?;
            append_fingerprint_part(material, declared, digest.sha256.as_bytes());
        }
    }
    Ok(())
}

struct ResolvedImportedExecutableDependency {
    source_interface: InterfaceId,
    source_owner: PathBuf,
    source_descriptor_bytes: Vec<u8>,
    executable_relative: PathBuf,
    executable_path: PathBuf,
    build_receipt_bytes: Option<Vec<u8>>,
    receipt_verified_executable_digest: Option<ExecutableDigest>,
}

#[derive(serde::Deserialize)]
struct ImportedExecutableBuildReceipt {
    schema_version: u64,
    executable: String,
    executable_sha256: String,
    executable_bytes: u64,
}

#[derive(Clone, Copy)]
enum ImportedDependencyFingerprint {
    Content,
    Source,
}

#[cfg(test)]
fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(<Sha256 as sha2::Digest>::digest(bytes))
}

fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

#[derive(Clone)]
struct ExecutableDigest {
    bytes: u64,
    sha256: String,
}

#[derive(Default)]
pub(crate) struct ImportedExecutableVerification {
    digests: BTreeMap<PathBuf, CachedExecutableDigest>,
}

struct CachedExecutableDigest {
    #[cfg(unix)]
    stamp: [u64; 10],
    #[cfg(windows)]
    stamp: FileStamp,
    digest: ExecutableDigest,
    observed: bool,
    settled: bool,
}

#[cfg(unix)]
fn executable_file_stamp(metadata: &std::fs::Metadata) -> [u64; 10] {
    use std::os::unix::fs::MetadataExt;
    [
        metadata.dev(),
        metadata.ino(),
        metadata.len(),
        metadata.mtime() as u64,
        metadata.mtime_nsec() as u64,
        metadata.ctime() as u64,
        metadata.ctime_nsec() as u64,
        metadata.mode() as u64,
        metadata.uid() as u64,
        metadata.gid() as u64,
    ]
}

impl ImportedExecutableVerification {
    pub(crate) fn finish_pass(&mut self) {
        self.digests
            .retain(|_, cached| std::mem::take(&mut cached.observed));
    }

    fn digest(
        &mut self,
        path: &Path,
        expected: &std::fs::Metadata,
    ) -> Result<ExecutableDigest, String> {
        let inspect = |error| {
            format!(
                "imported interface executable '{}' cannot be read for receipt verification: {error}",
                path.display()
            )
        };
        let changed = || {
            format!(
                "imported interface executable '{}' changed during receipt verification",
                path.display()
            )
        };
        let observed_before_read = SystemTime::now();
        #[cfg(unix)]
        let mut file = {
            use std::os::unix::fs::OpenOptionsExt;
            std::fs::OpenOptions::new().read(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                .open(path).map_err(inspect)?
        };
        #[cfg(windows)]
        let mut file = octopus_file_storage::windows::open_stable_reader(path).map_err(inspect)?;
        #[cfg(windows)]
        let stamp = FileStamp::from_file(&file).map_err(inspect)?;
        let before = file.metadata().map_err(inspect)?;
        if !before.is_file() || before.len() != expected.len() {
            return Err(changed());
        }
        #[cfg(unix)]
        let stamp = executable_file_stamp(&before);
        #[cfg(unix)]
        let settled = FileStamp::of(&before).is_settled(observed_before_read);
        #[cfg(windows)]
        let settled = stamp.is_settled(observed_before_read);
        #[cfg(unix)]
        if stamp != executable_file_stamp(expected) {
            self.digests.remove(path);
            return Err(changed());
        }
        if let Some(cached) = self.digests.get_mut(path)
            && cached.stamp == stamp && cached.settled && settled
        {
            cached.observed = true;
            return Ok(cached.digest.clone());
        }
        self.digests.remove(path);
        let mut hash = <Sha256 as sha2::Digest>::new();
        let mut bytes = 0;
        let mut buffer = [0; 64 * 1024];
        loop {
            let read = file.read(&mut buffer).map_err(inspect)?;
            if read == 0 {
                break;
            }
            bytes += read as u64;
            if bytes > before.len() {
                return Err(changed());
            }
            sha2::Digest::update(&mut hash, &buffer[..read]);
        }
        let after = file.metadata().map_err(inspect)?;
        let current = std::fs::symlink_metadata(path).map_err(inspect)?;
        if bytes != before.len() || !current.is_file() || after.len() != current.len() {
            return Err(changed());
        }
        #[cfg(unix)]
        if executable_file_stamp(&before) != executable_file_stamp(&after)
            || executable_file_stamp(&before) != executable_file_stamp(&current)
        {
            return Err(changed());
        }
        #[cfg(windows)]
        let settled = {
            use octopus_file_storage::windows;
            let named = windows::open_regular(path).map_err(inspect)?;
            if windows::identity(&file).map_err(inspect)? != windows::identity(&named).map_err(inspect)?
                || before.modified().map_err(inspect)? != after.modified().map_err(inspect)?
                || after.modified().map_err(inspect)? != current.modified().map_err(inspect)?
            {
                return Err(changed());
            }
            settled && stamp == FileStamp::from_file(&file).map_err(inspect)?
                && stamp == FileStamp::from_file(&named).map_err(inspect)?
        };
        let digest = ExecutableDigest {
            bytes,
            sha256: hex::encode(sha2::Digest::finalize(hash)),
        };
        self.digests.insert(
            path.to_path_buf(),
            CachedExecutableDigest { stamp, digest: digest.clone(), observed: true, settled },
        );
        Ok(digest)
    }
}

fn parse_imported_executable_reference(
    declared_program: &str,
) -> Result<Option<(InterfaceId, PathBuf)>, String> {
    let Some(relative) = declared_program.strip_prefix(INTERFACE_EXECUTABLE_PREFIX) else {
        return Ok(None);
    };
    let relative_path = Path::new(relative);
    let mut components = relative_path.components();
    let source_interface = match components.next() {
        Some(Component::Normal(interface)) => interface
            .to_str()
            .ok_or_else(|| format!("interface-owned executable is invalid: {declared_program}"))?,
        _ => {
            return Err(format!(
                "interface-owned executable is invalid: {declared_program}"
            ));
        }
    };
    let executable_relative = components.collect::<PathBuf>();
    if executable_relative.as_os_str().is_empty()
        || executable_relative
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
    {
        return Err(format!(
            "interface-owned executable is invalid: {declared_program}"
        ));
    }
    Ok(Some((
        InterfaceId::new(source_interface),
        executable_relative,
    )))
}

fn resolve_imported_executable_dependency(
    registry_root: &Path,
    declared_program: &str,
    verification: Option<&mut ImportedExecutableVerification>,
) -> Result<Option<ResolvedImportedExecutableDependency>, String> {
    let Some((source_interface, executable_relative)) =
        parse_imported_executable_reference(declared_program)?
    else {
        return Ok(None);
    };
    let resolved_source = resolve_interface_descriptor_files(registry_root, &source_interface)?
        .ok_or_else(|| format!("interface executable owner '{source_interface}' is absent"))?;
    let source_descriptor_path = resolved_source.interface_dir.join("interface.json");
    let source_descriptor_bytes = resolved_source
        .own_files
        .get("interface.json")
        .cloned()
        .ok_or_else(|| {
            format!(
                "interface descriptor '{}' is absent",
                source_descriptor_path.display()
            )
        })?;
    let interface_root =
        std::fs::canonicalize(registry_root.join("interface")).map_err(|error| {
            format!(
                "interface registry root '{}' cannot be canonicalized: {error}",
                registry_root.join("interface").display()
            )
        })?;
    let source_owner = std::fs::canonicalize(&resolved_source.interface_dir).map_err(|error| {
        format!(
            "interface executable owner '{}' cannot be canonicalized: {error}",
            resolved_source.interface_dir.display()
        )
    })?;
    if source_owner != interface_root.join(source_interface.as_str()) {
        return Err(format!(
            "interface executable owner '{}' escapes the interface registry root",
            source_owner.display()
        ));
    }
    let executable_path = source_owner.join(&executable_relative);
    let executable_metadata = std::fs::symlink_metadata(&executable_path).map_err(|error| {
        format!(
            "imported interface executable '{}' cannot be inspected: {error}",
            executable_path.display()
        )
    })?;
    if executable_metadata.file_type().is_symlink() || !executable_metadata.is_file() {
        return Err(format!(
            "imported interface executable '{}' is not a regular file",
            executable_path.display()
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if executable_metadata.permissions().mode() & 0o111 == 0 {
            return Err(format!(
                "imported interface executable '{}' is not executable",
                executable_path.display()
            ));
        }
    }
    let canonical_executable = std::fs::canonicalize(&executable_path).map_err(|error| {
        format!(
            "imported interface executable '{}' cannot be canonicalized: {error}",
            executable_path.display()
        )
    })?;
    if canonical_executable != executable_path || !canonical_executable.starts_with(&source_owner) {
        return Err(format!(
            "imported interface executable '{}' escapes its exact source owner",
            executable_path.display()
        ));
    }
    let executable_directory = canonical_executable.parent().ok_or_else(|| {
        format!(
            "imported interface executable '{}' has no parent directory",
            canonical_executable.display()
        )
    })?;
    let build_receipt_root = executable_directory.parent().ok_or_else(|| {
        format!(
            "imported interface executable '{}' has no package root",
            canonical_executable.display()
        )
    })?;
    if !build_receipt_root.starts_with(&source_owner) {
        return Err(format!(
            "imported interface executable '{}' has no package root inside its exact source owner",
            canonical_executable.display()
        ));
    }
    let build_receipt_path = build_receipt_root.join(IMPORTED_EXECUTABLE_BUILD_RECEIPT_FILE);
    let (build_receipt_bytes, receipt_verified_executable_digest) = match std::fs::symlink_metadata(
        &build_receipt_path,
    ) {
        Ok(metadata) if metadata.is_file() && !metadata.file_type().is_symlink() => {
            let bytes = std::fs::read(&build_receipt_path).map_err(|error| {
                format!(
                    "imported executable build receipt '{}' cannot be read: {error}",
                    build_receipt_path.display()
                )
            })?;
            let receipt: ImportedExecutableBuildReceipt =
                serde_json::from_slice(&bytes).map_err(|error| {
                    format!(
                        "imported executable build receipt '{}' is malformed: {error}",
                        build_receipt_path.display()
                    )
                })?;
            let receipt_executable = Path::new(&receipt.executable);
            if receipt.schema_version != 1
                || receipt_executable.is_absolute()
                || receipt_executable
                    .components()
                    .any(|component| !matches!(component, Component::Normal(_)))
                || build_receipt_root.join(receipt_executable) != canonical_executable
            {
                return Err(format!(
                    "imported executable build receipt '{}' does not match executable '{}'",
                    build_receipt_path.display(),
                    canonical_executable.display()
                ));
            }
            if !is_sha256_hex(&receipt.executable_sha256) {
                return Err(format!(
                    "imported executable build receipt '{}' has malformed executable_sha256",
                    build_receipt_path.display()
                ));
            }
            let mut local_verification = ImportedExecutableVerification::default();
            let digest = verification.unwrap_or(&mut local_verification)
                .digest(&canonical_executable, &executable_metadata)?;
            if receipt.executable_bytes != executable_metadata.len()
                || receipt.executable_bytes != digest.bytes
            {
                return Err(format!(
                    "imported executable build receipt '{}' does not match executable '{}'",
                    build_receipt_path.display(),
                    canonical_executable.display()
                ));
            }
            if receipt.executable_sha256 != digest.sha256 {
                return Err(format!(
                    "imported executable build receipt '{}' SHA-256 does not match executable '{}'",
                    build_receipt_path.display(),
                    canonical_executable.display()
                ));
            }
            (Some(bytes), Some(digest))
        }
        Ok(_) => {
            return Err(format!(
                "imported executable build receipt '{}' is not a regular file",
                build_receipt_path.display()
            ));
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => (None, None),
        Err(error) => {
            return Err(format!(
                "imported executable build receipt '{}' cannot be inspected: {error}",
                build_receipt_path.display()
            ));
        }
    };
    Ok(Some(ResolvedImportedExecutableDependency {
        source_interface,
        source_owner,
        source_descriptor_bytes,
        executable_relative,
        executable_path: canonical_executable,
        build_receipt_bytes,
        receipt_verified_executable_digest,
    }))
}

fn imported_executable_declarations(config: &SpawnLifeConfig) -> BTreeSet<String> {
    config
        .processes
        .iter()
        .map(|process| process.bin.clone())
        .filter(|bin| bin.starts_with(INTERFACE_EXECUTABLE_PREFIX))
        .collect()
}

fn append_imported_life_dependency_fingerprints(
    material: &mut Vec<u8>,
    registry_root: &Path,
    config: &SpawnLifeConfig,
    fingerprint: ImportedDependencyFingerprint,
    verification: Option<&mut ImportedExecutableVerification>,
) -> Result<(), String> {
    let mut local_verification = ImportedExecutableVerification::default();
    let verification = verification.unwrap_or(&mut local_verification);
    for declared in imported_executable_declarations(config) {
        let dependency = resolve_imported_executable_dependency(
            registry_root,
            &declared,
            Some(&mut *verification),
        )?
        .ok_or_else(|| format!("imported executable declaration '{declared}' is invalid"))?;
        let prefix = format!("interface-import/{}", dependency.source_interface);
        append_fingerprint_part(
            material,
            &format!("{prefix}/interface.json"),
            &dependency.source_descriptor_bytes,
        );
        let executable_name = format!(
            "{prefix}/{}",
            dependency.executable_relative.to_string_lossy()
        );
        match fingerprint {
            ImportedDependencyFingerprint::Content => {
                let digest = match dependency.receipt_verified_executable_digest {
                    Some(digest) => digest,
                    None => {
                        let metadata = std::fs::symlink_metadata(&dependency.executable_path)
                            .map_err(|error| error.to_string())?;
                        verification.digest(&dependency.executable_path, &metadata)?
                    }
                };
                append_fingerprint_part(material, &executable_name, digest.sha256.as_bytes());
            }
            ImportedDependencyFingerprint::Source => append_path_metadata_fingerprint(
                material,
                &executable_name,
                &dependency.executable_path,
                true,
            )?,
        }
        append_fingerprint_part(
            material,
            &format!("{prefix}/build-receipt-state"),
            if dependency.build_receipt_bytes.is_some() {
                b"present"
            } else {
                b"absent"
            },
        );
        if let Some(bytes) = dependency.build_receipt_bytes {
            append_fingerprint_part(
                material,
                &format!("{prefix}/{IMPORTED_EXECUTABLE_BUILD_RECEIPT_FILE}"),
                &bytes,
            );
        }
    }
    Ok(())
}

fn validate_windows_environment_slots(
    authority: &ProcessAuthoritySpec,
    owner: Option<&str>,
) -> Result<(), String> {
    if authority.sandbox_mode == octopus_descriptors::ProcessSandboxMode::Enforced {
        for slot in std::iter::once(crate::ACTIVATION_SECRETS_HOME_SLOT).chain(owner) {
            if authority.executable_root_slots.contains(slot)
                || authority.optional_executable_root_slots.contains(slot)
            {
                return Err(format!(
                    "Windows cannot grant execution on private environment root '{slot}'. Declare executable files under that root with executable_root_subpaths or optional_executable_root_subpaths"
                ));
            }
        }
    }
    Ok(())
}

fn parse_spawn_life_config(path: &Path, bytes: &[u8]) -> Result<SpawnLifeConfig, String> {
    let config: SpawnLifeConfig = serde_json::from_slice(bytes)
        .map_err(|e| format!("life sidecar '{}' is malformed: {e}", path.display()))?;
    if let Some(slot) = &config.private_environment_root_slot {
        if slot.is_empty() || slot.trim() != slot || slot.contains('\0') {
            return Err(format!(
                "life sidecar '{}' contains invalid private_environment_root_slot {:?}",
                path.display(),
                slot
            ));
        }
    }
    if config.processes.is_empty() {
        return Err(format!(
            "life sidecar '{}' declares no processes",
            path.display()
        ));
    }
    for process in &config.processes {
        if let Some(slot) = &config.private_environment_root_slot
            && !process.authority.read_root_slots.contains(slot)
            && !process.authority.write_root_slots.contains(slot)
        {
            return Err(format!(
                "life sidecar '{}' process '{}' must declare read authority for private_environment_root_slot '{slot}'",
                path.display(), process.bin,
            ));
        }
        if process.bin.trim().is_empty() {
            return Err(format!(
                "life sidecar '{}' has empty process bin",
                path.display()
            ));
        }
        process.io_limits.validate().map_err(|error| {
            format!(
                "life sidecar '{}' process io_limits are invalid: {error}",
                path.display()
            )
        })?;
        for relative in &process.private_var_directories {
            validate_private_var_directory(relative).map_err(|error| {
                format!(
                    "life sidecar '{}' has invalid private_var_directories entry: {error}",
                    path.display()
                )
            })?;
        }
        process.authority.validate().map_err(|error| {
            format!(
                "life sidecar '{}' has invalid process authority: {error}",
                path.display()
            )
        })?;
        if cfg!(windows) {
            validate_windows_environment_slots(&process.authority, config.private_environment_root_slot.as_deref())
                .map_err(|error| format!("life sidecar '{}' process '{}': {error}", path.display(), process.bin))?;
        }
        if let Some(doctor) = &process.doctor {
            if doctor.timeout_ms == 0 || doctor.timeout_ms > 60_000 {
                return Err(format!(
                    "life sidecar '{}' process doctor timeout_ms must be between 1 and 60000",
                    path.display()
                ));
            }
            if doctor.args.len() > 32 {
                return Err(format!(
                    "life sidecar '{}' process doctor declares more than 32 arguments",
                    path.display()
                ));
            }
            for (index, argument) in doctor.args.iter().enumerate() {
                if argument.len() > 4096 || argument.contains('\0') {
                    return Err(format!(
                        "life sidecar '{}' process doctor args[{index}] is invalid",
                        path.display()
                    ));
                }
            }
        }
        for slot in &process.coordinate_root_slots {
            if slot.is_empty() || slot.trim() != slot {
                return Err(format!(
                    "life sidecar '{}' contains invalid coordinate root slot {:?}",
                    path.display(),
                    slot
                ));
            }
        }
        for name in &process.inherit_env {
            if !ProcessAuthoritySpec::is_valid_environment_name(name) || is_reserved_life_env(name) {
                return Err(format!(
                    "life sidecar '{}' contains forbidden inherited env '{}'",
                    path.display(),
                    name
                ));
            }
            if process.env.contains_key(name) {
                return Err(format!(
                    "life sidecar '{}' declares env '{}' as literal and inherited",
                    path.display(),
                    name
                ));
            }
        }
        for name in &process.required_env {
            if !ProcessAuthoritySpec::is_valid_environment_name(name)
                || is_reserved_life_env(name)
                || !process.inherit_env.contains(name)
            {
                return Err(format!(
                    "life sidecar '{}' contains required env '{}' that is not a valid inherited env",
                    path.display(),
                    name
                ));
            }
        }
        if process
            .inherit_env_from_interface
            .iter()
            .any(|pointer| !pointer.starts_with('/') || pointer.trim() == "/")
        {
            return Err(format!(
                "life sidecar '{}' contains an invalid interface env JSON pointer",
                path.display()
            ));
        }
        if process
            .env
            .keys()
            .any(|name| !ProcessAuthoritySpec::is_valid_environment_name(name) || is_reserved_life_env(name))
        {
            return Err(format!(
                "life sidecar '{}' contains an empty or reserved literal env name",
                path.display()
            ));
        }
        for name in process
            .authority
            .read_env_paths
            .iter()
            .chain(process.authority.write_env_paths.iter().filter(|name| name.as_str() != NEUTRAL_WORK_ROOT_ENV))
            .chain(&process.authority.executable_env_paths)
            .chain(&process.authority.optional_read_env_paths)
            .chain(&process.authority.optional_write_env_paths)
        {
            if !ProcessAuthoritySpec::is_valid_environment_name(name) || is_reserved_life_env(name) {
                return Err(format!(
                    "life sidecar '{}' process authority names reserved env '{}'",
                    path.display(),
                    name
                ));
            }
        }
        for declaration in process
            .authority
            .read_env_subpaths
            .iter()
            .chain(&process.authority.optional_read_env_subpaths)
            .chain(&process.authority.write_env_subpaths)
            .chain(&process.authority.executable_env_subpaths)
        {
            if (!ProcessAuthoritySpec::is_valid_environment_name(&declaration.env) || is_reserved_life_env(&declaration.env))
                && declaration.env != "OCTOPUS_VAR_DIR"
            {
                return Err(format!(
                    "life sidecar '{}' process authority names reserved env '{}'",
                    path.display(),
                    declaration.env
                ));
            }
        }
    }
    Ok(config)
}

fn validate_private_var_directory(value: &str) -> Result<(), String> {
    let path = Path::new(value);
    if value.is_empty()
        || path.is_absolute()
        || path
            .components()
            .any(|component| !matches!(component, std::path::Component::Normal(_)))
    {
        return Err(format!(
            "private VAR directory must be a non-empty normal relative path, got {value:?}"
        ));
    }
    Ok(())
}

#[cfg(unix)]
fn materialize_private_var_directories(
    root: &Path,
    directories: &BTreeSet<String>,
) -> Result<(), String> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    let root_metadata = std::fs::symlink_metadata(root).map_err(|error| {
        format!(
            "life private VAR root '{}' cannot be inspected: {error}",
            root.display()
        )
    })?;
    if root_metadata.file_type().is_symlink() || !root_metadata.is_dir() {
        return Err(format!(
            "life private VAR root '{}' is not a real directory",
            root.display()
        ));
    }
    if root_metadata.uid() != unsafe { libc::geteuid() } {
        return Err(format!(
            "life private VAR root '{}' is not owned by the current user",
            root.display()
        ));
    }
    if root_metadata.permissions().mode() & 0o077 != 0 {
        return Err(format!(
            "life private VAR root '{}' is not owner-only",
            root.display()
        ));
    }
    let root_name = CString::new(root.as_os_str().as_bytes())
        .map_err(|_| format!("life private VAR root '{}' contains NUL", root.display()))?;
    let root_fd = unsafe {
        libc::open(
            root_name.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW,
        )
    };
    if root_fd < 0 {
        return Err(format!(
            "life private VAR root '{}' cannot be opened: {}",
            root.display(),
            std::io::Error::last_os_error()
        ));
    }
    let root_directory = unsafe { OwnedFd::from_raw_fd(root_fd) };
    for relative in directories {
        validate_private_var_directory(relative)?;
        let mut directory = root_directory.try_clone().map_err(|error| {
            format!(
                "life private VAR root '{}' descriptor cannot be cloned: {error}",
                root.display()
            )
        })?;
        for component in Path::new(relative).components() {
            let std::path::Component::Normal(component) = component else {
                return Err(format!(
                    "life private VAR directory {relative:?} contains a non-normal component"
                ));
            };
            let component = CString::new(component.as_bytes())
                .map_err(|_| format!("life private VAR directory {relative:?} contains NUL"))?;
            let created =
                unsafe { libc::mkdirat(directory.as_raw_fd(), component.as_ptr(), 0o700) };
            if created < 0 {
                let error = std::io::Error::last_os_error();
                if error.kind() != std::io::ErrorKind::AlreadyExists {
                    return Err(format!(
                        "life private VAR directory {relative:?} cannot be created: {error}"
                    ));
                }
            }
            let opened = unsafe {
                libc::openat(
                    directory.as_raw_fd(),
                    component.as_ptr(),
                    libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW,
                )
            };
            if opened < 0 {
                return Err(format!(
                    "life private VAR directory {relative:?} cannot be opened without following links: {}",
                    std::io::Error::last_os_error()
                ));
            }
            let opened = unsafe { OwnedFd::from_raw_fd(opened) };
            let metadata = std::fs::File::from(opened.try_clone().map_err(|error| {
                format!(
                    "life private VAR directory {relative:?} descriptor cannot be cloned: {error}"
                )
            })?)
            .metadata()
            .map_err(|error| {
                format!("life private VAR directory {relative:?} cannot be inspected: {error}")
            })?;
            if !metadata.is_dir() || metadata.uid() != unsafe { libc::geteuid() } {
                return Err(format!(
                    "life private VAR directory {relative:?} is not an owner-controlled directory"
                ));
            }
            if unsafe { libc::fchmod(opened.as_raw_fd(), 0o700) } < 0 {
                return Err(format!(
                    "life private VAR directory {relative:?} cannot be made owner-only: {}",
                    std::io::Error::last_os_error()
                ));
            }
            directory = opened;
        }
    }
    Ok(())
}

#[cfg(windows)]
fn windows_var_roots(root: &Path, declared: &BTreeSet<String>) -> std::io::Result<BTreeSet<PathBuf>> {
    use octopus_file_storage::windows as storage;

    // A host-created private directory may have its own protected DACL. Its
    // contents are already in the writable VAR tree but cannot inherit its grant.
    let mut roots = BTreeSet::from([root.to_path_buf()]);
    for relative in declared {
        let mut current = root.to_path_buf();
        for component in Path::new(relative).components() {
            current.push(component);
            roots.insert(current.clone());
        }
    }
    let mut pending = roots.iter().cloned().collect::<Vec<_>>();
    while let Some(directory) = pending.pop() {
        for item in std::fs::read_dir(&directory)? {
            let item = item?;
            if !item.file_type()?.is_dir() {
                continue;
            }
            let path = item.path();
            if !roots.contains(&path)
                && storage::private_directory_blocks_inheritance(&storage::open_directory(&path)?)?
            {
                pending.push(path.clone());
                roots.insert(path);
            }
        }
    }
    Ok(roots)
}

#[cfg(not(unix))]
fn materialize_private_var_directories(
    root: &Path,
    directories: &BTreeSet<String>,
) -> Result<(), String> {
    let canonical_root = std::fs::canonicalize(root).map_err(|error| {
        format!(
            "life private VAR root '{}' cannot be canonicalized: {error}",
            root.display()
        )
    })?;
    for relative in directories {
        validate_private_var_directory(relative)?;
        let mut current = canonical_root.clone();
        for component in Path::new(relative).components() {
            let std::path::Component::Normal(component) = component else {
                return Err(format!(
                    "life private VAR directory {relative:?} contains a non-normal component"
                ));
            };
            current.push(component);
            match std::fs::symlink_metadata(&current) {
                Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {}
                Ok(_) => {
                    return Err(format!(
                        "life private VAR directory '{}' is not a real directory",
                        current.display()
                    ));
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    octopus_file_storage::windows::create_private_directory(&current).map_err(|error| {
                        format!(
                            "life private VAR directory '{}' cannot be created: {error}",
                            current.display()
                        )
                    })?;
                }
                Err(error) => {
                    return Err(format!(
                        "life private VAR directory '{}' cannot be inspected: {error}",
                        current.display()
                    ));
                }
            }
            octopus_file_storage::windows::verify_private_directory(&current).map_err(|error| error.to_string())?;
            let canonical = std::fs::canonicalize(&current).map_err(|error| {
                format!(
                    "life private VAR directory '{}' cannot be canonicalized: {error}",
                    current.display()
                )
            })?;
            if !canonical.starts_with(&canonical_root) || canonical == canonical_root {
                return Err(format!(
                    "life private VAR directory '{}' escaped its root",
                    current.display()
                ));
            }
            current = canonical;
        }
    }
    Ok(())
}

fn read_interface_json_files(dir: &Path) -> Result<BTreeMap<String, Vec<u8>>, String> {
    let entries = std::fs::read_dir(dir).map_err(|error| {
        format!(
            "interface directory '{}' cannot be read: {error}",
            dir.display()
        )
    })?;
    let mut paths = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| {
            format!(
                "interface directory '{}' contains an unreadable entry: {error}",
                dir.display()
            )
        })?;
        let path = entry.path();
        if path.extension().and_then(|value| value.to_str()) != Some("json") {
            continue;
        }
        let metadata = std::fs::symlink_metadata(&path).map_err(|error| {
            format!(
                "interface JSON '{}' cannot be inspected: {error}",
                path.display()
            )
        })?;
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            return Err(format!(
                "interface JSON '{}' is not a regular file",
                path.display()
            ));
        }
        paths.push(path);
    }
    paths.sort();
    let mut files = BTreeMap::new();
    for path in paths {
        let name = path
            .file_name()
            .and_then(|value| value.to_str())
            .ok_or_else(|| format!("interface JSON '{}' has a non-UTF-8 name", path.display()))?
            .to_string();
        let bytes = std::fs::read(&path).map_err(|error| {
            format!(
                "interface JSON '{}' cannot be read: {error}",
                path.display()
            )
        })?;
        files.insert(name, bytes);
    }
    Ok(files)
}

fn append_json_fingerprint(
    material: &mut Vec<u8>,
    interface: &str,
    files: &BTreeMap<String, Vec<u8>>,
) {
    for (name, bytes) in files {
        append_fingerprint_part(material, &format!("interface/{interface}/{name}"), bytes);
    }
}

fn append_fingerprint_part(material: &mut Vec<u8>, name: &str, bytes: &[u8]) {
    material.extend_from_slice(&(name.len() as u64).to_le_bytes());
    material.extend_from_slice(name.as_bytes());
    material.extend_from_slice(&(bytes.len() as u64).to_le_bytes());
    material.extend_from_slice(bytes);
}

fn is_reserved_life_env(name: &str) -> bool {
    ProcessAuthoritySpec::is_reserved_environment(name, &[NEUTRAL_WORK_ROOT_ENV, crate::BOOT_READER_ENV])
}

#[derive(Debug, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct InterfacePrivateEnvironmentDocument {
    schema_version: u64,
    interface: String,
    values: BTreeMap<String, String>,
}

fn validate_private_environment_file_metadata(
    path: &Path,
    metadata: &std::fs::Metadata,
) -> Result<(), String> {
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(format!(
            "interface private environment '{}' is not a regular file",
            path.display()
        ));
    }
    if metadata.len() > INTERFACE_PRIVATE_ENVIRONMENT_MAX_BYTES {
        return Err(format!(
            "interface private environment '{}' exceeds {} bytes",
            path.display(),
            INTERFACE_PRIVATE_ENVIRONMENT_MAX_BYTES
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        if metadata.uid() != unsafe { libc::geteuid() } {
            return Err(format!(
                "interface private environment '{}' is not owned by the current user",
                path.display()
            ));
        }
        if metadata.permissions().mode() & 0o077 != 0 {
            return Err(format!(
                "interface private environment '{}' is not owner-only",
                path.display()
            ));
        }
    }
    Ok(())
}

fn validate_private_environment_directory_metadata(
    path: &Path,
    metadata: &std::fs::Metadata,
) -> Result<(), String> {
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(format!(
            "interface private directory '{}' is not a real directory",
            path.display()
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        if metadata.uid() != unsafe { libc::geteuid() } {
            return Err(format!(
                "interface private directory '{}' is not owned by the current user",
                path.display()
            ));
        }
        if metadata.permissions().mode() & 0o077 != 0 {
            return Err(format!(
                "interface private directory '{}' is not owner-only",
                path.display()
            ));
        }
    }
    #[cfg(windows)]
    octopus_verifiers::windows_process::verify_running_directory(path)
        .map_err(|error| format!("interface private directory '{}' is not owner-only: {error}", path.display()))?;
    Ok(())
}

#[cfg(windows)]
fn read_windows_private_environment(var_dir: &Path, expected: u64) -> Result<Vec<u8>, String> {
    octopus_verifiers::windows_process::with_running_file(
        var_dir,
        INTERFACE_PRIVATE_ENVIRONMENT_FILE.as_ref(),
        |file| {
            let before = windows_version(file)?;
            let mut bytes = Vec::new();
            file.by_ref().take(INTERFACE_PRIVATE_ENVIRONMENT_MAX_BYTES + 1).read_to_end(&mut bytes)?;
            if bytes.len() as u64 != expected || before != windows_version(file)? {
                return Err(std::io::Error::other("private environment changed while reading"));
            }
            Ok(bytes)
        },
    )
    .map_err(|error| format!("interface private environment in '{}' cannot be read: {error}", var_dir.display()))
}

fn read_interface_private_environment(
    ctx: &InterfaceLiftContext,
    declared_names: &BTreeSet<String>,
    owner_slot: Option<&str>,
) -> Result<BTreeMap<String, String>, String> {
    let var_dir = ctx.interface_var_dir();
    let mut values =
        read_private_environment_document(&var_dir, ctx.interface.as_str(), declared_names)?;
    let Some((owner_dir, owner_interface)) = resolve_private_environment_owner_dir(
        &var_dir,
        ctx.interface.as_str(),
        &ctx.root_slots,
        owner_slot,
    )?
    else {
        return Ok(values);
    };
    if owner_interface == ctx.interface.as_str() {
        return Ok(values);
    }
    let owner_values =
        read_private_environment_document(&owner_dir, &owner_interface, declared_names)?;
    let slot = owner_slot.unwrap_or_default();
    for (name, owner_value) in owner_values {
        match values.get(&name) {
            Some(own_value) if own_value != &owner_value => {
                return Err(format!(
                    "interface '{}' environment name '{}' differs between interface and private environment root slot '{}'",
                    ctx.interface.as_str(),
                    name,
                    slot
                ));
            }
            Some(_) => {}
            None => {
                values.insert(name, owner_value);
            }
        }
    }
    Ok(values)
}

pub(crate) fn resolve_private_environment_owner_dir(
    var_dir: &Path,
    interface: &str,
    root_slots: &BTreeMap<String, PathBuf>,
    owner_slot: Option<&str>,
) -> Result<Option<(PathBuf, String)>, String> {
    let Some(slot) = owner_slot else {
        return Ok(None);
    };
    let owner_dir = root_slots.get(slot).ok_or_else(|| {
        format!(
            "interface '{}' private_environment_root_slot '{}' is unbound",
            interface, slot
        )
    })?;
    if !owner_dir.is_absolute() {
        return Err(format!(
            "interface '{}' private_environment_root_slot '{}' is not absolute: {}",
            interface,
            slot,
            owner_dir.display()
        ));
    }
    let owner_interface = owner_dir
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| {
            !name.is_empty()
                && name.trim() == *name
                && *name != "."
                && *name != ".."
                && !name.contains('/')
                && !name.contains('\\')
                && !name.contains('\0')
        })
        .ok_or_else(|| {
            format!(
                "interface '{}' private_environment_root_slot '{}' path '{}' has no valid interface directory name",
                interface,
                slot,
                owner_dir.display()
            )
        })?
        .to_string();
    let interfaces_root = var_dir.parent().ok_or_else(|| {
        format!(
            "interface '{}' private directory '{}' has no parent",
            interface,
            var_dir.display()
        )
    })?;
    let owner_parent = owner_dir.parent().ok_or_else(|| {
        format!(
            "interface '{}' private_environment_root_slot '{}' path '{}' has no parent",
            interface,
            slot,
            owner_dir.display()
        )
    })?;
    let same_home = if interfaces_root.exists() && owner_parent.exists() {
        let interfaces_root = std::fs::canonicalize(interfaces_root).map_err(|error| {
            format!(
                "interface '{}' private root '{}' cannot be canonicalized: {error}",
                interface,
                interfaces_root.display()
            )
        })?;
        let owner_parent = std::fs::canonicalize(owner_parent).map_err(|error| {
            format!(
                "interface '{}' private_environment_root_slot '{}' parent '{}' cannot be canonicalized: {error}",
                interface,
                slot,
                owner_parent.display()
            )
        })?;
        interfaces_root == owner_parent
    } else {
        interfaces_root == owner_parent
    };
    if !same_home {
        return Err(format!(
            "interface '{}' private_environment_root_slot '{}' path '{}' is outside the selected Home interfaces directory",
            interface,
            slot,
            owner_dir.display()
        ));
    }
    Ok(Some((owner_dir.clone(), owner_interface)))
}

fn ensure_private_environment_owner_dir(
    canonical_var_dir: &Path,
    interface: &str,
    root_slots: &BTreeMap<String, PathBuf>,
    owner_slot: Option<&str>,
) -> Result<(), String> {
    let Some((_, owner_interface)) = resolve_private_environment_owner_dir(
        canonical_var_dir,
        interface,
        root_slots,
        owner_slot,
    )?
    else {
        return Ok(());
    };
    if owner_interface == interface {
        return Ok(());
    }
    let interfaces_root = canonical_var_dir.parent().ok_or_else(|| {
        format!(
            "interface '{}' private directory '{}' has no parent",
            interface,
            canonical_var_dir.display()
        )
    })?;
    let owner_dir = interfaces_root.join(&owner_interface);
    match std::fs::symlink_metadata(&owner_dir) {
        Ok(metadata) => {
            validate_private_environment_directory_metadata(&owner_dir, &metadata)?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            #[cfg(unix)]
            let create_result = {
                use std::os::unix::fs::DirBuilderExt;
                let mut builder = std::fs::DirBuilder::new();
                builder.mode(0o700);
                builder.create(&owner_dir)
            };
            #[cfg(windows)]
            let create_result = octopus_file_storage::windows::create_private_directory(&owner_dir);
            match create_result {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => {
                    return Err(format!(
                        "interface '{}' private environment owner dir '{}' cannot be created: {error}",
                        interface,
                        owner_dir.display()
                    ));
                }
            }
            let metadata = std::fs::symlink_metadata(&owner_dir).map_err(|error| {
                format!(
                    "interface '{}' private environment owner dir '{}' cannot be inspected: {error}",
                    interface,
                    owner_dir.display()
                )
            })?;
            validate_private_environment_directory_metadata(&owner_dir, &metadata)?;
        }
        Err(error) => {
            return Err(format!(
                "interface '{}' private environment owner dir '{}' cannot be inspected: {error}",
                interface,
                owner_dir.display()
            ));
        }
    }
    let canonical_owner = std::fs::canonicalize(&owner_dir).map_err(|error| {
        format!(
            "interface '{}' private environment owner dir '{}' cannot be canonicalized: {error}",
            interface,
            owner_dir.display()
        )
    })?;
    if canonical_owner.parent() != Some(interfaces_root) {
        return Err(format!(
            "interface '{}' private environment owner dir '{}' escaped the selected Home interfaces directory",
            interface,
            owner_dir.display()
        ));
    }
    Ok(())
}

pub fn read_private_environment_document(
    var_dir: &Path,
    interface: &str,
    declared_names: &BTreeSet<String>,
) -> Result<BTreeMap<String, String>, String> {
    let Some(bytes) = read_validated_private_environment_bytes(var_dir)? else {
        return Ok(BTreeMap::new());
    };
    let document: InterfacePrivateEnvironmentDocument =
        serde_json::from_slice(&bytes).map_err(|error| {
            format!(
                "interface '{}' private environment is malformed: {error}",
                interface
            )
        })?;
    if document.schema_version != 1 || document.interface != interface {
        return Err(format!(
            "interface '{}' private environment has invalid identity or schema",
            interface
        ));
    }
    for (name, value) in &document.values {
        if !declared_names.contains(name) {
            return Err(format!(
                "interface '{}' private environment contains undeclared name '{}'",
                interface,
                name
            ));
        }
        if value.is_empty() || value.contains('\0') {
            return Err(format!(
                "interface '{}' private environment contains an invalid value for '{}'",
                interface,
                name
            ));
        }
    }
    Ok(document.values)
}

/// A host-created directory outside project ancestry, writable only by this
/// interface and Unix account. Its path is stable across process restarts.
pub const NEUTRAL_WORK_ROOT_ENV: &str = "OCTOPUS_NEUTRAL_WORK_ROOT";

impl SpawnLifeCommand {
    pub fn neutral_work_root(&self, var_dir: &Path) -> Result<Option<PathBuf>, String> {
        if !self.authority.write_env_paths.contains(NEUTRAL_WORK_ROOT_ENV) {
            return Ok(None);
        }
        let identity = match std::fs::canonicalize(var_dir) {
            Ok(path) => path,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound && var_dir.is_absolute() => var_dir.to_path_buf(),
            Err(error) => return Err(format!("cannot resolve interface work directory '{}': {error}", var_dir.display())),
        };
        let key = ContentHash::of_bytes(identity.as_os_str().as_encoded_bytes()).to_hex();
        #[cfg(unix)]
        {
            use std::os::unix::fs::{DirBuilderExt, MetadataExt};
            let uid = unsafe { libc::geteuid() };
            let path = Path::new("/tmp").join(format!("octopus-life-{uid}-{key}"));
            match std::fs::DirBuilder::new().mode(0o700).create(&path) {
                Ok(()) => (),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => (),
                Err(error) => return Err(format!("cannot create neutral working directory '{}': {error}", path.display())),
            }
            let metadata = std::fs::symlink_metadata(&path).map_err(|error| error.to_string())?;
            if !metadata.is_dir() || metadata.uid() != uid || metadata.mode() & 0o777 != 0o700 {
                return Err(format!("neutral working directory '{}' must be a private directory owned by uid {uid}", path.display()));
            }
            std::fs::canonicalize(path).map(Some).map_err(|error| error.to_string())
        }
        #[cfg(not(unix))]
        {
            let path = std::env::temp_dir().join(format!("octopus-life-{key}"));
            crate::ensure_owner_only_directory(&path, "neutral working directory")?;
            std::fs::canonicalize(path).map(Some).map_err(|error| error.to_string())
        }
    }
}

fn set_life_host_environment(
    environment: &mut BTreeMap<String, std::ffi::OsString>,
    var_dir: &Path,
) {
    environment.insert(
        "OCTOPUS_VAR_DIR".to_string(),
        var_dir.as_os_str().to_os_string(),
    );
}

fn resolve_ambient_or_private_env(
    interface: &InterfaceId,
    name: &str,
    private_environment: &BTreeMap<String, String>,
) -> Result<Option<std::ffi::OsString>, String> {
    match (std::env::var_os(name), private_environment.get(name)) {
        (Some(ambient), Some(private)) => {
            if ambient != std::ffi::OsString::from(private) {
                return Err(format!(
                    "interface '{}' environment name '{}' differs between ambient and private sources",
                    interface.as_str(),
                    name
                ));
            }
            Ok(Some(ambient))
        }
        (Some(ambient), None) => Ok(Some(ambient)),
        (None, Some(private)) => Ok(Some(std::ffi::OsString::from(private))),
        (None, None) => Ok(None),
    }
}

fn interface_config_env(
    ctx: &InterfaceLiftContext,
    pointers: &BTreeSet<String>,
    private_environment: &BTreeMap<String, String>,
) -> Result<Vec<(String, std::ffi::OsString)>, String> {
    if pointers.is_empty() {
        return Ok(Vec::new());
    }
    let descriptor = ctx.resolved_interface_descriptor()?;
    let names = interface_config_env_names(&descriptor, pointers)?;
    let mut selected = Vec::new();
    for name in names {
        if let Some(value) = resolve_ambient_or_private_env(&ctx.interface, &name, private_environment)? {
            selected.push((name, value));
        }
    }
    Ok(selected)
}

fn interface_direct_private_env_names(inherited: &BTreeSet<String>) -> BTreeSet<String> {
    inherited
        .iter()
        .filter(|name| name.as_str() != "PATH")
        .cloned()
        .collect()
}

fn interface_config_env_names(
    descriptor: &octopus_interfaces::InterfaceDescriptor,
    pointers: &BTreeSet<String>,
) -> Result<BTreeSet<String>, String> {
    let value = serde_json::to_value(descriptor)
        .map_err(|error| format!("resolved interface descriptor did not encode: {error}"))?;
    let mut names = BTreeSet::new();
    for pointer in pointers {
        let selected = value.pointer(pointer).ok_or_else(|| {
            format!(
                "life process interface env pointer '{}' is absent from resolved interface '{}'",
                pointer,
                descriptor.id.as_str()
            )
        })?;
        let values = match selected {
            serde_json::Value::String(value) => vec![(None, value.as_str())],
            serde_json::Value::Array(values) => values
                .iter()
                .enumerate()
                .map(|(index, value)| {
                    value
                        .as_str()
                        .map(|value| (Some(index), value))
                        .ok_or_else(|| {
                            format!(
                            "life process interface env pointer '{}' array item {} is not a string",
                            pointer, index
                        )
                        })
                })
                .collect::<Result<Vec<_>, _>>()?,
            _ => {
                return Err(format!(
                    "life process interface env pointer '{}' does not select a string or string array",
                    pointer
                ));
            }
        };
        for (index, value) in values {
            let name = value.trim();
            if !ProcessAuthoritySpec::is_valid_environment_name(value) {
                return Err(match index {
                    Some(index) => format!(
                        "life process interface env pointer '{}' array item {} is empty",
                        pointer, index
                    ),
                    None => format!(
                        "life process interface env pointer '{}' selects an empty string",
                        pointer
                    ),
                });
            }
            if is_reserved_life_env(name) {
                return Err(format!(
                    "life process interface env pointer '{}' selects reserved name '{}'",
                    pointer, name
                ));
            }
            names.insert(name.to_string());
        }
    }
    Ok(names)
}

fn interface_private_pointer_env_names(
    descriptor: &octopus_interfaces::InterfaceDescriptor,
    pointers: &BTreeSet<String>,
) -> Result<BTreeSet<String>, String> {
    Ok(interface_config_env_names(descriptor, pointers)?
        .into_iter()
        .filter(|name| name != "PATH")
        .collect())
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SpawnedEvidenceLine {
    pub interface_id: String,
    pub artifact_id: String,
    pub label: String,
    pub bytes: Vec<u8>,
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum SpawnedLifeOutput {
    Ready,
    WaitForLedger,
    Arrival {
        request_id: Option<u64>,
        artifact_manifest_path: PathBuf,
        evidence: Vec<SpawnedEvidenceLine>,
    },
    RetainedArrival {
        request_id: u64,
        delivery_id: String,
        artifact_manifest_path: PathBuf,
        evidence: Vec<SpawnedEvidenceLine>,
    },
    SystemEmission {
        request_id: u64,
        artifact: SpawnedLifeEmissionArtifact,
        source_movement_seq: u64,
        to_interface: String,
    },
    Asleep {
        #[serde(default)]
        through_seq: Option<u64>,
        #[serde(default)]
        sockets: Vec<PathBuf>,
    },
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(tag = "carrier", rename_all = "snake_case", deny_unknown_fields)]
pub enum SpawnedLifeEmissionArtifact {
    Materialized { artifact_manifest_path: PathBuf },
    Reference { artifact: ArtifactRef },
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum SpawnedLifeInput {
    LedgerChanged,
    DeliveryVerdict {
        request_id: u64,
        verdict: DeliveryVerdict,
    },
    RetainedDelivery {
        request_id: u64,
        delivery: Result<octopus_ledger::ArtifactDelivery, String>,
    },
}

pub fn validate_retained_delivery_id(delivery_id: &str) -> Result<(), String> {
    if delivery_id.is_empty() || delivery_id.len() > 256 {
        return Err("retained delivery identity must contain 1 to 256 bytes".to_string());
    }
    Ok(())
}

pub fn spawn_process_life(
    ctx: InterfaceLiftContext,
    config: SpawnLifeConfig,
) -> InterfaceLifeFuture {
    Box::pin(async move {
        let private_root = ctx.var_dir.parent().ok_or("interface life has no private root")?;
        let ownership = loop {
            if ctx.cancel.is_cancelled() { return Ok(()); }
            if let Some(guard) = crate::InterfaceLifeOwnership::try_acquire_life(private_root, &ctx.interface)? {
                break Arc::new(guard);
            }
            tokio::select! {
                _ = ctx.cancel.cancelled() => return Ok(()),
                _ = tokio::time::sleep(std::time::Duration::from_millis(25)) => {},
            }
        };
        if config.processes.is_empty() {
            return Err(format!(
                "interface '{}' life declares no processes",
                ctx.interface.as_str()
            ));
        }
        let descriptor = ctx.resolved_interface_descriptor()?;
        let declared_private_environment_names = config
            .processes
            .iter()
            .map(|process| {
                let mut names = interface_private_pointer_env_names(
                    &descriptor,
                    &process.inherit_env_from_interface,
                )?;
                names.extend(interface_direct_private_env_names(&process.inherit_env));
                Ok::<BTreeSet<String>, String>(names)
            })
            .collect::<Result<Vec<_>, _>>()?
            .into_iter()
            .flatten()
            .collect::<BTreeSet<_>>();
        let private_environment = Arc::new(read_interface_private_environment(
            &ctx,
            &declared_private_environment_names,
            config.private_environment_root_slot.as_deref(),
        )?);
        let missing = config
            .processes
            .iter()
            .filter_map(|process| {
                let names = process
                    .required_env
                    .iter()
                    .filter(|name| {
                        !std::env::var_os(name).is_some_and(|value| !value.is_empty())
                            && !private_environment
                                .get(*name)
                                .is_some_and(|value| !value.is_empty())
                    })
                    .cloned()
                    .collect::<Vec<_>>();
                (!names.is_empty()).then(|| (process.bin.as_str(), names))
            })
            .collect::<Vec<_>>();
        if !missing.is_empty() {
            let failures = missing
                .into_iter()
                .map(|(bin, names)| format!("'{bin}': {}", names.join(", ")))
                .collect::<Vec<_>>()
                .join("; ");
            return Err(format!(
                "interface '{}' life is missing required environment names for process {}",
                ctx.interface.as_str(),
                failures
            ));
        }
        let mut processes = tokio::task::JoinSet::new();
        let mut readiness = tokio::task::JoinSet::new();
        let process_cancel = ctx.cancel.child_token();
        let several_processes = config.processes.len() > 1;
        let private_environment_root_slot = config.private_environment_root_slot.clone();
        for command in config.processes {
            let mut process_ctx = ctx.clone();
            process_ctx.cancel = process_cancel.clone();
            let (process_ctx, receiver) = process_ctx.with_readiness_channel();
            readiness.spawn(async move {
                receiver
                    .await
                    .map_err(|_| "life process readiness channel closed".to_string())?
            });
            let ownership = ownership.clone();
            let environment = private_environment.clone();
            let private_environment_root_slot = private_environment_root_slot.clone();
            processes.spawn(async move {
                let _ownership = ownership;
                spawn_process_command_life(
                    process_ctx,
                    command,
                    environment,
                    private_environment_root_slot,
                )
                .await
            });
        }
        let life_result = async {
          while !readiness.is_empty() {
            tokio::select! {
                _ = ctx.cancel.cancelled() => {
                    return Ok(());
                }
                ready = readiness.join_next() => {
                    let ready = ready
                        .ok_or_else(|| "life process readiness set ended early".to_string())?
                        .map_err(|error| format!("life process readiness task failed: {error}"))?;
                    if let Err(readiness_error) = ready {
                        return Err(readiness_error);
                    }
                }
                result = processes.join_next() => {
                    let result = result
                        .ok_or_else(|| "life process set ended before readiness".to_string())?;
                    return Err(spawned_life_task_error(result).unwrap_or_else(|| {
                        "life process exited before interface readiness".to_string()
                    }));
                }
            }
          }
          ctx.signal_ready().await?;
          tokio::select! {
              _ = ctx.cancel.cancelled() => Ok(()),
              result = processes.join_next() => {
                  let result = result.ok_or_else(|| "life process set ended without a process".to_string())?;
                  match spawned_life_task_error(result) {
                      Some(error) => Err(error),
                      None => Ok(()),
                  }
              },
          }
        }.await;
        process_cancel.cancel();
        let mut errors = Vec::new();
        if let Err(error) = life_result {
            errors.push(error);
        }
        if several_processes
            && ctx
                .sleep_declaration()
                .is_some_and(|declaration| !declaration.sockets.is_empty())
        {
            errors.push("a life of several processes cannot leave sockets for the host to hold".to_string());
        }
        while let Some(result) = processes.join_next().await {
            if let Some(error) = spawned_life_task_error(result) {
                errors.push(error);
            }
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.join("; "))
        }
    }) as InterfaceLifeFuture
}

fn spawned_life_task_error(
    result: Result<Result<(), String>, tokio::task::JoinError>,
) -> Option<String> {
    match result {
        Ok(Ok(())) => None,
        Ok(Err(error)) => Some(error),
        Err(error) => Some(format!("life process task failed: {error}")),
    }
}

fn spawn_process_command_life(
    ctx: InterfaceLiftContext,
    command_config: SpawnLifeCommand,
    private_environment: Arc<BTreeMap<String, String>>,
    private_environment_root_slot: Option<String>,
) -> InterfaceLifeFuture {
    Box::pin(async move {
        let var_dir = ctx.interface_var_dir();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            let mut builder = std::fs::DirBuilder::new();
            builder.recursive(true).mode(0o700);
            builder
                .create(&var_dir)
                .map_err(|e| format!("var dir '{}' cannot be created: {e}", var_dir.display()))?;
        }
        #[cfg(windows)]
        crate::ensure_owner_only_directory(&var_dir, "interface private directory")?;
        let var_dir = std::fs::canonicalize(&var_dir).map_err(|error| {
            format!(
                "var dir '{}' cannot be canonicalized: {error}",
                var_dir.display()
            )
        })?;
        ensure_private_environment_owner_dir(
            &var_dir,
            ctx.interface.as_str(),
            &ctx.root_slots,
            private_environment_root_slot.as_deref(),
        )?;
        materialize_private_var_directories(&var_dir, &command_config.private_var_directories)?;
        let life_process_install_root = ctx.life_process_install_root()?;
        let (declared_program, executable_base) = resolve_executable_base(
            &command_config.bin,
            &ctx.interface_registry_dir(),
            &life_process_install_root,
        )?;
        let registry_install_root = ctx.registry_install_root()?;
        let mut environment = command_config
            .inherit_env
            .iter()
            .filter(|name| name.as_str() == "PATH")
            .filter_map(|name| std::env::var_os(name).map(|value| (name.clone(), value)))
            .collect::<BTreeMap<_, _>>();
        for name in interface_direct_private_env_names(&command_config.inherit_env) {
            if let Some(value) = resolve_ambient_or_private_env(&ctx.interface, &name, &private_environment)? {
                environment.insert(name, value);
            }
        }
        for (name, value) in interface_config_env(
            &ctx,
            &command_config.inherit_env_from_interface,
            &private_environment,
        )? {
            if command_config.env.contains_key(&name) {
                return Err(format!(
                    "life process env '{}' is both literal and selected from interface config",
                    name
                ));
            }
            environment.insert(name, value);
        }
        for (name, value) in &command_config.env {
            environment.insert(name.clone(), std::ffi::OsString::from(value));
        }
        set_life_host_environment(&mut environment, &var_dir);
        if let Some(root) = command_config.neutral_work_root(&var_dir)? {
            environment.insert(NEUTRAL_WORK_ROOT_ENV.into(), root.into_os_string());
        }
        let resolve_repo_file = |file: &str| -> Result<PathBuf, String> {
            let registry = ctx.interface_registry_dir();
            let registry = registry
                .parent()
                .and_then(Path::parent)
                .ok_or("interface life has no registry root")?;
            resolve_life_file(file, registry, &ctx.interface, &registry_install_root)
        };
        let mut readable = vec![ctx.interface_registry_dir()];
        let mut arguments = Vec::with_capacity(command_config.args.len());
        for argument in &command_config.args {
            match argument {
                SpawnLifeArgument::Literal(value) if value.starts_with(OWNER_EXECUTABLE_PREFIX) => {
                    let file = resolve_repo_file(value)?;
                    readable.push(file.clone());
                    arguments.push(file.into_os_string());
                }
                SpawnLifeArgument::Literal(value) => {
                    arguments.push(std::ffi::OsString::from(value));
                }
                SpawnLifeArgument::RepositoryFile(argument) => {
                    let path = resolve_repo_file(&argument.repository_file)?;
                    readable.push(path.clone());
                    arguments.push(path.into_os_string());
                }
            }
        }
        for required_file in &command_config.required_files {
            readable.push(resolve_repo_file(required_file)?);
        }
        let movements_path = command_config
            .read_handles
            .contains(&InterfaceProcessReadHandle::Ledger)
            .then(|| resolve_process_read_handle("ledger", &ctx.movements_path, true))
            .transpose()?;
        let movement_metadata_dir = command_config
            .read_handles
            .contains(&InterfaceProcessReadHandle::Ledger)
            .then(|| {
                let ledger_root = ctx.movements_path.parent().ok_or_else(|| {
                    format!(
                        "life process ledger path '{}' has no parent directory",
                        ctx.movements_path.display()
                    )
                })?;
                resolve_process_read_handle("ledger_metadata", &ledger_root.join("metadata"), false)
            })
            .transpose()?;
        let blobs_dir = command_config
            .read_handles
            .contains(&InterfaceProcessReadHandle::Blobs)
            .then(|| resolve_process_read_handle("blobs", &ctx.blobs_dir, false))
            .transpose()?;
        let ledger_index_path = command_config
            .read_handles
            .contains(&InterfaceProcessReadHandle::LedgerIndex)
            .then(|| resolve_process_read_handle("ledger_index", &ctx.ledger_index_path, true))
            .transpose()?;
        readable.extend(blobs_dir.iter().cloned());
        readable.extend(movement_metadata_dir.iter().cloned());
        let mut readable_exact = movements_path.iter().cloned().collect::<Vec<_>>();
        #[cfg(windows)]
        {
            let directory = ctx.interface_registry_dir();
            readable_exact.extend(read_interface_json_files(&directory)?.into_keys().map(|name| directory.join(name)));
        }
        if let Some(path) = &ledger_index_path {
            readable_exact.push(path.clone());
            readable_exact.push(path_with_suffix(path, "-wal"));
            readable_exact.push(path_with_suffix(path, "-shm"));
        }
        let resolved_interface_descriptor = ctx.resolved_interface_descriptor()?;
        let additional = octopus_interfaces::additional_host_root_paths(&resolved_interface_descriptor, &ctx.root_slots)?;
        let (authority, authority_roots) = octopus_interfaces::expand_host_root_authority(&command_config.authority, &ctx.root_slots, &additional)?;
        #[cfg(windows)]
        let writable = windows_var_roots(&var_dir, &command_config.private_var_directories)
            .map_err(|err| format!("cannot bind private VAR directory '{}': {err}", var_dir.display()))?;
        #[cfg(not(windows))]
        let writable = [var_dir.clone()];
        let mut resolved = authority.resolve(
            &executable_base,
            &authority_roots,
            &environment,
            readable,
            writable,
            std::iter::empty(),
            readable_exact,
        )?;
        #[cfg(windows)]
        {
            let owner = private_environment_root_slot.as_ref()
                .and_then(|slot| authority_roots.get(slot))
                .map(PathBuf::as_path);
            resolved.authority = resolved.authority.with_private_environment_roots(&var_dir, owner)?;
        }
        if let Some(path) = &ledger_index_path {
            resolved.authority = resolved.authority.with_quiet_deny_write_exact([
                path.clone(),
                path_with_suffix(path, "-wal"),
                path_with_suffix(path, "-shm"),
            ])?;
        }
        let host_io_limits = command_config.io_limits;
        host_io_limits.validate()?;
        let interface_host_slots = resolved_interface_descriptor
            .interface_driver_config
            .as_ref()
            .into_iter()
            .flat_map(|config| config.host_slots.keys());
        let mut exposed_root_slots = resolved.root_slots;
        exposed_root_slots.retain(|slot, _| ctx.root_slots.contains_key(slot));
        for slot in command_config
            .coordinate_root_slots
            .iter()
            .chain(interface_host_slots)
        {
            let root = ctx.root_slots.get(slot).ok_or_else(|| {
                format!(
                    "life process requests unbound coordinate root slot '{}'",
                    slot
                )
            })?;
            if !crate::is_host_root(root) {
                return Err(format!(
                    "life process coordinate root slot '{}' is not absolute: {}",
                    slot,
                    root.display()
                ));
            }
            exposed_root_slots.insert(slot.clone(), root.clone());
        }
        let root_slots_json = serde_json::to_string(&exposed_root_slots)
            .map_err(|error| format!("life root slots failed to encode: {error}"))?;
        let interface_descriptor_json = serde_json::to_string(&resolved_interface_descriptor)
            .map_err(|error| format!("resolved interface descriptor failed to encode: {error}"))?;
        let host_io_limits_json = serde_json::to_string(&host_io_limits)
            .map_err(|error| format!("interface host I/O limits failed to encode: {error}"))?;
        let profile_root = life_profile_root(ctx.var_dir.parent().ok_or("interface life has no private root")?)?;
        // Bound PREPARE through successful exec, not the lifetime or readiness of
        // the child. In particular a slow writer cannot hold up its dependencies.
        #[cfg(target_os = "linux")]
        static LAUNCH_SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(8);
        #[cfg(target_os = "linux")]
        let launch_slot = tokio::select! {
            _ = ctx.cancel.cancelled() => return Ok(()),
            slot = LAUNCH_SLOTS.acquire() => slot.map_err(|e| e.to_string())?,
        };
        let prepared = resolved.authority.prepare(
            &declared_program,
            &arguments,
            &executable_base,
            environment.get("PATH").map(std::ffi::OsString::as_os_str),
            &profile_root,
        )?;
        let executable = prepared.executable.clone();
        if (command_config.bin.starts_with(OWNER_EXECUTABLE_PREFIX)
            || command_config.bin.starts_with(INTERFACE_EXECUTABLE_PREFIX))
            && !executable.starts_with(&executable_base)
        {
            return Err("interface life executable escapes its exact owner before spawn".into());
        }
        let mut command = tokio::process::Command::from(prepared.command());
        let _child_ownership = crate::InterfaceLifeOwnership::try_acquire_life(
            ctx.var_dir.parent().ok_or("interface life has no private root")?, &ctx.interface,
        )?.ok_or("interface process lost its lifetime ownership before spawn")?;
        #[cfg(unix)]
        let inherited_sockets = ctx.inherited_sockets.take();
        #[cfg(unix)]
        let mut inherited_sockets_env = None;
        #[cfg(unix)]
        {
            command.process_group(0);
            _child_ownership.inherit_into(&mut command);
            if !inherited_sockets.is_empty() {
                use std::os::fd::AsRawFd;
                let descriptors = inherited_sockets
                    .iter()
                    .map(|socket| {
                        (
                            socket.path.clone(),
                            InheritedSocketDescriptors {
                                listener: socket.listener.as_raw_fd(),
                                connections: socket.connections.iter().map(AsRawFd::as_raw_fd).collect(),
                            },
                        )
                    })
                    .collect::<BTreeMap<_, _>>();
                inherited_sockets_env = Some(
                    serde_json::to_string(&descriptors).map_err(|error| format!("inherited sockets failed to encode: {error}"))?,
                );
                let raw = descriptors
                    .values()
                    .flat_map(|socket| std::iter::once(socket.listener).chain(socket.connections.iter().copied()))
                    .collect::<Vec<_>>();
                unsafe {
                    command.pre_exec(move || {
                        for fd in &raw {
                            let flags = libc::fcntl(*fd, libc::F_GETFD);
                            if flags == -1 || libc::fcntl(*fd, libc::F_SETFD, flags & !libc::FD_CLOEXEC) == -1 {
                                return Err(std::io::Error::last_os_error());
                            }
                        }
                        Ok(())
                    });
                }
            }
        }
        command.env_clear();
        #[cfg(unix)]
        command.envs(&prepared.environment);
        command.envs(environment);
        #[cfg(windows)]
        command.envs(&prepared.environment);
        command
            .current_dir(&executable_base)
            .env("OCTOPUS_INTERFACE_ID", ctx.interface.as_str())
            .env("OCTOPUS_INTERFACE_DIR", ctx.interface_registry_dir())
            .env(RESOLVED_INTERFACE_DESCRIPTOR_ENV, interface_descriptor_json)
            .env(INTERFACE_HOST_IO_LIMITS_ENV, host_io_limits_json)
            .env("OCTOPUS_VAR_DIR", &var_dir)
            .env("OCTOPUS_ROOT_SLOTS_JSON", root_slots_json)
            .env("TMPDIR", &var_dir)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        if let Some(inherited_sockets_env) = inherited_sockets_env {
            command.env(INHERITED_SOCKETS_ENV, inherited_sockets_env);
        }
        if let Some(movements_path) = &movements_path {
            command.env("OCTOPUS_MOVEMENTS_JSONL", movements_path);
            if let Some(prefix) = &ctx.boot_prefix {
                command.env(crate::BOOT_READER_ENV, serde_json::to_string(prefix).map_err(|e| e.to_string())?);
            }
        }
        if let Some(blobs_dir) = blobs_dir {
            command.env("OCTOPUS_BLOBS_DIR", blobs_dir);
        }
        if let Some(ledger_index_path) = ledger_index_path {
            command.env("OCTOPUS_LEDGER_INDEX_SQLITE", ledger_index_path);
        }
        let started_at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|error| format!("life process start time is before the Unix epoch: {error}"))?
            .as_nanos();
        let retention_dir = var_dir.clone();
        let retention = tokio::task::spawn_blocking(move || retire_stderr_captures(&retention_dir, RETAINED_STDERR_CAPTURES - 1))
            .await
            .unwrap_or_else(|error| Err(format!("life stderr capture retention stopped: {error}")));
        if let Err(error) = retention {
            tracing::warn!(error = %error, "life stderr capture retention failed");
            eprintln!("{error}");
        }
        #[cfg(windows)]
        command.env("TEMP", &var_dir).env("TMP", &var_dir);
        let mut child = LifeProcess::spawn(
            &mut command,
            #[cfg(windows)] prepared.allows_sandbox_delegation(),
        ).await
            .map_err(|e| format!("life spawn '{}' failed: {e}", executable.display()))?;
        #[cfg(unix)]
        drop(inherited_sockets);
        #[cfg(target_os = "linux")]
        {
            // Both the pre_exec closure and PreparedProcess own the preparation
            // socket. exec has completed its ATTACH; keep only the live process.
            drop(command);
            drop(prepared);
            drop(launch_slot);
        }
        let child_pid = child.id();
        let capture_sequence = STDERR_CAPTURE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let stderr_path = var_dir.join(format!(
            "interface-life.stderr.{started_at}.{child_pid}.{capture_sequence}.log"
        ));
        let mut stderr_task = None;
        let life_result = async {
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| "life stderr unavailable".to_string())?;
        let interface = ctx.interface.clone();
        let maximum_bytes = host_io_limits.max_stderr_bytes;
        let stderr_capture_path = stderr_path.clone();
        let (stderr_failure_tx, mut stderr_failure_rx) = tokio::sync::oneshot::channel();
        stderr_task = Some(AbortOnDropHandle::new(tokio::spawn(async move {
            let result = drain_bounded_stderr(
                stderr,
                maximum_bytes,
                interface,
                "interface_life",
                Some(stderr_capture_path),
            )
            .await;
            if let Err(error) = &result {
                let _ = stderr_failure_tx.send(error.clone());
            }
            result
        })));
        let mut stderr_open = true;

        let mut stdin = Some(
            child
                .stdin
                .take()
                .ok_or_else(|| "life stdin unavailable".to_string())?,
        );
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "life stdout unavailable".to_string())?;
        let mut lines = BoundedJsonLineReader::new(stdout, host_io_limits.max_control_frame_bytes)?;
        let mut ledger_wait = octopus_interfaces::ledger_wake::LedgerWakeHost::new(movements_path.as_deref());
        let mut exit = None;
        loop {
            tokio::select! {
                _ = ctx.cancel.cancelled() => {
                    break Ok(());
                }
                status = child.wait(), if exit.is_none() => {
                    exit = Some(status);
                    let _ = child.terminate().await;
                }
                stderr = &mut stderr_failure_rx, if stderr_open => {
                    match stderr {
                        Ok(error) => break Err(error),
                        Err(_) => stderr_open = false,
                    }
                }
                result = ledger_wait.changed(), if stdin.is_some() && exit.is_none() && ledger_wait.is_waiting() => {
                    result?;
                    let written = tokio::select! {
                        _ = ctx.cancel.cancelled() => break Ok(()),
                        result = write_spawned_life_message(
                            stdin.as_mut().expect("open life input"), &SpawnedLifeInput::LedgerChanged,
                            host_io_limits.max_control_frame_bytes,
                        ) => result,
                    };
                    if let Err(error) = written {
                        if error.kind() != std::io::ErrorKind::BrokenPipe {
                            break Err(format!("life ledger wake write failed: {error}"));
                        }
                        exit = Some(tokio::time::timeout(crate::life_process::CLEANUP_TIMEOUT, child.wait())
                            .await.map_err(|_| "life closed its ledger wake input before exiting")?);
                        let _ = child.terminate().await;
                    }
                }
                line = next_protocol_line(&mut lines, exit.is_some()) => {
                    let line = match line {
                        Ok(Some(line)) => line,
                        Ok(None) => break match exit.take() {
                            Some(status) => exit_result(status),
                            None => tokio::select! {
                                _ = ctx.cancel.cancelled() => Ok(()),
                                result = child.protocol_closed() => result,
                            },
                        },
                        Err(error) => break Err(format!("life stdout read failed: {error}")),
                    };
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let output: SpawnedLifeOutput = match serde_json::from_str(trimmed) {
                        Ok(output) => output,
                        Err(error) => break Err(format!("life stdout is not a protocol emission: {error}")),
                    };
                    let Some(input) = stdin.as_mut() else {
                        break Err("life spoke after it declared sleep".to_string());
                    };
                    let falls_asleep = matches!(output, SpawnedLifeOutput::Asleep { .. });
                    if let Err(error) = handle_spawned_life_output(
                        &ctx,
                        &var_dir,
                        host_io_limits,
                        &mut ledger_wait,
                        input,
                        output,
                    )
                    .await
                    {
                        break Err(error);
                    }
                    if falls_asleep {
                        stdin = None;
                    }
                }
            }
        }
        }.await;
        let termination_result = child.terminate().await;
        let mut errors = Vec::new();
        if let Err(error) = life_result {
            errors.push(error);
        }
        if let Err(error) = termination_result {
            errors.push(error);
        }
        if let Some(stderr_task) = stderr_task {
            if let Err(error) = finish_stderr(stderr_task).await { errors.push(error); }
        }
        if !errors.is_empty() && stderr_path.is_file() {
            errors.push(format!(
                "private stderr captured at '{}'",
                stderr_path.display()
            ));
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.join("; "))
        }
    }) as InterfaceLifeFuture
}

async fn next_protocol_line<R>(
    lines: &mut BoundedJsonLineReader<R>,
    life_exited: bool,
) -> Result<Option<String>, String>
where
    R: tokio::io::AsyncRead + Unpin,
{
    if !life_exited {
        return lines.next_line().await;
    }
    tokio::time::timeout(crate::life_process::CLEANUP_TIMEOUT, lines.next_line())
        .await
        .unwrap_or_else(|_| {
            Err("protocol output stayed open after the life process exited".to_string())
        })
}

fn resolve_executable_base(
    declared_program: &str,
    owner_root: &Path,
    installation_root: &Path,
) -> Result<(String, PathBuf), String> {
    if declared_program.starts_with(INTERFACE_EXECUTABLE_PREFIX) {
        let interface_root = owner_root.parent().ok_or_else(|| {
            format!(
                "interface executable owner '{}' has no interface registry root",
                owner_root.display()
            )
        })?;
        let registry_root = interface_root.parent().ok_or_else(|| {
            format!(
                "interface registry root '{}' has no registry parent",
                interface_root.display()
            )
        })?;
        let dependency = resolve_imported_executable_dependency(registry_root, declared_program, None)?
            .ok_or_else(|| {
            format!("imported executable declaration '{declared_program}' is invalid")
        })?;
        return Ok((
            dependency
                .executable_relative
                .to_string_lossy()
                .into_owned(),
            dependency.source_owner,
        ));
    }
    if !declared_program.starts_with(OWNER_EXECUTABLE_PREFIX) {
        return Ok((
            declared_program.to_string(),
            installation_root.to_path_buf(),
        ));
    }
    let registry = owner_root
        .parent()
        .and_then(Path::parent)
        .ok_or("interface executable owner has no registry root")?;
    let interface = InterfaceId::new(
        owner_root
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or("interface executable owner has no valid folder name")?,
    );
    let executable = resolve_life_file(declared_program, registry, &interface, installation_root)?;
    let owner_root = std::fs::canonicalize(owner_root).map_err(|error| {
        format!(
            "interface executable owner '{}' cannot be canonicalized: {error}",
            owner_root.display()
        )
    })?;
    Ok((
        executable
            .to_str()
            .ok_or("interface executable path is not UTF-8")?
            .to_string(),
        owner_root,
    ))
}

fn spawned_private_output_roots(ctx: &InterfaceLiftContext, var_dir: &Path) -> Vec<PathBuf> {
    let mut roots = vec![var_dir.to_path_buf()];
    if let Ok(hand_in_root) = ctx.root_slot("interface_hand_in_root") {
        roots.push(hand_in_root.join(ctx.interface.as_str()));
    }
    roots
}

async fn handle_spawned_life_output(
    ctx: &InterfaceLiftContext,
    var_dir: &Path,
    host_io_limits: InterfaceHostIoLimits,
    ledger_wait: &mut octopus_interfaces::ledger_wake::LedgerWakeHost<'_>,
    stdin: &mut tokio::process::ChildStdin,
    output: SpawnedLifeOutput,
) -> Result<(), String> {
    if ctx.asleep.declared().is_some() {
        return Err("life spoke after it declared sleep".to_string());
    }
    match output {
        SpawnedLifeOutput::Asleep { through_seq, sockets } => {
            if !ctx.readiness.signaled() {
                return Err("life declared sleep before readiness".to_string());
            }
            ctx.asleep.declare(InterfaceSleepDeclaration { through_seq, sockets })?;
        }
        SpawnedLifeOutput::Ready => ctx.signal_ready().await?,
        SpawnedLifeOutput::WaitForLedger => ledger_wait.request()?,
        SpawnedLifeOutput::Arrival {
            request_id,
            artifact_manifest_path,
            evidence,
        } => {
            let artifact = capture_spawned_artifact(
                &artifact_manifest_path,
                &spawned_private_output_roots(ctx, var_dir),
                host_io_limits,
            )?;
            let evidence = evidence
                .into_iter()
                .map(|item| crate::InterfaceActivationEvidence {
                    interface_id: InterfaceId::new(item.interface_id),
                    artifact_id: ArtifactId::new(item.artifact_id),
                    label: item.label,
                    bytes: item.bytes,
                })
                .collect();
            let (verdict_tx, verdict_rx) = request_id
                .map(|_| tokio::sync::oneshot::channel())
                .unzip();
            ctx.arrivals
                .send(InterfaceActivationArrival {
                    artifact,
                    interface: ctx.interface.clone(),
                    evidence,
                    verdict_tx,
                    retained: None,
                })
                .await
                .map_err(|_| "arrival intake closed".to_string())?;
            if let (Some(request_id), Some(verdict_rx)) = (request_id, verdict_rx) {
                let verdict = tokio::select! {
                    _ = ctx.cancel.cancelled() => return Ok(()),
                    verdict = verdict_rx => verdict
                        .map_err(|_| "arrival verdict channel dropped".to_string())?,
                };
                write_spawned_life_input(
                    stdin,
                    request_id,
                    verdict,
                    host_io_limits.max_control_frame_bytes,
                )
                .await?;
            }
        }
        SpawnedLifeOutput::RetainedArrival {
            request_id,
            delivery_id,
            artifact_manifest_path,
            evidence,
        } => {
            if request_id == 0 {
                return Err("life retained-arrival request_id must be positive".to_string());
            }
            validate_retained_delivery_id(&delivery_id)?;
            let artifact = capture_spawned_artifact(
                &artifact_manifest_path,
                &spawned_private_output_roots(ctx, var_dir),
                host_io_limits,
            )?;
            let evidence = evidence
                .into_iter()
                .map(|item| InterfaceActivationEvidence {
                    interface_id: InterfaceId::new(item.interface_id),
                    artifact_id: ArtifactId::new(item.artifact_id),
                    label: item.label,
                    bytes: item.bytes,
                })
                .collect();
            let (reply, result) = tokio::sync::oneshot::channel();
            ctx.arrivals
                .send(InterfaceActivationArrival {
                    artifact,
                    interface: ctx.interface.clone(),
                    evidence,
                    verdict_tx: None,
                    retained: Some(crate::RetainedInterfaceArrival {
                        id: delivery_id,
                        reply,
                    }),
                })
                .await
                .map_err(|_| "arrival intake closed".to_string())?;
            let delivery = tokio::select! {
                _ = ctx.cancel.cancelled() => return Ok(()),
                result = result => match result {
                    Ok(delivery) => delivery,
                    Err(_) => Err("retained arrival reply channel dropped".to_string()),
                },
            };
            write_spawned_life_message(
                stdin,
                &SpawnedLifeInput::RetainedDelivery { request_id, delivery },
                host_io_limits.max_control_frame_bytes,
            )
            .await.map_err(|error| format!("life verdict write failed: {error}"))?;
        }
        SpawnedLifeOutput::SystemEmission {
            request_id,
            artifact,
            source_movement_seq,
            to_interface,
        } => {
            if request_id == 0 {
                return Err("life system-emission request_id must be positive".to_string());
            }
            let to_interface = spawned_protocol_identity("to_interface", to_interface)?;
            let artifact = match artifact {
                SpawnedLifeEmissionArtifact::Materialized {
                    artifact_manifest_path,
                } => {
                    crate::SystemInterfaceEmissionArtifact::Materialized(capture_spawned_artifact(
                        &artifact_manifest_path,
                        &spawned_private_output_roots(ctx, var_dir),
                        host_io_limits,
                    )?)
                }
                SpawnedLifeEmissionArtifact::Reference { artifact } => {
                    if artifact.id.as_str().trim().is_empty() {
                        return Err(
                            "life system-emission artifact reference has an empty id".to_string()
                        );
                    }
                    crate::SystemInterfaceEmissionArtifact::Reference(artifact)
                }
            };
            let (verdict_tx, verdict_rx) = tokio::sync::oneshot::channel();
            ctx.emissions
                .send(SystemInterfaceEmission::host_attested(
                    artifact,
                    ctx.interface.clone(),
                    source_movement_seq,
                    InterfaceId::new(to_interface),
                    verdict_tx,
                ))
                .await
                .map_err(|_| "system emission intake closed".to_string())?;
            let verdict = tokio::select! {
                _ = ctx.cancel.cancelled() => return Ok(()),
                verdict = verdict_rx => verdict
                    .map_err(|_| "system emission verdict channel dropped".to_string())?,
            };
            write_spawned_life_input(
                stdin,
                request_id,
                verdict,
                host_io_limits.max_control_frame_bytes,
            )
            .await?;
        }
    }
    Ok(())
}

fn spawned_protocol_identity(field: &str, value: String) -> Result<String, String> {
    if value.is_empty() || value.trim() != value {
        return Err(format!(
            "life system-emission {field} must be a non-empty canonical identity"
        ));
    }
    Ok(value)
}

fn resolve_process_read_handle(name: &str, path: &Path, exact: bool) -> Result<PathBuf, String> {
    let resolved = if exact {
        resolve_process_exact_path(path)
    } else {
        std::fs::canonicalize(path).map_err(|error| {
            format!(
                "life process {name} read handle '{}' cannot be canonicalized: {error}",
                path.display()
            )
        })
    }?;
    Ok(resolved)
}

fn life_profile_root(private_root: &Path) -> Result<PathBuf, String> {
    let root = std::fs::canonicalize(private_root)
        .map_err(|error| format!("interface life private root '{}' cannot be resolved: {error}", private_root.display()))?;
    let profiles = root.join(".life-profiles");
    match std::fs::create_dir(&profiles) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(format!("interface life profile root '{}' cannot be created: {error}", profiles.display())),
    }
    let metadata = std::fs::symlink_metadata(&profiles).map_err(|error| error.to_string())?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err("interface life profile root must be a regular directory".into());
    }
    Ok(profiles)
}

fn path_with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut value = path.as_os_str().to_os_string();
    value.push(suffix);
    PathBuf::from(value)
}

pub fn capture_spawned_artifact(
    path: &Path,
    output_roots: &[PathBuf],
    limits: InterfaceHostIoLimits,
) -> Result<InterfaceArtifactFile, String> {
    limits.validate()?;
    capture_spawned_artifact_with(path, output_roots, limits, read_regular_file_beneath)
}

fn capture_spawned_artifact_with<F>(
    path: &Path,
    output_roots: &[PathBuf],
    limits: InterfaceHostIoLimits,
    mut read: F,
) -> Result<InterfaceArtifactFile, String>
where
    F: FnMut(&Path, &[PathBuf], u64) -> Result<Vec<u8>, String>,
{
    let manifest_bytes = read(path, output_roots, limits.max_manifest_bytes)?;
    let manifest: InterfaceArtifactManifest =
        serde_json::from_slice(&manifest_bytes).map_err(|error| {
            format!(
                "spawned interface output manifest '{}' is malformed: {error}",
                path.display()
            )
        })?;
    if manifest.label.trim().is_empty() || manifest.payload_path.as_os_str().is_empty() {
        return Err(format!(
            "spawned interface output manifest '{}' has an empty label or payload path",
            path.display()
        ));
    }
    if !manifest.payload_path.is_absolute() {
        return Err(format!(
            "spawned interface output manifest '{}' has a relative payload path '{}'",
            path.display(),
            manifest.payload_path.display()
        ));
    }
    let payload_bytes = read(
        &manifest.payload_path,
        output_roots,
        limits.max_payload_bytes,
    )?;
    InterfaceArtifactFile::from_captured_snapshot(path.to_path_buf(), manifest_bytes, payload_bytes)
        .map_err(|error| {
            format!(
                "spawned interface output manifest '{}' is invalid: {error}",
                path.display()
            )
        })
}

#[cfg(unix)]
fn read_regular_file_beneath(
    path: &Path,
    output_roots: &[PathBuf],
    maximum_bytes: u64,
) -> Result<Vec<u8>, String> {
    if !path.is_absolute() {
        return Err(format!(
            "spawned interface output '{}' is not absolute",
            path.display()
        ));
    }
    let leaf = path.file_name().ok_or_else(|| {
        format!(
            "spawned interface output '{}' has no regular-file leaf",
            path.display()
        )
    })?;
    let parent = path.parent().ok_or_else(|| {
        format!(
            "spawned interface output '{}' has no parent directory",
            path.display()
        )
    })?;
    let canonical_parent = std::fs::canonicalize(parent).map_err(|error| {
        format!(
            "spawned interface output parent '{}' cannot be canonicalized: {error}",
            parent.display()
        )
    })?;
    let normalized_path = canonical_parent.join(leaf);
    let mut roots = output_roots
        .iter()
        .filter_map(|root| {
            let root = std::fs::canonicalize(root).ok()?;
            let relative = normalized_path.strip_prefix(&root).ok()?.to_path_buf();
            Some((root, relative))
        })
        .collect::<Vec<_>>();
    roots.sort_by_key(|(root, _)| std::cmp::Reverse(root.components().count()));
    let Some((root, relative)) = roots.into_iter().next() else {
        return Err(format!(
            "spawned interface output '{}' is outside private output roots {:?}",
            path.display(),
            output_roots
        ));
    };
    let components = relative
        .components()
        .map(|component| match component {
            std::path::Component::Normal(name) => Ok(name),
            _ => Err(format!(
                "spawned interface output '{}' has a non-normal relative component",
                path.display()
            )),
        })
        .collect::<Result<Vec<_>, _>>()?;
    if components.is_empty() {
        return Err(format!(
            "spawned interface output '{}' names its output root, not a regular file",
            path.display()
        ));
    }
    let root_bytes = CString::new(root.as_os_str().as_bytes()).map_err(|_| {
        format!(
            "spawned interface output root '{}' contains NUL",
            root.display()
        )
    })?;
    let root_fd = unsafe {
        libc::open(
            root_bytes.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW,
        )
    };
    if root_fd < 0 {
        return Err(format!(
            "spawned interface output root '{}' cannot be opened without following links: {}",
            root.display(),
            std::io::Error::last_os_error()
        ));
    }
    let mut directory = unsafe { OwnedFd::from_raw_fd(root_fd) };
    for (index, component) in components.iter().enumerate() {
        let component = CString::new(component.as_bytes())
            .map_err(|_| format!("spawned interface output '{}' contains NUL", path.display()))?;
        let is_leaf = index + 1 == components.len();
        let flags = if is_leaf {
            libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK
        } else {
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW
        };
        let fd = unsafe { libc::openat(directory.as_raw_fd(), component.as_ptr(), flags) };
        if fd < 0 {
            return Err(format!(
                "spawned interface output '{}' cannot be opened beneath '{}': {}",
                path.display(),
                root.display(),
                std::io::Error::last_os_error()
            ));
        }
        let opened = unsafe { OwnedFd::from_raw_fd(fd) };
        if !is_leaf {
            directory = opened;
            continue;
        }
        let mut file = std::fs::File::from(opened);
        let metadata = file.metadata().map_err(|error| {
            format!(
                "spawned interface output '{}' descriptor cannot be inspected: {error}",
                path.display()
            )
        })?;
        if !metadata.is_file() {
            return Err(format!(
                "spawned interface output '{}' is not a regular file",
                path.display()
            ));
        }
        if metadata.len() > maximum_bytes {
            return Err(format!(
                "spawned interface output '{}' is {} bytes, above its declared ceiling {}",
                path.display(),
                metadata.len(),
                maximum_bytes
            ));
        }
        let mut bytes = Vec::new();
        file.by_ref()
            .take(maximum_bytes + 1)
            .read_to_end(&mut bytes)
            .map_err(|error| {
                format!(
                    "spawned interface output '{}' descriptor cannot be read: {error}",
                    path.display()
                )
            })?;
        if bytes.len() as u64 > maximum_bytes {
            return Err(format!(
                "spawned interface output '{}' grew above its declared ceiling {} while being read",
                path.display(),
                maximum_bytes
            ));
        }
        return Ok(bytes);
    }
    Err(format!(
        "spawned interface output '{}' could not be opened",
        path.display()
    ))
}

#[cfg(windows)]
fn windows_version(file: &std::fs::File) -> std::io::Result<((u64, u64), i64)> {
    use octopus_file_storage::windows;
    Ok((windows::identity(file)?, windows::change_time(file)?))
}

#[cfg(windows)]
fn read_regular_file_beneath(
    path: &Path,
    output_roots: &[PathBuf],
    maximum_bytes: u64,
) -> Result<Vec<u8>, String> {
    use octopus_file_storage::windows;
    let inspect = |error| format!("cannot read interface output '{}': {error}", path.display());
    if !path.is_absolute() || path.components().any(|c| matches!(c, Component::ParentDir | Component::CurDir)) {
        return Err(format!("interface output '{}' is not an absolute normalized path", path.display()));
    }
    let canonical = std::fs::canonicalize(path).map_err(inspect)?;
    let (root, relative) = output_roots.iter().filter_map(|root| {
        let root = std::fs::canonicalize(root).ok()?;
        let relative = canonical.strip_prefix(&root).ok()?;
        Some((root, relative))
    }).max_by_key(|(root, _)| root.components().count())
        .ok_or_else(|| format!("interface output '{}' lies outside its declared roots", path.display()))?;
    let mut file = windows::open_directory(&root).map_err(inspect)?;
    let mut parts = relative.components().peekable();
    if parts.peek().is_none() {
        return Err(format!("interface output '{}' names its output root", path.display()));
    }
    while let Some(part) = parts.next() {
        let Component::Normal(name) = part else {
            return Err(format!("interface output '{}' has a non-normal component", path.display()));
        };
        file = windows::open_child(&file, name, parts.peek().is_some()).map_err(inspect)?;
    }
    let before = windows_version(&file).map_err(inspect)?;
    if before != windows_version(&windows::open_regular(path).map_err(inspect)?).map_err(inspect)? {
        return Err(format!("interface output '{}' changed before reading", path.display()));
    }
    let expected = file.metadata().map_err(inspect)?.len();
    if expected > maximum_bytes {
        return Err(format!("interface output '{}' exceeds its {maximum_bytes} byte limit", path.display()));
    }
    let mut bytes = Vec::new();
    file.by_ref().take(maximum_bytes.saturating_add(1)).read_to_end(&mut bytes).map_err(inspect)?;
    if bytes.len() as u64 != expected || before != windows_version(&file).map_err(inspect)? {
        return Err(format!("interface output '{}' changed while reading", path.display()));
    }
    Ok(bytes)
}

async fn write_spawned_life_input(
    stdin: &mut tokio::process::ChildStdin,
    request_id: u64,
    verdict: DeliveryVerdict,
    maximum_frame_bytes: u64,
) -> Result<(), String> {
    write_spawned_life_message(
        stdin,
        &SpawnedLifeInput::DeliveryVerdict {
            request_id,
            verdict,
        },
        maximum_frame_bytes,
    )
    .await
    .map_err(|error| format!("life verdict write failed: {error}"))
}

async fn write_spawned_life_message(
    stdin: &mut tokio::process::ChildStdin,
    input: &SpawnedLifeInput,
    maximum_frame_bytes: u64,
) -> std::io::Result<()> {
    use tokio::io::AsyncWriteExt;
    let bytes = serialize_bounded_json_line(input, maximum_frame_bytes, "spawned-life input frame")
        .map_err(std::io::Error::other)?;
    stdin.write_all(&bytes).await?;
    stdin.flush().await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use octopus_ledger::{ContentHash, InMemoryBlobs};

    #[cfg(unix)]
    #[tokio::test]
    async fn life_cleanup_releases_descendant_stderr_after_cancel_or_leader_exit() {
        use tokio::io::AsyncReadExt;
        for (leader_exits, drop_owner) in [
            (false, false), (true, false),
            #[cfg(target_os = "macos")]
            (true, true),
        ] {
            let root = tempfile::tempdir().unwrap();
            let interface = InterfaceId::new("world_cleanup_test");
            let ownership = crate::InterfaceLifeOwnership::try_acquire_life(root.path(), &interface).unwrap().unwrap();
            let mut command = tokio::process::Command::new("/bin/sh");
            ownership.inherit_into(&mut command);
            command
                .args([
                    "-c",
                    if leader_exits {
                        "/bin/sleep 60 & printf ready; exit 0"
                    } else {
                        "/bin/sleep 60 & printf ready; wait"
                    },
                ])
                .process_group(0)
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .kill_on_drop(true);
            let mut child = LifeProcess::spawn(&mut command).await.unwrap();
            let mut ready = [0; 5];
            child
                .stdout
                .take()
                .unwrap()
                .read_exact(&mut ready)
                .await
                .unwrap();
            assert_eq!(&ready, b"ready");
            drop(ownership);
            if leader_exits {
                assert!(child.wait().await.unwrap().success());
            }
            assert!(crate::InterfaceLifeOwnership::try_acquire(root.path(), &interface).unwrap().is_none());
            let mut stderr = child.stderr.take().unwrap();
            if drop_owner { drop(child); } else {
                child.terminate().await.unwrap();
                child.terminate().await.unwrap();
            }
            let mut bytes = Vec::new();
            tokio::time::timeout(
                std::time::Duration::from_secs(2),
                stderr.read_to_end(&mut bytes),
            )
            .await
            .expect("descendants must not retain the stopped interface's stderr")
            .unwrap();
            assert!(crate::InterfaceLifeOwnership::try_acquire(root.path(), &interface).unwrap().is_some());
        }
    }

    fn test_host_io_limits() -> InterfaceHostIoLimits {
        InterfaceHostIoLimits {
            max_control_frame_bytes: 1_048_576,
            max_stderr_bytes: 262_144,
            max_manifest_bytes: 1_048_576,
            max_payload_bytes: 268_435_456,
        }
    }

    fn ctx(root: &Path, interface: &str) -> InterfaceLiftContext {
        let (tx, _rx) = tokio::sync::mpsc::channel(4);
        let (emissions_tx, _emissions_rx) = tokio::sync::mpsc::channel(4);
        InterfaceLiftContext {
            interface: InterfaceId::new(interface),
            interface_dir: root.join("registry").join("interface").join(interface),
            descriptor_snapshot: None,
            var_dir: root.join("home").join("interfaces").join(interface),
            movements_path: root.join("durable").join("movements.jsonl"),
            boot_prefix: None,
            ledger_wake: Default::default(),
            blobs_dir: root.join("durable").join("blobs"),
            ledger_index_path: root.join("durable").join("ledger-index.sqlite"),
            root_slots: Default::default(),
            host_io_limits: None,
            arrivals: tx,
            emissions: emissions_tx,
            cancel: CancellationToken::new(),
            readiness: InterfaceLifeReadiness::default(),
            asleep: InterfaceLifeSleep::default(),
            #[cfg(unix)]
            inherited_sockets: InheritedSockets::default(),
        }
    }

    #[cfg(unix)]
    #[test]
    fn neutral_work_roots_are_private_stable_and_scoped_to_one_interface() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let owner = tempfile::tempdir().unwrap();
        let path = Path::new("world_provider_codex/life.json");
        let declaration = include_bytes!("../../../registry/interface/world_provider_codex/life.json");
        let mut process = parse_spawn_life_config(path, declaration).unwrap().processes.remove(0);
        let a = owner.path().join("a");
        let b = owner.path().join("b");
        let first = process.neutral_work_root(&a).unwrap().unwrap();
        let second = process.neutral_work_root(&b).unwrap().unwrap();
        assert_ne!(first, second);
        assert_eq!(process.neutral_work_root(&a).unwrap().as_ref(), Some(&first));
        let metadata = std::fs::symlink_metadata(&first).unwrap();
        assert_eq!(metadata.mode() & 0o777, 0o700);
        std::fs::set_permissions(&first, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(process.neutral_work_root(&a).is_err());
        std::fs::remove_dir(&first).unwrap();
        std::fs::remove_dir(&second).unwrap();
        process.authority.write_env_paths.clear();
        assert!(process.neutral_work_root(&a).unwrap().is_none());
    }

    #[test]
    fn life_host_var_is_available_only_through_declared_subpaths() {
        let sidecar = serde_json::json!({
            "processes": [{
                "bin": "/usr/bin/true",
                "doctor": {
                    "args": ["--doctor"],
                    "timeout_ms": 5000
                },
                "private_var_directories": ["runtime/bin"],
                "io_limits": {
                    "max_control_frame_bytes": 1048576,
                    "max_stderr_bytes": 262144,
                    "max_manifest_bytes": 1048576,
                    "max_payload_bytes": 268435456
                },
                "authority": {
                    "read_root_slots": [],
                    "write_root_slots": [],
                    "executable_root_slots": [],
                    "read_paths": [],
                    "write_paths": [],
                    "executable_paths": ["/usr/bin/true"],
                    "executable_commands": [],
                    "read_env_paths": [],
                    "write_env_paths": [],
                    "executable_env_paths": [],
                    "read_env_subpaths": [{
                        "env": "OCTOPUS_VAR_DIR",
                        "relative_path": "runtime"
                    }],
                    "executable_env_subpaths": [{
                        "env": "OCTOPUS_VAR_DIR",
                        "relative_path": "runtime/bin"
                    }],
                    "allow_network": false,
                    "allow_local_ipc": false
                },
                "read_handles": []
            }]
        });
        let bytes = serde_json::to_vec(&sidecar).unwrap();
        let config = parse_spawn_life_config(Path::new("life.json"), &bytes).unwrap();
        assert_eq!(
            config.processes[0].doctor.as_ref().unwrap().args.as_slice(),
            ["--doctor"]
        );
        let mut invalid = sidecar.clone();
        invalid["processes"][0]["doctor"]["timeout_ms"] = serde_json::json!(0);
        let error = parse_spawn_life_config(
            Path::new("life.json"),
            &serde_json::to_vec(&invalid).unwrap(),
        )
        .unwrap_err();
        assert!(error.contains("doctor timeout_ms"));
        let root = tempfile::tempdir().unwrap();
        let var_dir = root.path().join("interface-var");
        std::fs::create_dir(&var_dir).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&var_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        materialize_private_var_directories(&var_dir, &config.processes[0].private_var_directories)
            .unwrap();
        let mut environment = BTreeMap::new();
        set_life_host_environment(&mut environment, &var_dir);
        config.processes[0]
            .authority
            .resolve(
                root.path(),
                &BTreeMap::new(),
                &environment,
                std::iter::empty::<PathBuf>(),
                [var_dir],
                std::iter::empty::<PathBuf>(),
                std::iter::empty::<PathBuf>(),
            )
            .unwrap();

        let mut full_root = sidecar.clone();
        full_root["processes"][0]["authority"]["read_env_subpaths"] = serde_json::json!([]);
        full_root["processes"][0]["authority"]["executable_env_subpaths"] = serde_json::json!([]);
        full_root["processes"][0]["authority"]["executable_env_paths"] =
            serde_json::json!(["OCTOPUS_VAR_DIR"]);
        let error = parse_spawn_life_config(
            Path::new("life.json"),
            &serde_json::to_vec(&full_root).unwrap(),
        )
        .unwrap_err();
        assert!(error.contains("reserved env 'OCTOPUS_VAR_DIR'"));

        let mut foreign_reserved = sidecar;
        foreign_reserved["processes"][0]["authority"]["read_env_subpaths"][0]["env"] =
            serde_json::json!("OCTOPUS_INTERFACE_DIR");
        let error = parse_spawn_life_config(
            Path::new("life.json"),
            &serde_json::to_vec(&foreign_reserved).unwrap(),
        )
        .unwrap_err();
        assert!(error.contains("reserved env 'OCTOPUS_INTERFACE_DIR'"));
    }

    #[cfg(unix)]
    fn write_manifest(path: &Path, label: &str, payload_path: &Path, payload: &[u8]) {
        std::fs::write(payload_path, payload).unwrap();
        std::fs::write(
            path,
            serde_json::to_vec(&InterfaceArtifactManifest {
                label: label.to_string(),
                payload_path: payload_path.to_path_buf(),
                payload_content_hash: Some(ContentHash::of_bytes(payload).to_hex()),
            })
            .unwrap(),
        )
        .unwrap();
    }

    #[cfg(unix)]
    fn output_limits() -> InterfaceHostIoLimits {
        InterfaceHostIoLimits {
            max_control_frame_bytes: 64 * 1024,
            max_stderr_bytes: 64 * 1024,
            max_manifest_bytes: 64 * 1024,
            max_payload_bytes: 1024 * 1024,
        }
    }

    #[tokio::test]
    async fn bounded_json_line_reader_refuses_oversized_unterminated_frame() {
        use tokio::io::AsyncWriteExt;

        let (mut writer, reader) = tokio::io::duplex(64);
        writer.write_all(&[b'x'; 33]).await.unwrap();
        let mut lines = BoundedJsonLineReader::new(reader, 32).unwrap();
        let error = lines.next_line().await.unwrap_err();
        assert!(error.contains("exceeds declared ceiling of 32 bytes"));
        assert_eq!(lines.next_line().await.unwrap_err(), error);
    }

    #[tokio::test]
    async fn interrupted_protocol_read_preserves_the_partial_frame() {
        use std::future::Future;
        use std::task::Poll;
        use tokio::io::AsyncWriteExt;

        let (mut writer, reader) = tokio::io::duplex(32);
        let mut lines = BoundedJsonLineReader::new(reader, 8).unwrap();
        writer.write_all(b"{\"a\":").await.unwrap();
        {
            let pending = lines.next_line();
            tokio::pin!(pending);
            std::future::poll_fn(|cx| {
                assert!(pending.as_mut().poll(cx).is_pending());
                Poll::Ready(())
            })
            .await;
        }
        writer.write_all(b"1}\n").await.unwrap();
        assert_eq!(
            lines.next_line().await.unwrap().as_deref(),
            Some("{\"a\":1}")
        );
    }

    #[test]
    fn bounded_json_line_writer_counts_the_frame_terminator() {
        let value = serde_json::json!({"a": 1});
        let bytes = serialize_bounded_json_line(&value, 8, "test frame").unwrap();
        assert_eq!(bytes, b"{\"a\":1}\n");
        let error = serialize_bounded_json_line(&value, 7, "test frame").unwrap_err();
        assert!(error.contains("exceeds declared ceiling of 7 bytes"));
    }

    #[test]
    fn interface_owned_executable_resolves_through_the_declared_source_owner() {
        let registry = tempfile::tempdir().unwrap();
        let interface_root = registry.path().join("interface");
        let current_owner = interface_root.join("world_task");
        let source_owner = interface_root.join("world_operator_chat");
        std::fs::create_dir_all(&current_owner).unwrap();
        let executable = source_owner.join("packages/bin/octopus-app-server-activation-life");
        std::fs::create_dir_all(executable.parent().unwrap()).unwrap();
        std::fs::write(&executable, b"life").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        std::fs::write(
            source_owner.join("interface.json"),
            serde_json::to_vec(&serde_json::json!({
                "id": "world_wrong_owner",
                "interface_type": "world",
                "role": "service",
                "direction": "bidirectional",
                "source_names": ["operator"],
                "interface_driver_ref": "operator_driver"
            }))
            .unwrap(),
        )
        .unwrap();

        let error = resolve_executable_base(
            "interface://world_operator_chat/packages/bin/octopus-app-server-activation-life",
            &current_owner,
            registry.path(),
        )
        .unwrap_err();
        assert!(error.contains("instead of folder id 'world_operator_chat'"));
        std::fs::write(
            source_owner.join("interface.json"),
            serde_json::to_vec(&serde_json::json!({
                "id": "world_operator_chat",
                "interface_type": "world",
                "role": "service",
                "direction": "bidirectional",
                "source_names": ["operator"],
                "interface_driver_ref": "operator_driver"
            }))
            .unwrap(),
        )
        .unwrap();

        let (program, base) = resolve_executable_base(
            "interface://world_operator_chat/packages/bin/octopus-app-server-activation-life",
            &current_owner,
            registry.path(),
        )
        .unwrap();

        assert_eq!(program, "packages/bin/octopus-app-server-activation-life");
        assert_eq!(base, std::fs::canonicalize(source_owner).unwrap());
        assert!(
            resolve_executable_base(
                "interface://../world_operator_chat/packages/bin/life",
                &current_owner,
                registry.path(),
            )
            .unwrap_err()
            .contains("interface-owned executable is invalid")
        );
        std::fs::remove_file(&executable).unwrap();
        let error = resolve_executable_base(
            "interface://world_operator_chat/packages/bin/octopus-app-server-activation-life",
            &current_owner,
            registry.path(),
        )
        .unwrap_err();
        assert!(error.contains("imported interface executable"));
    }

    #[tokio::test]
    async fn imported_life_fingerprint_tracks_owner_descriptor_executable_and_build_receipt() {
        let dir = tempfile::tempdir().unwrap();
        let registry = dir.path().join("registry");
        let importer = registry.join("interface/world_importer");
        let source = registry.join("interface/world_source");
        let source_bin = source.join("packages/imported-life/bin/life");
        let receipt = source
            .join("packages/imported-life")
            .join(IMPORTED_EXECUTABLE_BUILD_RECEIPT_FILE);
        std::fs::create_dir_all(&importer).unwrap();
        std::fs::create_dir_all(source_bin.parent().unwrap()).unwrap();
        let write_source = |names: &[&str]| {
            std::fs::write(
                source.join("interface.json"),
                serde_json::to_vec(&serde_json::json!({
                    "id": "world_source",
                    "interface_type": "world",
                    "role": "service",
                    "direction": "bidirectional",
                    "source_names": names,
                    "interface_driver_ref": "source_driver"
                }))
                .unwrap(),
            )
            .unwrap();
        };
        write_source(&["source"]);
        std::fs::write(&source_bin, b"alpha").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&source_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let write_receipt = |digest: &str| {
            let executable_bytes = std::fs::read(&source_bin).unwrap();
            std::fs::write(
                &receipt,
                serde_json::to_vec(&serde_json::json!({
                    "schema_version": 1,
                    "executable": "bin/life",
                    "executable_sha256": sha256_hex(&executable_bytes),
                    "executable_bytes": executable_bytes.len(),
                    "inputs": {"revision": digest}
                }))
                .unwrap(),
            )
            .unwrap();
        };
        std::fs::write(
            importer.join("interface.json"),
            serde_json::to_vec(&serde_json::json!({
                "id": "world_importer",
                "interface_type": "world",
                "role": "service",
                "direction": "bidirectional",
                "source_names": ["importer"],
                "interface_driver_ref": "importer_driver"
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(
            importer.join("life.json"),
            serde_json::to_vec(&serde_json::json!({
                "processes": [{
                    "bin": "interface://world_source/packages/imported-life/bin/life",
                    "io_limits": test_host_io_limits(),
                    "authority": ProcessAuthoritySpec::default(),
                    "read_handles": []
                }]
            }))
            .unwrap(),
        )
        .unwrap();

        {
            std::fs::write(&source_bin, vec![0x5a; 8 * 1024 * 1024]).unwrap();
            write_receipt("shared-import");
            let descriptor: serde_json::Value = serde_json::from_slice(
                &std::fs::read(importer.join("interface.json")).unwrap(),
            ).unwrap();
            let life = std::fs::read(importer.join("life.json")).unwrap();
            let ids = (0..32).map(|index| InterfaceId::new(format!("world_importer_{index}")))
                .collect::<Vec<_>>();
            for id in &ids {
                let folder = registry.join("interface").join(id.as_str());
                std::fs::create_dir_all(&folder).unwrap();
                let mut own_descriptor = descriptor.clone();
                own_descriptor["id"] = serde_json::json!(id.as_str());
                std::fs::write(folder.join("interface.json"), serde_json::to_vec(&own_descriptor).unwrap()).unwrap();
                std::fs::write(folder.join("life.json"), &life).unwrap();
            }
            std::thread::sleep(std::time::Duration::from_millis(1100));
            let (arrivals, _) = tokio::sync::mpsc::channel(1);
            let (emissions, _) = tokio::sync::mpsc::channel(1);
            let mut reconciler = crate::InterfaceActivationReconciler::new(
                registry.clone(), dir.path().into(), arrivals, emissions,
                CancellationToken::new(), dir.path().into(), None,
            );
            let mut verification = ImportedExecutableVerification::default();
            let started = std::time::Instant::now();
            let resolved = ids.iter().map(|id| {
                reconciler.resolve_interface_life(id, &mut verification).unwrap().unwrap()
            }).collect::<Vec<_>>();
            eprintln!("cold shared import: {} lives, 8 MiB executable, {:?}", ids.len(), started.elapsed());
            for (id, cached) in ids.iter().zip(&resolved) {
                let uncached = resolve_spawn_life_config(&registry, id).unwrap().unwrap();
                assert_eq!(cached.fingerprint, uncached.fingerprint);
            }
            let modified = std::fs::metadata(&source_bin).unwrap().modified().unwrap();
            std::fs::write(&source_bin, vec![0xa5; 8 * 1024 * 1024]).unwrap();
            std::fs::File::options().write(true).open(&source_bin).unwrap().set_modified(modified).unwrap();
            let error = reconciler.resolve_interface_life(&ids[0], &mut verification).unwrap_err();
            assert!(error.contains("SHA-256 does not match executable"));
            std::fs::write(&source_bin, b"alpha").unwrap();
            std::fs::remove_file(&receipt).unwrap();
        }

        let snapshot = || {
            let resolved =
                resolve_spawn_life_config(&registry, &InterfaceId::new("world_importer"))
                    .unwrap()
                    .unwrap();
            let source = resolved_spawn_life_source_fingerprint(
                &registry,
                &InterfaceId::new("world_importer"),
                &resolved,
                &mut ImportedExecutableVerification::default(),
            )
            .unwrap();
            (resolved.fingerprint, source)
        };
        let first = snapshot();

        write_source(&["source", "changed"]);
        let descriptor_changed = snapshot();
        assert_ne!(first, descriptor_changed);

        std::fs::write(&source_bin, b"beta-longer").unwrap();
        let executable_changed = snapshot();
        assert_ne!(descriptor_changed, executable_changed);

        write_receipt("beta");
        let receipt_added = snapshot();
        assert_ne!(executable_changed, receipt_added);

        write_receipt("gamma");
        let receipt_changed = snapshot();
        assert_ne!(receipt_added, receipt_changed);

        let (arrivals, _) = tokio::sync::mpsc::channel(1);
        let (emissions, _) = tokio::sync::mpsc::channel(1);
        let mut reconciler = crate::InterfaceActivationReconciler::new(
            registry.clone(),
            dir.path().into(),
            arrivals,
            emissions,
            CancellationToken::new(),
            dir.path().into(),
            None,
        );
        let mut verification = ImportedExecutableVerification::default();
        let id = InterfaceId::new("world_importer");
        assert!(
            reconciler
                .resolve_interface_life(&id, &mut verification)
                .unwrap()
                .is_some()
        );
        verification.finish_pass();
        #[cfg(unix)]
        assert_eq!(verification.digests.len(), 1);
        verification.finish_pass();
        #[cfg(unix)]
        assert!(verification.digests.is_empty());
        std::fs::write(&receipt, b"[]").unwrap();
        let error =
            resolve_spawn_life_config(&registry, &InterfaceId::new("world_importer")).unwrap_err();
        assert!(error.contains("build receipt") && error.contains("malformed"));
        let life = importer.join("life.json");
        let mut replacement: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&life).unwrap()).unwrap();
        let replacement_bin = source.join("packages/other/bin/life");
        std::fs::create_dir_all(replacement_bin.parent().unwrap()).unwrap();
        std::fs::copy(&source_bin, &replacement_bin).unwrap();
        replacement["processes"][0]["bin"] =
            serde_json::json!("interface://world_source/packages/other/bin/life");
        std::fs::write(&life, serde_json::to_vec(&replacement).unwrap()).unwrap();
        let repaired = reconciler
            .resolve_interface_life(&id, &mut verification)
            .unwrap()
            .unwrap();
        assert_eq!(
            repaired.config.processes[0].bin,
            "interface://world_source/packages/other/bin/life"
        );
        std::fs::write(&life, b"[]").unwrap();
        assert!(
            reconciler
                .resolve_interface_life(&id, &mut verification)
                .is_err()
        );
        assert!(!reconciler.resolved_lives.contains_key(&id));
        reconciler.durable_root = Some(dir.path().join("ledger"));
        reconciler.root_cancel.cancel();
        assert_eq!(
            reconciler.reconcile_interface_lives(None).await.unwrap_err(),
            "interface lifecycle reconciliation cancelled"
        );
        assert!(reconciler.lifted.is_empty());
    }

    #[test]
    #[cfg(unix)]
    fn imported_executable_receipt_rechecks_unsettled_observations() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("program");
        std::fs::write(&path, b"alpha").unwrap();
        let mut verification = ImportedExecutableVerification::default();
        let before = std::fs::metadata(&path).unwrap();
        let first = verification.digest(&path, &before).unwrap();
        assert!(!verification.digests[&path].settled);
        std::fs::write(&path, b"omega").unwrap();
        let after = std::fs::metadata(&path).unwrap();
        verification.digests.get_mut(&path).unwrap().stamp = executable_file_stamp(&after);
        let second = verification.digest(&path, &after).unwrap();
        assert_ne!(first.sha256, second.sha256);
        assert_eq!(second.sha256, sha256_hex(b"omega"));
        assert!(!FileStamp::of(&after).is_settled(SystemTime::UNIX_EPOCH));
        assert!(FileStamp::of(&after).is_settled(SystemTime::now() + std::time::Duration::from_secs(2)));
        assert!(!verification.digests[&path].settled);
    }

    #[test]
    fn imported_executable_receipt_rejects_same_size_binary_replacement() {
        let dir = tempfile::tempdir().unwrap();
        let registry = dir.path().join("registry");
        let source = registry.join("interface/world_source");
        let executable = source.join("packages/imported-life/bin/life");
        let receipt = source
            .join("packages/imported-life")
            .join(IMPORTED_EXECUTABLE_BUILD_RECEIPT_FILE);
        std::fs::create_dir_all(executable.parent().unwrap()).unwrap();
        std::fs::write(
            source.join("interface.json"),
            serde_json::to_vec(&serde_json::json!({
                "id": "world_source",
                "interface_type": "world",
                "role": "service",
                "direction": "bidirectional",
                "source_names": ["source"],
                "interface_driver_ref": "source_driver"
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(&executable, b"alpha").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        std::fs::write(
            &receipt,
            serde_json::to_vec(&serde_json::json!({
                "schema_version": 1,
                "executable": "bin/life",
                "executable_sha256": "8ed3f6ad685b959ead7022518e1af76cd816f8e8ec7ccdda1ed4018e8f2223f8",
                "executable_bytes": 5
            }))
            .unwrap(),
        )
        .unwrap();
        let mut verification = ImportedExecutableVerification::default();
        let mut resolve = || {
            let result = resolve_imported_executable_dependency(
                &registry,
                "interface://world_source/packages/imported-life/bin/life",
                Some(&mut verification),
            );
            verification.finish_pass();
            result
        };
        for _ in 0..2 {
            assert!(matches!(resolve(), Ok(Some(_))));
        }
        let owner = source.join("interface.json");
        let owner_bytes = std::fs::read(&owner).unwrap();
        std::fs::write(&owner, b"[]").unwrap();
        assert!(resolve().is_err());
        std::fs::write(&owner, owner_bytes).unwrap();
        assert!(matches!(resolve(), Ok(Some(_))));
        let modified = std::fs::metadata(&executable).unwrap().modified().unwrap();
        std::fs::write(&executable, b"omega").unwrap();
        std::fs::File::options()
            .write(true)
            .open(&executable)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        assert_eq!(std::fs::metadata(&executable).unwrap().len(), 5);
        let error = match resolve() {
            Err(error) => error,
            Ok(_) => panic!("stale receipt admitted a same-size executable replacement"),
        };
        assert!(error.contains("SHA-256 does not match executable"));
        std::fs::write(&executable, b"alpha").unwrap();
        assert!(matches!(resolve(), Ok(Some(_))));
        let receipt_bytes = std::fs::read(&receipt).unwrap();
        let mut wrong_receipt: serde_json::Value = serde_json::from_slice(&receipt_bytes).unwrap();
        wrong_receipt["executable_sha256"] = serde_json::json!("0".repeat(64));
        std::fs::write(&receipt, serde_json::to_vec(&wrong_receipt).unwrap()).unwrap();
        assert!(resolve().err().unwrap().contains("SHA-256 does not match"));
        std::fs::write(&receipt, b"[]").unwrap();
        assert!(resolve().err().unwrap().contains("malformed"));
        std::fs::remove_file(&receipt).unwrap();
        assert!(resolve().unwrap().unwrap().build_receipt_bytes.is_none());
        std::fs::write(&receipt, receipt_bytes).unwrap();
        assert!(matches!(resolve(), Ok(Some(_))));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o644)).unwrap();
            assert!(resolve().err().unwrap().contains("not executable"));
            std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
            let replacement = executable.with_extension("replacement");
            std::fs::write(&replacement, b"omega").unwrap();
            std::fs::set_permissions(&replacement, std::fs::Permissions::from_mode(0o755)).unwrap();
            std::fs::rename(&replacement, &executable).unwrap();
            assert!(resolve().err().unwrap().contains("SHA-256 does not match"));
            std::fs::remove_file(&executable).unwrap();
            std::os::unix::fs::symlink("absent", &executable).unwrap();
            assert!(resolve().err().unwrap().contains("not a regular file"));
        }
        std::fs::remove_file(&executable).unwrap();
        assert!(resolve().err().unwrap().contains("cannot be inspected"));
    }

    #[test]
    fn spawned_life_protocol_accepts_host_attested_system_emission_shape_only() {
        let retained = serde_json::json!({
            "kind": "retained_arrival",
            "request_id": 2,
            "delivery_id": "opaque original delivery",
            "artifact_manifest_path": "/tmp/emitted.artifact.json",
            "evidence": []
        });
        assert!(matches!(
            serde_json::from_value::<SpawnedLifeOutput>(retained.clone()).unwrap(),
            SpawnedLifeOutput::RetainedArrival { .. }
        ));
        let mut spoofed_scope = retained;
        spoofed_scope["delivery_scope_seq"] = serde_json::json!(7);
        assert!(serde_json::from_value::<SpawnedLifeOutput>(spoofed_scope).is_err());
        for identity in ["".to_string(), "é".repeat(129)] {
            assert!(validate_retained_delivery_id(&identity).is_err());
        }
        assert!(validate_retained_delivery_id(&"é".repeat(128)).is_ok());
        let reply = SpawnedLifeInput::RetainedDelivery {
            request_id: 2,
            delivery: Ok(octopus_ledger::ArtifactDelivery::Pending { scope_seq: 7 }),
        };
        let bytes = serialize_bounded_json_line(&reply, 1024, "retained response").unwrap();
        assert!(matches!(
            serde_json::from_slice::<SpawnedLifeInput>(&bytes).unwrap(),
            SpawnedLifeInput::RetainedDelivery {
                request_id: 2,
                delivery: Ok(octopus_ledger::ArtifactDelivery::Pending { scope_seq: 7 })
            }
        ));
        let reply = SpawnedLifeInput::RetainedDelivery { request_id: 2, delivery: Err("scope corruption".into()) };
        let bytes = serialize_bounded_json_line(&reply, 1024, "retained response").unwrap();
        assert!(matches!(serde_json::from_slice::<SpawnedLifeInput>(&bytes).unwrap(),
            SpawnedLifeInput::RetainedDelivery { delivery: Err(error), .. } if error == "scope corruption"));

        let emission = serde_json::from_value::<SpawnedLifeOutput>(serde_json::json!({
            "kind": "system_emission",
            "request_id": 1,
            "artifact": {
                "carrier": "materialized",
                "artifact_manifest_path": "/tmp/emitted.artifact.json"
            },
            "source_movement_seq": 17,
            "to_interface": "system_worker_coder_max"
        }))
        .unwrap();
        assert!(matches!(emission, SpawnedLifeOutput::SystemEmission { .. }));

        let spoofed_source = serde_json::from_value::<SpawnedLifeOutput>(serde_json::json!({
            "kind": "system_emission",
            "request_id": 1,
            "artifact": {
                "carrier": "materialized",
                "artifact_manifest_path": "/tmp/emitted.artifact.json"
            },
            "from_interface": "system_spoofed",
            "source_movement_seq": 17,
            "to_interface": "system_worker_coder_max"
        }));
        assert!(spoofed_source.is_err());

        let spoofed_coordinates = serde_json::from_value::<SpawnedLifeOutput>(serde_json::json!({
            "kind": "system_emission",
            "request_id": 1,
            "artifact": {
                "carrier": "materialized",
                "artifact_manifest_path": "/tmp/emitted.artifact.json"
            },
            "source_movement_seq": 17,
            "emitter_run": "run_spoofed",
            "emitter_checkpoint": "checkpoint_spoofed",
            "to_interface": "system_worker_coder_max"
        }));
        assert!(spoofed_coordinates.is_err());

        let raw_envelope = serde_json::from_value::<SpawnedLifeOutput>(serde_json::json!({
            "kind": "tool_process_invocation",
            "request_id": 2,
            "tool": "file.write",
            "arguments": {"path": "/tmp/spoofed"},
            "source_movement_seq": 9,
            "envelope": {"metadata": {"runtime": {"run": "run_spoofed"}}}
        }));
        assert!(raw_envelope.is_err());
    }

    #[tokio::test]
    async fn stderr_ceiling_is_an_enforced_failure() {
        use tokio::io::AsyncWriteExt;

        let (mut writer, reader) = tokio::io::duplex(64);
        writer.write_all(&[b'x'; 33]).await.unwrap();
        writer.shutdown().await.unwrap();
        let error = drain_bounded_stderr(
            reader,
            32,
            InterfaceId::new("system_test"),
            "test_process",
            None,
        )
        .await
        .unwrap_err();
        assert!(error.contains("exceeded declared ceiling of 32 bytes"));
        assert!(!error.contains("xxx"));
    }

    #[test]
    fn stderr_captures_keep_only_the_newest_incarnations() {
        let dir = tempfile::tempdir().unwrap();
        for index in 0..20u64 {
            let started_at = 1_794_000_000_000_000_000u128 + u128::from(index) * 1_000;
            std::fs::write(dir.path().join(format!("interface-life.stderr.{started_at}.{}.{index}.log", 900 - index)), b"crash").unwrap();
        }
        std::fs::write(dir.path().join("interface-life.stderr.existing.log"), b"other").unwrap();
        retire_stderr_captures(dir.path(), 15).unwrap();
        let mut kept = std::fs::read_dir(dir.path()).unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap()).collect::<Vec<_>>();
        kept.sort();
        assert_eq!(kept.len(), 16);
        assert!(kept.contains(&"interface-life.stderr.existing.log".to_string()));
        assert!(kept.iter().all(|name| !name.ends_with(".0.log") && !name.ends_with(".4.log")));
        assert!(kept.iter().any(|name| name.ends_with(".5.log")) && kept.iter().any(|name| name.ends_with(".19.log")));
    }

    #[tokio::test]
    async fn private_stderr_capture_never_overwrites_prior_incarnation() {
        use tokio::io::AsyncWriteExt;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("interface-life.stderr.existing.log");
        std::fs::write(&path, b"prior crash").unwrap();
        let (mut writer, reader) = tokio::io::duplex(64);
        writer.write_all(b"new crash").await.unwrap();
        writer.shutdown().await.unwrap();

        let error = drain_bounded_stderr(
            reader,
            64,
            InterfaceId::new("system_test"),
            "test_process",
            Some(path.clone()),
        )
        .await
        .unwrap_err();

        assert!(error.contains("cannot be opened"));
        assert_eq!(std::fs::read(path).unwrap(), b"prior crash");
    }

    #[tokio::test]
    async fn missing_required_env_fails_single_and_multi_process_life_before_spawn() {
        let missing_name = format!(
            "OCTOPUS_REQUIRED_ENV_TEST_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        assert!(std::env::var_os(&missing_name).is_none());
        let missing = SpawnLifeCommand {
            bin: "/usr/bin/true".to_string(),
            io_limits: test_host_io_limits(),
            doctor: None,
            private_var_directories: BTreeSet::new(),
            args: Vec::new(),
            required_files: BTreeSet::new(),
            env: BTreeMap::new(),
            inherit_env: BTreeSet::new(),
            required_env: BTreeSet::from([missing_name.clone()]),
            inherit_env_from_interface: BTreeSet::new(),
            authority: ProcessAuthoritySpec::default(),
            coordinate_root_slots: BTreeSet::new(),
            read_handles: BTreeSet::new(),
        };
        let available = SpawnLifeCommand {
            required_env: BTreeSet::new(),
            ..missing.clone()
        };
        let root = tempfile::tempdir().unwrap();
        for interface in ["world_required_env_single", "world_required_env_multi"] {
            let interface_dir = root.path().join("registry/interface").join(interface);
            std::fs::create_dir_all(&interface_dir).unwrap();
            std::fs::write(
                interface_dir.join("interface.json"),
                serde_json::json!({
                    "id": interface,
                    "interface_type": "world",
                    "role": "service",
                    "direction": "bidirectional",
                    "source_names": [interface],
                    "interface_driver_ref": "test_driver"
                })
                .to_string(),
            )
            .unwrap();
        }
        let single = spawn_process_life(
            ctx(root.path(), "world_required_env_single"),
            SpawnLifeConfig {
                private_environment_root_slot: None,
                processes: vec![missing.clone()],
            },
        )
        .await
        .unwrap_err();
        assert!(single.contains(&missing_name));
        let multi = spawn_process_life(
            ctx(root.path(), "world_required_env_multi"),
            SpawnLifeConfig {
                private_environment_root_slot: None,
                processes: vec![available, missing],
            },
        )
        .await
        .unwrap_err();
        assert!(multi.contains(&missing_name));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn life_ownership_covers_process_readiness_cancellation_and_failed_readiness() {
        for (lose_readiness, sandbox_mode) in [
            (false, "disabled"), (true, "disabled"),
            #[cfg(target_os = "macos")]
            (false, "enforced"),
            #[cfg(target_os = "macos")]
            (true, "enforced"),
        ] {
            let root = tempfile::tempdir().unwrap();
            let interface = InterfaceId::new("world_owned_process");
            let mut context = ctx(root.path(), interface.as_str());
            std::fs::create_dir_all(&context.interface_dir).unwrap();
            std::fs::write(context.interface_dir.join("interface.json"), serde_json::json!({
                "id": interface, "interface_type": "world", "role": "service",
                "direction": "bidirectional", "source_names": ["test"],
                "interface_driver_ref": "test_driver"
            }).to_string()).unwrap();
            context.root_slots.insert(crate::INTERFACE_LIFE_INSTALL_ROOT_SLOT.into(), root.path().to_path_buf());
            let private_root = context.var_dir.parent().unwrap().to_path_buf();
            let cancel = context.cancel.clone();
            let (context, ready) = context.with_readiness_channel();
            let mut ready = Some(ready);
            let guard = crate::InterfaceLifeOwnership::try_acquire(&private_root, &interface).unwrap().unwrap();
            let config: SpawnLifeConfig = serde_json::from_value(serde_json::json!({
                "processes": [{
                    "bin": "/bin/sh", "args": ["-c", "/bin/sleep 60 & printf '{\"kind\":\"ready\"}\\n'; wait"],
                    "io_limits": test_host_io_limits(),
                    "read_handles": [],
                    "authority": {
                        "sandbox_mode": sandbox_mode, "read_root_slots": [], "write_root_slots": [],
                        "executable_root_slots": [], "read_paths": [], "write_paths": [],
                        "executable_paths": ["/bin/sh", "/bin/sleep"], "executable_commands": [],
                        "read_env_paths": [], "write_env_paths": [], "executable_env_paths": [],
                        "allow_network": false, "allow_local_ipc": false
                    }
                }]
            })).unwrap();
            let handle = tokio::spawn(spawn_process_life(context, config));
            tokio::time::sleep(std::time::Duration::from_millis(40)).await;
            assert!(!handle.is_finished());
            assert!(matches!(ready.as_mut().unwrap().try_recv(), Err(tokio::sync::oneshot::error::TryRecvError::Empty)));
            if lose_readiness { drop(ready.take()); }
            drop(guard);
            if !lose_readiness {
                tokio::time::timeout(std::time::Duration::from_secs(3), ready.take().unwrap()).await.unwrap().unwrap().unwrap();
                assert!(crate::InterfaceLifeOwnership::try_acquire(&private_root, &interface).unwrap().is_none());
                cancel.cancel();
            }
            let result = tokio::time::timeout(std::time::Duration::from_secs(3), handle).await.unwrap().unwrap();
            assert_eq!(result.is_err(), lose_readiness);
            assert!(crate::InterfaceLifeOwnership::try_acquire(&private_root, &interface).unwrap().is_some());
        }
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn pending_ledger_wake_preserves_sleep_when_a_process_closes_stdin() {
        let root = tempfile::tempdir().unwrap();
        let mut context = ctx(root.path(), "world_sleeping_reader");
        std::fs::create_dir_all(&context.interface_dir).unwrap();
        std::fs::create_dir_all(root.path().join("durable/metadata")).unwrap();
        std::fs::write(&context.movements_path, b"").unwrap();
        context.descriptor_snapshot = Some(serde_json::from_value(serde_json::json!({
            "id": context.interface, "interface_type": "world", "role": "service",
            "direction": "bidirectional", "source_names": ["test"],
            "interface_driver_ref": "test_driver"
        })).unwrap());
        context.root_slots.insert(crate::INTERFACE_LIFE_INSTALL_ROOT_SLOT.into(), root.path().into());
        let (context, ready) = context.with_readiness_channel();
        let asleep = context.asleep.clone();
        let script = r#"exec 0<&-
printf '%s\n' '{"kind":"ready"}' '{"kind":"wait_for_ledger"}'
/bin/sleep 0.1
printf '%s\n' '{"kind":"asleep","through_seq":0}'"#;
        let command = serde_json::from_value(serde_json::json!({
            "bin": "/bin/sh", "args": ["-c", script], "read_handles": ["ledger"],
            "io_limits": test_host_io_limits(),
            "authority": {
                "sandbox_mode": "disabled", "read_root_slots": [], "write_root_slots": [],
                "executable_root_slots": [], "read_paths": [], "write_paths": [],
                "executable_paths": ["/bin/sh", "/bin/sleep"], "executable_commands": [],
                "read_env_paths": [], "write_env_paths": [], "executable_env_paths": [],
                "allow_network": false, "allow_local_ipc": false
            }
        })).unwrap();
        spawn_process_command_life(context, command, Arc::default(), None).await.unwrap();
        ready.await.unwrap().unwrap();
        assert_eq!(asleep.declared().unwrap().through_seq, Some(0));
    }

    #[tokio::test]
    async fn bounded_json_line_reader_refuses_short_unterminated_frame() {
        use tokio::io::AsyncWriteExt;

        let (mut writer, reader) = tokio::io::duplex(64);
        writer.write_all(br#"{"ok":true}"#).await.unwrap();
        writer.shutdown().await.unwrap();
        let mut lines = BoundedJsonLineReader::new(reader, 64).unwrap();
        let error = lines.next_line().await.unwrap_err();
        assert!(error.contains("unterminated frame"));
    }

    #[cfg(unix)]
    #[test]
    fn spawned_artifact_capture_refuses_absolute_and_symlink_payload_escape() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("output");
        std::fs::create_dir_all(&root).unwrap();
        let outside = dir.path().join("outside.payload");
        std::fs::write(&outside, b"outside").unwrap();
        let absolute_manifest = root.join("absolute.artifact.json");
        std::fs::write(
            &absolute_manifest,
            serde_json::to_vec(&InterfaceArtifactManifest {
                label: "interface.output".to_string(),
                payload_path: outside.clone(),
                payload_content_hash: None,
            })
            .unwrap(),
        )
        .unwrap();
        assert!(
            capture_spawned_artifact(
                &absolute_manifest,
                std::slice::from_ref(&root),
                output_limits()
            )
            .is_err()
        );

        let opaque_payload = serde_json::to_vec(&serde_json::json!({
            "payload_path": outside,
            "arbitrary_interface_field": {"value": 7}
        }))
        .unwrap();
        let opaque_payload_path = root.join("opaque.payload");
        let opaque_manifest = root.join("opaque.artifact.json");
        write_manifest(
            &opaque_manifest,
            "interface.output",
            &opaque_payload_path,
            &opaque_payload,
        );
        let opaque = capture_spawned_artifact(
            &opaque_manifest,
            std::slice::from_ref(&root),
            output_limits(),
        )
        .unwrap();
        assert_eq!(opaque.read_payload_bytes().unwrap(), opaque_payload);

        let valid_payload = root.join("valid.payload");
        let valid_manifest = root.join("valid.artifact.json");
        write_manifest(
            &valid_manifest,
            "interface.output",
            &valid_payload,
            b"inside",
        );
        let manifest_link = root.join("manifest-link.artifact.json");
        symlink(&valid_manifest, &manifest_link).unwrap();
        assert!(
            capture_spawned_artifact(&manifest_link, std::slice::from_ref(&root), output_limits())
                .is_err()
        );

        let linked = root.join("linked.payload");
        symlink(&outside, &linked).unwrap();
        let linked_manifest = root.join("linked.artifact.json");
        std::fs::write(
            &linked_manifest,
            serde_json::to_vec(&InterfaceArtifactManifest {
                label: "interface.output".to_string(),
                payload_path: linked,
                payload_content_hash: None,
            })
            .unwrap(),
        )
        .unwrap();
        assert!(capture_spawned_artifact(&linked_manifest, &[root], output_limits()).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn spawned_artifact_capture_pins_bytes_before_foreign_paths_change() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("output");
        std::fs::create_dir_all(&root).unwrap();
        let payload = root.join("result.payload");
        let manifest = root.join("result.artifact.json");
        write_manifest(&manifest, "interface.output", &payload, b"first");

        let captured =
            capture_spawned_artifact(&manifest, std::slice::from_ref(&root), output_limits())
                .unwrap();
        write_manifest(&manifest, "interface.changed", &payload, b"second");

        assert_eq!(captured.read_manifest().unwrap().label, "interface.output");
        assert_eq!(captured.read_payload_bytes().unwrap(), b"first");
        let loaded = captured.load_into_blob(&mut InMemoryBlobs::new()).unwrap();
        assert_eq!(loaded.manifest.label, "interface.output");
        assert_eq!(loaded.payload_bytes, b"first");
    }

    #[cfg(unix)]
    #[test]
    fn spawned_artifact_capture_refuses_payload_swapped_after_manifest_read() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("output");
        std::fs::create_dir_all(&root).unwrap();
        let payload = root.join("result.payload");
        let manifest = root.join("result.artifact.json");
        let outside = dir.path().join("outside.payload");
        std::fs::write(&outside, b"outside").unwrap();
        write_manifest(&manifest, "interface.output", &payload, b"inside");
        let mut reads = 0;
        let result = capture_spawned_artifact_with(
            &manifest,
            std::slice::from_ref(&root),
            output_limits(),
            |path, roots, maximum_bytes| {
                let bytes = read_regular_file_beneath(path, roots, maximum_bytes)?;
                reads += 1;
                if reads == 1 {
                    std::fs::remove_file(&payload).unwrap();
                    symlink(&outside, &payload).unwrap();
                }
                Ok(bytes)
            },
        );
        assert!(result.is_err());
    }

    #[cfg(unix)]
    #[test]
    fn spawned_artifact_capture_enforces_declared_manifest_and_payload_ceilings() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("output");
        std::fs::create_dir_all(&root).unwrap();
        let payload = root.join("result.payload");
        let manifest = root.join("result.artifact.json");
        write_manifest(&manifest, "interface.output", &payload, b"payload");
        assert!(
            capture_spawned_artifact(
                &manifest,
                std::slice::from_ref(&root),
                InterfaceHostIoLimits {
                    max_control_frame_bytes: 64 * 1024,
                    max_stderr_bytes: 64 * 1024,
                    max_manifest_bytes: 1,
                    max_payload_bytes: 1024,
                }
            )
            .is_err()
        );
        assert!(
            capture_spawned_artifact(
                &manifest,
                std::slice::from_ref(&root),
                InterfaceHostIoLimits {
                    max_control_frame_bytes: 64 * 1024,
                    max_stderr_bytes: 64 * 1024,
                    max_manifest_bytes: 64 * 1024,
                    max_payload_bytes: 1,
                }
            )
            .is_err()
        );
    }

    #[test]
    fn mentioned_interfaces_fold_from_live_run_records() {
        let dir = tempfile::tempdir().unwrap();
        let runs = dir.path().join("runs");
        std::fs::create_dir_all(&runs).unwrap();
        let bytes = serde_json::to_vec(&serde_json::json!({
            "id": "run_a",
            "ee": "ee_test",
            "worker": "system_worker_test",
            "trace": "trace:run_a",
            "status": "running",
            "interface_state": {},
            "checkpoints": [{
                "id": "c1",
                "run": "run_a",
                "trace": "trace:run_a:c1",
                "epoch": 0,
                "interface_binding": octopus_policy::AuthoredInterfaceBinding::all(InterfaceId::new("world_operator_chat")),
                "outbound_interface_bindings": [octopus_policy::AuthoredInterfaceBinding::all(InterfaceId::new("world_provider_codex"))]
            }],
            "active_checkpoints": ["c1"]
        }))
        .unwrap();
        std::fs::write(runs.join("run_a.json"), bytes).unwrap();
        std::fs::write(runs.join("run_broken.json"), b"{ this is not json").unwrap();

        let mentioned = interfaces_mentioned_in_live_runs(&runs).unwrap();
        assert!(mentioned.contains(&InterfaceId::new("world_operator_chat")));
        assert!(mentioned.contains(&InterfaceId::new("world_provider_codex")));
        assert_eq!(
            mentioned.len(),
            2,
            "a malformed sibling run record is skipped, never fail-closing the live scan"
        );
    }

    fn write_test_life(path: &Path) {
        std::fs::write(
            path,
            serde_json::to_vec(&serde_json::json!({
                "processes": [{
                    "bin": "/bin/true",
                "io_limits": {
                    "max_control_frame_bytes": 1048576,
                    "max_stderr_bytes": 262144,
                    "max_manifest_bytes": 1048576,
                    "max_payload_bytes": 268435456
                },
                    "args": [],
                    "authority": {
                        "read_root_slots": [],
                        "write_root_slots": [],
                        "executable_root_slots": [],
                        "read_paths": [],
                        "write_paths": [],
                        "executable_paths": ["/bin/true"],
                        "executable_commands": [],
                        "read_env_paths": [],
                        "write_env_paths": [],
                        "executable_env_paths": [],
                        "allow_network": false,
                        "allow_local_ipc": false
                    },
                    "read_handles": []
                }]
            }))
            .unwrap(),
        )
        .unwrap();
    }

    #[test]
    fn executable_life_requires_a_declared_driver_identity() {
        let dir = tempfile::tempdir().unwrap();
        let registry = dir.path().join("registry");
        let interface = registry.join("interface").join("world_test");
        std::fs::create_dir_all(&interface).unwrap();
        std::fs::write(
            interface.join("interface.json"),
            serde_json::to_vec(&serde_json::json!({
                "id": "world_test",
                "interface_type": "world",
                "role": "service",
                "direction": "bidirectional",
                "source_names": ["test"]
            }))
            .unwrap(),
        )
        .unwrap();
        write_test_life(&interface.join("life.json"));

        let error =
            resolve_spawn_life_config(&registry, &InterfaceId::new("world_test")).unwrap_err();
        assert!(error.contains("resolves no interface_driver_ref"));
    }

    #[test]
    fn exact_interface_life_fingerprint_tracks_its_own_descriptor() {
        let dir = tempfile::tempdir().unwrap();
        let registry = dir.path().join("registry");
        let instance = registry.join("interface").join("world_instance");
        std::fs::create_dir_all(&instance).unwrap();
        let write_instance = |profile: &str| {
            std::fs::write(
                instance.join("interface.json"),
                serde_json::to_vec(&serde_json::json!({
                    "id": "world_instance",
                    "interface_type": "world",
                    "role": "service",
                    "direction": "bidirectional",
                    "source_names": ["instance"],
                    "interface_driver_ref": "exact_driver",
                    "interface_driver_config": {
                        "private_config": {"profile": profile}
                    }
                }))
                .unwrap(),
            )
            .unwrap();
        };
        write_instance("alpha");
        write_test_life(&instance.join("life.json"));

        let first = resolve_spawn_life_config(&registry, &InterfaceId::new("world_instance"))
            .unwrap()
            .unwrap();
        assert_eq!(first.interface_descriptor.id.as_str(), "world_instance");
        assert_eq!(
            first.interface_descriptor.interface_driver_ref,
            "exact_driver"
        );
        assert_eq!(
            first
                .interface_descriptor
                .interface_driver_config
                .as_ref()
                .unwrap()
                .private_config["profile"],
            "alpha"
        );

        write_instance("beta");
        let second = resolve_spawn_life_config(&registry, &InterfaceId::new("world_instance"))
            .unwrap()
            .unwrap();
        assert_ne!(first.fingerprint, second.fingerprint);
        assert_eq!(
            second
                .interface_descriptor
                .interface_driver_config
                .as_ref()
                .unwrap()
                .private_config["profile"],
            "beta"
        );
    }

    #[cfg(unix)]
    #[test]
    fn own_life_fingerprint_tracks_executable_and_readable_owner_script_revisions() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let root = tempfile::tempdir().unwrap();
        let registry = root.path().join("registry");
        let owner = registry.join("interface/world_authored");
        let executable = owner.join("packages/life");
        let script = owner.join("packages/script.py");
        std::fs::create_dir_all(executable.parent().unwrap()).unwrap();
        std::fs::write(owner.join("interface.json"), serde_json::to_vec(&serde_json::json!({
            "id":"world_authored", "interface_type":"world", "role":"service", "direction":"bidirectional",
            "source_names":["authored"], "interface_driver_ref":"authored"
        })).unwrap()).unwrap();
        write_test_life(&owner.join("life.json"));
        let mut life: serde_json::Value = serde_json::from_slice(&std::fs::read(owner.join("life.json")).unwrap()).unwrap();
        life["processes"][0]["bin"] = serde_json::json!("owner://packages/life");
        life["processes"][0]["args"] = serde_json::json!(["owner://packages/script.py"]);
        life["processes"][0]["required_files"] = serde_json::json!(["owner://packages/script.py"]);
        std::fs::write(owner.join("life.json"), serde_json::to_vec(&life).unwrap()).unwrap();
        std::fs::write(&executable, "#!/bin/sh\nexit 0\n").unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(&script, "print('alpha')").unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o644)).unwrap();
        let interface = InterfaceId::new("world_authored");
        let first = resolve_spawn_life_config(&registry, &interface).unwrap().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(1100));
        let settled = resolve_spawn_life_config(&registry, &interface).unwrap().unwrap();
        assert_eq!(first.fingerprint, settled.fingerprint,
            "an unchanged executable must not restart when its cache observation settles");
        let source = |resolved: &ResolvedSpawnLifeConfig| resolved_spawn_life_source_fingerprint(&registry, &interface, resolved,
            &mut ImportedExecutableVerification::default()).unwrap();
        let first_source = source(&first);
        std::fs::write(&executable, "#!/bin/sh\nexit 1\n").unwrap();
        let second = resolve_spawn_life_config(&registry, &interface).unwrap().unwrap();
        assert_ne!(first.fingerprint, second.fingerprint);
        assert_ne!(first_source, source(&second));
        std::fs::write(&script, "print('omega')").unwrap();
        let third = resolve_spawn_life_config(&registry, &interface).unwrap().unwrap();
        assert_ne!(second.fingerprint, third.fingerprint);
        std::fs::remove_file(&executable).unwrap();
        assert!(resolved_spawn_life_source_fingerprint(&registry, &interface, &third, &mut ImportedExecutableVerification::default()).is_err());
        symlink("/bin/true", &executable).unwrap();
        assert!(resolve_spawn_life_executable(&registry, &interface, root.path(), &third.config.processes[0]).is_err());
        std::fs::remove_file(&executable).unwrap();
        std::fs::write(&executable, "#!/bin/sh\nexit 0\n").unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
        let sibling = registry.join("interface/world_sibling");
        std::fs::rename(&owner, &sibling).unwrap();
        symlink(&sibling, &owner).unwrap();
        assert!(resolve_spawn_life_executable(&registry, &interface, root.path(), &third.config.processes[0]).is_err());
    }

    #[test]
    fn exact_interface_life_is_independent_of_unrelated_interfaces() {
        let dir = tempfile::tempdir().unwrap();
        let registry = dir.path().join("registry");
        let unrelated = registry.join("interface").join("world_unrelated");
        let instance = registry.join("interface").join("world_instance");
        std::fs::create_dir_all(&unrelated).unwrap();
        std::fs::create_dir_all(&instance).unwrap();
        std::fs::write(
            unrelated.join("interface.json"),
            serde_json::to_vec(&serde_json::json!({
                "id": "world_unrelated",
                "interface_type": "world",
                "role": "service",
                "direction": "bidirectional",
                "source_names": ["unrelated"],
                "interface_driver_ref": "unrelated_driver"
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(
            instance.join("interface.json"),
            serde_json::to_vec(&serde_json::json!({
                "id": "world_instance",
                "interface_type": "world",
                "role": "service",
                "direction": "bidirectional",
                "source_names": ["instance"],
                "interface_driver_ref": "exact_driver"
            }))
            .unwrap(),
        )
        .unwrap();
        let write_life = |path: &Path, allow_network: bool| {
            std::fs::write(
                path,
                serde_json::to_vec(&serde_json::json!({
                    "processes": [{
                        "bin": "/bin/true",
                        "io_limits": test_host_io_limits(),
                        "args": [],
                        "authority": {
                            "read_root_slots": [],
                            "write_root_slots": [],
                            "executable_root_slots": [],
                            "read_paths": [],
                            "write_paths": [],
                            "executable_paths": ["/bin/true"],
                            "executable_commands": [],
                            "read_env_paths": [],
                            "write_env_paths": [],
                            "executable_env_paths": [],
                            "allow_network": allow_network,
                            "allow_local_ipc": false
                        },
                        "read_handles": []
                    }]
                }))
                .unwrap(),
            )
            .unwrap();
        };
        write_life(&unrelated.join("life.json"), true);
        write_life(&instance.join("life.json"), false);

        let first = resolve_spawn_life_config(&registry, &InterfaceId::new("world_instance"))
            .unwrap()
            .unwrap();
        let first_source = resolved_spawn_life_source_fingerprint(
            &registry,
            &InterfaceId::new("world_instance"),
            &first,
            &mut ImportedExecutableVerification::default(),
        )
        .unwrap();
        assert!(!first.config.processes[0].authority.allow_network);

        std::fs::write(
            unrelated.join("interface.json"),
            serde_json::to_vec(&serde_json::json!({
                "id": "world_unrelated",
                "interface_type": "world",
                "role": "service",
                "direction": "bidirectional",
                "source_names": ["unrelated", "changed"],
                "interface_driver_ref": "unrelated_driver"
            }))
            .unwrap(),
        )
        .unwrap();
        write_life(&unrelated.join("life.json"), true);
        let second = resolve_spawn_life_config(&registry, &InterfaceId::new("world_instance"))
            .unwrap()
            .unwrap();
        let second_source = resolved_spawn_life_source_fingerprint(
            &registry,
            &InterfaceId::new("world_instance"),
            &second,
            &mut ImportedExecutableVerification::default(),
        )
        .unwrap();
        assert_eq!(first.fingerprint, second.fingerprint);
        assert_eq!(first_source, second_source);
    }

    #[test]
    fn exact_driver_config_is_used_for_life_environment_projection() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let registry = root.join("registry");
        let instance = registry.join("interface").join("world_instance");
        std::fs::create_dir_all(&instance).unwrap();
        std::fs::write(
            instance.join("interface.json"),
            serde_json::to_vec(&serde_json::json!({
                "id": "world_instance",
                "interface_type": "world",
                "role": "service",
                "direction": "bidirectional",
                "source_names": ["instance"],
                "interface_driver_ref": "exact_driver",
                "interface_driver_config": {
                    "private_config": {
                        "inherited_env_name": "PATH",
                        "inherited_env_names": ["PATH", "OCTOPUS_TEST_ENV_ABSENT"],
                        "invalid_env_names": ["PATH", 7]
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();
        write_test_life(&instance.join("life.json"));

        let context = ctx(root, "world_instance");
        let selected = interface_config_env(
            &context,
            &BTreeSet::from([
                "/interface_driver_config/private_config/inherited_env_name".to_string(),
                "/interface_driver_config/private_config/inherited_env_names".to_string(),
            ]),
            &BTreeMap::new(),
        )
        .unwrap();
        assert_eq!(selected.len(), 1);
        assert_eq!(selected[0].0, "PATH");
        assert_eq!(selected[0].1, std::env::var_os("PATH").unwrap());
        let error = interface_config_env(
            &context,
            &BTreeSet::from([
                "/interface_driver_config/private_config/invalid_env_names".to_string()
            ]),
            &BTreeMap::new(),
        )
        .unwrap_err();
        assert!(error.contains("array item 1 is not a string"));
    }

    #[test]
    fn life_fingerprint_tracks_declared_repository_file_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let registry = root.join("registry");
        let interface = registry.join("interface").join("world_scripted");
        std::fs::create_dir_all(&interface).unwrap();
        std::fs::write(
            interface.join("interface.json"),
            serde_json::to_vec(&serde_json::json!({
                "id": "world_scripted",
                "interface_type": "world",
                "role": "service",
                "direction": "bidirectional",
                "source_names": ["scripted"],
                "interface_driver_ref": "scripted_driver"
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(root.join("driver.py"), "print('alpha')\n").unwrap();
        std::fs::write(
            interface.join("life.json"),
            serde_json::to_vec(&serde_json::json!({
                "processes": [{
                    "bin": "/bin/true",
                "io_limits": {
                    "max_control_frame_bytes": 1048576,
                    "max_stderr_bytes": 262144,
                    "max_manifest_bytes": 1048576,
                    "max_payload_bytes": 268435456
                },
                    "args": [{"repository_file": "driver.py"}],
                    "authority": {
                        "read_root_slots": [],
                        "write_root_slots": [],
                        "executable_root_slots": [],
                        "read_paths": [],
                        "write_paths": [],
                        "executable_paths": ["/bin/true"],
                        "executable_commands": [],
                        "read_env_paths": [],
                        "write_env_paths": [],
                        "executable_env_paths": [],
                        "allow_network": false,
                        "allow_local_ipc": false
                    },
                    "read_handles": []
                }]
            }))
            .unwrap(),
        )
        .unwrap();

        let first = resolve_spawn_life_config(&registry, &InterfaceId::new("world_scripted"))
            .unwrap()
            .unwrap();
        std::fs::write(root.join("driver.py"), "print('beta')\n").unwrap();
        let second = resolve_spawn_life_config(&registry, &InterfaceId::new("world_scripted"))
            .unwrap()
            .unwrap();
        assert_ne!(first.fingerprint, second.fingerprint);
    }

    #[test]
    fn every_repository_life_resolves_to_one_executable_driver_identity() {
        let repository = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .and_then(Path::parent)
            .unwrap();
        let registry = repository.join("registry");
        let interface_root = registry.join("interface");
        for entry in std::fs::read_dir(&interface_root).unwrap() {
            let entry = entry.unwrap();
            if !entry.file_type().unwrap().is_dir()
                || !entry.path().join("interface.json").is_file()
            {
                continue;
            }
            let id = entry.file_name().into_string().unwrap();
            let resolved = validate_spawn_life_config(&registry, &InterfaceId::new(&id))
                .unwrap_or_else(|error| panic!("interface '{id}' life failed to resolve: {error}"));
            if let Some(resolved) = resolved {
                assert_eq!(resolved.interface_descriptor.id.as_str(), id);
                assert!(resolved.interface_descriptor.has_interface_driver());
                assert!(!resolved.config.processes.is_empty());
            }
        }
    }

    #[test]
    fn every_repository_life_local_ipc_socket_coordinate_slot_declares_write_authority() {
        let repository = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .and_then(Path::parent)
            .unwrap();
        let registry = repository.join("registry");
        let interface_root = registry.join("interface");
        let socket_slots = [
            crate::APP_SERVER_CONTROL_ROOT_SLOT,
            crate::INTERFACE_LOCAL_IPC_ROOT_SLOT,
        ];
        for entry in std::fs::read_dir(&interface_root).unwrap() {
            let entry = entry.unwrap();
            if !entry.file_type().unwrap().is_dir()
                || !entry.path().join("interface.json").is_file()
            {
                continue;
            }
            let id = entry.file_name().into_string().unwrap();
            let Some(resolved) = validate_spawn_life_config(&registry, &InterfaceId::new(&id))
                .unwrap_or_else(|error| panic!("interface '{id}' life failed to resolve: {error}"))
            else {
                continue;
            };
            for process in &resolved.config.processes {
                if !process.authority.allow_local_ipc {
                    continue;
                }
                for slot in socket_slots {
                    if process.coordinate_root_slots.contains(slot) {
                        assert!(
                            process.authority.write_root_slots.contains(slot),
                            "interface '{id}' process '{}' declares allow_local_ipc and coordinate_root_slots '{slot}' without write_root_slots '{slot}' (required by Linux AppArmor pathname socket mediation)",
                            process.bin
                        );
                    }
                }
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn every_repository_life_codex_auth_env_resolves_when_auth_file_is_absent() {
        let repository = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .and_then(Path::parent)
            .unwrap();
        let registry = repository.join("registry");
        let temp = tempfile::tempdir().unwrap();
        let temp_root = std::fs::canonicalize(temp.path()).unwrap();
        let run_records_root = temp_root.join("runs");
        let hand_in_root = temp_root.join("hand-in");
        let control_root = temp_root.join("control");
        let interface_root = temp_root.join("registry-interface");
        for dir in [&run_records_root, &hand_in_root, &control_root] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let codex_bin_dir = interface_root.join("world_provider_codex/packages/bin");
        std::fs::create_dir_all(&codex_bin_dir).unwrap();
        std::fs::write(codex_bin_dir.join("codex"), b"").unwrap();
        std::fs::write(codex_bin_dir.join("codex-code-mode-host"), b"").unwrap();

        let root_slots = BTreeMap::from([
            ("run_records_root".to_string(), run_records_root),
            ("interface_hand_in_root".to_string(), hand_in_root),
            ("app_server_control_root".to_string(), control_root),
            ("registry_interface_root".to_string(), interface_root),
        ]);
        let absent_auth = temp_root.join(".codex/auth.json");
        let absent_lock = temp_root.join(".codex/auth.lock");
        let work_root = tempfile::tempdir_in(&temp_root).unwrap();
        assert!(!absent_auth.exists());
        let environment = BTreeMap::from([
            (NEUTRAL_WORK_ROOT_ENV.to_string(), work_root.path().as_os_str().to_owned()),
            (
                "OCTOPUS_MACHINE_CODEX_AUTH_FILE".to_string(),
                absent_auth.as_os_str().to_os_string(),
            ),
            (
                "OCTOPUS_MACHINE_CODEX_AUTH_LOCK_FILE".to_string(),
                absent_lock.as_os_str().to_os_string(),
            ),
        ]);

        for id in [
            "world_provider_realtime",
            "world_provider_codex",
            "world_provider_chatgpt",
        ] {
            let resolved_life = validate_spawn_life_config(&registry, &InterfaceId::new(id))
                .unwrap_or_else(|error| panic!("interface '{id}' life failed to load: {error}"))
                .unwrap_or_else(|| panic!("interface '{id}' has no life.json"));
            for process in &resolved_life.config.processes {
                let resolved = process
                    .authority
                    .resolve(
                        &temp_root,
                        &root_slots,
                        &environment,
                        std::iter::empty::<PathBuf>(),
                        std::iter::empty::<PathBuf>(),
                        std::iter::empty::<PathBuf>(),
                        std::iter::empty::<PathBuf>(),
                    )
                    .unwrap_or_else(|error| {
                        panic!("interface '{id}' process '{}' failed to resolve with absent auth.json: {error}", process.bin)
                    });
                assert!(
                    resolved.authority.readable().contains(&absent_auth),
                    "interface '{id}' must retain read authority on absent auth.json"
                );
                assert!(
                    resolved.authority.writable().contains(&absent_auth),
                    "interface '{id}' must retain write authority on absent auth.json"
                );
                assert!(
                    resolved.authority.writable().contains(&absent_lock),
                    "interface '{id}' must retain write authority on absent auth.lock"
                );
            }
        }
    }

    #[test]
    fn optional_env_roots_grant_zero_authority_when_absent() {
        let root = tempfile::tempdir().unwrap();
        let optional = ProcessAuthoritySpec {
            optional_read_env_paths: BTreeSet::from(["OPTIONAL_READ_ROOT".to_string()]),
            optional_write_env_paths: BTreeSet::from(["OPTIONAL_WRITE_ROOT".to_string()]),
            ..ProcessAuthoritySpec::default()
        };
        optional
            .resolve(
                root.path(),
                &BTreeMap::new(),
                &BTreeMap::new(),
                std::iter::empty::<PathBuf>(),
                std::iter::empty::<PathBuf>(),
                std::iter::empty::<PathBuf>(),
                std::iter::empty::<PathBuf>(),
            )
            .unwrap();
        let required = ProcessAuthoritySpec {
            read_env_paths: BTreeSet::from(["REQUIRED_READ_ROOT".to_string()]),
            ..ProcessAuthoritySpec::default()
        };
        let error = required
            .resolve(
                root.path(),
                &BTreeMap::new(),
                &BTreeMap::new(),
                std::iter::empty::<PathBuf>(),
                std::iter::empty::<PathBuf>(),
                std::iter::empty::<PathBuf>(),
                std::iter::empty::<PathBuf>(),
            )
            .unwrap_err();
        assert!(error.contains("REQUIRED_READ_ROOT"));
    }

    #[cfg(unix)]
    #[test]
    fn every_repository_life_keeps_macos_only_paths_and_commands_optional() {
        let repository = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .and_then(Path::parent)
            .unwrap();
        let registry = repository.join("registry");
        let mut entries = std::fs::read_dir(registry.join("interface"))
            .unwrap()
            .map(|entry| entry.unwrap())
            .collect::<Vec<_>>();
        entries.sort_by_key(std::fs::DirEntry::file_name);
        for entry in entries {
            if !entry.file_type().unwrap().is_dir() {
                continue;
            }
            let id = entry.file_name().into_string().unwrap();
            let Some(resolved) = validate_spawn_life_config(&registry, &InterfaceId::new(&id))
                .unwrap_or_else(|error| panic!("interface '{id}' life failed: {error}"))
            else {
                continue;
            };
            for process in &resolved.config.processes {
                let auth = &process.authority;
                for path in auth
                    .read_paths
                    .iter()
                    .chain(&auth.write_paths)
                    .chain(&auth.executable_paths)
                {
                    assert!(
                        !path.starts_with("/System/Library")
                            && !path.starts_with("/Library/")
                            && !path.contains("octopus-desktop-native"),
                        "interface '{id}' process '{}' declares macOS-only required path '{path}'; move it to an optional_* field",
                        process.bin
                    );
                }
                for subpath in &auth.executable_root_subpaths {
                    assert!(
                        !subpath.relative_path.contains("octopus-desktop-native"),
                        "interface '{id}' process '{}' declares macOS-only required executable_root_subpaths '{}'",
                        process.bin,
                        subpath.relative_path
                    );
                }
                assert!(
                    !auth.executable_commands.contains("security")
                        && !auth.executable_commands.contains("zsh"),
                    "interface '{id}' process '{}' declares non-universal command in required executable_commands; move it to optional_executable_commands",
                    process.bin
                );
                for env_subpath in auth
                    .read_env_subpaths
                    .iter()
                    .chain(&auth.write_env_subpaths)
                    .chain(&auth.executable_env_subpaths)
                {
                    assert!(
                        !env_subpath.relative_path.starts_with("Library/"),
                        "interface '{id}' process '{}' declares macOS-only required env subpath '{}'; move it to optional_read_env_subpaths",
                        process.bin,
                        env_subpath.relative_path
                    );
                }
            }
        }

        for entry in std::fs::read_dir(registry.join("tool")).unwrap() {
            let entry = entry.unwrap();
            let tool_json = entry.path().join("tool.json");
            if !tool_json.is_file() {
                continue;
            }
            let id = entry.file_name().into_string().unwrap();
            let descriptor: serde_json::Value =
                serde_json::from_slice(&std::fs::read(&tool_json).unwrap()).unwrap();
            if let Some(commands) = descriptor
                .pointer("/process/authority/executable_commands")
                .and_then(serde_json::Value::as_array)
            {
                for forbidden in ["security", "zsh"] {
                    assert!(
                        !commands.iter().any(|item| item.as_str() == Some(forbidden)),
                        "tool '{id}' declares non-universal command '{forbidden}' in required executable_commands"
                    );
                }
            }
        }

        let temp = tempfile::tempdir().unwrap();
        let temp_root = std::fs::canonicalize(temp.path()).unwrap();
        let kind_root = temp_root.join("kinds");
        let prefs_root = temp_root.join("prefs");
        let lock_root = temp_root.join("lock");
        for dir in [&kind_root, &prefs_root, &lock_root] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let resolved_life =
            validate_spawn_life_config(&registry, &InterfaceId::new("system_gui"))
                .unwrap()
                .expect("system_gui life.json");
        let desktop_host = &resolved_life.config.processes[1];
        let slots = BTreeMap::from([
            (
                "registry_worker_environment_kind_root".to_string(),
                kind_root,
            ),
            ("desktop_app_preferences_root".to_string(), prefs_root),
            ("desktop_device_lock_root".to_string(), lock_root),
        ]);
        desktop_host
            .authority
            .resolve(
                &temp_root,
                &slots,
                &BTreeMap::new(),
                std::iter::empty::<PathBuf>(),
                std::iter::empty::<PathBuf>(),
                std::iter::empty::<PathBuf>(),
                std::iter::empty::<PathBuf>(),
            )
            .expect("system_gui octopus-desktop-host resolves cleanly without octopus-desktop-native");
    }

    #[test]
    fn private_environment_owner_requires_declared_process_read_authority() {
        let source = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../registry/interface/world_provider_vertex/life.json");
        let mut value: serde_json::Value = serde_json::from_slice(
            &std::fs::read(&source).unwrap(),
        ).unwrap();
        value["private_environment_root_slot"] = serde_json::json!("credential_owner");
        let error = parse_spawn_life_config(&source, &serde_json::to_vec(&value).unwrap())
            .unwrap_err();
        assert!(error.contains("must declare read authority"));
        for process in value["processes"].as_array_mut().unwrap() {
            process["authority"]["read_root_slots"].as_array_mut().unwrap()
                .push(serde_json::json!("credential_owner"));
        }
        assert!(parse_spawn_life_config(&source, &serde_json::to_vec(&value).unwrap()).is_ok());
        value["private_environment_root_slot"] = serde_json::json!(" ");
        assert!(parse_spawn_life_config(&source, &serde_json::to_vec(&value).unwrap())
            .unwrap_err().contains("invalid private_environment_root_slot"));
    }

    #[test]
    fn windows_private_environment_roots_cannot_grant_execution() {
        let mut authority = ProcessAuthoritySpec::default();
        authority.executable_root_slots.insert(crate::ACTIVATION_SECRETS_HOME_SLOT.into());
        assert!(validate_windows_environment_slots(&authority, None).is_err());
        authority.executable_root_slots.clear();
        authority.optional_executable_root_slots.insert("credential_owner".into());
        assert!(validate_windows_environment_slots(&authority, None).is_ok());
        assert!(validate_windows_environment_slots(&authority, Some("credential_owner")).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn cloned_interface_resolves_private_env_and_read_env_paths_from_owner_root_slot() {
        use std::os::unix::fs::PermissionsExt;

        let root = tempfile::tempdir().unwrap();
        let mut ctx = ctx(root.path(), "world_provider_vertex_clone");
        let clone_dir = ctx.interface_var_dir();
        let owner_dir = clone_dir.parent().unwrap().join("world_provider_vertex");
        let slot = Some("provider_secret_owner_root");
        ctx.root_slots.insert(slot.unwrap().to_string(), owner_dir.clone());
        let write_env = |directory: &Path, values: serde_json::Value| {
            std::fs::create_dir_all(directory).unwrap();
            std::fs::set_permissions(directory, std::fs::Permissions::from_mode(0o700)).unwrap();
            let path = directory.join("environment.json");
            std::fs::write(&path, serde_json::to_vec(&serde_json::json!({
                "schema_version": 1,
                "interface": directory.file_name().unwrap().to_str().unwrap(),
                "values": values,
            })).unwrap()).unwrap();
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).unwrap();
        };
        let credentials_file = root.path().join("vertex-sa.json");
        std::fs::write(&credentials_file, r#"{"type":"service_account"}"#).unwrap();
        let credentials_path = credentials_file.to_string_lossy().into_owned();
        let mut values = serde_json::json!({
            "OCTOPUS_PROVIDER_VERTEX_PROJECT": "demo-project",
            "OCTOPUS_PROVIDER_VERTEX_CREDENTIALS_FILE": credentials_path,
            "UNDECLARED_SECRET": "not-exported",
        });
        write_env(&owner_dir, values.clone());
        let declared = BTreeSet::from([
            "OCTOPUS_PROVIDER_VERTEX_PROJECT".to_string(),
            "OCTOPUS_PROVIDER_VERTEX_CREDENTIALS_FILE".to_string(),
        ]);
        assert!(read_interface_private_environment(&ctx, &declared, slot)
            .unwrap_err().contains("undeclared name"));
        values.as_object_mut().unwrap().remove("UNDECLARED_SECRET");
        write_env(&owner_dir, values.clone());
        let resolved = read_interface_private_environment(&ctx, &declared, slot).unwrap();
        assert_eq!(resolved.len(), 2);
        assert_eq!(resolved["OCTOPUS_PROVIDER_VERTEX_PROJECT"], "demo-project");
        assert_eq!(resolved["OCTOPUS_PROVIDER_VERTEX_CREDENTIALS_FILE"], credentials_path);
        let os_env = resolved.into_iter().map(|(k, v)| (k, v.into())).collect();
        ProcessAuthoritySpec {
            read_env_paths: BTreeSet::from(["OCTOPUS_PROVIDER_VERTEX_CREDENTIALS_FILE".to_string()]),
            ..ProcessAuthoritySpec::default()
        }.resolve(
            root.path(), &ctx.root_slots, &os_env,
            std::iter::empty::<PathBuf>(), std::iter::empty::<PathBuf>(),
            std::iter::empty::<PathBuf>(), std::iter::empty::<PathBuf>(),
        ).expect("read_env_paths resolves using owner private environment");

        let fingerprint = || interface_private_environment_source_fingerprint_with_owner(
            &clone_dir, ctx.interface.as_str(), &ctx.root_slots, slot,
        ).unwrap();
        let before = fingerprint();
        values["OCTOPUS_PROVIDER_VERTEX_PROJECT"] = serde_json::json!("updated-project");
        write_env(&owner_dir, values);
        assert_ne!(before, fingerprint());

        write_env(&clone_dir, serde_json::json!({
            "OCTOPUS_PROVIDER_VERTEX_PROJECT": "conflicting-project",
        }));
        assert!(read_interface_private_environment(&ctx, &declared, slot)
            .unwrap_err().contains("differs between interface and private environment root slot"));
        std::fs::remove_file(clone_dir.join("environment.json")).unwrap();

        let outside = root.path().join("other/interfaces/world_provider_vertex");
        std::fs::create_dir_all(&outside).unwrap();
        ctx.root_slots.insert(slot.unwrap().to_string(), outside);
        assert!(read_interface_private_environment(&ctx, &declared, slot)
            .unwrap_err().contains("outside the selected Home interfaces directory"));
        ctx.root_slots.clear();
        assert!(read_interface_private_environment(&ctx, &declared, slot)
            .unwrap_err().contains("is unbound"));
    }

    #[cfg(unix)]
    #[test]
    fn ensure_private_environment_owner_dir_materializes_absent_owner_and_fails_closed() {
        use std::os::unix::fs::PermissionsExt;

        let root = tempfile::tempdir().unwrap();
        let mut ctx = ctx(root.path(), "world_provider_opencode_go_clone");
        let clone_dir = ctx.interface_var_dir();
        std::fs::create_dir_all(&clone_dir).unwrap();
        std::fs::set_permissions(&clone_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        let canonical_clone_dir = std::fs::canonicalize(&clone_dir).unwrap();
        let owner_dir = clone_dir
            .parent()
            .unwrap()
            .join("world_provider_opencode_go");
        let slot = Some("provider_secret_owner_root");
        ctx.root_slots
            .insert(slot.unwrap().to_string(), owner_dir.clone());
        assert!(!owner_dir.exists(), "owner directory starts absent before provider step");

        let declared = BTreeSet::from(["OPENCODE_API_KEY".to_string()]);
        let empty_env = read_interface_private_environment(&ctx, &declared, slot).unwrap();
        assert!(empty_env.is_empty());
        let before_fingerprint = interface_private_environment_source_fingerprint_with_owner(
            &clone_dir,
            ctx.interface.as_str(),
            &ctx.root_slots,
            slot,
        )
        .unwrap();

        ensure_private_environment_owner_dir(
            &canonical_clone_dir,
            ctx.interface.as_str(),
            &ctx.root_slots,
            slot,
        )
        .expect("absent owner directory under Home interfaces is materialized with 0700");
        let owner_meta = std::fs::symlink_metadata(&owner_dir).unwrap();
        assert!(owner_meta.is_dir() && !owner_meta.file_type().is_symlink());
        assert_eq!(owner_meta.permissions().mode() & 0o077, 0);

        ProcessAuthoritySpec {
            read_root_slots: BTreeSet::from([slot.unwrap().to_string()]),
            ..ProcessAuthoritySpec::default()
        }
        .resolve(
            root.path(),
            &ctx.root_slots,
            &BTreeMap::new(),
            std::iter::empty::<PathBuf>(),
            std::iter::empty::<PathBuf>(),
            std::iter::empty::<PathBuf>(),
            std::iter::empty::<PathBuf>(),
        )
        .expect("read_root_slots resolves cleanly once owner dir is materialized");

        let env_path = owner_dir.join("environment.json");
        std::fs::write(
            &env_path,
            serde_json::to_vec(&serde_json::json!({
                "schema_version": 1,
                "interface": "world_provider_opencode_go",
                "values": { "OPENCODE_API_KEY": "test-key" },
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::set_permissions(&env_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let after_fingerprint = interface_private_environment_source_fingerprint_with_owner(
            &clone_dir,
            ctx.interface.as_str(),
            &ctx.root_slots,
            slot,
        )
        .unwrap();
        assert_ne!(before_fingerprint, after_fingerprint);
        let loaded = read_interface_private_environment(&ctx, &declared, slot).unwrap();
        assert_eq!(loaded.get("OPENCODE_API_KEY").map(String::as_str), Some("test-key"));

        std::fs::set_permissions(&owner_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(ensure_private_environment_owner_dir(
            &canonical_clone_dir,
            ctx.interface.as_str(),
            &ctx.root_slots,
            slot,
        )
        .unwrap_err()
        .contains("not owner-only"));
        std::fs::set_permissions(&owner_dir, std::fs::Permissions::from_mode(0o700)).unwrap();

        let outside_owner = root.path().join("outside/world_provider_opencode_go");
        ctx.root_slots
            .insert(slot.unwrap().to_string(), outside_owner.clone());
        assert!(ensure_private_environment_owner_dir(
            &canonical_clone_dir,
            ctx.interface.as_str(),
            &ctx.root_slots,
            slot,
        )
        .unwrap_err()
        .contains("outside the selected Home interfaces directory"));
        assert!(!outside_owner.exists());
    }
}
