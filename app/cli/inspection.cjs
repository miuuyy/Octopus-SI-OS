const { isDeepStrictEqual } = require("node:util");

const text = value => typeof value === "string" && value.length ? value : null;
const integer = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const list = value => Array.isArray(value) ? value : [];
const object = value => value && typeof value === "object" && !Array.isArray(value) ? value : {};

function contentHash(value) {
  if (typeof value === "string" && /^[a-f0-9]{64}$/.test(value)) return value;
  if (Array.isArray(value) && value.length === 32
    && value.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255)) {
    return Buffer.from(value).toString("hex");
  }
  return null;
}

function artifactRef(value) {
  const id = text(value?.id), content = contentHash(value?.content);
  return id && content ? { id, content } : null;
}

function markName(row) {
  return typeof row.kind === "string" ? /^MarkOutcomeAdmitted\((.+)\)$/.exec(row.kind)?.[1] ?? null : null;
}

function outboundRefusal(row) {
  const metadata = row.invocation_metadata, refused = metadata?.delivery_verdict?.refused;
  const detail = refused?.detail;
  if (row.kind !== "DeliveryRefused" || metadata?.runtime || refused?.reason !== "policy"
    || detail?.code !== "policy.interface_binding_denied" || !text(detail.interface)
    || detail.interface !== row.to?.Interface) return null;
  return detail;
}

function generation(row) {
  const metadata = object(row.invocation_metadata);
  if (markName(row)) {
    return { runId: text(metadata.run), checkpointId: text(metadata.subject), epoch: integer(metadata.run_epoch) };
  }
  const coordinates = metadata.runtime ?? outboundRefusal(row);
  return { runId: text(coordinates?.run), checkpointId: text(coordinates?.checkpoint), epoch: integer(coordinates?.epoch) };
}

function sameGeneration(row, target) {
  const actual = generation(row);
  return actual.epoch !== null && target.epoch !== null
    && actual.runId === target.runId && actual.checkpointId === target.checkpointId
    && actual.epoch === target.epoch;
}

function receipt(row) {
  const metadata = object(row.invocation_metadata);
  const refused = metadata.delivery_verdict?.refused;
  const verification = refused?.reason === "verification_failed" ? refused.detail : null;
  return {
    seq: integer(row.seq), lamport: integer(row.lamport), kind: text(row.kind), trace: text(row.trace),
    ...generation(row), fromInterface: text(row.from?.Interface), toInterface: text(row.to?.Interface),
    artifact: artifactRef(row.artifact), sourceMovementSeq: integer(metadata.source_movement_seq),
    artifactLabel: text(metadata.checkpoint_admission?.artifact_label ?? metadata.verification_failure?.artifact_label
      ?? verification?.artifact_label),
    sourceFile: text(row.source_file), sourceLine: integer(row.source_line),
    ...(metadata.delivery_scope_seq != null ? { deliveryScopeSeq: integer(metadata.delivery_scope_seq) } : {}),
    ...(metadata.replaces_arrival_seq != null ? { replacesArrivalSeq: integer(metadata.replaces_arrival_seq) } : {}),
    ...(markName(row) ? { arrivalSeq: integer(metadata.arrival_seq) } : {}),
    ...(refused ? { direction: outboundRefusal(row) ? "outbound" : "inbound" } : {}),
    ...(metadata.verification_failure ? { verificationFailure: structuredClone(metadata.verification_failure) } : {}),
    ...(metadata.delivery_verdict ? { deliveryVerdict: structuredClone(metadata.delivery_verdict) } : {}),
  };
}

function requirement(value) {
  return { mark: text(value?.mark), artifact_label: text(value?.artifact_label),
    verifier: text(value?.verifier), params: structuredClone(value?.params ?? null) };
}

function indexed(rows, keyOf) {
  const index = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    const group = index.get(key) ?? [];
    group.push(row);
    index.set(key, group);
  }
  return index;
}

function edgeKey(row) {
  return JSON.stringify([generation(row), text(row.from?.Interface), text(row.to?.Interface),
    text(row.trace), artifactRef(row.artifact)]);
}

function follows(row, prior) {
  return row.seq > prior.seq && integer(row.lamport) !== null && integer(prior.lamport) !== null
    && row.lamport > prior.lamport;
}

function replacesPending(row, prior) {
  const previous = prior.invocation_metadata, current = row.invocation_metadata;
  if (!follows(row, prior) || current.replaces_arrival_seq !== prior.seq || edgeKey(row) !== edgeKey(prior)
    || !contentHash(previous.runtime.run_record_hash) || !contentHash(current.runtime.run_record_hash)
    || (previous.checkpoint_admission.complete && !current.checkpoint_admission.complete)) return false;
  return isDeepStrictEqual(current, {
    ...previous,
    runtime: { ...previous.runtime, run_record_hash: current.runtime.run_record_hash },
    checkpoint_admission: { ...previous.checkpoint_admission, complete: current.checkpoint_admission.complete },
    replaces_arrival_seq: prior.seq,
  });
}

function requiredArrival(row) {
  const input = row.invocation_metadata, runtime = input.runtime;
  const admission = input.checkpoint_admission;
  if (!admission?.required_artifact_labels?.length || input.verification_failure || !text(row.trace) || !artifactRef(row.artifact)
    || row.from?.Interface !== runtime.interface || row.to?.Interface !== runtime.worker) return null;
  const declared = list(input.required_verified_artifacts).map(requirement);
  const labels = new Set(declared.map(item => item.artifact_label));
  const admitted = list(admission.required_artifact_labels);
  const selected = declared.find(item => item.artifact_label === admission.artifact_label);
  if (!selected?.mark || !selected.verifier || !selected.artifact_label
    || labels.size !== declared.length || admitted.length !== labels.size
    || !isDeepStrictEqual(labels, new Set(admitted))) return null;
  return { row, declared, selected, edge: edgeKey(row), proven: false };
}

function recordedProofs(checkpoint, rows, uncertainties) {
  const current = new Map(), conflicts = new Set();
  const proofs = [];
  for (const row of rows) {
    if (row.kind === "InterfaceArrival") {
      const input = row.invocation_metadata;
      const candidate = requiredArrival(row);
      const label = input.checkpoint_admission?.artifact_label;
      const previous = current.get(label);
      if (input.replaces_arrival_seq != null) {
        if (!candidate || !previous || previous.proven || !replacesPending(row, previous.row)) {
          if (previous && !previous.proven) conflicts.add(label);
          uncertainties.push({ code: "invalid_arrival_replacement", checkpointId: checkpoint.checkpointId,
            seq: row.seq, replacesArrivalSeq: input.replaces_arrival_seq, artifactLabel: label });
          continue;
        }
      } else if (!candidate) {
        continue;
      } else if (previous && !previous.proven) {
        conflicts.add(label);
        uncertainties.push({ code: "ambiguous_pending_arrival", checkpointId: checkpoint.checkpointId,
          seq: row.seq, arrivalSeqs: [previous.row.seq, row.seq], artifactLabel: label });
        continue;
      }
      current.set(label, candidate);
      continue;
    }
    if (!markName(row)) continue;
    const mark = row;
    const metadata = object(mark.invocation_metadata), artifact = artifactRef(mark.artifact);
    const packagePin = metadata.verifier_package;
    const descriptorContent = contentHash(packagePin?.descriptor_content);
    const scriptContent = contentHash(packagePin?.script_content);
    if (metadata.name !== markName(mark) || metadata.class !== "success" || !artifact
      || !isDeepStrictEqual(artifact, artifactRef(metadata.evidence)) || !descriptorContent || !scriptContent) {
      uncertainties.push({ code: "incomplete_mark_evidence", checkpointId: checkpoint.checkpointId, seq: mark.seq });
      continue;
    }
    const edge = edgeKey(mark);
    const matching = [...current.values()].filter(({ row, selected, edge: candidateEdge }) =>
      !conflicts.has(selected.artifact_label) && candidateEdge === edge && follows(mark, row)
      && selected.mark === metadata.name && selected.verifier === metadata.verifier);
    if (matching.length !== 1) {
      uncertainties.push({ code: matching.length ? "ambiguous_mark_arrival" : "unmatched_mark_arrival",
        checkpointId: checkpoint.checkpointId, seq: mark.seq, arrivalSeqs: matching.map(item => item.row.seq) });
      continue;
    }
    const { row: arrival, declared, selected } = matching[0], input = arrival.invocation_metadata;
    if (metadata.arrival_seq != null ? metadata.arrival_seq !== arrival.seq : input.replaces_arrival_seq != null) {
      uncertainties.push({ code: "mark_arrival_sequence_mismatch", checkpointId: checkpoint.checkpointId,
        seq: mark.seq, arrivalSeq: integer(metadata.arrival_seq), expectedArrivalSeq: arrival.seq });
      continue;
    }
    matching[0].proven = true;
    proofs.push({
      kind: "recorded_admitted_mark", ...generation(mark), mark: metadata.name,
      artifactLabel: selected.artifact_label, verifier: metadata.verifier, params: selected.params,
      artifact, arrivalSeq: arrival.seq, markSeq: mark.seq, trace: mark.trace,
      fromInterface: text(mark.from?.Interface), toInterface: text(mark.to?.Interface),
      verifierPackage: { descriptorContent, scriptContent },
      ...(input.replaces_arrival_seq != null ? { replacesArrivalSeq: input.replaces_arrival_seq } : {}),
      matchesCurrentRequirements: isDeepStrictEqual(declared, checkpoint.required),
      matchesCurrentEndpoints: arrival.from?.Interface === checkpoint.interfaceId
        && arrival.to?.Interface === checkpoint.worker && input.runtime.ee === checkpoint.ee,
      snapshotCompatibility: "not_evaluated",
    });
  }
  const byArrival = indexed(proofs, proof => proof.arrivalSeq);
  return proofs.filter(proof => {
    if (byArrival.get(proof.arrivalSeq).length === 1) return true;
    uncertainties.push({ code: "multiple_marks_for_arrival", checkpointId: checkpoint.checkpointId,
      seq: proof.markSeq, arrivalSeq: proof.arrivalSeq });
    return false;
  });
}

function linkedSource(row, source) {
  return source?.kind === "InterfaceOutbound" && source.seq === row.invocation_metadata?.source_movement_seq
    && follows(row, source) && row.from?.Interface === source.to?.Interface
    && source.invocation_metadata?.runtime?.interface === source.to?.Interface
    && artifactRef(source.artifact) !== null && isDeepStrictEqual(artifactRef(row.artifact), artifactRef(source.artifact));
}

function checkpointEvidence(checkpoint, rows, bySeq) {
  const arrivals = [], failures = [], rejected = new Map();
  const lastArrival = new Map(), lastFailure = new Map();
  for (const row of rows) {
    if (!["InterfaceArrival", "VerificationFailed", "DeliveryRefused"].includes(row.kind)) continue;
    const entry = receipt(row), metadata = row.invocation_metadata;
    const runtime = metadata.runtime;
    if (entry.sourceMovementSeq !== null) {
      const source = bySeq.get(entry.sourceMovementSeq);
      entry.linkedOutbound = linkedSource(row, source);
      if (entry.direction === "inbound" && !entry.artifactLabel && entry.linkedOutbound) {
        entry.artifactLabel = text(source.invocation_metadata.checkpoint_admission?.artifact_label);
      }
    }
    const label = entry.artifactLabel;
    const required = checkpoint.required.find(item => item.artifact_label === label);
    const refused = entry.deliveryVerdict?.refused;
    const verification = entry.verificationFailure ?? (refused?.reason === "verification_failed" ? refused.detail : null);
    const matches = required && runtime && runtime.ee === checkpoint.ee && runtime.worker === checkpoint.worker
      && runtime.interface === checkpoint.interfaceId && entry.fromInterface === checkpoint.interfaceId
      && entry.toInterface === checkpoint.worker
      && (verification?.mark == null || verification.mark === required.mark)
      && (verification?.verifier == null || verification.verifier === required.verifier)
      && (verification?.artifact_label == null || verification.artifact_label === label)
      && (refused || isDeepStrictEqual(list(metadata.required_verified_artifacts).map(requirement), checkpoint.required));
    if (row.kind === "InterfaceArrival") {
      arrivals.push(entry);
      if (matches) lastArrival.set(label, entry.seq);
      if (!entry.verificationFailure) continue;
      rejected.set(edgeKey(row), { row, index: failures.length });
    } else if (row.kind === "VerificationFailed") {
      const prior = rejected.get(edgeKey(row));
      if (prior && follows(row, prior.row) && isDeepStrictEqual(metadata, prior.row.invocation_metadata)) {
        entry.arrivalSeq = prior.row.seq;
        failures[prior.index] = null;
        rejected.delete(edgeKey(row));
      }
    }
    entry.requirementLabel = matches ? label : null;
    if (matches) lastFailure.set(label, entry);
    failures.push(entry);
  }
  return { arrivals, failures: failures.filter(Boolean), lastArrival, lastFailure };
}

function projectCheckpoint(runId, run, row, rows, bySeq, uncertainties) {
  const checkpoint = {
    runId, checkpointId: text(row.checkpoint_id), epoch: integer(row.epoch),
    active: row.status === "projected", projectedStatus: text(row.status),
    interfaceId: text(row.interface), worker: text(run.worker), ee: text(run.ee_id),
    required: list(row.required_verified_artifacts).map(requirement),
  };
  const scoped = rows.filter(movement => sameGeneration(movement, checkpoint));
  const marks = scoped.filter(movement => markName(movement));
  const { arrivals, failures, lastArrival, lastFailure } = checkpointEvidence(checkpoint, scoped, bySeq);
  const admittedProofs = recordedProofs(checkpoint, scoped, uncertainties);
  const requirements = checkpoint.required.map(required => {
    const evidence = admittedProofs.filter(proof => proof.matchesCurrentRequirements && proof.matchesCurrentEndpoints
      && proof.mark === required.mark && proof.verifier === required.verifier
      && proof.artifactLabel === required.artifact_label && isDeepStrictEqual(proof.params, required.params));
    const completeIdentity = checkpoint.epoch !== null && checkpoint.checkpointId !== null
      && required.mark !== null && required.artifact_label !== null && required.verifier !== null;
    return {
      mark: required.mark, artifactLabel: required.artifact_label, verifier: required.verifier, params: required.params,
      state: !completeIdentity ? "unknown" : evidence.length === 1 ? "recorded_admitted"
        : evidence.length > 1 ? "ambiguous" : "outstanding",
      admittedProofs: evidence,
      lastArrivalSeq: lastArrival.get(required.artifact_label) ?? null,
      lastFailure: lastFailure.get(required.artifact_label) ?? null,
    };
  });
  if (checkpoint.epoch === null) uncertainties.push({ code: "checkpoint_epoch_not_projected", checkpointId: checkpoint.checkpointId });
  if (admittedProofs.some(proof => !proof.matchesCurrentRequirements || !proof.matchesCurrentEndpoints)) {
    uncertainties.push({ code: "checkpoint_contract_changed_within_generation", checkpointId: checkpoint.checkpointId });
  }
  const { required, worker, ee, ...identity } = checkpoint;
  return { ...identity, requirements, admittedProofs,
    recordedMarks: marks.map(row => ({ ...receipt(row), mark: markName(row), verifier: text(row.invocation_metadata?.verifier) })),
    arrivals, failures,
    awaits: structuredClone(object(row.awaits)), runtimeCompletion: "not_evaluated" };
}

function relayEvidence(runId, run, bindings, rows, checkpoints, bySeq) {
  const outbounds = rows.filter(row => row.kind === "InterfaceOutbound");
  const outboundsByInterface = indexed(outbounds, row => text(row.to?.Interface));
  const candidates = [];
  for (const binding of bindings) {
    if (binding.run_id !== runId || binding.direction !== "inbound" || binding.status !== "projected") continue;
    const checkpoint = checkpoints.find(cp => cp.checkpointId === binding.checkpoint_id
      && cp.epoch !== null && cp.epoch === integer(binding.epoch) && cp.active
      && cp.interfaceId === binding.interface_id);
    if (!checkpoint) continue;
    const linked = entry => {
      if (!entry.linkedOutbound || entry.fromInterface !== binding.interface_id || entry.toInterface !== run.worker) return false;
      const runtime = bySeq.get(entry.seq).invocation_metadata.runtime;
      return runtime?.interface === binding.interface_id && runtime.worker === run.worker && runtime.ee === run.ee_id;
    };
    const arrivalsBySource = indexed(checkpoint.arrivals.filter(linked), entry => entry.sourceMovementSeq);
    const failuresBySource = indexed(checkpoint.failures.filter(linked), entry => entry.sourceMovementSeq);
    const proofByArrival = new Map(checkpoint.admittedProofs.map(proof => [proof.arrivalSeq, proof]));
    for (const outbound of outboundsByInterface.get(binding.interface_id) ?? []) {
      const source = generation(outbound), metadata = object(outbound.invocation_metadata);
      if (source.runId === runId && source.checkpointId === checkpoint.checkpointId) continue;
      if (!source.runId || !source.checkpointId || source.epoch === null || integer(outbound.seq) === null
        || !text(outbound.from?.Interface) || !artifactRef(outbound.artifact)
        || metadata.runtime?.interface !== binding.interface_id) continue;
      const arrivals = arrivalsBySource.get(outbound.seq) ?? [], failures = failuresBySource.get(outbound.seq) ?? [];
      const proofs = arrivals.map(row => proofByArrival.get(row.seq)).filter(Boolean);
      candidates.push({
        state: "candidate", checkpointId: checkpoint.checkpointId, epoch: checkpoint.epoch,
        interfaceId: binding.interface_id, outbound: receipt(outbound),
        arrivals, admittedProofs: proofs, failures,
        observation: proofs.length ? "recorded_mark_evidence"
          : arrivals.some(row => !row.verificationFailure) ? "arrival_without_recorded_mark"
          : failures.length ? "recorded_failure" : "no_linked_arrival_observed",
        runtimeDisposition: "not_projected", replayAdmission: "not_evaluated",
        bindingPolicy: "not_evaluated", queued: null,
      });
    }
  }
  return { candidates, recordedOutbounds: outbounds.filter(row => generation(row).runId === runId).map(receipt) };
}

function runProjection(value, runId) {
  if (!value || value.run?.run_id !== runId || !Array.isArray(value.checkpoints) || !Array.isArray(value.bindings)) {
    throw new Error(`Incomplete run projection for ${runId}`);
  }
  return structuredClone({ run: value.run, checkpoints: value.checkpoints, bindings: value.bindings });
}

async function inspectRun(client, runId) {
  if (!client || typeof client.read !== "function") throw new TypeError("inspectRun requires a projection client.read method");
  if (!text(runId) || runId.trim() !== runId) throw new TypeError("inspectRun requires an exact nonempty runId");
  const params = { run_id: runId, include_ledger: false };
  const before = runProjection(await client.read("projection.runs.get", params), runId);
  const ledger = await client.read("projection.envelopes.list", {});
  if (!Array.isArray(ledger?.envelopes)) throw new Error("Incomplete movement envelope projection");
  const after = runProjection(await client.read("projection.runs.get", params), runId);
  const runProjectionStable = isDeepStrictEqual(before, after);
  const uncertainties = [
    { code: "recorded_evidence_only", detail: "No verifier, current policy formation, queue state or runtime replay admission is evaluated." },
    { code: "projection_coverage", detail: "All returned envelopes are inspected; this method exposes neither invalid-row diagnostics nor an atomic registry/ledger revision." },
    { code: "binding_snapshot_not_projected", detail: "Run projection omits full binding policies and formed grants; a recorded mark does not establish current snapshot compatibility." },
  ];
  if (!runProjectionStable) uncertainties.push({ code: "run_projection_changed_during_read" });
  if (after.run.source !== "run_record") uncertainties.push({ code: "current_run_record_not_projected" });
  const bySeq = new Map();
  for (const row of ledger.envelopes) {
    if (integer(row?.seq) === null || bySeq.has(row.seq)) throw new Error("Movement projection has missing or duplicate sequence evidence");
    bySeq.set(row.seq, row);
  }
  const rows = [...ledger.envelopes].sort((a, b) => a.seq - b.seq);
  const gap = rows.findIndex((row, index) => row.seq !== index);
  if (gap !== -1) uncertainties.push({ code: "movement_sequence_gap", expectedSeq: gap, observedSeq: rows[gap].seq });
  const byGeneration = indexed(rows.filter(row => generation(row).runId === runId), row => JSON.stringify(generation(row)));
  const checkpoints = after.checkpoints.map(checkpoint => projectCheckpoint(runId, after.run, checkpoint,
    byGeneration.get(JSON.stringify({ runId, checkpointId: text(checkpoint.checkpoint_id), epoch: integer(checkpoint.epoch) })) ?? [], bySeq, uncertainties));
  return {
    runId, run: after.run, checkpoints,
    outstanding: checkpoints.filter(checkpoint => checkpoint.active).flatMap(checkpoint => checkpoint.requirements
      .filter(required => required.state !== "recorded_admitted")
      .map(required => ({ runId, checkpointId: checkpoint.checkpointId, epoch: checkpoint.epoch, ...required }))),
    relay: relayEvidence(runId, after.run, after.bindings, rows, checkpoints, bySeq),
    coverage: { source: "projection.envelopes.list", rowsRead: rows.length, firstSeq: rows[0]?.seq ?? null,
      lastSeq: rows.at(-1)?.seq ?? null, runProjectionStable, atomic: false, invalidRows: "not_exposed" },
    uncertainties,
  };
}

module.exports = { inspectRun };
