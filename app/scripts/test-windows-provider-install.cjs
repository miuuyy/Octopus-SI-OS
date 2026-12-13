"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execFileSync, spawn } = require("node:child_process");
const { once } = require("node:events");
const { createInterface } = require("node:readline");

function reader(file) {
  const program = [
    "$ErrorActionPreference='Stop'",
    "$acl=[IO.File]::GetAccessControl($env:OCTOPUS_CHECK_RECORD,[Security.AccessControl.AccessControlSections]::Access)",
    "$rules=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | Where-Object { $_.IdentityReference.Value -like 'S-1-15-2-*' })",
    "if($acl.AreAccessRulesProtected){throw 'A new run cannot inherit access from its root'}",
    "foreach($rule in $rules){if(!$rule.IsInherited -or $rule.AccessControlType -ne 'Allow' -or [int]$rule.FileSystemRights -ne 0x120089){throw 'Unexpected run record access'}}",
    "[Console]::Write($rules.Count)",
  ].join("\n");
  const count = execFileSync(path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", program],
    { env: { ...process.env, OCTOPUS_CHECK_RECORD: file }, windowsHide: true, encoding: "utf8" }).trim();
  assert.match(count, /^\d+$/);
  return Number(count);
}

async function verifyProvider(root, home) {
  const owner = path.join(root, "local-packages", "registry");
  const provider = path.join(owner, "interface", "world_provider_codex");
  const bin = path.join(provider, "packages/bin");
  const executable = path.join(bin, "codex.exe");
  const authority = require(path.join(provider, "life.json")).processes[0].authority;
  assert.equal(authority.allow_windows_registry_read, true);
  assert.ok(require(path.join(bin, "codex-cli-receipt.json")).windows_source);
  const storage = require(path.join(root, "electron/windowsStorage.cjs"));
  const account = path.join(home, "Provider profile");
  const runs = path.join(home, "Records");
  storage.privateDirectorySync(account);
  storage.privateDirectorySync(runs);
  const policy = {
    read: [runs], write: [account], execute: [executable, path.join(bin, "codex-code-mode-host.exe")],
    read_exact: [], write_exact: [], execute_exact: [], metadata_parents: [], deny_write: [], directories: [],
    registry_read: authority.allow_windows_registry_read,
    local_ipc: authority.allow_local_ipc,
    network: authority.allow_network,
    application_launch: false, delegate: false, process_signals: false,
  };
  const child = spawn(path.join(root, "bin/octopus-windows-process-authority.exe"),
    [JSON.stringify(policy), executable, "app-server"], {
      windowsHide: true, cwd: account, stdio: ["pipe", "pipe", "inherit"],
      env: { ...process.env, CODEX_HOME: account, TEMP: account, TMP: account },
    });
  const exit = once(child, "exit");
  const lines = createInterface({ input: child.stdout });
  const watchdog = setTimeout(() => child.kill(), 60000);
  const record = path.join(runs, "record.json");
  try {
    child.stdin.write(JSON.stringify({
      id: 1, method: "initialize", params: {
        clientInfo: { name: "octopus", title: "Octopus", version: require(path.join(root, "package.json")).version },
        capabilities: { experimentalApi: true },
      },
    }) + "\n");
    let initialized = false;
    for await (const line of lines) {
      const response = JSON.parse(line);
      if (response.id !== 1) continue;
      assert.ok(response.result?.userAgent, "The isolated Codex app server must initialize");
      const opened = fs.statSync(response.result.codexHome, { bigint: true });
      const expected = fs.statSync(account, { bigint: true });
      assert.ok(opened.isDirectory() && opened.dev === expected.dev && opened.ino === expected.ino);
      initialized = true;
      break;
    }
    assert.ok(initialized, "Codex closed its output before initialization");
    child.stdin.write(JSON.stringify({ method: "initialized", params: {} }) + "\n");
    const publisher = require(path.join(root, "electron/packageStorage.cjs")).createPackageStoragePublisher(owner, root, home);
    let expectedBeforeHash = null;
    for (const content of ["{}", '{"version":2}']) {
      const [receipt] = await publisher.publishFiles([{ filePath: record, tag: "record", content, expectedBeforeHash }]);
      assert.equal(receipt.outcome, "applied");
      assert.equal(reader(record), 1);
      expectedBeforeHash = createHash("sha256").update(content).digest("hex");
    }
  } finally {
    child.stdin.end();
    const [code] = await exit.finally(() => clearTimeout(watchdog));
    assert.equal(code, 0, "The isolated Codex app server did not exit cleanly");
  }
  assert.equal(reader(record), 0, "The process retained access after shutdown");
  console.log("The installed Codex provider initialized in AppContainer. New and replaced records followed the reader lifetime.");
}

module.exports = { verifyProvider };
