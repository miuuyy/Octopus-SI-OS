const assert = require("node:assert/strict");
const path = require("node:path");
const { test, after } = require("node:test");
const { build } = require("esbuild");
const { JSDOM } = require("jsdom");

const dom = new JSDOM('<div id="root"></div>', { url: "http://fixture.invalid", pretendToBeVisual: true });
const w = dom.window;
for (const key of ["window", "document", "HTMLElement", "Element", "SVGElement", "Node", "Event", "CustomEvent", "MouseEvent", "KeyboardEvent", "navigator", "getComputedStyle", "localStorage"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: key === "getComputedStyle" ? w[key].bind(w) : key === "window" ? w : w[key] });
}
globalThis.requestAnimationFrame = w.requestAnimationFrame.bind(w);
globalThis.cancelAnimationFrame = w.cancelAnimationFrame.bind(w);
globalThis.ResizeObserver = w.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
globalThis.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
w.HTMLElement.prototype.scrollTo = function () {};
w.HTMLElement.prototype.scrollIntoView = function () {};
w.HTMLElement.prototype.getBoundingClientRect = function () { return { x: 600, y: 10, left: 600, top: 10, right: 632, bottom: 42, width: 32, height: 32 }; };

const React = require("react");
const { createRoot } = require("react-dom/client");
const compiled = build({
  entryPoints: [path.join(__dirname, "../src/components/ApplicationsView.tsx")],
  bundle: true, platform: "node", format: "cjs", write: false, logLevel: "silent",
  define: { "import.meta.env.DEV": "false", "import.meta.env.PROD": "true" },
  loader: { ".css": "empty", ".svg": "dataurl", ".png": "dataurl", ".webm": "dataurl", ".mp4": "dataurl" },
  external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime", "motion/react"],
}).then((result) => {
  const module = { exports: {} };
  Function("require", "module", "exports", result.outputFiles[0].text)(require, module, module.exports);
  return module.exports.ApplicationsView;
});

const container = document.getElementById("root");
const root = createRoot(container);
after(() => { root.unmount(); w.close(); });
const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate, label) {
  for (const deadline = Date.now() + 5000; !predicate(); await settle(20)) {
    if (Date.now() > deadline) assert.fail(label());
  }
}
const digest = (letter) => letter.repeat(64);
const application = (id, extra = {}) => ({
  id, name: `Application ${id}`, description: "Keeps notes", category: "connector", developer: "Octopus", version: "1.0.0", icon: "", logo: "", logo_dark: "", logo_data_url: "",
  logo_dark_data_url: "", interfaces: [], artifact_bindings: [], installed: false, materialized: true, partially_materialized: false, valid: true, missing_interface_ids: [],
  descriptor_path: "", manifest_path: "", manifest_digest: "", package_id: `package.${id}`, installed_digest: digest("b"), source_available: true, source_kind: "local",
  source_digest: digest("a"), install_packages: [], source_file_count: 1, receipt_state: "stale", receipt_digest: digest("c"), managed: true, install_block_reason: "",
  removal_allowed: false, removal_block_reason: "", connected_run_ids: [], project_states: [{ project_id: "root", ee_id: "ee.root", policy_allowed: true, connected: false }],
  ...extra,
});

test("repairing a stale or receipt-less application asks the host to repair exactly that package against its observed digests", async () => {
  const ApplicationsView = await compiled;
  const mutations = [];
  const projections = {
    "projection.operator.os.applications": { applications: [application("stale"), application("missing", { receipt_state: "missing", receipt_digest: "" })], projects: [], errors: [] },
    "projection.operator.os.local_packages": { packs: [], errors: [] },
  };
  w.octopusTransport = new Proxy({
    projectionRead: async (request) => structuredClone(projections[request.method] ?? {}),
    mutateOctopusOsWorkspace: async (request) => { mutations.push(structuredClone(request)); return { status: "complete" }; },
  }, { get: (target, name) => target[name] ?? (typeof name === "string" && name.startsWith("on") ? () => () => {} : () => new Promise(() => {})) });
  root.render(React.createElement(ApplicationsView, { accessProfile: "live", searchFocusTick: 0 }));
  const repairButton = (name) => [...container.querySelectorAll("button")].find((candidate) => {
    if (candidate.textContent !== "Repair" || candidate.disabled) return false;
    let card = candidate.parentElement;
    while (card && !card.textContent.includes("Application ")) card = card.parentElement;
    return card?.textContent.includes(name);
  });
  for (const [index, name] of ["Application stale", "Application missing"].entries()) {
    await until(() => repairButton(name), () => `${name} offers Repair: ${container.textContent.slice(0, 300)}`);
    repairButton(name).click();
    await until(() => mutations.length === index + 1, () => `${name} Repair reached the host`);
  }
  assert.deepEqual(mutations.map(({ operationId, ...request }) => request), [
    { action: "repair_package", packageIds: ["package.stale"], expectedRepairs: { "package.stale": { sourceDigest: digest("a"), installedDigest: digest("b"), receiptState: "stale", receiptDigest: digest("c") } } },
    { action: "repair_package", packageIds: ["package.missing"], expectedRepairs: { "package.missing": { sourceDigest: digest("a"), installedDigest: digest("b"), receiptState: "missing", receiptDigest: null } } },
  ]);
  assert.ok(mutations.every(({ operationId }) => /^[0-9a-f-]{36}$/.test(operationId)) && mutations[0].operationId !== mutations[1].operationId);
});

test("install review uses dialog sections and a catalogue refresh preserves the mounted page within its access profile", async () => {
  const ApplicationsView = await compiled;
  const reads = [];
  let initial = true;
  const fresh = application("fresh", {
    materialized: false, managed: false, receipt_state: "not_installed",
    install_packages: [{ id: "system", name: "System Room", installed: true, source_digest: digest("a") },
      { id: "package.fresh", name: "Application fresh", installed: false, source_digest: digest("a") }],
  });
  w.octopusTransport = new Proxy({
    projectionRead: async (request) => {
      if (request.method !== "projection.operator.os.applications") return { packs: [], errors: [] };
      if (initial) { initial = false; return { applications: [fresh], projects: [], errors: [] }; }
      return new Promise((resolve) => reads.push(resolve));
    },
    mutateOctopusOsWorkspace: async () => ({ status: "complete" }),
  }, { get: (target, name) => target[name] ?? (typeof name === "string" && name.startsWith("on") ? () => () => {} : () => new Promise(() => {})) });
  root.render(React.createElement(ApplicationsView, { key: "refresh", accessProfile: "live", searchFocusTick: 0 }));
  const install = () => [...container.querySelectorAll("button")].find((button) => button.textContent === "Install");
  const loading = () => [...container.querySelectorAll('[role="progressbar"]')].some((node) => node.getAttribute("aria-label")?.startsWith("Loading"));
  await until(install, () => "application offers Install");
  const heading = container.querySelector("h1");
  install().click();
  await until(() => document.querySelector('[role="dialog"] h2'), () => "install review is open");
  const dialog = document.querySelector('[role="dialog"]');
  assert.match(dialog.querySelector("h2").textContent, /^Install /);
  assert.match(dialog.textContent, /System Room/);
  assert.match(dialog.textContent, /Application fresh/);
  [...dialog.querySelectorAll("button")].find((button) => button.textContent === dialog.querySelector("h2").textContent).click();
  await until(() => reads.length === 1, () => "installation reload started");
  assert.equal(container.querySelector("h1"), heading);
  assert.equal(container.querySelector(".surface-content-loading-state"), null);
  assert.equal([...container.querySelectorAll("button")].some((button) => button.textContent === "Install" && !button.disabled), false, "no Install is offered before the post-install read lands");
  assert.ok(loading(), "the card reads Loading until the post-install read lands");
  reads[0]({ applications: [{ ...fresh, installed: true }], projects: [], errors: [] });
  await settle();
  assert.equal(container.querySelector("h1"), heading);
  assert.equal(loading(), false, "Loading clears once the read reports the application installed");
  root.render(React.createElement(ApplicationsView, { key: "refresh", accessProfile: "lab", searchFocusTick: 0 }));
  await until(() => reads.length === 2, () => "new profile read started");
  assert.ok(container.querySelector(".surface-content-loading-state"));
  assert.doesNotMatch(container.textContent, /Application fresh/);
  reads[1]({ applications: [], projects: [], errors: [] });
  await settle();
  assert.equal(container.querySelector(".surface-content-loading-state"), null);
});

test("channel details show the verified account and receiving tasks separately from tools and defaults", async () => {
  const ApplicationsView = await compiled;
  const calls = [];
  const channel = application("channel", {
    category: "plugin", installed: true, receives_events: true, has_task_tools: true, requires_connection: true,
    connected_run_ids: ["tools-only"], receiving_run_ids: ["receiving", "blocked"], partially_connected_run_ids: ["receiving"],
    message_routes: [
      { run_id: "receiving", ee_id: "ee.root", status: "configured" },
      { run_id: "blocked", ee_id: "ee.root", status: "project_blocked" },
      { run_id: "archived", ee_id: "ee.root", status: "archived" },
    ],
    connection_interfaces: ["world_channel"],
    project_states: [{ ee_id: "ee.root", ceiling_allowed: true, policy_allowed: true, selected_by_default: true }],
  });
  w.octopusTransport = new Proxy({
    projectionRead: async ({ method }) => method === "projection.operator.os.applications"
      ? { applications: [channel], projects: [], root_ee_id: "ee.root", errors: [] }
      : { packs: [], errors: [] },
    applicationConnectionProbe: async () => ({ interfaces: [{
      interfaceId: "world_channel", state: { state: "connected", account: { label: "@notices", detail: "Allowed members in Demo workspace" } },
    }] }),
    mutateOctopusOsWorkspace: async (request) => { calls.push(["mutate", request]); return { status: "complete" }; },
  }, { get: (target, name) => target[name] ?? (typeof name === "string" && name.startsWith("on") ? () => () => {} : () => new Promise(() => {})) });
  root.render(React.createElement(ApplicationsView, {
    key: "channel", accessProfile: "live", searchFocusTick: 0,
    runs: [
      { runId: "receiving", title: "Support inbox", clientSurfaceRole: "task", eeId: "ee.root" },
      { runId: "tools-only", title: "Ops actions", clientSurfaceRole: "task", eeId: "ee.root" },
      { runId: "blocked", title: "Project feed", clientSurfaceRole: "task", eeId: "ee.root" },
      { runId: "archived", title: "Retired feed", clientSurfaceRole: "task", eeId: "ee.root", archived: true },
    ],
    onOpenRun: (...args) => calls.push(["open", ...args]),
    onUseApplication: (...args) => calls.push(["use", ...args]),
    taskTargets: () => ({ destinations: [{ agentId: "agent", agentName: "Ops", projectEeId: "ee.root", projectName: "Home" }] }),
  }));
  await until(() => container.querySelector('[data-application-open]'), () => "channel is shown in the catalog");
  assert.ok([...container.querySelectorAll("h2")].some((heading) => heading.textContent === "Channels"));
  container.querySelector('[data-application-open]').click();
  const useButton = () => [...container.querySelectorAll("button")].find((button) => button.textContent === "Use in new task");
  await until(useButton, () => "use action appears after the account probe verifies the connection");
  assert.match(container.textContent, /@notices.*Allowed members in Demo workspace/);
  const messages = [...container.querySelectorAll("h2")].find((heading) => heading.textContent === "Messages and tasks").closest("section");
  const parts = messages.querySelectorAll("ul");
  assert.match(parts[0].textContent, /Support inbox/);
  assert.match(parts[0].textContent, /Route configured · Incomplete app binding/);
  assert.match(parts[0].textContent, /Project feed.*Blocked by project policy/);
  assert.match(parts[0].textContent, /Retired feed.*Paused while archived/);
  assert.doesNotMatch(parts[0].textContent, /Ops actions/);
  assert.match(parts[1].textContent, /Ops actions/);
  assert.match(messages.textContent, /Ops · Home/);
  assert.ok(useButton().compareDocumentPosition(parts[0]) & Node.DOCUMENT_POSITION_FOLLOWING);
  const cliDefault = container.querySelector('[role="switch"][aria-label="CLI Agent default in Home"]');
  assert.equal(cliDefault.getAttribute("aria-checked"), "true");
  assert.equal(cliDefault.closest("details").open, false);
  assert.match(cliDefault.closest("details").textContent, /octopus agent create.*omit --application/);
  messages.querySelector('[aria-label="Open task Support inbox"]').click();
  useButton().click();
  assert.deepEqual(calls, [["open", "receiving", "task"], ["use", "channel", "agent"]]);
});

test("Test profile keeps a channel route visible when project availability is switched off", async () => {
  const ApplicationsView = await compiled;
  const store = require("../electron/fixtureProjection.cjs").createFixtureProjectionStore();
  const { projectionReadRequest } = require("../electron/projectionReadContract.cjs");
  const { applications, projects } = await store.read(projectionReadRequest("projection.operator.os.applications"));
  const channel = applications.find((row) => row.id === "world_slack");
  assert.ok(channel.installed && channel.message_routes.length);
  const route = channel.message_routes[0];
  const project = projects.find((row) => row.ee_id === route.ee_id);
  const { chats } = await store.read(projectionReadRequest("projection.operator.chats.list"));
  const task = chats.find((chat) => chat.run_id === route.run_id);
  w.octopusTransport = new Proxy({ projectionRead: (request) => store.read(request),
    applicationConnectionProbe: (request) => store.applicationConnectionProbe(request),
  }, { get: (target, name) => target[name] ?? (typeof name === "string" && name.startsWith("on") ? () => () => {} : () => new Promise(() => {})) });
  const renderCatalog = (focusApplication) => root.render(React.createElement(ApplicationsView, { key: "lab-route", accessProfile: "lab", searchFocusTick: 0,
    focusApplication, runs: chats.map((chat) => ({ runId: chat.run_id, title: chat.title,
      clientSurfaceRole: chat.client_surface_role, eeId: chat.ee_id, archived: chat.archived })),
  }));
  renderCatalog({ applicationId: channel.id });
  const row = () => [...container.querySelectorAll('[aria-label="Incoming task routes"] li')].find((entry) => entry.textContent.includes(task.title));
  await until(row, () => "the Test fixture presents its Slack route");
  assert.match(row().textContent, /Route configured/);
  const availability = () => [...container.querySelectorAll('[role="switch"]')].find((entry) => entry.getAttribute("aria-label") === `Available in ${project.name}`);
  availability().click();
  await until(() => row()?.textContent.includes("Blocked by project policy"), () => "the configured route names the new restriction");
  assert.equal(availability().getAttribute("aria-checked"), "false");
  availability().click();
  await until(() => row()?.textContent.includes("Route configured"), () => "restoring project availability restores the route status");
  renderCatalog({ view: "browse" });
  await until(() => !row() && container.querySelector("h1")?.textContent === "Applications", () => "Browse applications should show the catalog");
});
