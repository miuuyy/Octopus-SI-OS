use crate::{WORKSPACE_ROOT_SLOT, WorkspaceOperation, hunk_relative_paths, workspace_target};
use octopus_descriptors::{ProcessAuthoritySpec, ProcessSandboxMode};
use octopus_file_storage::windows as storage;
use octopus_worker_env::AbsPath;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

struct Root {
    path: AbsPath,
    writable: bool,
    scoped: bool,
}

fn checked_target(target: &AbsPath, may_create: bool) -> Result<(), String> {
    let mut existing = target.as_path();
    let canonical = loop {
        match storage::canonicalize(existing) {
            Ok(path) => break path,
            Err(e) if may_create && e.kind() == std::io::ErrorKind::NotFound => {
                existing = existing.parent().ok_or_else(|| e.to_string())?;
            }
            Err(e) => {
                return Err(format!(
                    "cannot verify Windows workspace path '{}': {e}",
                    target.as_str()
                ));
            }
        }
    };
    if AbsPath::new(&canonical)
        .map_err(|e| e.to_string())?
        .as_path()
        != existing
    {
        return Err(format!(
            "Windows workspace path '{}' is not canonical",
            target.as_str()
        ));
    }
    Ok(())
}

fn targets(operation: WorkspaceOperation, args: &Value) -> Result<Vec<String>, String> {
    match operation {
        WorkspaceOperation::ApplyPatch => {
            let patch = args["patch"].as_str().ok_or("workspace patch is missing")?;
            let parsed = octopus_applypatch::parse_patch(patch).map_err(|e| e.to_string())?;
            Ok(parsed.hunks.iter().flat_map(hunk_relative_paths).collect())
        }
        WorkspaceOperation::ListDir if args["path"].is_null() => Ok(vec![".".into()]),
        WorkspaceOperation::ReadFile
        | WorkspaceOperation::ViewImage
        | WorkspaceOperation::WriteFile
        | WorkspaceOperation::ListDir
        | WorkspaceOperation::Grep => Ok(vec![
            args["path"]
                .as_str()
                .ok_or("workspace path is missing")?
                .to_owned(),
        ]),
        _ => Err("unsupported filesystem workspace operation".into()),
    }
}

pub fn narrow_invocation(
    bin: &str,
    authority: &mut ProcessAuthoritySpec,
    coordinates: &mut BTreeSet<String>,
    bindings: &BTreeMap<String, PathBuf>,
    additional: &BTreeMap<String, Vec<PathBuf>>,
    config: &Value,
    args: &Value,
) -> Result<(), String> {
    if Path::new(bin).file_stem().and_then(|stem| stem.to_str())
        != Some("octopus-workspace-fs-tool")
        || authority.sandbox_mode != ProcessSandboxMode::Enforced
    {
        return Ok(());
    }
    let workspace = bindings
        .get(WORKSPACE_ROOT_SLOT)
        .ok_or("workspace root is unbound")?;
    let mut roots = Vec::new();
    for slot in [WORKSPACE_ROOT_SLOT, "host_filesystem_root"] {
        let writable = authority.write_root_slots.contains(slot)
            || authority.optional_write_root_slots.contains(slot);
        let readable = writable
            || authority.read_root_slots.contains(slot)
            || authority.optional_read_root_slots.contains(slot);
        let Some(primary) = bindings.get(slot).filter(|_| readable) else {
            if slot == WORKSPACE_ROOT_SLOT {
                return Err("workspace root is not readable".into());
            }
            continue;
        };
        let scoped = primary.parent().is_none();
        if scoped {
            authority.read_root_slots.remove(slot);
            authority.write_root_slots.remove(slot);
            authority.optional_read_root_slots.remove(slot);
            authority.optional_write_root_slots.remove(slot);
            if slot == WORKSPACE_ROOT_SLOT {
                coordinates.insert(slot.into());
            }
        }
        for path in std::iter::once(primary).chain(additional.get(slot).into_iter().flatten()) {
            let path = AbsPath::new(path).map_err(|e| e.to_string())?;
            if path.as_str() != "/" {
                checked_target(&path, false)?;
            } else if slot == WORKSPACE_ROOT_SLOT {
                return Err("the workspace working directory must be a local drive path".into());
            }
            roots.push(Root {
                path,
                writable,
                scoped,
            });
        }
    }

    let operation: WorkspaceOperation = serde_json::from_value(config["operation"].clone())
        .map_err(|e| format!("invalid workspace operation: {e}"))?;
    let write = matches!(
        operation,
        WorkspaceOperation::WriteFile | WorkspaceOperation::ApplyPatch
    );
    for raw in targets(operation, args)? {
        let target = workspace_target(workspace, &raw).map_err(|e| e.to_string())?;
        let permitted = |root: &&Root| (!write || root.writable) && target.is_within(&root.path);
        let mut allowed = roots.iter().filter(permitted).peekable();
        if allowed.peek().is_none() {
            return Err(format!(
                "workspace path '{}' is outside its declared roots",
                target.as_str()
            ));
        }
        if allowed.any(|root| !root.scoped) {
            checked_target(&target, write)?;
            continue;
        }
        if target.as_path().parent().is_none() {
            return Err("Windows cannot grant an AppContainer the root of a drive".into());
        }
        checked_target(&target, false).map_err(|error| {
            if write {
                format!("a write outside the project requires an existing regular file: {error}")
            } else {
                error
            }
        })?;
        if write {
            let file = storage::open_regular(target.as_path()).map_err(|e| {
                format!(
                    "external workspace write requires an existing regular file '{}': {e}",
                    target.as_str()
                )
            })?;
            if storage::links(&file).map_err(|e| e.to_string())? != 1 {
                return Err(format!(
                    "workspace write refuses linked file '{}'",
                    target.as_str()
                ));
            }
            authority.write_paths.insert(target.as_str().into());
        } else {
            if matches!(
                operation,
                WorkspaceOperation::ReadFile | WorkspaceOperation::ViewImage
            ) {
                storage::open_regular(target.as_path()).map_err(|e| {
                    format!(
                        "workspace read requires a regular file '{}': {e}",
                        target.as_str()
                    )
                })?;
            }
            authority.read_paths.insert(target.as_str().into());
        }
    }
    Ok(())
}
