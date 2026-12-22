"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { once } = require("node:events");
const { randomUUID } = require("node:crypto");

const version = require("../package.json").version;
const setup = path.resolve(process.env.OCTOPUS_TEST_INSTALLER || path.join(__dirname, "../build", "Octopus-" + version + "-windows-x64-setup.exe"));
const silent = ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"];
const homeName = "Рабочая среда";
const run = (program, args, options = {}) => execFileSync(program, args, {
  timeout: 240000, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], ...options,
});

function verifyTriggers(root, home, options) {
  const python = path.join(root, "bin/python/python.exe");
  const payload = path.join(home, "Проверка 日本語.json");
  fs.writeFileSync(payload, JSON.stringify({ message: "Привет" }), { flag: "wx" });
  try {
    const verifier = path.join(root, "local-packages/registry/verifier/payload_json_valid/verify.py");
    const result = run(python, ["-IB", verifier], {
      ...options, input: JSON.stringify({ payload_path: path.toNamespacedPath(payload) }),
      stdio: ["pipe", "pipe", "inherit"],
    });
    assert.equal(JSON.parse(result).passed, true, "A verifier must read UTF-8 paths from a Windows pipe");
  } finally {
    fs.unlinkSync(payload);
  }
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
  const catalog = path.join(root, "local-packages/registry/interface");
  const checks = new Map([
    [clock, [
      "test_reclamation.Reclamation.test_binary_staging_preserves_control_bytes_and_rejects_external_links",
      "test_reclamation.Reclamation.test_publication_preserves_an_open_reader_snapshot",
    ]],
    [path.join(home, "registry/interface/world_watch"), [
      "test_world_watch.WorldWatchContractTests.test_one_writer_per_watch_releases_the_lock_on_close",
      "test_world_watch.WorldWatchContractTests.test_file_watch_hold_while_working_and_idempotent_recovery",
      "test_world_watch.WorldWatchContractTests.test_webhook_hmac_validation_queuing_and_delivery",
    ]],
    [path.join(catalog, "world_github_watch"), [
      "test_contract.Contract.test_uncertain_delivery_recovers_from_ledger_without_resend",
      "test_reclamation.Reclamation.test_completion_commits_before_unlink_and_reclaims_pair",
    ]],
    [path.join(catalog, "world_quiet_watch"), ["test_contract.Contract.test_prepared_restart_verifies_bytes_and_recovers_admission"]],
    [path.join(catalog, "world_legacy_watch"), ["test_legacy_watch.LegacyWatchLifeTest.test_an_admission_recorded_before_a_crash_is_not_handed_again"]],
    [path.join(catalog, "world_email"), ["test_email_contract.EmailLifeTests.test_empty_poll_refreshes_observation_without_advancing_cursor"]],
    [path.join(catalog, "world_telegram"), ["test_telegram_contract.LifeTests.test_admitted_private_message_becomes_one_world_event"]],
    [path.join(catalog, "world_slack"), ["test_slack_contract.SlackLifeTests.test_admitted_message_becomes_one_slack_event"]],
  ]);
  for (const [owner, tests] of checks) {
    const life = JSON.parse(fs.readFileSync(path.join(owner, "life.json"), "utf8")).processes[0];
    assert.deepEqual(life.args.slice(0, 2), ["-IB", "-Xutf8"]);
    assert.ok(life.required_files.includes("registry/interface/world_cron/windows_storage.py"), path.basename(owner));
    run(python, ["-IB", "-c", "import sys,unittest;sys.path.insert(0,sys.argv.pop(1));unittest.main(module=None)",
      path.join(owner, "tests"), ...tests], options);
  }
  console.log("Verified trigger time zones, private storage and event delivery with the installed Python interpreter");
}

async function verifySetup(root, home, env, load) {
  const { createEnvironment } = require(path.join(root, "cli/environment.cjs"));
  const { createSetupOwners, compileSetupPlan } = require(path.join(root, "cli/setup.cjs"));
  const { providerSetupRequiredState, readProviderDescriptor } = load("clientProviderMetadata");
  const environment = createEnvironment({ home, installationRoot: root, env });
  const owners = createSetupOwners(environment);
  try {
    const { packageRoots } = environment;
    const { packs, packages, errors } = await load("localPackages").readLocalPackageCatalog(packageRoots);
    assert.deepEqual(errors, []);
    const store = load("clientSetup").createClientSetupStore({ root: path.join(home, "client/setup-state"), owners });
    for (const id of ["headless", "codex"]) {
      const pack = packs.find(item => item.id === id);
      assert.ok(pack, id + " must ship with the installer");
      const recipe = pack.workspace_setup.home;
      const providerId = recipe.provider_interface_id;
      const descriptor = await readProviderDescriptor(packageRoots.sourceRegistryRoot, providerId);
      const operationId = randomUUID();
      const plan = compileSetupPlan(pack, {
        operationId, workspaceName: "Пространство", workspaceGoal: "First launch", projects: [{ name: "Проект" }],
        providerId, providerPackage: packages.find(item => item.id === providerId),
        requiredState: providerSetupRequiredState(descriptor), model: recipe.default_model,
        reasoningEffort: recipe.default_reasoning_effort, recommended: [],
      });
      const slots = plan.workspace.request.home.doorHostSlots.system_workspace_env;
      assert.deepEqual(slots, { workspace_root: path.parse(home).root, host_filesystem_root: "/" });
      assert.equal(plan.workspace.request_digest, load("workspaceSetup").workspaceInitializeRequestDigest(plan.workspace.request));
      await store.begin({ operationId, plan });
      assert.deepEqual((await store.readCurrent()).plan, plan);
      console.log("Saved and verified the " + id + " setup plan with its first Project");
      if (id === "codex") {
        const installed = await store.resume({ operationId, stopBefore: "provider" });
        assert.deepEqual(installed.steps.map(step => step.state), ["complete", "complete", "pending", "pending"]);
        console.log("Installed " + plan.packages.length + " packages in a fresh Windows Home");
      }
      assert.equal((await store.cancel(operationId)).cancelled, true);
    }
  } finally {
    owners.close();
    environment.close();
  }
}

async function boot(installation, home) {
  const root = path.join(installation, "resources", "app");
  const load = name => require(path.join(root, "electron", name + ".cjs"));
  const storage = load("windowsStorage");
  const host = load("hostPlatform");
  storage.nativeWindowsStorage().configureFileOwner();
  storage.privateDirectorySync(home);
  storage.preparePublicationLock(home);
  const binary = path.join(root, "bin", "octopus.exe");
  const env = host.windowsRuntimeEnvironment({
    installationRoot: root, home, runtimeBinary: binary, sourceRegistry: path.join(root, "registry"),
    userRoot: os.homedir(), inheritedPath: process.env.PATH,
  });
  for (const key of ["USERPROFILE", "SYSTEMROOT", "TMP", "TEMP", "APPDATA", "LOCALAPPDATA", "ProgramData", "ProgramFiles", "COMSPEC", "PATHEXT"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const options = { env, cwd: home };
  assert.match(run(path.join(installation, "cli-bin", "octopus.exe"), ["--help"], options), /octopus doctor/);
  const codex = path.join(root, "bin", "codex.exe");
  const receipt = require(path.join(root, "bin", "codex-cli-receipt.json"));
  assert.equal(run(codex, ["--version"], { ...options, env: { ...env, CODEX_HOME: path.join(home, "codex-version") } }).trim(), "codex-cli " + receipt.version);

  const libraryRoot = path.join(root, "local-packages");
  const sourceRegistryRoot = path.join(libraryRoot, "registry");
  const engine = require(path.join(sourceRegistryRoot, "worker_environment_kind/browser_session/packages/octopus-browser-session-env/native/engine-mode.cjs"));
  const { electron: electronVersion } = require(path.join(root, "package.json")).devDependencies;
  const browser = engine.verifyBrowserEngine({
    resourcesRoot: path.join(installation, "resources"), executablePath: path.join(installation, "Octopus.exe"),
    isPackaged: true, architecture: process.arch, electronVersion,
  });
  assert.equal(browser.mode, "standard");
  const directory = path.join(root, "bin", "cua");
  const desktop = await load("windowsDesktopDriver").verifyWindowsDesktopDriver(directory);
  const driver = path.join(directory, "cua-driver.exe");
  const metadata = { ...options, env: { ...env, CUA_DRIVER_RS_TELEMETRY_ENABLED: "0", CUA_DRIVER_RS_UPDATE_CHECK: "0" } };
  assert.equal(run(driver, ["--version"], metadata).trim(), "cua-driver " + desktop.version);
  const catalog = JSON.parse(run(driver, ["dump-docs", "--type", "mcp"], metadata));
  assert.equal(catalog.version, desktop.version);
  const schema = name => {
    const matches = catalog.tools.filter(tool => tool.name === name);
    assert.equal(matches.length, 1, "Expected a single Windows desktop operation for " + name);
    return matches[0].input_schema.properties;
  };
  assert.ok(schema("launch_app").path);
  assert.ok(schema("get_window_state").tree_format.enum.includes("elements"));
  assert.ok(schema("click").capture_id);
  assert.ok(schema("set_value").element_token);
  for (const name of ["bring_to_front", "get_window_state", "click", "drag", "scroll", "type_text", "press_key", "hotkey", "set_value"]) {
    const fields = schema(name);
    assert.ok(fields.pid && fields.window_id, name + " must address a specific window");
    if (name !== "bring_to_front" && name !== "get_window_state") {
      assert.ok(fields.delivery_mode.enum.includes("foreground"), name + " must support foreground input");
    }
  }
  console.log("Verified the installed browser engine and Windows desktop driver contract");
  await require("./test-windows-provider-install.cjs").verifyProvider(root, home);
  await verifySetup(root, home, env, load);
  console.log(run(binary, ["doctor"], options).slice(-2000));
  verifyTriggers(root, home, options);
  await exerciseRuntime(load, binary, home, options, "First launch");
  await exerciseRuntime(load, binary, home, options, "Restart");
}

// Start the installed launcher from the unmodified runner. A parent that changes
// the default owner here would mask failures on Windows Server's Administrator.
function verifyCliLaunch(installation, home) {
  const cli = path.join(installation, "cli-bin", "octopus.exe");
  const invoke = command => JSON.parse(run(cli, ["--home", home, command, "--json"]));
  const started = invoke("up");
  try {
    const state = invoke("status");
    assert.equal(state.home, home);
    assert.equal(state.runtimeReady, true);
    assert.equal(state.pid, started.pid);
    assert.equal(state.clientReady, false);
  } finally {
    assert.equal(invoke("down").ok, true);
  }
  assert.equal(invoke("status").runtimeReady, false);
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

async function verifyDesktopSetup(destination, pack) {
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "Octopus первый запуск "));
  try {
    for (const args of [[], ["--reopen"]]) {
      const child = spawn(path.join(destination, "Octopus.exe"), [path.join(__dirname, "test-windows-desktop-setup.cjs"), pack, scratch, ...args], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: ["ignore", "inherit", "inherit"], windowsHide: true, timeout: 600000,
      });
      const [code, signal] = await once(child, "close");
      assert.equal(code, 0, `Desktop ${pack} ${args.length ? "reopen" : "setup"} failed (${signal || code})`);
    }
  } finally {
    await fs.promises.rm(scratch, { force: true, recursive: true, maxRetries: 5 });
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
  const priorPath = userPath();
  run(setup, [...silent, "/TASKS=clipath,!desktopicon", "/DIR=" + destination, "/LOG=" + path.join(root, "setup.log")]);
  const uninstaller = path.join(destination, "unins000.exe");
  const home = path.join(root, homeName);
  try {
    assert.ok(fs.existsSync(path.join(destination, "Octopus.exe")));
    const app = path.join(destination, "resources", "app");
    assert.deepEqual(fs.readFileSync(path.join(app, "LICENSE")), fs.readFileSync(path.join(__dirname, "../../LICENSE")));
    const notices = fs.readFileSync(path.join(app, "THIRD_PARTY_NOTICES.txt"), "utf8");
    assert.ok(notices.includes("OpenAI Codex") && notices.includes("Cua Driver (Windows)"));
    run("pwsh.exe", ["-NoProfile", "-NonInteractive", "-Command", [
      "$ErrorActionPreference = 'Stop'",
      "$user = [Security.Principal.WindowsIdentity]::GetCurrent().User",
      "foreach ($relative in @('resources\\app', 'resources\\app\\bin\\octopus.exe', 'resources\\app\\bin\\python\\python.exe')) {",
      "  $acl = Get-Acl -LiteralPath (Join-Path $env:OCTOPUS_TEST_INSTALL $relative)",
      "  if (!$acl.GetOwner([Security.Principal.SecurityIdentifier]).Equals($user)) { throw \"Wrong installer owner on $relative\" }",
      "}",
    ].join("\n")], { env: { ...process.env, OCTOPUS_TEST_INSTALL: destination } });
    const expected = [priorPath, path.join(destination, "cli-bin")].filter(Boolean).join(";");
    assert.ok(userPath() === expected, "Setup must append the CLI directory without rewriting existing PATH entries");
    verifyCliLaunch(destination, path.join(root, "CLI Home"));
    run(path.join(destination, "resources/app/bin/node.exe"), [path.join(__dirname, "test-windows-browser.cjs"), "--installed"], {
      stdio: ["ignore", "inherit", "inherit"],
    });
    run(path.join(destination, "resources/app/bin/node.exe"), [path.join(__dirname, "test-windows-desktop-host.cjs"), "--installed"], {
      stdio: ["ignore", "inherit", "inherit"],
    });
    run(path.join(destination, "Octopus.exe"), [path.join(__dirname, "test-windows-launch-terminal.cjs")], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: ["ignore", "inherit", "inherit"],
    });
    const setups = await Promise.allSettled(["codex", "headless"].map(pack => verifyDesktopSetup(destination, pack)));
    const failures = setups.filter(result => result.status === "rejected").map(result => result.reason);
    if (failures.length) throw new AggregateError(failures, "Windows desktop setup failed");
    run(path.join(destination, "resources/app/bin/node.exe"), [__filename, "--boot"], {
      stdio: ["ignore", "inherit", "inherit"], timeout: 480000,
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
