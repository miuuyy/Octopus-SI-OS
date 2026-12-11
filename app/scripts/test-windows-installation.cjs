"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { once } = require("node:events");
const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");

const version = require("../package.json").version;
const setup = path.resolve(__dirname, "../build", "Octopus-" + version + "-windows-x64-setup.exe");
const silent = ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"];
const homeName = "Рабочая среда";
const run = (program, args, options = {}) => execFileSync(program, args, {
  timeout: 240000, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], ...options,
});

async function boot(installation, home) {
  const root = path.join(installation, "resources", "app");
  const load = name => require(path.join(root, "electron", name + ".cjs"));
  const storage = load("windowsStorage");
  const host = load("hostPlatform");
  storage.privateDirectorySync(home);
  storage.preparePublicationLock(home);
  const binary = path.join(root, "bin", "octopus.exe");
  const env = {
    ...host.runtimeEnvironment(root, home), OCTOPUS_HOME: home, OCTOPUS_INSTALLATION_ROOT: root,
    OCTOPUS_SOURCE_REGISTRY: path.join(root, "registry"), OCTOPUS_RUNTIME_BIN: binary,
  };
  for (const key of ["USERPROFILE", "SYSTEMROOT", "TMP", "TEMP", "APPDATA", "LOCALAPPDATA", "ProgramData", "ProgramFiles", "COMSPEC", "PATHEXT"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const options = { env, cwd: home };
  assert.match(run(path.join(installation, "cli-bin", "octopus.exe"), ["--help"], options), /octopus doctor/);
  const codex = path.join(root, "bin", "codex.exe");
  const receipt = require(path.join(root, "bin", "codex-cli-receipt.json"));
  assert.equal(run(codex, ["--version"], { ...options, env: { ...env, CODEX_HOME: path.join(home, "codex-version") } }).trim(), "codex-cli " + receipt.version);

  const packages = load("localPackages");
  const libraryRoot = path.join(root, "local-packages");
  const sourceRegistryRoot = path.join(libraryRoot, "registry");
  const engine = require(path.join(sourceRegistryRoot, "worker_environment_kind/browser_session/packages/octopus-browser-session-env/native/engine-mode.cjs"));
  const { electron: electronVersion } = require(path.join(root, "package.json")).devDependencies;
  const browser = engine.verifyBrowserEngine({
    resourcesRoot: path.join(installation, "resources"), executablePath: path.join(installation, "Octopus.exe"),
    isPackaged: true, architecture: process.arch, electronVersion,
  });
  assert.equal(browser.mode, "standard");
  console.log("Verified the installed Electron browser engine and application identity");
  const activeRegistryRoot = path.join(home, "registry");
  storage.privateDirectorySync(activeRegistryRoot);
  const roots = { libraryRoot, sourceRegistryRoot, activeRegistryRoot, stateRoot: path.join(home, "client", "package-state"),
    publication: load("packageStorage").createPackageStoragePublisher(sourceRegistryRoot, root, home) };
  const catalog = await packages.inspectLocalPackageCatalog(roots);
  assert.deepEqual(catalog.errors, []);
  const byId = new Map(catalog.packages.map(item => [item.id, item]));
  const packageIds = [];
  const include = id => {
    if (packageIds.includes(id)) return;
    const entry = byId.get(id);
    assert.ok(entry && entry.available !== false && !entry.error, id + ": " + entry?.error);
    packageIds.push(id);
    (entry.required_packages ?? []).forEach(include);
  };
  for (const id of ["world_operator_chat", "world_provider_codex", "world_provider_antigravity"]) include(id);
  await packages.installLocalPackages({ ...roots, packageIds, operationId: randomUUID(),
    expectedSourceDigests: Object.fromEntries(packageIds.map(id => [id, byId.get(id).source_digest])) });
  console.log("Installed " + packageIds.length + " packages in a fresh Windows Home");
  console.log(run(binary, ["doctor"], options).slice(-2000));
  const monitor = load("runtimeHost").createRuntimeHost({
    home: () => home, sourceRegistry: () => env.OCTOPUS_SOURCE_REGISTRY, runtimeBinary: () => binary,
    launchCwd: () => home, endpoint: () => load("interfaceTransport").normalizedEndpoint("", home, "world_operator_chat").slice(7),
  });
  const child = spawn(binary, ["up"], { ...options, stdio: ["ignore", "inherit", "inherit"], windowsHide: true });
  const exit = once(child, "exit");
  try {
    const state = await Promise.race([
      monitor.waitUntilReady(90000),
      exit.then(([code]) => { throw new Error("Runtime failed before readiness with code " + code); }),
    ]);
    assert.equal(state.pid, child.pid);
    assert.deepEqual(state.interfaceFailures, []);
    console.log("The desktop runtime monitor reached ready through its named pipe");
  } finally {
    monitor.close();
    if (child.exitCode === null && !child.signalCode) run(binary, ["down"], options);
    const [code] = await exit;
    assert.equal(code, 0);
  }
}

async function main() {
  if (process.platform !== "win32" || process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") {
    throw new Error("This installation test requires an isolated GitHub-hosted Windows runner");
  }
  if (process.argv[2] === "--boot") {
    const directory = path.resolve(path.dirname(process.execPath), "../../..");
    assert.equal(path.basename(directory), "Octopus");
    return boot(directory, path.join(path.dirname(directory), homeName));
  }
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(process.env.RUNNER_TEMP), "Octopus проверка "));
  const destination = path.join(root, "Octopus");
  run(setup, [...silent, "/TASKS=!clipath,!desktopicon", "/DIR=" + destination, "/LOG=" + path.join(root, "setup.log")]);
  const uninstaller = path.join(destination, "unins000.exe");
  const home = path.join(root, homeName);
  try {
    assert.ok(fs.existsSync(path.join(destination, "Octopus.exe")));
    run(path.join(destination, "resources/app/bin/node.exe"), [__filename, "--boot"], {
      stdio: ["ignore", "inherit", "inherit"], timeout: 360000,
    });
  } finally {
    run(uninstaller, silent);
  }
  for (let i = 0; i < 50 && fs.existsSync(path.join(destination, "Octopus.exe")); i++) await delay(100);
  assert.ok(!fs.existsSync(path.join(destination, "Octopus.exe")));
  assert.ok(fs.existsSync(path.join(home, "registry", "interface", "world_operator_chat", "interface.json")));
  console.log("Uninstall removed the application and preserved Home");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
