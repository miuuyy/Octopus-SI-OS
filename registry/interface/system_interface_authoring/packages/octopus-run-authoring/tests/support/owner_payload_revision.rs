use super::*;
use serde_json::json;

const OWNER: &str = "system_code_mode_test";
const DOOR: &str = "system_room_authoring_code_mode_test";
const PROVIDER: &str = "world_provider_test";
const ROLE: &str = "artifact-worker-role-test";
const PRELUDE: &str = "artifact-code-mode-prelude-test";
const CONTEXT: &str = "artifact-provider-context-test";
const REJECTED: &str = "checked owner changed its exact role, prelude or topology bindings";

fn writer() -> CheckedRunWriter {
    CheckedRunWriter {
        owner: OWNER.into(), source: OWNER.into(), door: DOOR.into(), tool: "file.write.code_mode".into(),
        call_label: "tool.call".into(), result_label: "file.write.code_mode.result".into(),
    }
}

fn image() -> ArtifactRef {
    let content = ContentHash::of_bytes(b"operator attached image");
    ArtifactRef { id: ArtifactId::new(format!("operator.media.image:{}", content.to_hex())), content }
}

fn row(id: &str, from: &str, to: &str, bindings: &[String]) -> serde_json::Value {
    json!({"id":id,"run":"run_test","trace":"trace:run_test","epoch":0,
        "interface_binding":{"interface":from,"config":{"artifact_policy":{"mode":"all"}}},
        "outbound_interface_bindings":[{"interface":to,"config":{"artifact_policy":{"mode":"all"}}}],
        "artifact_bindings":bindings.iter().map(|id| json!({"id":id})).collect::<Vec<_>>(),"required_verified_artifacts":[]})
}

fn record(generation: &str, bindings: &[String], nested: &[String], payload: &[ArtifactRef]) -> Vec<u8> {
    let output = format!("code_mode_{generation}_model_output");
    let authored = format!("code_mode_{generation}_authoring_result");
    let input = json!({"name":"owner_input","role":"owner_input","include_context":false,
        "interface_binding":{"interface":OWNER,"config":{"artifact_policy":{"mode":"all"}}},
        "outbound_interface_bindings":[{"interface":PROVIDER,"config":{"artifact_policy":{"mode":"all"}}}],
        "static_artifact_bindings":[CONTEXT],"required_verified_artifacts":[],"owner_authoring":writer()});
    serde_json::to_vec(&json!({
        "id":"run_test","trace":"trace:run_test","ee":"ee_test","worker":"system_worker_test","status":"idle",
        "checkpoints":[row(&output, OWNER, PROVIDER, bindings), row(&authored, DOOR, OWNER, bindings),
            row("nested_result_browser", "system_browser_test", OWNER, nested)],
        "active_checkpoints":[output, authored, "nested_result_browser"],
        "interface_state":{
            OWNER:{"frontier_checkpoint_ids":[output, authored],"owned_checkpoint_ids":[output, authored, "nested_result_browser"],
                "output_artifact_checkpoints":[],"generated_artifacts":[]},
            PROVIDER:{"run_authoring_binding":{"schema_version":2,"run":"run_test","worker":"system_worker_test",
                "provider_interface":PROVIDER,"authoring_source_interface":"system_interface_authoring_test",
                "payload_artifact_bindings":payload,"checkpoints":[input]}},
        },
    })).unwrap()
}

fn transition(before: Vec<u8>, after: Vec<u8>) -> CheckedRunTransition {
    let grant = octopus_ledger::GrantProjection {
        role_artifacts: vec![ROLE.into()],
        artifact_access: BTreeMap::from([(ROLE.into(), octopus_policy::ArtifactAccess::read_only())]),
        ..Default::default()
    };
    let call = Movement {
        seq: octopus_ledger::Seq(40), lamport: octopus_ledger::Lamport(41), recorded_at_unix_ms: 41,
        trace: octopus_ledger::TraceId("trace:run_test".into()), kind: MovementKind::InterfaceOutbound,
        from: Endpoint::Interface(OWNER.into()), to: Endpoint::Interface(DOOR.into()), artifact: None,
        invocation_metadata: Some(octopus_ledger::InvocationMetadata::new(grant).into()),
    };
    let mut result = call.clone();
    result.seq = octopus_ledger::Seq(42);
    result.from = Endpoint::Interface(DOOR.into());
    result.to = Endpoint::Interface(OWNER.into());
    CheckedRunTransition { capability_payload: None, writer: writer(), before, after, call, result, foreign: false }
}

fn ids(extra: &[&str]) -> Vec<String> {
    [ROLE, PRELUDE, CONTEXT].iter().chain(extra).map(|id| (*id).to_owned()).collect()
}

#[test]
fn owner_generation_after_provider_payload_revision_keeps_its_role_and_prelude_bindings() {
    let image = image();
    let attached = ids(&[image.id.as_str()]);
    let first = record("first", &ids(&[]), &ids(&[]), std::slice::from_ref(&image));
    let second = record("second", &attached, &ids(&[]), std::slice::from_ref(&image));
    let third = record("third", &attached, &ids(&[]), std::slice::from_ref(&image));
    let unchanged = record("unchanged", &ids(&[]), &ids(&[]), std::slice::from_ref(&image));
    validate_checked_owner_transition(&transition(first.clone(), unchanged)).unwrap();
    validate_checked_owner_transition(&transition(first.clone(), second.clone())).unwrap();
    validate_checked_owner_transition(&transition(second, third)).unwrap();

    let foreign = record("second", &ids(&["artifact-not-granted"]), &ids(&[]), std::slice::from_ref(&image));
    assert_eq!(validate_checked_owner_transition(&transition(first.clone(), foreign)).unwrap_err(),
        "checked owner changed its exact role, prelude or topology bindings");
    let without_prelude = record("second", &[ROLE.to_owned(), CONTEXT.to_owned(), image.id.as_str().to_owned()], &ids(&[]), std::slice::from_ref(&image));
    assert_eq!(validate_checked_owner_transition(&transition(first.clone(), without_prelude)).unwrap_err(),
        "checked owner changed its exact role, prelude or topology bindings");
    let unselected = record("second", &attached, &ids(&[]), &[]);
    assert_eq!(validate_checked_owner_transition(&transition(record("first", &ids(&[]), &ids(&[]), &[]), unselected)).unwrap_err(),
        "checked owner changed its exact role, prelude or topology bindings");
}

fn selected(id: &str) -> ArtifactRef {
    ArtifactRef { id: ArtifactId::new(id), content: ContentHash::of_bytes(id.as_bytes()) }
}

fn with_access(record: Vec<u8>, generation: &str, id: &str, access: serde_json::Value) -> Vec<u8> {
    let mut value: serde_json::Value = serde_json::from_slice(&record).unwrap();
    let authored = format!("code_mode_{generation}_authoring_result");
    let row = value["checkpoints"].as_array_mut().unwrap().iter_mut().find(|row| row["id"] == authored.as_str()).unwrap();
    row["artifact_bindings"].as_array_mut().unwrap().iter_mut().find(|binding| binding["id"] == id).unwrap()["access"] = access;
    serde_json::to_vec(&value).unwrap()
}

#[test]
fn owner_generation_drops_payload_its_provider_no_longer_sends() {
    let image = image();
    let attached = ids(&[image.id.as_str()]);
    let selected = record("second", &attached, &attached, std::slice::from_ref(&image));
    let emptied = record("third", &ids(&[]), &attached, std::slice::from_ref(&image));
    validate_checked_owner_transition(&transition(selected, emptied)).unwrap();
}

#[test]
fn owner_payload_binding_stays_read_only() {
    let image = image();
    let first = record("first", &ids(&[]), &ids(&[]), std::slice::from_ref(&image));
    let second = record("second", &ids(&[image.id.as_str()]), &ids(&[]), std::slice::from_ref(&image));
    for access in [json!({"read":true,"change":true}), json!({"read":true,"create":true}), json!({"read":true,"delete":true})] {
        let widened = with_access(second.clone(), "second", image.id.as_str(), access);
        assert_eq!(validate_checked_owner_transition(&transition(first.clone(), widened)).unwrap_err(), REJECTED);
    }
}

#[test]
fn owner_keeps_role_and_context_bindings_its_provider_also_selected() {
    let image = image();
    for protected in [ROLE, CONTEXT] {
        let payload = [image.clone(), selected(protected)];
        let first = record("first", &ids(&[]), &ids(&[]), &payload);
        let kept = ids(&[image.id.as_str()]).into_iter().filter(|id| id != protected).collect::<Vec<_>>();
        let dropped = record("second", &kept, &ids(&[]), &payload);
        assert_eq!(validate_checked_owner_transition(&transition(first, dropped)).unwrap_err(), REJECTED, "{protected} was dropped");
    }
}
