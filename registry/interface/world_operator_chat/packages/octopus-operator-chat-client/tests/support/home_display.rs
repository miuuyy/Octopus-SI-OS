use super::*;
use octopus_app_server::{SharedBlobHandle, SpineRootConfig, admit_interface_artifact_arrival, build_embedded_spine};
use octopus_interfaces::InterfaceArtifactFile;
use octopus_ledger::{LiveMovementLog, SharedBlobs};
use octopus_ledger_store::{DurableBlobs, DurableLog};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};

#[tokio::test]
async fn a_task_reaches_the_home_display_and_receives_its_client_results() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let (registry, ees, runs) = (root.join("registry"), root.join("ees"), root.join("runs"));
    tests::copy_planner_descriptors(&Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../../registry"), &registry);
    std::fs::create_dir(&ees).unwrap();
    std::fs::create_dir(&runs).unwrap();
    tests::boot_operator_space_ee_instances(&ees);
    let request = |chat: &str, role: &str, worker: &str, extra: Value| -> OperatorChatPlanRequest {
        let mut value = json!({
            "registry_root":registry,"ee_instances_root":ees,"run_records_root":runs,"interface_private_state_root":root.join("private"),
            "write_hash_algorithm":"sha256","chat_id":chat,"provider_interface_id":"world_provider_codex","ee_id":"ee_existence",
            "worker_interface_id":worker,"client_surface_role":role,"cycle":"initial",
            "selected_worker_environment_kinds":["system_room"],"conversation":{"ledger_offset":0}
        });
        value.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        serde_json::from_value(value).unwrap()
    };
    let apply = |plan: &OperatorChatPlan| {
        for write in plan.interface_writes.iter().chain(&plan.run_writes) {
            std::fs::create_dir_all(write.path.parent().unwrap()).unwrap();
            std::fs::write(&write.path, &write.content).unwrap();
        }
        std::fs::write(runs.join(format!("{}.json", plan.run_id)), &plan.run_record_content).unwrap();
    };
    let home = plan_operator_chat_topology(&request("home_fixture", "home", "system_worker_operator_home", json!({}))).unwrap();
    apply(&home);
    let delivery = "artifact-home-delivery-home_fixture";
    let pack: Value = serde_json::from_str(include_str!("../../../../../../../app/distribution/local-packages/packs/codex.json")).unwrap();
    let trigger = pack["workspace_setup"]["triggers"].as_array().unwrap().iter().find(|entry| entry["task"]["home_display"] == true).unwrap();
    let mut task_request = request("curation", "task", trigger["task"]["worker_interface_id"].as_str().unwrap(), json!({
        "home_delivery_artifact":delivery,
        "external_inputs":[{"checkpoint_id":"cp_trigger","interface_id":trigger["template_interface_id"],"artifact_names":["cron.current_time"]}],
        "context_artifact_bindings":trigger["task"]["context_artifact_bindings"],
        "selected_worker_environment_kinds":trigger["task"]["selected_worker_environment_kinds"],
        "door_host_slots":trigger["task"]["door_host_slots"],
    }));
    let task = plan_operator_chat_topology(&task_request).unwrap();
    assert_eq!(task.authoring_profile.home_delivery_artifact.as_deref(), Some(delivery));
    apply(&task);
    let display = "system_worker_home_display_home_fixture";
    let context = std::fs::read_to_string(registry.join("artifact/artifact-home-delivery-curation/artifact.json")).unwrap();
    assert!(context.contains(display) && !context.contains("system_worker_home_presentation"));

    let tool: Value = serde_json::from_slice(&std::fs::read(registry.join("tool").join(&task.capability_tools["client.mcp"]).join("tool.json")).unwrap()).unwrap();
    let door = tool["interface"].as_str().unwrap().to_string();
    task_request.existing_run_record = Some(serde_json::from_str(&task.run_record_content).unwrap());
    task_request.home_delivery_artifact = None;
    task_request.cycle = "second".into();
    let next = plan_operator_chat_topology(&task_request).unwrap();
    let next_record: Value = serde_json::from_str(&next.run_record_content).unwrap();
    assert_eq!(next_record["checkpoints"].as_array().unwrap().iter()
        .filter(|cp| cp["outbound_interface_bindings"][0]["interface"] == display).count(), 1);

    let blobs: SharedBlobs = Arc::new(Mutex::new(DurableBlobs::open(root.join("ledger/blobs")).unwrap()));
    let runtime = build_embedded_spine(SpineRootConfig { registry_root:registry.clone(), run:home.run_id.clone().into(), blobs:blobs.clone(),
        interface_artifact_root:root.join("artifacts"), run_records_root:runs.clone(), ee_instances_root:ees.clone() }).await.unwrap();
    let mut log = LiveMovementLog::new(DurableLog::open(root.join("ledger/movements.jsonl")).unwrap());
    let mut handle = SharedBlobHandle::new(blobs);
    let mut admit = async |label: &str, interface: &str| {
        let file = InterfaceArtifactFile::write(root.join("emitted"), label, &serde_json::to_vec(&json!({"label":label,"to":interface})).unwrap()).unwrap();
        let outcome = admit_interface_artifact_arrival(&runtime, &mut log, &mut handle, &file.capture_bounded(1 << 20, 1 << 26).unwrap(), &interface.into()).await;
        outcome.map(|outcome| outcome.admission.records.iter().map(|record| format!("{record:?}")).collect::<Vec<_>>().join("\n")).map_err(|error| error.to_string())
    };
    for label in ["client.surface.document", "client.action"] {
        let movements = admit(label, display).await.unwrap();
        assert!(movements.contains(&format!("outbound_bindings: [InterfaceId(\"{}\")]", home.chat_interface_id)), "the Home display reaches only the client: {movements}");
    }
    assert!(admit("operator.message", display).await.is_err());
    let results = admit("client.action.result", &home.chat_interface_id).await.unwrap();
    assert!(results.contains(&task.run_id) && results.contains(&format!("outbound_bindings: [InterfaceId(\"{door}\")]")), "{results}");

    let policy: WorkerInterfacePolicy = serde_json::from_slice(&std::fs::read(registry.join("interface").join(&task.worker_interface_id).join("policy.json")).unwrap()).unwrap();
    for id in [display, home.chat_interface_id.as_str()] {
        assert!(policy.ceiling.interfaces.contains(&InterfaceId::new(id)), "{id}");
    }
    let formed = form_capability_topology(&registry, &CapabilityFormationRequest::from_live_chain(task.worker_interface_id.clone(),
        resolve_live_ee_policy_chain(&ees, &EeId::new("ee_existence")).unwrap())).unwrap();
    assert!(formed.worker_relays.contains_key(&InterfaceId::new(display)), "the task's formed grant addresses the Home display");
}
