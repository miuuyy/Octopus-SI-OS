"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { EventEmitter, once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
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
  acquireHomeUpdateLock,
  archiveHomeDirectory,
  clearPreviousHomeRecord,
  inspectHomeUpdateConflicts,
  readPreviousHomeRecord,
  releaseBodyRequestsFreshHome,
  writePreviousHomeRecord,
} = require("../electron/homeConflict.cjs");
const { estimateSetupStorage } = require("../electron/setupStorageEstimate.cjs");

const tempRoots = [];
after(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
});

function makeTempRoot(prefix) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), prefix));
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

test("Windows offers the exact release page only for an uploaded matching installer and cannot install silently", async () => {
  const name = releaseAssetName("0.1.1", "win32", "x64");
  assert.equal(name, "Octopus-0.1.1-windows-x64-setup.exe");
  assert.equal(releaseAssetName("0.1.1", "win32", "arm64"), null);
  const base = "https://github.com/miuuyy/Octopus-SI-OS/releases";
  const installer = { name, size: 1000, state: "uploaded", browser_download_url: `${base}/download/v0.1.1/${name}` };
  const release = { tag_name: "v0.1.1", html_url: "https://example.org/", assets: [] };
  const checks = [];
  const updater = createClientUpdateController({
    platform: "win32", arch: "x64", currentVersion: "0.1.0", packaged: true, retryDelaysMs: [],
    dependencies: { fetchRelease: async etag => {
      checks.push(etag);
      return etag ? { notModified: true } : { etag: "release", release };
    } },
  });
  try {
    for (const assets of [[], [{ ...installer, state: "starter" }], [installer, installer],
      [{ ...installer, browser_download_url: installer.browser_download_url.replace("v0.1.1", "v0.1.2") }]]) {
      release.assets = assets;
      assert.equal((await updater.checkNow()).status, "error");
    }
    release.assets = [installer];
    const available = await updater.checkNow();
    assert.equal(available.status, "available");
    assert.equal(available.releaseUrl, `${base}/tag/v0.1.1`);
    assert.equal(validateReleasePageUrl(installer.browser_download_url), base);
    assert.deepEqual(await updater.checkNow(), available);
    assert.deepEqual(checks, [null, null, null, null, null, "release"]);
    await assert.rejects(updater.startUpdate(), /Windows installer/);
  } finally { updater.dispose(); }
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

function makeUpdateController() {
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
  const hooks = { quitRequested: 0, runtimeStopped: false, workerStarts: false, inspections: 0 };

  const controller = createClientUpdateController({
    currentVersion: "0.1.0",
    platform: "darwin",
    arch: "arm64",
    packaged: true,
    executablePath,
    logsDirectory: path.join(root, "logs"),
    resolveHome: () => home,
    previousHomeRecordPath: recordPath,
    stopRuntime: async () => ({ stopped: await hooks.runtimeStopped, pid: null }),
    requestQuitForUpdate: () => { hooks.quitRequested += 1; },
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
        hooks.progress = onProgress;
        fs.writeFileSync(destination, dmgBytes);
        onProgress?.({ downloadedBytes: dmgBytes.length, totalBytes: dmgBytes.length });
      },
      extractMacDmg: async (_dmgPath, _mountRoot, stagedAppPath) => {
        const bin = path.join(stagedAppPath, "Contents", "MacOS", "Octopus");
        fs.mkdirSync(path.dirname(bin), { recursive: true });
        fs.writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        await hooks.detach?.();
        return stagedAppPath;
      },
      inspectHomeUpdateConflicts: async () => {
        hooks.inspections++;
        return {
          hasConflict: true,
          reasons: ["Synthetic database schema conflict."],
          proposedArchivePath: path.join(root, "octopus-home-previous-20261208-000000"),
        };
      },
      spawnWorker: async (scriptPath) => {
        if (!hooks.workerStarts) throw new Error("Worker could not start");
        spawnedScripts.push(fs.readFileSync(scriptPath, "utf8"));
        return { pid: 999999, kill() {}, unref() {} };
      },
    },
  });
  return { controller, hooks, recordPath, states, spawnedScripts, home };
}

test("cancelled extraction, progress and runtime stop cannot advance or replace a later update", async () => {
  const { controller, hooks, spawnedScripts } = makeUpdateController();
  await controller.checkNow();
  const extracting = Promise.withResolvers();
  const detached = Promise.withResolvers();
  hooks.detach = () => { extracting.resolve(); return detached.promise; };
  const stale = controller.startUpdate();
  await extracting.promise;
  const oldProgress = hooks.progress;
  controller.cancelUpdate();
  hooks.detach = null;
  const current = await controller.startUpdate();
  oldProgress({ downloadedBytes: 1, totalBytes: 2 });
  detached.resolve();
  await stale;
  assert.equal(controller.getState(), current);
  assert.equal(hooks.inspections, 1);
  const stopped = Promise.withResolvers();
  hooks.runtimeStopped = stopped.promise;
  const pending = controller.confirmConflictAndContinue();
  controller.cancelUpdate();
  const retry = await controller.startUpdate();
  stopped.resolve(true);
  await pending;
  assert.equal(controller.getState(), retry);
  assert.equal(spawnedScripts.length, 0);
  controller.dispose();
});

test("an active runtime lock prevents both archive and installation before runtime state is published", async () => {
  const { controller, hooks, home, spawnedScripts, recordPath } = makeUpdateController();
  hooks.runtimeStopped = hooks.workerStarts = true;
  const held = acquireHomeUpdateLock(home);
  try {
    await assert.rejects(archiveHomeDirectory({ currentHome: home, recordPath }), /runtime lock is busy/);
    await controller.checkNow();
    await controller.startUpdate();
    await assert.rejects(controller.confirmConflictAndContinue(), /runtime lock is busy/);
    assert.equal(spawnedScripts.length, 0);
    assert.equal(fs.existsSync(recordPath), false);
    assert.equal(fs.existsSync(path.join(home, "registry", "marker.json")), true);
  } finally {
    fs.closeSync(held.fd);
    controller.dispose();
  }
});

test("update controller pauses on Home conflict, supports Cancel and Continue, and generates valid worker script", async () => {
  const { controller, hooks, recordPath, states, spawnedScripts } = makeUpdateController();
  const checked = await controller.checkNow();
  assert.equal(checked.status, "available");
  assert.equal(checked.version, "0.1.1");

  const paused = await controller.startUpdate();
  assert.equal(paused.status, "conflict_warning");
  assert.equal(hooks.quitRequested, 0);
  assert.deepEqual(paused.conflictReasons, ["Synthetic database schema conflict."]);

  const cancelled = controller.cancelUpdate();
  assert.equal(cancelled.status, "available");
  assert.equal(fs.existsSync(recordPath), false);

  fs.mkdirSync(path.dirname(recordPath));
  fs.writeFileSync(recordPath, "previous record");
  await controller.startUpdate();
  await assert.rejects(controller.confirmConflictAndContinue(), /runtime did not stop/);
  assert.equal(hooks.quitRequested, 0);
  assert.equal(spawnedScripts.length, 0);
  assert.equal(fs.readFileSync(recordPath, "utf8"), "previous record");

  hooks.runtimeStopped = true;
  await controller.startUpdate();
  await assert.rejects(controller.confirmConflictAndContinue(), /Worker could not start/);
  assert.equal(hooks.quitRequested, 0);
  assert.deepEqual(fs.readdirSync(path.dirname(recordPath)), [path.basename(recordPath)]);

  hooks.workerStarts = true;
  await controller.startUpdate();
  const result = await controller.confirmConflictAndContinue();
  assert.equal(result.installing, true);
  assert.equal(hooks.quitRequested, 1);
  assert.equal(spawnedScripts.length, 1);
  assert.match(spawnedScripts[0], /ARCHIVE_SRC=/);
  const syntax = spawnSync("/bin/sh", ["-n", "-c", spawnedScripts[0]], { encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);
  assert.ok(states.some((entry) => entry.status === "downloading"));
  assert.ok(states.some((entry) => entry.status === "conflict_warning"));
  assert.ok(states.some((entry) => entry.status === "installing"));

  assert.equal(fs.readFileSync(recordPath, "utf8"), "previous record");
  controller.cancelUpdate();
  assert.equal(fs.readFileSync(recordPath, "utf8"), "previous record");
  controller.dispose();
});

test("archiveHomeDirectory preserves Home and persists verifiable previous-home record", async () => {
  const root = makeTempRoot("oct-archive-");
  const home = path.join(root, "current-home");
  const recordPath = path.join(root, "app-support", "previous-home.json");
  fs.mkdirSync(path.join(home, "state"), { recursive: true });
  fs.writeFileSync(path.join(home, "state", "keep.txt"), "important data\n");

  const runtime = path.join(home, "state", "runtime-instance");
  fs.mkdirSync(runtime);
  fs.writeFileSync(path.join(runtime, "state.json"), "{");
  await assert.rejects(archiveHomeDirectory({ currentHome: home, recordPath }), /Could not check the Octopus runtime/);
  fs.rmSync(runtime, { recursive: true });
  await assert.rejects(archiveHomeDirectory({ currentHome: home, recordPath: root }));
  assert.equal(fs.readFileSync(path.join(home, "state", "keep.txt"), "utf8"), "important data\n");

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

for (const scenario of ["missing bundle", "occupied archive", "replaced Home", "replaced lock", "launch failure", "interrupted launch", "installed", "compatible"]) {
  test(`macOS update keeps the application, Home and archive record consistent: ${scenario}`, async () => {
    const root = makeTempRoot("oct-user's update-");
    const file = (name) => path.join(root, name);
    const targetApp = makeFakeBundle(root).appDir;
    const tempRoot = file("stage");
    const sourceApp = makeFakeBundle(tempRoot).appDir;
    fs.writeFileSync(path.join(targetApp, "version"), "old\n");
    fs.writeFileSync(path.join(sourceApp, "version"), "new\n");
    if (scenario === "missing bundle") fs.rmSync(sourceApp, { recursive: true });
    const home = file("home");
    const archive = file("archive");
    const recordPath = file("previous-home.json");
    const recordStage = file("pending");
    fs.mkdirSync(home);
    fs.writeFileSync(file("home/data"), "keep");
    const firstArchive = scenario === "interrupted launch";
    if (!firstArchive) fs.writeFileSync(recordPath, "previous record");
    if (scenario === "occupied archive") fs.mkdirSync(archive);
    const compatible = scenario === "compatible";
    if (!compatible) writePreviousHomeRecord(file("pending/next"), { previousHome: archive, currentHome: home });
    const ditto = file("copy");
    const open = file("launch");
    const changed = {
      "replaced Home": "mv home original; mkdir home; mv original/state home/state; printf foreign > home/data",
      "replaced lock": "mv home/state/runtime-instance.lock original.lock; : > home/state/runtime-instance.lock",
    }[scenario];
    const [probe, busy] = process.platform === "darwin" ? ["/usr/bin/lockf -t 0 4", 75] : ["/usr/bin/flock -n 4", 1];
    fs.writeFileSync(ditto, `#!/bin/sh\nset -e\n${probe} 3>&- 4<>home/state/runtime-instance.lock && exit 93 || [ "$?" = ${busy} ]\n${changed ?? ""}\nexec cp -R "$@"\n`, { mode: 0o700 });
    const action = scenario === "interrupted launch" ? 'kill -TERM "$PPID"' : scenario === "launch failure" ? "exit 1" : "exit 0";
    fs.writeFileSync(open, `#!/bin/sh\ncat "$1/version" >> "$1/../launched"\nif grep -q new "$1/version"; then ${action}; fi\n`, { mode: 0o700 });
    const logPath = file("update.log");
    const homeLock = acquireHomeUpdateLock(home);
    let worker;
    try {
      const script = buildMacUpdateWorkerScript({
        version: "0.1.1", parentPid: "", sourceApp, targetApp, tempRoot, logPath, homeLock,
        ...(!compatible && { archiveHomeDest: archive, recordPath, recordStage }),
      }, { ditto, open });
      worker = spawn("/bin/sh", ["-c", script], { cwd: root, stdio: ["ignore", "ignore", "ignore", homeLock.fd], timeout: 5000 });
    } finally {
      fs.closeSync(homeLock.fd);
    }
    const [status] = await once(worker, "close");
    const archived = scenario === "installed";
    const updated = archived || compatible;
    const version = updated ? "new\n" : "old\n";
    assert.equal(status, updated ? 0 : 1, fs.readFileSync(logPath, "utf8"));
    assert.equal(fs.readFileSync(path.join(targetApp, "version"), "utf8"), version);
    const rolledBack = ["launch failure", "interrupted launch"].includes(scenario);
    if (changed) {
      assert.match(fs.readFileSync(logPath, "utf8"), /ownership changed during staging/);
      assert.equal(fs.existsSync(archive) || fs.existsSync(file("launched")), false);
    } else assert.equal(fs.readFileSync(file("launched"), "utf8"), rolledBack ? "new\nold\n" : version);
    assert.equal(fs.existsSync(home), !archived);
    if (scenario === "replaced Home") assert.equal(fs.readFileSync(file("original/data"), "utf8"), "keep");
    assert.equal(fs.readFileSync(path.join(archived ? archive : home, "data"), "utf8"), scenario === "replaced Home" ? "foreign" : "keep");
    if (archived) assert.equal(readPreviousHomeRecord(recordPath)?.previousHome, archive);
    else if (firstArchive) assert.equal(fs.existsSync(recordPath), false);
    else assert.equal(fs.readFileSync(recordPath, "utf8"), "previous record");
    if (scenario === "occupied archive") assert.deepEqual(fs.readdirSync(archive), []);
    assert.equal(fs.existsSync(recordStage), false);
    assert.equal(fs.existsSync(tempRoot), false);
  });
}
