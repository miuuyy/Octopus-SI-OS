use super::*;

#[test]
fn interrupt_revision_replays_exact_sibling_without_reopening_its_call() {
    let descriptor = descriptor();
    let mut value = serde_json::to_value(continuity(585, Some("interrupted_pending"))).unwrap();
    let head = value["interrupted_pending"].clone();
    for n in 1..23 {
        let mut sibling = head.clone();
        sibling["call_id"] = json!(format!("call-z{n}"));
        value["parallel_pending"][format!("tool:call-z{n}")] = json!({"pending": sibling});
    }
    let ack: crate::handler::CodexContinuityState = serde_json::from_value(value.clone()).unwrap();
    let entry = |label: &str, seq, body: serde_json::Value| {
        let hash = ContentHash::of_bytes(&serde_json::to_vec(&body).unwrap());
        octopus_run_authoring::SessionContextArtifact {
            label: label.to_string(),
            source_artifact: ArtifactRef {
                id: ArtifactId::new(format!("{label}:{}", hash.to_hex())),
                content: hash,
            },
            source_movement_seq: Some(seq),
            payload: body.into(),
        }
    };
    let labels = codex_context_output_labels(&descriptor).unwrap();
    let stop = entry(
        "turn.control.acknowledged",
        298135,
        json!({
            "action":"interrupt", "status":"acknowledged", "codex_continuity":value,
        }),
    );
    let result = entry(
        "coder.exec.result",
        93971,
        json!({
            "tool":"coder.exec","label":"coder.exec.result","correlation_id":"call-z2","ok":true,"body":{},
        }),
    );
    value["parallel_pending"]
        .as_object_mut()
        .unwrap()
        .remove("tool:call-z2")
        .unwrap();
    value["context_generation"] = json!(587);
    let sibling = entry(
        "turn.interrupted.result",
        300662,
        json!({
            "label":"turn.interrupted.result","result_kind":"tool_result","correlation_id":"call-z2",
            "thread_id":"thread-a","turn_id":"turn-a","ok":true,"turn_interrupted":true,
            "returned_to_model":false,"result_disposition":"durably_admitted_after_interrupt",
            "source_artifact":result.source_artifact,"codex_continuity":value,
        }),
    );
    let entries = [stop, result, sibling];
    let anchor_ref = entries[0].source_artifact.clone();
    let anchor = Some((&anchor_ref, 298135));
    let checked = crate::handler::checked_interrupted_context_revision(
        &ack,
        &entries,
        &labels,
        None,
        anchor,
        |_, _| Ok(()),
    )
    .unwrap();
    assert_eq!(serde_json::to_value(&checked).unwrap(), value);
    let next = json!({"tool":"coder.exec","label":"coder.exec.result","correlation_id":"call-z3","ok":true,"body":{}});
    assert!(
        exact_interrupted_result_payload(
            "coder.exec.result",
            &serde_json::to_vec(&next).unwrap(),
            &checked
        )
        .unwrap()
    );
    assert_eq!(
        crate::handler::checked_interrupted_context_revision(
            &ack,
            &entries,
            &labels,
            Some(300662),
            anchor,
            |_, _| Ok(())
        )
        .unwrap(),
        ack
    );
    assert!(
        crate::handler::checked_interrupted_context_revision(
            &ack,
            &[entries[0].clone(), entries[2].clone()],
            &labels,
            None,
            anchor,
            |_, _| Ok(())
        )
        .is_err()
    );
    let mut forged = entries.clone();
    forged[1].payload["ok"] = json!(false);
    assert!(
        crate::handler::checked_interrupted_context_revision(
            &ack,
            &forged,
            &labels,
            None,
            anchor,
            |_, _| Ok(())
        )
        .is_err()
    );
    let mut forged = entries;
    forged[2].payload["codex_continuity"]["parallel_pending"]
        .as_object_mut()
        .unwrap()
        .remove("tool:call-z3");
    assert!(
        crate::handler::checked_interrupted_context_revision(
            &ack,
            &forged,
            &labels,
            None,
            anchor,
            |_, _| Ok(())
        )
        .is_err()
    );
}

#[test]
fn receipt_window_checks_distinct_inputs_and_refreshes_only_complete_append_boundaries() {
    let dir = tempfile::tempdir().unwrap();
    let desc = descriptor();
    let ctx = context(dir.path(), &desc);
    let run = RunId::new("run-a");
    let own = Endpoint::Interface(ctx.interface.clone());
    let worker = Endpoint::Interface(InterfaceId::new("system_worker_test"));
    let item = cache_artifact(&ctx, &artifact(dir.path(), "sample", json!({"sample":1})));
    let input = |seq| {
        movement(
            seq,
            MovementKind::InterfaceOutbound,
            worker.clone(),
            own.clone(),
            item.clone(),
        )
    };
    let output = |seq| {
        movement(
            seq,
            MovementKind::InterfaceArrival,
            own.clone(),
            worker.clone(),
            item.clone(),
        )
    };
    write_movements(&ctx.movements_path, &[input(0), input(1), output(2)]);
    let mut window = ResultWindow::default();
    let decoder = DurableMovementDecoder::for_log(&ctx.movements_path);
    let candidates = |w: &mut ResultWindow, source| {
        let (mut file, len, limit) = open_arbitration_snapshot(&ctx).unwrap();
        w.candidates(
            &ctx,
            &run,
            source,
            &mut file,
            len,
            limit,
            &decoder,
            (0, 0),
            &BTreeSet::new(),
        )
        .map(|v| v.map(|v| v.into_iter().map(|(r, _)| r.seq).collect::<Vec<_>>()))
    };
    assert_eq!(candidates(&mut window, 0).unwrap(), Some(vec![2]));
    window.remember_source(2, 0);
    append_movement(&ctx.movements_path, &output(3));
    assert_eq!(candidates(&mut window, 1).unwrap(), Some(vec![3]));
    window.remember_source(3, 1);
    assert_eq!(candidates(&mut window, 0).unwrap(), Some(vec![2]));
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(&ctx.movements_path)
        .unwrap();
    file.write_all(b"{").unwrap();
    assert_eq!(candidates(&mut window, 1).unwrap(), None);
    file.write_all(b"}\n").unwrap();
    assert!(candidates(&mut window, 1).is_err());
}
