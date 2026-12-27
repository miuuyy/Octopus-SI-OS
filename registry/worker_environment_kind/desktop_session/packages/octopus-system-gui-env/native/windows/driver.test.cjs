"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { PassThrough } = require("node:stream");
const { EventEmitter } = require("node:events");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { deflateSync, crc32 } = require("node:zlib");
const { createWindowsDriver } = require("./driver.cjs");

const app = { path: "C:\\Program Files\\Studio\\Studio.exe", name: "Studio", file_id: "42-1-23-0-65536-1234" };
const record = {
  ...app, title: "Документ", window_id: 120, pid: 234, generation: "2-234-123-12-77-" + app.file_id,
  left: -1200, top: 45, width: 3202, height: 2402, dpi: 144, last_input: 225, focus: 321,
};
const installed = { ...app, can_launch: true };
const version = { protocolVersion: "2025-06-18", serverInfo: { name: "cua-driver", version: "0.52.0" }, capabilities: { tools: {} } };
const elements = [{
  element_index: 2, element_token: "s0123abcd:2", role: "Edit", depth: 1, label: "private", value: "private", enabled: true,
  actions: ["set_value", "expand"], frame: { x: -1180, y: 50, w: 20, h: 40 }, screenshot_frame: { x: 10, y: 2, w: 10, h: 20 },
}];

function chunk(type, payload) {
  const result = Buffer.alloc(12 + payload.length);
  result.writeUInt32BE(payload.length);
  result.write(type, 4);
  payload.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
  return result;
}

const png = Buffer.concat([
  Buffer.from("89504e470d0a1a0a", "hex"),
  chunk("IHDR", Buffer.from("00000640000004b00800000000", "hex")),
  chunk("IDAT", deflateSync(Buffer.alloc(1601 * 1200))),
  chunk("IEND", Buffer.alloc(0)),
]);

function mockState(include) {
  const s = { pid: 234, window_id: 120, elements: structuredClone(elements) };
  const result = { content: [], structuredContent: s };
  if (include) {
    result.content.push({ type: "image", mimeType: "image/png", data: png.toString("base64") });
    Object.assign(s, { screenshot_width: 1600, screenshot_height: 1200, screenshot_mime_type: "image/png", capture_id: "native-capture" });
  }
  return result;
}

function harness(t) {
  const driver = createWindowsDriver({ directory: __dirname });
  const mock = { driver, children: [], guards: [], calls: [], manifests: [], inventory: [record, installed], window: record };
  t.after(() => driver.close());
  t.mock.method(childProcess, "spawn", (filename, args, options) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.kill = () => { child.killed = true; };
    mock.children.push(child);
    assert.equal(options.cwd, __dirname);
    assert.equal(options.shell, false);
    assert.equal(options.windowsHide, true);
    assert.equal(options.env.PATH, undefined);
    if (filename === path.join(__dirname, "octopus-windows-desktop.exe")) {
      mock.guards.push(args);
      setImmediate(() => {
        const rows = args[0] === "--inventory" ? mock.inventory
          : args[0] === "--applications" ? mock.inventory.filter(app => app.can_launch) : [mock.window];
        for (const row of rows) child.stdout.write(JSON.stringify(row) + "\r\n");
        child.exitCode = mock.failGuard?.[args[0]] ?? mock.guardCode ?? 0;
        child.emit("close", child.exitCode);
      });
      return child;
    }
    assert.equal(filename, path.join(__dirname, "cua-driver.exe"));
    assert.deepEqual(args, ["mcp", "--direct", "--no-overlay"]);
    assert.equal(options.env.CUA_DRIVER_RS_TELEMETRY_ENABLED, "0");
    assert.equal(options.env.CUA_DRIVER_RS_UPDATE_CHECK, "0");
    assert.equal(options.env.CUA_DRIVER_PERMISSION_MODE, "bounded");
    assert.equal(options.env.CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED, "1");
    const manifest = options.env.CUA_DRIVER_CAPABILITY_MANIFEST_FILE;
    mock.manifests.push(JSON.parse(fs.readFileSync(manifest, "utf8")));
    child.stdin.on("data", data => {
      const request = JSON.parse(data.toString());
      if (request.method === "notifications/initialized") return;
      let result;
      if (request.method === "initialize") result = mock.version ?? version;
      else {
        assert.equal(request.method, "tools/call");
        assert.equal(fs.existsSync(manifest), false);
        const { name, arguments: args } = request.params;
        mock.calls.push({ name, args });
        if (mock.hold === name) {
          mock.onHold?.();
          return;
        }
        if (name === "get_window_state") result = mock.state ?? mockState(args.include_screenshot);
        else if (name === "bring_to_front") result = { content: [], structuredContent: { landed_on_target: true } };
        else result = mock.result ?? { content: [], structuredContent: { path: "key_events", effect: "unverifiable" } };
      }
      const reply = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: mock.replyId ?? request.id, result }) + "\n");
      setImmediate(() => {
        child.stdout.write(reply.subarray(0, 11));
        child.stdout.write(reply.subarray(11));
      });
    });
    return child;
  });
  return mock;
}

async function select(mock) {
  const { apps } = await mock.driver.inventory();
  assert.equal(apps.length, 1);
  assert.equal(apps[0].can_launch, true);
  assert.deepEqual(apps[0].windows, [{ window_id: 120, title: record.title }]);
  assert.match(apps[0].app_id, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(apps).includes("Program Files"), false);
  return mock.driver.resolve({ app_id: apps[0].app_id, window_id: 120 });
}

test("metadata cannot observe applications, resume follows the same EXE and live process", async t => {
  const m = harness(t);
  const initial = await select(m);
  assert.deepEqual(m.calls, []);
  assert.deepEqual(m.guards, [["--inventory"], ["--window", "120"]]);
  await assert.rejects(m.driver.observe({ ...initial }), { code: "window_changed" });
  await assert.rejects(m.driver.resolve({ app_id: initial.app_id, path: app.path }), { code: "invalid_request" });
  const selector = { app_id: initial.app_id, window_id: 120 };
  m.window = { ...record, generation: "2-234-678-12-77-" + app.file_id };
  const relaunched = await m.driver.resolve(selector);
  assert.equal(initial.app_id, relaunched.app_id);
  assert.notEqual(initial.identity, relaunched.identity);
  m.window = { ...record, file_id: "42-1-23-0-65536-9999", generation: "2-234-678-12-77-42-1-23-0-65536-9999" };
  await assert.rejects(m.driver.resolve(selector), { code: "window_changed" });
});

test("private worker binds a single HWND and a one-use capture to an approved foreground click", async t => {
  const m = harness(t);
  const target = await select(m);
  const view = await m.driver.observe(target, { activate: true });
  assert.deepEqual(m.manifests[0].resources, { desktop: { display: false, windows: [{ pid: 234, window_id: 120 }] } });
  assert.equal(m.manifests[0].allow.tools.includes("launch_app"), false);
  assert.deepEqual(m.calls.map(c => c.name), ["bring_to_front", "get_window_state"]);
  assert.deepEqual(m.guards.slice(-4), [
    ["--window", "120"], ["--prepare", "120", record.generation],
    ["--observe", "120", record.generation], ["--observe", "120", record.generation],
  ]);
  assert.equal(view.width, 1600);
  assert.match(view.screenshot_id, /^[a-f0-9]{32}$/);
  assert.equal(view.elements[0].label, "");
  assert.deepEqual(view.elements[0].frame, elements[0].screenshot_frame);
  assert.doesNotMatch(JSON.stringify(view), /native-capture|private|s0123abcd/);
  const args = { x: 36, y: 120, button: "left", count: 2, observation_id: view.observation_id, screenshot_id: view.screenshot_id };
  const result = await m.driver.act(target, "click", args);
  assert.equal(result.verified, false);
  assert.deepEqual(m.guards.at(-1), ["--input", "120", record.generation, "72", "240"]);
  assert.deepEqual(m.calls.at(-1).args, { x: 36, y: 120, count: 2, button: "left", delivery_mode: "foreground", pid: 234, window_id: 120, capture_id: "native-capture" });
  await assert.rejects(m.driver.act(target, "click", args), { code: "stale_observation" });
  assert.equal(m.calls.length, 3);
});

test("input stays window-scoped across text, keys, element tokens, scroll and drag", async t => {
  const m = harness(t);
  const target = await select(m);
  for (const [operation, input, expected] of [
    ["set_value", { element_index: 2, value: "" }, { element_token: "s0123abcd:2", value: "" }],
    ["secondary_action", { element_index: 2, action: "expand" }, { element_token: "s0123abcd:2", action: "expand" }],
    ["click", { element_index: 2 }, { element_token: "s0123abcd:2", button: "left", count: 1 }],
    ["type_text", { text: "Здравствуйте" }, { text: "Здравствуйте" }],
    ["paste", { text: "Plain text" }, { text: "Plain text" }],
    ["press_key", { key: "tab" }, { key: "tab" }],
    ["hotkey", { keys: ["ctrl", "a"] }, { keys: ["ctrl", "a"] }],
    ["scroll", { x: 32, y: 20, direction: "left" }, { x: 32, y: 20, direction: "left", amount: 1, by: "line" }],
    ["drag", { from_x: 1, from_y: 2, to_x: 3, to_y: 4 }, { from_x: 1, from_y: 2, to_x: 3, to_y: 4, duration_ms: 350, button: "left" }],
  ]) {
    const image = ["drag", "scroll"].includes(operation);
    const view = await m.driver.observe(target, { include_screenshot: image });
    const args = { observation_id: view.observation_id, ...input };
    if (image) args.screenshot_id = view.screenshot_id;
    const effect = await m.driver.act(target, operation, args);
    assert.deepEqual(m.calls.at(-1).args, { pid: 234, window_id: 120, delivery_mode: "foreground", ...expected });
    assert.equal(m.calls.at(-1).name, { paste: "type_text", secondary_action: "click" }[operation] ?? operation);
    assert.equal(effect.operation, operation);
    assert.equal(effect.verified, false);
    assert.equal(effect.text, undefined);
  }
});

test("replaced observations, wrong screenshot, off-window coordinates and command fields fail before input", async t => {
  const m = harness(t);
  const target = await select(m);
  for (const [operation, extra] of [
    ["click", { x: 12, y: 13, screenshot_id: "arbitrary" }],
    ["click", { x: 1600, y: 13 }],
    ["click", { x: 12, y: 1200 }],
    ["click", { x: 12, y: -1 }],
    ["click", { x: 12, y: 13, element_index: 2 }],
    ["click", { x: 12, y: 13, pid: 123 }],
    ["click", { x: 12, y: 13, scope: "desktop" }],
    ["drag", { from_x: 1, from_y: 1, to_x: 15, to_y: 1200 }],
    ["scroll", { x: 1, y: 1, direction: "down", amount: 51 }],
  ]) {
    const view = await m.driver.observe(target);
    const input = { observation_id: view.observation_id, screenshot_id: view.screenshot_id, ...extra };
    await assert.rejects(m.driver.act(target, operation, input), e => ["invalid_request", "stale_observation"].includes(e.code));
    await assert.rejects(m.driver.act(target, operation, input), { code: "stale_observation" });
  }
  for (const [operation, extra] of [
    ["press_key", { key: "win" }], ["hotkey", { keys: ["ctrl", "v"] }], ["hotkey", { keys: ["alt", "tab"] }],
    ["type_text", { text: "\u0000" }], ["paste", { text: "😊".repeat(1025) }],
    ["set_value", { element_index: 200, value: "oops" }], ["type_text", { text: "x", element_token: "forged" }],
  ]) {
    const view = await m.driver.observe(target);
    await assert.rejects(m.driver.act(target, operation, { observation_id: view.observation_id, ...extra }), { code: "invalid_request" });
  }
  const old = await m.driver.observe(target);
  const fresh = await m.driver.observe(target, { include_screenshot: false });
  assert.equal(fresh.screenshot_id, undefined);
  await assert.rejects(m.driver.act(target, "click", {
    observation_id: fresh.observation_id, screenshot_id: old.screenshot_id, x: 20, y: 21,
  }), { code: "stale_observation" });
  assert.equal(m.calls.every(c => c.name === "get_window_state"), true);
});

test("session disconnect, protected fields, foreground loss, movement and stale process prevent delivery", async t => {
  const m = harness(t);
  const target = await select(m);
  for (const [guardCode, code] of [[3, "desktop_unavailable"], [4, "window_changed"], [5, "window_not_foreground"], [6, "protected_window"]]) {
    m.guardCode = guardCode;
    await assert.rejects(m.driver.observe(target), { code });
    m.guardCode = 0;
    const { observation_id } = await m.driver.observe(target);
    m.guardCode = guardCode;
    await assert.rejects(m.driver.act(target, "type_text", { observation_id, text: "hi" }), { code });
  }
  m.guardCode = 0;
  for (const change of [{ left: 10 }, { dpi: 96 }, { title: "Other" }, { focus: 678 }, { last_input: 588 }, { generation: "2-234-678-12-77-" + app.file_id }]) {
    m.window = record;
    const { observation_id } = await m.driver.observe(target);
    m.window = { ...record, ...change };
    await assert.rejects(m.driver.act(target, "type_text", { observation_id, text: "hi" }), e => ["stale_observation", "window_changed"].includes(e.code));
  }
  assert.equal(m.calls.every(c => c.name === "get_window_state"), true);
});

test("a stale observation is refused at 60 seconds before any key event", async t => {
  let time = 0;
  t.mock.method(performance, "now", () => time);
  const m = harness(t), target = await select(m);
  const { observation_id } = await m.driver.observe(target);
  time = 60000;
  await assert.rejects(m.driver.act(target, "press_key", { observation_id, key: "enter" }), { code: "stale_observation" });
  assert.equal(m.calls.length, 1);
});

test("fractional screenshot scale uses capture rounding for clicks and truncation for wheel input", async t => {
  const m = harness(t);
  m.window = { ...record, width: 2002, height: 1502 };
  const target = await select(m);
  for (const operation of ["scroll", "click"]) {
    const { observation_id, screenshot_id } = await m.driver.observe(target);
    const args = { observation_id, screenshot_id, x: 3, y: 2 };
    if (operation === "scroll") args.direction = "up";
    await m.driver.act(target, operation, args);
    const expected = operation === "click" ? ["4", "3"] : ["3", "2"];
    assert.deepEqual(m.guards.at(-1).slice(-2), expected);
  }
  m.window = { ...record, width: 3202, height: 2401 };
  const asymTarget = await select(m);
  const { observation_id, screenshot_id } = await m.driver.observe(asymTarget);
  await m.driver.act(asymTarget, "scroll", { observation_id, screenshot_id, x: 10, y: 1000, direction: "up" });
  assert.deepEqual(m.guards.at(-1).slice(-2), ["20", "1999"]);
});

test("Stop during an effect kills the worker, reports uncertainty and never retries", async t => {
  const m = harness(t), target = await select(m);
  const { observation_id } = await m.driver.observe(target);
  m.hold = "press_key";
  const blocked = new Promise(resolve => { m.onHold = resolve; });
  const action = m.driver.act(target, "press_key", { observation_id, key: "enter" });
  await blocked;
  m.driver.close();
  await assert.rejects(action, { code: "cancelled", indeterminate: true });
  assert.equal(m.calls.filter(c => c.name === "press_key").length, 1);
  assert.equal(m.children.every(child => child.exitCode === 0 || child.killed), true);
  await assert.rejects(m.driver.observe(target), { code: "window_changed" });
});

test("abort interrupts a pending capture, drops responses and removes the child", async t => {
  const m = harness(t), target = await select(m);
  const controller = new AbortController();
  m.hold = "get_window_state";
  const blocked = new Promise(resolve => { m.onHold = resolve; });
  const action = m.driver.observe(target, { signal: controller.signal });
  await blocked;
  controller.abort();
  await assert.rejects(action, { code: "cancelled" });
  assert.equal(m.children.every(child => child.exitCode === 0 || child.killed), true);
});

test("unexpected version, invalid capture and wrong process never yield an observation", async t => {
  const m = harness(t), target = await select(m);
  m.version = { ...version, serverInfo: { name: "cua-driver", version: "0.52.1" } };
  await assert.rejects(m.driver.observe(target), { code: "driver_version_mismatch" });
  assert.deepEqual(m.calls, []);
  m.version = version;
  m.state = mockState(true);
  m.state.structuredContent.pid = 345;
  await assert.rejects(m.driver.observe(target), { code: "window_changed" });
  m.state = mockState(true);
  m.state.content[0].data = "invalid";
  await assert.rejects(m.driver.observe(target), { code: "invalid_driver_response" });
  m.state = mockState(true);
  m.window = { ...record, width: 1300 };
  await assert.rejects(m.driver.observe(target), { code: "ambiguous_capture" });
  m.replyId = 42;
  await assert.rejects(m.driver.observe(target), { code: "invalid_driver_response" });
});

test("disconnected desktop never starts MCP and protected controls never receive activation", async t => {
  const m = harness(t), target = await select(m);
  m.failGuard = { "--window": 3 };
  await assert.rejects(m.driver.observe(target, { activate: true }), { code: "desktop_unavailable" });
  assert.equal(m.manifests.length, 0);
  m.failGuard = { "--prepare": 6 };
  await assert.rejects(m.driver.observe(target, { activate: true }), { code: "protected_window" });
  assert.equal(m.calls.length, 0);
  assert.equal(m.children.every(child => child.exitCode != null || child.killed), true);
});

test("structured Windows refusal is distinct from uncertain delivery and never leaks input or raw errors", async t => {
  const m = harness(t), target = await select(m);
  const { observation_id } = await m.driver.observe(target);
  m.result = { isError: true, content: [{ type: "text", text: "internal data" }],
    structuredContent: { effect: "refused", code: "foreground_unavailable" } };
  await assert.rejects(m.driver.act(target, "type_text", { observation_id, text: "Confidential" }), error => {
    assert.equal(error.code, "window_not_foreground");
    assert.equal(error.indeterminate, false);
    assert.doesNotMatch(error.message, /internal data|Confidential/);
    return true;
  });
  const next = await m.driver.observe(target);
  m.result = { isError: true, content: [{ type: "text", text: "internal data" }] };
  await assert.rejects(m.driver.act(target, "type_text", { observation_id: next.observation_id, text: "Confidential" }),
    { code: "driver_refused", indeterminate: true });
  assert.equal(m.calls.filter(c => c.name === "type_text").length, 2);
});

test("launch grant authorizes only an installed executable and has no input rights", async t => {
  const m = harness(t), initial = await select(m);
  const selector = { app_id: initial.app_id };
  const target = await m.driver.resolve(selector);
  assert.equal(target.window_id, undefined);
  assert.equal(target.identity, initial.app_id);
  await assert.rejects(m.driver.act(target, "launch_app", { args: ["not allowed"] }), { code: "invalid_request" });
  await m.driver.act(target, "launch_app", {});
  assert.deepEqual(m.manifests[0].resources, { apps: [{ executable: app.path, launch: true }] });
  assert.deepEqual(m.manifests[0].allow.tools, ["launch_app"]);
  assert.deepEqual(m.calls, [{ name: "launch_app", args: { path: app.path } }]);
  await assert.rejects(m.driver.act(target, "launch_app", {}), { code: "invalid_request" });
  const previous = await m.driver.resolve(selector);
  m.inventory = [record];
  await assert.rejects(m.driver.act(previous, "launch_app", {}), { code: "window_changed" });
  await assert.rejects(m.driver.resolve(selector), { code: "application_unavailable" });
  assert.equal(m.calls.length, 1);
});
