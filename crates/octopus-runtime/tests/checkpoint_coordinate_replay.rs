mod support;

use std::{fs, path::Path};

use octopus_ledger::RefusedReason;
use octopus_runtime::*;
use serde_json::json;

use support::{INTERFACES, arrival};

fn runtime(dir: &Path, allowed_interfaces: &[&str]) -> Runtime {
    support::fixture_runtime(
        dir,
        allowed_interfaces,
        ["first.ok", "second.ok"].map(MarkId::new),
    )
}

#[tokio::test]
async fn record_only_edit_preserves_partial_checkpoint_live_and_on_cold_replay() {
    let dir = std::env::temp_dir().join(format!(
        "octopus-checkpoint-coordinate-replay-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir(&dir).unwrap();
    let record_path = dir.join("r1.json");
    let mut record = json!({
        "id": "r1",
        "ee": "ee1",
        "worker": "system_worker_flash",
        "trace": "trace:r1",
        "status": "running",
        "interface_state": {},
        "checkpoints": [{
            "id": "c1",
            "run": "r1",
            "trace": "trace:r1:c1",
            "epoch": 0,
            "interface_binding": AuthoredInterfaceBinding::all(InterfaceId::new("world_test")),
            "outbound_interface_bindings": [
                AuthoredInterfaceBinding::all(InterfaceId::new("world_client"))
            ],
            "artifact_bindings": [],
            "required_verified_artifacts": [
                {"mark": "first.ok", "artifact_label": "first", "verifier": "fixture", "params": {}},
                {"mark": "second.ok", "artifact_label": "second", "verifier": "fixture", "params": {}}
            ]
        }],
        "active_checkpoints": ["c1"]
    });
    fs::write(&record_path, serde_json::to_vec(&record).unwrap()).unwrap();
    let live = runtime(&dir, &INTERFACES);
    let first = live
        .admit_bound_interface_checkpoint(arrival("first"))
        .await
        .unwrap();
    assert_eq!(first.admitted_mark_outcomes.len(), 1);
    assert!(
        !first
            .invocation_metadata
            .checkpoint_admission
            .as_ref()
            .unwrap()
            .complete
    );
    assert!(first.outbound_artifact_transfers.is_empty());
    let mut rows = support::proof_rows(&first, "first", 0, "checkpoint-coordinate-replay").to_vec();
    let partial_replay = runtime(&dir, &INTERFACES);
    partial_replay
        .reconstruct_spent_checkpoints_from_movements(&rows)
        .unwrap();

    record["checkpoints"][0]["required_verified_artifacts"][1]["params"] =
        json!({"expected": "changed contract"});
    fs::write(&record_path, serde_json::to_vec(&record).unwrap()).unwrap();
    for candidate in [&live, &partial_replay] {
        let error = candidate
            .admit_bound_interface_checkpoint(arrival("second"))
            .await
            .unwrap_err();
        assert_eq!(error.refused_reason(), RefusedReason::StaleEpoch);
    }
    record["checkpoints"][0]["required_verified_artifacts"][1]["params"] = json!({});
    record["interface_state"] = json!({"world_test": {"presentation": "changed independently"}});
    fs::write(&record_path, serde_json::to_vec(&record).unwrap()).unwrap();

    let revoked = runtime(&dir, &["world_test"]);
    revoked
        .reconstruct_spent_checkpoints_from_movements(&rows)
        .unwrap();
    let error = revoked
        .admit_bound_interface_checkpoint(arrival("second"))
        .await
        .unwrap_err();
    assert_eq!(error.refused_reason(), RefusedReason::StaleEpoch);

    let second = live
        .admit_bound_interface_checkpoint(arrival("second"))
        .await
        .unwrap();
    assert_eq!(second.admitted_mark_outcomes.len(), 1);
    assert!(
        second
            .invocation_metadata
            .checkpoint_admission
            .as_ref()
            .unwrap()
            .complete
    );
    let first_runtime = first.invocation_metadata.runtime.as_ref().unwrap();
    let second_runtime = second.invocation_metadata.runtime.as_ref().unwrap();
    let first_snapshot = first_runtime.run_record_hash.as_ref().unwrap();
    let second_snapshot = second_runtime.run_record_hash.as_ref().unwrap();
    assert_ne!(first_snapshot, second_snapshot);
    assert_ne!(first_runtime, second_runtime);
    assert_eq!(second.outbound_artifact_transfers.len(), 2);
    for (transfer, (label, snapshot)) in second
        .outbound_artifact_transfers
        .iter()
        .zip([("first", first_snapshot), ("second", second_snapshot)])
    {
        assert_eq!(transfer.artifact.id, ArtifactId::new(label));
        assert_eq!(transfer.to_interface, InterfaceId::new("world_client"));
        let metadata = transfer.invocation_metadata.runtime.as_ref().unwrap();
        assert_eq!(metadata.run_record_hash.as_ref(), Some(snapshot));
    }

    rows.extend(support::proof_rows(&second, "second", 2, "checkpoint-coordinate-replay"));
    let history_path = dir.join("checkpoint-movements.json");
    fs::write(&history_path, serde_json::to_vec(&rows).unwrap()).unwrap();
    drop((live, partial_replay, revoked, first, second, rows));
    let restored_rows: Vec<Movement> =
        serde_json::from_slice(&fs::read(&history_path).unwrap()).unwrap();
    let cold = runtime(&dir, &INTERFACES);
    cold.reconstruct_spent_checkpoints_from_movements(&restored_rows)
        .unwrap();
    for label in ["first", "second"] {
        let error = cold
            .admit_bound_interface_checkpoint(arrival(label))
            .await
            .unwrap_err();
        assert_eq!(error.refused_reason(), RefusedReason::CheckpointSpent);
    }
    fs::remove_dir_all(dir).unwrap();
}
