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
      'export * from "./onboarding/workspaceSetup";',
    ].join("\n"),
    resolveDir: path.resolve(__dirname, "../src"),
  },
  bundle: true, write: false, platform: "node", format: "cjs", packages: "external",
}).outputFiles[0].text;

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
  assert.ok(!api.availableSettingsSections("live").some(section => section.id === "computer-use"));
  assert.deepEqual(api.searchSettings("Touch ID", "live"), []);
});

test("Windows titlebar keeps caption drag space and all action groups at 480 DIP and up to 250% zoom", t => {
  const { api } = renderer(t);
  for (const zoom of [1, 1.25, 1.5, 2, 2.5]) {
    for (const overlay of [138 / zoom, 138]) {
      for (const controls of [46, 76]) {
        for (const tray of [102, 134]) {
          const viewportWidth = 480 / zoom, captionWidth = viewportWidth - overlay;
          const widths = { controls, tray, navigation: 158, actions: 122, viewportWidth, captionWidth, fullScreen: false };
          const { stacked, strip, lowerControls, stripLeft } = api.windowsTitlebarLayout(widths);
          assert.ok(stacked);
          assert.ok(captionWidth - (lowerControls ? 0 : controls) - (strip ? 0 : tray) >= 42);
          if (strip) {
            assert.ok(viewportWidth - stripLeft - 6 - 2 * 28 >= 28, "two paging buttons and at least one whole action");
            if (lowerControls) assert.ok(stripLeft >= controls);
          } else assert.ok(widths.navigation + widths.actions + 20 <= viewportWidth);
          const fullscreen = api.windowsTitlebarLayout({ ...widths, fullScreen: true, captionWidth: viewportWidth });
          assert.equal(fullscreen.stacked, false);
          if (fullscreen.strip) assert.equal(fullscreen.stripLeft, controls);
        }
      }
    }
  }
  const regular = { viewportWidth: 1100, captionWidth: 962, controls: 140, tray: 134, navigation: 380, actions: 122, fullScreen: false };
  assert.equal(api.windowsTitlebarLayout(regular).stacked, false);
  const narrow = api.windowsTitlebarLayout({ ...regular, viewportWidth: 760, captionWidth: 622 });
  assert.ok(narrow.stacked && !narrow.strip);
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
