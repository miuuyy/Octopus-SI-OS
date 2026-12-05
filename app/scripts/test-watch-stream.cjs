const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { DatabaseSync } = require("node:sqlite");
const { blake3 } = require("@noble/hashes/blake3.js");
const { createClientAccessController } = require("../electron/clientAccess.cjs");
const { createWatchProfileStore, normalizeWatchProfileInput, probeWatchSource } = require("../electron/watchProfiles.cjs");
const { createWatchProjectionStore } = require("../electron/watchProjection.cjs");
const { createWatchStreamerServer, resolveWatchSourceLayout } = require("../electron/watchStreamer.cjs");

async function createLedgerOnlyFixture(root) {
  const ledgerDir = path.join(root, "ledger");
  await fs.mkdir(path.join(ledgerDir, "blobs"), { recursive: true });
  const indexPath = path.join(ledgerDir, "ledger-index.sqlite");
  const db = new DatabaseSync(indexPath);
  let manifestHash;
  try {
    db.exec(`
      CREATE TABLE index_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE movements(
        seq INTEGER PRIMARY KEY,
        lamport INTEGER NOT NULL,
        recorded_at_unix_ms INTEGER NOT NULL,
        trace TEXT NOT NULL,
        kind TEXT NOT NULL,
        mark TEXT,
        from_kind TEXT NOT NULL,
        from_id TEXT NOT NULL,
        to_kind TEXT NOT NULL,
        to_id TEXT NOT NULL,
        artifact_id TEXT,
        artifact_label TEXT,
        artifact_content TEXT,
        runtime_run TEXT,
        runtime_checkpoint TEXT,
        runtime_interface TEXT,
        start_offset INTEGER,
        end_offset INTEGER
      );
    `);
    const now = Date.now();
    const insert = db.prepare(`
      INSERT INTO movements (
        seq, lamport, recorded_at_unix_ms, trace, kind, mark,
        from_kind, from_id, to_kind, to_id,
        artifact_id, artifact_label, artifact_content,
        runtime_run, runtime_checkpoint, runtime_interface
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    async function blob(value) {
      const bytes = Buffer.from(JSON.stringify(value));
      const hash = Buffer.from(blake3(bytes)).toString("hex");
      await fs.writeFile(path.join(ledgerDir, "blobs", hash), bytes);
      return hash;
    }
    const payload = await blob({ text: "hello from the remote task" });
    manifestHash = await blob({ label: "operator.message", payload_path: "/fixture/input.json", payload_content_hash: payload });
    insert.run(0, 1, now - 5000, "trace:run_1:cp_1", "InterfaceArrival", null,
      "interface", "world_operator_chat_demo", "interface", "system_worker_demo",
      `operator.message:${manifestHash}`, "operator.message", manifestHash,
      "run_demo_1", "cp_1", "world_operator_chat_demo");
    insert.run(1, 2, now - 4000, "trace:run_1:cp_1", "InterfaceOutbound", null,
      "interface", "world_provider_codex_demo", "interface", "world_operator_chat_demo",
      "turn.agent_message:1", "turn.agent_message", null,
      "run_demo_1", "cp_1", "world_provider_codex_demo");
    insert.run(2, 3, now - 3000, "trace:run_1:cp_2", "MarkOutcomeAdmitted", "tool.call.allowed",
      "interface", "world_provider_codex_demo", "interface", "system_worker_demo",
      "tool.call:1", "tool.call", null,
      "run_demo_1", "cp_2", "world_provider_codex_demo");
  } finally {
    db.close();
  }
  return { root, ledgerDir, indexPath, manifestHash };
}

test("watch streamer serves read-only ledger-only projection, enforces access key, and pushes SSE updates", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "oct-watch-stream-"));
  const { indexPath, manifestHash } = await createLedgerOnlyFixture(root);
  const streamer = createWatchStreamerServer({
    home: root,
    host: "127.0.0.1",
    port: 0,
    name: "trial-fixture",
    accessKey: "secret-watch-key",
    pollMs: 500,
  });
  const started = await streamer.start();
  let remoteStore = null;
  try {
    await assert.rejects(
      () => probeWatchSource({ name: "bad", host: "127.0.0.1", port: started.port, accessKey: "wrong-key" }),
      /rejected the access key/i,
    );

    const probed = await probeWatchSource({
      name: "trial-fixture",
      host: "127.0.0.1",
      port: started.port,
      accessKey: "secret-watch-key",
    });
    assert.equal(probed.reachable, true);
    assert.equal(probed.mode, "ledger-only");
    assert.equal(probed.movementsCount, 3);
    assert.equal(probed.runsCount, 1);

    const profileStore = createWatchProfileStore({ storagePath: path.join(root, "watch-profiles.json") });
    const saved = profileStore.save({
      name: "trial-fixture",
      host: "127.0.0.1",
      port: started.port,
      accessKey: "secret-watch-key",
    });
    assert.equal(saved.hasAccessKey, true);
    assert.equal("accessKey" in saved, false);

    const changes = [];
    remoteStore = createWatchProjectionStore(profileStore.get(saved.id), {
      onChange: (gen, kind) => changes.push({ gen, kind }),
    });
    const topology = await remoteStore.read({
      contract_version: 1,
      method: "projection.runtime.topology",
      params: { include_ledger: true },
    });
    assert.equal(topology.snapshotRaw.projection.mode, "watch");
    assert.equal(topology.snapshotRaw.projection.watch_mode, "ledger-only");
    assert.equal(topology.runsRaw.runs.length, 1);
    assert.equal(topology.runsRaw.runs[0].run_id, "run_demo_1");
    assert.equal(topology.movementsRaw.total, 3);

    const page = await remoteStore.read({
      contract_version: 1,
      method: "projection.movements.list",
      params: { query: "tool.call.allowed", limit: 10 },
    });
    assert.equal(page.total, 1);
    assert.equal(page.movements[0].mark, "tool.call.allowed");
    assert.ok(page.movements[0].movement_id);

    const payload = await remoteStore.read({
      contract_version: 1,
      method: "projection.movements.payload",
      params: { blob_path: `blobs/${manifestHash}` },
    });
    assert.equal(payload.resolved, true);
    assert.equal(JSON.parse(payload.text).label, "operator.message");

    const rejected = await remoteStore.read({
      contract_version: 1,
      method: "projection.movements.payload",
      params: { blob_path: "unselected-fixture.txt" },
    });
    assert.equal(rejected.resolved, false);

    const chatStatuses = await remoteStore.read({
      contract_version: 1,
      method: "projection.operator.chats.status",
      params: { run_ids: ["run_demo_1"] },
    });
    assert.equal(chatStatuses.chats.length, 1);
    assert.equal(chatStatuses.chats[0].run_id, "run_demo_1");

    const activity = await remoteStore.read({
      contract_version: 1,
      method: "projection.operator.run.activity",
      params: { run_id: "run_demo_1", from_end: true, limit: 10 },
    });
    assert.equal(activity.activity.length, 3);
    assert.equal(activity.activity[0].text, "hello from the remote task");
    assert.equal(activity.total, 3);

    // Append a movement to SQLite and confirm SSE change event arrives
    const db = new DatabaseSync(indexPath);
    try {
      db.prepare(`
        INSERT INTO movements (
          seq, lamport, recorded_at_unix_ms, trace, kind, mark,
          from_kind, from_id, to_kind, to_id,
          artifact_id, artifact_label, artifact_content,
          runtime_run, runtime_checkpoint, runtime_interface
        ) VALUES (3, 4, ?, 'trace:run_1:cp_3', 'InterfaceOutbound', NULL,
          'interface', 'world_provider_codex_demo', 'interface', 'world_operator_chat_demo',
          'turn.completed:1', 'turn.completed', NULL,
          'run_demo_1', 'cp_3', 'world_provider_codex_demo')
      `).run(Date.now());
    } finally {
      db.close();
    }

    const deadline = Date.now() + 3000;
    while (!changes.some((entry) => entry.kind === "ledger") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(changes.some((entry) => entry.kind === "ledger"), "SSE stream should notify watcher of new ledger movements");

    const history = new DatabaseSync(indexPath);
    try {
      history.exec("BEGIN");
      const append = history.prepare("INSERT INTO movements(seq,lamport,recorded_at_unix_ms,trace,kind,from_kind,from_id,to_kind,to_id,runtime_run) VALUES (?,?,?,'history','ArtifactMoved','interface','source','interface','target',?)");
      for (let seq = 4; seq < 184; seq++) append.run(seq, seq + 1, seq, seq < 138 ? "run_demo_1" : "later_" + seq);
      history.exec("COMMIT");
    } finally { history.close(); }
    const read = (method, params) => remoteStore.read({ contract_version: 1, method, params });
    const transcript = await read("projection.operator.chat.messages", { run_id: "run_demo_1" });
    assert.ok(transcript.messages.some(m => m.role === "user" && m.text === "hello from the remote task"));
    const detail = await read("projection.runs.get", { run_id: "run_demo_1" });
    assert.equal(detail.run.run_id, "run_demo_1");
    const dated = await read("projection.movements.list", { recorded_after_unix_ms: 75, recorded_before_unix_ms: 76 });
    assert.deepEqual(dated.movements.map(row => row.seq), [76, 75]);
    const { summary } = await read("projection.movements.list", { summary: { start_unix_ms: 75, end_unix_ms: 77, buckets: 2 } });
    assert.equal(summary.totals.movements, 2);
    assert.deepEqual(summary.series.movements, [1, 1]);

    const removed = profileStore.remove(saved.id);
    assert.equal(removed.removed, true);
    assert.equal(removed.profiles.length, 0);
  } finally {
    remoteStore?.close();
    await streamer.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("multi-profile access controller allows switching between live, lab, and watch without privilege escalation", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "oct-watch-access-"));
  try {
    const controller = createClientAccessController({
      credentialPath: path.join(root, "client-access.json"),
      labCredentialPath: path.join(root, "client-lab-access.json"),
    });
    const watchProfile = { id: "watch_1", name: "Ubuntu Prod", host: "10.0.0.5", port: 8790, protocol: "http", hasAccessKey: true };
    const openDevice = createClientAccessController({ credentialPath: path.join(root, "device.json"), openAccess: "1" });
    const local = openDevice.openDeviceSession();
    assert.equal(openDevice.requireSession(local.token, ["live"]).profile, "live");
    const remote = openDevice.switchProfile(local.token, { profile: "watch", watcherProfile: watchProfile });
    assert.equal(openDevice.openDeviceSession(remote.token).profile, "watch");
    assert.equal(controller.openDeviceSession(remote.token), null);
    assert.equal(openDevice.status(local.token).authenticated, false);
    assert.throws(() => openDevice.requireSession("", ["live"]), /locked or expired/);
    assert.throws(() => openDevice.requireSession(remote.token, ["live"]), /cannot use this capability/);

    // Watcher can open even before Administrator password is configured
    const watched = controller.unlockWatcher(watchProfile);
    assert.equal(watched.profile, "watch");
    assert.equal(watched.watcherProfile.name, "Ubuntu Prod");
    assert.throws(() => controller.requireSession(watched.token), /cannot use this capability/);
    assert.equal(controller.requireSession(watched.token, ["live", "lab", "watch"]).profile, "watch");

    // Watcher cannot escalate to Administrator without password
    assert.throws(
      () => controller.switchProfile(watched.token, { profile: "live" }),
      /Administrator password or Touch ID/i,
    );

    assert.throws(() => controller.switchProfile(watched.token, { profile: "lab" }), /Test password/);
    assert.equal(controller.status(watched.token).profile, "watch");
    controller.lock(watched.token);
    assert.equal(controller.status(watched.token).authenticated, false);

    const admin = controller.configure("admin-secret-123");
    assert.equal(admin.profile, "live");
    const adminToWatch = controller.switchProfile(admin.token, { profile: "watch", watcherProfile: watchProfile });
    assert.equal(adminToWatch.profile, "watch");
    assert.equal(adminToWatch.watcherProfile.id, "watch_1");
    assert.equal(controller.status(admin.token).authenticated, false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("full Home preserves recorded runs, reports the whole ledger, and forwards structure-only updates", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "oct-watch-home-"));
  let server, viewer;
  try {
    const { ledgerDir, indexPath } = await createLedgerOnlyFixture(root);
    await fs.mkdir(path.join(root, "registry"), { recursive: true });
    await fs.mkdir(path.join(root, "state/runs"), { recursive: true });
    const ledger = path.join(ledgerDir, "movements.jsonl");
    await fs.writeFile(ledger, "");
    await fs.truncate(ledger, 50 * 1024 * 1024);
    assert.equal(resolveWatchSourceLayout(root).mode, "full");
    assert.equal(resolveWatchSourceLayout(ledgerDir, true).mode, "ledger-only");
    const count = 1003, lines = [];
    const db = new DatabaseSync(indexPath);
    try {
      db.exec("DELETE FROM movements; BEGIN");
      const insert = db.prepare("INSERT INTO movements(seq,lamport,recorded_at_unix_ms,trace,kind,from_kind,from_id,to_kind,to_id,start_offset,end_offset) VALUES (?,?,?,'trace','ArtifactMoved','interface','source','interface','target',?,?)");
      let offset = 0;
      for (let seq = 0; seq < count; seq++) {
        const line = JSON.stringify({ seq, lamport: seq + 1, recorded_at_unix_ms: 1000 + seq, trace: "trace", kind: "ArtifactMoved", from: { Interface: "source" }, to: { Interface: "target" } }) + "\n";
        lines.push(line);
        insert.run(seq, seq + 1, 1000 + seq, offset, offset + line.length);
        offset += line.length;
      }
      const meta = db.prepare("INSERT INTO index_meta VALUES (?,?)");
      for (const [key, value] of [["schema_version", 4], ["watermark", count], ["durable_end_offset", offset]]) meta.run(key, String(value));
      db.exec("COMMIT");
    } finally { db.close(); }
    await fs.writeFile(ledger, lines.join(""));
    server = createWatchStreamerServer({ home: root, port: 0 });
    const started = await server.start();
    assert.equal(started.info.movementsCount, count);
    const changes = [];
    viewer = createWatchProjectionStore({ id: "home", name: "Home", host: "127.0.0.1", port: started.port, protocol: "http" }, { onChange: (_, kind) => changes.push(kind) });
    const read = (method, params) => viewer.read({ contract_version: 1, method, params });
    const topology = await read("projection.runtime.topology", { include_ledger: true });
    assert.equal(topology.snapshotRaw.projection.watch_mode, "full");
    assert.equal(topology.movementsRaw.total, count);
    assert.equal(topology.movementsRaw.movements.length, 1000);
    assert.equal(topology.movementsRaw.movements[0].seq, count - 1);
    const run = { id: "recorded_run", ee: "ee", worker: "worker", trace: "trace", status: "idle", active_checkpoints: [], checkpoints: [] };
    await fs.writeFile(path.join(root, "state/runs/recorded_run.json"), JSON.stringify(run));
    const until = Date.now() + 4500;
    let observed = false, consumed = 0;
    while (!observed && Date.now() < until) {
      if (changes.length > consumed) {
        consumed = changes.length;
        const recorded = await read("projection.runs.list", { include_ledger: false });
        observed = recorded.runs.some(row => row.run_id === run.id);
      }
      if (!observed) await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(observed, `The recorded run did not reach the viewer (${changes.join(", ")}).`);

  } finally { viewer?.close(); await server?.close(); await fs.rm(root, { recursive: true, force: true }); }
});

test("watcher origins preserve embedded ports and IPv6 addresses", () => {
  for (const [input, host, port] of [["https://example.test:8443", "example.test", 8443], ["[::1]:80", "::1", 80], ["::1", "::1", 8790]]) {
    const profile = normalizeWatchProfileInput({ name: "Viewer", host: input, port: "8790" });
    assert.deepEqual([profile.host, profile.port], [host, port]);
  }
});

test("the CLI entry point streams through a forwarded port and reconnects after restart", { timeout: 15_000 }, async (t) => {
  const { spawn } = require("node:child_process");
  const { once } = require("node:events");
  const net = require("node:net");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "oct-watch-forward-"));
  const { ledgerDir } = await createLedgerOnlyFixture(root);
  let child, viewer, remotePort;
  const relay = net.createServer(client => {
    const source = net.connect(remotePort, "127.0.0.1");
    source.on("error", () => client.destroy());
    client.on("error", () => source.destroy());
    client.on("close", () => source.destroy());
    source.on("close", () => client.destroy());
    source.pipe(client).pipe(source);
  });
  async function launch(port) {
    child = spawn(process.execPath, [path.join(__dirname, "../cli/index.cjs"), "watch-stream", "--ledger", ledgerDir, "--port", String(port)], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    await t.waitFor(() => { assert.equal(child.exitCode, null); assert.match(output, /127\.0\.0\.1:\d+/); });
    return Number(output.match(/127\.0\.0\.1:(\d+)/)[1]);
  }
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const done = once(child, "exit");
    child.kill("SIGTERM");
    assert.deepEqual(await done, [0, null]);
  }
  try {
    remotePort = await launch(0);
    relay.listen(0, "127.0.0.1"); await once(relay, "listening");
    viewer = createWatchProjectionStore({ id: "forward", name: "Forwarded", host: "127.0.0.1", port: relay.address().port, protocol: "http" });
    viewer.ensureWatchers();
    await t.waitFor(() => assert.equal(viewer.runtimeHostState().phase, "ready"));
    await stop();
    await t.waitFor(() => assert.equal(viewer.runtimeHostState().phase, "degraded"));
    assert.equal(await launch(remotePort), remotePort);
    await t.waitFor(() => assert.equal(viewer.runtimeHostState().phase, "ready"), { timeout: 7000 });
    assert.equal((await viewer.read({ contract_version: 1, method: "projection.runtime.snapshot" })).projection.ledger_rows, 3);
    viewer.close();
    await assert.rejects(viewer.read({ contract_version: 1, method: "projection.runtime.snapshot" }), { name: "AbortError" });
  } finally {
    viewer?.close();
    await stop();
    await new Promise(resolve => relay.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});


test("a JSONL-only ledger indexes complete records, resumes a partial append, and observes replacement", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "oct-watch-jsonl-"));
  const file = path.join(root, "movements.jsonl");
  const line = seq => JSON.stringify({ seq, lamport: seq + 1, recorded_at_unix_ms: seq + 1, trace: "trace",
    kind: "ArtifactMoved", from: { Interface: "source" }, to: { Interface: "target" } });
  let server;
  try {
    await fs.writeFile(file, line(0) + "\n" + line(1).slice(0, 15));
    server = createWatchStreamerServer({ ledger: root, port: 0 });
    assert.equal((await server.start()).info.movementsCount, 1);
    await fs.appendFile(file, line(1).slice(15) + "\n");
    const read = () => server.engine.read({ contract_version: 1, method: "projection.movements.list", params: {} });
    assert.deepEqual((await read()).movements.map(row => row.seq), [1, 0]);
    await fs.writeFile(file + ".new", line(0) + "\n");
    await fs.rename(file + ".new", file);
    const page = await read();
    assert.equal(page.total, 1);
    assert.equal(page.movements[0].source_file, "movements.jsonl");
    assert.deepEqual(await fs.readdir(root), ["movements.jsonl"]);
  } finally { await server?.close(); await fs.rm(root, { recursive: true, force: true }); }
});

test("a ledger export with a lagging SQLite index includes the canonical journal tail", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "oct-watch-pair-"));
  let server;
  try {
    const { indexPath, ledgerDir } = await createLedgerOnlyFixture(root);
    const db = new DatabaseSync(indexPath);
    try {
      db.exec("DELETE FROM movements; INSERT INTO index_meta VALUES ('schema_version','4'),('watermark','0'),('durable_end_offset','0')");
    } finally { db.close(); }
    const mark = { seq: 0, lamport: 1, recorded_at_unix_ms: 10, trace: "trace", kind: { MarkOutcomeAdmitted: "task.done" },
      from: { Interface: "worker" }, to: { Interface: "worker" },
      invocation_metadata: { name: "task.done", subject: "checkpoint", run: "finished-task", run_epoch: 0, class: "success", verifier: "check" } };
    await fs.writeFile(path.join(ledgerDir, "movements.jsonl"), JSON.stringify(mark) + "\n");
    server = createWatchStreamerServer({ ledger: ledgerDir, port: 0 });
    const { info } = await server.start();
    assert.equal(info.movementsCount, 1);
    assert.equal(info.runsCount, 1);
    const page = await server.engine.read({ contract_version: 1, method: "projection.movements.list", params: {} });
    assert.deepEqual([page.movements[0].run_id, page.movements[0].checkpoint_id], ["finished-task", "checkpoint"]);
  } finally { await server?.close(); await fs.rm(root, { recursive: true, force: true }); }
});
