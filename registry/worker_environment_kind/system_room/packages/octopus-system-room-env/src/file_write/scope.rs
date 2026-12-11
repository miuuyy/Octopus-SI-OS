use super::{
    AbsPath, WriteGuard, canonicalize_declared_path, configured_write_roots, open_regular,
};
use std::io::Read;
use std::path::{Path, PathBuf};

pub(crate) struct PublicationScope {
    roots: Vec<AbsPath>,
    pub(super) limit: u64,
    #[cfg(windows)]
    pub(crate) delegated: bool,
}

impl PublicationScope {
    pub(crate) fn new(values: &[PathBuf], limit: u64) -> Result<Self, String> {
        #[cfg(windows)]
        let delegated = {
            let restricted = octopus_verifiers::windows_process::restricted_parent()
                .map_err(|error| format!("cannot check Windows process authority: {error}"))?;
            let connected = octopus_file_storage::windows::has_publication_broker();
            if restricted != connected {
                return Err(
                    "file publication on Windows requires matching process authority and broker"
                        .into(),
                );
            }
            connected
        };
        #[cfg(windows)]
        if delegated {
            if values.is_empty() {
                return Err("file publication requires a declared root".into());
            }
            let roots = values
                .iter()
                .map(|root| AbsPath::new(root).map_err(|error| error.to_string()))
                .collect::<Result<Vec<_>, _>>()?;
            return Ok(Self {
                roots,
                limit,
                delegated,
            });
        }
        Ok(Self {
            roots: configured_write_roots(values)?,
            limit,
            #[cfg(windows)]
            delegated,
        })
    }

    pub(crate) fn resolve(&self, path: &Path) -> Result<AbsPath, String> {
        if !path.is_absolute() {
            return Err(format!(
                "file.write path must be absolute: {}",
                path.display()
            ));
        }
        #[cfg(windows)]
        if self.delegated {
            use octopus_file_storage::windows::{is_delegated_publication_target, normalize};
            let normalized = normalize(path).map_err(|error| error.to_string())?;
            super::reject_publication_metadata(&normalized)?;
            let path = AbsPath::new(&normalized).map_err(|error| error.to_string())?;
            self.require_root(&path)?;
            if !is_delegated_publication_target(path.as_path()).map_err(|error| {
                format!(
                    "file publication target '{}' was not authorized: {error}",
                    path.as_str()
                )
            })? {
                return Err("file publication authority is no longer connected".into());
            }
            return Ok(path);
        }
        let resolved = canonicalize_declared_path(path)?;
        self.require_root(&resolved)?;
        Ok(resolved)
    }

    fn require_root(&self, path: &AbsPath) -> Result<(), String> {
        if !self.roots.iter().any(|root| path.is_within(root)) {
            return Err(format!(
                "file.write refused closed: path '{}' is outside this room's permission for [{}]",
                path.as_str(),
                self.roots
                    .iter()
                    .map(AbsPath::as_str)
                    .collect::<Vec<_>>()
                    .join(", ")
            ));
        }
        Ok(())
    }

    pub(super) fn evidence_path(&self, _declared: &Path, resolved: &Path) -> PathBuf {
        #[cfg(windows)]
        if self.delegated {
            return _declared.to_owned();
        }
        resolved.to_owned()
    }

    pub(crate) fn is_root(&self, path: &AbsPath) -> bool {
        self.roots.contains(path)
    }

    pub(super) fn preimage(&self, path: &Path) -> Result<Option<Vec<u8>>, String> {
        #[cfg(windows)]
        if self.delegated {
            return octopus_file_storage::windows::delegated_preimage(path, self.limit).map_err(
                |error| format!("cannot read delegated file '{}': {error}", path.display()),
            );
        }
        match open_regular(path) {
            Ok(file) => {
                let mut bytes = Vec::new();
                file.take(
                    self.limit
                        .checked_add(1)
                        .ok_or("file.write read limit overflow")?,
                )
                .read_to_end(&mut bytes)
                .map_err(|error| error.to_string())?;
                if bytes.len() as u64 > self.limit {
                    return Err("file.write target exceeds host payload limit".into());
                }
                Ok(Some(bytes))
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(format!(
                "file.write could not read existing target '{}': {error}",
                path.display()
            )),
        }
    }

    pub(super) fn acquire(
        &self,
        target: &Path,
        before_hash: Option<&str>,
        operation: &str,
    ) -> Result<WriteGuard, String> {
        let guard = if before_hash.is_none() {
            WriteGuard::acquire_creating_operation(target, operation)
        } else {
            WriteGuard::acquire_operation(target, false, operation)
        }
        .map_err(|error| {
            format!(
                "file.write publication ownership at '{}' failed: {error}",
                target.display()
            )
        })?;
        if self.resolve(target)?.as_path() != target {
            return Err(format!(
                "file.write target '{}' changed its granted root before publication",
                target.display()
            ));
        }
        Ok(guard)
    }
}
