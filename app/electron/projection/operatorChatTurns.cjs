module.exports = { operatorChatTurnsProjection };
const { cachedOperatorChatTurnState } = require("./operatorChatCache.cjs");
const { createOperatorChatTurnFold } = require("./operatorChatTurnFold.cjs");
const { arrayValue, numberValue, objectOrEmpty, requiredString, stringValue } = require("./values.cjs");

function operatorChatTurnsProjection(store) {
  const { operatorChatTurnOpening, reduceOperatorChatTurnState } = createOperatorChatTurnFold(store);

  async function operatorChatTurnState(projection, entry, protocol) {
    const state = await cachedOperatorChatTurnState({ projection, entry, protocol,
      reduce: (initial, rows, readPayload) => reduceOperatorChatTurnState(initial, rows, entry, protocol, readPayload),
      resolve: (row, onVerifiedFiles) => store.resolveLedgerArtifactPayload(row, { projection: protocol.artifactReadProjection, onVerifiedFiles }),
    });
    projection.operatorChatTurnStateCache.set(entry.runId, state);
    return state;
  }

  async function operatorChatStatuses(projection, params) {
    if (!Array.isArray(params.run_ids)) {
      throw new Error("run_ids must be an array of exact projected task run ids");
    }
    const runIds = [...new Set(params.run_ids.map((value) => requiredString(value, "run_ids[]")))];
    if (runIds.length > 5_000) throw new Error("task status scope exceeds 5000 projected tasks");
    const refresh = projection.operatorChatStatusRefreshTail.then(() => (
      refreshOperatorChatTurnStates(projection)
    ));
    projection.operatorChatStatusRefreshTail = refresh.then(() => undefined, () => undefined);
    await refresh;
    const scopeRuns = new Map(arrayValue(store.operatorOsScope(projection).client_runs).map((row) => [stringValue(row.run_id), row]));
    return {
      chats: runIds.flatMap((runId) => {
        if (!scopeRuns.has(runId)) return [];
        const state = projection.operatorChatTurnStateCache.get(runId);
        return state ? [{
          run_id: runId,
          archived: scopeRuns.get(runId).archived === true,
          // Archival suspends the frontier, not the historical ledger state.
          turn_open: scopeRuns.get(runId).archived === true ? false : state.open,
          turn_state: scopeRuns.get(runId).archived === true ? "idle" : state.state,
          turn_opened_movement_seq: state.openedMovementSeq,
          updated_at_ms: state.updatedAtMs,
          last_movement_seq: Math.max(0, state.lastMovementSeq),
        }] : [];
      }),
      ledger_cursor_seq: projection.operatorChatStatusCursor,
    };
  }

  async function refreshOperatorChatTurnStates(projection) {
    if (!projection.operatorChatStatusInitialized) await store.operatorChatsList(projection);
    const scope = store.operatorOsScope(projection);
    const recordsByRun = new Map(arrayValue(projection.runRecords).map((record) => [
      stringValue(record.run_id), record,
    ]));
    const entries = new Map(arrayValue(scope.client_runs).flatMap((row) => {
      const runId = stringValue(row.run_id);
      const chatInterfaceId = stringValue(row.interface_id);
      return runId && chatInterfaceId
        ? [[runId, { runId, chatInterfaceId, record: recordsByRun.get(runId) ?? null,
          externalInputs: arrayValue(row.authoring_profile?.external_inputs) }]] : [];
    }));
    if (entries.size === 0) return;
    const delta = await store.operatorChatLedgerDelta(
      projection,
      new Set(entries.keys()),
      projection.operatorChatStatusCursor,
    );
    const protocol = objectOrEmpty(projection.operatorChatProtocol);
    for (const [runId, rows] of delta.rowsByRun) {
      if (rows.length === 0) continue;
      const entry = entries.get(runId);
      if (!entry) continue;
      const current = projection.operatorChatTurnStateCache.get(runId)
        ?? { open: false, state: "idle", lastMovementSeq: -1, updatedAtMs: 0 };
      const next = await reduceOperatorChatTurnState(
        current,
        rows.filter((row) => numberValue(row.seq, -1) > current.lastMovementSeq),
        entry,
        protocol,
      );
      projection.operatorChatTurnStateCache.set(runId, next);
    }
    projection.operatorChatStatusCursor = Math.max(
      projection.operatorChatStatusCursor,
      delta.nextMovementSeq,
    );
  }

  return { operatorChatStatuses, operatorChatTurnOpening, operatorChatTurnState, reduceOperatorChatTurnState, refreshOperatorChatTurnStates };
}
