"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { test, after } = require("node:test");

const {
  buildMacUpdateWorkerScript,
  compareVersions,
  createClientUpdateController,
  createUpdateDownloader,
  expectedChecksum,
  macApplicationPath,
  releaseAssetName,
  validateReleaseAssetUrl,
  validateReleasePageUrl,
} = require("../electron/clientUpdater.cjs");
const {
  archiveHomeDirectory,
  clearPreviousHomeRecord,
  inspectHomeUpdateConflicts,
  readPreviousHomeRecord,
  releaseBodyRequestsFreshHome,
} = require("../electron/homeConflict.cjs");
const { estimateSetupStorage } = require("../electron/setupStorageEstimate.cjs");

const tempRoots = [];
after(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
});

function makeTempRoot(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

function makeFakeBundle(root) {
  const appDir = path.join(root, "Octopus.app");
  const bin = path.join(appDir, "Contents", "MacOS", "Octopus");
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return { appDir, executablePath: bin };
}

test("version comparison and release asset URL validation fail closed", () => {
  assert.equal(compareVersions("0.1.1", "0.1.0"), 1);
  assert.equal(compareVersions("0.1.0", "0.1.0"), 0);
  assert.equal(compareVersions("0.1.0", "0.2.0"), -1);
  assert.equal(releaseAssetName("0.1.1", "darwin", "arm64"), "Octopus-0.1.1-macos-arm64.dmg");
  assert.equal(releaseAssetName("0.1.1", "linux", "x64"), null);

  const assetUrl = validateReleaseAssetUrl(
    "https://github.com/miuuyy/Octopus-SI-OS/releases/download/v0.1.1/Octopus-0.1.1-macos-arm64.dmg",
    "0.1.1",
    "Octopus-0.1.1-macos-arm64.dmg",
  );
  assert.match(assetUrl, /v0\.1\.1\/Octopus-0\.1\.1-macos-arm64\.dmg$/);
  assert.throws(() => validateReleaseAssetUrl("https://evil.example/v0.1.1/Octopus-0.1.1-macos-arm64.dmg", "0.1.1", "Octopus-0.1.1-macos-arm64.dmg"));
  assert.throws(() => validateReleaseAssetUrl("http://github.com/miuuyy/Octopus-SI-OS/releases/download/v0.1.1/checksums.txt", "0.1.1", "checksums.txt"));
  assert.equal(validateReleasePageUrl("https://evil.example/phish"), "https://github.com/miuuyy/Octopus-SI-OS/releases");
  assert.equal(
    validateReleasePageUrl("https://github.com/miuuyy/Octopus-SI-OS/releases/tag/v0.1.1"),
    "https://github.com/miuuyy/Octopus-SI-OS/releases/tag/v0.1.1",
  );
  assert.equal(
    expectedChecksum(`${"a".repeat(64)}  Octopus-0.1.1-macos-arm64.dmg\n`, "Octopus-0.1.1-macos-arm64.dmg"),
    "a".repeat(64),
  );
  assert.throws(() => expectedChecksum("bad", "Octopus-0.1.1-macos-arm64.dmg"));
  assert.equal(macApplicationPath("/Applications/Octopus.app/Contents/MacOS/Octopus"), "/Applications/Octopus.app");
});

test("downloader handles bare EventEmitter responses, ETag 304, file streaming, and GitHub rate-limit headers", async () => {
  const root = makeTempRoot("oct-dl-");
  const seenHeaders = [];
  let mode = "ok";
  const downloader = createUpdateDownloader((options) => {
    seenHeaders.push(options.headers);
    const req = new EventEmitter();
    req.abort = () => req.emit("abort");
    req.followRedirect = () => {};
    req.end = () => {
      const res = new EventEmitter();
      if (mode === "ok") {
        res.statusCode = 200;
        res.headers = { etag: 'W/"rel-1"' };
        queueMicrotask(() => {
          req.emit("response", res);
          res.emit("data", Buffer.from(JSON.stringify({ tag_name: "v0.1.1", assets: [] })));
          res.emit("end");
        });
      } else if (mode === "not-modified") {
        res.statusCode = 304;
        res.headers = { etag: 'W/"rel-1"' };
        queueMicrotask(() => req.emit("response", res));
      } else if (mode === "file") {
        res.statusCode = 200;
        res.headers = { "content-length": "12" };
        queueMicrotask(() => {
          req.emit("response", res);
          res.emit("data", Buffer.from("hello "));
          setImmediate(() => {
            res.emit("data", Buffer.from("world!"));
            res.emit("end");
          });
        });
      } else {
        res.statusCode = 429;
        res.headers = { "retry-after": "120" };
        queueMicrotask(() => req.emit("response", res));
      }
    };
    return req;
  });

  const first = await downloader.fetchReleaseJson("https://api.github.com/repos/miuuyy/Octopus-SI-OS/releases/latest", null);
  assert.equal(first.notModified, false);
  assert.equal(first.etag, 'W/"rel-1"');

  mode = "not-modified";
  const second = await downloader.fetchReleaseJson("https://api.github.com/repos/miuuyy/Octopus-SI-OS/releases/latest", first.etag);
  assert.equal(second.notModified, true);
  assert.equal(seenHeaders[1]["If-None-Match"], 'W/"rel-1"');

  mode = "file";
  const dest = path.join(root, "payload.bin");
  const progress = [];
  await downloader.downloadFile("https://github.com/miuuyy/Octopus-SI-OS/releases/download/v0.1.1/test.bin", dest, {
    onProgress: (entry) => progress.push(entry),
  });
  assert.equal(fs.readFileSync(dest, "utf8"), "hello world!");
  assert.ok(progress.some((entry) => entry.downloadedBytes === 12));

  mode = "rate-limit";
  await assert.rejects(
    () => downloader.fetchReleaseJson("https://api.github.com/repos/miuuyy/Octopus-SI-OS/releases/latest", null),
    (error) => {
      assert.match(error.message, /GitHub temporarily limited/);
      assert.ok(Number.isSafeInteger(error.retryAt) && error.retryAt > Date.now());
      return true;
    },
  );
});

test("conflict detection ignores boilerplate wording and catches real runtime/CLI conflicts", async () => {
  const root = makeTempRoot("oct-conflict-");
  const home = path.join(root, "home");
  const staged = path.join(root, "staged", "Octopus.app");
  fs.mkdirSync(path.join(home, "registry", "interface", "world_provider_codex", "packages", "bin"), { recursive: true });
  fs.mkdirSync(path.join(staged, "Contents", "Resources", "app", "bin"), { recursive: true });

  assert.equal(
    releaseBodyRequestsFreshHome("Persisted formats can still change between releases, and an incompatible release asks for a fresh Home."),
    false,
  );
  assert.equal(releaseBodyRequestsFreshHome("This release requires a fresh Home."), true);
  assert.equal(releaseBodyRequestsFreshHome("<!-- octopus:fresh-home-required -->"), true);

  fs.writeFileSync(
    path.join(home, "registry", "interface", "world_provider_codex", "packages", "bin", "codex-cli-receipt.json"),
    JSON.stringify({ version: "0.171.0" }),
  );
  fs.writeFileSync(
    path.join(staged, "Contents", "Resources", "app", "bin", "codex-cli-receipt.json"),
    JSON.stringify({ version: "0.171.0" }),
  );

  fs.mkdirSync(path.join(staged, "Contents", "Resources", "app", "local-packages", "registry"), { recursive: true });
  let seenDoctorRoots = null;
  const clean = await inspectHomeUpdateConflicts({
    currentHome: home,
    stagedAppPath: staged,
    releaseBody: "Persisted formats can still change between releases, and an incompatible release asks for a fresh Home.",
    runRuntimeDoctor: async () => ({ ok: true, detail: "" }),
    runClientDoctor: async ({ roots }) => {
      seenDoctorRoots = roots;
      return { findings: [] };
    },
  });
  assert.equal(clean.hasConflict, false);
  assert.equal(seenDoctorRoots?.stateRoot, path.join(home, "client", "package-state"));

  fs.writeFileSync(
    path.join(staged, "Contents", "Resources", "app", "bin", "codex-cli-receipt.json"),
    JSON.stringify({ version: "0.172.0" }),
  );
  const conflicted = await inspectHomeUpdateConflicts({
    currentHome: home,
    stagedAppPath: staged,
    releaseBody: "",
    runRuntimeDoctor: async () => ({ ok: false, detail: "ledger schema mismatch" }),
  });
  assert.equal(conflicted.hasConflict, true);
  assert.equal(conflicted.reasons.length, 2);
  assert.match(conflicted.proposedArchivePath, /home-previous-/);
});

test("update controller pauses on Home conflict, supports Cancel and Continue, and generates valid worker script", async () => {
  const root = makeTempRoot("oct-updater-");
  const { executablePath } = makeFakeBundle(root);
  const home = path.join(root, "octopus-home");
  fs.mkdirSync(path.join(home, "registry"), { recursive: true });
  fs.writeFileSync(path.join(home, "registry", "marker.json"), "{}\n");
  const recordPath = path.join(root, "app-support", "previous-home.json");
  const dmgBytes = Buffer.from("synthetic-dmg-payload");
  const dmgSha = crypto.createHash("sha256").update(dmgBytes).digest("hex");

  const states = [];
  const spawnedScripts = [];
  let quitRequested = 0;

  const controller = createClientUpdateController({
    currentVersion: "0.1.0",
    platform: "darwin",
    arch: "arm64",
    packaged: true,
    executablePath,
    logsDirectory: path.join(root, "logs"),
    resolveHome: () => home,
    previousHomeRecordPath: recordPath,
    stopRuntime: async () => ({ stopped: true, pid: null }),
    requestQuitForUpdate: () => { quitRequested += 1; },
    publish: (state) => states.push(state),
    recheckIntervalMs: 0,
    dependencies: {
      fetchRelease: async () => ({
        notModified: false,
        etag: '"v0.1.1"',
        release: {
          tag_name: "v0.1.1",
          html_url: "https://github.com/miuuyy/Octopus-SI-OS/releases/tag/v0.1.1",
          body: "Bug fixes and updater.",
          assets: [
            {
              name: "Octopus-0.1.1-macos-arm64.dmg",
              size: dmgBytes.length,
              browser_download_url: "https://github.com/miuuyy/Octopus-SI-OS/releases/download/v0.1.1/Octopus-0.1.1-macos-arm64.dmg",
            },
            {
              name: "checksums.txt",
              browser_download_url: "https://github.com/miuuyy/Octopus-SI-OS/releases/download/v0.1.1/checksums.txt",
            },
          ],
        },
      }),
      downloadText: async () => `${dmgSha}  Octopus-0.1.1-macos-arm64.dmg\n`,
      downloadFile: async (_url, destination, { onProgress }) => {
        fs.writeFileSync(destination, dmgBytes);
        onProgress?.({ downloadedBytes: dmgBytes.length, totalBytes: dmgBytes.length });
      },
      extractMacDmg: (_dmgPath, _mountRoot, stagedAppPath) => {
        const bin = path.join(stagedAppPath, "Contents", "MacOS", "Octopus");
        fs.mkdirSync(path.dirname(bin), { recursive: true });
        fs.writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        return stagedAppPath;
      },
      inspectHomeUpdateConflicts: async () => ({
        hasConflict: true,
        reasons: ["Synthetic database schema conflict."],
        proposedArchivePath: path.join(root, "octopus-home-previous-20261208-000000"),
      }),
      spawnWorker: (scriptPath) => {
        spawnedScripts.push(fs.readFileSync(scriptPath, "utf8"));
        return { pid: 999999, kill() {}, unref() {} };
      },
    },
  });

  const checked = await controller.checkNow();
  assert.equal(checked.status, "available");
  assert.equal(checked.version, "0.1.1");

  const paused = await controller.startUpdate();
  assert.equal(paused.status, "conflict_warning");
  assert.equal(quitRequested, 0);
  assert.deepEqual(paused.conflictReasons, ["Synthetic database schema conflict."]);

  const cancelled = controller.cancelUpdate();
  assert.equal(cancelled.status, "available");
  assert.equal(fs.existsSync(recordPath), false);

  await controller.startUpdate();
  const result = await controller.confirmConflictAndContinue();
  assert.equal(result.installing, true);
  assert.equal(quitRequested, 1);
  assert.equal(spawnedScripts.length, 1);
  assert.match(spawnedScripts[0], /ARCHIVE_SRC=/);
  const syntax = spawnSync("/bin/sh", ["-n", "-c", spawnedScripts[0]], { encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);
  assert.ok(states.some((entry) => entry.status === "downloading"));
  assert.ok(states.some((entry) => entry.status === "conflict_warning"));
  assert.ok(states.some((entry) => entry.status === "installing"));

  controller.dispose();
});

test("archiveHomeDirectory preserves Home and persists verifiable previous-home record", async () => {
  const root = makeTempRoot("oct-archive-");
  const home = path.join(root, "current-home");
  const recordPath = path.join(root, "app-support", "previous-home.json");
  fs.mkdirSync(path.join(home, "state"), { recursive: true });
  fs.writeFileSync(path.join(home, "state", "keep.txt"), "important data\n");

  const record = await archiveHomeDirectory({
    currentHome: home,
    fromVersion: "0.1.0",
    toVersion: "0.1.1",
    reasons: ["Incompatible persisted Home state."],
    recordPath,
    stopRuntime: async () => ({ stopped: true, pid: null }),
  });
  assert.equal(fs.existsSync(home), false);
  assert.equal(fs.readFileSync(path.join(record.previousHome, "state", "keep.txt"), "utf8"), "important data\n");

  const loaded = readPreviousHomeRecord(recordPath);
  assert.equal(loaded?.previousHome, record.previousHome);
  assert.equal(loaded?.toVersion, "0.1.1");
  clearPreviousHomeRecord(recordPath);
  assert.equal(readPreviousHomeRecord(recordPath), null);
});

test("estimateSetupStorage measures package sizes and optional Antigravity server bytes", async () => {
  const root = makeTempRoot("oct-storage-");
  const baseline = path.join(root, "baseline");
  const localReg = path.join(root, "local-reg");
  const library = path.join(root, "library");
  fs.mkdirSync(path.join(baseline, "ee_template"), { recursive: true });
  fs.writeFileSync(path.join(baseline, "ee_template", "root.json"), Buffer.alloc(1024));

  fs.mkdirSync(path.join(localReg, "interface", "world_provider_codex", "packages", "octopus-provider-codex", "opencodex-bridge", "bin"), { recursive: true });
  fs.writeFileSync(path.join(localReg, "interface", "world_provider_codex", "packages", "blob.bin"), Buffer.alloc(4096));
  fs.writeFileSync(
    path.join(localReg, "interface", "world_provider_codex", "packages", "octopus-provider-codex", "opencodex-bridge", "antigravity-acp.json"),
    JSON.stringify({
      assets: {
        "darwin-arm64": {
          archive_bytes: 100_000_000,
          executable_bytes: 180_000_000,
          harness_bytes: 130_000_000,
        },
      },
    }),
  );

  fs.mkdirSync(path.join(localReg, "interface", "world_provider_antigravity"), { recursive: true });
  fs.writeFileSync(
    path.join(localReg, "interface", "world_provider_antigravity", "interface.json"),
    JSON.stringify({
      id: "world_provider_antigravity",
      interface_driver_config: {
        private_config: {
          account_bridge: "interface://world_provider_codex/packages/octopus-provider-codex/opencodex-bridge/bin/octopus-opencodex-bridge",
          opencodex: { oauth_provider: "antigravity-acp" },
        },
      },
    }),
  );

  fs.mkdirSync(path.join(library, "packages"), { recursive: true });
  fs.writeFileSync(
    path.join(library, "packages", "world_provider_codex.json"),
    JSON.stringify({
      id: "world_provider_codex",
      members: [{ registry_kind: "interface", owner: "world_provider_codex" }],
    }),
  );

  const estimate = await estimateSetupStorage({
    baselineRegistryRoot: baseline,
    localPackageRegistryRoot: localReg,
    libraryRoot: library,
    octopusHome: path.join(root, "future-home"),
    platform: "darwin",
    arch: "arm64",
  });
  assert.equal(estimate.baselineBytes, 1024);
  assert.ok(estimate.packageBytesById.world_provider_codex >= 4096);
  assert.deepEqual(estimate.providerDownloadById.world_provider_antigravity, {
    downloadBytes: 100_000_000,
    installedBytes: 310_000_000,
  });
  assert.ok(typeof estimate.availableBytes === "number" && estimate.availableBytes > 0);
});

test("buildMacUpdateWorkerScript passes shell syntax verification", () => {
  const script = buildMacUpdateWorkerScript({
    version: "0.1.1",
    parentPid: 12345,
    runtimePid: 67890,
    sourceApp: "/tmp/stage/Octopus.app",
    targetApp: "/Applications/Octopus.app",
    tempRoot: "/tmp/octopus-update-1",
    logPath: "/Users/test/.octopus/client/logs/octopus-update.log",
    archiveHomeSource: "/Users/test/.octopus",
    archiveHomeDest: "/Users/test/.octopus-previous-20261208-000000",
  });
  const syntax = spawnSync("/bin/sh", ["-n", "-c", script], { encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);
});
