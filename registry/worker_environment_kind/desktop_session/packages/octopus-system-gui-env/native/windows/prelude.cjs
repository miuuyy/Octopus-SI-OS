"use strict";

function createWindowsCua(bindings) {
  const clone = value => JSON.parse(JSON.stringify(value));
  const object = (value, label) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError(label + " must be an object");
    return value;
  };
  const exact = (value, keys, label) => {
    for (const field of Object.keys(object(value, label))) {
      if (!keys.includes(field)) throw new TypeError(label + " does not accept " + field);
    }
    return value;
  };
  const uint = value => Number.isSafeInteger(value) && value >= 0;
  const positive = value => uint(value) && value > 0;
  const id = value => typeof value === "string" && value.length > 0;
  const hex = (value, length) => typeof value === "string" && value.length === length && /^[0-9a-f]+$/.test(value);
  const options = value => {
    exact(value, ["emit"], "Observation");
    if (value.emit !== undefined && typeof value.emit !== "boolean") throw new TypeError("emit must be boolean");
    return value.emit !== false;
  };
  const output = (value, emit) => {
    if (emit) text(value);
    return value;
  };
  const renderWindow = state => {
    const lines = [JSON.stringify({
      windowId: state.window_id, application: state.name, title: state.title,
      truncated: state.truncated, degraded: state.degraded,
    })];
    for (const element of state.elements) {
      const depth = uint(element.depth) ? Math.min(element.depth, 24) : 0;
      const actions = element.enabled ? element.actions.join(", ") : "disabled";
      const label = element.label ? " " + JSON.stringify(element.label) : "";
      lines.push("  ".repeat(depth) + "[" + element.index + "] " + element.role + label + (actions ? " (" + actions + ")" : ""));
    }
    return lines.join("\n");
  };
  const call = async (role, args) => {
    const binding = bindings[role];
    if (!binding || typeof tools[binding.name] !== "function") throw new Error("No declared " + role + " capability");
    const result = object(await tools[binding.name](clone(args)), "Admitted tool result");
    if (result.tool !== binding.tool || result.ok !== true) {
      const failure = new Error(result.error?.message ?? (role + " did not return a successful admitted result"));
      failure.result = result;
      throw failure;
    }
    const body = object(result.body, "Admitted tool body");
    object(body.evidence, "Windows desktop evidence");
    return body;
  };
  let running = false;
  const serial = async operation => {
    if (running) throw new Error("Finish the current desktop call before issuing another");
    running = true;
    try { return await operation(); }
    finally { running = false; }
  };
  const bytesOf = media => {
    const encoded = media.payload_base64;
    if (media.artifact?.label !== "screen.captured" || media.mime_type !== "image/png" ||
        !id(encoded) || encoded.length % 4 !== 0 || encoded.length > Math.ceil(5 * 1024 * 1024 / 3) * 4) {
      throw new Error("The window capture has no bounded PNG carrier");
    }
    const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
    const length = encoded.length / 4 * 3 - padding;
    if (length < 1 || length > 5 * 1024 * 1024) throw new Error("Window image size is out of bounds");
    const bytes = new Uint8Array(length);
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let pending = 0, bits = 0, offset = 0;
    for (let i = 0; i < encoded.length - padding; i++) {
      const digit = alphabet.indexOf(encoded[i]);
      if (digit < 0) throw new Error("Invalid window image encoding");
      pending = (pending << 6) | digit;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        bytes[offset++] = pending >> bits;
        pending &= (1 << bits) - 1;
      }
    }
    if (offset !== length || pending !== 0) throw new Error("Noncanonical window image encoding");
    return bytes;
  };
  const plainText = (value, empty = false) => {
    if (typeof value !== "string" || (!empty && !value.length)) throw new TypeError("Expected plain text");
    let bytes = 0;
    for (const point of value) {
      const code = point.codePointAt(0);
      if ((code < 32 && ![9, 10, 13].includes(code)) || code === 127 || (code >= 0xd800 && code <= 0xdfff)) {
        throw new Error("Invalid Unicode text or control character");
      }
      bytes += code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4;
      if (bytes > 4096) throw new Error("Windows text input is limited to 4096 UTF-8 bytes");
    }
    return value;
  };
  const api = Object.create(null);
  let inventory, control, current;
  const apps = async () => {
    inventory = undefined;
    const { evidence } = await call("apps", {});
    if (!Array.isArray(evidence.apps)) throw new Error("Missing Windows application inventory");
    const apps = [], windows = [], ids = new Set(), handles = new Set();
    for (const app of evidence.apps) {
      if (!hex(app.app_id, 64) || ids.has(app.app_id) || !id(app.name)
          || typeof app.can_launch !== "boolean" || !Array.isArray(app.windows)) {
        throw new Error("Invalid or ambiguous Windows application inventory");
      }
      ids.add(app.app_id);
      const entries = app.windows.map(win => {
        if (!positive(win.window_id) || handles.has(win.window_id) || typeof win.title !== "string") {
          throw new Error("Invalid or ambiguous Windows window ID");
        }
        handles.add(win.window_id);
        return { id: win.window_id, title: win.title, app: app.app_id, displayName: app.name };
      });
      windows.push(...entries);
      apps.push({ id: app.app_id, displayName: app.name, canLaunch: app.can_launch, windows: entries });
    }
    inventory = { apps, windows };
    return inventory;
  };
  const status = async (role, args) => {
    const { evidence } = await call(role, args);
    if (typeof evidence.enabled !== "boolean" || !["available", "held", "stopped", "busy"].includes(evidence.control)
        || !hex(evidence.host_generation, 32) || !uint(evidence.control_generation)) {
      throw new Error("Invalid Windows control status");
    }
    if (control && (control.host_generation !== evidence.host_generation ||
        control.control_generation !== evidence.control_generation || evidence.control !== "held" || !evidence.enabled)) {
      control = current = undefined;
    }
    return evidence;
  };
  if (bindings.status) api.getState = (opts = {}) => serial(async () => {
    const emit = options(opts);
    const state = await status("status", {});
    return output(clone(state), emit);
  });
  if (bindings.apps) {
    api.listApps = (opts = {}) => serial(async () => {
      const emit = options(opts);
      return output(clone((await apps()).apps), emit);
    });
    api.listWindows = (opts = {}) => serial(async () => {
      const emit = options(opts);
      return output(clone((await apps()).windows), emit);
    });
  }
  if (bindings.control) api.control = mode => serial(async () => {
    if (!["acquire", "release"].includes(mode)) throw new TypeError("Use acquire or release");
    control = current = undefined;
    const response = await status("control", { mode });
    if (mode === "acquire" && response.enabled && response.control === "held") control = clone(response);
    return response;
  });
  if (bindings.cancel) api.cancel = () => serial(async () => {
    control = current = undefined;
    return (await call("cancel", {})).evidence;
  });
  const computer = { target: "windows" };
  if (bindings.control && bindings.app_launch && bindings.apps) computer.launch_app = input => serial(async () => {
    const { app } = exact(input, ["app"], "launch_app");
    if (!control) throw new Error("Acquire control before launching a Windows application");
    if (!inventory?.apps.some(entry => entry.id === app && entry.canLaunch)) {
      throw new Error("Use a launchable application ID from listApps()");
    }
    inventory = current = undefined;
    return (await call("app_launch", { app_id: app })).evidence;
  });
  api.computer = Object.freeze(computer);
  const bindApp = async (input, opts) => {
    const { screenshot = false, ...presentation } = exact(opts, ["emit", "screenshot"], "getApp options");
    if (typeof screenshot !== "boolean") throw new TypeError("screenshot must be boolean");
    const emit = options(presentation);
    const { windowId } = exact(input, ["windowId"], "getApp");
    if (!positive(windowId)) throw new TypeError("Use an exact positive windowId");
    const win = inventory?.windows.find(entry => entry.id === windowId);
    if (!win) throw new Error("Select an exact windowId from listWindows() or listApps()");
    const target = { app_id: win.app, window_id: windowId };
    let identity, last;
    const refresh = async (capture, showText, showImage) => {
      if (!control) throw new Error("Acquire control before observing a Windows application");
      current = undefined;
      const body = await call("app_state", { app: target, include_screenshots: capture });
      const state = body.evidence;
      if (state.app_id !== target.app_id || state.window_id !== windowId || !hex(state.app?.host_generation, 32)
          || !hex(state.app.app_instance_id, 32) || !hex(state.observation_id, 32)
          || !/^sha256:[0-9a-f]{64}$/.test(state.grant_request_id) || !positive(state.revision)
          || !uint(state.control_generation) || !Array.isArray(state.elements)) {
        throw new Error("Windows observation does not identify the selected window");
      }
      if (identity && (identity.host_generation !== state.app.host_generation ||
          identity.app_instance_id !== state.app.app_instance_id)) {
        throw new Error("Window instance changed. Select a window again from a fresh inventory");
      }
      const indices = new Set();
      for (const node of state.elements) {
        if (!uint(node.index) || node.index > 65535 || indices.has(node.index) || !Array.isArray(node.actions)
            || typeof node.enabled !== "boolean" || typeof node.role !== "string" || typeof node.label !== "string") {
          throw new Error("Windows observation has an invalid or duplicate element index");
        }
        indices.add(node.index);
      }
      const media = body.media ?? [];
      if (!Array.isArray(media) || media.length !== (capture ? 1 : 0)
          || (capture && (!hex(state.screenshot_id, 32) || !positive(state.width) || !positive(state.height)))) {
        throw new Error("The requested observation and the returned screenshot do not agree");
      }
      const screenshot = capture ? bytesOf(media[0]) : undefined;
      const rendered = renderWindow(state);
      identity = clone(state.app);
      last = current = { state: clone(state), capture };
      if (showText) text(rendered);
      if (showImage && capture) {
        text({ windowId, screenshotId: state.screenshot_id, width: state.width, height: state.height });
        image("data:" + media[0].mime_type + ";base64," + media[0].payload_base64);
      }
      return capture ? { state: rendered, screenshot } : { state: rendered };
    };
    const node = (index, action) => {
      const element = last.state.elements.find(item => item.index === index);
      if (!element || element.enabled === false || (action && !element.actions.includes(action))) {
        throw new Error("Use an enabled element and an action it offers in the latest observation");
      }
      return { element_index: index };
    };
    const point = (value, screenshotId) => {
      const { state, capture } = last;
      if (!capture || (screenshotId !== undefined && screenshotId !== state.screenshot_id)) {
        throw new Error("Use a current screenshot of this window for coordinate input");
      }
      if (!Array.isArray(value) || value.length !== 2 || !uint(value[0]) || !uint(value[1])
          || value[0] >= state.width || value[1] >= state.height) {
        throw new Error("Expected [x,y] inside the original window screenshot");
      }
      return { x: value[0], y: value[1], screenshot_id: state.screenshot_id };
    };
    const act = (role, fields) => serial(async () => {
      const state = last.state;
      if (!control || control.host_generation !== state.app.host_generation ||
          control.control_generation !== state.control_generation) {
        throw new Error("Acquire control and observe the selected window again before input");
      }
      if (current !== last) throw new Error("Obtain fresh window state before another action");
      current = undefined;
      const body = await call(role, {
        grant_request_id: state.grant_request_id, app: state.app, window_id: state.window_id,
        observation_id: state.observation_id, revision: state.revision,
        control_generation: state.control_generation, ...fields,
      });
      return body.evidence;
    });
    const app = Object.create(null);
    Object.defineProperty(app, "state", { enumerable: true, get: () => clone(last.state) });
    app.getAXState = (opts = {}) => serial(async () => (await refresh(false, options(opts), false)).state);
    app.getScreenshot = (opts = {}) => serial(async () => (await refresh(true, false, options(opts))).screenshot);
    app.getAXStateAndScreenshot = (opts = {}) => serial(async () => {
      const emit = options(opts);
      return refresh(true, emit, emit);
    });
    if (bindings.app_click) app.click = async (target, opts = {}) => {
      exact(opts, ["mouseButton", "clickCount", "screenshotId"], "click");
      const { mouseButton = "left", clickCount = 1, screenshotId } = opts;
      if (!Array.isArray(target) && screenshotId !== undefined) throw new Error("An element click takes no screenshotId");
      const selected = Array.isArray(target) ? point(target, screenshotId) : node(target);
      return act("app_click", { ...selected, button: mouseButton, count: clickCount });
    };
    if (bindings.app_drag) app.drag = async (from, to, opts = {}) => {
      exact(opts, ["screenshotId", "durationMs", "mouseButton", "modifiers"], "drag");
      const start = point(from, opts.screenshotId), end = point(to, opts.screenshotId);
      return act("app_drag", { screenshot_id: start.screenshot_id, from_x: start.x, from_y: start.y,
        to_x: end.x, to_y: end.y, duration_ms: opts.durationMs, button: opts.mouseButton, modifier: opts.modifiers });
    };
    if (bindings.app_scroll) app.scroll = async (target, direction, opts = {}) => {
      exact(opts, ["screenshotId", "amount", "by"], "scroll");
      return act("app_scroll", { ...point(target, opts.screenshotId), direction, amount: opts.amount, by: opts.by });
    };
    if (bindings.app_key || bindings.app_hotkey) app.pressKey = async (key, opts = {}) => {
      exact(opts, [], "pressKey");
      if (!id(key)) throw new TypeError("Expected a key name or chord");
      const keys = key.toLowerCase().split("+");
      return keys.length === 1 ? act("app_key", { key: keys[0] }) : act("app_hotkey", { keys });
    };
    if (bindings.app_type) app.typeText = async (value, index) => {
      if (index !== undefined) throw new Error("Windows typeText uses the current focus");
      return act("app_type", { text: plainText(value) });
    };
    if (bindings.app_paste) app.paste = async (value, opts = {}) => {
      exact(opts, ["format"], "paste");
      if (opts.format !== undefined && opts.format !== "text") throw new Error("Windows accepts plain text only");
      return act("app_paste", { text: plainText(value) });
    };
    if (bindings.app_set_value) app.setValue = async (index, value) =>
      act("app_set_value", { ...node(index, "set_value"), value: plainText(value, true) });
    if (bindings.app_secondary_action) app.performSecondaryAction = async (index, action) => {
      if (action !== "expand") throw new Error("Only observed expand actions are available");
      return act("app_secondary_action", { ...node(index, action), action });
    };
    await refresh(screenshot, emit, emit);
    return Object.freeze(app);
  };
  if (bindings.control && bindings.apps && bindings.app_state) api.getApp = (input, opts = {}) => serial(() => bindApp(input, opts));
  api.documentation = () => {
    const signatures = {}, app = {};
    if (api.getState) signatures.getState = "await cua.getState() displays and returns enabled, control and host status.";
    if (api.listApps) signatures.listApps = "await cua.listApps() displays and returns apps with id, displayName, canLaunch and windows.";
    if (api.listWindows) signatures.listWindows = "await cua.listWindows() displays and returns open windows with id, title, app and displayName.";
    if (computer.launch_app) signatures.launch_app = "await cua.computer.launch_app({app: id}) requests launch of one launchable inventory ID without arguments. Refresh the inventory afterwards.";
    if (api.control) signatures.control = "Use text(await cua.control('acquire')) before launching or observing an app. Check for control 'held'. Use await cua.control('release') when finished.";
    if (api.cancel) signatures.cancel = "await cua.cancel() stops input until the operator resumes it.";
    if (api.getApp) {
      signatures.getApp = "const app = await cua.getApp({windowId: id}) requests app permission and displays that window's observed elements. Choose by title from the latest inventory. Pass {screenshot:true} as a second argument to include a screenshot, including when accessibility is unavailable.";
      app.getAXState = "await app.getAXState() refreshes elements and clears screenshot coordinates. app.state returns the last observation without refreshing.";
      app.getScreenshot = "await app.getScreenshot() displays the selected window and its screenshotId. Returns original image bytes.";
      app.getAXStateAndScreenshot = "await app.getAXStateAndScreenshot() refreshes and displays both, returns {state,screenshot}.";
      if (bindings.app_click) app.click = "await app.click(elementIndex | [x,y], {mouseButton?,clickCount?,screenshotId?}) uses left, right or middle and 1 to 3 clicks. No screenshotId for elements.";
      if (bindings.app_drag) app.drag = "await app.drag([x,y], [x,y], {screenshotId?,durationMs?,mouseButton?,modifiers?}) uses one screenshot. Duration is 1 to 2000 ms. Modifiers are ctrl, alt or shift.";
      if (bindings.app_scroll) app.scroll = "await app.scroll([x,y], direction, {by?,amount?,screenshotId?}) uses up, down, left or right and 1 to 50 units of line or page.";
      if (bindings.app_key || bindings.app_hotkey) app.pressKey = "await app.pressKey(key) accepts " +
        [bindings.app_key && "one key such as Enter, Tab or a letter", bindings.app_hotkey && "an app shortcut such as ctrl+f"].filter(Boolean).join(" or ") +
        ". System and clipboard shortcuts are unavailable.";
      if (bindings.app_type) app.typeText = "await app.typeText(text) enters text at current focus.";
      if (bindings.app_paste) app.paste = "await app.paste(text, {format:'text'}) inserts plain text without using the clipboard.";
      if (bindings.app_set_value) app.setValue = "await app.setValue(index, value) replaces text on an element with set_value.";
      if (bindings.app_secondary_action) app.performSecondaryAction = "await app.performSecondaryAction(index, 'expand') expands an element offering expand.";
    }
    return {
      target: "windows", signatures, app,
      availability: "Check enabled and control first. If disabled, the operator can enable Computer Use in Settings. If stopped or busy, wait for the operator. Control is separate from app permission. Approval can yield the cell. Continue it with the advertised Wait method.",
      observations: "Inventory and observation calls display by default. Pass {emit:false} to suppress output. Use a fresh screenshot before pixel input. Coordinates are integer pixels inside this window. An optional screenshotId must match that exact image.",
      input: "Input activates the selected window. Each attempt consumes its observation. Read fresh state before the next action and verify the requested effect. Text is limited to 4096 UTF-8 bytes. Use only the methods listed for this binding.",
    };
  };
  return Object.freeze(api);
}

module.exports = { createWindowsCua };
