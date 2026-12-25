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
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct CleanStop {
    #[cfg(target_os = "macos")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    volume_uuid: Option<[u8; 16]>,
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

#[cfg(target_os = "macos")]
fn volume_uuid(root: &Path, device: u64) -> Option<[u8; 16]> {
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(root.join("movements.jsonl")).ok()?;
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() || metadata.dev() != device {
        return None;
    }
    let mut attributes = libc::attrlist {
        bitmapcount: libc::ATTR_BIT_MAP_COUNT,
        reserved: 0,
        commonattr: 0,
        volattr: libc::ATTR_VOL_INFO | libc::ATTR_VOL_UUID,
        dirattr: 0,
        fileattr: 0,
        forkattr: 0,
    };
    // Darwin returns a four-byte length followed by the requested UUID.
    let mut buffer = [0u8; 20];
    // SAFETY: the file stays open and both buffers remain valid for the call.
    let status = unsafe {
        libc::fgetattrlist(
            file.as_raw_fd(),
            std::ptr::addr_of_mut!(attributes).cast(),
            buffer.as_mut_ptr().cast(),
            buffer.len(),
            0,
        )
    };
    if status != 0 || buffer[..4] != (buffer.len() as u32).to_ne_bytes() {
        return None;
    }
    let uuid = buffer[4..].try_into().ok()?;
    (uuid != [0; 16]).then_some(uuid)
}

impl CleanStop {
    fn matches(&mut self, root: &Path) -> io::Result<bool> {
        let current = stamp(root)?;
        #[cfg(target_os = "macos")]
        if let Some(volume) = self.volume_uuid {
            if volume_uuid(root, current.0) != Some(volume) {
                return Ok(false);
            }
            // Device numbers can change at reboot. Normalize only after
            // proving volume identity, including for the clean-to-live hash.
            self.ledger.0 = current.0;
        }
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
        let mut bytes = Vec::new();
        const LIMIT: u64 = 8 * 1024 * 1024;
        if file.metadata()?.is_file() {
            file.take(LIMIT + 1).read_to_end(&mut bytes)?;
        }
        if let (Some(frontier), Some(root)) = (frontier, &self.durable_root)
            && bytes.len() as u64 <= LIMIT
            && let Ok(mut saved) = serde_json::from_slice::<CleanStop>(&bytes)
            && saved.matches(root)?
        {
            #[cfg(unix)]
            let original_count = saved.sleepers.len();
            self.cold_sleep = saved.sleepers.into_iter()
                .filter(|(id, point)| {
                    point.through <= frontier.rows
                        && frontier.latest.get(id).is_none_or(|n| *n < point.through)
                }).collect();
            #[cfg(unix)]
            if !self.cold_sleep.is_empty() {
                let mut saved = CleanStop { sleepers: self.cold_sleep.clone(), ..saved };
                let unchanged = original_count == saved.sleepers.len() && saved.prefix_blake3.is_some();
                #[cfg(target_os = "macos")]
                let unchanged = if saved.volume_uuid.is_none() {
                    saved.volume_uuid = volume_uuid(root, saved.ledger.0);
                    unchanged && saved.volume_uuid.is_none()
                } else {
                    unchanged
                };
                if unchanged {
                    self.sleep_journal.published = saved.sleepers.keys().cloned().collect();
                    self.sleep_journal.receipt = Some(saved);
                    return Ok(());
                }
                if saved.prefix_blake3.is_none() {
                    let hash = hash_prefix(&root.join("movements.jsonl"), Some(saved.ledger.2), None)?;
                    if hash.stamp != saved.ledger {
                        self.cold_sleep.clear();
                        std::fs::remove_file(&path)?;
                        return octopus_file_storage::sync_directory_all(path.parent().unwrap());
                    }
                    saved.prefix_blake3 = Some(hash.hasher.finalize().to_hex().to_string());
                    self.sleep_journal.hashed = Some(hash);
                }
                return self.replace_or_disarm_sleep(saved);
            }
        }
        #[cfg(unix)]
        std::fs::remove_file(&path)?;
        #[cfg(windows)]
        octopus_file_storage::windows::remove_file(&path)?;
        octopus_file_storage::sync_directory_all(path.parent().unwrap())
    }

    fn sleepers(&self) -> BTreeMap<InterfaceId, SleepPoint> {
        let mut sleepers = self.cold_sleep.clone();
        for (id, life) in &self.lifted {
            #[cfg(unix)]
            if life.held_sockets.is_some() { continue; }
            if life.sleeping && let Some(through) = life.asleep_through
            {
                sleepers.insert(
                    id.clone(),
                    SleepPoint {
                        through,
                        fingerprint: life.fingerprint,
                    },
                );
            }
        }
        sleepers
    }

    pub(super) fn remember_sleep(&mut self) -> io::Result<()> {
        let Some(root) = &self.durable_root else {
            return Ok(());
        };
        let sleepers = self.sleepers();
        #[cfg(unix)]
        if sleepers.is_empty() { return self.disarm_live_sleep(); }
        if !sleepers.is_empty() {
            let ledger = stamp(root)?;
            self.write_sleep(&CleanStop {
                #[cfg(target_os = "macos")]
                volume_uuid: volume_uuid(root, ledger.0),
                ledger,
                prefix_blake3: None,
                sleepers,
            })?;
        }
        Ok(())
    }

    fn write_sleep(&self, cache: &CleanStop) -> io::Result<()> {
        let bytes = serde_json::to_vec(cache)?;
        if bytes.len() > 8 * 1024 * 1024 {
            return Err(io::Error::other("sleep checkpoint exceeds size limit"));
        }
        let path = self.sleep_cache();
        #[cfg(windows)]
        let mut f = octopus_file_storage::windows::create_private_file(&path)?;
        #[cfg(unix)]
        let mut f = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
        f.write_all(&bytes)?;
        #[cfg(unix)]
        f.as_file_mut().sync_all()?;
        #[cfg(windows)]
        f.sync_all()?;
        #[cfg(unix)]
        f.persist(&path).map_err(|error| error.error)?;
        octopus_file_storage::sync_directory_all(path.parent().unwrap())
    }

    #[cfg(unix)]
    fn publish_sleep(&mut self, cache: CleanStop) -> io::Result<()> {
        self.sleep_journal.published.extend(cache.sleepers.keys().cloned());
        self.sleep_journal.receipt = None;
        self.write_sleep(&cache)?;
        self.sleep_journal.published.retain(|id| cache.sleepers.contains_key(id));
        self.sleep_journal.receipt = Some(cache);
        Ok(())
    }

    #[cfg(unix)]
    fn replace_or_disarm_sleep(&mut self, cache: CleanStop) -> io::Result<()> {
        if let Err(error) = self.publish_sleep(cache) {
            tracing::warn!(%error, "could not replace sleep checkpoint; invalidating it before lift");
            self.disarm_live_sleep()?;
        }
        Ok(())
    }

    #[cfg(unix)]
    pub(super) fn retain_sleep(&mut self, keep: impl Fn(&InterfaceId) -> bool) -> io::Result<()> {
        if let Some(mut cache) = self.sleep_journal.receipt.take() {
            cache.sleepers.retain(|id, _| keep(id));
            if !cache.sleepers.is_empty() {
                return self.replace_or_disarm_sleep(cache);
            }
        }
        self.disarm_live_sleep()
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
        self.sleep_journal.receipt = None;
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
        self.publish_sleep(CleanStop {
            #[cfg(target_os = "macos")]
            volume_uuid: volume_uuid(&root, ledger.0),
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
    receipt: Option<CleanStop>,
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
