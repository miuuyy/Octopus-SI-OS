#[cfg(any(test, feature = "owner-contract-tests"))]
use std::collections::BTreeMap;
use std::ops::{Deref, DerefMut};
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[cfg(any(windows, test))]
use std::io::Seek;

use octopus_descriptors::InterfaceId;
use octopus_interfaces::{InterfaceArtifactFile, InterfaceInvocationEnvelope};
use octopus_ledger::{Endpoint, Movement, MovementKind};
#[cfg(any(windows, test))]
use octopus_ledger::ContentHash;
#[cfg(any(windows, test))]
use octopus_ledger_index::LedgerSqliteReader;
#[cfg(any(test, feature = "owner-contract-tests"))]
use tokio_util::sync::CancellationToken;

pub use octopus_interface_transport::{
    InterfaceHostIoLimits, InterfaceLedgerReadHandles, InterfaceLifeFuture,
};
pub(crate) use octopus_interface_transport::{
    BoundedJsonLineReader, INTERFACE_HOST_IO_LIMITS_ENV, RESOLVED_INTERFACE_DESCRIPTOR_ENV,
    capture_spawned_artifact, drain_bounded_stderr, interface_descriptor_from_process_env,
    read_bounded_line, resolved_interface_descriptor_from_parts, serialize_bounded_json_line,
};
pub use octopus_world_pyecho_life_runtime::{LedgerTailReader, OwnOutboundMovement};
pub(crate) use octopus_world_pyecho_life_runtime::{
    ledger_change_watch, resolve_artifact_binding_payload,
};

#[derive(Clone)]
pub struct InterfaceLiftContext {
    inner: octopus_interface_transport::InterfaceLiftContext,
    source_movement: Option<Arc<Movement>>,
}

impl Deref for InterfaceLiftContext {
    type Target = octopus_interface_transport::InterfaceLiftContext;

    fn deref(&self) -> &Self::Target {
        &self.inner
    }
}

impl DerefMut for InterfaceLiftContext {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.inner
    }
}

impl InterfaceLiftContext {
    fn from_transport(inner: octopus_interface_transport::InterfaceLiftContext) -> Self {
        Self {
            inner,
            source_movement: None,
        }
    }

    #[cfg(any(test, feature = "owner-contract-tests"))]
    pub(crate) fn unprivileged(
        interface: InterfaceId,
        interface_dir: PathBuf,
        descriptor_snapshot: Option<octopus_interfaces::InterfaceDescriptor>,
        var_dir: PathBuf,
        movements_path: PathBuf,
        blobs_dir: PathBuf,
        ledger_index_path: PathBuf,
        root_slots: BTreeMap<String, PathBuf>,
        arrivals: tokio::sync::mpsc::Sender<octopus_interface_transport::InterfaceActivationArrival>,
        cancel: CancellationToken,
    ) -> Self {
        Self::from_transport(octopus_interface_transport::InterfaceLiftContext::unprivileged(
            interface,
            interface_dir,
            descriptor_snapshot,
            var_dir,
            movements_path,
            blobs_dir,
            ledger_index_path,
            root_slots,
            arrivals,
            cancel,
        ))
    }

    #[cfg(any(test, feature = "owner-contract-tests"))]
    pub(crate) fn set_system_emission_sender(
        &mut self,
        emissions: tokio::sync::mpsc::Sender<octopus_interface_transport::SystemInterfaceEmission>,
    ) {
        self.inner = self.inner.clone().with_system_emission_sender(emissions);
    }

    #[cfg(test)]
    pub(crate) fn with_readiness_channel(
        self,
    ) -> (Self, tokio::sync::oneshot::Receiver<Result<(), String>>) {
        let (inner, receiver) = self.inner.with_readiness_channel();
        (
            Self {
                inner,
                source_movement: self.source_movement,
            },
            receiver,
        )
    }

    #[cfg(test)]
    pub(crate) fn slept_through(&self) -> Option<u64> {
        self.inner
            .sleep_declaration()
            .and_then(|declaration| declaration.through_seq)
    }

    #[cfg(test)]
    pub(crate) fn wake_for_test(&mut self) {
        let mut fresh = octopus_interface_transport::InterfaceLiftContext::unprivileged(
            self.inner.interface.clone(),
            self.inner.interface_dir.clone(),
            self.inner.descriptor_snapshot.clone(),
            self.inner.var_dir.clone(),
            self.inner.movements_path.clone(),
            self.inner.blobs_dir.clone(),
            self.inner.ledger_index_path.clone(),
            self.inner.root_slots.clone(),
            self.inner.arrivals.clone(),
            self.inner.cancel.clone(),
        );
        fresh.host_io_limits = self.inner.host_io_limits;
        self.inner = fresh;
    }

    pub(crate) async fn hand_system_emission(
        &self,
        artifact: crate::SystemInterfaceEmissionArtifact,
        source_movement_seq: u64,
        to_interface: InterfaceId,
    ) -> Result<crate::DeliveryVerdict, String> {
        let artifact = match artifact {
            crate::SystemInterfaceEmissionArtifact::Materialized(artifact) => {
                let limits = self.required_host_io_limits()?;
                let mut roots = vec![self.interface_var_dir()];
                if let Some(root) = self.root_slots.get("interface_hand_in_root") {
                    roots.push(root.join(self.interface.as_str()));
                }
                let private = capture_spawned_artifact(artifact.manifest_path(), &roots, limits)?;
                let original = artifact
                    .read_bounded(limits.max_manifest_bytes, limits.max_payload_bytes)
                    .map_err(|error| format!("interface output carrier capture failed: {error}"))?;
                let captured = private
                    .read_bounded(limits.max_manifest_bytes, limits.max_payload_bytes)
                    .map_err(|error| error.to_string())?;
                if original.manifest_bytes != captured.manifest_bytes
                    || original.payload_bytes != captured.payload_bytes
                {
                    return Err(
                        "interface emission differs from its exact private output files".into(),
                    );
                }
                crate::SystemInterfaceEmissionArtifact::Materialized(private)
            }
            artifact @ crate::SystemInterfaceEmissionArtifact::Reference(_) => artifact,
        };
        self.inner
            .hand_system_emission(artifact, source_movement_seq, to_interface)
            .await
    }

    pub(crate) fn with_source_movement(&self, movement: Movement) -> Self {
        let mut context = self.clone();
        context.source_movement = Some(Arc::new(movement));
        context
    }

    pub fn source_movement(
        &self,
        envelope: &InterfaceInvocationEnvelope,
    ) -> Result<&Movement, String> {
        let movement = self
            .source_movement
            .as_deref()
            .ok_or("owner artifact decoder has no original ledger movement")?;
        let metadata = envelope.metadata().map_err(|error| error.to_string())?;
        if movement.kind != MovementKind::InterfaceOutbound
            || movement.to != Endpoint::Interface(self.interface.clone())
            || movement.artifact.as_ref() != Some(&envelope.artifact)
            || movement
                .invocation_metadata
                .as_ref()
                .and_then(|value| value.invocation())
                != Some(metadata)
        {
            return Err(
                "owner artifact decoder source movement does not match its exact envelope".into(),
            );
        }
        Ok(movement)
    }

    pub fn owner_interface(&self) -> &InterfaceId {
        &self.interface
    }

    pub(crate) fn installation_root(&self) -> Result<PathBuf, String> {
        self.root_slot("interface_life_install_root")
            .map(Path::to_path_buf)
    }

    pub(crate) fn tool_result_failure_artifact(
        &self,
        tool: &str,
        correlation_id: Option<&str>,
        error: octopus_tool_handlers::ToolResultError,
    ) -> Result<InterfaceArtifactFile, String> {
        let result = octopus_tool_handlers::ToolResultArtifact::failure(
            tool,
            correlation_id.map(str::to_string),
            error,
        );
        let payload = serde_json::to_vec(&result).map_err(|encode_error| {
            format!("tool result failure artifact did not encode: {encode_error}")
        })?;
        InterfaceArtifactFile::write(
            self.var_dir.join("failure-artifacts"),
            &format!("{tool}.result"),
            &payload,
        )
        .map_err(|write_error| {
            format!("tool result failure artifact did not materialize: {write_error}")
        })
    }
}

pub type InterfaceLiftFn = Arc<dyn Fn(InterfaceLiftContext) -> InterfaceLifeFuture + Send + Sync>;

pub async fn run_spawned_interface_life(life: InterfaceLiftFn) -> Result<(), String> {
    #[cfg(windows)]
    octopus_verifiers::windows_process::bind_private_acl_peers().map_err(|e| e.to_string())?;
    let wrapped: octopus_interface_transport::InterfaceLiftFn =
        Arc::new(move |ctx| life(InterfaceLiftContext::from_transport(ctx)));
    octopus_world_pyecho_life_runtime::run_spawned_interface_life(wrapped).await
}

#[cfg(windows)]
pub(super) fn spawned_context_from_env(
    arrivals: tokio::sync::mpsc::Sender<octopus_interface_transport::InterfaceActivationArrival>,
    emissions: tokio::sync::mpsc::Sender<octopus_interface_transport::SystemInterfaceEmission>,
) -> Result<InterfaceLiftContext, String> {
    octopus_world_pyecho_life_runtime::spawned_context_from_env(arrivals, emissions)
        .map(InterfaceLiftContext::from_transport)
}

#[cfg(windows)]
pub(super) fn delegated_source(
    ctx: &InterfaceLiftContext,
    seq: u64,
) -> Result<(Movement, InterfaceInvocationEnvelope), String> {
    let handles = ctx.ledger_read_handles()?;
    let log = octopus_file_storage::windows::open_regular(handles.movements_path)
        .map_err(|error| format!("delegated ledger open failed: {error}"))?;
    checked_delegated_source(ctx, seq, log)
}

#[cfg(any(windows, test))]
fn checked_delegated_source(
    ctx: &InterfaceLiftContext,
    seq: u64,
    mut log: std::fs::File,
) -> Result<(Movement, InterfaceInvocationEnvelope), String> {
    let handles = ctx.ledger_read_handles()?;
    let index = LedgerSqliteReader::open(handles.ledger_index_path).map_err(|e| e.to_string())?;
    let progress = index.progress().map_err(|e| e.to_string())?;
    if seq >= progress.watermark {
        return Err("delegated tool source is outside the durable ledger".into());
    }
    let row = index
        .bounded_interface_delivery_candidate(ctx.interface.as_str(), seq, seq + 1)
        .map_err(|e| e.to_string())?
        .filter(|row| row.seq == seq && row.end_offset <= progress.durable_end_offset)
        .ok_or("delegated tool source is not an indexed delivery to this interface")?;
    let length = row.end_offset - row.start_offset;
    if length > handles.limits.max_control_frame_bytes {
        return Err("delegated tool source exceeds its host byte limit".into());
    }
    if log.metadata().map_err(|error| error.to_string())?.len() < progress.durable_end_offset {
        return Err("delegated ledger is shorter than its published index".into());
    }
    log.seek(std::io::SeekFrom::Start(row.start_offset))
        .map_err(|error| error.to_string())?;
    let mut bytes = vec![0u8; usize::try_from(length).map_err(|e| e.to_string())?];
    std::io::Read::read_exact(&mut log, &mut bytes).map_err(|e| e.to_string())?;
    let line = bytes
        .strip_suffix(b"\n")
        .ok_or("delegated tool source is incomplete")?;
    if line.contains(&b'\n') {
        return Err("delegated tool source spans multiple ledger records".into());
    }
    let movement = super::decode_tool_door_recovery_movement(
        handles.movements_path,
        line.strip_suffix(b"\r").unwrap_or(line),
        usize::try_from(seq).map_err(|e| e.to_string())?,
        handles.limits.max_control_frame_bytes,
    )?;
    if movement.seq.0 != seq {
        return Err("delegated ledger record identity changed".into());
    }
    let envelope = octopus_world_pyecho_life_runtime::capture_envelope(
        &ctx.interface,
        handles.blobs_dir,
        handles.limits,
        &movement,
    )?;
    let captured = envelope
        .artifact_file
        .read_manifest_bounded(handles.limits.max_manifest_bytes)
        .map_err(|e| e.to_string())?;
    let digest = ContentHash::of_bytes(&captured.manifest_bytes);
    if digest != envelope.artifact.content
        || envelope.artifact.id.as_str()
            != format!("{}:{}", captured.manifest.label, digest.to_hex())
    {
        return Err("delegated source does not match its exact artifact identity".into());
    }
    Ok((movement, envelope))
}

#[cfg(test)]
mod tests {
    use super::{
        BoundedJsonLineReader, InterfaceHostIoLimits, InterfaceLiftContext, LedgerSqliteReader,
        LedgerTailReader,
    };
    use crate::{DeliveryVerdict, SystemInterfaceEmissionArtifact};
    use octopus_descriptors::{CheckpointId, EeId, InterfaceId, RunId};
    use octopus_interfaces::{
        GrantProjection, InterfaceArtifactFile, InterfaceArtifactManifest, InvocationMetadata,
        RuntimeInvocationMetadata,
    };
    use octopus_ledger::{
        ContentHash, Endpoint, Lamport, Movement, MovementKind, Seq, TraceId,
        encode_durable_movement_row,
    };
    use octopus_ledger_index::AUTHORITATIVE_LEDGER_SCAN_MOVEMENT_BUDGET;
    use octopus_ledger_store::DurableMovementDecoder;
    use std::collections::BTreeMap;
    use std::path::{Path, PathBuf};
    use tokio_util::sync::CancellationToken;

    fn outbound(seq: u64, from: Endpoint, target: &str, attested_interface: &str) -> Movement {
        Movement {
            seq: Seq(seq),
            lamport: Lamport(seq),
            recorded_at_unix_ms: 0,
            trace: TraceId("trace-outbound".to_string()),
            kind: MovementKind::InterfaceOutbound,
            from,
            to: Endpoint::Interface(InterfaceId::new(target)),
            artifact: None,
            invocation_metadata: Some(
                InvocationMetadata::new(GrantProjection::default())
                    .with_runtime(RuntimeInvocationMetadata {
                        run: RunId::new("run-outbound"),
                        ee: EeId::new("ee-outbound"),
                        worker: InterfaceId::new("system_worker_coder_max"),
                        checkpoint: CheckpointId::new("checkpoint-outbound"),
                        interface: InterfaceId::new(attested_interface),
                        epoch: 0,
                        run_record_hash: None,
                    })
                    .into(),
            ),
        }
    }

    fn filler(seq: u64) -> Movement {
        Movement {
            seq: Seq(seq),
            lamport: Lamport(seq),
            recorded_at_unix_ms: 0,
            trace: TraceId("trace-filler".to_string()),
            kind: MovementKind::VerificationFailed,
            from: Endpoint::Interface(InterfaceId::new("system_source")),
            to: Endpoint::Interface(InterfaceId::new("system_worker_other")),
            artifact: None,
            invocation_metadata: None,
        }
    }

    fn write_ledger(root: &Path, movements: &[Movement]) -> (PathBuf, Vec<(u64, u64)>) {
        let rows = movements
            .iter()
            .map(|movement| format!("{}\n", serde_json::to_string(movement).unwrap()))
            .collect::<Vec<_>>();
        let mut offset = 0_u64;
        let ranges = rows
            .iter()
            .map(|row| {
                let start = offset;
                offset += row.len() as u64;
                (start, offset)
            })
            .collect::<Vec<_>>();
        let path = root.join("movements.jsonl");
        std::fs::write(&path, rows.concat()).unwrap();
        (path, ranges)
    }

    fn limits() -> InterfaceHostIoLimits {
        InterfaceHostIoLimits {
            max_control_frame_bytes: 1024 * 1024,
            max_stderr_bytes: 256 * 1024,
            max_manifest_bytes: 1024 * 1024,
            max_payload_bytes: 64 * 1024 * 1024,
        }
    }

    fn test_reader(
        root: &Path,
        interface: &InterfaceId,
        movements_path: &Path,
        index_path: Option<&Path>,
        initial_cursor: Option<(u64, u64)>,
    ) -> (LedgerTailReader, PathBuf) {
        let var_dir = root.join("var");
        std::fs::create_dir_all(&var_dir).unwrap();
        let cursor_path = var_dir.join("ledger-cursor.json");
        if let Some((seq, offset)) = initial_cursor {
            std::fs::write(
                &cursor_path,
                serde_json::to_vec(&serde_json::json!({ "seq": seq, "offset": offset })).unwrap(),
            )
            .unwrap();
        }
        let (arrivals, _) = tokio::sync::mpsc::channel(1);
        let mut ctx = InterfaceLiftContext::unprivileged(
            interface.clone(),
            root.join("interface"),
            None,
            var_dir,
            movements_path.to_path_buf(),
            root.join("blobs"),
            index_path
                .map(Path::to_path_buf)
                .unwrap_or_else(|| root.join("absent-ledger-index.sqlite")),
            BTreeMap::new(),
            arrivals,
            CancellationToken::new(),
        );
        ctx.host_io_limits = Some(limits());
        (LedgerTailReader::open_named(&ctx, "default").unwrap(), cursor_path)
    }

    fn index_ledger(path: &Path, movements: &[Movement], ranges: &[(u64, u64)]) {
        let mut connection = rusqlite::Connection::open(path).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE index_meta (
                    key TEXT PRIMARY KEY NOT NULL,
                    value TEXT NOT NULL
                );
                CREATE TABLE movements (
                    seq INTEGER PRIMARY KEY NOT NULL,
                    kind TEXT NOT NULL,
                    from_kind TEXT NOT NULL,
                    to_kind TEXT NOT NULL,
                    to_id TEXT NOT NULL,
                    runtime_interface TEXT,
                    start_offset INTEGER,
                    end_offset INTEGER
                );
                CREATE INDEX idx_mv_runtime_interface_outbound
                    ON movements(runtime_interface, kind, from_kind, seq);
                CREATE INDEX idx_mv_interface_outbound_to
                    ON movements(kind, from_kind, to_kind, to_id, seq);",
            )
            .unwrap();
        let transaction = connection.transaction().unwrap();
        transaction
            .execute(
                "INSERT INTO index_meta(key, value) VALUES('schema_version', '4')",
                [],
            )
            .unwrap();
        transaction
            .execute(
                "INSERT INTO index_meta(key, value) VALUES('watermark', ?1)",
                [movements.len().to_string()],
            )
            .unwrap();
        transaction
            .execute(
                "INSERT INTO index_meta(key, value) VALUES('durable_end_offset', ?1)",
                [ranges.last().map_or(0, |range| range.1).to_string()],
            )
            .unwrap();
        for (movement, (start_offset, end_offset)) in movements.iter().zip(ranges) {
            let kind = match &movement.kind {
                MovementKind::InterfaceOutbound => "InterfaceOutbound".to_string(),
                other => match serde_json::to_value(other).unwrap() {
                    serde_json::Value::String(value) => value,
                    serde_json::Value::Object(value) => value.into_iter().next().unwrap().0,
                    value => panic!("movement kind has unsupported shape: {value}"),
                },
            };
            let (from_kind, _) = endpoint_parts(&movement.from);
            let (to_kind, to_id) = endpoint_parts(&movement.to);
            let runtime_interface = movement
                .invocation_metadata
                .as_ref()
                .and_then(|metadata| metadata.invocation())
                .and_then(|metadata| metadata.runtime())
                .filter(|runtime| {
                    movement.kind == MovementKind::InterfaceOutbound
                        && matches!(&movement.from, Endpoint::Interface(_))
                        && matches!(&movement.to, Endpoint::Interface(interface) if interface == &runtime.interface)
                })
                .map(|runtime| runtime.interface.as_str().to_string());
            transaction
                .execute(
                    "INSERT INTO movements(
                        seq, kind, from_kind, to_kind, to_id, runtime_interface,
                        start_offset, end_offset
                    ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    rusqlite::params![
                        movement.seq.0 as i64,
                        kind,
                        from_kind,
                        to_kind,
                        to_id,
                        runtime_interface,
                        *start_offset as i64,
                        *end_offset as i64
                    ],
                )
                .unwrap();
        }
        transaction.commit().unwrap();
    }

    fn endpoint_parts(endpoint: &Endpoint) -> (&'static str, String) {
        match endpoint {
            Endpoint::Interface(id) => ("interface", id.as_str().to_string()),
        }
    }

    #[test]
    fn windows_delegation_requires_the_exact_indexed_door_artifact() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let blobs = root.join("blobs");
        std::fs::create_dir(&blobs).unwrap();
        let payload = br#"{"tool":"file.write","arguments":{}}"#;
        let hash = ContentHash::of_bytes(payload);
        std::fs::write(blobs.join(hash.to_hex()), payload).unwrap();
        let manifest = serde_json::to_vec(&InterfaceArtifactManifest {
            label: "tool.call".into(),
            payload_path: root.join("unused"),
            payload_content_hash: Some(hash.to_hex()),
        })
        .unwrap();
        let digest = ContentHash::of_bytes(&manifest);
        let manifest_path = blobs.join(digest.to_hex());
        std::fs::write(&manifest_path, &manifest).unwrap();
        let mut source = outbound(
            1,
            Endpoint::Interface(InterfaceId::new("source")),
            "door",
            "door",
        );
        source.artifact = Some(octopus_ledger::ArtifactRef {
            id: octopus_descriptors::ArtifactId::new(format!("tool.call:{}", digest.to_hex())),
            content: digest,
        });
        let movements = [filler(0), source];
        let (log, ranges) = write_ledger(root, &movements);
        let index = root.join("index.sqlite");
        index_ledger(&index, &movements, &ranges);
        let mut ctx = InterfaceLiftContext::unprivileged(
            InterfaceId::new("door"),
            root.join("interface"),
            None,
            root.join("var"),
            log.clone(),
            blobs,
            index.clone(),
            BTreeMap::new(),
            tokio::sync::mpsc::channel(1).0,
            CancellationToken::new(),
        );
        ctx.host_io_limits = Some(limits());
        let read = |ctx, seq| {
            super::checked_delegated_source(ctx, seq, std::fs::File::open(&log).unwrap())
        };
        let (source, envelope) = read(&ctx, 1).unwrap();
        assert_eq!(source, movements[1]);
        assert_eq!(envelope.read_artifact_payload().unwrap(), payload);
        assert!(read(&ctx, 0).is_err());
        assert!(read(&ctx, 2).is_err());
        let mut other = ctx.clone();
        other.interface = InterfaceId::new("different-door");
        assert!(read(&other, 1).is_err());
        let mut changed = manifest.clone();
        changed.push(b' ');
        std::fs::write(&manifest_path, changed).unwrap();
        assert!(read(&ctx, 1).is_err());
        std::fs::write(&manifest_path, manifest).unwrap();
        rusqlite::Connection::open(index)
            .unwrap()
            .execute("UPDATE movements SET start_offset = 0 WHERE seq = 1", [])
            .unwrap();
        assert!(read(&ctx, 1).is_err());
    }

    #[test]
    fn kind_owned_decoder_resolves_and_checks_content_addressed_metadata() {
        let root = tempfile::tempdir().unwrap();
        let movements_path = root.path().join("movements.jsonl");
        let metadata_dir = root.path().join("metadata");
        std::fs::create_dir(&metadata_dir).unwrap();
        let mut movement = outbound(
            0,
            Endpoint::Interface(InterfaceId::new("world_provider_codex")),
            "system_exec",
            "system_exec",
        );
        let Some(octopus_ledger::MovementMetadata::Invocation(metadata)) =
            movement.invocation_metadata.as_mut()
        else {
            panic!("invocation")
        };
        metadata.artifact_binding_refs = vec![octopus_ledger::ArtifactRef {
            id: octopus_descriptors::ArtifactId::new("bound"),
            content: ContentHash::of_bytes(b"bound"),
        }];
        let mut pinned = None;
        let row = encode_durable_movement_row(&movement, 0, |_, bytes| {
            let hash = ContentHash::of_bytes(bytes);
            std::fs::write(metadata_dir.join(hash.to_hex()), bytes).unwrap();
            pinned = Some(hash);
            Ok(hash)
        })
        .unwrap();
        let decoder = DurableMovementDecoder::for_log(&movements_path);
        let decoded = decoder.decode(row.as_bytes(), 0).unwrap();
        assert_eq!(decoded, movement);
        assert_eq!(decoder.decode(row.as_bytes(), 0).unwrap(), movement);

        let hash = pinned.unwrap();
        std::fs::write(metadata_dir.join(hash.to_hex()), b"corrupt").unwrap();
        assert!(decoder.decode(row.as_bytes(), 0).is_err());
    }

    #[tokio::test]
    async fn room_protocol_read_preserves_cancelled_fragments_and_ceiling() {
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
        writer.write_all(b"123456789\n").await.unwrap();
        let error = lines.next_line().await.unwrap_err();
        assert!(error.contains("exceeds declared ceiling"));
        assert_eq!(lines.next_line().await.unwrap_err(), error);
    }

    #[test]
    fn outbound_reader_accepts_only_exact_interface_provenance() {
        let root = tempfile::tempdir().unwrap();
        let door = InterfaceId::new("system_exec");
        let mut missing_metadata = outbound(
            2,
            Endpoint::Interface(InterfaceId::new("world_provider_codex")),
            door.as_str(),
            door.as_str(),
        );
        missing_metadata.invocation_metadata = None;
        let movements = [
            outbound(
                0,
                Endpoint::Interface(InterfaceId::new("world_provider_codex")),
                "system_other",
                door.as_str(),
            ),
            outbound(
                1,
                Endpoint::Interface(InterfaceId::new("world_provider_codex")),
                door.as_str(),
                "system_other",
            ),
            missing_metadata,
            outbound(
                3,
                Endpoint::Interface(InterfaceId::new("world_provider_codex")),
                "system_other",
                door.as_str(),
            ),
            outbound(
                4,
                Endpoint::Interface(InterfaceId::new("world_provider_codex")),
                door.as_str(),
                door.as_str(),
            ),
        ];
        let (movements_path, _) = write_ledger(root.path(), &movements);
        let (mut reader, cursor_path) =
            test_reader(root.path(), &door, &movements_path, None, None);
        let accepted = reader.read_new_uncommitted_limit(10).unwrap();
        assert_eq!(
            accepted
                .iter()
                .map(|movement| movement.movement.seq.0)
                .collect::<Vec<_>>(),
            vec![1, 2, 4]
        );
        assert!(accepted[0].metadata().is_err());
        assert!(accepted[1].metadata().is_err());
        assert_eq!(
            accepted[2].metadata().unwrap().runtime().unwrap().interface,
            door
        );
        reader.advance_scanned().unwrap();
        assert_eq!(reader.next_seq(), 5);
        assert!(!cursor_path.exists());
    }

    #[test]
    fn outbound_reader_recovers_the_exact_torn_21971_boundary() {
        let root = tempfile::tempdir().unwrap();
        let door = InterfaceId::new("system_room_authoring");
        let movements = (0..=21972)
            .map(|seq| {
                if seq == 21971 {
                    outbound(
                        seq,
                        Endpoint::Interface(InterfaceId::new("system_test_authoring")),
                        door.as_str(),
                        door.as_str(),
                    )
                } else {
                    filler(seq)
                }
            })
            .collect::<Vec<_>>();
        let (movements_path, ranges) = write_ledger(root.path(), &movements);
        let index_path = root.path().join("ledger-index.sqlite");
        index_ledger(&index_path, &movements, &ranges);
        let connection = rusqlite::Connection::open(&index_path).unwrap();
        connection
            .execute(
                "UPDATE index_meta SET value = ?1 WHERE key = 'watermark'",
                ["21971"],
            )
            .unwrap();
        connection
            .execute(
                "UPDATE index_meta SET value = ?1 WHERE key = 'durable_end_offset'",
                [ranges[21971].1.to_string()],
            )
            .unwrap();
        drop(connection);
        assert!(
            LedgerSqliteReader::open(&index_path)
                .unwrap()
                .progress()
                .is_err()
        );

        let (mut reader, cursor_path) = test_reader(
            root.path(),
            &door,
            &movements_path,
            Some(&index_path),
            Some((21971, ranges[21971].0)),
        );
        let accepted = reader.read_new_uncommitted_limit(10).unwrap();
        assert_eq!(accepted.len(), 1);
        assert_eq!(accepted[0].movement.seq, Seq(21971));
        reader.commit_through(&accepted[0]).unwrap();
        let persisted: serde_json::Value =
            serde_json::from_slice(&std::fs::read(cursor_path).unwrap()).unwrap();
        assert_eq!(
            persisted,
            serde_json::json!({ "seq": 21972, "offset": ranges[21971].1 })
        );
    }

    #[test]
    fn outbound_reader_bounds_double_corrupt_cache_resume_and_restart() {
        let root = tempfile::tempdir().unwrap();
        let door = InterfaceId::new("system_test_room");
        let target = AUTHORITATIVE_LEDGER_SCAN_MOVEMENT_BUDGET as u64 * 3 + 17;
        let movements = (0..=target)
            .map(|seq| {
                if seq == target {
                    outbound(
                        seq,
                        Endpoint::Interface(InterfaceId::new("system_test_authoring")),
                        door.as_str(),
                        door.as_str(),
                    )
                } else {
                    filler(seq)
                }
            })
            .collect::<Vec<_>>();
        let (movements_path, ranges) = write_ledger(root.path(), &movements);
        let index_path = root.path().join("ledger-index.sqlite");
        index_ledger(&index_path, &movements, &ranges);
        let connection = rusqlite::Connection::open(&index_path).unwrap();
        connection
            .execute(
                "UPDATE movements
                 SET to_id = 'system_other', runtime_interface = 'system_other'
                 WHERE seq = ?1",
                [i64::try_from(target).unwrap()],
            )
            .unwrap();
        drop(connection);
        assert!(
            LedgerSqliteReader::open(&index_path)
                .unwrap()
                .bounded_interface_delivery_candidate(door.as_str(), 0, target + 1)
                .unwrap()
                .is_none()
        );

        let (mut reader, cursor_path) =
            test_reader(root.path(), &door, &movements_path, Some(&index_path), None);
        for _ in 0..3 {
            let before = reader.next_seq();
            assert!(reader.read_new_uncommitted_limit(16).unwrap().is_empty());
            reader.advance_scanned().unwrap();
            assert_eq!(
                reader.next_seq() - before,
                AUTHORITATIVE_LEDGER_SCAN_MOVEMENT_BUDGET as u64
            );
            assert!(!cursor_path.exists());
        }
        let accepted = reader.read_new_uncommitted_limit(16).unwrap();
        assert_eq!(accepted.len(), 1);
        assert_eq!(accepted[0].movement.seq, Seq(target));
        reader.commit_through(&accepted[0]).unwrap();
        drop(reader);

        let (mut restarted, _) =
            test_reader(root.path(), &door, &movements_path, Some(&index_path), None);
        assert!(restarted.read_new_uncommitted_limit(16).unwrap().is_empty());
        assert_eq!(restarted.next_seq(), target + 1);
    }

    #[test]
    fn decoded_tool_failure_preserves_result_identity() {
        let root = tempfile::tempdir().unwrap();
        let (arrivals, receiver) = tokio::sync::mpsc::channel(1);
        drop(receiver);
        let context = InterfaceLiftContext::unprivileged(
            InterfaceId::new("system_exec_env"),
            root.path().join("interface"),
            None,
            root.path().join("var"),
            root.path().join("movements.jsonl"),
            root.path().join("blobs"),
            root.path().join("ledger-index.sqlite"),
            BTreeMap::new(),
            arrivals,
            CancellationToken::new(),
        );
        let artifact = context
            .tool_result_failure_artifact(
                "exec.run",
                Some("call-1"),
                octopus_tool_handlers::ToolResultError::new(
                    "execution_refused",
                    "execution refused",
                ),
            )
            .unwrap();
        assert_eq!(artifact.read_manifest().unwrap().label, "exec.run.result");
        let payload: serde_json::Value =
            serde_json::from_slice(&artifact.read_payload_bytes().unwrap()).unwrap();
        assert_eq!(payload["label"], "exec.run.result");
        assert_eq!(payload["tool"], "exec.run");
        assert_eq!(payload["correlation_id"], "call-1");
        assert_eq!(payload["ok"], false);
        assert_eq!(payload["error"]["code"], "execution_refused");
        assert_eq!(payload["error"]["message"], "execution refused");
    }

    #[tokio::test]
    async fn materialized_emissions_keep_only_exact_private_carriers() {
        let root = tempfile::tempdir().unwrap();
        let var = root.path().join("var");
        let hand_in = root.path().join("hand-in");
        let (arrivals, _) = tokio::sync::mpsc::channel(1);
        let limits = InterfaceHostIoLimits {
            max_control_frame_bytes: 65536,
            max_stderr_bytes: 65536,
            max_manifest_bytes: 65536,
            max_payload_bytes: 65536,
        };
        let mut ctx = InterfaceLiftContext::unprivileged(
            InterfaceId::new("door"),
            root.path().join("interface"),
            None,
            var.clone(),
            root.path().join("movements.jsonl"),
            root.path().join("blobs"),
            root.path().join("ledger-index.sqlite"),
            BTreeMap::from([("interface_hand_in_root".into(), hand_in.clone())]),
            arrivals,
            CancellationToken::new(),
        );
        ctx.host_io_limits = Some(limits);
        let (emissions, mut received) = tokio::sync::mpsc::channel(1);
        ctx.set_system_emission_sender(emissions);
        for output in [
            var.join(".tool-process-host-state/generations/g/state/invocations/1/artifact/emitted"),
            var.join(".tool-process-host-state/worker-environment-state/w/authoring-artifacts"),
            hand_in.join("door"),
        ] {
            let artifact = InterfaceArtifactFile::write(output, "test.output", b"payload").unwrap();
            let original = artifact.manifest_path().to_path_buf();
            let send = ctx.hand_system_emission(
                SystemInterfaceEmissionArtifact::Materialized(artifact),
                17,
                InterfaceId::new("target"),
            );
            let host = async {
                let emission = received.recv().await.unwrap();
                let (SystemInterfaceEmissionArtifact::Materialized(artifact), _from, seq, target, verdict) =
                    emission.into_parts()
                else {
                    panic!("materialized emission changed kind")
                };
                assert_eq!(seq, 17);
                assert_eq!(target.as_str(), "target");
                assert_eq!(artifact.manifest_path(), original);
                let recaptured = super::capture_spawned_artifact(
                    artifact.manifest_path(),
                    &[var.clone(), hand_in.join("door")],
                    limits,
                )
                .unwrap();
                assert_eq!(recaptured.read_payload_bytes().unwrap(), b"payload");
                verdict.send(DeliveryVerdict::Admitted { seq: 18 }).unwrap();
            };
            let (verdict, ()) = tokio::join!(send, host);
            assert!(matches!(
                verdict.unwrap(),
                DeliveryVerdict::Admitted { seq: 18 }
            ));
        }
        assert!(!var.join("emitted").exists());
        let outside =
            InterfaceArtifactFile::write(root.path().join("blobs"), "outside", b"payload").unwrap();
        assert!(
            ctx.hand_system_emission(
                SystemInterfaceEmissionArtifact::Materialized(outside.clone()),
                17,
                InterfaceId::new("target")
            )
            .await
            .is_err()
        );
        let manifest = std::fs::read(outside.manifest_path()).unwrap();
        let alias = InterfaceArtifactFile::store_manifest_bounded(
            var.join("alias"),
            &manifest,
            65536,
            65536,
        )
        .unwrap();
        assert!(
            ctx.hand_system_emission(
                SystemInterfaceEmissionArtifact::Materialized(alias),
                17,
                InterfaceId::new("target")
            )
            .await
            .is_err()
        );
        let private = InterfaceArtifactFile::write(var.join("private"), "private", b"payload")
            .unwrap()
            .capture_bounded(65536, 65536)
            .unwrap()
            .rewrite_payload(b"changed capture")
            .unwrap();
        assert!(
            ctx.hand_system_emission(
                SystemInterfaceEmissionArtifact::Materialized(private),
                17,
                InterfaceId::new("target")
            )
            .await
            .is_err()
        );
    }
}
