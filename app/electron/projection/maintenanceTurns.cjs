const fs = require("node:fs");
const path = require("node:path");
const movementRows = require("./movementRows.cjs");
const registry = require("./registryRows.cjs");
const values = require("./values.cjs");
const { runRecordSchemaValidator } = require("./constants.cjs");
const { parseOctopusOsSidecar } = require("./sidecars.cjs");
const { readOperatorChatProtocol } = require("./providerDescriptors.cjs");
const { artifactReadProjectionForLabel } = require("../boundedJsonProjection.cjs");
const { createOperatorChatTurnFold } = require("./operatorChatTurnFold.cjs");

async function createMaintenanceTurnReader(home, guard) {
  const fold = createOperatorChatTurnFold();
  const read = (p) => {
    guard.watch(p);
    return JSON.parse(fs.readFileSync(p, "utf8"));
  };
  const registryRoot = path.join(home, "registry"),
    runs = path.join(home, "state", "runs");
  guard.watch(runs, "dir");
  const entries = new Map(),
    ids = new Set(),
    eeIds = new Set(),
    homeEes = [];
  for (const file of fs
    .readdirSync(runs)
    .filter((n) => n.endsWith(".json"))
    .sort()) {
    const record = read(path.join(runs, file));
    if (
      !values.safeInterfacePathSegment(record?.id) ||
      file !== record.id + ".json" ||
      ids.has(record.id) ||
      !Array.isArray(record.checkpoints) ||
      !Array.isArray(record.active_checkpoints)
    )
      throw new Error("malformed/duplicate run in maintenance turn scope");
    ids.add(record.id);
    // Inspect all declared client surfaces, never infer quiescence from run.status.
    const clients = Object.entries(record.interface_state ?? {}).filter(
      ([, v]) => v?.client_surface_role !== undefined,
    );
    if (!clients.length) continue;
    if (clients.length !== 1) throw new Error("ambiguous maintenance client surface");
    if (!runRecordSchemaValidator(record)) throw new Error("invalid client run record");
    registry.validateProjectedRunRecordSemantics(record);
    const [[id, client]] = clients;
    if (!values.safeInterfacePathSegment(id)) throw new Error("invalid maintenance client interface");
    const d = path.join(registryRoot, "interface", id);
    const descriptor = read(path.join(d, "interface.json"));
    const p = path.join(d, "octopus_os.json");
    const side = parseOctopusOsSidecar(read(p), id, p);
    if (descriptor.id !== id || side.component !== "client" || side.surface_role !== client.client_surface_role)
      throw new Error("unproved maintenance client binding");
    const active = new Set(record.active_checkpoints);
    const projected = record.checkpoints.filter((cp) => active.has(cp.id));
    if (new Set(projected.map((cp) => cp.id)).size !== active.size) throw new Error("unresolved active checkpoint");
    const bound = projected.some(
      (cp) => cp.interface_binding?.interface === id || cp.outbound_interface_bindings?.some((b) => b.interface === id),
    );
    const archived = client.client_surface_role === "task" && client.client_archive !== undefined;
    if (!bound && !archived) continue; // still checked by the unscoped transport reader
    eeIds.add(record.ee);
    if (client.client_surface_role === "home") homeEes.push(record.ee);
    const provider = client.provider_runtime_interface;
    const entry = {
      runId: record.id,
      chatInterfaceId: id,
      externalInputs: side.authoring_profile?.external_inputs ?? [],
      record: {
        interface_state: {
          [id]: client,
          ...(provider && provider !== id
            ? {
                [provider]: {
                  run_authoring_binding: record.interface_state?.[provider]?.run_authoring_binding,
                  pending_handoff: record.interface_state?.[provider]?.pending_handoff && {
                    source_movement_seq: record.interface_state[provider].pending_handoff.source_movement_seq,
                  },
                },
              }
            : {}),
        },
        checkpoints: projected.map((cp) => ({ status: "projected", checkpoint_id: cp.id })),
      },
    };
    entries.set(record.id, { entry, archived });
  }
  let protocol;
  if (entries.size) {
    // Match the OS owner's actual connected client scope. A dangling/cyclic EE
    // or partial client declaration must never exempt a transport from inspection.
    const eeDir = path.join(home, "state", "ee_instances"),
      warnings = [];
    guard.watch(eeDir, "dir");
    for (const n of fs.readdirSync(eeDir).filter((n) => n.endsWith(".json"))) guard.watch(path.join(eeDir, n));
    const ees = await registry.readEeInstanceRecords(eeDir, warnings);
    const byId = new Map(ees.map((ee) => [ee.ee_id, ee]));
    const rootEe = registry.lowestCommonEnvironment([...eeIds], byId, warnings);
    if (
      byId.size !== ees.length ||
      !rootEe ||
      warnings.length ||
      homeEes.length > 1 ||
      (homeEes.length === 1 && homeEes[0] !== rootEe)
    )
      throw new Error("unproved client EE scope");
    guard.watch(path.join(registryRoot, "interface", "world_operator_chat", "client.json"));
    protocol = await readOperatorChatProtocol(registryRoot);
    if (!protocol) throw new Error("missing client turn protocol");
  }
  const ledger = path.join(home, "ledger", "movements.jsonl"),
    blobs = path.join(home, "ledger", "blobs");
  let lastRow = null,
    lastRead = null;
  const readPayload = (row) => {
    if (row === lastRow) return lastRead;
    const content = row.artifact?.content;
    if (
      !Array.isArray(content) ||
      content.length !== 32 ||
      !content.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)
    )
      throw new Error("invalid client artifact at ledger sequence " + row.seq);
    const hex = Buffer.from(content).toString("hex");
    const label = values.ledgerArtifactLabel(row);

    // Use the exact same bounded content-addressed projection as the UI owner,
    // with required evidence (not a permissive missing-preview read).
    lastRow = row;
    lastRead = movementRows
      .loadLedgerArtifactPayload(row, hex, true, artifactReadProjectionForLabel(protocol.artifactReadProjection, label))
      .then(({ payload, files }) => {
        guard.verified(files, blobs);
        return payload;
      });
    return lastRead;
  };
  for (const v of entries.values()) if (!v.archived) v.collect = fold.collectFinalRows(v.entry, protocol);
  return {
    clientRunIds: [...entries.keys()],
    observe(m) {
      if (m.kind === "InterfaceArrival" || m.kind === "InterfaceOutbound")
        entries.get(m.invocation_metadata?.runtime?.run)?.collect?.add(m);
    },
    async result(rawAt) {
      const rowAt = (seq) => {
        const m = rawAt(seq);
        return {
          seq,
          kind: m.kind,
          from: m.from,
          to: m.to,
          recorded_at_unix_ms: m.recorded_at_unix_ms,
          artifact: m.artifact,
          runtime: m.invocation_metadata?.runtime,
          invocation_metadata: { runtime: m.invocation_metadata?.runtime },
          source_file: ledger,
        };
      };
      const out = [];
      for (const [run_id, { entry, archived, collect }] of entries) {
        const selection = collect?.rows(rowAt);
        const s = archived
          ? { open: false, state: "idle", openedMovementSeq: null }
          : await fold.finalTurnState(selection.rows, entry, protocol, readPayload, selection.index);
        out.push({
          run_id,
          turn_open: s.open,
          turn_state: s.state,
          opened_movement_seq: s.openedMovementSeq,
          source: "client",
        });
      }
      return out;
    },
  };
}

module.exports = { createMaintenanceTurnReader };
