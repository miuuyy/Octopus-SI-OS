use super::*;

#[derive(Debug, PartialEq, Eq)]
enum PlacedEe {
    Known(String),
    Unchanged,
    Ambiguous,
}

fn patch_placed_ee(patch: &json_patch::Patch) -> PlacedEe {
    let mut state = PlacedEe::Unchanged;
    let touches_ee = |path: &str| path.is_empty() || path == "/ee" || path.starts_with("/ee/");
    for operation in &patch.0 {
        match operation {
            json_patch::PatchOperation::Add(op) => {
                let path = op.path.as_str();
                if path == "/ee" {
                    state = op.value.as_str().map_or(PlacedEe::Ambiguous, |ee| PlacedEe::Known(ee.to_string()));
                } else if path.is_empty() {
                    state = op.value.get("ee").and_then(serde_json::Value::as_str)
                        .map_or(PlacedEe::Ambiguous, |ee| PlacedEe::Known(ee.to_string()));
                } else if path.starts_with("/ee/") {
                    state = PlacedEe::Ambiguous;
                }
            }
            json_patch::PatchOperation::Replace(op) => {
                let path = op.path.as_str();
                if path == "/ee" {
                    state = op.value.as_str().map_or(PlacedEe::Ambiguous, |ee| PlacedEe::Known(ee.to_string()));
                } else if path.is_empty() {
                    state = op.value.get("ee").and_then(serde_json::Value::as_str)
                        .map_or(PlacedEe::Ambiguous, |ee| PlacedEe::Known(ee.to_string()));
                } else if path.starts_with("/ee/") {
                    state = PlacedEe::Ambiguous;
                }
            }
            json_patch::PatchOperation::Remove(op) => {
                if touches_ee(op.path.as_str()) {
                    state = PlacedEe::Ambiguous;
                }
            }
            json_patch::PatchOperation::Move(op) => {
                if touches_ee(op.path.as_str()) || touches_ee(op.from.as_str()) {
                    state = PlacedEe::Ambiguous;
                }
            }
            json_patch::PatchOperation::Copy(op) => {
                if touches_ee(op.path.as_str()) {
                    state = PlacedEe::Ambiguous;
                }
            }
            json_patch::PatchOperation::Test(_) => {}
        }
    }
    state
}

fn reconstructed_write_after(
    reader: &mut (impl CheckedRunEvidenceReader + ?Sized),
    write: &foreign_edit::ProvenWrite,
    known_snapshots: &HashMap<String, Vec<u8>>,
) -> Option<Result<Vec<u8>, ()>> {
    let before = if let Some(cached) = known_snapshots.get(&write.before_hash) {
        Some(cached.clone())
    } else if let Some(hash) = ContentHash::from_hex(&write.before_hash) {
        reader.snapshot(&hash).ok().filter(|bytes| ContentHash::of_bytes(bytes) == hash)
    } else {
        None
    };
    if let Some(before) = before {
        let Ok(after) = foreign_edit::reconstructed_after(&write.write, &before) else {
            return Some(Err(()));
        };
        if ContentHash::of_bytes(&after).to_hex() != write.after_hash
            || foreign_edit::validate(&before, &after).is_err()
        {
            return Some(Err(()));
        }
        return Some(Ok(after));
    }
    if let Some(serde_json::Value::String(content)) = write.write.get("content") {
        if ContentHash::of_bytes(content.as_bytes()).to_hex() != write.after_hash {
            return Some(Err(()));
        }
        return Some(Ok(content.as_bytes().to_vec()));
    }
    None
}

fn placed_ee(
    reader: &mut (impl CheckedRunEvidenceReader + ?Sized),
    write: &foreign_edit::ProvenWrite,
    known_snapshots: &HashMap<String, Vec<u8>>,
) -> Result<PlacedEe, String> {
    if let Some(reconstructed) = reconstructed_write_after(reader, write, known_snapshots) {
        let Ok(after) = reconstructed else {
            return Ok(PlacedEe::Ambiguous);
        };
        return Ok(match RunRecord::from_bytes(&after) {
            Ok(record) => PlacedEe::Known(record.ee.as_str().to_string()),
            Err(_) => PlacedEe::Ambiguous,
        });
    }
    let Some(patch_value) = write.write.get("patch") else {
        return Ok(PlacedEe::Ambiguous);
    };
    let Ok(patch) = serde_json::from_value::<json_patch::Patch>(patch_value.clone()) else {
        return Ok(PlacedEe::Ambiguous);
    };
    Ok(patch_placed_ee(&patch))
}

pub(super) fn prove_move(
    evidence: &CheckedRunEvidence<'_>,
    path: &Path,
    record: &RunRecord,
    proven_ee: &str,
    after_seq: u64,
    before_seq: u64,
) -> Result<(), String> {
    let mut reader = FileCheckedRunReader::open(evidence, Some(after_seq))?;
    let mut candidates = Vec::new();
    let mut sequence = reader.next_sequence();
    while sequence < before_seq {
        let Some(movement) = reader.movement(sequence)? else { break; };
        sequence = sequence.checked_add(1).ok_or("placement evidence sequence overflow")?;
        if movement.seq.0 > after_seq && movement.kind == MovementKind::InterfaceOutbound && movement.artifact.is_some() {
            candidates.push(movement.seq.0);
        }
    }
    let writes = foreign_edit::proven_writes(&mut reader, path, &candidates)?;
    let mut known_snapshots = HashMap::new();
    for write in &writes {
        if let Some(Ok(after)) = reconstructed_write_after(&mut reader, write, &known_snapshots) {
            known_snapshots.insert(write.after_hash.clone(), after);
        }
    }
    let mut placed = None;
    for write in writes.iter().rev().filter(|write| write.by != record.id) {
        match placed_ee(&mut reader, write, &known_snapshots)? {
            PlacedEe::Known(ee) => {
                placed = Some(ee);
                break;
            }
            PlacedEe::Ambiguous => break,
            PlacedEe::Unchanged => continue,
        }
    }
    if placed.as_deref() == Some(record.ee.as_str()) {
        return Ok(());
    }
    Err(format!(
        "run '{}' names EE '{}', but no write by another run whose grant covers its record proves that move; its proven place is '{}', and restoring it heals the run",
        record.id.as_str(),
        record.ee.as_str(),
        proven_ee
    ))
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct PlacementReceipt {
    run: String,
    ee: String,
    through_seq: u64,
}

pub(super) fn read_receipt(root: &Path, run: &RunId) -> Result<Option<(u64, String)>, String> {
    let path = root.join(format!("{}.json", run.as_str()));
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("placement receipt '{}' cannot be read: {error}", path.display())),
    };
    let receipt: PlacementReceipt = serde_json::from_slice(&bytes)
        .map_err(|error| format!("placement receipt '{}' is malformed: {error}", path.display()))?;
    if receipt.run != run.as_str() {
        return Err(format!("placement receipt '{}' names run '{}'", path.display(), receipt.run));
    }
    Ok(Some((receipt.through_seq, receipt.ee)))
}

pub(super) fn write_receipt(root: &Path, run: &RunId, ee: &octopus_descriptors::EeId, through_seq: u64) -> Result<(), String> {
    use std::io::Write;
    static NEXT_STAGED: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    std::fs::create_dir_all(root).map_err(|error| format!("placement receipts cannot be created: {error}"))?;
    let bytes = serde_json::to_vec(&PlacementReceipt { run: run.as_str().into(), ee: ee.as_str().into(), through_seq })
        .map_err(|error| error.to_string())?;
    let path = root.join(format!("{}.json", run.as_str()));
    let staged = root.join(format!(
        ".{}.{}.{}.tmp",
        run.as_str(),
        std::process::id(),
        NEXT_STAGED.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    let mut file = std::fs::File::create(&staged).map_err(|error| error.to_string())?;
    file.write_all(&bytes).and_then(|_| file.sync_all()).map_err(|error| error.to_string())?;
    std::fs::rename(&staged, &path).map_err(|error| error.to_string())?;
    octopus_file_storage::sync_directory_all(root).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn eval(ops: serde_json::Value) -> PlacedEe {
        patch_placed_ee(&serde_json::from_value(ops).unwrap())
    }

    #[test]
    fn patch_placed_ee_handles_add_root_and_superseding_ops() {
        assert_eq!(
            eval(serde_json::json!([
                {"op": "replace", "path": "/ee", "value": "ee_old"},
                {"op": "add", "path": "/ee", "value": "ee_new"}
            ])),
            PlacedEe::Known("ee_new".into())
        );
        assert_eq!(
            eval(serde_json::json!([
                {"op": "replace", "path": "/ee", "value": "ee_old"},
                {"op": "replace", "path": "", "value": {"ee": "ee_root"}}
            ])),
            PlacedEe::Known("ee_root".into())
        );
        assert_eq!(
            eval(serde_json::json!([
                {"op": "replace", "path": "/ee", "value": "ee_old"},
                {"op": "remove", "path": "/ee"}
            ])),
            PlacedEe::Ambiguous
        );
        assert_eq!(
            eval(serde_json::json!([
                {"op": "replace", "path": "/ee", "value": "ee_old"},
                {"op": "move", "from": "/other", "path": "/ee"}
            ])),
            PlacedEe::Ambiguous
        );
        assert_eq!(
            eval(serde_json::json!([{"op": "replace", "path": "/status", "value": "idle"}])),
            PlacedEe::Unchanged
        );
    }
}
