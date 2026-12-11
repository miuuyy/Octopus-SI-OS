use super::*;
use octopus_file_storage::windows;
use std::fs::File;
use std::io::Read;
use std::os::windows::fs::MetadataExt;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Fingerprint {
    identity: (u64, u64),
    len: u64,
    written: u64,
    changed: i64,
}

impl Fingerprint {
    fn capture(file: &File) -> std::io::Result<Self> {
        let metadata = file.metadata()?;
        Ok(Self {
            identity: windows::identity(file)?,
            len: metadata.len(),
            written: metadata.last_write_time(),
            changed: windows::change_time(file)?,
        })
    }

    pub(crate) fn len(&self) -> u64 {
        self.len
    }
}

pub(crate) struct SafeDir {
    file: File,
    pub(crate) path: PathBuf,
}

pub(crate) struct FileRead {
    pub(crate) bytes: Vec<u8>,
    pub(crate) fingerprint: Fingerprint,
}

fn io(path: &Path, error: std::io::Error) -> CollectionError {
    if matches!(
        error.kind(),
        std::io::ErrorKind::InvalidData | std::io::ErrorKind::NotADirectory
    ) {
        CollectionError::UnsafePath(path.to_owned())
    } else {
        CollectionError::Io {
            path: path.to_owned(),
            source: error,
        }
    }
}

impl SafeDir {
    pub(crate) fn absolute(path: &Path) -> Result<Self> {
        let file = windows::open_directory(path).map_err(|e| io(path, e))?;
        Ok(Self {
            file,
            path: path.to_owned(),
        })
    }

    pub(crate) fn child(&self, name: &str, missing_ok: bool) -> Result<Option<Self>> {
        crate::schema::safe_id(name)?;
        let path = self.path.join(name);
        match windows::open_child(&self.file, name.as_ref(), true) {
            Ok(file) => Ok(Some(Self { file, path })),
            Err(e) if missing_ok && e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(io(&path, e)),
        }
    }

    pub(crate) fn fingerprint(&self) -> Result<Fingerprint> {
        Fingerprint::capture(&self.file).map_err(|e| io(&self.path, e))
    }

    pub(crate) fn same_identity(&self, other: &Self) -> Result<bool> {
        Ok(
            windows::identity(&self.file).map_err(|e| io(&self.path, e))?
                == windows::identity(&other.file).map_err(|e| io(&other.path, e))?,
        )
    }

    fn open_file(&self, name: &str) -> Result<(File, Fingerprint)> {
        crate::schema::safe_id(name)?;
        let path = self.path.join(name);
        let file =
            windows::open_child(&self.file, name.as_ref(), false).map_err(|e| io(&path, e))?;
        let fingerprint = Fingerprint::capture(&file).map_err(|e| io(&path, e))?;
        Ok((file, fingerprint))
    }

    pub(crate) fn read(&self, name: &str, limit: u64) -> Result<FileRead> {
        let (mut file, fingerprint) = self.open_file(name)?;
        let maximum = limit
            .checked_add(1)
            .ok_or(CollectionError::LimitExceeded("file bytes"))?;
        if fingerprint.len > limit {
            return Err(CollectionError::LimitExceeded("file bytes"));
        }
        let path = self.path.join(name);
        let mut bytes = Vec::new();
        (&mut file)
            .take(maximum)
            .read_to_end(&mut bytes)
            .map_err(|e| io(&path, e))?;
        if bytes.len() as u64 > limit {
            return Err(CollectionError::LimitExceeded("file bytes"));
        }
        if bytes.len() as u64 != fingerprint.len
            || Fingerprint::capture(&file).map_err(|e| io(&path, e))? != fingerprint
            || self.file_fingerprint(name)? != fingerprint
        {
            return Err(CollectionError::ChangedDuringRead);
        }
        Ok(FileRead { bytes, fingerprint })
    }

    pub(crate) fn file_fingerprint(&self, name: &str) -> Result<Fingerprint> {
        self.open_file(name).map(|(_, fingerprint)| fingerprint)
    }

    pub(crate) fn names(&self, limit: u32) -> Result<Vec<String>> {
        let coordination = octopus_file_storage::publication::COORDINATION_DIRECTORY;
        let entries = windows::names(&self.file, (limit as usize).saturating_add(1))
            .map_err(|e| io(&self.path, e))?;
        let mut names = Vec::new();
        for entry in entries {
            let name = entry
                .into_string()
                .map_err(|_| CollectionError::UnsafePath(self.path.clone()))?;
            if name == coordination {
                let child = self
                    .child(&name, false)?
                    .ok_or(CollectionError::ChangedDuringRead)?;
                windows::verify_private_directory_handle(&child.file)
                    .map_err(|e| io(&child.path, e))?;
                continue;
            }
            if names.len() >= limit as usize {
                return Err(CollectionError::LimitExceeded("entry count"));
            }
            crate::schema::safe_id(&name)?;
            names.push(name);
        }
        names.sort();
        Ok(names)
    }
}
