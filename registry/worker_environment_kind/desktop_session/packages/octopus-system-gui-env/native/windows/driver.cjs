"use strict";

const crypto = require("node:crypto");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { createWorkers, failure, check, malformed } = require("./worker.cjs");

const appId = /^[0-9a-f]{64}$/;
const key = /^([a-z0-9]|f([1-9]|1[0-2])|return|enter|escape|tab|delete|backspace|space|left|right|up|down|home|end|pageup|pagedown)$/;
const observedFields = ["observation_id", "grant_request_id", "app", "revision", "control_generation", "window_id"];
const mods = ["alt", "shift", "ctrl"];
const lifetime = 60000;
const maxImageDimension = 1600;

function deny(condition, message = "Invalid Windows desktop operation.") {
  if (!condition) throw failure("invalid_request", message);
}

function int(n, min, max) {
  return Number.isSafeInteger(n) && n >= min && n <= max;
}

function opaque() {
  return crypto.randomBytes(16).toString("hex");
}

function digest(parts) {
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function changed() {
  return failure("window_changed", "The application or window changed. Select a window again.");
}

function stale() {
  return failure("stale_observation", "Observe the selected window again before using input.");
}

function identify(record) {
  if (typeof record?.path !== "string" || !/^[A-Za-z]:\\/.test(record.path) || !path.win32.isAbsolute(record.path) ||
      path.win32.normalize(record.path) !== record.path || record.path.includes("\0") ||
      !record.name || typeof record.name !== "string" || path.win32.basename(record.path).toLowerCase() !== record.name.toLowerCase() + ".exe" ||
      typeof record.file_id !== "string" || !/^\d+(-\d+){5}$/.test(record.file_id)) throw malformed();
  const app_id = digest([record.path, record.file_id]);
  const app = { app_id, name: record.name, path: record.path };
  if (record.can_launch === true && record.window_id === undefined) return Object.freeze({ ...app, identity: app_id });
  if (!int(record.window_id, 1, 0xffffffff) || !int(record.pid, 1, 0x7fffffff) ||
      typeof record.generation !== "string" || !/^\d+(-\d+){10}$/.test(record.generation) ||
      !record.generation.endsWith("-" + record.file_id) || record.generation.split("-")[1] !== String(record.pid) ||
      typeof record.title !== "string" || !record.title || !int(record.dpi, 1, 10000) ||
      !int(record.last_input, 0, 0xffffffff) || !int(record.focus, 0, 0xffffffff) ||
      !int(record.left, -0x7fffffff, 0x7fffffff) || !int(record.top, -0x7fffffff, 0x7fffffff) ||
      !int(record.width, 3, 65535) || !int(record.height, 3, 65535)) throw malformed();
  return Object.freeze({
    ...app, window_id: record.window_id, pid: record.pid, title: record.title,
    identity: digest([app_id, record.generation, record.window_id]),
  });
}

function geometry(record) {
  return [record.left, record.top, record.width, record.height, record.dpi, record.title, record.focus, record.last_input];
}

function sameFrame(a, b) {
  const other = geometry(b);
  return geometry(a).every((value, index) => value === other[index]);
}

function picture(result, state) {
  const s = result.structuredContent;
  const images = result.content.filter(part => part.type === "image");
  if (images.length !== 1 || s.screenshot_error || !s.capture_id) {
    throw failure("screenshot_unavailable", "The selected window could not be captured. Check its visibility or request accessibility elements only.");
  }
  const [{ data, mimeType }] = images;
  if (typeof s.capture_id !== "string" || s.capture_id.length > 512 ||
      !int(s.screenshot_width, 1, maxImageDimension) || !int(s.screenshot_height, 1, maxImageDimension) ||
      mimeType !== "image/png" || s.screenshot_mime_type !== mimeType || typeof data !== "string" || data.length > 7 * 1024 * 1024) throw malformed();
  const png = Buffer.from(data, "base64");
  if (png.length > 5 * 1024 * 1024) throw failure("screenshot_too_large", "The image exceeds 5 MiB. Resize the window and observe it again.");
  if (png.length < 45 || png.toString("base64") !== data || png.toString("hex", 0, 16) !== "89504e470d0a1a0a0000000d49484452" ||
      png.readUInt32BE(16) !== s.screenshot_width || png.readUInt32BE(20) !== s.screenshot_height ||
      png.toString("hex", png.length - 12) !== "0000000049454e44ae426082") throw malformed();
  for (const inset of [1, 0]) {
    const width = state.record.width - 2 * inset, height = state.record.height - 2 * inset;
    const scale = Math.min(1, maxImageDimension / Math.max(width, height));
    if (Math.round(width * scale) !== s.screenshot_width || Math.round(height * scale) !== s.screenshot_height) continue;
    state.scaleX = width / s.screenshot_width;
    state.scaleY = height / s.screenshot_height;
    return { width: s.screenshot_width, height: s.screenshot_height, image_base64: data, screenshot_id: opaque() };
  }
  throw failure("ambiguous_capture", "The screenshot does not match the visible window bounds. Resize the window and observe it again.");
}

function rect(frame) {
  if (!frame || !["x", "y", "w", "h"].every(k => Number.isFinite(frame[k])) || frame.w <= 0 || frame.h <= 0) return undefined;
  return { x: frame.x, y: frame.y, w: frame.w, h: frame.h };
}

function elements(s, state) {
  if (s.elements === undefined && s.degraded) return [];
  if (!Array.isArray(s.elements) || s.elements.length > 250) throw malformed();
  return s.elements.map(item => {
    const index = item.element_index;
    if (!int(index, 0, 65535) || state.tokens.has(index) || !int(item.depth, 0, 100) ||
        typeof item.role !== "string" || typeof item.element_token !== "string" || !/^s[0-9a-f]{8}:[0-9]+$/.test(item.element_token) ||
        item.element_token.split(":")[1] !== String(index) || (item.enabled !== undefined && typeof item.enabled !== "boolean")) throw malformed();
    const role = item.role.slice(0, 128);
    const label = typeof item.label === "string" && item.label !== item.value ? item.label.slice(0, 512) : "";
    const actions = (item.actions ?? []).filter(a => ["invoke", "select", "toggle", "expand", "set_value", "text", "scroll"].includes(a));
    const enabled = item.enabled === true;
    const frame = rect(item.screenshot_frame);
    state.tokens.set(index, {
      token: item.element_token, enabled, actions: [...actions], screen: rect(item.frame),
    });
    return { index, role, label, depth: item.depth, enabled, actions, ...(frame ? { frame } : {}) };
  });
}

function plainText(value, empty) {
  deny(typeof value === "string" && (empty || value.length > 0) && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value) &&
    Buffer.byteLength(value) <= 4096 && Buffer.from(value).toString() === value, "Expected plain text of up to 4096 UTF-8 bytes.");
  return value;
}

function modifiers(value) {
  deny(Array.isArray(value) && value.length > 0 && value.length <= 3 && new Set(value).size === value.length &&
    value.every(m => mods.includes(m)), "Unsupported keyboard modifiers.");
  return value.slice();
}

function shortcut(value) {
  deny(Array.isArray(value) && value.length >= 2 && value.length <= 4);
  const prefix = modifiers(value.slice(0, -1)), last = value.at(-1);
  deny(typeof last === "string" && key.test(last));
  const ctrl = prefix.includes("ctrl"), alt = prefix.includes("alt");
  deny(!(ctrl && ["c", "v", "x", "escape"].includes(last)) &&
    !(alt && ["tab", "escape", "space", "f4", "f6"].includes(last)) &&
    !(ctrl && alt) && !(prefix.includes("shift") && last === "delete"),
  "System and clipboard shortcuts are unavailable.");
  return [...prefix, last];
}

function input(state, operation, args) {
  const params = { pid: state.record.pid, window_id: state.record.window_id, delivery_mode: "foreground" };
  let name = operation;
  const points = [];
  function fields(...allowed) {
    deny(Object.keys(args).every(k => observedFields.includes(k) || allowed.includes(k)));
  }
  function button() {
    deny(args.button === undefined || ["left", "right", "middle"].includes(args.button));
    params.button = args.button ?? "left";
  }
  function point(x, y) {
    if (!state.screenshot || args.screenshot_id !== state.screenshot) throw stale();
    deny(int(x, 0, state.width - 1) && int(y, 0, state.height - 1), "Point is outside the observed screenshot.");
    if (operation === "click") points.push(Math.round(x * state.scaleX), Math.round(y * state.scaleY));
    else points.push(Math.trunc(x * state.scaleX), Math.trunc(y * state.scaleX));
  }
  function element(action) {
    const item = state.tokens.get(args.element_index);
    deny(item?.enabled && (!action || item.actions.includes(action)), "The observed element is disabled or does not support this action.");
    params.element_token = item.token;
    if (!action) {
      deny(item.screen, "Element has no visible position. Observe it again and select an image point.");
      const { x, y, w, h } = item.screen;
      points.push(Math.trunc(x + w / 2) - state.record.left - 1, Math.trunc(y + h / 2) - state.record.top - 1);
    }
  }
  switch (operation) {
    case "click":
      button();
      deny(args.count === undefined || int(args.count, 1, 3));
      params.count = args.count ?? 1;
      if (args.element_index !== undefined) {
        fields("element_index", "button", "count");
        element();
      } else {
        fields("x", "y", "button", "count", "screenshot_id");
        point(args.x, args.y);
        Object.assign(params, { x: args.x, y: args.y, capture_id: state.capture });
      }
      break;
    case "drag":
      fields("from_x", "from_y", "to_x", "to_y", "button", "duration_ms", "modifier", "screenshot_id");
      button();
      point(args.from_x, args.from_y);
      point(args.to_x, args.to_y);
      deny(args.from_x !== args.to_x || args.from_y !== args.to_y);
      deny(args.duration_ms === undefined || int(args.duration_ms, 1, 2000));
      Object.assign(params, { from_x: args.from_x, from_y: args.from_y, to_x: args.to_x, to_y: args.to_y, duration_ms: args.duration_ms ?? 350 });
      if (args.modifier !== undefined) params.modifier = modifiers(args.modifier);
      break;
    case "scroll":
      fields("x", "y", "direction", "amount", "by", "screenshot_id");
      point(args.x, args.y);
      deny(["up", "down", "left", "right"].includes(args.direction) &&
        (args.amount === undefined || int(args.amount, 1, 50)) && (args.by === undefined || ["line", "page"].includes(args.by)));
      Object.assign(params, { x: args.x, y: args.y, direction: args.direction, amount: args.amount ?? 1, by: args.by ?? "line" });
      break;
    case "set_value":
      fields("element_index", "value");
      element("set_value");
      params.value = plainText(args.value, true);
      break;
    case "secondary_action":
      fields("element_index", "action");
      deny(args.action === "expand");
      element("expand");
      name = "click";
      params.action = "expand";
      break;
    case "press_key":
      fields("key");
      deny(typeof args.key === "string" && key.test(args.key));
      params.key = args.key;
      break;
    case "hotkey":
      fields("keys");
      params.keys = shortcut(args.keys);
      break;
    case "paste":
    case "type_text":
      fields("text");
      name = "type_text";
      params.text = plainText(args.text, false);
      break;
    default:
      throw failure("unsupported_action", "The requested Windows input operation is unavailable.");
  }
  deny(points.every((v, i) => int(v, 0, (i % 2 ? state.record.height : state.record.width) - 3)),
    "Input point is outside the selected window.");
  return { name, params, points };
}

async function deliver(worker, operation, name, args, signal) {
  check(signal);
  let result;
  try {
    result = await worker.call(name, args, signal);
  } catch (error) {
    if (error.code === "input_refused" || error.code === "window_not_foreground") throw error;
    throw failure(error.code, "Delivery could not be confirmed. Check the window before attempting another action.", true);
  }
  const facts = result.structuredContent;
  if (facts?.effect === "ineffective") {
    throw failure("input_refused", "The requested action did not take effect. Observe the selected window again.");
  }
  const verified = facts?.effect === "confirmed";
  const transport = typeof facts?.path === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(facts.path) ? facts.path : name;
  return { operation, verified, effect: verified ? "confirmed" : "unverifiable", path: transport };
}

function createWindowsDriver({ directory }) {
  const workers = createWorkers(directory);
  let known = new WeakMap();
  let active, last;
  function discard() {
    if (!last) return;
    clearTimeout(last.timer);
    last.worker.close();
    last = undefined;
  }
  function close() {
    known = new WeakMap();
    active?.abort();
    discard();
    workers.close();
  }
  async function exclusive(signal, run) {
    check(signal);
    if (active) throw failure("driver_busy", "Windows desktop already has an operation in progress.");
    const controller = new AbortController();
    active = controller;
    const stop = () => controller.abort();
    signal?.addEventListener("abort", stop, { once: true });
    try {
      const result = await run(controller.signal);
      check(controller.signal);
      return result;
    } finally {
      signal?.removeEventListener("abort", stop);
      active = undefined;
    }
  }

  async function list(signal, applicationsOnly = false) {
    const records = await workers.guard([applicationsOnly ? "--applications" : "--inventory"], signal);
    const apps = new Map();
    const seen = new Set();
    for (const record of records) {
      const target = identify(record);
      const { app_id, name, window_id, title } = target;
      if (!apps.has(app_id)) apps.set(app_id, { app_id, name, windows: [], can_launch: false });
      const app = apps.get(app_id);
      if (window_id !== undefined) {
        if (applicationsOnly) throw malformed();
        if (seen.has(window_id)) throw changed();
        seen.add(window_id);
        app.windows.push({ window_id, title });
      } else {
        app.can_launch = true;
        app.target = target;
      }
    }
    return apps;
  }

  function inventory({ signal } = {}) {
    return exclusive(signal, async current => {
      const apps = await list(current);
      return { apps: Array.from(apps.values(), ({ app_id, name, windows, can_launch }) => ({ app_id, name, windows, can_launch })) };
    });
  }

  function resolve(selector, { signal } = {}) {
    return exclusive(signal, async current => {
      deny(typeof selector?.app_id === "string" && appId.test(selector.app_id) &&
        Object.keys(selector).every(field => field === "app_id" || field === "window_id"));
      if (selector.window_id === undefined) {
        const target = (await list(current, true)).get(selector.app_id)?.target;
        if (!target) throw failure("application_unavailable", "Select a launchable application from the current Windows inventory.");
        known.set(target, { launch: true });
        return target;
      }
      deny(int(selector.window_id, 1, 0xffffffff));
      const [record] = await workers.guard(["--window", selector.window_id], current);
      const target = identify(record);
      if (target.app_id !== selector.app_id || target.window_id !== selector.window_id) throw changed();
      known.set(target, { generation: record.generation });
      return target;
    });
  }

  async function inspect(target, mode, signal, points = []) {
    const scope = known.get(target);
    if (!scope?.generation) throw changed();
    const args = [mode, target.window_id];
    if (mode !== "--window") args.push(scope.generation, ...points);
    const [actual] = await workers.guard(args, signal);
    if (identify(actual).identity !== target.identity) throw changed();
    return actual;
  }

  async function confirmLaunch(target, signal) {
    const live = (await list(signal, true)).get(target.app_id)?.target;
    if (!live || live.path !== target.path || live.identity !== target.identity) throw changed();
  }

  function observe(target, { include_screenshot = true, activate = false, signal } = {}) {
    return exclusive(signal, async current => {
      discard();
      deny(typeof include_screenshot === "boolean" && typeof activate === "boolean");
      await inspect(target, "--window", current);
      const worker = await workers.open(target, current);
      try {
        const { window_id, pid, name, app_id } = target;
        if (activate) {
          await inspect(target, "--prepare", current);
          const focused = await worker.call("bring_to_front", { pid, window_id }, current);
          if (focused.structuredContent?.landed_on_target !== true) {
            throw failure("window_not_foreground", "Windows could not focus the selected window.");
          }
        }
        const record = await inspect(target, "--observe", current);
        const started = performance.now();
        const result = await worker.call("get_window_state", {
          pid, window_id, include_screenshot, include_accessibility_tree: true,
          max_image_dimension: maxImageDimension, max_elements: 250, max_depth: 24, tree_format: "elements", timeout_ms: 3000,
        }, current);
        const after = await inspect(target, "--observe", current);
        if (!sameFrame(record, after)) throw stale();
        const s = result.structuredContent;
        if (s?.window_id !== window_id || s.pid !== pid) throw changed();
        const observation_id = opaque();
        const state = {
          worker, target, started, record, observation_id, tokens: new Map(), capture: s.capture_id,
        };
        const image = include_screenshot ? picture(result, state) : {};
        state.screenshot = image.screenshot_id;
        state.width = image.width;
        state.height = image.height;
        const rows = elements(s, state);
        if (!include_screenshot && !rows.length) throw failure("accessibility_unavailable", "The selected window has no accessible controls. Request a screenshot.");
        const remaining = lifetime - (performance.now() - started);
        if (remaining <= 0) throw stale();
        check(current);
        state.timer = setTimeout(discard, remaining);
        state.timer.unref();
        last = state;
        return {
          app_id, name, window_id, title: record.title, observation_id, ...image, elements: rows,
          truncated: s.truncated === true || s.elements_complete === false, degraded: s.degraded === true,
        };
      } catch (error) {
        worker.close();
        throw error;
      }
    });
  }

  function act(target, operation, args, { signal } = {}) {
    return exclusive(signal, async current => {
      if (operation === "launch_app") {
        discard();
        deny(known.get(target)?.launch && args && Object.keys(args).length === 0);
        known.delete(target);
        await confirmLaunch(target, current);
        const worker = await workers.open(target, current);
        try {
          await confirmLaunch(target, current);
          return await deliver(worker, operation, "launch_app", { path: target.path }, current);
        } finally {
          worker.close();
        }
      }
      const state = last;
      if (!state) throw stale();
      last = undefined;
      clearTimeout(state.timer);
      try {
        if (state.target !== target || !args || args.observation_id !== state.observation_id ||
            (args.window_id !== undefined && args.window_id !== target.window_id) ||
            performance.now() - state.started >= lifetime) throw stale();
        const action = input(state, operation, args);
        const live = await inspect(target, "--input", current, action.points);
        if (!sameFrame(state.record, live) || performance.now() - state.started >= lifetime) throw stale();
        return await deliver(state.worker, operation, action.name, action.params, current);
      } finally {
        state.worker.close();
      }
    });
  }

  function checkSession() {
    return exclusive(undefined, async signal => {
      const [session] = await workers.guard(["--session"], signal);
      if (session?.interactive !== true) throw malformed();
    });
  }

  return { checkSession, inventory, resolve, observe, act, close };
}

module.exports = { createWindowsDriver };
