const fs = require("node:fs");
const fsp = require("node:fs/promises");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn, execFile } = require("node:child_process");
const { parseEnv, promisify } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const { absolute, argumentPath, bundleRoot, environmentKeys, clientProcessEnvironment } = require("./paths.cjs");
const { localEndpoint, executableName, isExecutable, runtimeEnvironment, windowsCodexHome } = require("../electron/hostPlatform.cjs");
const { absoluteHostPath, privateDirectorySync, privateEntry, openPlainFile, preparePublicationLock } = require("../electron/windowsStorage.cjs");
const windows = process.platform === "win32";
const { createRuntimeHost } = require("../electron/runtimeHost.cjs");
const { normalizedEndpoint } = require("../electron/interfaceTransport.cjs");
const { createChatgptSignIn } = require("../electron/chatgptSignIn.cjs");
const { createProjectionStore } = require("../electron/projection.cjs");
const { projectionReadRequest } = require("../electron/projectionReadContract.cjs");
const { recoverLocalPackageTransactions, registerLocalPackageMutationGuard } = require("../electron/localPackages.cjs");
const { recoverWorkspaceTransactions } = require("../electron/workspaceSetup.cjs");
const { commitProjectionClientAuthoring } = require("../electron/clientWorkspaceAuthoring.cjs");
const { createOperatorChatClientLoader } = require("../electron/operatorChatClientContract.cjs");

const privateEnvironments = new WeakMap();
const starts = new Map();
const PACKAGE_COMMAND = windows ? "npm --prefix app run build:cli" : "npm --prefix app run build:cli (or node app/scripts/package-cli.cjs to package existing release binaries)";
const execute = promisify(execFile);
const RUNTIME_COMMANDS = new Set(["bootstrap", "down", "restart", "doctor"]);
const RUNTIME_COMMAND_OUTPUT_LIMIT_BYTES = 4 * 1024 * 1024;

function taskRetirementBarrier(environment) {
  const load = async () => {
    const registryRoot = environment.packageRoots.activeRegistryRoot;
    const loader = createOperatorChatClientLoader({ packageRoots: () => environment.packageRoots,
      clientPath: () => path.join(registryRoot, "interface", "world_operator_chat", "client.cjs") });
    const client = await loader.load();
    return (await client.loadOperatorTaskLifecycle({ registryRoot: () => registryRoot, octopusHome: () => environment.home,
      installationRoot: () => environment.installationRoot })).retirementBarrier;
  };
  return {
    verifyBefore: (context) => load().then((barrier) => barrier.verifyBefore(context)),
    withHeldProof: (context, operation) => load().then((barrier) => barrier.withHeldProof(context, operation)),
  };
}

function buildLaunchPath(runtimeBinary, installationRoot, userRoot, inheritedPath) {
  const parts = [];
  const appendUnique = (dir) => {
    if (typeof dir === "string" && dir.length > 0 && !parts.includes(dir)) parts.push(dir);
  };
  if (windows) appendUnique(path.join(installationRoot, "bin", "python"));
  appendUnique(path.dirname(runtimeBinary));
  appendUnique(path.join(installationRoot, "bin"));
  for (const part of (inheritedPath ?? "").split(path.delimiter)) appendUnique(part);
  const localBin = path.join(userRoot, ".local", "bin");
  if (!windows && !parts.includes(localBin)) {
    try {
      if (fs.statSync(localBin).isDirectory()) parts.push(localBin);
    } catch {}
  }
  return parts.join(path.delimiter);
}

function resolveEnvironment(options = {}) {
  return resolveEnvironmentPaths(options, false);
}

function resolvePackageRoots(options = {}) {
  return resolveEnvironmentPaths(options, true);
}

function resolveEnvironmentPaths(options, packageInspection) {
  const ambient = environmentKeys(options.env ?? process.env);
  const userRoot = absolute(options.userHome ?? os.homedir(), "user home");
  const requestedHome = options.home === undefined ? null : argumentPath(options.home, options.cwd, userRoot, "--home");
  const initialHome = requestedHome ?? absolute(ambient.OCTOPUS_HOME || path.join(userRoot, ".octopus"), "OCTOPUS_HOME");
  validateHome(initialHome);
  const fileEnvironment = readEnvironmentFile(path.join(initialHome, ".env"));
  const merged = { ...environmentKeys(fileEnvironment), ...ambient };
  const home = requestedHome ?? absolute(merged.OCTOPUS_HOME || initialHome, "OCTOPUS_HOME");
  if (home !== initialHome) validateHome(home);
  const repoRoot = absolute(options.repoRoot ?? merged.OCTOPUS_REPO_ROOT ?? path.resolve(__dirname, "../.."), "repository root");
  if (options.bundle && options.installationRoot) throw new Error("Choose either --bundle or installationRoot.");
  const installationRoot = options.bundle
    ? bundleRoot(argumentPath(options.bundle, options.cwd, userRoot, "--bundle"))
    : absolute(options.installationRoot ?? merged.OCTOPUS_INSTALLATION_ROOT ?? path.join(repoRoot, "app", "build", "cli", "runtime"), "installation root");
  const sourceRegistry = absolute(options.sourceRegistry ?? merged.OCTOPUS_SOURCE_REGISTRY ?? path.join(installationRoot, "registry"), "source registry");
  const repoInstallation = installationRoot === repoRoot;
  const runtimeBinary = absolute(options.runtimeBinary ?? merged.OCTOPUS_RUNTIME_BIN
    ?? path.join(installationRoot, ...(repoInstallation ? ["target", "release"] : ["bin"]), executableName("octopus")), "runtime binary");
  const binaryParts = (windows ? runtimeBinary.toLowerCase() : runtimeBinary).split(path.sep);
  if (binaryParts.some((part, index, parts) => part === "debug" && parts[index - 1] === "target")) {
    throw new Error("The terminal client requires a release runtime; target/debug is not supported.");
  }
  const codexHome = windows ? windowsCodexHome(home)
    : absolute(options.codexHome ?? merged.CODEX_HOME ?? path.join(userRoot, ".codex"), "CODEX_HOME");
  if (windows && options.codexHome !== undefined && absolute(options.codexHome, "CODEX_HOME") !== codexHome) {
    throw new Error("Windows uses a separate Codex sign-in inside the selected Octopus Home.");
  }
  if (options.codexBinary && options.codexBundle) throw new Error("Choose either codexBinary or codexBundle.");
  const codexBinary = absolute(options.codexBinary ?? merged.OCTOPUS_CODEX_BIN
    ?? (options.codexBundle ? path.join(bundleRoot(argumentPath(options.codexBundle, options.cwd, userRoot, "Codex bundle")), "bin", executableName("codex"))
      : repoInstallation ? path.join(sourceRegistry, "interface", "world_provider_codex", "packages", "bin", executableName("codex"))
        : path.join(installationRoot, "bin", executableName("codex"))), "Codex binary");
  const packageRoots = {
    sourceRegistryRoot: absolute(options.localPackageRegistry ?? merged.OCTOPUS_LOCAL_PACKAGE_REGISTRY
      ?? (repoInstallation ? sourceRegistry : path.join(installationRoot, "local-packages", "registry")), "local package registry"),
    activeRegistryRoot: path.join(home, "registry"),
    libraryRoot: absolute(options.localPackageLibrary ?? merged.OCTOPUS_LOCAL_PACKAGE_LIBRARY
      ?? (repoInstallation ? path.join(repoRoot, "app", "distribution", "local-packages") : path.join(installationRoot, "local-packages")), "local package library"),
    stateRoot: path.join(home, "client", "package-state"),
  };
  if (packageInspection) return packageRoots;
  packageRoots.publication = require("../electron/packageStorage.cjs").createPackageStoragePublisher(packageRoots.sourceRegistryRoot, installationRoot, home);
  const launchEnv = {
    ...runtimeEnvironment(installationRoot, home),
    OCTOPUS_HOME: home,
    OCTOPUS_SOURCE_REGISTRY: sourceRegistry,
    OCTOPUS_INSTALLATION_ROOT: installationRoot,
    OCTOPUS_RUNTIME_BIN: runtimeBinary,
    OCTOPUS_MACHINE_CODEX_AUTH_FILE: path.join(codexHome, "auth.json"),
    OCTOPUS_MACHINE_CODEX_AUTH_LOCK_FILE: path.join(codexHome, "auth.lock"),
    PATH: buildLaunchPath(runtimeBinary, installationRoot, userRoot, merged.PATH),
  };
  const endpoint = normalizedEndpoint(options.endpoint ?? merged.OCTOPUS_APP_LISTEN ?? "", home, "world_operator_chat");
  if (!endpoint.startsWith("unix://")) throw new Error("The terminal client requires a local runtime endpoint.");
  requireSocketLength(endpoint.slice(7));
  const result = {
    home, repoRoot, installationRoot, sourceRegistry, runtimeBinary, launchEnv, endpoint, packageRoots,
    codexHome, codexBinary, logPath: path.join(home, "client", "logs", "runtime-terminal.log"),
    launchCwd: repoInstallation ? repoRoot : userRoot,
  };
  const childEnv = clientProcessEnvironment(result, merged);
  if (!windows) childEnv.CODEX_HOME = codexHome;
  delete childEnv.OCTOPUS_APP_LISTEN;
  if (options.endpoint || merged.OCTOPUS_APP_LISTEN) childEnv.OCTOPUS_APP_LISTEN = windows ? endpoint.slice(7) : endpoint;
  privateEnvironments.set(result, { childEnv, configuredEndpoint: Boolean(options.endpoint || merged.OCTOPUS_APP_LISTEN) });
  return result;
}

function createEnvironment(options = {}) {
  const resolved = resolveEnvironment(options);
  let account = null;
  let statusProjection = null;
  let signInHandler = options.openExternal ?? options.ui?.openExternal;
  const environment = {
    ...resolved,
    async status(request = {}) { return status(environment, request, () => statusProjection ??= projectionStore(environment)); },
    async start(request = {}) { return start(environment, request); },
    async startForeground(request = {}) { return startForeground(environment, request); },
    async bootstrap(request = {}) { return bootstrap(environment, request); },
    async recoverStoppedTransactions(request = {}) {
      const host = runtimeHost(environment);
      const current = await host.probe();
      if (current.phase === "unmanaged" && !current.ready && current.ownership === "none" && current.pid === null && !current.error) {
        await recoverStoppedTransactions(environment, host, request.signal);
      }
    },
    async down(request = {}) { return runRuntimeCommand(environment, "down", request); },
    async restart(request = {}) { return runRuntimeCommand(environment, "restart", request); },
    async doctor(request = {}) { return runRuntimeCommand(environment, "doctor", request); },
    requireDistribution() { return requireDistribution(environment); },
    async setup(request = {}) { return require("./setup.cjs").setupEnvironment(environment, request); },
    accountClient(request = {}) {
      if (request.openExternal !== undefined) {
        if (typeof request.openExternal !== "function") throw new Error("Sign-in address handler must be a function.");
        signInHandler = request.openExternal;
      }
      if (!account) account = createChatgptSignIn({
        codexBinary: () => { requireExecutable(environment.codexBinary, "managed Codex", environment); return environment.codexBinary; },
        codexHome: () => environment.codexHome,
        version: () => require("../package.json").version,
        openExternal: async (url) => {
          if (typeof signInHandler !== "function") throw new Error("ChatGPT sign-in requires an interactive address handler. Run setup in a terminal.");
          return signInHandler(url);
        },
      });
      return account;
    },
    close() {
      if (account) account.dispose();
      account = null;
      statusProjection?.close();
      statusProjection = null;
    },
  };
  privateEnvironments.set(environment, privateEnvironments.get(resolved));
  return environment;
}

async function status(environment, options = {}, currentProjection) {
  const host = runtimeHost(environment);
  const observed = await host.probe();
  const result = {
    phase: observed.phase, runtimeReady: observed.ready, clientReady: false, ready: false,
    pid: observed.pid, ownership: observed.ownership, home: environment.home,
    endpoint: environment.endpoint, logPath: environment.logPath,
    storageHealth: observed.storageHealth,
    interfaceFailures: observed.interfaceFailures,
    reason: observed.error ?? (observed.ready ? "Home setup has not been verified." : "Octopus runtime is not ready."),
  };
  if (!observed.ready || options.runtimeOnly === true) return result;
  let interfaceId = options.interfaceId;
  if (interfaceId === undefined) {
    const store = currentProjection ? currentProjection() : projectionStore(environment);
    try {
      const scope = await store.read(projectionReadRequest("projection.operator.os.scope"));
      if (scope.status === "invalid") {
        result.reason = `Home scope is invalid: ${(scope.errors ?? []).join("; ")}`;
        return result;
      }
      if (scope.status !== "ready" || !scope.home_interface_id) {
        result.reason = "Home is not configured. Run setup.";
        return result;
      }
      interfaceId = scope.home_interface_id;
    } catch (error) {
      result.reason = `Home scope cannot be read: ${error.message}`;
      return result;
    } finally { if (!currentProjection) store.close(); }
  }
  if (typeof interfaceId !== "string" || !/^[A-Za-z0-9_-]{1,96}$/.test(interfaceId)) throw new Error("Home endpoint requires an exact interface id.");
  result.endpoint = privateEnvironments.get(environment)?.configuredEndpoint
    ? environment.endpoint : normalizedEndpoint("", environment.home, interfaceId);
  requireSocketLength(result.endpoint.slice(7));
  result.clientReady = await socketAccepts(result.endpoint.slice(7), options.probeTimeoutMs ?? 250);
  result.ready = result.runtimeReady && result.clientReady;
  const failure = result.interfaceFailures?.find((entry) => entry.interfaceId === interfaceId);
  result.reason = result.clientReady ? null : failure
    ? `Home interface '${interfaceId}' failed: ${failure.message}`
    : `Home interface '${interfaceId}' is not accepting connections yet.`;
  if (result.clientReady) {
    const confirmed = await host.probe();
    if (!confirmed.ready || confirmed.pid !== result.pid) {
      result.runtimeReady = false;
      result.ready = false;
      result.reason = "Runtime changed while the Home endpoint was being checked. Retry status.";
    }
  }
  return result;
}

async function start(environment, options = {}) {
  const timeoutMs = positiveTimeout(options.timeoutMs ?? 120_000);
  const onProgress = typeof options.onProgress === "function" ? options.onProgress : () => {};
  assertNotAborted(options.signal);
  const host = runtimeHost(environment);
  const current = await host.probe();
  if (current.error) throw runtimeError(current.error, environment);
  if (current.ready) {
    onProgress({ phase: "reusing_runtime", pid: current.pid, home: environment.home, logPath: environment.logPath });
    return options.requireEndpoint === true ? waitForClient(environment, options) : status(environment, options);
  }
  const pending = starts.get(environment.home);
  if (pending) {
    if (pending.binary !== environment.runtimeBinary || pending.source !== environment.sourceRegistry) throw runtimeError("Another terminal startup for this Home has different installation paths.", environment);
    onProgress({ phase: "joining_runtime", home: environment.home, logPath: environment.logPath });
    await pending.promise;
    assertNotAborted(options.signal);
    return options.requireEndpoint === true ? waitForClient(environment, options) : status(environment, options);
  }
  const promise = launchRuntime(environment, { ...options, timeoutMs, onProgress });
  starts.set(environment.home, { promise, binary: environment.runtimeBinary, source: environment.sourceRegistry });
  try { await promise; }
  finally { if (starts.get(environment.home)?.promise === promise) starts.delete(environment.home); }
  return options.requireEndpoint === true ? waitForClient(environment, options) : status(environment, options);
}

function runtimeChildEnv(environment) {
  const baseEnv = privateEnvironments.get(environment)?.childEnv ?? clientProcessEnvironment(environment);
  const childEnv = { ...baseEnv };
  const octopusNode = childEnv.OCTOPUS_NODE || process.env.OCTOPUS_NODE;
  if (octopusNode) {
    const nodeDirs = [
      ...(path.isAbsolute(octopusNode) ? [path.dirname(octopusNode)] : []),
      path.dirname(process.execPath),
    ];
    const parts = (childEnv.PATH ?? "").split(path.delimiter).filter(Boolean);
    for (const dir of [...nodeDirs].reverse()) {
      if (!parts.includes(dir)) parts.unshift(dir);
    }
    childEnv.PATH = parts.join(path.delimiter);
  }
  return childEnv;
}

async function recoverStoppedTransactions(environment, host, signal) {
  assertNotAborted(signal);
  if (windows) {
    privateDirectorySync(environment.home);
    await preparePublicationLock(environment.home);
  }
  const assertStopped = async () => {
    assertNotAborted(signal);
    const current = await host.probe();
    if (current.phase !== "unmanaged" || current.ready || current.ownership !== "none" || current.pid !== null || current.error) {
      throw runtimeError("Close the running Octopus runtime before recovering its interrupted workspace transactions.", environment);
    }
  };
  const releaseGuard = registerLocalPackageMutationGuard({ stateRoot: environment.packageRoots.stateRoot, guard: assertStopped });
  try {
    await recoverLocalPackageTransactions(environment.packageRoots);
    await assertStopped();
    await recoverWorkspaceTransactions({ octopusHomeRoot: environment.home, registryRoot: environment.packageRoots.activeRegistryRoot,
      publication: environment.packageRoots.publication, retirementBarrier: taskRetirementBarrier(environment) });
  } finally { releaseGuard(); }
}

async function runRuntimeCommand(environment, command, options = {}) {
  if (!RUNTIME_COMMANDS.has(command)) throw new Error(`Unsupported runtime command '${command}'.`);
  assertNotAborted(options.signal);
  requireExecutable(environment.runtimeBinary, "release runtime", environment);
  const childEnv = runtimeChildEnv(environment);
  const onStdout = typeof options.onStdout === "function" ? options.onStdout : null;
  const onStderr = typeof options.onStderr === "function" ? options.onStderr : null;
  return new Promise((resolve, reject) => {
    const child = spawn(environment.runtimeBinary, [command], {
      cwd: environment.launchCwd,
      env: childEnv,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve(result);
    };
    const onAbort = () => { try { child.kill("SIGTERM"); } catch {} };
    if (options.signal) options.signal.addEventListener("abort", onAbort, { once: true });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      onStdout?.(chunk);
      const bytes = Buffer.byteLength(chunk);
      if (stdoutBytes + bytes <= RUNTIME_COMMAND_OUTPUT_LIMIT_BYTES) {
        stdout += chunk;
        stdoutBytes += bytes;
      } else truncated = true;
    });
    child.stderr.on("data", (chunk) => {
      onStderr?.(chunk);
      const bytes = Buffer.byteLength(chunk);
      if (stderrBytes + bytes <= RUNTIME_COMMAND_OUTPUT_LIMIT_BYTES) {
        stderr += chunk;
        stderrBytes += bytes;
      } else truncated = true;
    });
    child.once("error", (error) => finish(error));
    child.once("close", (code, signal) => {
      if (options.signal?.aborted) {
        const error = new Error(`Terminal '${command}' cancelled.`);
        error.code = "ABORT_ERR";
        finish(error);
        return;
      }
      const exitCode = typeof code === "number" ? code : 1;
      finish(null, {
        command,
        ok: exitCode === 0 && !signal,
        exitCode,
        ...(signal ? { signal } : {}),
        home: environment.home,
        stdout,
        stderr,
        ...(truncated ? { truncated: true } : {}),
      });
    });
  });
}

async function bootstrap(environment, options = {}) {
  assertNotAborted(options.signal);
  const host = runtimeHost(environment);
  const current = await host.probe();
  if (current.error) throw runtimeError(current.error, environment);
  if (current.ready) {
    return {
      command: "bootstrap",
      ok: true,
      skipped: true,
      reason: "runtime_already_running",
      home: environment.home,
    };
  }
  if (current.pid != null || current.phase !== "unmanaged" || current.ownership !== "none") {
    const detail = current.pid != null ? ` (pid ${current.pid})` : "";
    throw runtimeError(`Octopus runtime is active for '${environment.home}'${detail}. Wait for it to finish starting or stop it before offline Home bootstrap.`, environment);
  }
  requireExecutable(environment.runtimeBinary, "release runtime", environment);
  requireDistribution(environment);
  await recoverStoppedTransactions(environment, host, options.signal);
  assertNotAborted(options.signal);
  const result = await runRuntimeCommand(environment, "bootstrap", options);
  if (!result.ok) {
    const detail = (result.stderr || result.stdout || "").trim();
    throw new Error(`Offline Home bootstrap failed (exit ${result.exitCode})${detail ? `: ${detail}` : "."}`);
  }
  return result;
}

async function startForeground(environment, options = {}) {
  assertNotAborted(options.signal);
  const host = runtimeHost(environment);
  const observed = await host.probe();
  if (observed.error) throw runtimeError(observed.error, environment);
  if (observed.ready || observed.pid != null || observed.phase !== "unmanaged" || observed.ownership !== "none") {
    const detail = observed.pid != null ? ` (pid ${observed.pid})` : "";
    throw runtimeError(`Octopus runtime is already running for '${environment.home}'${detail}. Foreground mode cannot join an existing runtime.`, environment);
  }
  requireExecutable(environment.runtimeBinary, "release runtime", environment);
  requireDistribution(environment);
  await recoverStoppedTransactions(environment, host, options.signal);
  assertNotAborted(options.signal);
  const childEnv = runtimeChildEnv(environment);
  const signals = options.signals ?? (windows ? ["SIGTERM", "SIGINT", "SIGHUP", "SIGBREAK"] : ["SIGTERM", "SIGINT", "SIGHUP"]);
  const signalTarget = options.signalTarget ?? process;
  const stdio = options.stdio ?? ["ignore", "inherit", "inherit"];
  return new Promise((resolve, reject) => {
    const child = spawn(environment.runtimeBinary, ["up"], {
      cwd: environment.launchCwd,
      env: childEnv,
      detached: false,
      stdio,
    });
    let settled = false;
    let forwardedSignal = null;
    const listeners = new Map();
    const cleanup = () => {
      options.signal?.removeEventListener("abort", onAbort);
      for (const [sig, fn] of listeners) signalTarget.removeListener(sig, fn);
      listeners.clear();
    };
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(result);
    };
    const forward = (sig) => {
      if (windows && forwardedSignal) return;
      forwardedSignal = sig;
      if (windows) {
        stopWindowsForegroundRuntime(environment, child, host).catch((error) => {
          child.unref();
          finish(error);
        });
        return;
      }
      try { child.kill(sig); } catch {}
    };
    const onAbort = () => forward("SIGTERM");
    if (options.signal) options.signal.addEventListener("abort", onAbort, { once: true });
    for (const sig of signals) {
      const fn = () => forward(sig);
      listeners.set(sig, fn);
      signalTarget.on(sig, fn);
    }
    child.once("error", (error) => finish(error));
    child.once("exit", (code, signal) => {
      const exitCode = typeof code === "number"
        ? code
        : (signal && typeof os.constants.signals[signal] === "number" ? 128 + os.constants.signals[signal] : 1);
      finish(null, {
        ok: exitCode === 0 && !signal,
        exitCode,
        ...(signal ? { signal } : {}),
        ...(forwardedSignal ? { forwardedSignal } : {}),
        home: environment.home,
      });
    });
  });
}

async function stopWindowsForegroundRuntime(environment, child, host) {
  const deadline = Date.now() + 10_000;
  while (child.exitCode === null && child.signalCode === null) {
    const current = await host.probe();
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (current.error) throw runtimeError(current.error, environment);
    if (current.pid != null && current.pid !== child.pid) {
      throw runtimeError("The Home now belongs to another runtime. It was left running.", environment);
    }
    if (current.pid === child.pid && current.phase === "stopping") return;
    if (current.pid === child.pid && current.phase !== "starting_runtime") {
      const result = await runRuntimeCommand(environment, "down");
      if (!result.ok && child.exitCode === null && child.signalCode === null) {
        throw runtimeError(result.stderr.trim() || "The foreground runtime did not acknowledge shutdown.", environment);
      }
      return;
    }
    if (Date.now() >= deadline) throw runtimeError("The foreground runtime has no control endpoint yet. Run 'octopus down' when it is ready.", environment);
    await delay(100);
  }
}

async function launchRuntime(environment, options) {
  const host = runtimeHost(environment);
  let observed = await host.probe();
  if (observed.error) throw runtimeError(observed.error, environment);
  let child = null;
  let exit = null;
  if (observed.pid == null) {
    requireExecutable(environment.runtimeBinary, "release runtime", environment);
    requireDistribution(environment);
    await recoverStoppedTransactions(environment, host, options.signal);
    assertNotAborted(options.signal);
    if (windows) privateDirectorySync(path.dirname(environment.logPath));
    else await fsp.mkdir(path.dirname(environment.logPath), { recursive: true, mode: 0o700 });
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND;
    const log = windows ? await openPlainFile(environment.logPath, flags)
      : await fsp.open(environment.logPath, flags | fs.constants.O_NOFOLLOW, 0o600);
    try {
      const stat = await log.stat();
      if (!stat.isFile() || stat.nlink !== 1) throw new Error("Runtime log must be a regular private file.");
      if (windows) privateEntry(environment.logPath, stat.mode);
      else await log.chmod(0o600);
      await log.write(`\n${new Date().toISOString()} Starting ${environment.runtimeBinary} up\n`);
      options.onProgress({ phase: "starting_runtime", command: `${environment.runtimeBinary} up`, home: environment.home, logPath: environment.logPath });
      child = spawn(environment.runtimeBinary, ["up"], {
        cwd: environment.launchCwd,
        env: runtimeChildEnv(environment),
        detached: true, windowsHide: true, stdio: ["ignore", log.fd, log.fd],
      });
      child.once("error", (error) => { exit = { error }; });
      child.once("exit", (code, signal) => { exit = { code, signal }; });
      child.unref();
    } finally { await log.close(); }
  } else options.onProgress({ phase: "joining_runtime", pid: observed.pid, home: environment.home, logPath: environment.logPath });
  const deadline = Date.now() + options.timeoutMs;
  let phase = null;
  let exitedAt = null;
  let sawPid = observed.pid != null;
  while (Date.now() < deadline) {
    assertNotAborted(options.signal);
    observed = await host.probe();
    if (observed.error) throw runtimeError(observed.error, environment);
    if (observed.phase !== phase && observed.pid != null) {
      phase = observed.phase;
      options.onProgress({ phase, pid: observed.pid, home: environment.home, logPath: environment.logPath });
    }
    if (observed.ready) return observed;
    if (observed.pid != null) sawPid = true;
    if (exit && exitedAt == null) exitedAt = Date.now();
    if (exit && observed.pid == null && Date.now() - exitedAt >= 500) {
      const detail = exit.error?.message ?? `exit ${exit.code ?? exit.signal ?? "unknown"}`;
      throw runtimeError(`Octopus runtime stopped before readiness (${detail}).`, environment);
    }
    if (sawPid && observed.pid == null && !child) throw runtimeError("The runtime being joined exited before readiness.", environment);
    await delay(100, undefined, { signal: options.signal });
  }
  throw runtimeError(`Octopus runtime did not become ready in ${Math.round(options.timeoutMs / 1000)} seconds. Last phase: ${observed.phase}.`, environment);
}

async function waitForClient(environment, options) {
  const deadline = Date.now() + positiveTimeout(options.timeoutMs ?? 120_000);
  let observed;
  do {
    assertNotAborted(options.signal);
    observed = await status(environment, options);
    if (observed.ready) return observed;
    if (!observed.runtimeReady || observed.reason === "Home is not configured. Run setup." || observed.reason.startsWith("Home scope")) throw runtimeError(observed.reason, environment);
    await delay(150, undefined, { signal: options.signal });
  } while (Date.now() < deadline);
  throw runtimeError(observed.reason, environment);
}

function runtimeHost(environment) {
  return createRuntimeHost({
    home: () => environment.home, sourceRegistry: () => environment.sourceRegistry,
    runtimeBinary: () => environment.runtimeBinary, repoRoot: () => environment.repoRoot,
    launchCwd: () => environment.launchCwd, launchEnv: () => environment.launchEnv,
    launchCommand: () => `${environment.runtimeBinary} up`, endpoint: () => environment.endpoint.slice(7),
  });
}

function projectionStore(environment) {
  return createProjectionStore({
    resolveRepoRoot: () => environment.repoRoot, sourceRegistry: () => environment.sourceRegistry,
    localPackageRegistry: () => environment.packageRoots.sourceRegistryRoot,
    localPackageLibrary: () => environment.packageRoots.libraryRoot,
    octopusHome: () => environment.home, runtimeLaunchEnvironment: () => environment.launchEnv,
    projectEePolicies: async () => {
      const { stdout } = await execute(environment.runtimeBinary, ["project-ee-policies"], {
        cwd: environment.installationRoot,
        env: runtimeChildEnv(environment),
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024, timeout: 120_000,
      });
      return JSON.parse(stdout);
    },
  });
}

function validateHome(home) {
  if (!windows) return;
  if (!absoluteHostPath(home) || path.parse(home).root === home) throw new Error("Windows Home must be a directory below a local drive root.");
  const stat = fs.lstatSync(home, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Windows Home must be an ordinary directory.");
  privateEntry(home, stat.mode);
}

function readEnvironmentFile(file) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) { if (error.code === "ENOENT") return {}; throw new Error(`Client environment cannot be inspected: ${error.message}`); }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > 64 * 1024) throw new Error("Client environment must be a bounded regular .env file.");
  if (!privateEntry(file, stat.mode)) throw new Error("Client environment file permissions are too broad; expected mode 0600.");
  return parseEnv(fs.readFileSync(file, "utf8"));
}

function distributionHint(environment) {
  if (environment?.repoRoot && environment.installationRoot === path.join(environment.repoRoot, "app", "build", "cli", "runtime")) {
    const bundle = path.join(environment.repoRoot, "app", "build", "Octopus.app");
    if (process.platform === "darwin" && fs.existsSync(path.join(bundle, "Contents", "Resources", "app", "local-packages"))) {
      return `Build it with: ${PACKAGE_COMMAND}, or pass --bundle "${bundle}" to use the packaged desktop bundle.`;
    }
  }
  return `Build it with: ${PACKAGE_COMMAND}, or pass --bundle <path> to select an existing compatible distribution.`;
}

function requireDistribution(environment) {
  const repoInstallation = environment.installationRoot === environment.repoRoot;
  const hint = distributionHint(environment);
  for (const root of [environment.sourceRegistry, environment.packageRoots.sourceRegistryRoot]) {
    if ((!repoInstallation && !fs.existsSync(path.join(root, ".octopus-source.json"))) || !fs.existsSync(path.join(root, "interface"))) {
      throw new Error(`Terminal distribution is incomplete at '${root}'. ${hint}`);
    }
  }
  for (const name of ["packages", "packs"]) {
    if (!fs.existsSync(path.join(environment.packageRoots.libraryRoot, name))) {
      throw new Error(`Terminal package library is incomplete at '${environment.packageRoots.libraryRoot}'. ${hint}`);
    }
  }
}

function environmentValue(environment, key) {
  if (typeof key !== "string" || !key) return null;
  const env = privateEnvironments.get(environment)?.childEnv ?? process.env;
  const value = env?.[windows ? key.toUpperCase() : key];
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function requireExecutable(file, label, environment = null) {
  try {
    const stat = fs.statSync(file);
    if (!isExecutable(stat)) throw new Error("not an executable");
    if (!windows) fs.accessSync(file, fs.constants.X_OK);
  } catch {
    throw new Error(`The ${label} binary is unavailable at '${file}'. ${distributionHint(environment)}`);
  }
}

function requireSocketLength(file) {
  if (windows) { localEndpoint(file); return; }
  const limit = process.platform === "darwin" ? 103 : 107;
  if (Buffer.byteLength(file) > limit) throw new Error(`Octopus Home is too long for a Unix socket (${limit} bytes maximum). Choose a shorter --home.`);
}
function socketAccepts(file, timeoutMs) {
  return new Promise((resolve) => {
    const socket = net.createConnection(localEndpoint(file));
    const timer = setTimeout(() => finish(false), positiveTimeout(timeoutMs));
    let settled = false;
    function finish(value) { if (settled) return; settled = true; clearTimeout(timer); socket.destroy(); resolve(value); }
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}
function positiveTimeout(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error("Timeout must be a positive integer in milliseconds.");
  return value;
}
function assertNotAborted(signal) { if (signal?.aborted) { const error = new Error("Terminal operation cancelled; any shared runtime already started remains running."); error.code = "ABORT_ERR"; throw error; } }
function runtimeError(message, environment) { const error = new Error(`${message} Runtime log: ${environment.logPath}`); error.logPath = environment.logPath; return error; }

module.exports = { taskRetirementBarrier, resolveEnvironment, resolvePackageRoots, createEnvironment, status, start, startForeground, bootstrap, runRuntimeCommand, projectionStore, requireDistribution, environmentValue };
