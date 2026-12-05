const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
const u = require("./safe-self-update.cjs"),
  root = "../electron/projection/";
const fold = require(root + "operatorChatTurnFold.cjs").createOperatorChatTurnFold();
const initial = { open: false, state: "idle", lastMovementSeq: -1, updatedAtMs: 0 };
const protocol = {
  inputLabel: "operator.message",
  terminalOutputLabel: "interface.artifact.output",
  errorOutputLabel: "turn.error",
};
function client() {
  const entry = {
    runId: "r",
    chatInterfaceId: "chat",
    record: {
      interface_state: {
        chat: {
          provider_runtime_interface: "p",
          client_surface_role: "home",
          voice_context: { delegation_interface_id: "voice" },
        },
      },
      checkpoints: [],
    },
    externalInputs: [{ interface_id: "ext", checkpoint_id: "in" }],
  };
  const rows = [],
    payloads = new Map();
  function add(kind, from, to, label, payload = {}, cp = "in") {
    const i = rows.length,
      rt = { run: "r", interface: kind === "InterfaceArrival" ? from : to, worker: "w", checkpoint: cp };
    const r = {
      seq: i,
      kind,
      from: { Interface: from },
      to: { Interface: to },
      recorded_at_unix_ms: i + 1,
      runtime: rt,
      invocation_metadata: { runtime: rt },
      artifact: { id: label + ":" + i, content: Array(32).fill(i % 256) },
    };
    rows.push(r);
    payloads.set(r, payload);
    return r;
  }
  const source = () => add("InterfaceOutbound", "ext", "p", "input");
  const start = (r, native = {}) =>
    add("InterfaceArrival", "p", "w", "provider.transport.dispatch", {
      method: "turn/start",
      provider_interface: "p",
      source_movement_seq: r.seq,
      ...native,
    });
  const close = (r, native = {}) =>
    add("InterfaceArrival", "p", "w", "turn.completed", {
      in_reply_to: r.artifact,
      source_movement_seq: r.seq,
      ...native,
    });
  async function compare() {
    const read = (r) => payloads.get(r),
      a = await fold.reduceOperatorChatTurnState(initial, rows, entry, protocol, read),
      b = await fold.finalTurnState(rows, entry, protocol, read);
    const c = fold.collectFinalRows(entry, protocol);
    for (const r of rows) c.add(r);
    const plan = c.rows((i) => rows[i]);
    assert.deepEqual(await fold.finalTurnState(plan.rows, entry, protocol, read, plan.index), b);
    assert.equal(b.open, a.open);
    assert.equal(b.state, a.state);
    if (a.open) assert.equal(b.openedMovementSeq, a.openedMovementSeq);
    return b;
  }
  return { rows, entry, source, start, close, add, compare };
}
test("finite client fold agrees with the full owner on every prefix; no late steer/voice/foreign terminal discharged", async () => {
  const x = client(),
    src = x.source();
  await x.compare();
  x.start(src);
  await x.compare();
  x.close(src);
  assert.equal((await x.compare()).open, false);
  let n = { thread_id: "t", turn_id: "native" };
  const two = x.source();
  x.start(two, n);
  await x.compare();
  x.add("InterfaceArrival", "chat", "w", "operator.message", { message_id: "steer" });
  await x.compare();
  x.close(two, n);
  assert.equal((await x.compare()).open, true);
  x.add("InterfaceArrival", "voice", "w", "realtime.delegation", { message_id: "voice" });
  await x.compare();
  x.add("InterfaceArrival", "foreign", "w", "interface.artifact.output", {});
  assert.equal((await x.compare()).open, true);
  x.add("InterfaceArrival", "p", "w", "turn.interrupted.result", { source_movement_seq: x.rows.length });
  await x.compare();
  const three = x.source();
  x.start(three);
  x.close(three);
  await x.compare();
  x.entry.record.interface_state.p = { run_authoring_binding: { run: "r" } };
  x.entry.externalInputs = [];
  assert.equal((await x.compare()).open, false);
});
test("same ledger stamp does not authenticate changed run membership, run contents, or terminal evidence", async () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "frontier-readset-"));
  try {
    const b = path.join(h, "bundle"),
      r = path.join(h, "state/runs"),
      l = path.join(h, "ledger"),
      d = path.join(l, "blobs");
    fs.mkdirSync(r, { recursive: true });
    fs.mkdirSync(d, { recursive: true });
    const { blake3 } = require("@noble/hashes/blake3.js");
    const save = (label, value) => {
      const bytes = Buffer.from(JSON.stringify({ label, ...value }));
      const hash = Buffer.from(blake3(bytes));
      fs.writeFileSync(path.join(d, hash.toString("hex")), bytes);
      return { id: label + ":" + hash.toString("hex"), content: [...hash] };
    };
    const a = save("input", {});
    const s = save("provider.transport.dispatch", {
      method: "turn/start",
      provider_interface: "p",
      source_movement_seq: 0,
    });
    const c = save("turn.completed", { in_reply_to: a });
    const m = (seq, art, out) => ({
      seq,
      kind: out ? "InterfaceOutbound" : "InterfaceArrival",
      from: { Interface: out ? "w" : "p" },
      to: { Interface: out ? "p" : "w" },
      artifact: art,
      recorded_at_unix_ms: 1,
      invocation_metadata: { runtime: { run: "r", interface: "p", worker: "w" } },
    });
    fs.writeFileSync(
      path.join(l, "movements.jsonl"),
      [m(0, a, true), m(1, s), m(2, c)].map((v) => JSON.stringify(v)).join("\n") + "\n",
    );
    const session = {},
      check = () => u.readTurnsInFlight(b, h, { session, layout: { kind: "linux-cli" } });
    assert.deepEqual(await check(), []);
    assert.deepEqual(await check(), []);
    assert.equal(session.generation, 1);
    const f = path.join(r, "r.json");
    fs.writeFileSync(f, JSON.stringify({ id: "r", checkpoints: [], active_checkpoints: [] }));
    assert.deepEqual(await check(), []);
    assert.equal(session.generation, 2);
    fs.writeFileSync(f, "{");
    await assert.rejects(check);
    fs.unlinkSync(f);
    fs.writeFileSync(
      path.join(d, Buffer.from(c.content).toString("hex")),
      JSON.stringify({ label: "turn.completed", in_reply_to: a, changed: true }),
    );
    await assert.rejects(check, /does not match its content-addressed digest/);
  } finally {
    fs.rmSync(h, { recursive: true, force: true });
  }
});
