#[tokio::test]
async fn a_turn_cut_by_process_death_continues_from_its_late_result() {
    continue_cut_turn(false, true, None, 0, false).await;
    continue_cut_turn(true, false, Some(TURN_TOKEN_USAGE_LABEL), 0, false).await;
    continue_cut_turn(true, false, Some(TURN_TOKEN_USAGE_LABEL), 0, true).await;
}

#[tokio::test]
async fn a_turn_cut_between_its_calls_resumes_on_its_thread() {
    cut_turn(true, false, Some(TURN_AGENT_MESSAGE_LABEL), 0, false, Some("interrupted")).await;
}

#[tokio::test]
async fn a_finished_or_stopped_turn_is_not_resumed_after_a_restart() {
    cut_turn(true, false, Some(TURN_AGENT_MESSAGE_LABEL), 0, false, Some("completed")).await;
    cut_turn(true, false, Some(TURN_AGENT_MESSAGE_LABEL), 0, false, Some("stopped")).await;
}

#[tokio::test]
async fn a_late_result_adopts_the_context_generation_authored_while_its_call_waited() {
    continue_cut_turn(false, true, None, 2, false).await;
}

async fn continue_cut_turn(own_boundary: bool, input_changes_context: bool, interrupted_after_artifact: Option<&str>, authored_advance: u64, native: bool) {
    cut_turn(own_boundary, input_changes_context, interrupted_after_artifact, authored_advance, native, None).await;
}

struct ExactThreadFixture {
    temp: tempfile::TempDir,
    requests: PathBuf,
    driver: CodexAppServerInterfaceDriver,
    role: octopus_interfaces::ArtifactBindingPayload,
    static_context_fingerprint: String,
    thread_shape_fingerprint: String,
    metadata: octopus_interfaces::InvocationMetadata,
}

async fn spawn_exact_thread_fixture(
    script_body: &str,
    extra_args: Vec<String>,
    extra_private_config: &[(&str, serde_json::Value)],
) -> ExactThreadFixture {
    use octopus_appserver_proto::{ApprovalsReviewer, AskForApproval, SandboxPolicy, SessionSource, Thread, ThreadStatus};
    let temp = tempfile::tempdir().unwrap();
    let cwd = octopus_util_abspath::AbsolutePathBuf::from_absolute_path(temp.path()).unwrap();
    let thread = Thread {
        id: "thr-exact".into(), session_id: "thr-exact".into(), forked_from_id: None, parent_thread_id: None,
        preview: String::new(), ephemeral: false, model_provider: "openai".into(), created_at: 1, updated_at: 1,
        recency_at: Some(1), status: ThreadStatus::Idle, path: None, cwd: cwd.clone(), cli_version: "test".into(),
        source: SessionSource::Exec, thread_source: None, agent_nickname: None, agent_role: None, git_info: None,
        name: None, turns: Vec::new(),
    };
    let read = serde_json::to_string(&ThreadReadResponse { thread: thread.clone() }).unwrap();
    let resume = serde_json::to_string(&ThreadResumeResponse {
        thread, model: "gpt-5.5".into(), model_provider: "openai".into(), service_tier: None, cwd,
        runtime_workspace_roots: Vec::new(), instruction_sources: Vec::new(), approval_policy: AskForApproval::OnFailure,
        approvals_reviewer: ApprovalsReviewer::User, sandbox: SandboxPolicy::DangerFullAccess,
        active_permission_profile: None, reasoning_effort: None, multi_agent_mode: None, initial_turns_page: None,
    }).unwrap();
    let requests = temp.path().join("app-server-requests.jsonl");
    let script = temp.path().join("app-server.sh");
    std::fs::write(&script, script_body).unwrap();
    let mut args = vec![script.display().to_string(), requests.display().to_string(), read, resume];
    args.extend(extra_args);
    let spawned = crate::SpawnAppServerClient::connect(crate::spawn::SpawnConfig {
        bin: "/bin/sh".into(),
        args,
        cwd: Some(temp.path().to_path_buf()), codex_home: None,
        initialize_params: serde_json::from_value(serde_json::json!({
            "clientInfo": {"name": "octopus-test", "version": "0"}, "capabilities": {},
        })).unwrap(),
        compatibility: None, channel_capacity: 16,
    }).await.unwrap();
    let mut private_config = serde_json::json!({
        "model": "gpt-5.5", "reasoning_summary": "none", "web_search": "live",
        "instruction_artifacts": [], "worker_instruction_artifacts": ["role-instruction"], "reference_role_artifacts": [],
        "context_output_labels": codex_context_labels(), "session_snapshot_labels": codex_snapshot_labels(),
        "client_projection_output_labels": codex_client_projection_labels(), "live_stream": live_stream_config_value(),
        "native_tool_namespace": {"name": "formed_interfaces", "description": "Formed interface tools."},
        "model_result_projection": {"max_tokens": 10000}, "private_thread_cold_start": "resume_exact",
    }).as_object().unwrap().clone();
    for (key, value) in extra_private_config {
        private_config.insert((*key).to_string(), value.clone());
    }
    let driver_config = InterfaceDriverConfig { private_config, ..InterfaceDriverConfig::default() };
    let driver = CodexAppServerInterfaceDriver::new_with_config(AppServerClient::Spawn(spawned), Some(&driver_config));
    let role = bound("role-instruction", serde_json::json!({"label":"context.reference","text":"role"}));
    let mut static_bytes = Vec::new();
    append_static_context_source(&mut static_bytes, &role).unwrap();
    static_bytes.extend_from_slice(br#"{"coder-dexec":"coder.exec"}"#);
    let native_affordances = namespace_native_affordances(vec![DynamicToolSpec::Function(DynamicToolFunctionSpec {
        name: "coder-dexec".into(), description: "execute".into(),
        input_schema: serde_json::json!({"type":"object"}), defer_loading: false,
    })], &NativeToolNamespace { name: "formed_interfaces".into(), description: "Formed interface tools.".into() }).unwrap();
    let static_context_fingerprint = sha256_hex(&static_bytes);
    let thread_shape_fingerprint = thread_shape_fingerprint(
        Some("gpt-5.5"), "role", &native_affordances, &static_context_fingerprint,
    ).unwrap();
    let mut grant = octopus_interfaces::GrantProjection::default();
    grant.tools.push("coder.exec".into());
    grant.interface_affordance_specs.push(octopus_ledger::InterfaceToolAffordance {
        name: "coder.exec".into(), description: "execute".into(), args_schema: serde_json::json!({"type":"object"}),
    });
    grant.interface_policy.insert("world_provider_codex".into(), BTreeMap::from([
        ("models".to_string(), serde_json::json!(["gpt-5.5"])),
        ("web_search_modes".to_string(), serde_json::json!(["live"])),
    ]));
    let mut metadata = octopus_interfaces::InvocationMetadata::new(grant).with_runtime(RuntimeInvocationMetadata {
        run: octopus_interfaces::RunId::new("run-a"), ee: octopus_descriptors::EeId::new("ee-a"),
        worker: InterfaceId::new("system_worker_test"), checkpoint: octopus_descriptors::CheckpointId::new("checkpoint-a"),
        interface: InterfaceId::new("world_provider_codex"), epoch: 1, run_record_hash: None,
    });
    metadata.grant.role_artifacts = vec!["role-instruction".into()];
    let read_access = serde_json::json!({"read":true,"change":false,"create":false,"delete":false});
    metadata.grant.artifact_access.insert("role-instruction".into(), serde_json::from_value(read_access).unwrap());
    ExactThreadFixture {
        temp, requests, driver, role, static_context_fingerprint, thread_shape_fingerprint, metadata,
    }
}

fn exact_thread_run_records(
    runtime: &RuntimeInvocationMetadata,
    trace: &str,
    inbound_interface: &str,
    admitted_gen: u64,
    current_gen: u64,
    own_boundary: bool,
) -> (Vec<u8>, Vec<u8>) {
    let mut admitted = serde_json::to_value(octopus_run_record::RunRecord {
        id: runtime.run.clone(), ee: runtime.ee.clone(), worker: runtime.worker.clone(),
        trace: octopus_runtime::TraceId(trace.into()), status: serde_json::json!("running"),
        interface_state: BTreeMap::new(), checkpoints: Vec::new(), active_checkpoints: Vec::new(),
    }).unwrap();
    admitted["interface_state"]["world_provider_codex"] = serde_json::json!({
        "context_generation": admitted_gen,
        "run_authoring_binding": {
            "schema_version":2,"run":"run-a","worker":"system_worker_test","provider_interface":"world_provider_codex",
            "authoring_source_interface":"world_provider_codex","payload_artifact_bindings":[],"checkpoints":[],
        },
    });
    admitted["checkpoints"] = serde_json::json!([{
        "id":"checkpoint-a","run":"run-a","trace":trace,"epoch":1,
        "interface_binding":octopus_runtime::AuthoredInterfaceBinding::all(InterfaceId::new(inbound_interface)),
        "outbound_interface_bindings":[octopus_runtime::AuthoredInterfaceBinding::all(runtime.interface.clone())],
        "artifact_bindings":[],"required_verified_artifacts":[],
    }]);
    admitted["active_checkpoints"] = serde_json::json!(["checkpoint-a"]);
    let admitted_record = serde_json::to_vec(&admitted).unwrap();
    octopus_run_record::RunRecord::from_bytes(&admitted_record).unwrap();
    let mut current = admitted;
    current["interface_state"]["world_provider_codex"]["context_generation"] = serde_json::json!(current_gen);
    if own_boundary {
        current["interface_state"]["world_provider_codex"]["pending_handoff"] = serde_json::json!({
            "source_movement_seq": 1, "terminal": false, "items": [],
        });
    }
    current["checkpoints"] = serde_json::json!([]);
    current["active_checkpoints"] = serde_json::json!([]);
    (admitted_record, serde_json::to_vec(&current).unwrap())
}

/// `settled` names how a turn whose calls were all answered before the restart ended.
async fn cut_turn(own_boundary: bool, input_changes_context: bool, interrupted_after_artifact: Option<&str>, authored_advance: u64, native: bool, settled: Option<&str>) {
    let turns = serde_json::json!({"data":[{
        "id":"turn-1","items":[],"itemsView":"notLoaded","status":settled.filter(|status| *status != "stopped").unwrap_or("interrupted"),"error":null,
    }],"nextCursor":null,"backwardsCursor":null}).to_string();
    let ExactThreadFixture {
        temp, requests, driver, role, static_context_fingerprint, thread_shape_fingerprint, mut metadata,
    } = spawn_exact_thread_fixture(
        r#"#!/bin/sh
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$1"
  id=$(printf '%s\n' "$line" | sed -n 's/^{"id":\([^,]*\),.*/\1/p')
  case "$line" in
    *'"method":"initialize"'*) printf '{"id":%s,"result":{"userAgent":"codex/test","codexHome":"/tmp"}}\n' "$id" ;;
    *'"method":"thread/read"'*) printf '{"id":%s,"result":%s}\n' "$id" "$2" ;;
    *'"method":"thread/turns/list"'*) printf '{"id":%s,"result":%s}\n' "$id" "$4" ;;
    *'"method":"thread/items/list"'*) printf '{"id":%s,"result":{"data":[],"nextCursor":null,"backwardsCursor":null}}\n' "$id" ;;
    *'"method":"thread/resume"'*) printf '{"id":%s,"result":%s}\n' "$id" "$3" ;;
    *'"method":"hooks/list"'*) printf '{"id":%s,"result":{"data":[]}}\n' "$id" ;;
    *'"method":"thread/inject_items"'*) printf '{"id":%s,"result":{}}\n' "$id" ;;
    *'"method":"turn/start"'*)
      printf '{"id":%s,"result":{"turn":{"id":"turn-continued","items":[],"itemsView":"notLoaded","status":"inProgress","error":null}}}\n' "$id"
      printf '%s\n' '{"id":"server-tool-2","method":"item/tool/call","params":{"threadId":"thr-exact","turnId":"turn-continued","callId":"call-2","namespace":"formed_interfaces","tool":"coder-dexec","arguments":{"command":"echo $$"}}}' ;;
    '{"id":'*) printf '{"id":%s,"error":{"code":-32601,"message":"unexpected request"}}\n' "$id" ;;
  esac
done
"#,
        vec![turns],
        &[],
    ).await;
    let tool = if native { "artifact.send" } else { "coder.exec" };
    let operation = native.then(|| serde_json::json!({
        "call_id":"create-1","operation_name":"create_run","source_run":"run-a",
        "effect":{"tool":tool,"correlation_id":"call-1","arguments":{}},
        "state":completed_creation("created-run", "create-1"),
    }));
    let mut pending = continuity("world_provider_codex", "run-a", "thr-exact", 7, Some(CodexPendingContinuity::DynamicTool {
        native_operation: operation, turn_id: "turn-1".into(), call_id: "call-1".into(), tool: tool.into(),
    }));
    if settled.is_some() { pending.pending = None; }
    pending.static_context_fingerprint = static_context_fingerprint;
    pending.thread_shape_fingerprint = thread_shape_fingerprint;
    let runtime = metadata.runtime.clone().unwrap();
    let (admitted_record, current_record) = exact_thread_run_records(
        &runtime, "trace:cut-turn", "system_coder",
        if own_boundary { 7 } else { 6 },
        if own_boundary { 8 } else { 7 + authored_advance },
        own_boundary,
    );
    let earlier: SessionContextArtifact = serde_json::from_value(session_artifact(
        "operator-task", "operator.message", serde_json::json!({"text": "restart the runtime and report its new pid"}), 1,
    )).unwrap();
    let carrier = bound("pending-tool-call", serde_json::json!({
        "label": "interface.artifact.output", CODEX_CONTINUITY_FIELD: pending,
        "session_context": {"schema_version": 3, "provider_interface": "world_provider_codex", "artifacts": [earlier.clone()]},
    }));
    let snapshot = ProviderInvocationSessionSnapshot { carrier: carrier.artifact.clone(), artifacts: Arc::new(vec![earlier]) };
    let result_bytes = serde_json::to_vec(&serde_json::json!({
        "label": format!("{tool}.result"), "tool": tool, "correlation_id": "call-1", "ok": true,
        "body": if native { serde_json::json!({"admitted":{"seq":20}}) } else { serde_json::json!({"output": "restarted · pid 4242 · phase ready\nSURVIVED\n", "exit_code": 0}) },
    })).unwrap();
    metadata.runtime.as_mut().unwrap().run_record_hash = Some(octopus_ledger::ContentHash::of_bytes(&admitted_record).to_hex());
    metadata.artifact_binding_refs = vec![carrier.artifact.clone(), role.artifact.clone()];
    let envelope = InterfaceInvocationEnvelope {
        artifact: ArtifactRef {
            id: octopus_descriptors::ArtifactId::new("cut-call-result"),
            content: octopus_ledger::ContentHash::of_bytes(&result_bytes),
        },
        artifact_file: InterfaceArtifactFile::write(temp.path().join("input"), &format!("{tool}.result"), &result_bytes).unwrap(),
        artifact_binding_payloads: vec![carrier, role],
        metadata: Some(metadata),
    };
    let (output, mut output_rx) = ProviderOutputStream::channel();
    let control = CodexTurnControlBroker::new(Some(1));
    let (output_root, live_stream_root) = (temp.path().join("output"), temp.path().join("streams"));
    let invocation = driver.receive_artifact_and_stream_outputs(CodexProviderInvocation {
        callable_tool_names: envelope.granted_tool_names().unwrap().into_iter().collect(),
        input: envelope, emit: output, resolved_session_snapshot: Some(snapshot),
        current_session_context: Arc::new(if settled == Some("stopped") {
            vec![serde_json::from_value(session_artifact("operator-stop", TURN_CONTROL_ACKNOWLEDGED_LABEL,
                serde_json::json!({"action":"interrupt","status":"acknowledged"}), 2)).unwrap()]
        } else { Vec::new() }),
        output_root: &output_root, live_stream_root: &live_stream_root,
        source_movement_seq: 1, attempt: 1, admitted_run_record: &admitted_record, current_run_record: &current_record,
        deferred_context_generations: 0, input_changes_context, interrupted_after_artifact: interrupted_after_artifact.map(str::to_owned),
        recovered_handoff_artifacts: Arc::new(Vec::new()), durable_interrupted_continuity: None,
        reconciled_result_continuity: None, control: &control, handoff_barrier: ProviderHandoffBarrier::new(),
    });
    let collect = async {
        let mut labels = Vec::new();
        let mut call = None;
        let mut turn_dispatch = None;
        while let Some(output) = output_rx.recv().await {
            match output {
                ProviderStreamEmission::Turn(emission) | ProviderStreamEmission::Progress(emission) | ProviderStreamEmission::TerminalGroup { terminal: emission, .. } => {
                    let label = emission.artifact.read_manifest().unwrap().label;
                    if label == TOOL_CALL_LABEL {
                        call = Some(serde_json::from_slice::<serde_json::Value>(&emission.artifact.read_payload_bytes().unwrap()).unwrap());
                    }
                    labels.push(label);
                }
                ProviderStreamEmission::TransportDispatch { artifact, admitted } => {
                    let evidence = serde_json::from_slice::<serde_json::Value>(
                        &artifact.read_payload_bytes().unwrap(),
                    )
                    .unwrap();
                    if evidence["method"] == "turn/start" {
                        assert!(!std::fs::read_to_string(&requests)
                            .unwrap()
                            .contains(r#""method":"turn/start""#));
                        assert!(turn_dispatch.replace(evidence).is_none());
                    }
                    admitted.send(Ok(())).unwrap();
                }
                ProviderStreamEmission::InterruptedResult { .. } => panic!("a turn cut by process death must continue, not close"),
                _ => panic!("unexpected output family for a cut turn continuation"),
            }
        }
        (labels, call, turn_dispatch)
    };
    let (invoked, (labels, call, turn_dispatch)) = tokio::join!(invocation, collect);
    invoked.unwrap();
    assert!(!labels.iter().any(|label| label == TURN_INTERRUPTED_RESULT_LABEL), "{labels:?}");
    let requests = std::fs::read_to_string(&requests).unwrap();
    if matches!(settled, Some("completed" | "stopped")) {
        assert!(labels.contains(&TURN_ERROR_LABEL.to_string()) && !requests.contains(r#""method":"turn/start""#), "{labels:?}");
        return driver.shutdown().await.unwrap();
    }
    if settled.is_some() {
        assert!(!labels.contains(&TURN_ERROR_LABEL.to_string()), "{labels:?}");
        assert!(!requests.contains(r#""method":"thread/inject_items""#), "the thread already holds what the turn had received");
        let start: serde_json::Value = serde_json::from_str(requests.lines().find(|line| line.contains(r#""method":"turn/start""#)).unwrap()).unwrap();
        assert_eq!((&start["params"]["threadId"], &start["params"]["input"], &start["params"]["turnTrigger"]),
            (&serde_json::json!("thr-exact"), &serde_json::json!([]), &serde_json::json!(TURN_TRIGGER_RESUME_INTERRUPTED_TASK)));
        let call = call.expect("the resumed turn reaches its next call");
        let continued: CodexContinuityState = serde_json::from_value(call[CODEX_CONTINUITY_FIELD].clone()).unwrap();
        assert_eq!((continued.thread_id.as_str(), continued.context_generation), ("thr-exact", 9));
        return driver.shutdown().await.unwrap();
    }
    let injection: serde_json::Value = serde_json::from_str(
        requests.lines().find(|line| line.contains(r#""method":"thread/inject_items""#)).unwrap(),
    ).unwrap();
    assert!(injection["params"]["items"].as_array().unwrap().iter().all(|item| item["type"] == "message"),
        "a cut turn continues with context messages, never a fabricated tool result");
    let start_frame = requests
        .split_inclusive('\n')
        .find(|line| line.contains(r#""method":"turn/start""#))
        .expect("the provider starts the continuation itself");
    let dispatch = turn_dispatch.expect("the turn start has an admitted dispatch");
    assert_eq!(dispatch["request"]["bytes"], start_frame.len());
    assert_eq!(
        dispatch["request"]["blake3"],
        octopus_ledger::ContentHash::of_bytes(start_frame.as_bytes()).to_hex()
    );
    let start: serde_json::Value = serde_json::from_str(start_frame).unwrap();
    assert_eq!(start["params"]["threadId"], "thr-exact");
    assert_eq!(start["params"]["input"], serde_json::json!([]));
    assert_eq!(start["params"]["turnTrigger"], TURN_TRIGGER_RESUME_INTERRUPTED_TASK);
    assert!(start["params"]["additionalContext"].is_null());
    let context = injection["params"]["items"].to_string();
    if native { assert!(context.contains("create_run") && context.contains("created-run") && context.contains("seed_admitted"), "{context}"); }
    else { assert!(context.contains("coder.exec") && context.contains("SURVIVED") && context.contains("pid 4242"), "{context}"); }
    let call = call.expect("the continued turn reaches its next call");
    assert_eq!(call["correlation_id"], "call-2");
    let continued: CodexContinuityState = serde_json::from_value(call[CODEX_CONTINUITY_FIELD].clone()).unwrap();
    assert_eq!(continued.thread_id, "thr-exact");
    assert!(continued.interrupted_pending.is_none() && continued.native_terminal.is_none());
    assert!(matches!(continued.pending, Some(CodexPendingContinuity::DynamicTool { ref call_id, .. }) if call_id == "call-2"));
    assert_eq!(continued.context_generation, 9 + authored_advance, "the late result and the next call each advance the call's generation once");
    driver.shutdown().await.unwrap();
}
