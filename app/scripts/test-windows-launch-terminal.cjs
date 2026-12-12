"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Windows Server may assign new files to Administrators. Configuring the
// client must leave existing files alone, including any refused by the ACL check.
function verifyFileOwner(storage, root, scratch) {
  const native = storage.nativeWindowsStorage();
  const directory = path.join(scratch, "Owner");
  storage.privateDirectorySync(directory);
  const original = path.join(directory, "original");
  fs.writeFileSync(original, "");
  const check = () => {
    try {
      native.assertPrivate(original);
      return true;
    } catch (error) {
      if (error.code === "EACCES" && error.message.includes("1307")) return false;
      throw error;
    }
  };
  const wasPrivate = check();
  native.configureFileOwner();
  native.configureFileOwner();
  assert.equal(check(), wasPrivate, "Startup must preserve ownership checks on existing files");
  const childFile = path.join(directory, "child");
  execFileSync(path.join(root, "bin", "node.exe"), [
    "-e", "require('node:fs').writeFileSync(process.argv[1], '')", childFile,
  ], { windowsHide: true });
  native.assertPrivate(childFile);
}

// Use the packaged Electron binary in Node mode to exercise the native modules
// and real PowerShell terminal with an isolated Home and no renderer.
async function verifyLaunch() {
  assert.equal(process.platform, "win32");
  assert.ok(process.versions.electron);
  const root = path.join(path.dirname(process.execPath), "resources", "app");
  const load = name => require(path.join(root, "electron", name + ".cjs"));
  const storage = load("windowsStorage");
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "Octopus launch "));
  try {
    verifyFileOwner(storage, root, scratch);
    await verifyTerminal(root, load, storage, scratch);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function verifyPowerShellTab(terminal, cwd) {
  const owner = { scope: "access", token: "test", senderId: 1 };
  const request = { terminalId: "user-tab", cwd };
  const first = terminal.open(owner, request);
  await once(terminal, "data", { signal: AbortSignal.timeout(10000) });
  assert.ok(terminal.openExisting(owner, request).pid > 0);
  const exited = once(terminal, "exit", { signal: AbortSignal.timeout(10000) });
  terminal.write(owner, request.terminalId, first.sessionId, "exit 0\r");
  assert.equal((await exited)[0].sessionId, first.sessionId);
  const next = terminal.open(owner, request);
  assert.notEqual(next.sessionId, first.sessionId);
  assert.throws(() => terminal.write(owner, request.terminalId, first.sessionId, "\r"), /missing or stale/);
  assert.equal(terminal.closeDocument(owner.senderId), 1);
  assert.equal(terminal.close(owner, request.terminalId), false);
  await terminal.terminate(10000);
}

async function verifyTerminal(root, load, storage, scratch) {
  const host = load("hostPlatform");
  const selection = load("clientLaunchSelection");
  const { createEnvironment } = require(path.join(root, "cli", "environment.cjs"));
  const home = path.join(scratch, "Home");
  const selectionPath = path.join(scratch, "Settings", "launch.json");
  const terminal = load("terminalHost").createTerminalHost();
  const environment = createEnvironment({ home, installationRoot: root });
  const monitor = load("runtimeHost").createRuntimeHost({
    home: () => home, sourceRegistry: () => environment.sourceRegistry,
    runtimeBinary: () => environment.runtimeBinary, launchCwd: () => os.homedir(),
    launchCommand: () => host.windowsRuntimeCommand(path.join(path.dirname(process.execPath), "cli-bin", "octopus.exe")),
    launchEnv: () => environment.launchEnv,
    endpoint: () => environment.endpoint.slice(7),
  });
  try {
    await verifyPowerShellTab(terminal, scratch);
    storage.privateDirectorySync(home);
    storage.preparePublicationLock(home);
    fs.mkdirSync(path.join(home, "client", "logs"), { recursive: true });
    selection.saveClientLaunchSelection(selectionPath, { home, codexHome: environment.codexHome });
    assert.equal(selection.resolveClientLaunchSelection({ selectionPath, userRoot: scratch, env: {} }).home, home);
    await environment.recoverStoppedTransactions();
    storage.nativeWindowsStorage().assertPrivate(path.join(home, "client", "package-state", "maintenance-lock.sqlite"));
    const state = await monitor.probe();
    assert.equal(state.phase, "unmanaged");
    const owner = { scope: "launch", senderId: 1 };
    const opened = terminal.open(owner, {
      terminalId: "launch", cwd: state.launchCwd, env: state.launchEnv,
      preparedCommand: state.launchCommand, cols: 100, rows: 32,
    });
    assert.ok(opened.running);
    assert.equal(terminal.prepareLaunchCommand(), 1);
    await terminal.submitPreparedLaunchCommand();
    try {
      assert.equal((await monitor.waitUntilReady(90000)).ready, true);
    } catch (error) {
      const snapshot = terminal.openExisting(owner, { terminalId: "launch" });
      const output = require("node:util").stripVTControlCharacters(snapshot?.transcript ?? "");
      throw new Error(error.message + "\n" + output.slice(-1400), { cause: error });
    }
    let exited = false;
    terminal.once("exit", () => { exited = true; });
    await terminal.terminate(10000);
    assert.equal(exited, true, "PowerShell must exit before the shutdown timeout");
    assert.equal((await monitor.probe()).ready, true, "Closing PowerShell must preserve the running Home");
  } finally {
    if ((await monitor.probe()).pid) {
      assert.equal((await environment.down()).ok, true);
      assert.ok(await monitor.waitUntilStopped());
    }
    monitor.close();
    await terminal.terminate();
    environment.close();
  }
}

verifyLaunch().then(() => {
  const timeout = setTimeout(() => { throw new Error("Windows terminal cleanup left the client process running"); }, 10000);
  timeout.unref();
  process.once("beforeExit", () => {
    clearTimeout(timeout);
    console.log("Windows terminal closed PowerShell, released its output worker and preserved the running Home until shutdown");
  });
}).catch(error => { console.error(error); process.exitCode = 1; });
