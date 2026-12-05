const { isHomeVoiceInput } = require("./operatorChatVoiceInput.cjs");

const { movementBoundaryInterface, movementRunId } = require("./movementRows.cjs");
const {
  nativeTurnRecordedInputs,
  operatorChatEventIdentity,
  operatorChatExecutionScope,
  operatorChatExpandedStreamRows,
  operatorChatProviderFailureActivity,
  operatorChatRuntimeProviderId,
  operatorTurnControlEndsTurn,
  operatorTurnControlOutcome,
} = require("./operatorChatEvents.cjs");
const { isOperatorChatProviderFailureRow, isOperatorChatProviderMovement } = require("./registryRows.cjs");
const { arrayValue, ledgerArtifactLabel, numberValue, rowTimeMs, stringValue } = require("./values.cjs");

function createOperatorChatTurnFold(store) {
  async function operatorChatTurnOpening(
    entry,
    row,
    protocol,
    readPayload = (row) => store.resolveLedgerArtifactPayload(row, { projection: protocol.artifactReadProjection }),
  ) {
    if (movementRunId(row) !== entry.runId) return null;
    const label = ledgerArtifactLabel(row);
    if (isHomeVoiceInput(entry, row)) return "waiting";
    if (
      row.kind === "InterfaceArrival" &&
      label === protocol.inputLabel &&
      movementBoundaryInterface(row, "from") === entry.chatInterfaceId
    ) {
      return "waiting";
    }
    const provider = operatorChatRuntimeProviderId(entry);
    if (!provider) return null;
    if (
      row.kind === "InterfaceOutbound" &&
      movementBoundaryInterface(row, "to") === provider &&
      arrayValue(entry.externalInputs).some(
        (input) =>
          input.interface_id === movementBoundaryInterface(row, "from") &&
          input.checkpoint_id === stringValue(row.runtime?.checkpoint ?? row.invocation_metadata?.runtime?.checkpoint),
      )
    ) {
      return "waiting";
    }
    if (
      row.kind === "InterfaceOutbound" &&
      movementBoundaryInterface(row, "to") === provider &&
      label === "provider.peer.input"
    ) {
      const payload = await readPayload(row);
      return payload?.message?.action === "followup" ? "waiting" : null;
    }
    if (!isOperatorChatProviderMovement(entry, row)) return null;
    if (label === "turn.started") return "working";
    if (label === "provider.transport.dispatch") {
      const payload = await readPayload(row);
      return payload?.provider_interface === provider && payload?.method === "turn/start" ? "working" : null;
    }
    return null;
  }

  async function reduceOperatorChatTurnState(
    initial,
    rows,
    entry,
    protocol,
    readPayload = (row) => store.resolveLedgerArtifactPayload(row, { projection: protocol.artifactReadProjection }),
    finalOnly = false,
  ) {
    const ordered = [...rows].sort((left, right) => numberValue(left.seq, -1) - numberValue(right.seq, -1));
    const executionScope = operatorChatExecutionScope(entry);
    let executionObserved = initial.executionObserved ?? !executionScope;
    let open = initial.open;
    let state = initial.state;
    let lastMovementSeq = initial.lastMovementSeq;
    let updatedAtMs = initial.updatedAtMs;
    let openedMovementSeq = initial.openedMovementSeq ?? null;
    let activeNativeTurn = initial.activeNativeTurn ?? null;
    let pendingInputs = [...(initial.pendingInputs ?? [])];
    const nativeTurns = new Map(initial.nativeTurns ?? []);
    const recordedInputs = new Map([...(initial.recordedInputs ?? [])].map(([key, inputs]) => [key, new Set(inputs)]));
    const nativeKey = (payload) => {
      const thread = stringValue(payload?.thread_id ?? payload?.threadId);
      const turn = operatorChatEventIdentity(payload, "").turn_id;
      return thread && turn ? JSON.stringify([thread, turn]) : null;
    };
    const observeNative = (payload, source) => {
      const key = nativeKey(payload);
      if (!key || !Number.isSafeInteger(source) || source < 0) return null;
      nativeTurns.set(key, Math.min(nativeTurns.get(key) ?? source, source));
      return key;
    };
    const settle = (payload, row, outcome) => {
      const key = nativeKey(payload),
        nativeSource = nativeTurns.get(key);
      const source = payload?.source_movement_seq ?? payload?.additional_details?.source_movement_seq;
      pendingInputs = pendingInputs.filter((input) => {
        if (row.seq <= input.seq) return true;
        if (input.clientId && recordedInputs.get(key)?.has(input.clientId)) return false;
        return nativeSource < input.seq || (Number.isSafeInteger(source) && source < input.seq);
      });
      if (!key || activeNativeTurn === true || activeNativeTurn === key) activeNativeTurn = null;
      open = pendingInputs.length > 0 || activeNativeTurn !== null;
      state = open ? "working" : outcome;
      recordedInputs.delete(key);
      if (!open) recordedInputs.clear();
    };
    // Sealed stream receipts and first-native-source observations only participate
    // in settling pending *client* inputs. If no such input remains or can arrive
    // in this finite slice, they cannot affect open, state, or openedMovementSeq.
    // The full resumable projection always retains those observations.
    const lastInput = finalOnly
      ? ordered.findLastIndex(
          (row) =>
            isHomeVoiceInput(entry, row) ||
            (row.kind === "InterfaceArrival" &&
              ledgerArtifactLabel(row) === protocol.inputLabel &&
              movementBoundaryInterface(row, "from") === entry.chatInterfaceId),
        )
      : ordered.length;
    for (const [index, row] of ordered.entries()) {
      lastMovementSeq = Math.max(lastMovementSeq, numberValue(row.seq, -1));
      updatedAtMs = Math.max(updatedAtMs, rowTimeMs(row));
      if (!executionObserved) {
        executionObserved =
          executionScope.checkpoints.has(
            stringValue(row.runtime?.checkpoint ?? row.invocation_metadata?.runtime?.checkpoint),
          ) || row.seq === executionScope.sourceMovementSeq;
        if (!executionObserved) continue;
      }
      const label = ledgerArtifactLabel(row);
      const providerMovement = isOperatorChatProviderMovement(entry, row);
      const receiptsMatter = !finalOnly || index <= lastInput || pendingInputs.length > 0;
      let providerPayload;
      if (receiptsMatter && providerMovement && label === "turn.stream") {
        const payloads = new Map([[row, await readPayload(row)]]);
        const expanded = await operatorChatExpandedStreamRows([row], payloads, entry.runId, (header) =>
          observeNative(header, header.opened_source_movement_seq),
        );
        for (const event of expanded) {
          if (event.__stream.event_kind !== "input_recorded") continue;
          const receipt = payloads.get(event);
          const key = observeNative(receipt, receipt.source_movement_seq);
          if (!recordedInputs.has(key)) recordedInputs.set(key, new Set());
          recordedInputs.get(key).add(receipt.client_id);
        }
      }
      if (
        providerMovement &&
        label !== "turn.stream" &&
        (receiptsMatter || label === "turn.started" || label === "provider.transport.dispatch")
      ) {
        providerPayload = await readPayload(row);
        if (receiptsMatter)
          observeNative(
            providerPayload,
            providerPayload?.source_movement_seq ?? providerPayload?.additional_details?.source_movement_seq ?? row.seq,
          );
        if (receiptsMatter && label === "turn.completed") {
          for (const input of nativeTurnRecordedInputs(providerPayload)) {
            const key = nativeKey(input);
            if (!recordedInputs.has(key)) recordedInputs.set(key, new Set());
            recordedInputs.get(key).add(input.client_id);
          }
        }
      }
      const opening = await operatorChatTurnOpening(entry, row, protocol, readPayload);
      if (opening) {
        if (opening === "working") activeNativeTurn = nativeKey(providerPayload) ?? true;
        if (
          isHomeVoiceInput(entry, row) ||
          (row.kind === "InterfaceArrival" &&
            label === protocol.inputLabel &&
            movementBoundaryInterface(row, "from") === entry.chatInterfaceId)
        ) {
          const payload = await readPayload(row);
          pendingInputs.push({ seq: row.seq, clientId: stringValue(payload?.message_id) });
        }
        if (!open) {
          open = true;
          openedMovementSeq = numberValue(row.seq, -1);
          state = opening;
        } else if (opening === "working") {
          state = "working";
        }
        continue;
      }
      if (["turn.control.acknowledged", "turn.control.failed"].includes(label)) {
        if (!providerMovement) continue;
        const outcome = operatorTurnControlOutcome(await readPayload(row), row);
        if (outcome?.status === "acknowledged" && outcome.action === "resume") {
          open = true;
          activeNativeTurn = nativeKey(outcome.payload) ?? true;
          openedMovementSeq = numberValue(row.seq, -1);
          state = "working";
          continue;
        }
        if (!open) continue;
        if (label === "turn.control.failed" && outcome?.status === "failed" && outcome.action === "steer") {
          const source = outcome.payload.source_movement_seq;
          const previous = pendingInputs.length;
          pendingInputs = pendingInputs.filter(
            (input) =>
              !(
                input.clientId === outcome.controlId &&
                Number.isSafeInteger(source) &&
                source >= input.seq &&
                source < row.seq
              ),
          );
          if (pendingInputs.length !== previous) {
            open = pendingInputs.length > 0 || activeNativeTurn !== null;
            state = open ? "working" : "failed";
            continue;
          }
        }
        if (operatorTurnControlEndsTurn(outcome)) {
          settle(outcome.payload, row, "idle");
          continue;
        }
        state = "working";
        continue;
      }
      if (!open) continue;
      if (providerMovement && label === "turn.completed") {
        const payload = await readPayload(row);
        settle(payload, row, stringValue(payload?.status ?? payload?.turn?.status) === "failed" ? "failed" : "idle");
        continue;
      }
      if (providerMovement && label === protocol.terminalOutputLabel) {
        settle(await readPayload(row), row, "idle");
        continue;
      }
      if (providerMovement && label === "turn.interrupted.result") {
        settle(await readPayload(row), row, "idle");
        continue;
      }
      if (providerMovement && label === protocol.errorOutputLabel) {
        settle(await readPayload(row), row, "failed");
        continue;
      }
      if (isOperatorChatProviderFailureRow(entry, row)) {
        const payload = await readPayload(row);
        operatorChatProviderFailureActivity(entry, row, payload);
        settle(payload, row, "failed");
        continue;
      }
      state = "working";
    }
    return {
      open,
      state,
      lastMovementSeq,
      updatedAtMs,
      openedMovementSeq,
      executionObserved,
      activeNativeTurn,
      pendingInputs,
      nativeTurns,
      recordedInputs,
    };
  }

  // Maintenance asks for the final open frontier, NOT history or reusable incremental
  // state. A proved ordinary start -> matching completion after all pending inputs
  // is a reset for the client fold: start replaces activeNativeTurn, completion
  // settles it, and there is no pending input to resurrect. Never apply this to the
  // separate transport reader, an overlapping steer, an unproved source or a resumed
  // result whose reply names a different input. No guessed time/window or idle flag.
  // On a validated sequential scan retain scalar offsets for the exact prefix,
  // and coalesce *only* neutral gaps for the no-more-input suffix. A neutral row
  // can change waiting to working, so keep its actual last row, not an idle guess.
  function collectFinalRows(entry, protocol) {
    const scope = operatorChatExecutionScope(entry),
      provider = operatorChatRuntimeProviderId(entry);
    let observed = !scope,
      neutral = null,
      lastInput = -1;
    const all = [],
      selected = [];
    const interest = new Set([
      "turn.started",
      "provider.transport.dispatch",
      "turn.completed",
      "turn.interrupted.result",
      protocol.terminalOutputLabel,
      protocol.errorOutputLabel,
    ]);
    return {
      add(row) {
        const rt = row.invocation_metadata?.runtime;
        if (!observed)
          observed = scope.checkpoints.has(stringValue(rt?.checkpoint)) || row.seq === scope.sourceMovementSeq;
        if (!observed) return;
        all.push(row.seq);
        const label = ledgerArtifactLabel(row),
          from = movementBoundaryInterface(row, "from");
        const input =
          isHomeVoiceInput(entry, row) ||
          (row.kind === "InterfaceArrival" && label === protocol.inputLabel && from === entry.chatInterfaceId);
        if (input) lastInput = all.length - 1;
        const keep =
          input ||
          label === "turn.control.acknowledged" ||
          label === "turn.control.failed" ||
          (row.kind === "InterfaceOutbound" &&
            movementBoundaryInterface(row, "to") === provider &&
            (label === "provider.peer.input" ||
              entry.externalInputs.some(
                (i) => i.interface_id === from && i.checkpoint_id === stringValue(rt?.checkpoint),
              ))) ||
          (isOperatorChatProviderMovement(entry, row) && interest.has(label)) ||
          isOperatorChatProviderFailureRow(entry, row);
        if (keep) {
          if (neutral !== null) selected.push(neutral);
          neutral = null;
          selected.push(row.seq);
        } else neutral = row.seq;
      },
      // Pass the payload reader separately; no mutable projection or disk cache.
      rows(rowAt) {
        return {
          rows: (neutral === null ? selected : [...selected, neutral]).map(rowAt),
          index: { all, lastInput, rowAt },
        };
      },
    };
  }
  async function finalTurnState(rows, entry, protocol, readPayload, index = null) {
    const initial = { open: false, state: "idle", lastMovementSeq: -1, updatedAtMs: 0 };
    const scope = operatorChatExecutionScope(entry);
    let offset =
      !index && scope
        ? rows.findIndex(
            (row) =>
              scope.checkpoints.has(
                stringValue(row.runtime?.checkpoint ?? row.invocation_metadata?.runtime?.checkpoint),
              ) || row.seq === scope.sourceMovementSeq,
          )
        : 0;
    if (offset < 0) return { open: false, state: "idle", openedMovementSeq: null };
    let state = { ...initial, executionObserved: true };
    const lastInput = index
      ? index.lastInput
      : rows.findLastIndex(
          (row) =>
            isHomeVoiceInput(entry, row) ||
            (row.kind === "InterfaceArrival" &&
              ledgerArtifactLabel(row) === protocol.inputLabel &&
              movementBoundaryInterface(row, "from") === entry.chatInterfaceId),
        );
    if (lastInput >= offset) {
      // Preserve ALL evidence, including stream/native associations, until the
      // last possible user/voice input and its actual settlement. Never use a
      // coalesced row set as the history of pending inputs.
      let at = offset,
        count = index ? index.all.length : rows.length;
      while (at < count && (at <= lastInput || state.pendingInputs.length)) {
        const beforeLast = at <= lastInput,
          end = Math.min(count, at + (beforeLast ? 256 : 16), beforeLast ? lastInput + 1 : count);
        const exact = index ? index.all.slice(at, end).map(index.rowAt) : rows.slice(at, end);
        state = await reduceOperatorChatTurnState(state, exact, entry, protocol, readPayload, !beforeLast);
        at = end;
      }
      if (index) {
        while (offset < rows.length && rows[offset].seq <= index.all[at - 1]) offset++;
      } else offset = at;
    }
    const provider = operatorChatRuntimeProviderId(entry),
      pairs = [];
    let dispatch = null;
    for (let i = offset; i < rows.length; i++) {
      const row = rows[i];
      if (!isOperatorChatProviderMovement(entry, row)) continue;
      const label = ledgerArtifactLabel(row);
      if (label === "provider.transport.dispatch") dispatch = i;
      else if (label === "turn.completed") {
        if (dispatch !== null && row.kind === "InterfaceArrival") pairs.push([dispatch, i]);
        dispatch = null;
      } else if (
        label === "turn.started" ||
        label.startsWith("turn.control.") ||
        label === protocol.terminalOutputLabel ||
        label === protocol.errorOutputLabel ||
        label === "turn.interrupted.result" ||
        isOperatorChatProviderFailureRow(entry, row)
      )
        dispatch = null;
    }
    const same = (a, b) =>
      a &&
      b &&
      typeof a.id === "string" &&
      a.id === b.id &&
      Array.isArray(a.content) &&
      a.content.length === 32 &&
      Array.isArray(b.content) &&
      b.content.length === 32 &&
      a.content.every((v, i) => Number.isInteger(v) && v >= 0 && v <= 255 && v === b.content[i]);
    for (let k = pairs.length - 1; k >= 0; k--) {
      const [a, b] = pairs[k],
        start = rows[a],
        end = rows[b];
      const origin = (r) =>
        r.kind === "InterfaceArrival" &&
        r.runtime?.interface === provider &&
        r.runtime?.worker &&
        movementBoundaryInterface(r, "to") === r.runtime.worker;
      if (!origin(start) || !origin(end)) continue;
      const d = await readPayload(start),
        seq = d?.source_movement_seq;
      if (
        d?.method !== "turn/start" ||
        d.provider_interface !== provider ||
        !Number.isSafeInteger(seq) ||
        seq < 0 ||
        seq >= start.seq
      )
        continue;
      let lo = 0,
        hi = a;
      while (lo < hi) {
        const m = (lo + hi) >>> 1;
        if (rows[m].seq < seq) lo = m + 1;
        else hi = m;
      }
      const src = index ? index.rowAt(seq) : rows[lo];
      if (
        movementRunId(src) !== entry.runId ||
        src.seq !== seq ||
        src.kind !== "InterfaceOutbound" ||
        src.runtime?.interface !== provider ||
        movementBoundaryInterface(src, "to") !== provider ||
        !movementBoundaryInterface(src, "from")
      )
        continue;
      const p = await readPayload(end);
      if (!same(src.artifact, p?.in_reply_to) || (p.source_movement_seq != null && p.source_movement_seq !== seq))
        continue;
      const check = await reduceOperatorChatTurnState(
        { ...initial, executionObserved: true },
        [start, end],
        entry,
        protocol,
        (r) => (r === start ? d : p),
        true,
      );
      if (check.open) continue;
      state = check;
      offset = b + 1;
      break;
    }
    const {
      open,
      state: phase,
      openedMovementSeq,
    } = await reduceOperatorChatTurnState(state, rows.slice(offset), entry, protocol, readPayload, true);
    return { open, state: phase, openedMovementSeq: open ? openedMovementSeq : null };
  }
  return { operatorChatTurnOpening, reduceOperatorChatTurnState, finalTurnState, collectFinalRows };
}
module.exports = { createOperatorChatTurnFold };
