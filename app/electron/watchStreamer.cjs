const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { openWatchLedger } = require("./watchLedger.cjs");
const { parseProjectionReadRequest } = require("./projectionReadContract.cjs");
const { createProjectionContext } = require("./projection.cjs");
const { movementPayloadPreview, movementRunId } = require("./projection/movementRows.cjs");
const { readMovementSummary } = require("./projection/movementSummary.cjs");
const { readContentAddressedArtifactPayload } = require("./contentAddressedArtifact.cjs");
const { activityPayloadText, operatorChatTurnText } = require("./projection/operatorChatEvents.cjs");

const WATCH_CONTRACT_VERSION = "octopus.watch.v1";
const MAX_REQUEST_BYTES = 256 * 1024;
const DEFAULT_POLL_MS = 1500;
const TOPOLOGY_MOVEMENT_LIMIT = 1_000;

function constantTimeSecretEqual(left, right) {
  const a = Buffer.from(String(left ?? ""), "utf8");
  const b = Buffer.from(String(right ?? ""), "utf8");
  if (a.length !== b.length) return false;
  return a.length > 0 && crypto.timingSafeEqual(a, b);
}

function resolveWatchSourceLayout(inputPath, ledgerOnly = false) {
  const resolved = path.resolve(String(inputPath || ""));
  if (!fs.existsSync(resolved)) {
    throw new Error(`Watch source path does not exist: ${resolved}`);
  }
  const hasDirectLedger = fs.existsSync(path.join(resolved, "movements.jsonl"))
    || fs.existsSync(path.join(resolved, "ledger-index.sqlite"));
  const homeRoot = hasDirectLedger ? path.dirname(resolved) : resolved;
  const ledgerRoot = hasDirectLedger ? resolved : path.join(resolved, "ledger");
  const movementsPath = path.join(ledgerRoot, "movements.jsonl");
  const indexPath = path.join(ledgerRoot, "ledger-index.sqlite");
  const hasLedger = fs.existsSync(movementsPath) || fs.existsSync(indexPath);
  if (!hasLedger) {
    throw new Error(`No Octopus ledger found at ${resolved} (expected ledger/movements.jsonl or ledger/ledger-index.sqlite).`);
  }
  const hasRegistry = fs.existsSync(path.join(homeRoot, "registry"));
  const hasStateRuns = fs.existsSync(path.join(homeRoot, "state", "runs"));
  const full = !ledgerOnly && !hasDirectLedger && hasRegistry && hasStateRuns;
  return { homeRoot, ledgerRoot, movementsPath, indexPath, mode: full ? "full" : "ledger-only" };
}

function readLedgerSnapshotStat(layout) {
  let movementsSize = 0;
  let movementsMtime = 0;
  let indexSize = 0;
  let indexMtime = 0;
  let walSize = 0;
  let walMtime = 0;
  try {
    const stat = fs.statSync(layout.movementsPath);
    movementsSize = stat.size;
    movementsMtime = stat.mtimeMs;
  } catch {}
  try {
    const stat = fs.statSync(layout.indexPath);
    indexSize = stat.size;
    indexMtime = stat.mtimeMs;
  } catch {}
  try {
    const stat = fs.statSync(`${layout.indexPath}-wal`);
    walSize = stat.size;
    walMtime = stat.mtimeMs;
  } catch {}
  return `${movementsSize}:${movementsMtime}:${indexSize}:${indexMtime}:${walSize}:${walMtime}`;
}

function normalizeMovementRow(row, source) {
  const seq = Number(row.seq) || 0;
  const kind = String(row.kind || "");
  const mark = row.mark ? String(row.mark) : null;
  const fromId = String(row.from_id || "");
  const toId = String(row.to_id || "");
  const runId = row.runtime_run ? String(row.runtime_run) : "";
  const artifactId = row.artifact_id ? String(row.artifact_id) : "";
  const artifactLabel = row.artifact_label ? String(row.artifact_label) : (artifactId.split(":")[0] || "");
  const contentHash = row.artifact_content ? String(row.artifact_content) : "";
  const validHash = /^[a-f0-9]{64}$/i.test(contentHash) ? contentHash.toLowerCase() : "";
  const from = { kind: String(row.from_kind || "interface"), id: fromId, ee_id: "watch_ee_remote" };
  const to = { kind: String(row.to_kind || "interface"), id: toId, ee_id: "watch_ee_remote" };
  const resolvedKind = mark && kind === "MarkOutcomeAdmitted" ? `MarkOutcomeAdmitted(${mark})` : kind;
  return {
    movement_id: `watch-seq-${seq}`,
    seq,
    lamport: Number(row.lamport) || 0,
    recorded_at_unix_ms: Number(row.recorded_at_unix_ms) || 0,
    trace: String(row.trace || ""),
    kind: resolvedKind,
    raw_kind: kind,
    mark,
    from,
    to,
    from_id: fromId,
    to_id: toId,
    artifact_id: artifactId,
    artifact_label: artifactLabel,
    content_hash: validHash,
    blob_path: validHash ? `blobs/${validHash}` : "",
    blob_size: null,
    artifact: artifactId ? {
      id: artifactId,
      label: artifactLabel,
      content_hash: validHash,
    } : null,
    raw_run_id: runId,
    raw_ee_id: "watch_ee_remote",
    run_id: runId,
    checkpoint_id: row.runtime_checkpoint ? String(row.runtime_checkpoint) : "",
    interface_id: row.runtime_interface ? String(row.runtime_interface) : fromId,
    source_file: source,
    source_line: seq + 1,
    raw: {
      seq,
      lamport: Number(row.lamport) || 0,
      recorded_at_unix_ms: Number(row.recorded_at_unix_ms) || 0,
      trace: String(row.trace || ""),
      kind: resolvedKind,
      mark,
      from,
      to,
      artifact_id: artifactId,
      artifact_label: artifactLabel,
      content_hash: validHash,
      run_id: runId,
      checkpoint_id: row.runtime_checkpoint ? String(row.runtime_checkpoint) : "",
      interface_id: row.runtime_interface ? String(row.runtime_interface) : fromId,
    },
  };
}

function observedInterface(id) {
  return {
    rule_id: id,
    id,
    role: "interface",
    source: "ledger",
    status: "observed",
  };
}

function escapeSqlLike(value) {
  return String(value || "").replace(/[\\%_]/g, "\\$&");
}

async function ledgerArtifactText(layout, row) {
  if (!row.artifact_content) return "";
  const blobsRoot = path.join(layout.ledgerRoot, "blobs");
  try {
    if (!(await fsp.lstat(blobsRoot)).isDirectory()) throw new Error("Ledger blob directory is not a plain directory.");
    const { payload } = await readContentAddressedArtifactPayload({
      blobsRoot, manifestHash: row.artifact_content, artifactId: row.artifact_id, label: row.artifact_label,
    });
    return operatorChatTurnText(payload, row.artifact_label === "operator.message" ? "in" : "out") || activityPayloadText(payload ?? {});
  } catch (error) {
    if (error?.code === "ENOENT") return "";
    throw error;
  }
}

function createLedgerOnlyProjectionEngine(layout, sourceLabel) {
  let generation = 1;
  let cachedTopology = null;
  let cachedTopologyGeneration = 0;

  const ledger = openWatchLedger(layout);
  const withDb = ledger.read;
  const normalizeRow = row => normalizeMovementRow(row, ledger.source);
  function summaryStats() {
    return withDb((db) => {
      const counts = db.prepare(`
        SELECT
          COUNT(*) AS total_movements,
          COALESCE(MAX(seq), -1) AS max_seq,
          COALESCE(MAX(recorded_at_unix_ms), 0) AS latest_ms,
          COUNT(DISTINCT runtime_run) AS runs_count
        FROM movements
      `).get();
      return {
        totalMovements: Number(counts?.total_movements) || 0,
        maxSeq: Number(counts?.max_seq ?? -1),
        latestMs: Number(counts?.latest_ms) || 0,
        runsCount: Number(counts?.runs_count) || 0,
      };
    });
  }

  function buildSnapshotPayload(stats) {
    return {
      projection: {
        mode: "watch",
        watch_mode: "ledger-only",
        read_only: true,
        octopus_home: `watch://${sourceLabel}`,
        durable_root: layout.ledgerRoot,
        ledger_rows: stats.totalMovements,
        latest_movement_seq: stats.maxSeq >= 0 ? stats.maxSeq : null,
        latest_movement_recorded_at_unix_ms: stats.latestMs || null,
        ledger_source: ledger.source,
        warnings: ["Run records and registry descriptors are unavailable in a ledger-only stream."],
        generated_at: new Date().toISOString(),
      },
    };
  }

  function buildRunsList(db, limit = 250, ids = []) {
    const rows = db.prepare(`
      SELECT
        runtime_run AS run_id,
        COUNT(*) AS movement_count,
        MIN(recorded_at_unix_ms) AS created_at_ms,
        MAX(recorded_at_unix_ms) AS updated_at_ms,
        MAX(seq) AS last_movement_seq,
        MAX(CASE WHEN kind = 'InterfaceArrival' AND from_id = runtime_interface THEN to_id END) AS worker
      FROM movements
      WHERE runtime_run IS NOT NULL AND runtime_run != ''
        ${ids.length ? `AND runtime_run IN (${ids.map(() => "?").join(",")})` : ""}
      GROUP BY runtime_run
      ORDER BY last_movement_seq DESC
      LIMIT ?
    `).all(...ids, Math.max(1, Math.min(1000, limit)));
    return rows.map((row) => {
      const updated = Number(row.updated_at_ms) || 0;
      return {
        run_id: String(row.run_id),
        ee_id: "watch_ee_remote",
        worker: row.worker || "",
        status: "observed",
        record_status: "",
        movement_count: Number(row.movement_count) || 0,
        created_at_ms: Number(row.created_at_ms) || 0,
        updated_at_ms: updated,
        last_movement_seq: Number(row.last_movement_seq) || 0,
      };
    });
  }

  function buildTopology(params = {}) {
    const includeLedger = params.include_ledger !== false;
    const requested = [...new Set((params.focused_run_ids || []).map(String).filter(Boolean))];
    if (cachedTopology && cachedTopologyGeneration === generation && !requested.length && cachedTopology.includeLedger === includeLedger) {
      return cachedTopology.value;
    }
    const result = withDb((db) => {
      const stats = {
        totalMovements: Number(db.prepare("SELECT COUNT(*) AS c FROM movements").get()?.c) || 0,
        maxSeq: Number(db.prepare("SELECT COALESCE(MAX(seq), -1) AS s FROM movements").get()?.s ?? -1),
        latestMs: Number(db.prepare("SELECT COALESCE(MAX(recorded_at_unix_ms), 0) AS t FROM movements").get()?.t) || 0,
        runsCount: Number(db.prepare("SELECT COUNT(DISTINCT runtime_run) AS c FROM movements WHERE runtime_run IS NOT NULL AND runtime_run != ''").get()?.c) || 0,
      };
      const runs = buildRunsList(db, 40);
      const knownRuns = new Set(runs.map(row => row.run_id));
      const missing = requested.filter(id => !knownRuns.has(id));
      if (missing.length) runs.push(...buildRunsList(db, missing.length, missing));
      const recentRaw = db.prepare(`
        SELECT seq, lamport, recorded_at_unix_ms, trace, kind, mark,
               from_kind, from_id, to_kind, to_id,
               artifact_id, artifact_label, artifact_content,
               runtime_run, runtime_checkpoint, runtime_interface
        FROM movements
        ORDER BY seq DESC
        LIMIT 300
      `).all();
      const movements = includeLedger ? recentRaw.map(normalizeRow) : [];
      const focusedEvents = new Map();
      const observations = new Map(movements.map(row => [row.seq, row]));
      if (includeLedger && requested.length) {
        const query = db.prepare("SELECT * FROM movements WHERE runtime_run = ? ORDER BY seq DESC LIMIT 60");
        for (const id of requested) {
          const events = query.all(id).map(normalizeRow);
          focusedEvents.set(id, events);
          for (const event of events) observations.set(event.seq, event);
        }
      }

      const interfaceIds = new Set();
      const bindingPairs = new Map();
      const checkpointsByRun = new Map();
      for (const m of observations.values()) {
        if (m.from_id) interfaceIds.add(m.from_id);
        if (m.to_id) interfaceIds.add(m.to_id);
        if (m.run_id) {
          if (m.from_id) bindingPairs.set(`${m.run_id}\0${m.from_id}`, { run_id: m.run_id, interface_id: m.from_id });
          if (m.to_id) bindingPairs.set(`${m.run_id}\0${m.to_id}`, { run_id: m.run_id, interface_id: m.to_id });
          if (m.checkpoint_id) {
            const list = checkpointsByRun.get(m.run_id) ?? new Map();
            if (!list.has(m.checkpoint_id)) {
              list.set(m.checkpoint_id, {
                checkpoint_id: m.checkpoint_id,
                label: m.checkpoint_id,
                status: "projected",
                interface: m.interface_id || m.from_id,
                out_interfaces: m.to_id && m.to_id !== m.from_id ? [m.to_id] : [],
                artifact_label: m.artifact_label || "",
              });
            }
            checkpointsByRun.set(m.run_id, list);
          }
        }
      }
      for (const run of runs) {
        if (run.worker) interfaceIds.add(run.worker);
      }

      const interfaces = [...interfaceIds].slice(0, 400).map(observedInterface);
      const bindings = [...bindingPairs.values()].slice(0, 600).map((pair) => ({
        ee_id: "watch_ee_remote",
        run_id: pair.run_id,
        interface_id: pair.interface_id,
        status: "projected",
      }));

      const artifactSeen = new Set();
      const artifacts = [];
      const marks = [];
      for (const m of observations.values()) {
        if (m.artifact_id && !artifactSeen.has(m.artifact_id) && artifacts.length < 250) {
          artifactSeen.add(m.artifact_id);
          artifacts.push({
            artifact_id: m.artifact_id,
            label: m.artifact_label || m.artifact_id,
            run_id: m.run_id,
            ee_id: "watch_ee_remote",
            status: "recorded",
            recorded_at_unix_ms: m.recorded_at_unix_ms,
            seq: m.seq,
          });
        }
        if ((m.raw_kind === "MarkOutcomeAdmitted" || m.raw_kind === "VerificationFailed") && marks.length < 250) {
          marks.push({
            mark: m.mark || m.raw_kind,
            status: m.raw_kind === "VerificationFailed" ? "failed" : "admitted",
            run_id: m.run_id,
            ee_id: "watch_ee_remote",
            artifact_id: m.artifact_id,
            artifact_label: m.artifact_label,
            recorded_at_unix_ms: m.recorded_at_unix_ms,
            seq: m.seq,
          });
        }
      }

      const focusedIds = new Set(requested);
      for (const run of runs.slice(0, 12)) focusedIds.add(run.run_id);
      const runDetailsRaw = {};
      for (const runId of focusedIds) {
        const run = runs.find((r) => r.run_id === runId);
        if (!run) continue;
        const runEvents = focusedEvents.get(runId) ?? movements.filter((m) => m.run_id === runId).slice(0, 60);
        runDetailsRaw[runId] = {
          detail: {
            run,
            bindings: bindings.filter((b) => b.run_id === runId),
            artifacts: artifacts.filter((a) => a.run_id === runId),
            marks: marks.filter((mk) => mk.run_id === runId),
            checkpoints: [...(checkpointsByRun.get(runId)?.values() ?? [])],
            worker_environments: [],
          },
          trace: { events: runEvents },
        };
      }

      return {
        generation,
        snapshotRaw: buildSnapshotPayload(stats),
        eeRaw: {
          ee_instances: [{
            ee_id: "watch_ee_remote",
            template_name: sourceLabel,
            name: sourceLabel,
            goal: `Read-only live ledger stream (${stats.totalMovements.toLocaleString("en-US")} movements · ${stats.runsCount} runs)`,
            status: "projected",
          }],
        },
        runsRaw: { runs, invalid_run_records: [] },
        runCheckpointsRaw: {
          run_checkpoints: runs.map((run) => ({
            run_id: run.run_id,
            checkpoints: [...(checkpointsByRun.get(run.run_id)?.values() ?? [])],
          })),
        },
        interfacesRaw: { interfaces },
        bindingsRaw: { bindings },
        artifactsRaw: { artifacts },
        marksRaw: { marks },
        workerEnvironmentsRaw: { worker_environments: [] },
        movementsRaw: { movements, total: stats.totalMovements },
        runDetailsRaw,
      };
    });
    if (!requested.length) {
      cachedTopology = { value: result, includeLedger };
      cachedTopologyGeneration = generation;
    }
    return result;
  }

  function queryMovementsPage(params = {}) {
    return withDb((db) => {
      if (params.summary !== undefined) return { summary: readMovementSummary(db, params.summary) };
      const limit = Math.min(1000, Math.max(1, Number(params.limit) || 200));
      const beforeSeq = Number.isSafeInteger(params.before_seq) && params.before_seq >= 0 ? params.before_seq : null;
      const afterSeq = Number.isSafeInteger(params.after_seq) && params.after_seq >= 0 ? params.after_seq : null;
      const query = String(params.query || "").trim().toLowerCase();
      const kinds = Array.isArray(params.kinds)
        ? params.kinds.map(String).filter(Boolean)
        : (typeof params.kind === "string" && params.kind.trim() ? [params.kind.trim()] : []);
      const predicates = ["1 = 1"];
      const values = [];
      if (beforeSeq !== null) {
        predicates.push("seq < ?");
        values.push(beforeSeq);
      }
      if (afterSeq !== null) {
        predicates.push("seq > ?");
        values.push(afterSeq);
      }
      for (const [field, comparison] of [["recorded_after_unix_ms", ">="], ["recorded_before_unix_ms", "<="]]) {
        if (Number.isSafeInteger(params[field]) && params[field] >= 0) {
          predicates.push(`recorded_at_unix_ms ${comparison} ?`);
          values.push(params[field]);
        }
      }
      if (kinds.length > 0) {
        predicates.push(`kind IN (${kinds.map(() => "?").join(", ")})`);
        values.push(...kinds);
      }
      if (query) {
        const like = `%${escapeSqlLike(query)}%`;
        predicates.push(`(
          LOWER(kind) LIKE ? ESCAPE '\\'
          OR LOWER(COALESCE(mark, '')) LIKE ? ESCAPE '\\'
          OR LOWER(trace) LIKE ? ESCAPE '\\'
          OR LOWER(COALESCE(artifact_id, '')) LIKE ? ESCAPE '\\'
          OR LOWER(COALESCE(artifact_label, '')) LIKE ? ESCAPE '\\'
          OR LOWER(from_id) LIKE ? ESCAPE '\\'
          OR LOWER(to_id) LIKE ? ESCAPE '\\'
          OR LOWER(COALESCE(runtime_run, '')) LIKE ? ESCAPE '\\'
        )`);
        values.push(like, like, like, like, like, like, like, like);
      }
      const where = predicates.join(" AND ");
      const rows = db.prepare(`
        SELECT seq, lamport, recorded_at_unix_ms, trace, kind, mark,
               from_kind, from_id, to_kind, to_id,
               artifact_id, artifact_label, artifact_content,
               runtime_run, runtime_checkpoint, runtime_interface
        FROM movements
        WHERE ${where}
        ORDER BY seq DESC
        LIMIT ?
      `).all(...values, limit).map(normalizeRow);
      const total = Number(db.prepare(`SELECT COUNT(*) AS c FROM movements WHERE ${where}`).get(...values)?.c) || 0;
      const maxRow = db.prepare("SELECT COALESCE(MAX(seq), -1) AS s FROM movements").get();
      const nextSeq = Number(maxRow?.s ?? -1) + 1;
      const oldest = rows.length ? rows[rows.length - 1].seq : null;
      return {
        movements: rows,
        total,
        next_seq: nextSeq,
        ...(oldest !== null && rows.length < total ? { next_before_seq: oldest } : {}),
      };
    });
  }

  function queryOperatorChatsList(params = {}) {
    return withDb((db) => {
      const limit = Math.min(200, Math.max(1, Number(params.limit) || 100));
      const rows = db.prepare(`
        SELECT
          runtime_run AS run_id,
          COUNT(DISTINCT CASE WHEN artifact_label IN ('operator.message', 'turn.agent_message', 'interface.artifact.output') THEN artifact_id END) AS message_count,
          MIN(recorded_at_unix_ms) AS created_at_ms,
          MAX(recorded_at_unix_ms) AS updated_at_ms,
          MAX(seq) AS last_movement_seq,
          MAX(CASE WHEN artifact_label = 'operator.message' AND kind = 'InterfaceArrival' THEN from_id END) AS chat_interface_id,
          MAX(CASE WHEN kind = 'InterfaceArrival' AND from_id = runtime_interface THEN to_id END) AS worker_id
        FROM movements
        WHERE runtime_run IS NOT NULL AND runtime_run != ''
        GROUP BY runtime_run
        ORDER BY last_movement_seq DESC
        LIMIT ?
      `).all(limit);
      const chats = rows.map((row) => {
        const runId = String(row.run_id);
        const chatInterfaceId = row.chat_interface_id ? String(row.chat_interface_id) : "";
        return {
          run_id: runId,
          title: runId,
          title_generation_needed: false,
          title_source: null,
          chat_interface_id: chatInterfaceId,
          input_interface_ids: [],
          client_surface_role: "task",
          writable: false,
          archived: false,
          os_root_ee_id: "watch_ee_remote",
          voice_context: null,
          turn_open: false,
          turn_state: "idle",
          ee_id: "watch_ee_remote",
          ee_goal: sourceLabel,
          ee_template_name: sourceLabel,
          worker_interface_id: row.worker_id ? String(row.worker_id) : "",
          worker_choice_interface_id: row.worker_id ? String(row.worker_id) : "",
          door_host_slots: {},
          provider_interface_id: "",
          provider_bound_interface_id: "",
          provider_model: "",
          provider_models_refreshable: false,
          reasoning_effort: "",
          service_tier: "",
          created_at_ms: Number(row.created_at_ms) || 0,
          updated_at_ms: Number(row.updated_at_ms) || 0,
          last_movement_seq: Number(row.last_movement_seq) || 0,
          message_count: Number(row.message_count) || 0,
          pinned_artifact_ids: [],
          pinned_context_items: [],
          continued_from: {},
          record_digest: "",
          connected_application_ids: [],
          last_terminal_message: null,
          agent_id: null,
          agent_name: null,
          agent_icon: null,
          agent_color: null,
        };
      });
      return {
        chats,
        ...(params.include_activity === true ? { activity: [] } : {}),
      };
    });
  }

  function queryOperatorChatMessages(params = {}) {
    const runId = String(params.run_id || "");
    if (!runId) return { run_id: "", messages: [], has_more: false };
    return withDb(async (db) => {
      const limit = Math.min(300, Math.max(1, Number(params.limit) || 120));
      const rows = db.prepare(`
        SELECT seq, recorded_at_unix_ms, kind, mark, from_id, to_id, artifact_id, artifact_label, artifact_content
        FROM movements
        WHERE runtime_run = ? AND (
          artifact_label IN ('operator.message', 'turn.agent_message', 'interface.artifact.output')
          OR seq IN (SELECT seq FROM movements WHERE runtime_run = ? ORDER BY seq DESC LIMIT ?)
        )
        ORDER BY seq
      `).all(runId, runId, limit);
      const messages = [];
      const seen = new Set();
      for (const row of rows) {
        if (row.artifact_id && seen.has(row.artifact_id)) continue;
        if (row.artifact_id) seen.add(row.artifact_id);
        const label = String(row.artifact_label || row.kind || "movement");
        const fromId = String(row.from_id || "");
        const toId = String(row.to_id || "");
        const isUser = label === "operator.message";
        const text = await ledgerArtifactText(layout, row)
          || `${row.kind}: ${fromId} -> ${toId} (${label})`;
        const isChatMessage = label === "operator.message" || label === "turn.agent_message" || label === "interface.artifact.output";
        const contentHash = row.artifact_content ? String(row.artifact_content) : "";
        messages.push({
          id: `watch-seq-${row.seq}`,
          run_id: runId,
          interface_id: isUser ? fromId : toId,
          direction: isUser ? "in" : "out",
          role: isUser ? "user" : "assistant",
          event_kind: isChatMessage ? "message" : "generic_activity",
          event_data: {},
          label,
          text,
          created_at_ms: Number(row.recorded_at_unix_ms) || 0,
          movement_seq: Number(row.seq) || 0,
          artifact_id: row.artifact_id ? String(row.artifact_id) : "",
          content_hash: /^[a-f0-9]{64}$/i.test(contentHash) ? contentHash.toLowerCase() : "",
          terminal: label === "turn.agent_message" || label === "interface.artifact.output",
          error: String(row.kind) === "VerificationFailed" || String(row.kind) === "DeliveryRefused",
          attachments: [],
        });
      }
      return { run_id: runId, messages, has_more: false };
    });
  }

  async function read(request) {
    const { method, params } = parseProjectionReadRequest(request);
    await ledger.refresh();
    switch (method) {
      case "projection.runtime.snapshot":
        return buildSnapshotPayload(summaryStats());
      case "projection.runtime.topology":
        return buildTopology(params);
      case "projection.movements.list":
        return queryMovementsPage(params);
      case "projection.ee_instances.list": {
        const stats = summaryStats();
        return {
          ee_instances: [{
            ee_id: "watch_ee_remote",
            template_name: sourceLabel,
            name: sourceLabel,
            goal: `Read-only live ledger stream (${stats.totalMovements.toLocaleString("en-US")} movements · ${stats.runsCount} runs)`,
            status: "projected",
          }],
        };
      }
      case "projection.runs.list":
        return withDb((db) => ({ runs: buildRunsList(db, Number(params.limit) || 250), invalid_run_records: [] }));
      case "projection.runs.get": {
        const runId = String(params.run_id || "");
        const topo = buildTopology({ ...params, focused_run_ids: runId ? [runId] : [] });
        const found = topo.runDetailsRaw[runId]?.detail;
        if (!found) throw new Error(`Run not found in remote ledger: ${runId}`);
        return found;
      }
      case "projection.runs.checkpoints.list": {
        const topo = buildTopology();
        return topo.runCheckpointsRaw;
      }
      case "projection.trace.recent": {
        const runId = String(params.run_id || "");
        const limit = Math.min(200, Math.max(1, Number(params.limit) || 80));
        return withDb((db) => ({
          events: db.prepare(`
            SELECT seq, lamport, recorded_at_unix_ms, trace, kind, mark, from_kind, from_id, to_kind, to_id,
                   artifact_id, artifact_label, artifact_content, runtime_run, runtime_checkpoint, runtime_interface
            FROM movements
            WHERE runtime_run = ?
            ORDER BY seq DESC
            LIMIT ?
          `).all(runId, limit).map(normalizeRow),
        }));
      }
      case "projection.interfaces.list":
        return buildTopology().interfacesRaw;
      case "projection.bindings.list":
        return buildTopology().bindingsRaw;
      case "projection.artifacts.list":
        return buildTopology().artifactsRaw;
      case "projection.marks.list":
        return buildTopology().marksRaw;
      case "projection.envelopes.list":
        return { envelopes: buildTopology().movementsRaw.movements };
      case "projection.operator.chats.list":
        return queryOperatorChatsList(params);
      case "projection.operator.chats.status": {
        const requestedIds = Array.isArray(params.run_ids) ? params.run_ids.map(String).filter(Boolean).slice(0, 200) : [];
        if (!requestedIds.length) return { chats: [] };
        return withDb((db) => {
          const placeholders = requestedIds.map(() => "?").join(", ");
          const rows = db.prepare(`
            SELECT runtime_run AS run_id, MAX(recorded_at_unix_ms) AS updated_at_ms, MAX(seq) AS last_movement_seq
            FROM movements
            WHERE runtime_run IN (${placeholders})
            GROUP BY runtime_run
          `).all(...requestedIds);
          return {
            chats: rows.map((row) => ({
              run_id: String(row.run_id),
              archived: false,
              turn_open: false,
              turn_state: "idle",
              updated_at_ms: Number(row.updated_at_ms) || 0,
              last_movement_seq: Number(row.last_movement_seq) || 0,
            })),
          };
        });
      }
      case "projection.operator.chat.messages":
        return queryOperatorChatMessages(params);
      case "projection.operator.chat.contexts":
        return { contexts: [], application_catalog: [] };
      case "projection.operator.chat.search":
        throw new Error("Transcript search requires a full Home stream.");
      case "projection.operator.providers.status":
        return { providers: [] };
      case "projection.scheduled_interfaces.list":
        return { scheduled_interfaces: [], scope_options: [] };
      case "projection.client_surfaces.list":
        return { generation, documents: [], errors: [], root: "" };
      case "projection.movements.payload":
        return movementPayloadPreview(params, layout.ledgerRoot);
      case "projection.operator.run.activity": {
        const runId = String(params.run_id || "");
        const afterSeq = Number.isSafeInteger(params.after_seq) && params.after_seq >= 0 ? params.after_seq : null;
        const beforeSeq = Number.isSafeInteger(params.before_seq) && params.before_seq >= 0 ? params.before_seq : null;
        const fromEnd = params.from_end === true;
        const limit = Math.min(500, Math.max(1, Number(params.limit) || 200));
        if (!runId) {
          return { run_id: "", total: 0, truncated: false, has_older: false, has_newer: false, oldest_seq: null, latest_seq: null, activity: [] };
        }
        return withDb(async (db) => {
          const predicates = ["runtime_run = ?"];
          const values = [runId];
          if (afterSeq !== null) {
            predicates.push("seq > ?");
            values.push(afterSeq);
          }
          if (beforeSeq !== null) {
            predicates.push("seq < ?");
            values.push(beforeSeq);
          }
          const where = predicates.join(" AND ");
          const total = Number(db.prepare(`SELECT COUNT(*) AS c FROM movements WHERE ${where}`).get(...values)?.c) || 0;
          const rawRows = db.prepare(`
            SELECT seq, lamport, recorded_at_unix_ms, trace, kind, mark, from_kind, from_id, to_kind, to_id,
                   artifact_id, artifact_label, artifact_content, runtime_run, runtime_checkpoint, runtime_interface
            FROM movements
            WHERE ${where}
            ORDER BY seq ${fromEnd || beforeSeq !== null ? "DESC" : "ASC"}
            LIMIT ?
          `).all(...values, limit);
          if (fromEnd || beforeSeq !== null) rawRows.reverse();
          const activity = [];
          for (const row of rawRows) {
            const m = normalizeRow(row);
            const isUser = m.from_id.startsWith("world_operator_chat_");
            const label = m.artifact_label || m.kind || "movement";
            const text = await ledgerArtifactText(layout, row) || `${m.kind}: ${m.from_id} -> ${m.to_id}`;
            activity.push({
              id: m.movement_id,
              run_id: runId,
              artifact_id: m.artifact_id,
              content_hash: m.content_hash,
              label,
              direction: isUser ? "in" : "out",
              event_kind: label === "operator.message" || label === "turn.agent_message" ? "message" : "generic_activity",
              event_data: {},
              text,
              error: m.raw_kind === "VerificationFailed" || m.raw_kind === "DeliveryRefused",
              terminal: label === "turn.agent_message" || label === "interface.artifact.output",
              created_at_ms: m.recorded_at_unix_ms,
              movement_seq: m.seq,
              movement_kind: m.kind,
              interface_id: m.interface_id,
              role: isUser ? "user" : "assistant",
              verification: m.mark || "",
              from: m.from,
              to: m.to,
              attachments: [],
              payload_error: "",
            });
          }
          const oldestSeq = activity.length ? activity[0].movement_seq : null;
          const latestSeq = activity.length ? activity[activity.length - 1].movement_seq : null;
          return {
            run_id: runId,
            total,
            truncated: activity.length < total,
            has_older: (fromEnd || beforeSeq !== null) && activity.length < total,
            has_newer: !fromEnd && beforeSeq === null && activity.length < total,
            oldest_seq: oldestSeq,
            latest_seq: latestSeq,
            activity,
          };
        });
      }
      case "projection.operator.os.scope":
        return {
          status: "ready",
          root_ee_id: "watch_ee_remote",
          home_run_id: "",
          home_interface_id: "",
          projects: [{
            ee_id: "watch_ee_remote",
            name: sourceLabel,
            goal: "Read-only remote ledger stream",
            color: "",
            icon: "topology",
          }],
          project_presentations: [],
          client_runs: [],
        };
      case "projection.operator.providers.list":
        return { providers: [] };
      case "projection.operator.os.applications":
        return { status: "ready", root_ee_id: "watch_ee_remote", applications: [], projects: [], errors: [] };
      case "projection.operator.os.drivers":
        return {
          status: "ready",
          root_ee_id: "watch_ee_remote",
          host_root_refs: {},
          full_access_root: "",
          workspace_root_default: "",
          source_folders: [],
          host_manifest_ready: false,
          drivers: [],
          projects: [],
          errors: [],
        };
      case "projection.operator.os.local_packages":
        return { packages: [], packs: [], errors: [] };
      case "projection.operator.os.workspace_setup":
        return { status: "ready", receipt: null, errors: [] };
      case "projection.worker_environments.list":
        return { worker_environments: [] };
      case "projection.worker_environment_pools.list":
        return { worker_environment_pools: [] };
      case "projection.interfaces.pending.list":
        return { pending_artifacts: [] };
      case "projection.interfaces.artifact_transfer.targets":
        return { artifact_transfer_targets: [] };
      case "projection.interface_artifacts.list":
        return { artifacts: [] };
      case "projection.client_actions.list":
        return { home: `watch://${sourceLabel}`, run_id: String(params.run_id || ""), interface_id: String(params.interface_id || ""), actions: [] };
      case "projection.goals.snapshot":
        return { goals: [] };
      case "projection.ee_templates.list":
        return { ee_templates: [] };
      case "projection.workers.list":
        return { workers: [] };
      case "projection.tools.list":
        return { tools: [] };
      case "projection.verifiers.list":
        return { verifiers: [] };
      case "projection.policy.ee.list":
        return { policy: [] };
      case "projection.descriptors.inventory.list":
      case "projection.descriptors.kinds.list":
      case "projection.descriptors.artifact_labels.list":
      case "projection.descriptors.mark_kinds.list":
      case "projection.descriptors.tool.list":
      case "projection.descriptors.worker_environment_kind.list":
      case "projection.descriptors.ee.list":
        return { descriptors: [] };
      default:
        throw new Error(`Projection ${method} is unavailable in a ledger-only stream.`);
    }
  }

  return {
    read,
    async info() {
      await ledger.refresh();
      const stats = summaryStats();
      return {
        mode: "ledger-only",
        sourceLabel,
        movementsCount: stats.totalMovements,
        runsCount: stats.runsCount,
        latestSeq: stats.maxSeq >= 0 ? stats.maxSeq : null,
        latestMovementAtMs: stats.latestMs || null,
      };
    },
    bumpGeneration() {
      generation += 1;
      return generation;
    },
    generation: () => generation,
    close: ledger.close,
  };
}

function createFullHomeProjectionEngine(layout, sourceLabel, options, notify) {
  const repoRoot = options.repoRoot || path.resolve(__dirname, "..", "..");
  const store = createProjectionContext({
    resolveRepoRoot: () => repoRoot,
    octopusHome: () => layout.homeRoot,
    sourceRegistry: () => path.join(layout.homeRoot, "registry"),
    onChange: (generation, kind) => notify({ generation, kind }),
  });

  async function summary() {
    const structure = await store.cachedFileProjection(repoRoot, false);
    const page = await store.readMovementPage(structure, { limit: 1 });
    return { mode: "full", sourceLabel, movementsCount: page.total, runsCount: structure.runRecords.length,
      latestSeq: page.movements[0]?.seq ?? null, latestMovementAtMs: page.movements[0]?.recorded_at_unix_ms ?? null };
  }

  async function read(request) {
    const { method, params } = parseProjectionReadRequest(request);
    if (method !== "projection.runtime.snapshot" && method !== "projection.runtime.topology") return store.readProjection(request);
    const structure = await store.cachedFileProjection(repoRoot, false);
    const topology = method === "projection.runtime.topology";
    const includeLedger = params.include_ledger !== false;
    const page = await store.readMovementPage(structure, { limit: topology && includeLedger ? TOPOLOGY_MOVEMENT_LIMIT : 1 });
    const latest = page.movements[0];
    const rows = topology && includeLedger ? page.movements.map(m => ({
      ...m.raw, kind: m.kind, envelope_id: m.movement_id, source_file: m.source_file, source_line: m.source_line,
    })).reverse() : [];
    const byRun = new Map();
    for (const row of rows) {
      const run = movementRunId(row);
      if (!byRun.has(run)) byRun.set(run, []);
      byRun.get(run).push(row);
    }
    const view = { ...structure, ledgerRows: rows, ledgerRowsByRunSources: [byRun], ledgerMemo: new Map() };
    const result = topology ? await store.topologySnapshot(view, params)
      : await store.readProjection({ ...request, params: { ...params, include_ledger: false } });
    const snapshot = topology ? result.snapshotRaw : result;
    const projection = { ...snapshot.projection, mode: "watch", watch_mode: "full", read_only: true,
      octopus_home: `watch://${sourceLabel}`, ledger_rows: page.total,
      latest_movement_seq: latest?.seq ?? null, latest_movement_recorded_at_unix_ms: latest?.recorded_at_unix_ms ?? null,
      watch_recent_movements: rows.length };
    if (!topology) return { ...result, projection };
    return { ...result, snapshotRaw: { ...snapshot, projection }, movementsRaw: { ...result.movementsRaw, total: page.total } };
  }
  return { read, info: summary, generation: () => store.projectionGeneration, close: store.close };
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_REQUEST_BYTES) {
        reject(new Error("Request body exceeds maximum size"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function listLocalNetworkAddresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries || []) {
      if (entry.family === "IPv4" && !entry.internal) addresses.push(entry.address);
    }
  }
  return addresses;
}

function createWatchStreamerServer(options = {}) {
  const sourcePath = options.home || options.ledger;
  if (!sourcePath) throw new Error("Watch streamer requires a --home or --ledger path.");
  const layout = resolveWatchSourceLayout(sourcePath, Boolean(options.ledger));
  const host = String(options.host || "127.0.0.1").trim() || "127.0.0.1";
  const port = Number.isInteger(options.port) ? options.port : 8790;
  const sourceLabel = String(options.name || path.basename(layout.homeRoot) || "octopus").trim() || "octopus";
  const loopback = ["127.0.0.1", "::1", "localhost"].includes(host);
  const accessKey = options.accessKey ?? (loopback ? "" : crypto.randomBytes(24).toString("base64url"));
  const pollMs = Math.max(500, Number(options.pollMs) || DEFAULT_POLL_MS);
  const sseClients = new Set();
  const engine = layout.mode === "full"
    ? createFullHomeProjectionEngine(layout, sourceLabel, options, broadcastEvent)
    : createLedgerOnlyProjectionEngine(layout, sourceLabel);
  let lastStatKey = layout.mode === "ledger-only" ? readLedgerSnapshotStat(layout) : null;
  let pollTimer = null;

  function isAuthorized(req) {
    if (!accessKey) return true;
    const authHeader = String(req.headers.authorization || "");
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    return constantTimeSecretEqual(bearer, accessKey);
  }

  function broadcastEvent(payload) {
    const line = `data: ${JSON.stringify(payload)}\n\n`;
    for (const res of [...sseClients]) {
      try {
        if (!res.write(line)) res.destroy();
      } catch {
        sseClients.delete(res);
      }
    }
  }

  const server = http.createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url || "/", "http://localhost"); } catch { sendJson(res, 400, { error: "Invalid request URL." }); return; }
    if (req.method === "GET" && url.pathname === "/v1/health") {
      sendJson(res, 200, { ok: true, contract: WATCH_CONTRACT_VERSION, readOnly: true });
      return;
    }
    if (!isAuthorized(req)) {
      sendJson(res, 401, { error: "Access key required or invalid." });
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/info") {
      try {
        const info = await engine.info();
        sendJson(res, 200, {
          contract: WATCH_CONTRACT_VERSION,
          readOnly: true,
          requiresKey: Boolean(accessKey),
          generation: engine.generation(),
          ...info,
        });
      } catch (error) {
        sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      });
      res.write(`data: ${JSON.stringify({ generation: engine.generation(), kind: "structure", connected: true })}\n\n`);
      sseClients.add(res);
      const heartbeat = setInterval(() => {
        try {
          res.write(": ping\n\n");
        } catch {
          clearInterval(heartbeat);
          sseClients.delete(res);
        }
      }, 20_000);
      res.on("close", () => {
        clearInterval(heartbeat);
        sseClients.delete(res);
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/projection") {
      try {
        const raw = await readRequestBody(req);
        const body = raw ? JSON.parse(raw) : {};
        const result = await engine.read(body);
        sendJson(res, 200, result);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const status = /unknown projection|invalid|required/i.test(message) ? 400 : 500;
        sendJson(res, status, { error: message });
      }
      return;
    }
    sendJson(res, 404, { error: `Unknown watch streamer endpoint: ${req.method} ${url.pathname}` });
  });

  async function start() {
    let info;
    try {
      info = await engine.info();
    } catch (error) { await engine.close(); throw error; }
    await new Promise((resolve, reject) => {
      const failed = (error) => { engine.close(); reject(error); };
      server.once("error", failed);
      server.listen(port, host, () => {
        server.removeListener("error", failed);
        resolve();
      });
    });
    if (layout.mode === "ledger-only") pollTimer = setInterval(() => {
      const nextKey = readLedgerSnapshotStat(layout);
      if (nextKey !== lastStatKey) {
        lastStatKey = nextKey;
        const generation = engine.bumpGeneration();
        broadcastEvent({ generation, kind: "ledger" });
      }
    }, pollMs);
    if (typeof pollTimer?.unref === "function") pollTimer.unref();
    const address = server.address();
    const boundPort = typeof address === "object" && address ? address.port : port;
    return {
      host,
      port: boundPort,
      accessKey,
      sourceLabel,
      layout,
      lanAddresses: listLocalNetworkAddresses(),
      info,
    };
  }

  async function close() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    for (const res of [...sseClients]) {
      try { res.end(); } catch {}
    }
    sseClients.clear();
    await new Promise((resolve) => server.close(() => resolve()));
    await engine.close();
  }

  return { start, close, layout, engine };
}

module.exports = {
  WATCH_CONTRACT_VERSION,
  createWatchStreamerServer,
  listLocalNetworkAddresses,
  resolveWatchSourceLayout,
};
