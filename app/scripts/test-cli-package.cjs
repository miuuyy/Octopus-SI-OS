const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { createRuntimePackager, stripArgsForPlatform, isOpenCodexBridgeCurrent, isPackagedExecutable } = require("./runtime-package.cjs");
const { createPublicStageDir } = require("./package-cli.cjs");

test("Windows runtime downloads retry a reset and reject missing or unverified archives immediately", async t => {
  const { downloadRuntimeArchive } = require("./package-windows.cjs");
  const url = "https://example.invalid/runtime.zip";
  const bytes = Buffer.from("pinned archive");
  const expected = require("node:crypto").createHash("sha256").update(bytes).digest("hex");
  const responses = [
    new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }),
    new Response(bytes), new Response(null, { status: 404 }), new Response("changed"),
  ];
  const request = t.mock.method(globalThis, "fetch", async address => {
    assert.equal(address, url);
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return response;
  });
  assert.deepEqual(await downloadRuntimeArchive(url, expected), bytes);
  assert.equal(request.mock.callCount(), 2);
  await assert.rejects(downloadRuntimeArchive(url, expected), /runtime\.zip: HTTP 404/);
  await assert.rejects(downloadRuntimeArchive(url, expected), /does not match/);
  assert.equal(request.mock.callCount(), 4);
});

test("Windows build promotion retries a transient lock and restores the prior build on a permanent failure", async t => {
  const { promote } = require("./package-windows.cjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "Octopus build "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const output = path.join(root, "windows-x64"), stage = path.join(root, "stage");
  const image = folder => path.join(folder, "Octopus.exe");
  const rename = fs.promises.rename;
  let failure = "EPERM";
  t.mock.method(fs.promises, "rename", async (source, target) => {
    if (source === stage && failure) {
      const code = failure;
      if (code === "EPERM") failure = null;
      throw Object.assign(new Error(code), { code });
    }
    return rename(source, target);
  });
  fs.mkdirSync(stage);
  fs.writeFileSync(image(stage), "first");
  await promote(stage, output);
  assert.equal(fs.readFileSync(image(output), "utf8"), "first");
  failure = "ENOSPC";
  fs.mkdirSync(stage);
  fs.writeFileSync(image(stage), "second");
  await assert.rejects(promote(stage, output), { code: "ENOSPC" });
  assert.equal(fs.readFileSync(image(output), "utf8"), "first");
  assert.equal(fs.readFileSync(image(stage), "utf8"), "second");
  assert.deepEqual(fs.readdirSync(root).sort(), ["stage", "windows-x64"]);
});

test("Windows packaging refuses direct MSVC redistributable imports and unreadable dependency reports", () => {
  const { validateRuntimeImports } = require("./package-windows.cjs");
  const system = "Dump of file octopus.exe\r\n    KERNEL32.dll\r\n    ucrtbase.dll\r\n    api-ms-win-crt-string-l1-1-0.dll\r\n";
  validateRuntimeImports("octopus.exe", system);
  assert.throws(() => validateRuntimeImports("octopus.exe", ""), /no DLL imports/);
  for (const name of ["VCRUNTIME140.dll", "vcruntime140_1.dll", "MSVCP140_ATOMIC_WAIT.dll", "concrt140.dll", "vcomp140.dll"]) {
    assert.throws(() => validateRuntimeImports("octopus.exe", system + "    " + name + "\r\n"),
      error => error.message.includes("octopus.exe") && error.message.includes(name));
  }
});

test("packaging creates an accessible staging directory", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "octopus-cli-stage-mode-"));
  try {
    const stage = createPublicStageDir(root, ".runtime-stage-");
    assert.ok(fs.lstatSync(stage).isDirectory());
    if (process.platform !== "win32") assert.equal(fs.lstatSync(stage).mode & 0o777, 0o755);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const platform of new Set([process.platform, "win32"])) test(`CLI and desktop share exact owner executable materialization on ${platform}`, () => {
  const windows = platform === "win32";
  const suffix = windows ? ".exe" : "";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "octopus-cli-package-"));
  const put = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === "string" ? value : `${JSON.stringify(value)}\n`);
  };
  try {
    const appRoot = path.join(root, "app"), source = path.join(root, "registry"), outputRoot = path.join(root, "output");
    put(path.join(appRoot, "distribution/generated-outputs.json"), { schema_version: 1, paths: ["registry/interface/provider/generated/"] });
    put(path.join(source, "interface/world_provider_codex/packages/octopus-provider-codex/managed-cli/bootstrap.cjs"), "module.exports = {};\n");
    const bridgeBin = "interface/world_provider_codex/packages/octopus-provider-codex/opencodex-bridge/bin";
    for (const ext of ["", ".exe"]) put(path.join(source, bridgeBin, "octopus-opencodex-bridge" + ext), "bridge");
    put(path.join(source, ".octopus-source.json"), { schema_version: 1, id: "test-baseline" });
    put(path.join(source, "worker_environment_kind/test/worker_environment_kind.json"), {
      worker_environment_kind_id: "test", tool_process_bins: ["target/debug/test-tool"],
    });
    put(path.join(source, "tool/test.run/tool.json"), {
      id: "test.run", interface: "test_door", supported_worker_environment_kinds: ["test"], process: { bin: "target/debug/test-tool" },
    });
    put(path.join(source, "interface/test_door/life.json"), {
      processes: [{ bin: "target/debug/test-life", authority: { executable_paths: ["target/debug/test-tool"] } }],
    });
    put(path.join(source, "interface/test_door/stdio.json"), { command: "target/debug/test-tool", args: ["--server"] });
    put(path.join(source, "interface/test_planner/interface.json"), {
      interface_driver_config: { private_config: { task_planner_executable: "target/debug/test-planner" } },
    });
    put(path.join(source, "interface/test_door/target/excluded"), "development output");
    if (windows) {
      const pe = path.join(__dirname, "../node_modules/node-pty/prebuilds/win32-x64");
      assert.ok(!isPackagedExecutable(path.join(pe, "winpty.dll"), platform));
      const release = path.join(root, "target/x86_64-pc-windows-msvc/release");
      fs.mkdirSync(release, { recursive: true });
      for (const name of ["test-tool", "test-life", "test-planner"]) {
        fs.copyFileSync(path.join(pe, "winpty-agent.exe"), path.join(release, name + suffix));
      }
    } else {
      put(path.join(root, "target/release/test-tool"), "tool executable");
      put(path.join(root, "target/release/test-life"), "door executable");
    }
    const manifest = path.join(appRoot, "distribution/system-baseline.json");
    put(manifest, { schema_version: 1, id: "test-baseline", registry_owners: [{ kind: "interface", id: "test_door" }] });
    const builder = createRuntimePackager({ repoRoot: root, appRoot, outputRoot, platform });
    for (const platform of ["linux", "darwin", "win32"]) {
      const target = createRuntimePackager({ repoRoot: root, appRoot, outputRoot, platform });
      assert.equal(target.cargoTarget, platform === "win32" ? "x86_64-pc-windows-msvc" : null);
      assert.equal(target.releaseBinary("octopus"), path.join(root,
        platform === "win32" ? "target/x86_64-pc-windows-msvc/release/octopus.exe" : "target/release/octopus"));
      const service = "octopus-linux-process-authority";
      assert.equal(target.collectBundledBinaries(source).includes("octopus-windows-process-authority"), platform === "win32");
      assert.equal(target.collectBundledBinaries(source).includes(service), platform === "linux");
      assert.equal(target.sharedBinaries(new Set()).includes(service), platform === "linux");
    }
    const registry = path.join(outputRoot, "local-packages/registry");
    builder.copyRegistrySurface(source, registry);
    assert.deepEqual(fs.readdirSync(path.join(registry, bridgeBin)), ["octopus-opencodex-bridge" + suffix]);
    builder.copyRegistryBaseline(source, path.join(outputRoot, "registry"), manifest);
    const owned = new Set(), installationReferences = new Set();
    builder.rewriteBundledExecutablePaths(registry, builder.registryExecutableOwnership(registry), owned, installationReferences);
    const read = file => JSON.parse(fs.readFileSync(path.join(registry, file), "utf8"));
    assert.equal(read("tool/test.run/tool.json").process.bin, "owner://packages/bin/test-tool" + suffix);
    assert.deepEqual(read("worker_environment_kind/test/worker_environment_kind.json").tool_process_bins, ["owner://packages/bin/test-tool" + suffix]);
    assert.deepEqual(read("interface/test_door/stdio.json"), { command: "owner://packages/bin/test-tool" + suffix, args: ["--server"] });
    const door = read("interface/test_door/life.json").processes[0];
    assert.equal(door.bin, "owner://packages/bin/test-life" + suffix);
    assert.deepEqual(door.authority.executable_paths, []);
    assert.deepEqual(door.authority.executable_root_subpaths, [{ root_slot: "registry_worker_environment_kind_root", relative_path: "test/packages/bin/test-tool" + suffix }]);
    assert.equal(read("interface/test_planner/interface.json").interface_driver_config.private_config.task_planner_executable, "bin/test-planner" + suffix);
    const shared = builder.sharedBinaries(installationReferences);
    assert.ok(shared.includes("octopus") && shared.includes("test-planner"));
    assert.ok(!shared.includes("test-tool") && !shared.includes("test-life"));
    assert.ok(builder.collectBundledBinaries(source).includes("test-tool"));
    assert.equal(owned.size, 2);
    for (const file of owned) assert.ok(isPackagedExecutable(file, platform));
    if (windows) {
      const sharedFiles = builder.copyBundledBinaries(["test-planner"]);
      assert.equal(path.basename(sharedFiles[0]), "test-planner.exe");
      assert.ok(isPackagedExecutable(sharedFiles[0], platform));
    } else {
      assert.equal(fs.readFileSync(path.join(registry, "worker_environment_kind/test/packages/bin/test-tool"), "utf8"), "tool executable");
    }
    assert.equal(fs.existsSync(path.join(registry, "interface/test_door/target")), false);
    assert.equal(fs.existsSync(path.join(source, "interface/test_door/packages/bin")), false);
    assert.equal(fs.existsSync(path.join(outputRoot, "registry/tool/test.run")), false);
    assert.throws(() => builder.materializeOwnerExecutable(registry, "interface", "../foreign", "test-life", owned), /invalid executable owner/);
    assert.deepEqual(stripArgsForPlatform("linux"), ["--strip-unneeded"]);
    assert.deepEqual(stripArgsForPlatform("darwin"), ["-x"]);
    assert.equal(isOpenCodexBridgeCurrent(path.join(root, "absent-bridge"), { platform: "darwin", architecture: "arm64" }), false);
  } finally { fs.rmSync(root, { recursive: true }); }
});
