use super::*;

pub(crate) fn safe_segment(value: &str, field: &str) -> Result<String, String> {
    let segment = value.trim();
    if segment.is_empty()
        || segment.len() > 96
        || !segment
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err(format!(
            "{field} must be a non-empty segment of letters, digits, underscore, or hyphen"
        ));
    }
    Ok(segment.to_string())
}

pub(crate) fn safe_policy_axis_value(value: &str, field: &str) -> Result<String, String> {
    let value = value.trim();
    if value.is_empty()
        || value.len() > 192
        || !value.chars().all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '_' | '-' | '.')
        })
    {
        return Err(format!(
            "{field} must contain only letters, digits, underscore, hyphen, or dot"
        ));
    }
    Ok(value.to_string())
}

pub(crate) fn require_absolute<'a>(field: &str, path: &'a Path) -> Result<&'a Path, String> {
    if !path.is_absolute() {
        return Err(format!("{field} must be an absolute path"));
    }
    Ok(path)
}

pub(crate) const HOST_FILESYSTEM_ROOT_SLOT: &str = "host_filesystem_root";

pub(crate) fn requests_full_host(slots: &BTreeMap<String, PathBuf>) -> bool {
    slots.get(HOST_FILESYSTEM_ROOT_SLOT).is_some_and(|root| root.as_os_str() == "/")
}

pub fn require_door_host_path(slot: &str, field: &str, path: &Path) -> Result<(), String> {
    if slot.is_empty() || slot.trim() != slot {
        return Err(format!("{field} requires an exact slot name"));
    }
    if path.components().any(|part| matches!(part, std::path::Component::ParentDir | std::path::Component::CurDir)) {
        return Err(format!("{field} '{slot}' must not contain traversal"));
    }
    #[cfg(windows)]
    {
        if slot == HOST_FILESYSTEM_ROOT_SLOT && path.as_os_str() == "/" {
            return Ok(());
        }
        octopus_file_storage::windows::normalize(path)
            .map_err(|error| format!("{field} '{slot}' requires an absolute local drive path: {error}"))?;
    }
    #[cfg(unix)]
    require_absolute(field, path)?;
    Ok(())
}

pub(crate) fn check_registry_path(path: &Path, source: &str) -> Result<(), String> {
    if !path.is_absolute() {
        return Err(format!("{source} registry path must be absolute"));
    }
    #[cfg(windows)]
    {
        use octopus_file_storage::windows;
        let normalized = windows::normalize(path).map_err(|e| format!("unsafe {source} path '{}': {e}", path.display()))?;
        match windows::open_regular(&normalized) {
            Ok(_) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("unsafe {source} path '{}': {e}", path.display())),
        }
    }
    #[cfg(unix)]
    {
        use std::path::Component;
        let mut current = PathBuf::new();
        for component in path.components() {
            match component {
                Component::RootDir | Component::Normal(_) => current.push(component.as_os_str()),
                _ => return Err(format!("unsafe {source} path '{}'", path.display())),
            }
            match std::fs::symlink_metadata(&current) {
                Ok(metadata) if metadata.file_type().is_symlink() => {
                    return Err(format!("{source} path '{}' contains a symlink", current.display()));
                }
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.to_string()),
            }
        }
        Ok(())
    }
}

#[cfg(windows)]
pub fn verify_publication_home(home: &Path) -> Result<(), String> {
    use octopus_file_storage::windows;
    let home = windows::normalize(home).map_err(|error| error.to_string())?;
    let lock = windows::publication_lock_path().map_err(|error| error.to_string())?;
    if lock != home.join("state").join("publication.lock") {
        return Err("request uses a different Home than the publication lock".into());
    }
    Ok(())
}

pub fn canonical_directory(path: &Path) -> std::io::Result<PathBuf> {
    #[cfg(unix)]
    {
        std::fs::canonicalize(path)
    }
    #[cfg(windows)]
    {
        use octopus_file_storage::windows;
        let dir = windows::open_directory(path)?;
        let canonical = windows::normalize(&octopus_file_storage::canonicalize(path)?)?;
        if windows::identity(&dir)? != windows::identity(&windows::open_directory(&canonical)?)? {
            return Err(std::io::Error::other("directory changed while resolving its owner"));
        }
        Ok(canonical)
    }
}

pub fn canonical_directory_matches(path: &Path) -> std::io::Result<bool> {
    let canonical = canonical_directory(path)?;
    #[cfg(windows)]
    let normalized = octopus_file_storage::windows::normalize(path)?;
    #[cfg(windows)]
    let path = normalized.as_path();
    Ok(canonical.as_os_str() == path.as_os_str())
}
