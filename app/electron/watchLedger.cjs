const fs = require("node:fs");
const fsp = require("node:fs/promises");
const { DatabaseSync } = require("node:sqlite");
const { createProjectionContext } = require("./projection.cjs");
const { movementRunId, openValidatedLedgerIndex } = require("./projection/movementRows.cjs");
const { contentHashHex, ledgerArtifactLabel } = require("./projection/values.cjs");

function openWatchLedger(layout) {
  if (!fs.existsSync(layout.indexPath)) return openJournal(layout);
  const index = {
    source: "ledger-index.sqlite",
    refresh: async () => {},
    read(fn) {
      const db = new DatabaseSync(layout.indexPath, { readOnly: true });
      try { return fn(db); } finally { db.close(); }
    },
    close() {},
  };
  if (!fs.existsSync(layout.movementsPath)) return index;

  let journal, current = index, pending = Promise.resolve(), closed = false;
  async function selectCurrentSource() {
    if (closed) throw new Error("Watcher ledger is closed.");
    const verified = await openValidatedLedgerIndex({ durableRoot: layout.ledgerRoot });
    const indexedThroughEnd = verified && verified.durableEndOffset === verified.ledgerSize;
    verified?.database.close();
    if (indexedThroughEnd) {
      current = index;
      await journal?.close();
      journal = undefined;
    } else {
      journal ??= openJournal(layout);
      await journal.refresh();
      current = journal;
    }
  }
  return {
    get source() { return current.source; },
    read: fn => current.read(fn),
    refresh() {
      const work = pending.then(selectCurrentSource);
      pending = work.catch(() => {});
      return work;
    },
    async close() { closed = true; await pending; await journal?.close(); },
  };
}

function openJournal(layout) {
  // SQLite owns this temporary database and removes it on close. Large journals can spill to disk.
  const db = new DatabaseSync("");
  db.exec(`CREATE TABLE movements (
    seq INTEGER PRIMARY KEY, lamport INTEGER, recorded_at_unix_ms INTEGER, trace TEXT, kind TEXT, mark TEXT,
    from_kind TEXT, from_id TEXT, to_kind TEXT, to_id TEXT, artifact_id TEXT, artifact_label TEXT, artifact_content TEXT,
    runtime_run TEXT, runtime_checkpoint TEXT, runtime_interface TEXT
  ); CREATE INDEX watch_run ON movements(runtime_run, seq);`);
  const insert = db.prepare("INSERT INTO movements VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  const decoder = createProjectionContext({ resolveRepoRoot: () => layout.homeRoot, octopusHome: () => layout.homeRoot });
  let identity = "", offset = 0, nextSeq = 0, pending = Promise.resolve(), closed = false;

  async function catchUp() {
    if (closed) throw new Error("Watcher ledger is closed.");
    const file = await fsp.open(layout.movementsPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile()) throw new Error("Watcher needs a regular movements.jsonl file.");
      const observed = `${stat.dev}:${stat.ino}`;
      const reset = identity !== observed || stat.size < offset;
      let position = reset ? 0 : offset, seq = reset ? 0 : nextSeq;
      if (!reset && position === stat.size) return;
      db.exec("BEGIN");
      try {
        if (reset) db.exec("DELETE FROM movements");
        const parts = [];
        if (position < stat.size) {
          const stream = fs.createReadStream(layout.movementsPath, { fd: file.fd, autoClose: false, start: position, end: stat.size - 1 });
          for await (const chunk of stream) {
            let from = 0;
            for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, from)) {
              parts.push(chunk.subarray(from, end));
              const bytes = parts.length === 1 ? parts[0] : Buffer.concat(parts);
              const row = decoder.parseCanonicalMovement(bytes, layout.movementsPath, seq + 1);
              if (row.seq !== seq) throw new Error(`Watcher expected movement sequence ${seq}, received ${row.seq}.`);
              const kind = typeof row.kind === "string" ? row.kind : Object.keys(row.kind)[0];
              const mark = typeof row.kind === "object" ? row.kind[kind] : null;
              const metadata = row.invocation_metadata;
              const runtime = metadata?.runtime;
              const matched = runtime && (kind === "InterfaceArrival"
                ? row.from.Interface === runtime.interface && row.to.Interface === runtime.worker
                : kind !== "InterfaceOutbound" || row.to.Interface === runtime.interface);
              const markOutcome = kind === "MarkOutcomeAdmitted" ? metadata : null;
              insert.run(seq, row.lamport, row.recorded_at_unix_ms, row.trace, kind, typeof mark === "string" ? mark : null,
                "interface", row.from.Interface, "interface", row.to.Interface, row.artifact?.id ?? null,
                row.artifact ? ledgerArtifactLabel(row) : null, row.artifact ? contentHashHex(row.artifact.content) : null,
                matched || markOutcome ? movementRunId(row) : null, matched ? runtime.checkpoint : markOutcome?.subject ?? null,
                matched ? runtime.interface : null);
              seq++;
              position += bytes.length + 1;
              parts.length = 0;
              from = end + 1;
            }
            if (from < chunk.length) parts.push(chunk.subarray(from));
          }
        }
        db.exec("COMMIT");
        identity = observed; offset = position; nextSeq = seq;
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    } finally { await file.close(); }
  }

  return {
    source: "movements.jsonl",
    refresh() {
      const work = pending.then(catchUp);
      pending = work.catch(() => {});
      return work;
    },
    read: fn => fn(db),
    async close() {
      if (closed) return;
      closed = true;
      await pending;
      db.close();
      decoder.close();
    },
  };
}

module.exports = { openWatchLedger };
