"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const vm = require("node:vm");
const Ajv = require("ajv/dist/2020");
const { prepareWindowsRegistry, windowsDescriptor } = require("./windows-registry.cjs");
const { readLocalPackageSourcePackage } = require("../electron/localPackages.cjs");

const repo = path.resolve(__dirname, "../..");
const source = path.join(repo, "registry");
const library = path.join(repo, "app/distribution/local-packages");
const native = "worker_environment_kind/desktop_session/packages/octopus-system-gui-env/native";
const prelude = "artifact-code-mode-cua-prelude";
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));

test("a scheduled task selects only the bindings of its enabled project drivers", () => {
  const { setupScheduleEntries } = require("../electron/projection/scheduled.cjs");
  const { setupTriggerBindings } = require("../electron/setupWorkspace.cjs");
  const pack = read(path.join(library, "packs/codex.json"));
  const recipe = pack.workspace_setup.task;
  const browser = "artifact-code-mode-browser-prelude";
  const bindings = recipe.context_artifact_bindings.map(({ id }) => {
    if (![browser, prelude].includes(id)) return { id };
    const roles = read(path.join(source, "artifact", id, "artifact.json")).tool_roles;
    return { id, prelude: { owners: ["system_code_mode"], tools: Object.values(roles) } };
  });
  const drivers = [{ name: "code_mode", door_interfaces: ["system_code_mode"], tools: [] },
    ...[["desktop_session", prelude], ["browser_session", browser]].map(([name, id]) => {
      const tools = bindings.find(b => b.id === id).prelude.tools;
      return { name, door_interfaces: tools.map(t => t.interface), tools };
    })];
  const worker = { id: recipe.worker_interface_id, context_artifact_bindings: bindings, drivers };
  const contexts = { contexts: [{ ee_id: "project", workers: [worker] }] };
  const [entry] = setupScheduleEntries(pack, { triggers: [{ id: "later", project_key: "project", artifact_ids: ["instructions"] }] }, {
    interfaceIdFor: id => id, eeIdFor: id => id, artifactIdFor: id => id,
    projectDefaults: [{ product_kind: "driver", product_id: "desktop_session", project_keys: [], default_for_new_tasks: true }],
  });
  const select = () => setupTriggerBindings(entry, contexts, "root").map(row => row.id);
  assert.ok(!select().includes(prelude) && select().includes(browser) && select().includes("instructions"));
  entry.task.selected_worker_environment_kinds.push("desktop_session");
  assert.ok(select().includes(prelude));
  drivers[1].tools = drivers[1].tools.map(t => ({ ...t, interface: "other" }));
  assert.ok(!select().includes(prelude));
  assert.throws(() => setupTriggerBindings(entry, { contexts: [] }, "root"), /task profile/);
});

test("Windows TLS credentials require both the managed CLI and a network grant", () => {
  const prepare = (network, relativePath, slot = "registry_interface_root") => {
    const sourceLife = read(path.join(source, "interface/world_provider_codex/life.json"));
    const grant = sourceLife.processes[0].authority;
    grant.allow_network = network;
    grant.executable_root_subpaths = [{ root_slot: slot, relative_path: relativePath }];
    return windowsDescriptor(sourceLife, {
      kind: "interface", owner: "world_provider_codex", filename: "life.json",
    }).processes[0].authority;
  };
  const managed = "world_provider_codex/packages/bin/codex";
  assert.equal(prepare(true, managed).allow_windows_identity_services, true);
  assert.equal(prepare(false, managed).allow_windows_identity_services, undefined);
  assert.equal(prepare(true, managed, "other_root").allow_windows_identity_services, undefined);
  assert.equal(prepare(true, "other/packages/bin/codex").allow_windows_identity_services, undefined);
});

async function stage(appRoot) {
  const localPackages = path.join(appRoot, "local-packages"), registry = path.join(localPackages, "registry");
  const baselineRegistry = path.join(appRoot, "registry");
  fs.cpSync(library, localPackages, { recursive: true });
  for (const root of [registry, baselineRegistry]) {
    for (const name of ["interface", "tool", "worker_environment_kind", "verifier", "ee_template"]) {
      fs.mkdirSync(path.join(root, name), { recursive: true });
    }
    fs.cpSync(path.join(source, "ee_template"), path.join(root, "ee_template"), { recursive: true });
  }
  const files = ["interface/system_code_mode/interface.json", "artifact/" + prelude + "/artifact.json",
    "interface/system_worker_operator_home/policy.json", "interface/system_worker_operator_task/policy.json",
    "interface/system_worker_system_review/policy.json", native + "/setup-preferences.cjs", native + "/windows",
    native + "/desktop.sb"];
  for (const { registry_kind, owner } of read(path.join(library, "packages/driver.desktop_session.json")).members) {
    files.push(registry_kind + "/" + owner + (registry_kind === "worker_environment_kind" ? "/worker_environment_kind.json" : ""));
  }
  for (const file of files) fs.cpSync(path.join(source, file), path.join(registry, file), { recursive: true });
  await prepareWindowsRegistry({ registry, localPackages, baselineRegistry, appRoot,
    pythonModules: ["python313.dll", "vcruntime140.dll", "_zoneinfo.pyd"], distribution: path.join(appRoot, "distribution") });
  const desktop = await readLocalPackageSourcePackage({ sourceRegistryRoot: registry, libraryRoot: localPackages, packageId: "driver.desktop_session" });
  return { registry, localPackages, baselineRegistry, desktop };
}

test("Windows Desktop Session forms a coherent package and drives exact approved window observations", async t => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "octopus-win-catalog-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { registry, localPackages, baselineRegistry, desktop } = await stage(path.join(dir, "a"));
  const second = await stage(path.join(dir, "b"));
  assert.equal(second.desktop.source_digest, desktop.source_digest);
  const json = relative => read(path.join(registry, relative));
  const tools = desktop.members.filter(m => m.registry_kind === "tool").map(m => m.owner).sort();
  const artifact = json("artifact/" + prelude + "/artifact.json");
  assert.deepEqual([...Object.values(artifact.tool_roles).map(role => role.tool), "gui.app_resume"].sort(), tools);
  assert.equal(fs.existsSync(path.join(registry, native, "desktop.sb")), false);
  assert.equal(json("interface/system_gui/life.json").processes.length, 1);
  assert.ok(read(path.join(baselineRegistry, "ee_template/existence/ee_template.json")).allowed_worker_environment_kinds.includes("desktop_session"));
  const recipe = read(path.join(localPackages, "packs/codex.json")).workspace_setup;
  for (const item of [recipe.home, recipe.task, recipe.agent_presets.find(agent => agent.id === "computer-use")]) {
    assert.ok(item.context_artifact_bindings.some(binding => binding.id === prelude));
    assert.ok(item.selected_worker_environment_kinds.includes("desktop_session"));
    const { ceiling } = json("interface/" + item.worker_interface_id + "/policy.json");
    assert.deepEqual(ceiling.tools.filter(id => id.startsWith("gui.")).sort(), tools);
    assert.ok(ceiling.wek.includes("desktop_session") && ceiling.interfaces.includes("system_gui"));
  }
  const config = json("interface/system_gui/desktop.json");
  assert.deepEqual(config.app_approval, { operator_interface: "world_operator_chat", resume_tool: "gui.app_resume" });
  const bindings = {}, validators = {}, ajv = new Ajv();
  for (const id of tools) {
    const descriptor = json("tool/" + id + "/tool.json");
    const { operation } = descriptor.handler_config;
    assert.equal(descriptor.process.authority.allow_network, false);
    assert.equal(descriptor.process.authority.allow_local_ipc, true);
    assert.deepEqual(descriptor.process.inherit_env ?? [], []);
    assert.deepEqual(descriptor.process.private_read_subpaths[0].connect,
      { root_slot: config.transport.host_root_slot, relative_path: "engine.sock" });
    validators[operation] = ajv.compile(descriptor.args_schema);
    if (operation !== "app_resume") bindings[operation] = { name: operation, tool: id + "__task" };
  }
  const images = [], calls = [], app_id = "a".repeat(64), screenshot_id = "b".repeat(32);
  const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN5cAAAAASUVORK5CYII=";
  let revision = 0;
  const callbacks = Object.fromEntries(Object.entries(bindings).map(([name, { tool }]) => [name, async args => {
    assert.ok(validators[name](args), JSON.stringify(validators[name].errors));
    calls.push({ name, args });
    const body = { evidence: { operation: name } };
    if (name === "control" || name === "status") body.evidence = {
      enabled: true, host_generation: "c".repeat(32), control_generation: 7, control: args.mode === "acquire" ? "held" : "available",
    };
    if (name === "apps") body.evidence = { apps: [{ app_id, can_launch: true, name: "Editor", windows: [{ window_id: 42, title: "Draft" }] }] };
    if (name === "app_state") {
      body.evidence = { app_id, window_id: 42, app: { host_generation: "c".repeat(32), app_instance_id: "d".repeat(32) },
        observation_id: (++revision).toString().padStart(32, "0"), revision, control_generation: 7,
        title: "Draft", name: "Editor", grant_request_id: "sha256:" + "a".repeat(64),
        elements: [{ index: 0, enabled: true, depth: 1, role: "Edit", label: "Subject", actions: ["set_value", "expand"] }] };
      if (args.include_screenshots) {
        Object.assign(body.evidence, { screenshot_id, width: 1, height: 1 });
        body.media = [{ mime_type: "image/png", payload_base64: image, artifact: { label: "screen.captured" } }];
      }
    }
    return { tool, ok: true, body };
  }]));
  const cua = vm.runInNewContext(artifact.module_source + "\n" + artifact.export_factory + "(bindings)", {
    bindings, tools: callbacks, text: () => {}, image: value => images.push(value),
  });
  await cua.getState();
  const [editor] = await cua.listApps();
  await assert.rejects(cua.computer.launch_app({ app: editor.id }), /Acquire control/);
  await cua.control("acquire");
  await cua.computer.launch_app({ app: editor.id });
  await assert.rejects(cua.getApp({ windowId: 42 }), /Select an exact windowId/);
  const [win] = await cua.listWindows();
  const app = await cua.getApp({ windowId: win.id });
  await app.setValue(0, "Привет");
  await assert.rejects(app.click(0), /fresh window state/);
  const observed = await app.getAXStateAndScreenshot();
  assert.match(observed.state, /\[0\] Edit "Subject" \(set_value, expand\)/);
  assert.equal(Buffer.from(observed.screenshot).toString("base64"), image);
  assert.deepEqual(images, ["data:image/png;base64," + image]);
  await assert.rejects(app.click([0, 0], { screenshotId: "unknown" }), /current screenshot/);
  await app.click([0, 0], { screenshotId: screenshot_id });
  assert.equal(calls.at(-1).args.screenshot_id, screenshot_id);
  assert.equal(calls.at(-1).args.window_id, 42);
  await app.getAXState();
  await assert.rejects(app.click([0, 0]), /current screenshot/);
  await app.pressKey("Ctrl+F");
  assert.equal(calls.at(-1).name, "app_hotkey");
  assert.equal(validators.app_hotkey({ ...calls.at(-1).args, keys: ["f", "ctrl"] }), false);
  await app.getAXState();
  await app.typeText("Тест");
  await app.getAXState();
  await app.paste("Hello");
  await app.getAXState();
  await app.performSecondaryAction(0, "expand");
  await app.getAXState();
  await app.pressKey("Tab");
  await app.getScreenshot();
  await app.scroll([0, 0], "down", { by: "line", amount: 2 });
  await cua.getApp({ windowId: win.id }, { screenshot: true });
  assert.equal(images.length, 3);
  await assert.rejects(app.click(0), /fresh window state/);
  await cua.control("release");
  await assert.rejects(app.getScreenshot(), /Acquire control/);
});

test("Windows Desktop Session adds its host to the browser setup plan and rolls back only its new directory", async t => {
  const storage = require("../electron/windowsStorage.cjs");
  const { nativePath } = require("../electron/hostPlatform.cjs");
  const { planDesktopApplicationPreferences } = require(path.join(source, native, "setup-preferences.cjs"));
  const { planBrowserNativeHost } = require(path.join(source, "worker_environment_kind/browser_session/packages/octopus-browser-session-env/native/setup-host.cjs"));
  if (process.platform === "win32") storage.nativeWindowsStorage().configureFileOwner();
  const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "octopus-win-slots-")));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const root = path.join(scratch, "profile");
  await storage.createPrivateDirectory(root, { exclusive: true });
  const hostPath = path.join(root, "host.json");
  const initial = JSON.stringify({ host_manifest_version: 1, root_refs: { repo_root: root } });
  fs.writeFileSync(hostPath, initial, { mode: 0o600 });
  const input = { platform: "win32", octopusHomeRoot: root, windowsStorage: storage, nativePath };
  const browser = await planBrowserNativeHost({ ...input, plannedWrites: [{
    destination: path.join(root, "interface.json"), content: JSON.stringify({
      interface_driver_config: { private_config: { browser_room: { transport: {
        wire: "browser.native.v1", host_root_slot: "browser_native_host_root",
      } } } },
    }),
  }] });
  const desktop = { destination: path.join(root, "desktop.json"), content: JSON.stringify({
    schema_version: 1, transport: { wire: "desktop.windows.v1", host_root_slot: "desktop_native_host_root", request_timeout_ms: 30000 },
    app_approval: { operator_interface: "task", resume_tool: "resume" },
  }) };
  const plan = await planDesktopApplicationPreferences({ ...input, plannedWrites: [...browser.writes, desktop] });
  const { root_refs: refs } = JSON.parse(plan.writes[0].content);
  assert.equal(plan.writes[0].expectedBeforeDigest, browser.writes[0].expectedBeforeDigest);
  assert.equal(refs.browser_native_host_root, path.join(root, "client", "browser-native-host"));
  assert.equal(refs.desktop_native_host_root, path.join(root, "client", "desktop-native-host"));
  assert.equal(fs.readFileSync(hostPath, "utf8"), initial);
  await plan.rollback();
  assert.ok(fs.existsSync(refs.browser_native_host_root));
  assert.ok(!fs.existsSync(refs.desktop_native_host_root));
  await browser.rollback();
});
