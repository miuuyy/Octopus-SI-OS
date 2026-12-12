"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { once } = require("node:events");
const { randomUUID } = require("node:crypto");

const version = require("../package.json").version;
const setup = path.resolve(__dirname, "../build", "Octopus-" + version + "-windows-x64-setup.exe");
const silent = ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"];
const homeName = "Рабочая среда";
const run = (program, args, options = {}) => execFileSync(program, args, {
  timeout: 240000, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], ...options,
});

function verifyClock(root, home, options) {
  const python = path.join(root, "bin/python/python.exe");
  const clock = path.join(home, "registry/interface/world_cron");
  const { parseCronActivationDocument } = require(path.join(root, "electron/projection/cronActivation.cjs"));
  const activation = require(path.join(clock, "activation.json"));
  const zone = "America/New_York";
  activation.activations[0].config.schedule.timezone = zone;
  const { config } = parseCronActivationDocument(activation, "world_cron");
  const format = new Intl.DateTimeFormat("en-GB", { timeZone: config.schedule.timezone, hour: "2-digit", minute: "2-digit" });
  const clientTimes = [0, 6].map(month => format.format(Date.UTC(2026, month, 1, 12)));
  assert.deepEqual(clientTimes, ["07:00", "08:00"]);
  const probe = [
    "import json,runpy,sys",
    "from datetime import datetime,timezone",
    "zone=runpy.run_path(sys.argv[1])['resolve_timezone'](sys.argv[2])",
    "print(json.dumps([datetime(2026,m,1,12,tzinfo=timezone.utc).astimezone(zone).strftime('%H:%M') for m in (1,7)]))",
  ].join("\n");
  assert.deepEqual(JSON.parse(run(python, ["-IB", "-c", probe, path.join(clock, "windows_clock.py"), zone], options)), clientTimes);
  run(python, ["-IB", "-c", "import sys,unittest;sys.path.insert(0,sys.argv.pop(1));unittest.main(module=None)",
    path.join(clock, "tests"), "test_reclamation.Reclamation.test_binary_staging_preserves_control_bytes_and_rejects_external_links"], options);
  console.log("Verified trigger time zones and private staging with the installed Python interpreter");
}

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
  for (const id of ["world_operator_chat", "world_provider_codex", "world_provider_antigravity", "world_cron"]) include(id);
  await packages.installLocalPackages({ ...roots, packageIds, operationId: randomUUID(),
    expectedSourceDigests: Object.fromEntries(packageIds.map(id => [id, byId.get(id).source_digest])) });
  console.log("Installed " + packageIds.length + " packages in a fresh Windows Home");
  console.log(run(binary, ["doctor"], options).slice(-2000));
  verifyClock(root, home, options);
  await exerciseRuntime(load, binary, home, options, "First launch");
  await exerciseRuntime(load, binary, home, options, "Restart");
}

async function exerciseRuntime(load, binary, home, options, phase) {
  const host = load("hostPlatform");
  const monitor = load("runtimeHost").createRuntimeHost({
    home: () => home, sourceRegistry: () => options.env.OCTOPUS_SOURCE_REGISTRY, runtimeBinary: () => binary,
    launchCommand: () => host.windowsRuntimeCommand(binary), launchEnv: () => options.env,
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
    console.log(phase + " reached ready through the desktop runtime monitor's named pipe");
  } finally {
    monitor.close();
    if (child.exitCode === null && !child.signalCode) run(binary, ["down"], options);
  }
  const [code, signal] = await exit;
  assert.equal(code, 0, phase + " stopped with " + (signal ?? code));
}

function userPath() {
  const shell = path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  return run(shell, ["-NoProfile", "-NonInteractive", "-Command",
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8; " +
    "$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment'); " +
    "[Console]::Write($key.GetValue('Path', '', 'DoNotExpandEnvironmentNames'))",
  ]).replace(/^\uFEFF/, "");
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
  const priorPath = userPath();
  run(setup, [...silent, "/TASKS=clipath,!desktopicon", "/DIR=" + destination, "/LOG=" + path.join(root, "setup.log")]);
  const uninstaller = path.join(destination, "unins000.exe");
  const home = path.join(root, homeName);
  try {
    assert.ok(fs.existsSync(path.join(destination, "Octopus.exe")));
    const expected = [priorPath, path.join(destination, "cli-bin")].filter(Boolean).join(";");
    assert.ok(userPath() === expected, "Setup must append the CLI directory without rewriting existing PATH entries");
    run(path.join(destination, "resources/app/bin/node.exe"), [__filename, "--boot"], {
      stdio: ["ignore", "inherit", "inherit"], timeout: 360000,
    });
  } finally {
    run("pwsh.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference = 'Stop'; " +
      "$p = Start-Process -FilePath $env:OCTOPUS_TEST_UNINSTALLER -ArgumentList " +
      "'/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART' -PassThru -Wait; exit $p.ExitCode",
    ], { env: { ...process.env, OCTOPUS_TEST_UNINSTALLER: uninstaller } });
  }
  assert.ok(!fs.existsSync(path.join(destination, "Octopus.exe")));
  const after = userPath();
  assert.ok(after === priorPath, `Uninstall must restore the previous user PATH (before ${priorPath.length}, after ${after.length}, CLI present ${after.includes(destination)})`);
  console.log("Uninstall restored the previous user PATH");
  assert.ok(fs.existsSync(path.join(home, "registry", "interface", "world_operator_chat", "interface.json")));
  console.log("Uninstall removed the application and preserved Home");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
