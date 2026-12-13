use super::*;
use crate::windows::{self, ObjectLock};
use std::ops::Deref;
pub(super) use windows::{create_directory, create_private_directory as private_directory};

pub(super) struct Metadata {
    native: std::fs::Metadata,
    pub(super) identity: FileIdentity,
    pub(super) changed: i64,
}

impl Deref for Metadata {
    type Target = std::fs::Metadata;
    fn deref(&self) -> &Self::Target {
        &self.native
    }
}

pub(super) fn normalize_all(paths: &[PathBuf]) -> io::Result<Vec<PathBuf>> {
    paths.iter().map(|p| windows::normalize(p)).collect()
}

pub(super) fn mode(metadata: &std::fs::Metadata) -> u32 {
    if metadata.permissions().readonly() {
        0o444
    } else {
        0o666
    }
}

pub(super) fn handle_metadata(file: &File) -> io::Result<Metadata> {
    let (device, inode) = windows::identity(file)?;
    Ok(Metadata {
        native: file.metadata()?,
        identity: FileIdentity { device, inode },
        changed: windows::change_time(file)?,
    })
}

pub(super) fn entry_metadata(path: impl AsRef<Path>) -> io::Result<Metadata> {
    handle_metadata(&windows::inspect(path.as_ref())?)
}

pub(super) fn hard_link(source: impl AsRef<Path>, destination: impl AsRef<Path>) -> io::Result<()> {
    windows::hard_link(source.as_ref(), destination.as_ref())
        .map_err(|error| windows::operation(destination.as_ref(), "retain hard link", error))
}

pub(super) fn replace(source: impl AsRef<Path>, destination: impl AsRef<Path>) -> io::Result<()> {
    windows::rename(source.as_ref(), destination.as_ref(), true).map_err(|error| {
        windows::operation(destination.as_ref(), "rename publication entry", error)
    })
}

pub(super) fn remove_file(path: impl AsRef<Path>) -> io::Result<()> {
    windows::remove_file(path.as_ref())
        .map_err(|error| windows::operation(path.as_ref(), "remove publication entry", error))
}

pub(super) fn lock(file: &File, exclusive: bool, wait: bool) -> io::Result<ObjectLock> {
    let (device, inode) = windows::identity(file)?;
    ObjectLock::acquire(device, inode, exclusive, wait)
}

pub(super) struct NameLock {
    pub(super) path: PathBuf,
    identity: FileIdentity,
    directory: bool,
    _guard: ObjectLock,
}

impl NameLock {
    pub(super) fn existing(
        path: PathBuf,
        exclusive: bool,
        directory: bool,
        wait: bool,
    ) -> io::Result<Self> {
        let file = windows::inspect(&path)?;
        let identity = handle_metadata(&file)?.identity;
        let held = Self {
            _guard: lock(&file, exclusive, wait)?,
            path,
            identity,
            directory,
        };
        held.verify()?;
        Ok(held)
    }
    pub(super) fn identity(&self) -> io::Result<FileIdentity> {
        self.verify()?;
        Ok(self.identity.clone())
    }
    pub(super) fn verify(&self) -> io::Result<()> {
        let current = entry_metadata(&self.path)?;
        if current.is_dir() != self.directory || current.identity != self.identity {
            return Err(invalid("publication namespace entry changed while held"));
        }
        Ok(())
    }
}

pub(super) mod decimal {
    use serde::{Deserialize, Deserializer, Serializer, de::Error};
    pub fn serialize<S: Serializer>(number: &u64, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(number)
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u64, D::Error> {
        let text = String::deserialize(deserializer)?;
        let value = text.parse::<u64>().map_err(Error::custom)?;
        if value.to_string() != text {
            return Err(Error::custom(
                "expected canonical unsigned decimal file identity",
            ));
        }
        Ok(value)
    }
}

pub(super) mod relative {
    use serde::{Deserialize, Deserializer, Serializer, de::Error};
    use std::path::{Path, PathBuf};
    pub fn serialize<S: Serializer>(path: &Path, serializer: S) -> Result<S::Ok, S::Error> {
        let text = path
            .to_str()
            .ok_or_else(|| serde::ser::Error::custom("non-Unicode relative path"))?;
        serializer.serialize_str(&text.replace('\\', "/"))
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<PathBuf, D::Error> {
        let text = String::deserialize(deserializer)?;
        if text.contains('\\') || text.split('/').any(|part| matches!(part, "" | "." | "..")) {
            return Err(Error::custom("expected a slash-separated relative path"));
        }
        Ok(PathBuf::from(text.replace('/', "\\")))
    }
}

#[test]
fn windows_publication_waits_for_open_handles_and_never_replaces_an_existing_generation() {
    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("staging");
    let target = temp.path().join("published");
    std::fs::create_dir(&source).unwrap();
    let input = source.join("input");
    std::fs::write(&input, b"value").unwrap();
    let hold = |file: File| std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(90));
        drop(file);
    });
    let writer = hold(windows::open_regular_rw(&input).unwrap());
    let reader = windows::open_stable_reader(&input).unwrap();
    writer.join().unwrap();
    let expected = windows::identity(&reader).unwrap();
    let observed = hold(reader);
    windows::publish_staged_directory(&source, &target).unwrap();
    observed.join().unwrap();
    let file = windows::open_regular(&target.join("input")).unwrap();
    assert_eq!(windows::identity(&file).unwrap(), expected);
    std::fs::create_dir(&source).unwrap();
    assert!(windows::publish_staged_directory(&source, &target).is_err());
    assert!(source.is_dir());
    assert_eq!(std::fs::read(target.join("input")).unwrap(), b"value");
}

#[test]
fn windows_publication_retains_evidence_through_reclamation() {
    let temp = tempfile::tempdir().unwrap();
    let root = windows::normalize(temp.path()).unwrap();
    windows::prepare_publication_lock(&root).unwrap();
    let existing = root.join("existing.json");
    assert_eq!(
        windows::open_regular_rw(&existing).unwrap_err().kind(),
        io::ErrorKind::NotFound
    );
    std::fs::write(&existing, b"old").unwrap();
    let mut output = windows::open_regular_rw(&existing).unwrap();
    output.write_all(b"new").unwrap();
    crate::sync_ordered(&output).unwrap();
    drop(output);
    assert_eq!(std::fs::read(&existing).unwrap(), b"new");
    let source = root.join("пакет");
    let record = source.join("data").join("record.json");
    let first = publish(&record, "first", None, b"first").unwrap();
    assert_eq!(first.outcome, PublicationOutcome::Applied);
    assert!(windows::open_regular(&record.with_file_name("record.json:stream")).is_err());
    let reader = ReadGuard::try_acquire(std::slice::from_ref(&record), &[]).unwrap();
    assert_eq!(
        directory_lock(&source, true, false).err().unwrap().kind(),
        io::ErrorKind::WouldBlock
    );
    reader.verify().unwrap();
    drop(reader);
    let second = publish(&record, "second", first.after_hash.as_deref(), b"second").unwrap();
    assert_eq!(second.outcome, PublicationOutcome::Applied);
    assert_eq!(std::fs::read(&record).unwrap(), b"second");
    let canonical = std::fs::canonicalize(&source).unwrap();
    let expected = snapshot_directory(&canonical, DigestAlgorithm::Sha256).unwrap();
    let json = serde_json::to_value(&expected).unwrap();
    assert_eq!(json["entries"][1]["relative_path"], "data/record.json");
    assert!(json["identity"]["inode"].is_string());
    assert_eq!(
        serde_json::from_value::<DirectoryPreimage>(json).unwrap(),
        expected
    );
    let movement = DirectoryMove {
        source,
        destination: root.join("retired"),
        expected,
    };
    let result = publish_directory_moves("retire", std::slice::from_ref(&movement)).unwrap();
    assert_eq!(
        result.receipts[0].outcome,
        PublicationOutcome::Applied,
        "{result:?}"
    );
    reclaim_directory(
        &movement.destination,
        &result.receipts[0],
        &movement.expected,
    )
    .unwrap();
    assert!(!movement.destination.exists());
    assert_eq!(read_receipt(&record, "second").unwrap(), Some(second));
    windows::publication::exercise_broker(&root).unwrap();
}
