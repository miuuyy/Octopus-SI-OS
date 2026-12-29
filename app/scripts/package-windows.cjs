const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const { createRuntimePackager, isPackagedExecutable } = require("./runtime-package.cjs");
const { copyTree, copyFile } = require("./package-copy.cjs");
const { writeDesktopNotices } = require("./desktop-notices.cjs");
const { clientRuntime, fetchElectron } = require("../native/runtime.cjs");
const { publishExecutable } = require("./windows-resources.cjs");

const app = path.resolve(__dirname, "..");
const repoRoot = path.dirname(app);
const build = path.join(app, "build");
const source = path.join(repoRoot, "registry");
const providerRelative = "interface/world_provider_codex/packages/octopus-provider-codex";
const provider = path.join(source, providerRelative);
const version = require("../package.json").version;
const windowsTarget = Object.freeze({ platform: "win32", architecture: "x64" });

function run(command, args, cwd, options = {}) {
  const result = spawnSync(command, args, { cwd, windowsHide: true, stdio: "inherit", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${path.basename(command)} returned ${result.status ?? result.signal} ${result.stderr || ""}`.trim());
  }
  return result.stdout;
}

function npm(cwd, ...args) {
  const cli = process.env.npm_execpath ?? path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
  if (path.basename(cli) !== "npm-cli.js" || !fs.statSync(cli).isFile()) throw new Error("Run packaging with npm");
  run(process.execPath, [cli, "--prefix", cwd, ...args], cwd);
}

function requireWindowsTarget() {
  if (process.platform !== windowsTarget.platform || process.arch !== windowsTarget.architecture) {
    throw new Error("Build the Windows x64 distribution in an x64 Visual Studio developer shell on Windows");
  }
  const rust = run("rustc", ["-vV"], repoRoot, { encoding: "utf8", stdio: "pipe" });
  if (!/^host: x86_64-pc-windows-msvc\s*$/m.test(rust)) throw new Error("Packaging requires the x86_64-pc-windows-msvc Rust toolchain");
}

function checkBinary(file) {
  if (!isPackagedExecutable(file, "win32")) throw new Error(`Not a Windows x64 executable: ${file}`);
}

const archiveDigest = bytes => crypto.createHash("sha256").update(bytes).digest("hex");

async function downloadRuntimeArchive(url, expected) {
  const signal = AbortSignal.timeout(300_000);
  const waits = [1000, 4000];
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, { signal });
      if (!response.ok) {
        await response.body?.cancel();
        throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      if (archiveDigest(bytes) !== expected) throw new Error("Runtime archive does not match app/native/runtime.json");
      return bytes;
    } catch (error) {
      const code = error.cause?.code ?? error.code;
      const transient = [408, 500, 502, 503, 504].includes(error.status)
        || ["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "UND_ERR_BODY_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT"].includes(code);
      const reason = `${url}: ${error.message}${code ? ` (${code})` : ""}`;
      if (!transient || signal.aborted || attempt >= waits.length) throw new Error(reason, { cause: error });
      console.warn(`${reason}. Retrying in ${waits[attempt]} ms.`);
      await delay(waits[attempt], undefined, { signal });
    }
  }
}

async function unpackRuntime(url, expected, destination, files = []) {
  const cache = path.join(build, "windows-downloads");
  const archive = path.join(cache, path.basename(url));
  fs.mkdirSync(cache, { recursive: true });
  if (!fs.existsSync(archive) || archiveDigest(fs.readFileSync(archive)) !== expected) {
    const bytes = await downloadRuntimeArchive(url, expected);
    const temp = archive + "." + crypto.randomUUID();
    fs.writeFileSync(temp, bytes, { flag: "wx" });
    try { fs.renameSync(temp, archive); } finally { fs.rmSync(temp, { force: true }); }
  }
  fs.mkdirSync(destination, { recursive: true });
  run(path.join(process.env.SystemRoot, "System32", "tar.exe"), ["-xf", archive, ...files], destination);
}

async function installDesktopDriver(outputRoot) {
  const pin = clientRuntime().windows_x64.cua_driver;
  const owner = path.join(source, "worker_environment_kind/desktop_session/packages/octopus-system-gui-env/native/windows");
  const directory = path.join(outputRoot, "bin", "cua");
  const url = "https://github.com/trycua/cua/releases/download/cua-driver-rs-v" + pin.version
    + "/cua-driver-rs-" + pin.version + "-windows-x86_64-binary.zip";
  await unpackRuntime(url, pin.archive_sha256, directory, Object.keys(pin.files));
  const helper = require(path.join(owner, "build.cjs")).buildWindowsDesktop(path.join(directory, "octopus-windows-desktop.exe"));
  const programs = [...Object.keys(pin.files).map(name => path.join(directory, name)), helper];
  for (const program of programs) checkBinary(program);
  verifyStaticRuntime(programs);
  const { describeWindowsDesktopDriver, receiptName } = require("../electron/windowsDesktopDriver.cjs");
  const receipt = await describeWindowsDesktopDriver(directory);
  const version = run(programs[0], ["--version"], directory, {
    stdio: "pipe", encoding: "utf8", timeout: 15000,
    env: { ...process.env, CUA_DRIVER_RS_TELEMETRY_ENABLED: "0", CUA_DRIVER_RS_UPDATE_CHECK: "0" },
  }).trim();
  if (version !== "cua-driver " + pin.version) throw new Error("Windows Computer Use runtime version disagrees with the distribution");
  copyTree(path.join(owner, "licenses"), path.join(directory, "licenses"), { recursive: true });
  copyFile(path.join(app, "native/runtime.json"), path.join(outputRoot, "native/runtime.json"));
  fs.writeFileSync(path.join(directory, receiptName), JSON.stringify(receipt, null, 2) + "\n", { flag: "wx" });
}

async function installInterpreters(bin) {
  const { node, windows_x64: pin } = clientRuntime();
  const nodeFolder = `node-v${node}-win-x64`;
  const python = path.join(bin, "python");
  await unpackRuntime(`https://nodejs.org/dist/v${node}/${nodeFolder}.zip`, pin.node_archive_sha256, bin,
    [`${nodeFolder}/node.exe`, `${nodeFolder}/LICENSE`]);
  fs.renameSync(path.join(bin, nodeFolder, "node.exe"), path.join(bin, "node.exe"));
  fs.renameSync(path.join(bin, nodeFolder, "LICENSE"), path.join(bin, "LICENSE-Node.txt"));
  fs.rmdirSync(path.join(bin, nodeFolder));
  if (fs.existsSync(python)) throw new Error("Windows Python payload must be staged in a new directory");
  await unpackRuntime(`https://www.python.org/ftp/python/${pin.python}/python-${pin.python}-embed-amd64.zip`, pin.python_archive_sha256, python);
  const pythonModules = fs.readdirSync(python, { withFileTypes: true })
    .filter(entry => entry.isFile() && /\.(dll|pyd)$/.test(entry.name))
    .map(entry => entry.name).sort();
  await installTimeZones(python, pin);
  const runtimes = [
    [path.join(bin, "node.exe"), node, ["-p", "process.versions.node"]],
    [path.join(python, "python.exe"), pin.python, ["-IB", "-c", "import ctypes, platform, zoneinfo; zoneinfo.ZoneInfo('Europe/Kyiv'); print(platform.python_version())"]],
  ];
  for (const [file, expected, args] of runtimes) {
    checkBinary(file);
    const actual = run(file, args, bin, { stdio: "pipe", encoding: "utf8" }).trim();
    if (actual !== expected) throw new Error(`Expected ${file} version ${expected}, got ${actual}`);
  }
  return pythonModules;
}

async function installTimeZones(python, pin) {
  await unpackRuntime(`https://files.pythonhosted.org/packages/py2.py3/t/tzdata/tzdata-${pin.tzdata}-py2.py3-none-any.whl`,
    pin.tzdata_archive_sha256, python);
  const cldr = path.join(python, "cldr");
  await unpackRuntime(`https://registry.npmjs.org/cldr-core/-/cldr-core-${pin.cldr}.tgz`,
    pin.cldr_archive_sha256, cldr, ["package/supplemental/windowsZones.json", "package/LICENSE"]);
  const document = JSON.parse(fs.readFileSync(path.join(cldr, "package/supplemental/windowsZones.json"), "utf8"));
  const zones = new Map();
  for (const { mapZone } of document.supplemental.windowsZones.mapTimezones) {
    if (mapZone._territory !== "001") continue;
    const { _other: name, _type: key } = mapZone;
    if (zones.has(name) || !/^[\w+-]+(?:\/[\w+-]+)*$/.test(key)
      || !fs.statSync(path.join(python, "tzdata/zoneinfo", key)).isFile()) {
      throw new Error(`Inconsistent CLDR mapping for ${name}: ${key}`);
    }
    zones.set(name, key);
  }
  if (!zones.has("UTC")) throw new Error("The Windows timezone mapping has no UTC entry");
  fs.writeFileSync(path.join(python, "windows-zones.json"), JSON.stringify(Object.fromEntries(zones)) + "\n");
  fs.renameSync(path.join(cldr, "package/LICENSE"), path.join(python, "LICENSE-CLDR.txt"));
  fs.rmSync(cldr, { recursive: true });
}

function copyNativeModule(sourceModule, destination) {
  fs.mkdirSync(destination, { recursive: true });
  copyFile(sourceModule, path.join(destination, "octopus-filesystem.node"));
}

function validateRuntimeImports(file, output) {
  const imports = output.split(/\r?\n/).map(line => line.trim()).filter(line => /^[\w.-]+\.dll$/i.test(line));
  if (!imports.length) throw new Error(`dumpbin reported no DLL imports for ${file}`);
  const external = imports.filter(name => /^(?:vcruntime|msvcp|concrt|vcomp)/i.test(name));
  if (external.length) {
    throw new Error(`${file} imports the external MSVC runtime (${external.join(", ")}). Check for flags overriding +crt-static or /MT.`);
  }
}

function verifyStaticRuntime(files) {
  for (const file of files) {
    const output = run("dumpbin.exe", ["/nologo", "/dependents", file], app, { stdio: "pipe", encoding: "utf8" });
    validateRuntimeImports(file, output);
  }
  console.log(`Verified ${files.length} Windows binaries without direct MSVC redistributable imports`);
}

async function buildWindowsRuntime({ outputRoot, mode }) {
  requireWindowsTarget();
  if (!["cli", "desktop"].includes(mode) || !path.isAbsolute(outputRoot)) throw new Error("Expected a Windows build mode and absolute staging root");
  const pack = createRuntimePackager({ appRoot: app, repoRoot, outputRoot });
  const bridge = path.join(provider, "opencodex-bridge");
  if (!pack.isOpenCodexBridgeCurrent(bridge, windowsTarget)) {
    npm(bridge, "ci");
    npm(bridge, "run", "build");
    if (!pack.isOpenCodexBridgeCurrent(bridge, windowsTarget)) throw new Error("The OpenCodex build did not produce a current Windows x64 receipt");
  }
  const baselineRegistry = path.join(outputRoot, "registry");
  const localPackages = path.join(outputRoot, "local-packages");
  const registry = path.join(localPackages, "registry");
  const registries = [registry, baselineRegistry];
  const distribution = path.join(outputRoot, "distribution");
  const packageDefinitions = path.join(app, "distribution/local-packages");
  copyTree(path.join(app, "distribution"), distribution, { recursive: true, filter: file => file !== packageDefinitions });
  pack.copyRegistryBaseline(source, baselineRegistry, path.join(distribution, "system-baseline.json"));
  pack.copyRegistrySurface(source, registry);
  pack.copyLocalPackageDefinitions(packageDefinitions, localPackages);
  const pythonModules = await installInterpreters(path.join(outputRoot, "bin"));
  await require("./windows-registry.cjs").prepareWindowsRegistry({
    registry, baselineRegistry, localPackages, distribution, appRoot: outputRoot, pythonModules,
  });
  pack.copyLocalPackageDefinitions(localPackages, path.join(distribution, "local-packages"));
  const lives = [
    ["", "octopus-provider-opencodex-life"],
    ["intake", "octopus-input-intake-life"],
  ];
  const targets = new Set([...registries.flatMap(pack.collectBundledBinaries), ...lives.map(([, name]) => name)]);
  run("cargo", ["build", "--locked", "--release", "--target", pack.cargoTarget, "--target-dir", path.join(repoRoot, "target"),
    "--config", `target.${pack.cargoTarget}.rustflags=["-C","target-feature=+crt-static"]`,
    ...[...targets].flatMap(name => ["--bin", name])], repoRoot);
  const native = mode === "cli" ? require("../native/build.cjs").buildClientFilesystem()
    : path.join(app, "native/build/octopus-filesystem.node");
  verifyStaticRuntime([native, path.join(bridge, "bin/octopus-opencodex-bridge.exe"), ...[...targets].map(pack.releaseBinary)]);
  copyNativeModule(native, path.join(outputRoot, "native/build"));
  const ownership = pack.registryExecutableOwnership(registry);
  const ownerExecutables = new Set();
  const references = new Set();
  for (const root of registries) {
    pack.rewriteBundledExecutablePaths(root, ownership, ownerExecutables, references);
    const owner = path.join(root, providerRelative);
    if (fs.existsSync(owner)) {
      for (const [folder, name] of lives) {
        pack.materializeProviderLife(path.join(provider, folder), name, { destinationRoot: path.join(owner, folder) });
      }
    }
    const operator = path.join(root, "interface/world_operator_chat");
    if (fs.existsSync(operator)) copyNativeModule(native, path.join(operator, "packages/bin"));
  }
  const binaries = pack.sharedBinaries(references);
  pack.copyBundledBinaries(binaries);
  const prepared = process.env.OCTOPUS_WINDOWS_CODEX_BUILD;
  const windowsBuild = prepared || path.join(outputRoot, ".provider-build");
  if (prepared && !path.isAbsolute(prepared)) throw new Error("Expected an absolute Windows Codex build directory");
  if (!prepared) require(path.join(provider, "managed-cli/windows-build.cjs")).build(windowsBuild);
  verifyStaticRuntime([path.join(windowsBuild, "codex.exe")]);
  pack.bundleManagedCodex(registries, windowsBuild);
  if (!prepared) fs.rmSync(windowsBuild, { recursive: true });
  pack.captureProviderSigningInputs(registries);
  if (mode === "desktop") await installDesktopDriver(outputRoot);
  if (mode === "cli") {
    copyTree(path.join(repoRoot, "schemas"), path.join(outputRoot, "schemas"), { recursive: true });
    require("esbuild").buildSync({
      entryPoints: [path.join(app, "electron/clientDoctor.cjs")],
      outfile: path.join(outputRoot, "cli/client-doctor.cjs"),
      bundle: true, platform: "node", target: "node24", format: "cjs",
    });
  }
  pack.validateBundledLayout(registries, binaries, ownerExecutables);
  return { binaries, ownerExecutables, registries };
}

function copyDependencies(directory) {
  for (const dependency of ["@noble/hashes", "ajv", "fast-deep-equal", "fast-uri", "json-schema-traverse", "require-from-string", "ws"]) {
    copyTree(path.join(app, "node_modules", dependency), path.join(directory, "node_modules", dependency), { recursive: true });
  }
  const pty = "node_modules/node-pty-windows";
  const prebuilds = "prebuilds/win32-x64";
  for (const item of ["lib", "package.json", "LICENSE", prebuilds]) {
    copyTree(path.join(app, pty, item), path.join(directory, pty, item), {
      recursive: true, filter: file => !file.endsWith(".pdb") && !file.endsWith(".map") && !file.endsWith(".test.js"),
    });
  }
  for (const file of ["conpty.node", "conpty/conpty.dll", "conpty/OpenConsole.exe"]) {
    if (!fs.statSync(path.join(directory, pty, prebuilds, file)).isFile()) throw new Error(`Missing node-pty component: ${file}`);
  }
}

function validateClient(executable, application) {
  const script = [
    'const storage = require("./native/build/octopus-filesystem.node")',
    'if(typeof storage.moveWriteThrough !== "function") throw new Error("Missing storage binding")',
    'require("node-pty-windows/lib/utils").loadNativeModule("conpty")',
    'require.resolve("node-pty-windows/lib/worker/conoutSocketWorker.js")',
    'require("./electron/terminalHost.cjs").createTerminalHost()',
    'require("node:sqlite")',
    'require("./cli/transcript.cjs")',
    'require("./cli/client.cjs")',
    'require("./cli/environment.cjs")',
    'require("./cli/setup.cjs")',
  ].join("; ");
  run(executable, ["-e", script], application, { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
  run(path.join(application, "bin/node.exe"), ["-e", script], application);
  const cli = path.resolve(application, "../../cli-bin/octopus.exe");
  checkBinary(cli);
  run(cli, ["--help"], application, { stdio: "pipe" });
}

async function moveBuild(source, destination) {
  const original = fs.lstatSync(source, { bigint: true });
  if (!original.isDirectory()) throw new Error(`Invalid Windows build directory: ${source}`);
  const waits = [80, 160, 320, 640, 1000, 1500, 2000, 2500];
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.promises.rename(source, destination);
      return;
    } catch (error) {
      if (!["EPERM", "EBUSY", "EACCES"].includes(error.code) || attempt >= waits.length) throw error;
      if (!attempt) console.warn(`Windows refused to move ${source} (${error.code}). Retrying the same rename for up to 9 seconds.`);
      await delay(waits[attempt]);
      const current = fs.lstatSync(source, { bigint: true });
      if (current.dev !== original.dev || current.ino !== original.ino || !current.isDirectory()
        || fs.lstatSync(destination, { throwIfNoEntry: false })) throw error;
    }
  }
}

async function promote(stage, destination) {
  const old = fs.lstatSync(destination, { throwIfNoEntry: false });
  if (old && !old.isDirectory()) throw new Error(`Build destination is not a regular directory: ${destination}`);
  const previous = destination + "." + crypto.randomUUID();
  if (old) await moveBuild(destination, previous);
  try { await moveBuild(stage, destination); }
  catch (error) {
    if (old) await moveBuild(previous, destination);
    throw error;
  }
  if (old) await fs.promises.rm(previous, { recursive: true, maxRetries: 5 });
}

function createInstaller(directory) {
  const { WINDOWS_APP_ID } = require("../electron/windowsShell.cjs");
  if (!/^[a-zA-Z0-9.]+$/.test(WINDOWS_APP_ID) || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Invalid Windows application identity");
  const compiler = process.env.OCTOPUS_ISCC || path.join(process.env["ProgramFiles(x86)"], "Inno Setup 6", "ISCC.exe");
  if (!path.isAbsolute(compiler) || !fs.existsSync(compiler)) throw new Error("Install Inno Setup 6 or set OCTOPUS_ISCC to ISCC.exe");
  const base = `Octopus-${version}-windows-x64-setup`;
  const installer = path.join(build, base + ".exe");
  run(compiler, ["/Qp", `/DProductVersion=${version}`, `/DProductAppId=${WINDOWS_APP_ID}`, `/DProductRoot=${directory}`,
    `/O${build}`, `/F${base}`, path.join(__dirname, "windows-installer.iss")], app);
  if (!fs.statSync(installer).isFile()) throw new Error("Installer output is missing");
  return installer;
}

async function packageWindows({ installer = true } = {}) {
  requireWindowsTarget();
  const git = args => run("git", args, repoRoot, { encoding: "utf8", stdio: "pipe" }).trim();
  const revision = git(["rev-parse", "HEAD"]);
  const modifiedSource = Boolean(git(["status", "--porcelain", "--untracked-files=normal"]));
  const electron = fetchElectron();
  const engine = require(path.join(source, "worker_environment_kind/browser_session/packages/octopus-browser-session-env/native/engine-mode.cjs"));
  if (engine.packagingMode([], process.env) !== "standard") throw new Error("Only the standard Electron engine is available on Windows");
  npm(app, "run", "build");
  fs.mkdirSync(build, { recursive: true });
  const stage = fs.realpathSync.native(fs.mkdtempSync(path.join(build, ".win-")));
  const output = path.join(build, "windows-x64");
  try {
    copyTree(electron, stage, { recursive: true, filter: file => path.basename(file) !== "default_app.asar" });
    const executable = publishExecutable(stage, version, path.join(app, "public/octopus.icns"));
    const resources = path.join(stage, "resources");
    const application = path.join(resources, "app");
    if (fs.existsSync(application) || fs.existsSync(application + ".asar")) throw new Error("Electron runtime contains an unexpected preinstalled application");
    fs.mkdirSync(application);
    writeDesktopNotices(application);
    for (const name of ["dist", "electron", "package.json", "schemas", "shared"]) {
      copyTree(path.join(app, name), path.join(application, name), { recursive: true });
    }
    copyTree(path.join(repoRoot, "schemas"), path.join(resources, "schemas"), { recursive: true });
    copyTree(path.join(app, "cli"), path.join(application, "cli"), {
      recursive: true, filter: file => file.endsWith(".cjs") || fs.lstatSync(file).isDirectory(),
    });
    const catalog = "src/components/chat/toolActivityPresentationCatalog.json";
    fs.mkdirSync(path.dirname(path.join(application, catalog)), { recursive: true });
    copyFile(path.join(app, catalog), path.join(application, catalog));
    const { buildCli, buildWindowsLauncher } = require("./build-cli.cjs");
    await buildCli({ outputDir: path.join(application, "build/cli") });
    const launcher = buildWindowsLauncher(path.join(stage, "cli-bin"));
    verifyStaticRuntime([launcher]);
    copyDependencies(application);
    await buildWindowsRuntime({ outputRoot: application, mode: "desktop" });
    fs.writeFileSync(path.join(application, "build-info.json"), JSON.stringify({
      revision, modifiedSource, builtAt: new Date().toISOString(),
    }, null, 2) + "\n");
    engine.sealBrowserEngine({ mode: "standard", platform: "win32", bundleRoot: stage, architecture: "x64", electronVersion: clientRuntime().electron });
    validateClient(executable, application);
    await promote(stage, output);
  } finally { await fs.promises.rm(stage, { recursive: true, force: true, maxRetries: 5 }); }
  const setup = installer ? createInstaller(output) : null;
  return { directory: output, executable: path.join(output, "Octopus.exe"), installer: setup };
}

if (require.main === module) Promise.resolve().then(async () => {
  const args = process.argv.slice(2);
  if (args.length && !(args.length === 1 && args[0] === "--unpacked")) throw new Error("Usage: npm run package:windows [-- --unpacked]");
  const result = await packageWindows({ installer: !args.length });
  process.stdout.write(`Packaged ${result.executable}\n`);
  if (result.installer) process.stdout.write(`Installer ${result.installer}\n`);
}).catch(error => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
}).finally(() => require("./build-space-notice.cjs").printBuildSpaceNotice());

module.exports = { packageWindows, buildWindowsRuntime, validateRuntimeImports, promote, downloadRuntimeArchive };
