use std::path::{Path, PathBuf};

use octopus_ledger::{ArtifactRef, ContentHash};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DeleteArgs {
    pub deletes: Vec<DeleteEntry>,
    #[serde(default)]
    pub empty_directories: Vec<PathBuf>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DeleteEntry {
    pub path: PathBuf,
    pub expected_before_hash: String,
}

pub fn effect_root(durable_var: &Path) -> PathBuf {
    durable_var.join("file-write-effects")
}

pub struct PublicationIdentity(String);

impl PublicationIdentity {
    pub fn from_artifact(artifact: &ArtifactRef) -> Result<Self, String> {
        let artifact = serde_json::to_value(artifact).map_err(|error| error.to_string())?;
        Ok(Self(
            ContentHash::of_bytes(&octopus_descriptors::canonical_bytes(&artifact)).to_hex(),
        ))
    }

    pub fn write(&self, ordered: bool, index: usize) -> String {
        let order = if ordered { "ordered" } else { "ordinary" };
        format!("file.write:{}:{order}:{index}", self.0)
    }

    pub fn delete(&self, index: usize) -> String {
        format!("file.delete:{}:{index}", self.0)
    }

    pub fn remove_directory(&self, index: usize) -> String {
        format!("file.delete:{}:directory:{index}", self.0)
    }

    pub fn deletion_records(&self, effect_root: &Path) -> PathBuf {
        effect_root.join("delete").join(&self.0)
    }

    pub fn directory_destination(&self, effect_root: &Path, index: usize) -> PathBuf {
        self.deletion_records(effect_root)
            .join(format!("directory-{index}"))
    }
}

#[cfg(any(windows, test))]
pub fn authorized_publication_operation(
    executable: &str,
    configuration: &serde_json::Value,
    verbs: &[String],
) -> Result<Option<&'static str>, String> {
    if !Path::new(executable)
        .file_stem()
        .is_some_and(|name| name == "octopus-file-write-tool")
    {
        return Err("tool has no exact file publication contract".into());
    }
    match configuration.get("operation") {
        None => Ok(None),
        Some(value) if value == "delete" => {
            if !verbs.iter().any(|verb| verb == "delete") {
                return Err("delegated removal requires a granted delete verb".into());
            }
            Ok(Some("delete"))
        }
        Some(_) => Err("file publication operation is unsupported".into()),
    }
}

#[test]
fn windows_delegation_requires_the_publication_owner_and_removal_verb() {
    let bin = "owner://packages/bin/octopus-file-write-tool.exe";
    let delete = serde_json::json!({"operation": "delete"});
    assert!(authorized_publication_operation(bin, &delete, &[]).is_err());
    assert!(authorized_publication_operation("other.exe", &delete, &["delete".into()]).is_err());
    assert_eq!(
        authorized_publication_operation(bin, &delete, &["delete".into()]).unwrap(),
        Some("delete"),
    );
    assert_eq!(
        authorized_publication_operation(bin, &serde_json::Value::Null, &[]).unwrap(),
        None
    );
}

#[cfg(windows)]
pub fn windows_publications(
    operation: Option<&str>,
    arguments: &serde_json::Value,
    artifact: &ArtifactRef,
    durable_var: &Path,
    max_bytes: u64,
) -> Result<Vec<octopus_file_storage::windows::publication::AuthorizedFile>, String> {
    use octopus_file_storage::windows::{normalize, publication::AuthorizedFile};
    use std::collections::BTreeSet;

    fn canonical_hash(text: &str) -> Result<String, String> {
        ContentHash::from_hex(text)
            .map(|digest| digest.to_hex())
            .filter(|digest| digest == text)
            .ok_or_else(|| "publication requires canonical BLAKE3 hashes".to_owned())
    }

    let identity = PublicationIdentity::from_artifact(artifact)?;
    let effects = normalize(&effect_root(durable_var)).map_err(|error| error.to_string())?;
    let mut files = Vec::new();
    let mut unique = BTreeSet::new();
    let mut grant = |path: &Path,
                     operation_id: String,
                     directory_destination: Option<PathBuf>,
                     expected_before: Option<String>,
                     expected_after: Option<String>,
                     require_absent: bool| {
        let path = normalize(path).map_err(|error| error.to_string())?;
        if path.file_name().is_none() || !unique.insert(path.clone()) {
            return Err(format!(
                "invalid or repeated publication target '{}'",
                path.display()
            ));
        }
        if path.starts_with(&effects) || effects.starts_with(&path) {
            return Err("publication targets cannot overlap their evidence directory".to_string());
        }
        files.push(AuthorizedFile {
            path,
            operation_id,
            max_bytes,
            remove: operation == Some("delete"),
            expected_before,
            expected_after,
            require_absent,
            directory_destination,
        });
        Ok(())
    };
    match operation {
        None => {
            let ordered = match arguments.get("ordered") {
                Some(serde_json::Value::Bool(true)) => true,
                None => false,
                Some(_) => return Err("file.write ordered batch requires ordered=true".into()),
            };
            let writes = match arguments.get("writes") {
                Some(serde_json::Value::Array(entries)) => entries.as_slice(),
                None if !ordered => std::slice::from_ref(arguments),
                _ => return Err("file.write requires an array of writes".into()),
            };
            for (index, value) in writes.iter().enumerate() {
                let path = value
                    .get("path")
                    .and_then(serde_json::Value::as_str)
                    .ok_or("file.write requires a path for every entry")?;
                let path = if ordered { path } else { path.trim() };
                let before_hash = value.get("expected_before_hash");
                let before_content = value.get("expected_before_content");
                let (before, absent) = match (before_hash, before_content) {
                    (Some(serde_json::Value::Null), _) | (None, Some(serde_json::Value::Null)) => {
                        (None, true)
                    }
                    (Some(serde_json::Value::String(hash)), _) => {
                        (Some(canonical_hash(hash)?), false)
                    }
                    (None, Some(serde_json::Value::String(text))) => {
                        (Some(ContentHash::of_bytes(text.as_bytes()).to_hex()), false)
                    }
                    (None, None) => (None, false),
                    _ => return Err("file.write preimage is not text, a hash or null".into()),
                };
                let after = match (
                    value.get("content"),
                    value.get("patch"),
                    value.get("expected_after_hash"),
                ) {
                    (Some(serde_json::Value::String(text)), None, None) => {
                        Some(ContentHash::of_bytes(text.as_bytes()).to_hex())
                    }
                    (None, Some(_), Some(serde_json::Value::String(hash))) if before.is_some() => {
                        Some(canonical_hash(hash)?)
                    }
                    (None, Some(_), None) if before.is_some() && !ordered => None,
                    _ => {
                        return Err(
                            "file.write requires text or a patch with an exact preimage".into()
                        );
                    }
                };
                grant(
                    Path::new(path),
                    identity.write(ordered, index),
                    None,
                    before,
                    after,
                    absent,
                )?;
            }
        }
        Some("delete") => {
            let args: DeleteArgs = serde_json::from_value(arguments.clone())
                .map_err(|error| format!("file.delete arguments are malformed: {error}"))?;
            for (index, entry) in args.deletes.iter().enumerate() {
                grant(
                    &entry.path,
                    identity.delete(index),
                    None,
                    Some(canonical_hash(&entry.expected_before_hash)?),
                    None,
                    false,
                )?;
            }
            for (index, path) in args.empty_directories.iter().enumerate() {
                let destination = identity.directory_destination(&effects, index);
                grant(
                    path,
                    identity.remove_directory(index),
                    Some(destination),
                    None,
                    None,
                    false,
                )?;
            }
        }
        Some(other) => {
            return Err(format!(
                "file tool descriptor names unknown operation '{other}'"
            ));
        }
    }
    if files.is_empty() || max_bytes == 0 {
        return Err("publication requires targets and a positive payload limit".into());
    }
    Ok(files)
}
