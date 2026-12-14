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

async function verifyStream(owner, home) {
  const streams = require(path.join(owner, "interface/world_operator_chat/client/turnStreams.cjs"));
  const runRoot = path.join(home, "Потоки");
  const turnRoot = path.join(runRoot, streams.streamIdentityHash(["thread", "turn"]));
  const body = path.join(turnRoot, "turn-stream.body.jsonl");
  const manifest = path.join(turnRoot, "turn-stream.artifact.json");
  fs.mkdirSync(turnRoot, { recursive: true });
  const header = {
    type: "header", schema_version: 1, seq: 0, provider_interface: "world_provider_codex",
    run: "run_home", thread_id: "thread", turn_id: "turn", opened_source_movement_seq: 0, opened_at_unix_ms: 1,
  };
  const row = {
    type: "event", seq: 1, source_movement_seq: 0, recorded_at_unix_ms: 2,
    label: "agent.message.delta", payload: { text: "Ответ" },
  };
  fs.writeFileSync(body, JSON.stringify(header) + "\n" + JSON.stringify(row) + "\n");
  const read = payload_path => {
    fs.writeFileSync(manifest, JSON.stringify({ label: "turn.stream", payload_path }));
    return streams.readOpenOperatorTurnStream({
      runRoot, runId: header.run, liveContext: { providerInterfaceId: header.provider_interface },
      cursors: new Map(), limit: 2, waitMs: 500,
    });
  };
  for (const file of [body, path.toNamespacedPath(body)]) {
    const batch = await read(file);
    try {
      assert.deepEqual(batch.events.map(event => event.payload.text), ["Ответ"]);
    } finally {
      streams.cancelChanges(batch.changes);
    }
  }
  for (const file of [path.join(runRoot, "turn-stream.body.jsonl"), turnRoot + "\\other\\..\\turn-stream.body.jsonl"]) {
    await assert.rejects(read("\\\\?\\" + file), /outside its exact turn directory/);
  }
  fs.rmSync(runRoot, { recursive: true });
}

async function verifyProvider(root, home) {
  const owner = path.join(root, "local-packages", "registry");
  await verifyStream(owner, home);
  const provider = path.join(owner, "interface", "world_provider_codex");
  const bin = path.join(provider, "packages/bin");
  const executable = path.join(bin, "codex.exe");
  const authority = require(path.join(provider, "life.json")).processes[0].authority;
  assert.equal(authority.allow_windows_registry_read, true);
  assert.equal(authority.allow_windows_identity_services, true);
  assert.ok(require(path.join(bin, "codex-cli-receipt.json")).windows_source);
  const storage = require(path.join(root, "electron/windowsStorage.cjs"));
  const account = path.join(home, "Профиль Windows");
  const runs = path.join(home, "Records");
  storage.privateDirectorySync(account);
  storage.privateDirectorySync(runs);
  const policy = {
    read: [runs], write: [account], execute: [executable, path.join(bin, "codex-code-mode-host.exe")],
    read_exact: [], write_exact: [], execute_exact: [], metadata_parents: [], deny_write: [], directories: [],
    registry_read: authority.allow_windows_registry_read,
    identity_services: authority.allow_windows_identity_services,
    local_ipc: authority.allow_local_ipc,
    network: authority.allow_network,
    application_launch: false, delegate: false, process_signals: false,
  };

  const temporary = path.join(account, "tmp");
  fs.mkdirSync(temporary);
  async function withServer(check) {
    const child = spawn(path.join(root, "bin/octopus-windows-process-authority.exe"),
      [JSON.stringify(policy), executable, "app-server",
        "-c", "project_doc_max_bytes=0", "-c", "features.plugins=false", "-c", "features.shell_snapshot=false",
        "-c", "skills.include_instructions=false", "-c", "skills.bundled.enabled=false",
        "-c", 'model_provider="fixture"',
        "-c", 'model_providers.fixture={name="Octopus installed provider check",base_url="http://127.0.0.1:1/v1",wire_api="responses",supports_websockets=false}',
      ], {
        windowsHide: true, cwd: account, stdio: ["pipe", "pipe", "inherit"],
        env: {
          SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, LOCALAPPDATA: process.env.LOCALAPPDATA,
          USERPROFILE: account, CODEX_HOME: account, TEMP: temporary, TMP: temporary,
        },
      });
    const exit = once(child, "exit");
    const lines = createInterface({ input: child.stdout });
    const replies = lines[Symbol.asyncIterator]();
    const watchdog = setTimeout(() => child.kill(), 90000);
    let sequence = 0;
    async function request(method, params) {
      const id = ++sequence;
      child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
      for (;;) {
        const { value, done } = await replies.next();
        assert.equal(done, false, "Codex closed output during " + method);
        const response = JSON.parse(value);
        if (response.id !== id) continue;
        if (response.error) throw new Error(method + ": " + response.error.message);
        return response.result;
      }
    }
    try {
      const initialized = await request("initialize", {
        clientInfo: { name: "octopus", title: "Octopus", version: require(path.join(root, "package.json")).version },
        capabilities: { experimentalApi: true },
      });
      assert.ok(initialized.userAgent, "The isolated Codex app server must initialize");
      const opened = fs.statSync(initialized.codexHome, { bigint: true });
      const expected = fs.statSync(account, { bigint: true });
      assert.ok(opened.isDirectory() && opened.dev === expected.dev && opened.ino === expected.ino);
      child.stdin.write(JSON.stringify({ method: "initialized", params: {} }) + "\n");
      return await check(request);
    } finally {
      child.stdin.end();
      const [code] = await exit.finally(() => clearTimeout(watchdog));
      lines.close();
      assert.equal(code, 0, "The isolated Codex app server did not exit cleanly");
    }
  }
  const record = path.join(runs, "record.json");

  const options = { sandbox: "read-only", approvalPolicy: "never" };
  const message = "Проверка сохраненной истории";
  const threadId = await withServer(async request => {
    const publisher = require(path.join(root, "electron/packageStorage.cjs")).createPackageStoragePublisher(owner, root, home);
    let expectedBeforeHash = null;
    for (const content of ["{}", '{"version":2}']) {
      const [receipt] = await publisher.publishFiles([{ filePath: record, tag: "record", content, expectedBeforeHash }]);
      assert.equal(receipt.outcome, "applied");
      assert.equal(reader(record), 1);
      expectedBeforeHash = createHash("sha256").update(content).digest("hex");
    }
    const { thread } = await request("thread/start", { cwd: account, ephemeral: false, ...options });
    assert.ok(thread.id);
    await request("thread/inject_items", { threadId: thread.id, items: [
      { type: "message", role: "user", content: [{ type: "input_text", text: message }] },
    ] });
    return thread.id;
  });
  assert.equal(reader(record), 0, "The process retained access after shutdown");
  await withServer(async request => {
    const resumed = await request("thread/resume", { threadId, excludeTurns: true, ...options });
    assert.equal(resumed.thread.id, threadId);
    const metadata = await request("thread/read", { threadId, includeTurns: false });
    assert.equal(metadata.thread.id, threadId);
    if (resumed.thread.path && metadata.thread.path) {
      assert.equal(resumed.thread.path, metadata.thread.path, "The provider requires the same history path on resume and read");
    }
    const loaded = await request("thread/read", { threadId, includeTurns: true });
    assert.equal(loaded.thread.id, threadId);
    const history = fs.realpathSync.native(loaded.thread.path);
    const sessions = fs.realpathSync.native(path.join(account, "sessions"));
    assert.ok(history.startsWith(sessions + path.sep), "Codex opened history outside its assigned profile");
    assert.ok(fs.readFileSync(history, "utf8").includes(message), "Codex did not retain the recorded input");
  });
  assert.equal(reader(record), 0, "The resumed provider retained access after shutdown");
  console.log("The installed provider reopened saved history in a new AppContainer and released its run records.");
}

module.exports = { verifyProvider };
