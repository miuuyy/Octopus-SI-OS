#[test]
fn windows_delegation_checks_the_bound_owner_decode_against_its_exact_source() {
    use super::{
        ToolDoorArtifactDecodeError, ToolDoorArtifactDecodePurpose, ToolResultTarget,
        require_tool_in_invocation_grant, windows_owner_decode as proof,
    };

    fn decode(
        ctx: &InterfaceLiftContext,
        envelope: &InterfaceInvocationEnvelope,
        purpose: ToolDoorArtifactDecodePurpose,
    ) -> Result<Option<ToolCallArtifact>, ToolDoorArtifactDecodeError> {
        assert_eq!(purpose, ToolDoorArtifactDecodePurpose::HistoricalIdentity);
        let source = ctx.source_movement(envelope)?;
        if source.from != Endpoint::Interface(InterfaceId::new("publisher")) {
            return Err("the owner refused this publisher".into());
        }
        Ok(Some(ToolCallArtifact {
            tool: "test.tool".into(),
            arguments: serde_json::json!({"value": "x".repeat(192 * 1024)}),
            correlation_id: Some("bound-reply".into()),
            label: None,
            source_interface_evidence: BTreeMap::new(),
        }))
    }

    let root = tempfile::tempdir().unwrap();
    let root = root.path();
    let (door, formation) = test_formation("owner_decode");
    let pins = &formation.tool_descriptor_hashes;
    let mut ctx = test_lift_context(root, door.clone());
    let limits = InterfaceHostIoLimits {
        max_control_frame_bytes: 64 * 1024,
        max_stderr_bytes: 64 * 1024,
        max_manifest_bytes: 64 * 1024,
        max_payload_bytes: 1024 * 1024,
    };
    ctx.host_io_limits = Some(limits);
    let metadata = InvocationMetadata::new(GrantProjection {
        tools: vec!["test.tool".into()],
        ..Default::default()
    })
    .with_runtime(RuntimeInvocationMetadata {
        run: RunId::new("owner_decode"),
        ee: EeId::new("ee_test"),
        worker: InterfaceId::new("system_worker_test"),
        checkpoint: CheckpointId::new("bound_checkpoint"),
        interface: door.clone(),
        epoch: 0,
        run_record_hash: None,
    });
    let envelope_for = |label, payload: &[u8]| {
        let artifact = store_recovery_artifact(root, label, payload);
        let blobs = root.join("blobs");
        InterfaceInvocationEnvelope {
            artifact_file: InterfaceArtifactFile::new(blobs.join(artifact.content.to_hex()))
                .unwrap()
                .with_payload_cache_root(&blobs),
            artifact,
            artifact_binding_payloads: vec![],
            metadata: Some(metadata.clone()),
        }
    };
    let envelope = envelope_for(
        "owner.signal",
        br#"{"tool":"other","arguments":{"path":"untrusted"},"correlation_id":"wrong"}"#,
    );
    let source = Movement {
        seq: Seq(0),
        lamport: Lamport(1),
        recorded_at_unix_ms: 1,
        trace: TraceId("owner_decode".into()),
        kind: MovementKind::InterfaceOutbound,
        from: Endpoint::Interface(InterfaceId::new("publisher")),
        to: Endpoint::Interface(door.clone()),
        artifact: Some(envelope.artifact.clone()),
        invocation_metadata: Some(metadata.clone().into()),
    };
    write_recovery_ledger(root, std::slice::from_ref(&source));
    let target = ToolResultTarget {
        tool: "test.tool".into(),
        correlation_id: Some("bound-reply".into()),
    };
    let arguments = serde_json::json!({"value": "x".repeat(192 * 1024)});
    let dispatch = Some((&target, &arguments));
    let max = limits.max_payload_bytes;
    let capture =
        |dispatch| proof::capture(&ctx, &source, &envelope, Some(decode), pins, dispatch, max);
    let bytes = capture(dispatch).unwrap().unwrap();
    let hash = ContentHash::of_bytes(&bytes).to_hex();
    let supplied = Some((hash.as_str(), bytes.as_slice()));
    let (call, pin, captured) = proof::resolve(&ctx, &source, &envelope, supplied).unwrap();
    assert_eq!(ToolResultTarget::from(&call), target);
    assert_eq!(call.arguments, arguments);
    assert_eq!(pin.as_ref(), pins.get(&call.tool));
    require_tool_in_invocation_grant(&captured, &call.tool).unwrap();
    assert!(require_tool_in_invocation_grant(&captured, "other").is_err());
    assert!(proof::resolve(&ctx, &source, &envelope, None).is_err());
    assert!(proof::resolve(&ctx, &source, &envelope, Some(("wrong", &bytes))).is_err());
    let mut denied = envelope.clone();
    let blocked = InvocationMetadata::new(GrantProjection {
        tools: vec!["test.tool".into()],
        hard_blocked_tools: vec!["test.tool".into()],
        ..Default::default()
    })
    .with_runtime(metadata.runtime().unwrap().clone());
    denied.metadata = Some(blocked.clone());
    let mut blocked_source = source.clone();
    blocked_source.invocation_metadata = Some(blocked.into());
    let blocked_bytes = proof::capture(
        &ctx,
        &blocked_source,
        &denied,
        Some(decode),
        pins,
        None,
        max,
    )
    .unwrap()
    .unwrap();
    let blocked_pin = ContentHash::of_bytes(&blocked_bytes).to_hex();
    assert!(
        proof::resolve(
            &ctx,
            &blocked_source,
            &denied,
            Some((&blocked_pin, &blocked_bytes))
        )
        .unwrap_err()
        .contains("hard-blocked")
    );
    let mut refused = source.clone();
    refused.from = Endpoint::Interface(InterfaceId::new("foreign"));
    assert!(
        proof::capture(&ctx, &refused, &envelope, Some(decode), pins, dispatch, max)
            .unwrap_err()
            .contains("owner refused")
    );
    let mut changed = source.clone();
    changed.recorded_at_unix_ms += 1;
    assert!(proof::resolve(&ctx, &changed, &envelope, supplied).is_err());
    assert!(proof::capture(&ctx, &source, &envelope, None, pins, dispatch, max).is_err());
    assert!(proof::capture(&ctx, &source, &envelope, Some(decode), pins, dispatch, 1024).is_err());
    assert!(
        proof::capture(
            &ctx,
            &source,
            &envelope,
            Some(decode),
            &BTreeMap::new(),
            dispatch,
            max
        )
        .is_err()
    );
    let mut wrong_target = target.clone();
    wrong_target.correlation_id = Some("wrong".into());
    assert!(capture(Some((&wrong_target, &arguments))).is_err());
    let other_arguments = serde_json::json!({});
    assert!(capture(Some((&target, &other_arguments))).is_err());
    let mut process = process_declaration(BTreeSet::new());
    let pin = pin.unwrap();
    proof::check_descriptor(&pin, "hash-tool", &process).unwrap();
    assert!(proof::check_descriptor(&pin, "changed", &process).is_err());
    process
        .authority
        .write_argument_paths
        .push(ProcessArgumentPathSpec {
            pointer: "/path".into(),
            within_root_slots: BTreeSet::from(["workspace".into()]),
            include_parent: false,
        });
    assert!(proof::check_descriptor(&pin, "hash-tool", &process).is_err());

    let direct = envelope_for("tool.call", br#"{"tool":"test.tool","arguments":{}}"#);
    let mut direct_source = source.clone();
    direct_source.artifact = Some(direct.artifact.clone());
    assert!(proof::resolve(&ctx, &direct_source, &direct, supplied).is_err());
    assert!(
        proof::resolve(&ctx, &direct_source, &direct, None)
            .unwrap()
            .1
            .is_none()
    );
    let mut duplicate = source.clone();
    duplicate.seq = Seq(1);
    write_recovery_ledger(root, &[source.clone(), duplicate]);
    assert!(
        capture(dispatch)
            .unwrap_err()
            .contains("duplicate source call identity")
    );
    let reply = ToolResultArtifact::success(
        "test.tool",
        target.correlation_id.clone(),
        serde_json::json!({}),
    );
    let mut result = source.clone();
    result.seq = Seq(1);
    result.kind = MovementKind::InterfaceArrival;
    result.from = Endpoint::Interface(door);
    result.to = Endpoint::Interface(metadata.runtime().unwrap().worker.clone());
    result.artifact = Some(store_recovery_artifact(
        root,
        "test.tool.result",
        &serde_json::to_vec(&reply).unwrap(),
    ));
    write_recovery_ledger(root, &[source.clone(), result]);
    assert!(
        capture(dispatch)
            .unwrap_err()
            .contains("already has an admitted result")
    );
    assert_eq!(capture(None).unwrap().unwrap(), bytes);
}
