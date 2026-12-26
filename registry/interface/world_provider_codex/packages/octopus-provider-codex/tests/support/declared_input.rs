#[tokio::test]
async fn declared_input_steers_before_closure_and_replays_without_another_effect() {
    Box::pin(verify_steering_and_replay(false)).await;
}

#[tokio::test]
async fn standing_sensor_steers_before_closure_and_replays_without_another_effect() {
    Box::pin(verify_steering_and_replay(true)).await;
}

async fn verify_steering_and_replay(sensor: bool) {
    use crate::handler::{CodexTurnControlTarget, CodexTurnOutput, PendingServerRequests, TransportStateScope, TurnSink};
    let temp = tempfile::tempdir().unwrap();
    let mut descriptor = descriptor();
    let config = &mut descriptor.interface_driver_config.as_mut().unwrap().private_config;
    let declaration = config["input_messages"]["realtime.delegation"].clone();
    config["input_messages"].as_object_mut().unwrap().insert("custom.user.request".into(), declaration);
    let ctx = context(temp.path(), &descriptor);
    let first = artifact(&temp.path().join("first"), "operator.message", json!({"text":"Begin work"}));
    let first_ref = cache_artifact(&ctx, &first);
    let second_payload = if sensor {
        json!({"value":"changed", "untrusted_external_data":true, "message_id":"external"})
    } else {
        json!({
            "input_text":null, "delegation_id":"request-2", "call_id":"call-1", "correlation_id":"offer-1",
            "transcript":[{"role":"user","text":"Begin work"},{"role":"user","text":"Show the work"}],
            "client_context":[{"name":"client_state","text":"Widget: hidden."}]
        })
    };
    let label = if sensor { "custom.sensor.event" } else { "custom.user.request" };
    let second = artifact(&temp.path().join("second"), label, second_payload.clone());
    let second_ref = cache_artifact(&ctx, &second);
    let mut event = movement(1, MovementKind::InterfaceOutbound, Endpoint::Interface("world_request".into()), Endpoint::Interface(descriptor.id.clone()), second_ref.clone());
    if sensor {
        let mut metadata = runtime_metadata();
        let mut record = octopus_run_record::RunRecord::from_bytes(&pinned_test_run_record()).unwrap();
        let checkpoint = &mut record.checkpoints[0];
        let inbound = octopus_runtime::AuthoredInterfaceBinding::all("world_request".into());
        checkpoint.interface_binding = Some(inbound.clone());
        record.interface_state.entry(descriptor.id.clone()).or_default().insert("run_authoring_binding".into(), json!({
            "schema_version":2, "run":record.id, "worker":record.worker, "provider_interface":descriptor.id,
            "authoring_source_interface":descriptor.id, "checkpoints":[{"name":"sensor", "role":"stable",
                "include_context":true, "interface_binding":inbound, "required_verified_artifacts":[],
                "outbound_interface_bindings":checkpoint.outbound_interface_bindings}]
        }));
        metadata.checkpoint_binding_policy = Some(octopus_ledger::CheckpointBindingPolicySnapshot { inbound, outbound: checkpoint.outbound_interface_bindings.clone() });
        metadata.checkpoint_admission = Some(octopus_ledger::CheckpointAdmissionMetadata { artifact_label: label.into(), complete: true, required_artifact_labels: vec![] });
        metadata.grant.interfaces.push("world_request".into());
        metadata.grant.attached_interface_bindings.push(octopus_ledger::AttachedInterfaceBinding {
            interface:"world_request".into(), interface_type:"world".into(), direction:"inbound".into(), role:"sensor".into(),
        });
        let bytes = serde_json::to_vec(&record).unwrap();
        let pin = ContentHash::of_bytes(&bytes).to_hex();
        std::fs::write(ctx.blobs_dir.join(&pin), bytes).unwrap();
        metadata.runtime.as_mut().unwrap().run_record_hash = Some(pin);
        event.invocation_metadata = Some(metadata.into());
    }
    write_movements(&ctx.movements_path, &[
        movement(0, MovementKind::InterfaceOutbound, Endpoint::Interface("world_operator".into()), Endpoint::Interface(descriptor.id.clone()), first_ref.clone()),
        event,
    ]);
    let mut reader = LedgerTailReader::open(&ctx).unwrap();
    let first_page = reader.read_new_uncommitted_limit(1).unwrap();
    assert_eq!(first_page[0].movement.seq.0, 0);
    let rows = reader.read_new_uncommitted_limit(1).unwrap();
    let source = control_reader_source(&reader, &rows[0], &descriptor).expect("the inflight reader must recognize the input");
    let envelope = &source.envelope;
    let control_id = if sensor { second_ref.id.to_string() } else { "request-2".to_string() };
    let expected_id = control_id.clone();
    if sensor {
        let mut other = envelope.clone();
        other.metadata.as_mut().unwrap().grant.attached_interface_bindings[0].role = "service".into();
        assert!(decode_admitted_turn_control(&ctx, &descriptor, &other).unwrap().is_none());
        let mut stale = envelope.clone();
        stale.metadata.as_mut().unwrap().checkpoint_binding_policy.as_mut().unwrap().outbound.clear();
        assert!(decode_admitted_turn_control(&ctx, &descriptor, &stale).is_err());
    }
    assert!(matches!(decode_admitted_turn_control(&ctx, &descriptor, envelope).unwrap(), Some(CodexTurnControl::Steer { .. })));
    let socket_path = temp.path().join("input.sock");
    let mut listener = crate::uds::UnixListener::bind(&socket_path).await.unwrap();
    let effects = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counted = effects.clone();
    let server = tokio::spawn(async move {
        let mut socket = tokio_tungstenite::accept_async(listener.accept().await.unwrap()).await.unwrap();
        let octopus_appserver_proto::JSONRPCMessage::Request(initialize) = next_test_rpc(&mut socket).await else { panic!("initialize") };
        send_test_result(&mut socket, initialize.id, json!({"userAgent":"fixture","codexHome":"/tmp"})).await;
        assert!(matches!(next_test_rpc(&mut socket).await, octopus_appserver_proto::JSONRPCMessage::Notification(_)));
        let octopus_appserver_proto::JSONRPCMessage::Request(request) = next_test_rpc(&mut socket).await else { panic!("steer") };
        assert_eq!(request.method, "turn/steer");
        let params = request.params.unwrap();
        assert_eq!(params["expectedTurnId"], "turn-a");
        assert_eq!(params["clientUserMessageId"], expected_id);
        if sensor {
            let rendered: serde_json::Value = serde_json::from_str(params["input"][0]["text"].as_str().unwrap()).unwrap();
            assert_eq!(rendered["artifact"], json!({"label":label,"source_interface":"world_request","payload":second_payload}));
        } else {
            let input = params["input"].to_string();
            assert!(input.contains("Widget: hidden."));
            assert!(input.contains("Show the work"));
            assert!(input.contains("offer-1"));
            let context = params["input"].as_array().unwrap().iter().find_map(|item| {
                serde_json::from_str::<serde_json::Value>(item.get("text")?.as_str()?).ok()
                    .filter(|value| value.get("input_message_context").is_some())
            }).expect("full structured request reaches native steering");
            assert_eq!(context["input_message_context"]["fields"], second_payload);
        }
        counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        send_test_result(&mut socket, request.id, json!({"turnId":"turn-a"})).await;
        while let Some(frame) = socket.next().await {
            let frame = match frame {
                Ok(frame) => frame,
                Err(tokio_tungstenite::tungstenite::Error::Io(error))
                    if matches!(error.kind(), std::io::ErrorKind::BrokenPipe | std::io::ErrorKind::ConnectionReset) => break,
                Err(error) => panic!("fixture socket failed: {error}"),
            };
            if frame.is_text() { panic!("replay made another native request: {}", frame.into_text().unwrap()); }
        }
    });
    let client = crate::RemoteAppServerClient::connect(crate::RemoteAppServerConnectArgs {
        endpoint: crate::RemoteAppServerEndpoint::UnixSocket { socket_path: octopus_util_abspath::AbsolutePathBuf::from_absolute_path(&socket_path).unwrap() },
        client_name:"fixture".into(), client_version:"0".into(), experimental_api:false,
        mcp_server_openai_form_elicitation:false, opt_out_notification_methods:vec![], channel_capacity:8,
    }).await.unwrap();
    let (output, mut outputs) = ProviderOutputStream::channel();
    let mut original = continuity(0, None); original.turn_input = Some(first_ref.clone());
    output.continuity.lock().unwrap().continuity = Some(original.clone());
    let broker = CodexTurnControlBroker::new(Some(0));
    let run = RunId::new("run-a");
    let controls = ActiveTurnControls::default();
    controls.lock().await.insert(run.to_string(), broker.clone());
    let (_progress, progress_rx) = tokio::sync::watch::channel(MainReaderProgress { next_seq:0, revision:0 });
    let (fences, fence_rx) = tokio::sync::mpsc::unbounded_channel();
    let task = tokio::spawn(Box::pin(control_reader_life(
        ctx.clone(), descriptor.clone(), ProviderHandoffSession::new(&ctx).unwrap(), controls,
        ControlSourceGates::default(), InterruptedEffectArbiter::new(ctx.clone()), progress_rx, fence_rx,
    )));
    broker.publish(CodexTurnControlTarget::Draining {
        handle:crate::AppServerRequestHandle::Remote(client.request_handle()), request_ids:Arc::new(std::sync::atomic::AtomicI64::new(1)),
        pending_requests:PendingServerRequests::default(), attachments:Default::default(), scope:TransportStateScope::Run("run-a".into()),
        output:Arc::downgrade(&output), continuity:Some(original), handoff_barrier:ProviderHandoffBarrier::new(),
        effect_gate:Arc::new(tokio::sync::Mutex::new(())), turn_interrupted:Arc::new(std::sync::atomic::AtomicBool::new(false)),
        thread_id:"thread-a".into(), turn_id:"turn-a".into(),
    });
    let admission = async {
        let ProviderStreamEmission::Control { emission, source_movement_seq, admitted } = outputs.recv().await.unwrap() else { panic!("control result") };
        assert_eq!(source_movement_seq, 1);
        assert_eq!(effects.load(std::sync::atomic::Ordering::SeqCst), 1);
        let label = emission.artifact.read_manifest().unwrap().label;
        let receipt: serde_json::Value = serde_json::from_slice(&emission.artifact.read_payload_bytes().unwrap()).unwrap();
        assert_eq!(receipt["source_movement_seq"], 1);
        if sensor {
            assert_eq!(label, "turn.input.acknowledged");
        } else {
            assert!(codex_context_output_labels(&descriptor).unwrap().contains(&label));
            assert_eq!(receipt["codex_continuity"]["context_generation"], 1);
        }
        append_movement(&ctx.movements_path, &movement(2, MovementKind::InterfaceArrival, Endpoint::Interface(descriptor.id.clone()),
            Endpoint::Interface("system_worker_test".into()), cache_artifact(&ctx, &emission.artifact)));
        admitted.send(Ok(())).unwrap();
    };
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        admission.await;
        assert!(fence_control_reader(&fences, &run, Some(0)).await.unwrap() >= 2);
    }).await.unwrap();
    let state = output.continuity_snapshot().unwrap();
    let target = if sensor { first_ref } else { second_ref };
    assert_eq!(state.turn_input, Some(target.clone()));
    assert_eq!(state.thread_id, "thread-a");
    let labels = BTreeSet::new();
    let rules = LiveStreamRules::from_private_config_or_disabled(&serde_json::Map::new()).unwrap();
    let emitted_root = temp.path().join("final");
    let sink = TurnSink {
        emit:&output, output_root:&emitted_root, live_stream_root:temp.path(), provider_interface:&descriptor.id,
        run:"run-a", source_movement_seq:0, attempt:1, context_output_labels:&labels,
        client_projection_output_labels:&labels, live_stream_rules:&rules,
        live_stream:std::sync::Mutex::new(None), continuity:output.continuity.clone(),
    };
    let mut final_output = CodexTurnOutput::client("turn.completed", json!({"text":"Work shown"}));
    sink.normalize_output_label(&mut final_output).unwrap();
    let emitted = sink.materialize_normalized(final_output, false).unwrap();
    let body: serde_json::Value = serde_json::from_slice(&emitted.artifact.read_payload_bytes().unwrap()).unwrap();
    assert_eq!(body["in_reply_to"], serde_json::to_value(&target).unwrap());
    assert_eq!(body["codex_continuity"]["turn_input"], serde_json::to_value(&target).unwrap());
    let journal = load_control_journal(&ctx, 1, &run, &control_id, "steer").unwrap().unwrap();
    let TurnControlJournalPhase::Delivered { result } = journal.phase else { panic!("delivered request") };
    if sensor { assert!(result.continuity.is_none()); } else { assert_eq!(result.continuity.unwrap().turn_input, Some(target)); }
    let before = std::fs::read(&ctx.movements_path).unwrap();
    Box::pin(process_control_reader_source(&ctx, &descriptor, &ProviderHandoffSession::new(&ctx).unwrap(),
        &InterruptedEffectArbiter::new(ctx.clone()), &ControlSourceGates::default(), &broker, 1,
        source)).await.unwrap();
    assert_eq!(std::fs::read(&ctx.movements_path).unwrap(), before);
    assert_eq!(effects.load(std::sync::atomic::Ordering::SeqCst), 1);
    broker.finish();
    ctx.cancel.cancel();
    task.await.unwrap().unwrap();
    client.shutdown().await.unwrap(); server.await.unwrap();
}
