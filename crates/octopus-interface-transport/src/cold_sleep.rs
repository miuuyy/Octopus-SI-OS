use super::*;
use serde::{Deserialize, Serialize};
use std::io::{self, Read, Write};

/// From the canonical boot fold, including any recovered tail, before live wakes take over.
#[derive(Default, Debug)]
pub struct BootMovementFrontier {
    rows: u64,
    pub(super) routes: Option<BootRoutes>,
    latest: BTreeMap<InterfaceId, u64>,
}

impl BootMovementFrontier {
    pub fn from_movements(rows: &[octopus_ledger::Movement]) -> Self {
        let mut latest = BTreeMap::new();
        for row in rows {
            for target in movement_readers(row) {
                latest.insert(target, row.seq.0);
            }
        }
        Self {
            rows: rows.len() as u64,
            routes: None,
            latest,
        }
    }
}

pub const BOOT_READER_ENV: &str = "OCTOPUS_VERIFIED_READER_PREFIX";
#[cfg(unix)]
const RECENT_DELIVERIES: usize = 32;

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Boundary {
    rows: u64,
    bytes: u64,
    device: u64,
    inode: u64,
    ctime: (i64, i64),
}

#[derive(Default, Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Deliveries {
    // First coordinate for which this list is exhaustive.
    after_omitted: (u64, u64),
    recent: std::collections::VecDeque<(u64, u64, u64)>,
}

#[derive(Debug)]
pub(super) struct BootRoutes {
    boundary: Boundary,
    destinations: BTreeMap<InterfaceId, Deliveries>,
    emitted: BTreeMap<InterfaceId, u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VerifiedReaderPrefix {
    interface: InterfaceId,
    boundary: Boundary,
    deliveries: Deliveries,
    emitted: u64,
}

impl BootMovementFrontier {
    /// Built once under the writer's exclusive boot fold. Only the exact
    /// folder's bounded suffix and count ever leave the host.
    #[cfg(unix)]
    pub fn from_durable_movements(
        rows: &[octopus_ledger::Movement],
        log: &impl octopus_ledger::MovementLog,
        metadata: &std::fs::Metadata,
    ) -> io::Result<Self> {
        use std::os::unix::fs::MetadataExt;
        let mut frontier = Self {
            rows: rows.len() as u64,
            ..Self::default()
        };
        let invalid =
            || io::Error::other("boot movement fold disagrees with durable row boundaries");
        if rows.len() != log.len() || Some(metadata.len()) != log.durable_end_offset() {
            return Err(invalid());
        }
        let mut routes = BootRoutes {
            boundary: Boundary {
                rows: frontier.rows,
                bytes: metadata.len(),
                device: metadata.dev(),
                inode: metadata.ino(),
                ctime: (metadata.ctime(), metadata.ctime_nsec()),
            },
            destinations: BTreeMap::new(),
            emitted: BTreeMap::new(),
        };
        let mut end = 0;
        for (i, row) in rows.iter().enumerate() {
            let (start, next) = log.durable_row_byte_range(row.seq).ok_or_else(invalid)?;
            if row.seq.0 != i as u64 || start != end || next <= start {
                return Err(invalid());
            }
            end = next;
            for id in movement_readers(row) {
                frontier.latest.insert(id, row.seq.0);
            }
            let octopus_ledger::Endpoint::Interface(from) = &row.from;
            *routes.emitted.entry(from.clone()).or_default() += 1;
            if row.kind != octopus_ledger::MovementKind::InterfaceOutbound {
                continue;
            }
            let octopus_ledger::Endpoint::Interface(to) = &row.to;
            let window = routes.destinations.entry(to.clone()).or_default();
            if window.recent.len() == RECENT_DELIVERIES {
                let (seq, _, offset) = window.recent.pop_front().unwrap();
                window.after_omitted = (seq + 1, offset);
            }
            window.recent.push_back((row.seq.0, start, end));
        }
        if end != metadata.len() {
            return Err(invalid());
        }
        frontier.routes = Some(routes);
        Ok(frontier)
    }

    pub fn for_reader(&self, id: &InterfaceId) -> Option<VerifiedReaderPrefix> {
        self.routes.as_ref().map(|routes| routes.for_reader(id))
    }
}

impl BootRoutes {
    #[cfg(unix)]
    pub(super) fn rows(&self) -> u64 {
        self.boundary.rows
    }

    pub(super) fn for_reader(&self, id: &InterfaceId) -> VerifiedReaderPrefix {
        VerifiedReaderPrefix {
            interface: id.clone(),
            boundary: self.boundary,
            deliveries: self.destinations.get(id).cloned().unwrap_or_default(),
            emitted: self.emitted.get(id).copied().unwrap_or(0),
        }
    }
}

impl VerifiedReaderPrefix {
    /// While this writer is live its ledger is append-only. A replaced,
    /// truncated or changed equal-length file cannot use this prefix.
    pub fn matches(&self, id: &InterfaceId, metadata: &std::fs::Metadata) -> bool {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let b = &self.boundary;
            &self.interface == id
                && b.device == metadata.dev()
                && b.inode == metadata.ino()
                && metadata.is_file()
                && (metadata.len() > b.bytes
                    || metadata.len() == b.bytes
                        && b.ctime == (metadata.ctime(), metadata.ctime_nsec()))
        }
        #[cfg(not(unix))]
        {
            let _ = (id, metadata);
            false
        }
    }

    pub fn emission_count(&self) -> (u64, u64, u64) {
        (self.boundary.rows, self.boundary.bytes, self.emitted)
    }

    /// The caller checks its current row against its actual cursor before
    /// seeking. Never skip an addressed row, including a yet-uncommitted one.
    pub fn foreign_gap(&self, seq: u64, offset: u64, end: u64) -> Option<(u64, u64)> {
        if self.boundary.bytes > end
            || seq >= self.boundary.rows
            || seq < self.deliveries.after_omitted.0
            || offset < self.deliveries.after_omitted.1
        {
            return None;
        }
        let next = self.deliveries.recent.iter().find(|r| r.0 >= seq).map_or(
            (self.boundary.rows, self.boundary.bytes),
            |&(s, start, _)| (s, start),
        );
        (seq < next.0 && offset < next.1).then_some(next)
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SleepPoint {
    pub fingerprint: ContentHash,
    pub through: u64,
    #[cfg(unix)]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub socket_only: bool,
}

impl SleepPoint {
    pub(super) fn socket_only(&self) -> bool {
        #[cfg(unix)]
        { self.socket_only }
        #[cfg(not(unix))]
        { false }
    }
}

#[cfg(unix)]
fn control_socket(home: &Path, interface: &InterfaceId) -> PathBuf {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(interface.as_str().as_bytes());
    home.join("app-server-control").join(format!("{}.sock", hex::encode(&digest[..12])))
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct CleanStop {
    ledger: (u64, u64, u64, i64, i64),
    #[serde(default, skip_serializing_if = "Option::is_none")]
    prefix_blake3: Option<String>,
    sleepers: BTreeMap<InterfaceId, SleepPoint>,
}

#[cfg(unix)]
fn stamp(root: &Path) -> io::Result<(u64, u64, u64, i64, i64)> {
    use std::os::unix::fs::MetadataExt;
    let m = std::fs::metadata(root.join("movements.jsonl"))?;
    Ok((m.dev(), m.ino(), m.len(), m.ctime(), m.ctime_nsec()))
}

#[cfg(windows)]
fn stamp(root: &Path) -> io::Result<(u64, u64, u64, i64, i64)> {
    use octopus_file_storage::windows;
    use std::os::windows::fs::MetadataExt;
    let file = windows::open_regular(&root.join("movements.jsonl"))?;
    let metadata = file.metadata()?;
    let (volume, index) = windows::identity(&file)?;
    Ok((volume, index, metadata.len(), windows::change_time(&file)?, metadata.last_write_time() as i64))
}

impl CleanStop {
    fn matches(&self, root: &Path) -> io::Result<bool> {
        let current = stamp(root)?;
        if self.prefix_blake3.is_none() {
            return Ok(self.ledger == current);
        }
        #[cfg(windows)]
        return Ok(false);
        #[cfg(unix)]
        Ok(current.0 == self.ledger.0
            && current.1 == self.ledger.1
            && current.2 >= self.ledger.2
            && (current.2 > self.ledger.2 || current == self.ledger)
            && hash_prefix(&root.join("movements.jsonl"), Some(self.ledger.2), None)
                .is_ok_and(|hash| Some(hash.hasher.finalize().to_hex().as_str()) == self.prefix_blake3.as_deref()))
    }
}

impl InterfaceActivationReconciler {
    fn sleep_cache(&self) -> PathBuf {
        self.octopus_home.join("state/life-clean-stop.json")
    }

    pub(super) fn restore_sleep(
        &mut self,
        frontier: Option<BootMovementFrontier>,
    ) -> io::Result<()> {
        let path = self.sleep_cache();
        #[cfg(unix)]
        let opened = {
            use std::os::unix::fs::OpenOptionsExt;
            std::fs::OpenOptions::new().read(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK).open(&path)
        };
        #[cfg(windows)]
        let opened = octopus_file_storage::windows::open_regular(&path);
        let file = match opened {
            Ok(f) => f,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e),
        };
        // Consume the cache durably before any lift; a crash now costs a cold start.
        #[cfg(unix)]
        std::fs::remove_file(&path)?;
        #[cfg(windows)]
        octopus_file_storage::windows::remove_file(&path)?;
        octopus_file_storage::sync_directory_all(path.parent().unwrap())?;
        let Some(frontier) = frontier else {
            return Ok(());
        };
        let Some(root) = &self.durable_root else {
            return Ok(());
        };
        if !file.metadata()?.is_file() {
            return Ok(());
        }
        const LIMIT: u64 = 8 * 1024 * 1024;
        let mut bytes = Vec::new();
        file.take(LIMIT + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 <= LIMIT
            && let Ok(saved) = serde_json::from_slice::<CleanStop>(&bytes)
            && saved.matches(root)?
        {
            self.cold_sleep = saved.sleepers.into_iter()
                .filter(|(id, point)| {
                    point.socket_only() || point.through <= frontier.rows
                        && frontier.latest.get(id).is_none_or(|n| *n < point.through)
                }).collect();
        }
        Ok(())
    }

    fn sleepers(&self) -> BTreeMap<InterfaceId, SleepPoint> {
        let mut sleepers = self.cold_sleep.clone();
        for (id, life) in &self.lifted {
            if !life.sleeping {
                continue;
            }
            #[cfg(unix)]
            if let Some(held) = &life.held_sockets {
                if life.asleep_through.is_none()
                    && held.single_path.as_ref() == Some(&control_socket(&self.octopus_home, id))
                {
                    sleepers.insert(id.clone(), SleepPoint {
                        through: 0, fingerprint: life.fingerprint, socket_only: true,
                    });
                }
                continue;
            }
            if let Some(through) = life.asleep_through {
                sleepers.insert(id.clone(), SleepPoint {
                    through,
                    fingerprint: life.fingerprint,
                    #[cfg(unix)]
                    socket_only: false,
                });
            }
        }
        sleepers
    }

    #[cfg(unix)]
    pub(super) async fn restore_socket(
        &mut self,
        interface: &InterfaceId,
        fingerprint: ContentHash,
        socket_roots: Vec<PathBuf>,
    ) -> Result<(), String> {
        let path = control_socket(&self.octopus_home, interface);
        let lift_id = self.next_lift_id;
        self.next_lift_id = lift_id.checked_add(1).ok_or("interface life lift id overflowed")?;
        // A checkpoint is not a live handoff. Never rename over a listener
        // another process may have opened since the previous host stopped.
        use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
        let root = socket_roots.iter().find(|root| Some(root.as_path()) == path.parent())
            .ok_or("control socket is outside the host's socket roots")?;
        let directory = std::fs::symlink_metadata(root).map_err(|e| e.to_string())?;
        if !directory.is_dir() {
            return Err("control socket root is not a directory".into());
        }
        if directory.permissions().mode() & 0o777 != 0o700 {
            std::fs::set_permissions(root, std::fs::Permissions::from_mode(0o700))
                .map_err(|e| e.to_string())?;
        }
        match std::fs::symlink_metadata(&path) {
            Ok(previous) if previous.file_type().is_socket() => {
                match tokio::net::UnixStream::connect(&path).await {
                    Ok(_) => return Err("control socket already has a listener".into()),
                    Err(error) if error.kind() == io::ErrorKind::ConnectionRefused => {
                        let current = std::fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
                        if (current.dev(), current.ino()) != (previous.dev(), previous.ino()) {
                            return Err("control socket changed during recovery".into());
                        }
                        std::fs::remove_file(&path).map_err(|e| e.to_string())?;
                    }
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                    Err(error) => return Err(error.to_string()),
                }
            }
            Ok(_) => return Err("control socket path is not a socket".into()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
        }
        let listener = std::os::unix::net::UnixListener::bind(&path).map_err(|e| e.to_string())?;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))
            .map_err(|e| e.to_string())?;
        let held = hold_sockets(interface, lift_id, vec![(path, listener, Vec::new())], self.life_exit_tx.clone())?;
        self.lifted.insert(interface.clone(), LiftedInterfaceLife {
            lift_id,
            fingerprint,
            cancel: self.root_cancel.child_token(),
            handle: None,
            started_at: Instant::now(),
            restart_attempt: 0,
            died_at: None,
            retry_not_before: None,
            waking: false,
            ended: true,
            sleeping: true,
            woken: false,
            asleep_through: None,
            socket_roots,
            held_sockets: Some(held),
        });
        Ok(())
    }

    pub(super) fn remember_sleep(&mut self) -> io::Result<()> {
        #[cfg(unix)]
        self.disarm_live_sleep()?;
        let Some(root) = &self.durable_root else {
            return Ok(());
        };
        let sleepers = self.sleepers();
        if !sleepers.is_empty() {
            self.write_sleep(&CleanStop {
                ledger: stamp(root)?,
                prefix_blake3: None,
                sleepers,
            })?;
        }
        Ok(())
    }

    fn write_sleep(&self, cache: &CleanStop) -> io::Result<()> {
        #[cfg(unix)]
        use std::os::unix::fs::OpenOptionsExt;
        // A missing/torn receipt costs cold lifts. Never open an existing
        // inode for truncation, and never run a covered life before disarm.
        let bytes = serde_json::to_vec(cache)?;
        if bytes.len() > 8 * 1024 * 1024 {
            return Err(io::Error::other("sleep checkpoint exceeds size limit"));
        }
        let path = self.sleep_cache();
        #[cfg(windows)]
        let mut f = octopus_file_storage::windows::create_private_file(&path)?;
        #[cfg(unix)]
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)?;
        f.write_all(&bytes)?;
        f.sync_all()?;
        octopus_file_storage::sync_directory_all(path.parent().unwrap())
    }

    #[cfg(unix)]
    pub(super) fn disarm_live_sleep(&mut self) -> io::Result<()> {
        if self.sleep_journal.published.is_empty() {
            return Ok(());
        }
        let path = self.sleep_cache();
        match std::fs::remove_file(&path) {
            Ok(()) => (),
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            Err(e) => return Err(e),
        }
        std::fs::File::open(path.parent().unwrap())?.sync_all()?;
        self.sleep_journal.published.clear();
        Ok(())
    }

    #[cfg(unix)]
    pub(super) fn defer_sleep_checkpoint(&mut self) {
        if self.sleep_journal.scheduled
            || self.boot_routes.is_none()
            || self.root_cancel.is_cancelled()
        {
            return;
        }
        self.sleep_journal.scheduled = true;
        let events = self.life_exit_tx.clone();
        let cancel = self.root_cancel.clone();
        tokio::spawn(async move {
            tokio::select! {
                _ = cancel.cancelled() => (),
                _ = tokio::time::sleep(Duration::from_secs(60)) => { let _ = events.send(InterfaceLifeEvent::SaveSleep); }
            }
        });
    }

    #[cfg(unix)]
    pub(super) async fn save_historical_sleep(&mut self, boot_rows: u64) -> io::Result<()> {
        let Some(root) = self.durable_root.clone() else {
            return Ok(());
        };
        let mut sleepers = self.sleepers();
        sleepers.retain(|id, point| {
            // Do not turn a recent workload (or a claimed future through_seq)
            // into a cold sleeper. The next boot folds actual addressed wakes.
            if point.socket_only() { return true; }
            point.through = point.through.min(boot_rows);
            self.latest_movements
                .get(id)
                .is_none_or(|seq| *seq < point.through)
        });
        if sleepers.is_empty() {
            return self.disarm_live_sleep();
        }
        let path = root.join("movements.jsonl");
        let previous = self.sleep_journal.hashed.take();
        // One streaming hash in the *supervisor*, reused incrementally on
        // appends, not a JSON decode or full-file hash in each life.
        let state = tokio::task::spawn_blocking(move || hash_prefix(&path, None, previous))
            .await
            .map_err(io::Error::other)??;
        let ledger = state.stamp;
        let prefix_blake3 = Some(state.hasher.finalize().to_hex().to_string());
        self.sleep_journal.hashed = Some(state);
        self.disarm_live_sleep()?;
        // A failed sync has uncertain publication. Remember this superset
        // before writing, so even that case must disarm before a matching lift.
        self.sleep_journal
            .published
            .extend(sleepers.keys().cloned());
        self.write_sleep(&CleanStop {
            ledger,
            prefix_blake3,
            sleepers,
        })
    }
}

#[cfg(unix)]
#[derive(Default)]
pub(super) struct SleepJournal {
    pub published: BTreeSet<InterfaceId>,
    pub scheduled: bool,
    hashed: Option<PrefixHash>,
}

#[cfg(unix)]
struct PrefixHash {
    stamp: (u64, u64, u64, i64, i64),
    hasher: blake3::Hasher,
}

#[cfg(unix)]
fn hash_prefix(
    path: &Path,
    end: Option<u64>,
    previous: Option<PrefixHash>,
) -> io::Result<PrefixHash> {
    use std::io::{Seek, SeekFrom};
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    let mut f = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let m = f.metadata()?;
    let end = end.unwrap_or(m.len());
    if !m.is_file() || end > m.len() {
        return Err(io::Error::other("sleep prefix is not present"));
    }
    let stamp = (m.dev(), m.ino(), end, m.ctime(), m.ctime_nsec());
    let mut prev = previous
        .filter(|p| {
            p.stamp == stamp || p.stamp.0 == stamp.0 && p.stamp.1 == stamp.1 && p.stamp.2 < end
        })
        .unwrap_or_else(|| PrefixHash {
            stamp: (0, 0, 0, 0, 0),
            hasher: blake3::Hasher::new(),
        });
    f.seek(SeekFrom::Start(prev.stamp.2))?;
    let length = end - prev.stamp.2;
    if io::copy(&mut f.take(length), &mut prev.hasher)? != length {
        return Err(io::Error::other("sleep prefix shrank during hashing"));
    }
    prev.stamp = stamp;
    Ok(prev)
}
