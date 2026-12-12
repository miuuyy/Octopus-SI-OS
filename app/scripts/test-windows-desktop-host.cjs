"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const net = require("node:net");
const crypto = require("node:crypto");
const installed = process.argv[2] === "--installed";
const appRoot = installed ? path.resolve(path.dirname(process.execPath), "..") : path.resolve(__dirname, "..");
const load = require("node:module").createRequire(path.join(appRoot, "package.json"));
const library = path.join(appRoot, installed ? "local-packages" : "..", "registry");
const { blake3 } = load("@noble/hashes/blake3.js");
const Ajv = load("ajv/dist/2020");
const { stableJson } = load("./electron/projection/jsonFiles.cjs");
const { createWindowsDesktopClient, readDesktopConfig, readDesktopSource, validFormation } = load("./electron/windowsDesktopHost.cjs");
const { createWindowsDesktopHost } = require(path.join(library, "worker_environment_kind/desktop_session/packages/octopus-system-gui-env/native/windows/host.cjs"));
const { localEndpoint } = load("./electron/hostPlatform.cjs");
if (process.platform === "win32") load("./electron/windowsStorage.cjs").nativeWindowsStorage().configureFileOwner();

const hash = data => Buffer.from(blake3(Buffer.from(data))).toString("hex");
const encode = data => Buffer.from(JSON.stringify(data));

if (installed) test("Computer Use accepts a Windows access timestamp change but refuses a replaced program", async t => {
  const { verifyWindowsDesktopDriver } = load("./electron/windowsDesktopDriver.cjs");
  const directory = path.join(appRoot, "bin", "cua");
  const actual = fs.promises.lstat;
  let identityChanged = false, inspected = 0;
  t.mock.method(fs.promises, "lstat", async (file, options) => {
    const info = await actual(file, options);
    if (file === path.join(directory, "cua-driver.exe") && options?.bigint) {
      inspected++;
      info.ctimeNs += 1000000n;
      if (identityChanged && inspected === 2) info.ino += 1n;
    }
    return info;
  });
  await verifyWindowsDesktopDriver(directory);
  assert.equal(inspected, 2);
  inspected = 0;
  identityChanged = true;
  await assert.rejects(verifyWindowsDesktopDriver(directory), /changed during verification/);
});
const door = "system_gui", operator = "world_operator_chat", appId = "a".repeat(64);
const config = { schema_version: 1, transport: { wire: "desktop.windows.v1", host_root_slot: "desktop_native_host_root", request_timeout_ms: 30_000 },
  app_approval: { operator_interface: operator, resume_tool: "gui.app_resume" } };
const tools = ["apps", "app_state", "app_resume", "app_click", "app_key", "app_launch", "control", "cancel", "status"];
const descriptors = Object.fromEntries(tools.map(operation => ["gui." + operation, encode({
  id: "gui." + operation, interface: door, handler_config: { operation }, supported_worker_environment_kinds: ["desktop_session"],
  process: { authority: { allow_network: false, allow_local_ipc: true }, private_read_subpaths: [
    { path: "secrets/desktop-native-host.auth", optional: true, connect: { root_slot: "desktop_native_host_root", relative_path: "engine.sock" } },
  ] },
})]));
function formed(run) {
  const fields = { run, ee: "project", worker: "worker", door_interface: door, worker_environment_kind: "desktop_session",
    door_descriptor_hash: hash(door), worker_environment_kind_descriptor_hash: hash("desktop_session"),
    instance_config_hashes: { "desktop.json": hash(stableJson(config)) }, granted_tools: Object.keys(descriptors).sort(),
    tool_descriptor_hashes: Object.fromEntries(Object.entries(descriptors).map(([id, value]) => [id, hash(value)])),
    readable_root_slots: [], writable_root_slots: [], door_root_bindings: {}, network_ceiling: "restricted", requires_release: true };
  const pin = hash(stableJson({ schema_version: 5, ...fields }));
  return { ...fields, formation_pin: pin, worker_environment_id: "we_" + hash("weid\0" + pin).slice(0, 32) };
}

async function fixture(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "oc-")));
  const hostRoot = path.join(home, "client", "desktop-native-host");
  const nativeStorage = process.platform === "win32" ? load("./electron/windowsStorage.cjs") : null;
  if (nativeStorage) {
    await nativeStorage.createPrivateDirectory(path.dirname(hostRoot), { exclusive: true });
    await nativeStorage.createPrivateDirectory(hostRoot, { exclusive: true });
  }
  const endpoint = localEndpoint(nativeStorage ? path.join(hostRoot, "engine.sock") : path.join(home, "e.sock"));
  const root = path.join(home, "registry", "interface", door), blobs = path.join(home, "ledger", "blobs");
  for (const directory of [hostRoot, root, blobs]) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const json = (file, value) => fs.writeFileSync(file, encode(value));
  json(path.join(root, "desktop.json"), config);
  json(path.join(root, "interface.json"), { id: door, interface_driver_ref: door });
  json(path.join(home, "host.json"), { host_manifest_version: 1, root_refs: { desktop_native_host_root: hostRoot } });
  assert.deepEqual(await readDesktopConfig(home, path.join(home, "registry")), { hostRoot, timeout: 30000 });
  const ajv = new Ajv({ strict: false }), ledger = new Map(), encrypted = new Map(), events = [];
  const state = { opening: 1, live: true, calls: [], identity: "process", events, hostRoot };
  const settings = {
    hostRoot, timeout: 4000, localEndpoint: () => endpoint, validFormation, descriptorHash: hash,
    windowsStorage: nativeStorage ?? {
      absoluteHostPath: path.isAbsolute,
      nativeWindowsStorage: () => ({ assertPrivateHostEntry() {}, assertPrivate() {}, secureOwnerPipe(actual) { assert.equal(actual, endpoint); } }),
      openPlainFile: (file, flags) => fs.promises.open(file, flags, 0o600), moveFile: fs.promises.rename, syncDirectory: async () => {},
      readPrivateFileSync: file => fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null,
    },
    safeStorage: {
      isAsyncEncryptionAvailable: async () => true,
      async encryptStringAsync(text) { const id = hash(text); encrypted.set(id, text); return Buffer.from(id); },
      async decryptStringAsync(bytes) { return { result: encrypted.get(bytes.toString()) }; },
    },
    compile: schema => ajv.compile(schema), writeJson: json,
    readSource: (body, label) => readDesktopSource(home, async (_method, input) => ({ movements: [ledger.get(input.after_seq + 1)] }), body, label),
    readTurn: async () => state.opening,
    requireLive: () => { if (!state.live) throw new Error("Live access expired."); },
    setEscape: active => { state.escape = active; },
    onEvent: snapshot => events.push(snapshot),
    createDriver: () => ({
      async checkSession() { await state.sessionReady; },
      async inventory() { return { apps: [] }; },
      async resolve(selector) {
        return { ...selector, identity: state.identity, name: "Text", path: path.join(home, "Text.exe"),
          ...(selector.window_id ? { pid: 51, title: "Notes" } : {}) };
      },
      async observe(target, opts) {
        state.calls.push("observe");
        assert.equal(opts.activate, true);
        return { app_id: target.app_id, name: target.name, window_id: target.window_id, title: target.title, elements: [],
          truncated: false, degraded: false,
          observation_id: crypto.randomBytes(16).toString("hex"), ...(opts.include_screenshot ? {
            screenshot_id: crypto.randomBytes(16).toString("hex"), width: 1, height: 1,
            image_base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
          } : {}) };
      },
      async act(_target, operation, _args, { signal }) {
        state.calls.push(operation);
        if (state.wait) return new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          state.wait();
        });
        return { operation, verified: true, effect: "confirmed", path: "foreground" };
      },
      close() { state.closed = true; },
    }),
  };
  let host, generation, key, seq = 1;
  state.start = async () => {
    await host?.stop();
    host = createWindowsDesktopHost(settings);
    generation = (await host.start()).host_generation;
    key = fs.readFileSync(path.join(hostRoot, "auth.key"));
  };
  t.after(async () => { await host?.stop(); fs.rmSync(home, { recursive: true, force: true }); });
  await state.start();
  state.settings = (operation, extra) => host.settings({ operation, ...extra }, settings.requireLive);
  state.refresh = () => host.refresh();
  state.snapshot = () => host.snapshot();
  state.answer = (body, current = settings.requireLive) => {
    const { request_id, call_id, decision, selected_persistence } = body.resume;
    host.operatorResponse({ label: "operator.approval.response", interfaceId: operator, runId: body.run_id,
      payload: { operator_approval_response: { request_id, call_id, decision, selected_persistence } } }, current);
  };
  const sign = data => crypto.createHmac("sha256", key).update(data).digest("hex");
  const artifact = (label, digest) => ({ id: label + ":" + digest, content: [...Buffer.from(digest, "hex")] });
  state.exchange = async (body, forged = false) => {
    const socket = net.createConnection(endpoint);
    try {
      const lines = require("node:readline").createInterface({ input: socket })[Symbol.asyncIterator]();
      const challenge = JSON.parse((await lines.next()).value);
      assert.equal(challenge.host_generation, generation);
      assert.equal(challenge.mac, sign("desktop.windows.v1.challenge\n" + generation + "\n" + challenge.challenge));
      const bytes = encode({ schema_version: 1, host_generation: generation, request_id: 1, challenge: challenge.challenge, ...body });
      socket.write(JSON.stringify({ payload: bytes.toString("base64"), mac: forged ? "0".repeat(64) : sign(bytes) }) + "\n");
      const line = await lines.next();
      return line.done ? null : JSON.parse(line.value);
    } finally { socket.destroy(); }
  };
  state.invoke = (operation, args = {}, run = "one", approval) => {
    const tool = "gui." + operation, formation = formed(run), sequence = ++seq;
    const record = path.join(home, "interfaces", door, "worker-environments", formation.worker_environment_id);
    fs.mkdirSync(record, { recursive: true });
    json(path.join(record, "worker_environment.json"), { schema_version: 5, formation, lifecycle: "active", last_activity_movement_seq: sequence - 1 });
    const correlation_id = approval ? "app-resume:" + approval.request_id.slice(7) : "call-" + sequence;
    const label = approval ? "operator.approval.response" : "tool.call";
    const source = approval ? { operator_approval_response: approval } : { tool, arguments: args, correlation_id };
    const payload = encode(source);
    const manifest = encode({ label, payload_path: path.join(home, "staged"), payload_content_hash: hash(payload) });
    const content = hash(manifest);
    fs.writeFileSync(path.join(blobs, hash(payload)), payload);
    fs.writeFileSync(path.join(blobs, content), manifest);
    ledger.set(sequence, { seq: sequence, kind: "InterfaceOutbound", raw_run_id: run, to: { id: door },
      from: { id: approval ? operator : "provider" }, artifact_id: label + ":" + content, content_hash: content,
      raw: { invocation_metadata: { runtime: { interface: door } } } });
    return { request_kind: "invocation", source_movement_seq: sequence, artifact_content_hash: content,
      formation, run_id: run, tool: { id: tool, operation }, tool_descriptor: descriptors[tool].toString("base64"),
      arguments: args, correlation_id, operator_interface: operator, resume_tool: "gui.app_resume" };
  };
  state.resume = (body, target, decision = "accept", persistence = "session") => {
    const request_id = "sha256:" + hash(target.handle), call_id = body.correlation_id;
    const response = { request_id, call_id, decision, ...(decision === "cancel" ? {} : { selected_persistence: persistence }) };
    const invocation = state.invoke("app_resume", { request_id }, body.run_id, response);
    const instance = target.window_id === null ? null : { process_id: target.pid, launch_time_unix_ms: null,
      app: { host_generation: generation, app_instance_id: target.app_instance_id } };
    return { ...invocation, resume: { ...response, handle: target.handle,
      application: { bundle_id: target.app_id, bundle_path: target.path, display_name: target.name, instance },
      operator_artifact: artifact("operator.approval.response", invocation.artifact_content_hash),
      original: { run: body.run_id, ee: body.formation.ee, worker: body.formation.worker, door_interface: door,
        tool: body.tool.id, correlation_id: call_id, arguments: body.arguments, source_movement_seq: body.source_movement_seq,
        source_artifact: artifact("tool.call", body.artifact_content_hash) },
    } };
  };
  state.call = (...params) => state.exchange(state.invoke(...params));
  return state;
}

const selector = { app: { app_id: appId, window_id: 13 } };
function click({ app, control_generation, window_id, revision, observation_id, grant_request_id, screenshot_id }) {
  return { app, control_generation, window_id, revision, observation_id, grant_request_id, screenshot_id,
    x: 0, y: 0, button: "left", count: 1 };
}

test("Computer Use cannot enable after a refused or interrupted desktop check", async t => {
  const w = await fixture(t);
  w.sessionReady = Promise.reject(new Error("Standard session required"));
  await assert.rejects(w.settings("enable"), /Standard session required/);
  assert.equal(w.snapshot().enabled, false);
  const pending = Promise.withResolvers();
  w.sessionReady = pending.promise;
  const activation = w.settings("enable");
  await w.settings("stop");
  pending.resolve();
  await assert.rejects(activation, /stopped during activation/);
  assert.equal(w.snapshot().enabled, false);
  assert.deepEqual(w.calls, []);
});

test("Windows Computer Use admits only a bound operator response and consumes each exact observation once", async t => {
  const w = await fixture(t);
  assert.equal((await w.call("apps")).error.code, "computer_use_disabled");
  await w.settings("enable");
  const acquire = w.invoke("control", { mode: "acquire" });
  assert.equal(await w.exchange(acquire, true), null);
  assert.equal((await w.exchange(acquire)).result.control, "held");
  assert.equal(w.escape, true);
  assert.equal((await w.exchange(acquire)).error.code, "replay_rejected");
  assert.equal((await w.call("control", { mode: "acquire" }, "two")).error.code, "control_busy");
  const body = w.invoke("app_state", selector);
  const request = (await w.exchange(body)).result.approval_required;
  assert.equal(w.snapshot().pending.runId, "one");
  assert.deepEqual(w.calls, []);
  const changed = w.resume(body, request);
  changed.resume.original.arguments = { app: { ...selector.app, window_id: 14 } };
  assert.equal((await w.exchange(changed)).error.code, "authority_denied");
  const forged = w.resume(body, request, "decline", "once");
  forged.resume.decision = "accept";
  forged.resume.selected_persistence = "always";
  assert.equal((await w.exchange(forged)).error.code, "authority_denied");
  assert.deepEqual(w.calls, []);
  const unconfirmed = w.resume(body, request);
  assert.throws(() => w.answer(unconfirmed, () => { throw new Error("Unfocused"); }), /Unfocused/);
  assert.equal((await w.exchange(unconfirmed)).error.code, "authority_denied");
  const response = w.resume(body, request);
  w.answer(response);
  const observation = (await w.exchange(response)).result;
  assert.equal((await w.exchange(response)).error.code, "replay_rejected");
  assert.equal((await w.call("app_click", { ...click(observation), window_id: 14 })).error.code, "stale_observation");
  assert.equal((await w.call("app_click", click(observation))).error.code, "stale_observation");
  const next = (await w.call("app_state", selector)).result;
  assert.equal((await w.call("app_click", click(next))).result.effect, "confirmed");
  assert.deepEqual(w.calls, ["observe", "observe", "click"]);
  assert.equal((await w.call("app_click", click(next))).error.code, "stale_observation");
  const tree = (await w.call("app_state", { ...selector, include_screenshots: false })).result;
  assert.equal(tree.screenshot_id, undefined);
  const { app, control_generation, window_id, revision, observation_id, grant_request_id } = tree;
  assert.equal((await w.call("app_key", { app, control_generation, window_id, revision, observation_id,
    grant_request_id, key: "escape" })).error.code, "invalid_request");
  assert.equal((await w.call("app_click", { ...click(tree), screenshot_id: next.screenshot_id })).error.code, "stale_observation");
  const latest = (await w.call("app_state", selector)).result;
  const stale = w.invoke("app_click", click(latest));
  const file = path.join(w.hostRoot, "../../interfaces", door, "worker-environments", stale.formation.worker_environment_id, "worker_environment.json");
  fs.writeFileSync(file, encode({ ...JSON.parse(fs.readFileSync(file)), lifecycle: "released" }));
  assert.match((await w.exchange(stale)).error.message, /active desktop environment/);
  assert.deepEqual(w.calls, ["observe", "observe", "click", "observe", "observe"]);
  assert.equal((await w.call("control", { mode: "release" })).result.control, "available");
  assert.equal(w.escape, false);
  assert.ok((await w.call("app_state", selector, "two")).result.approval_required);
  assert.equal(w.escape, true);
  w.opening = null;
  await w.refresh();
  assert.equal(w.snapshot().pending, null);
  assert.equal(w.escape, false);
  const release = { request_kind: "release_formation", formation: formed("one"), release_mode: "live_owner" };
  assert.equal((await w.exchange(release)).result.status, "released");
  assert.equal((await w.exchange(release)).result.status, "already_absent");
  assert.equal((await w.call("apps")).error.code, "replay_rejected");
  await w.settings("stop");
  assert.equal(w.closed, true);
});

test("Windows Computer Use keeps launch separate, rejects changed targets and interrupts in-flight input", async t => {
  const w = await fixture(t);
  await w.settings("enable");
  await w.call("control", { mode: "acquire" });
  const get = w.invoke("app_state", selector);
  const pending = (await w.exchange(get)).result.approval_required;
  w.identity = "new-process";
  const changed = w.resume(get, pending);
  w.answer(changed);
  assert.equal((await w.exchange(changed)).error.code, "application_changed");
  assert.deepEqual(w.calls, []);
  await w.call("control", { mode: "acquire" });
  const again = w.invoke("app_state", selector);
  const app = (await w.exchange(again)).result.approval_required;
  const approved = w.resume(again, app, "accept", "always");
  w.answer(approved);
  await w.exchange(approved);
  assert.deepEqual(w.snapshot().saved[0].permissions, ["window"]);
  await w.start();
  assert.equal(w.snapshot().enabled, false);
  await w.settings("enable");
  await w.call("control", { mode: "acquire" });
  const launch = w.invoke("app_launch", { app_id: appId });
  const separate = (await w.exchange(launch)).result.approval_required;
  assert.equal(separate.window_id, null);
  assert.equal((await w.exchange(w.resume(launch, separate, "decline", "once"))).error.code, "operator_declined");
  const saved = (await w.call("app_state", selector)).result;
  const waiting = new Promise(resolve => { w.wait = resolve; });
  const result = w.call("app_click", click(saved));
  await waiting;
  await w.settings("stop");
  assert.equal((await result).error.code, "execution_uncertain");
  assert.equal(w.closed, true);
  assert.equal(w.escape, false);
  await w.settings("revoke", { appId });
  assert.deepEqual(w.snapshot().saved, []);
  await w.start();
  await w.settings("enable");
  assert.ok((await w.call("app_state", selector)).result.approval_required);
  w.live = false;
  await assert.rejects(w.settings("status"), /expired/);
});

test("Only an installed packaged client with a focused Live owner can enable Windows Computer Use", async t => {
  const { EventEmitter } = require("node:events");
  const storage = load("./electron/windowsStorage.cjs");
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", "oc-")));
  const home = path.join(root, "home"), registry = path.join(home, "registry");
  const sourceRegistryRoot = path.join(root, "local-packages", "registry");
  const native = "worker_environment_kind/desktop_session/packages/octopus-system-gui-env/native/windows";
  const hostRoot = path.join(home, "client", "desktop-native-host"), folder = path.join(registry, "interface", door);
  const controls = new Set(), errors = [], calls = [];
  const powerMonitor = new EventEmitter();
  const sender = Object.assign(new EventEmitter(), { id: 5, mainFrame: {}, isDestroyed: () => false, isFocused: () => focused, send() {} });
  const win = Object.assign(new EventEmitter(), { webContents: sender, isDestroyed: () => false, isVisible: () => true,
    isMinimized: () => false, isFocused: () => focused, getNativeWindowHandle: () => Buffer.alloc(8),
    hookWindowMessage: (id, listener) => win.on(String(id), listener), unhookWindowMessage: id => win.removeAllListeners(String(id)) });
  let installed = false, focused = true, live = true;
  const entry = { win, ready: true, webContentsId: sender.id, accessToken: "live" };
  const client = createWindowsDesktopClient({
    electron: { app: { isPackaged: true, getAppPath: () => root, whenReady: async () => {} },
      safeStorage: { isAsyncEncryptionAvailable: async () => true }, powerMonitor },
    clientWindows: { entries: () => [entry], entryForWebContents: id => id === sender.id ? entry : null },
    requireSession: token => { if (!live || token !== "live") throw new Error("Locked"); return { expiresAt: Date.now() + 60000 }; },
    ownsClientDocument: (_win, wc, frame) => wc === sender && frame === sender.mainFrame,
    homePath: () => home, packageRoots: () => ({ sourceRegistryRoot, activeRegistryRoot: registry }),
    withLocalPackageInstallation: (_request, run) => run({
      available: true, installed, receipt_digest: hash("receipt"), receipt_state: installed ? "valid" : "missing",
      materialized: installed, partially_materialized: false, member_states: [
        { registry_kind: "worker_environment_kind", owner: "desktop_session", materialized: installed },
        { registry_kind: "interface", owner: door, materialized: installed },
      ],
    }),
    readPublishedWorkspace: async () => ({ operation_id: "done" }), onLoad: id => calls.push(id),
    report: error => errors.push(error.message), quitting: () => false,
  });
  t.after(async () => { await client.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  const settings = (operation, frame = sender.mainFrame) => client.settings({ sender, senderFrame: frame }, "live", { operation });
  client.monitor();
  client.trackWindow(win);
  await client.activate(home);
  await assert.rejects(settings("enable"), /Install and configure/);
  assert.deepEqual(calls, []);
  for (const dir of [hostRoot, folder, path.join(sourceRegistryRoot, native), path.join(registry, native)]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(home, "host.json"), encode({ host_manifest_version: 1, root_refs: { desktop_native_host_root: hostRoot } }));
  fs.writeFileSync(path.join(folder, "interface.json"), encode({ id: door, interface_driver_ref: door }));
  fs.writeFileSync(path.join(folder, "desktop.json"), encode(config));
  for (const module of ["authority", "host", "catalog", "transport", "permissions", "driver", "worker"]) {
    const name = module + ".cjs";
    fs.copyFileSync(path.join(library, native, name), path.join(sourceRegistryRoot, native, name));
    fs.writeFileSync(path.join(registry, native, name), "throw new Error('Untrusted Home code ran');");
  }
  t.mock.method(require(path.join(sourceRegistryRoot, native, "driver.cjs")), "createWindowsDriver",
    () => ({ async checkSession() {}, close() {} }));
  t.mock.method(load("./electron/windowsDesktopDriver.cjs"), "verifyWindowsDesktopDriver", async directory => {
    assert.equal(directory, path.join(root, "bin", "cua"));
    calls.push("verified");
  });
  t.mock.method(storage, "moveFile", fs.promises.rename);
  t.mock.method(storage, "syncDirectory", async () => {});
  t.mock.method(storage, "nativeWindowsStorage", () => ({
    assertPrivateHostEntry() {}, secureOwnerPipe() {},
    observeSessionChanges: handle => controls.add(handle),
    releaseSessionChanges: handle => assert.ok(controls.delete(handle)),
  }));
  installed = true;
  await client.activate(home, "done");
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, ["verified", "driver.desktop_session"]);
  await assert.rejects(settings("enable", {}), /current unlocked/);
  focused = false;
  await assert.rejects(settings("enable"), /current unlocked/);
  focused = true;
  for (const interrupt of [() => win.emit("689"), () => powerMonitor.emit("lock-screen"), () => powerMonitor.emit("suspend"),
    () => sender.emit("did-start-navigation", {}, { isMainFrame: true, isSameDocument: false }),
    () => sender.emit("render-process-gone"), () => win.emit("close")]) {
    assert.equal((await settings("enable")).enabled, true);
    assert.equal(controls.size, 1);
    interrupt();
    assert.equal((await settings("status")).enabled, false);
    assert.equal(controls.size, 0);
  }
  live = false;
  await assert.rejects(settings("enable"), /Locked/);
});
