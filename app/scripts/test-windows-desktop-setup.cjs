"use strict";

// Exercise the installed desktop setup without starting a renderer. Only the
// Electron window shell is absent. All setup owners are from the packaged app.
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const { createRequire } = require("node:module");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

function desktop(root, scratch) {
  const main = path.join(root, "electron", "main.cjs");
  const paths = { appData: path.join(scratch, "Settings"), temp: scratch, exe: process.execPath };
  const app = Object.assign(new EventEmitter(), {
    getAppPath: () => root, isPackaged: true, getVersion: () => require(path.join(root, "package.json")).version,
    getPath: name => paths[name], setPath: (name, value) => { paths[name] = value; },
    setAppLogsPath: value => { paths.logs = value; },
    setName() {}, setAppUserModelId() {}, requestSingleInstanceLock: () => true,
    whenReady: () => new Promise(() => {}),
  });
  const shell = {
    app, ipcMain: { handle() {}, on() {} }, BrowserWindow: { getAllWindows: () => [] },
    nativeTheme: new EventEmitter(), screen: new EventEmitter(),
  };
  const source = fs.readFileSync(main, "utf8");
  const entry = vm.compileFunction(source + `
    return { initializeRuntimeHost, getClientSetupStore, createClientSetupOwners, validateClientSetupPlan,
      clientExtensionSnapshot, getClientExtensionStore,
      browserState: () => ({ running: !!nativeBrowserHost, error: nativeBrowserStartupError }),
      catalogue: async () => getClientProviderMetadata().setupCatalog(
        await getProjectionStore("live").read(projectionReadRequest("projection.operator.os.local_packages"))),
      close: async () => { await nativeBrowserHost?.stop(); runtimeHost?.close(); await clientExtensionStore?.close(); closeClientResources(); } };
  `, ["require", "__filename", "__dirname"], { filename: main });
  const local = createRequire(main);
  const client = entry(id => id === "electron" ? shell : local(id), main, path.dirname(main));
  app.whenReady = async () => {};
  return client;
}

async function run(packId, scratch, reopen) {
  assert.ok(["headless", "codex"].includes(packId));
  assert.equal(process.platform, "win32");
  assert.ok(process.versions.electron);
  const root = path.join(path.dirname(process.execPath), "resources", "app");
  assert.equal(path.dirname(scratch), fs.realpathSync.native(os.tmpdir()));
  assert.equal(fs.realpathSync.native(scratch), scratch);
  if (!reopen) assert.deepEqual(fs.readdirSync(scratch), []);
  const home = path.join(scratch, "Home");
  if (reopen) assert.equal(fs.realpathSync.native(home), home);
  process.env.OCTOPUS_HOME = home;
  const client = desktop(root, scratch);
  const { createEnvironment } = require(path.join(root, "cli", "environment.cjs"));
  const { compileSetupPlan } = require(path.join(root, "cli", "setup.cjs"));
  const env = createEnvironment({ home, installationRoot: root });
  try {
    await client.initializeRuntimeHost();
    if (reopen) {
      const saved = await client.getClientSetupStore().readCurrent();
      assert.equal(saved.plan.pack.id, packId);
      assert.equal(saved.status, packId === "codex" ? "in_progress" : "complete");
      assert.deepEqual(client.browserState(), { running: false, error: null });
      assert.deepEqual((await client.clientExtensionSnapshot()).errors, []);
      if (packId === "codex") {
        await assert.rejects(env.setup({ noStart: true, nonInteractive: true }), /Resume it in the Octopus desktop app/);
        assert.deepEqual(await client.getClientSetupStore().readCurrent(), saved);
        const provider = saved.plan.provider.interface_id;
        assert.equal(provider, "world_provider_antigravity");
        const interfaces = path.join(home, "interfaces");
        require(path.join(root, "electron/windowsStorage.cjs")).privateDirectorySync(path.join(interfaces, provider, "opencodex-account"));
        await client.createClientSetupOwners().workspace.apply(saved.plan, { operationId: saved.operationId });
        const log = path.join(home, "client", "logs", "runtime-terminal.log");
        const lines = [];
        let sample = () => {}, timer;
        try {
          const started = Date.now();
          let read = 0;
          sample = () => {
            if (!fs.existsSync(log)) return;
            const text = fs.readFileSync(log, "utf8");
            for (const line of text.slice(read).split("\n").filter(Boolean)) lines.push(`${Date.now() - started} ms  ${line}`);
            read = text.length;
          };
          timer = setInterval(sample, 500);
          const state = await env.start({ runtimeOnly: true, onProgress: event => console.log(`Runtime ${event.phase} at ${Date.now() - started} ms`) });
          console.log(`Runtime ready at ${Date.now() - started} ms`);
          assert.equal(state.runtimeReady, true);
          assert.deepEqual(state.interfaceFailures, []);
          const copies = fs.readdirSync(interfaces).filter(id => id.startsWith(provider + "_"));
          assert.ok(copies.some(id => id.startsWith(provider + "_home_")));
          assert.ok(copies.some(id => id.startsWith(provider + "_trigger_")));
          console.log("Started Home and triggers with " + copies.length + " private Antigravity interfaces without signing in");
        } catch (error) {
          sample();
          console.error(`Runtime log, ${os.cpus().length} processors, ${Math.round(os.freemem() / 1048576)} MB free:\n` + lines.slice(-400).join("\n"));
          throw error;
        } finally {
          clearInterval(timer);
          if ((await env.status({ runtimeOnly: true })).pid) await env.down({ timeoutMs: 60000 });
        }
        return;
      } else {
        const owners = Object.fromEntries(Object.entries(client.createClientSetupOwners()).map(([step, owner]) => [
          step, { ...owner, apply: async () => assert.fail(`Resuming a published Home repeated '${step}'`) },
        ]));
        const interrupted = require(path.join(root, "electron", "clientSetup.cjs")).createClientSetupStore({
          root: path.join(scratch, "Interrupted"), owners,
        });
        await interrupted.begin({ operationId: saved.operationId, plan: saved.plan });
        await assert.rejects(interrupted.cancel(saved.operationId), /Home has already been created/);
        assert.equal((await interrupted.resume(saved.operationId)).status, "complete");
      }
      console.log("Reopened " + packId + " without changing setup or starting an unconfigured browser");
      return;
    }
    await env.bootstrap();

    const extensions = await client.clientExtensionSnapshot();
    assert.equal(extensions.stateStatus, "valid");
    assert.deepEqual(extensions.errors, []);
    const catalog = await client.catalogue();
    assert.deepEqual(catalog.errors, []);
    const pack = catalog.packs.find(row => row.id === packId);
    assert.ok(pack, "The Windows installer must include " + packId);
    const recipe = pack.workspace_setup.home;
    for (const provider of [...pack.setup_providers, ...(recipe.voice ? [pack.setup_voice_provider] : [])]) {
      assert.equal(provider.modelCatalogError, "");
      assert.ok(provider.models.length > 0, provider.id + " must offer a model on first launch");
    }
    const operationId = randomUUID();
    const plan = compileSetupPlan(pack, {
      operationId, workspaceName: "Пространство", workspaceGoal: "Windows desktop", projects: [{ name: "Проект" }],
      providerId: recipe.provider_interface_id,
      requiredState: packId === "codex" ? "account_readable" : "credential_configured",
      model: recipe.default_model, reasoningEffort: recipe.default_reasoning_effort, serviceTier: "default",
      ...(recipe.voice ? { voiceModel: pack.setup_voice_provider.models[0].model } : {}),
      recommended: packId === "codex"
        ? pack.components.filter(row => row.selection === "recommended").map(row => row.package_id)
        : ["world_memory_cron"],
    });
    for (const extension of pack.extensions) {
      const id = extension.extension_id;
      const revision = await client.getClientExtensionStore().currentRevision(id);
      plan.extensions.push({ id, version: revision.revision, source_digest: revision.digest, desired_state: "installed" });
    }
    await client.validateClientSetupPlan(plan);
    const store = client.getClientSetupStore();
    await store.begin({ operationId, plan });
    assert.deepEqual((await store.readCurrent()).plan, plan);
    console.log("Desktop saved and reopened the " + packId + " setup");
    const partial = await store.resume({ operationId, stopBefore: "provider" });
    assert.deepEqual(partial.steps.map(row => row.state), ["complete", "complete", "pending", "pending"]);
    const owners = client.createClientSetupOwners();
    assert.equal(await owners.provider.probe(plan), null);
    if (packId === "codex") {
      const saved = await client.clientExtensionSnapshot();
      assert.deepEqual(saved.errors, []);
      assert.ok(plan.extensions.length > 0);
      for (const { id } of plan.extensions) assert.equal(saved.lifecycle[id].desiredState, "installed");
      const codex = pack.setup_providers.find(row => row.id === "world_provider_codex");
      assert.ok(codex);
      assert.equal(await owners.provider.probe({
        provider: { interface_id: codex.id, required_state: "account_readable" },
      }), null);
      console.log("Desktop installed the recommended extensions and reached the account sign-in step");
      return;
    }
    await owners.provider.apply(plan, { resolveValue: async () => "offline-fixture" });
    const complete = await store.resume({ operationId });
    assert.equal(complete.status, "complete");
    assert.equal((await store.readCurrent()).status, "complete");
    assert.ok((await owners.workspace.probe(plan, { operationId })).length > 0);
    console.log("Desktop completed setup with a first project and read back workspace evidence");
    const clock = "world_memory_consolidation";
    const descriptor = JSON.parse(fs.readFileSync(path.join(home, "registry", "interface", clock, "life.json"), "utf8"));
    assert.equal(descriptor.processes[0].bin, "python.exe");
    try {
      await env.start({ timeoutMs: 180000 });
      const state = await env.status({});
      assert.equal(state.runtimeReady, true);
      assert.deepEqual(state.interfaceFailures, []);
      const directory = path.join(home, "interfaces", clock);
      const reports = fs.readdirSync(directory).filter(file => /^interface-life\.stderr\..+\.log$/.test(file));
      assert.ok(reports.length, "Missing memory trigger startup evidence");
      const diagnostics = reports.map(file => fs.readFileSync(path.join(directory, file), "utf8")).join("\n");
      assert.match(diagnostics, /cron life up: interface=world_memory_consolidation /);
      assert.doesNotMatch(diagnostics, /inactivity source contributes no activity|Traceback|\[WinError /);
      console.log("The memory trigger started without losing access to the records in its scope");
    } finally {
      if ((await env.status({ runtimeOnly: true })).pid) await env.down({ timeoutMs: 60000 });
    }
  } finally {
    await client.close();
    env.close();
  }
}
run(process.argv[2], process.argv[3], process.argv[4] === "--reopen").catch(error => { console.error(error.stack); process.exitCode = 1; });
