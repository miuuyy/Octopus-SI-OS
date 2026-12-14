const assert = require("node:assert/strict");
const { test } = require("node:test");
const path = require("node:path");
const { JSDOM } = require("jsdom");
const { buildSync } = require("esbuild");

const rendererSource = buildSync({
  stdin: {
    contents: [
      'export * from "./appearance";',
      'export * from "./shell/shellMetrics";',
      'export * from "./keyboardShortcuts";',
      'export * from "./clientNotifications";',
      'export * from "./components/settings/settingsCatalog";',
      'export * from "./components/shell/windowsComputerUseState";',
      'export { executionContextTaskCapabilities } from "./components/chat/chatWorkspaceCapabilities";',
      'export { projectChatExecutionContexts } from "./chatRuns";',
      'export { operatorPermissionAnswer } from "./components/chat/operator-permissions";',
      'export * from "./onboarding/workspaceSetup";',
    ].join("\n"),
    resolveDir: path.resolve(__dirname, "../src"),
  },
  bundle: true, write: false, platform: "node", format: "cjs", packages: "external", define: { "import.meta.env.DEV": "false" },
}).outputFiles[0].text;

function contracts(platform = "win32") {
  const module = { exports: {} };
  Function("module", "require", "window", rendererSource)(module, require, { octopusTransport: { platform } });
  return module.exports;
}

function renderer(t, transport = {}) {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://example.invalid/" });
  t.after(() => dom.window.close());
  const { window } = dom;
  const media = new Set();
  const requests = [];
  window.matchMedia = query => ({ matches: media.has(query), addEventListener() {} });
  window.octopusTransport = { platform: "win32", windowsTitlebarOverlay: true, setWindowAppearance: request => requests.push(request), ...transport };
  const module = { exports: {} };
  const globals = { module, require, window, document: window.document, navigator: window.navigator, HTMLElement: window.HTMLElement,
    getComputedStyle: window.getComputedStyle.bind(window), CustomEvent: window.CustomEvent };
  Function(...Object.keys(globals), rendererSource)(...Object.values(globals));
  return { api: module.exports, window, media, requests };
}

test("Windows appearance tracks native chrome and honors transparency and motion settings", t => {
  const { api, window, requests, media } = renderer(t);
  const root = window.document.documentElement;
  const settings = { ...api.defaultAppearance, themeMode: "light", lightTranslucentSidebar: true, motionMode: "system" };
  api.applyAppearance(settings);
  assert.equal(root.dataset.octopusOs, "win32");
  assert.equal(root.dataset.octopusWindowChrome, "overlay");
  assert.match(root.style.getPropertyValue("--font-ui"), /Segoe UI/);
  assert.equal(requests.at(-1).translucent, true);
  for (const feature of ["(forced-colors: active)", "(prefers-reduced-transparency: reduce)"]) {
    media.clear();
    media.add(feature);
    media.add("(prefers-reduced-motion: reduce)");
    api.applyAppearance(settings);
    assert.equal(requests.at(-1).translucent, false);
    assert.ok(root.classList.contains("reduce-motion"));
    assert.equal(settings.lightTranslucentSidebar, true);
  }
});

test("Windows computer use settings expose Live app permissions separately from browser permissions", () => {
  const api = contracts();
  assert.ok(api.availableSettingsSections("live").some(section => section.id === "computer-use"));
  assert.deepEqual(api.searchSettings("Computer use", "live").map(entry => entry.destination.id), ["computer-use.setup", "access.application-permissions"]);
  assert.deepEqual(api.searchSettings("Saved browser permissions", "live").map(entry => entry.destination.id), ["access.browser-permissions"]);
  for (const profile of ["lab", "watch"]) {
    assert.deepEqual(api.searchSettings("Computer use", profile), []);
    assert.ok(!api.availableSettingsSections(profile).some(section => section.id === "computer-use"));
  }
  assert.deepEqual(api.searchSettings("Touch ID", "live"), []);
  assert.deepEqual(api.searchSettings("screen recording", "live"), []);
  assert.equal(contracts("darwin").searchSettings("screen recording", "live")[0].destination.id, "computer-use.setup");
});

test("Windows titlebar keeps caption drag space and all action groups at 480 DIP and up to 250% zoom", t => {
  const { api } = renderer(t);
  for (const zoom of [1, 1.25, 1.5, 2, 2.5]) {
    for (const overlay of [138 / zoom, 138]) {
      for (const controls of [184, 256, 310]) {
        for (const tray of [102, 134]) {
          const viewportWidth = 480 / zoom, captionWidth = viewportWidth - overlay;
          const widths = { controls, tray, navigation: 158, actions: 122, viewportWidth, captionWidth, fullScreen: false };
          const { strip, lowerControls, stripLeft } = api.windowsTitlebarLayout(widths);
          assert.ok(captionWidth - (lowerControls ? 0 : controls) >= 42);
          if (strip) {
            assert.ok(viewportWidth - stripLeft - 6 - 2 * 28 >= 28, "two paging buttons and at least one whole action");
          } else assert.ok(widths.navigation + widths.actions + tray + 20 <= viewportWidth);
          const fullscreen = api.windowsTitlebarLayout({ ...widths, controls: 46, fullScreen: true, captionWidth: viewportWidth });
          assert.equal(fullscreen.lowerControls, false);
          if (fullscreen.strip) assert.equal(fullscreen.stripLeft, 46);
        }
      }
    }
  }
  const regular = { viewportWidth: 760, captionWidth: 622, controls: 310, tray: 134, navigation: 380, actions: 122, fullScreen: false };
  assert.equal(api.windowsTitlebarLayout(regular).strip, false);
  assert.equal(api.windowsTitlebarLayout(regular).lowerControls, false);
  assert.equal(api.formatWindowsMenuShortcut("CommandOrControl+PageDown"), "Ctrl+PageDown");
  assert.equal(api.formatWindowsMenuShortcut("Alt+Right"), "Alt+→");
  assert.equal(api.formatWindowsMenuShortcut("Ctrl+Plus"), "Ctrl+Shift+=");
  assert.ok(api.keyboardShortcutReservedReason("Alt+KeyV"));
});

test("Windows keys preserve typing and traverse only visible panes, restoring the prior input", t => {
  const { window, api } = renderer(t);
  const key = (code, modifiers) => new window.KeyboardEvent("keydown", { code, ...modifiers });
  const resolve = event => api.keyboardCommandForEvent(event, api.defaultKeyboardShortcuts);
  assert.equal(resolve(key("ArrowLeft", { altKey: true })), "navigate_back");
  assert.equal(resolve(key("PageDown", { ctrlKey: true })), "next_surface");
  assert.equal(resolve(key("KeyV", { ctrlKey: true, shiftKey: true })), null);
  assert.equal(resolve(key("KeyN", { ctrlKey: true, isComposing: true })), null);
  assert.equal(api.keyboardShortcutOwner("Mod+Shift+KeyD", api.defaultKeyboardShortcuts), "start_dictation");
  assert.ok(api.keyboardShortcutReservedReason("Alt+F4"));
  assert.equal(api.formatKeyboardShortcut("Mod+Shift+Enter"), "Ctrl+Shift+Enter");
  const page = window.document;
  page.body.innerHTML = '<div class="app-shell"><header class="app-titlebar"><button id="menu"></button></header>'
    + '<aside class="app-shell-sidebar-slot" inert><button></button></aside>'
    + '<section class="workspace-pane"><button></button><input id="draft"></section></div>';
  window.HTMLElement.prototype.getClientRects = () => [{}];
  page.getElementById("draft").focus();
  assert.ok(api.cycleWindowsPaneFocus(true));
  assert.equal(page.activeElement.id, "menu");
  assert.ok(api.cycleWindowsPaneFocus(false));
  assert.equal(page.activeElement.id, "draft");
});

test("the Windows client publishes an Inbox activation only when its own native toast is clicked", async t => {
  const sent = [], selected = [];
  const { api, window } = renderer(t, { canShowWindowsNotifications: true, showWindowsNotification: async request => {
    sent.push(request);
    return sent.length === 2;
  } });
  window.addEventListener(api.CLIENT_NOTIFICATION_ACTIVATE_EVENT, event => selected.push(event.detail));
  const notification = { title: "Ready", body: "Task", sound: "silent", key: "first", target: { kind: "mark", movementId: "1" } };
  window.document.hasFocus = () => true;
  assert.equal(api.notifyClientEvent(notification), false);
  window.document.hasFocus = () => false;
  assert.equal(api.notifyClientEvent(notification), true);
  assert.equal(api.notifyClientEvent(notification), false);
  await Promise.resolve();
  assert.deepEqual(selected, []);
  api.notifyClientEvent({ ...notification, key: "second" });
  await Promise.resolve();
  assert.deepEqual(sent[1], { title: "Ready", body: "Task", silent: true });
  assert.deepEqual(selected, [notification.target]);
});

test("Windows Home setup distinguishes physical working folders from explicit whole-host access", t => {
  const { api } = renderer(t);
  const draft = { ...api.createWorkspaceSetupDraft("work"), providerModel: "model" };
  const worker = { worker_interface_id: "worker", context_artifact_bindings: [], selected_worker_environment_kinds: [] };
  const compile = (root, host = "/") => api.compileWorkspaceInitializeRequest(draft, { ...worker, task: worker, provider_interface_id: "provider",
    project_defaults: [], door_host_slots: { door: { workspace_root: root, host_filesystem_root: host } } });
  for (const root of ["D:\\", "D:/Projects", "C:\\Users\\Иван\\My project"]) {
    const slots = compile(root).home.doorHostSlots;
    assert.deepEqual(slots.door, { workspace_root: root, host_filesystem_root: "/" });
    assert.equal(api.windowsSetupHasFullAccess({ door_host_slots: slots }), true);
  }
  for (const root of ["/", "D:Projects", "\\\\server\\share", "\\\\?\\C:\\Users", "/Users"]) assert.throws(() => compile(root), /absolute path/);
  const restricted = compile("C:\\My project", "D:\\").home.doorHostSlots;
  assert.equal(api.windowsSetupHasFullAccess({ door_host_slots: restricted }), false);
  assert.equal(api.windowsSetupHasFullAccess(null), false);
});

test("Windows computer use requests follow Live state, ignore late replies and keep Stop available", async () => {
  const { windowsComputerUseController, computerUseActivities } = contracts();
  const owner = { runId: "run.1", workerEnvironmentId: "room.1" };
  const saved = [{ appId: "a".repeat(64), name: "Editor", path: "C:\\Editor.exe", permissions: ["launch", "window"] }];
  const off = { enabled: false, saved, owner: null, pending: null, active: null, error: null };
  const on = { ...off, enabled: true };
  const active = { ...on, owner, active: { ...owner, ...saved[0], windowId: 47, title: "Draft" } };
  let changed;
  const requests = [];
  const controller = windowsComputerUseController({
    onWindowsComputerUseChanged: listener => { changed = listener; return () => { changed = null; }; },
    windowsComputerUse: request => new Promise((resolve, reject) => requests.push({ request, resolve, reject })),
  });
  const disconnect = controller.connect();
  assert.deepEqual(requests.map(item => item.request), [{ operation: "status" }]);
  changed(on);
  requests[0].resolve(off);
  await Promise.resolve();
  assert.equal(controller.read().status, on);
  changed({ ...on, owner });
  assert.equal(computerUseActivities(controller.read().status)[0].runId, owner.runId);
  changed({ ...on, pending: { ...owner, name: "Editor" } });
  assert.match(computerUseActivities(controller.read().status)[0].label, /Editor/);
  changed({ ...active, pending: { runId: "run.2", workerEnvironmentId: "room.2", name: "Notes" } });
  assert.deepEqual(computerUseActivities(controller.read().status).map(item => item.runId), ["run.1", "run.2"]);
  changed(active);
  assert.match(computerUseActivities(controller.read().status)[0].label, /Using Editor.*Draft/);
  const disabling = controller.send({ operation: "disable" });
  const stop = controller.send({ operation: "stop" });
  assert.deepEqual(requests.slice(1).map(item => item.request), [{ operation: "disable" }, { operation: "stop" }]);
  requests[2].reject(new Error("Stop failed"));
  await stop;
  assert.equal(controller.read().status, active);
  assert.match(controller.read().error, /Stop failed/);
  const retry = controller.send({ operation: "stop" });
  changed(off);
  requests[3].resolve(off);
  requests[1].resolve(active);
  await Promise.all([retry, disabling]);
  assert.equal(controller.read().status, off);
  assert.deepEqual(computerUseActivities(controller.read().status), []);
  assert.equal(controller.read().status.saved, saved);
  const revoke = controller.send({ operation: "revoke", appId: saved[0].appId });
  assert.deepEqual(requests[4].request, { operation: "revoke", appId: saved[0].appId });
  requests[4].resolve({ ...off, saved: [] });
  await revoke;
  assert.deepEqual(controller.read().status.saved, []);
  const enable = controller.send({ operation: "enable" });
  assert.deepEqual(requests[5].request, { operation: "enable" });
  requests[5].resolve({ ...on, saved: [] });
  await enable;
  assert.equal(controller.read().status.enabled, true);
  disconnect();
  assert.equal(changed, null);
});

test("Windows computer use remains unavailable without the driver and never invents an approval choice", async () => {
  const { windowsComputerUseController, operatorPermissionAnswer } = contracts();
  const controller = windowsComputerUseController({
    onWindowsComputerUseChanged: () => () => {},
    windowsComputerUse: async () => { throw new Error("Install the Computer Use driver in Drivers."); },
  });
  await controller.send({ operation: "status" });
  assert.equal(controller.read().status, null);
  assert.match(controller.read().error, /Drivers/);
  const client = "world_operator_chat";
  const offer = { client_interface: client, offered_choices: [{ decision: "accept", persistence: "session" }, { decision: "decline", persistence: "once" }] };
  const data = { kind: "application", detail: { permission_offer: offer } };
  const accept = { decision: "accept", selected_persistence: "session" };
  assert.deepEqual(operatorPermissionAnswer(data, accept, client), accept);
  const always = { ...accept, selected_persistence: "always" };
  assert.throws(() => operatorPermissionAnswer(data, always, client), /offered choices/);
  offer.offered_choices.push({ decision: "accept", persistence: "always" });
  assert.deepEqual(operatorPermissionAnswer(data, always, client), always);
  assert.throws(() => operatorPermissionAnswer(data, always, "other"), /identity/);
});

test("Windows computer use keeps unconfirmed stops and revocations visible", async () => {
  const { windowsComputerUseController } = contracts();
  const owner = { runId: "run.1", workerEnvironmentId: "room.1" };
  const app = { appId: "a".repeat(64), name: "Editor", path: "C:\\Editor.exe", permissions: ["window"] };
  const unchanged = { enabled: true, owner, active: null, pending: null, saved: [app], error: null };
  const controller = windowsComputerUseController({
    onWindowsComputerUseChanged: () => () => {},
    windowsComputerUse: async () => unchanged,
  });
  await controller.send({ operation: "revoke", appId: app.appId });
  assert.match(controller.read().error, /permissions/);
  assert.deepEqual(controller.read().status.saved, [app]);
  await controller.send({ operation: "stop" });
  assert.match(controller.read().error, /Stop/);
  assert.equal(controller.read().status.owner, owner);
});

test("Windows computer use projects only the bound desktop status with no HTTP viewer or native preview", async () => {
  const { workerEnvironmentsProjection } = require("../electron/projection/workerEnvironments.cjs");
  const { projectedWorkerEnvironmentSurfaces } = workerEnvironmentsProjection({});
  const input = {
    formation: { worker_environment_id: "desktop.1", worker_environment_kind: "desktop_session" },
    kindCapabilities: ["desktop_session"], lifecycle: "active", openedAtMovementSeq: 3, lastActivityMovementSeq: 7,
    liveState: { viewer: { protocol: "desktop_session.windows.v1" }, status: "ready", detail: "Ready" },
  };
  const desktop = (await projectedWorkerEnvironmentSurfaces(input)).find(surface => surface.kind === "desktop");
  assert.equal(desktop.id, "desktop.1:desktop");
  assert.equal(desktop.protocol, input.liveState.viewer.protocol);
  assert.equal(desktop.read_only, false);
  assert.equal(desktop.viewer_url, undefined);
  assert.equal(desktop.data.native_presentations, undefined);
  const released = await projectedWorkerEnvironmentSurfaces({ ...input, lifecycle: "released" });
  assert.equal(released.find(surface => surface.kind === "desktop").read_only, true);
  const unrelated = await projectedWorkerEnvironmentSurfaces({ ...input, formation: { ...input.formation, worker_environment_kind: "process_session" } });
  assert.ok(!unrelated.some(surface => surface.kind === "desktop"));
});

test("Windows computer use and browser task toggles narrow both tool routes and their declared context preludes", () => {
  const { operatorChatContextProjection } = require("../electron/projection/operatorChatContext.cjs");
  const { projectChatExecutionContexts, executionContextTaskCapabilities } = contracts();
  const recipe = require("../../registry/interface/system_code_mode/interface.json");
  const cua = require("../../registry/artifact/artifact-code-mode-cua-prelude/artifact.json");
  const browser = require("../../registry/artifact/artifact-code-mode-browser-prelude/artifact.json");
  const ee = "project", worker = "worker";
  const bindings = [
    { name: "code_mode", tool: "code_mode.run", interface: recipe.id },
    { name: "desktop_session", ...cua.tool_roles.status },
    { name: "browser_session", ...browser.tool_roles.back },
  ];
  const drivers = bindings.map(item => ({
    name: item.name, project_states: [{ ee_id: ee, policy_allowed: true }],
    tool_bindings: [{ tool_id: item.tool, interface_id: item.interface }],
  }));
  const profile = {
    ee_id: ee, worker_choice_interface: worker, selected_worker_environment_kinds: drivers.map(driver => driver.name),
    context_artifact_bindings: [{ id: "other" }, { id: cua.id }, { id: browser.id }],
    selected_tools: bindings.map(({ name, ...tool }) => ({ ...tool, worker_environment_kind: name })),
  };
  const { operatorChatContextRows } = operatorChatContextProjection({
    operatorOsScope: () => ({ task_authoring_profiles: [profile] }),
    operatorOsApplications: () => ({ applications: [] }), operatorOsDrivers: () => ({ drivers }),
  });
  const ceiling = { interfaces: bindings.map(item => item.interface), tools: bindings.map(item => item.tool), wek: profile.selected_worker_environment_kinds };
  const contexts = operatorChatContextRows({
    descriptors: { artifact: [cua, browser], interface: [recipe, { id: worker, role: "worker", interface_type: "system", worker_policy: { ceiling } }] },
    eeInstances: [{ ee_id: ee }], eePolicyProjection: { environments: [{ ee_id: ee, formed_envelope: {}, workers: [{ worker_interface_id: worker }] }] },
    ledgerMemo: new Map(), structureMemo: new Map(), ledgerRows: [],
  });
  assert.doesNotMatch(JSON.stringify(contexts), /module_source/);
  const projected = projectChatExecutionContexts({ contexts });
  for (let mask = 0; mask < 8; mask++) {
    const selected = bindings.filter((_, index) => mask & (1 << index));
    const names = selected.map(item => item.name);
    const formed = executionContextTaskCapabilities(projected, ee, worker, [], names);
    assert.deepEqual(formed.selectedWorkerEnvironmentKinds, [...names].sort());
    assert.deepEqual(formed.selectedTools.map(item => item.tool).sort(), selected.map(item => item.tool).sort());
    assert.deepEqual(formed.contextArtifactBindings, [
      { id: "other" }, ...(mask & 1 && mask & 2 ? [{ id: cua.id }] : []), ...(mask & 1 && mask & 4 ? [{ id: browser.id }] : []),
    ]);
  }
  assert.deepEqual(profile.context_artifact_bindings, [{ id: "other" }, { id: cua.id }, { id: browser.id }]);
});
