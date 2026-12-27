#[tokio::test]
async fn a_declared_instruction_arrival_opens_its_turn_as_one_retained_tool_output() {
    let message = serde_json::json!({"action":"followup","control_id":"peer-1","text":"Report what the source run left open."});
    let message_bytes = serde_json::to_vec(&message).unwrap();
    let message_ref = ArtifactRef {
        id: octopus_descriptors::ArtifactId::new("peer-instruction"),
        content: octopus_ledger::ContentHash::of_bytes(&message_bytes),
    };
    let instruction = peer_input_text(&serde_json::from_value(message.clone()).unwrap(), &message_ref, None).unwrap();
    let item = serde_json::json!({
        "type":"functionCallOutput","id":"instruction-1","name":"octopus_instruction",
        "namespace":"formed_interfaces","output":instruction,
    });
    let answer = serde_json::json!({"type":"agentMessage","id":"answer-1","text":"Nothing is open.","phase":"final_answer"});
    let done = serde_json::json!({
        "id":"turn-2","items":[item, answer],"itemsView":"full","status":"completed","error":null,
    });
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
    *'"method":"thread/turns/list"'*) printf '{"id":%s,"result":{"data":[],"nextCursor":null,"backwardsCursor":null}}\n' "$id" ;;
    *'"method":"thread/items/list"'*) printf '{"id":%s,"result":{"data":[],"nextCursor":null,"backwardsCursor":null}}\n' "$id" ;;
    *'"method":"thread/resume"'*) printf '{"id":%s,"result":%s}\n' "$id" "$3" ;;
    *'"method":"hooks/list"'*) printf '{"id":%s,"result":{"data":[]}}\n' "$id" ;;
    *'"method":"thread/inject_items"'*) printf '{"id":%s,"result":{}}\n' "$id" ;;
    *'"method":"turn/start"'*'"input":[]'*'"toolOutput":{'*)
      printf '{"id":%s,"result":{"turn":{"id":"turn-2","items":[],"itemsView":"notLoaded","status":"inProgress","error":null}}}\n' "$id"
      printf '{"method":"item/started","params":{"threadId":"thr-exact","turnId":"turn-2","startedAtMs":10,"item":%s}}\n' "$4"
      printf '{"method":"item/completed","params":{"threadId":"thr-exact","turnId":"turn-2","completedAtMs":11,"item":%s}}\n' "$4"
      printf '%s\n' '{"method":"thread/tokenUsage/updated","params":{"threadId":"thr-exact","turnId":"turn-2","tokenUsage":{"total":{"totalTokens":100,"inputTokens":80,"cachedInputTokens":0,"outputTokens":20,"reasoningOutputTokens":0},"last":{"totalTokens":100,"inputTokens":80,"cachedInputTokens":0,"outputTokens":20,"reasoningOutputTokens":0},"modelContextWindow":32000}}}'
      printf '%s\n' '{"method":"item/completed","params":{"threadId":"thr-exact","turnId":"turn-2","completedAtMs":20,"item":{"type":"agentMessage","id":"answer-1","text":"Nothing is open.","phase":"final_answer"}}}'
      printf '{"method":"turn/completed","params":{"threadId":"thr-exact","turn":%s}}\n' "$5" ;;
    '{"id":'*) printf '{"id":%s,"error":{"code":-32601,"message":"unexpected request"}}\n' "$id" ;;
  esac
done
"#,
        vec![item.to_string(), done.to_string()],
        &[(
            "retained_tool_output",
            serde_json::json!({"name": "octopus_instruction", "arrival_labels": [PEER_MESSAGE_LABEL]}),
        )],
    ).await;
    let mut settled = continuity("world_provider_codex", "run-a", "thr-exact", 7, None);
    settled.static_context_fingerprint = static_context_fingerprint;
    settled.thread_shape_fingerprint = thread_shape_fingerprint;
    metadata.checkpoint_binding_policy = Some(serde_json::from_value(serde_json::json!({
        "inbound":{"interface":"system_worker_test","config":{"artifact_policy":{"mode":"all"}}},"outbound":[],
    })).unwrap());
    let runtime = metadata.runtime.clone().unwrap();
    let (admitted_record, current_record) = exact_thread_run_records(
        &runtime, "trace:retained-instruction", "system_worker_test", 6, 7, false,
    );
    let earlier: SessionContextArtifact = serde_json::from_value(session_artifact(
        "operator-task", "operator.message", serde_json::json!({"text": "start the source run"}), 1,
    )).unwrap();
    let carrier = bound("settled-answer", serde_json::json!({
        "label": "interface.artifact.output", CODEX_CONTINUITY_FIELD: settled,
        "session_context": {"schema_version": 3, "provider_interface": "world_provider_codex", "artifacts": [earlier.clone()]},
    }));
    let snapshot = ProviderInvocationSessionSnapshot { carrier: carrier.artifact.clone(), artifacts: Arc::new(vec![earlier]) };
    metadata.runtime.as_mut().unwrap().run_record_hash = Some(octopus_ledger::ContentHash::of_bytes(&admitted_record).to_hex());
    metadata.artifact_binding_refs = vec![carrier.artifact.clone(), role.artifact.clone()];
    let envelope = InterfaceInvocationEnvelope {
        artifact: message_ref.clone(),
        artifact_file: InterfaceArtifactFile::write(temp.path().join("input"), PEER_MESSAGE_LABEL, &message_bytes).unwrap(),
        artifact_binding_payloads: vec![carrier, role],
        metadata: Some(metadata),
    };
    let (output, mut output_rx) = ProviderOutputStream::channel();
    let control = CodexTurnControlBroker::new(Some(1));
    let (output_root, live_stream_root) = (temp.path().join("output"), temp.path().join("streams"));
    let invocation = driver.receive_artifact_and_stream_outputs(CodexProviderInvocation {
        callable_tool_names: envelope.granted_tool_names().unwrap().into_iter().collect(),
        input: envelope, emit: output, resolved_session_snapshot: Some(snapshot),
        current_session_context: Arc::new(Vec::new()),
        output_root: &output_root, live_stream_root: &live_stream_root,
        source_movement_seq: 1, attempt: 1, admitted_run_record: &admitted_record, current_run_record: &current_record,
        deferred_context_generations: 0, input_changes_context: true, interrupted_after_artifact: None,
        recovered_handoff_artifacts: Arc::new(Vec::new()), durable_interrupted_continuity: None,
        reconciled_result_continuity: None, control: &control, handoff_barrier: ProviderHandoffBarrier::new(),
    });
    let collect = async {
        let mut emitted = Vec::new();
        while let Some(output) = output_rx.recv().await {
            match output {
                ProviderStreamEmission::Turn(emission) | ProviderStreamEmission::Progress(emission) | ProviderStreamEmission::TerminalGroup { terminal: emission, .. } => {
                    emitted.push((
                        emission.artifact.read_manifest().unwrap().label,
                        serde_json::from_slice::<serde_json::Value>(&emission.artifact.read_payload_bytes().unwrap()).unwrap(),
                    ));
                }
                ProviderStreamEmission::TransportDispatch { admitted, .. } => admitted.send(Ok(())).unwrap(),
                _ => panic!("unexpected output family for an instruction turn"),
            }
        }
        emitted
    };
    let (invoked, emitted) = tokio::join!(invocation, collect);
    invoked.unwrap();
    let requests = std::fs::read_to_string(&requests).unwrap();
    let start: serde_json::Value = serde_json::from_str(
        requests.lines().find(|line| line.contains(r#""method":"turn/start""#)).expect("the instruction starts a native turn"),
    ).unwrap();
    assert_eq!(start["params"]["input"], serde_json::json!([]));
    assert_eq!(start["params"]["toolOutput"], serde_json::json!({
        "name":"octopus_instruction","namespace":"formed_interfaces","output":instruction,"retain":true,
    }));
    let labels = emitted.iter().map(|(label, _)| label.as_str()).collect::<Vec<_>>();
    assert!(!labels.contains(&TURN_ERROR_LABEL), "{labels:?}");
    assert!(emitted.iter().all(|(_, payload)| payload.get("item_id") != Some(&serde_json::json!("instruction-1"))),
        "the recorded instruction is turn input, not model activity: {labels:?}");
    let (_, completed) = emitted.iter().find(|(label, _)| label == TURN_COMPLETED_LABEL)
        .expect("the completed native turn is projected");
    assert_eq!(completed["turn"]["items"][0], item);
    let (_, answer) = emitted.iter().find(|(label, _)| label == INTERFACE_ARTIFACT_OUTPUT_LABEL)
        .expect("the instruction turn settles with its final answer");
    assert_eq!(answer["text"], "Nothing is open.");
    driver.shutdown().await.unwrap();
}
