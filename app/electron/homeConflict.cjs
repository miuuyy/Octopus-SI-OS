"use strict";
const hostPlatform = require("./hostPlatform.cjs");


const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { writeJsonFileAtomicallySync } = require("./atomicJsonFile.cjs");

const CONTROL_TIMEOUT_MS = 5_000;
const DOCTOR_TIMEOUT_MS = 15_000;
const MAX_RECORD_BYTES = 32 * 1024;
const EXPLICIT_FRESH_HOME_PATTERNS = [
  /<!--\s*octopus:fresh-home-required\s*-->/i,
  /\brequires\s+a\s+fresh\s+home\b/i,
  /\bfresh\s+home\s+required\b/i,
  /\bbreaking\s+home\s+format\b/i,
];

function requireAbsolutePath(value, label) {
  if (typeof value !== "string" || !value.trim() || value.length > 4096 || value.includes("\0") || !path.isAbsolute(value)) {
    throw new Error(`${label} must be an absolute path`);
  }
  return path.resolve(value);
}

function readPreviousHomeRecord(recordPath) {
  let fd;
  try {
    fd = fs.openSync(recordPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (
      !stat.isFile()
      || stat.size > MAX_RECORD_BYTES
      || stat.nlink !== 1
      || (process.platform !== "win32" && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))
    ) {
      return null;
    }
    const parsed = JSON.parse(fs.readFileSync(fd, "utf8"));
    if (
      !parsed
      || typeof parsed !== "object"
      || Array.isArray(parsed)
      || parsed.schema_version !== 1
      || typeof parsed.previous_home !== "string"
      || !path.isAbsolute(parsed.previous_home)
      || typeof parsed.current_home !== "string"
      || !path.isAbsolute(parsed.current_home)
      || typeof parsed.archived_at !== "string"
    ) {
      return null;
    }
    const previousHome = path.resolve(parsed.previous_home);
    const statDir = fs.lstatSync(previousHome, { throwIfNoEntry: false });
    if (!statDir || !statDir.isDirectory() || statDir.isSymbolicLink()) return null;
    return {
      previousHome,
      currentHome: path.resolve(parsed.current_home),
      archivedAt: parsed.archived_at,
      fromVersion: typeof parsed.from_version === "string" ? parsed.from_version : "",
      toVersion: typeof parsed.to_version === "string" ? parsed.to_version : "",
      reasons: Array.isArray(parsed.reasons)
        ? parsed.reasons.filter((entry) => typeof entry === "string" && entry.trim()).slice(0, 8)
        : [],
    };
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function writePreviousHomeRecord(recordPath, record) {
  const payload = {
    schema_version: 1,
    previous_home: requireAbsolutePath(record.previousHome, "previousHome"),
    current_home: requireAbsolutePath(record.currentHome, "currentHome"),
    archived_at: typeof record.archivedAt === "string" && record.archivedAt ? record.archivedAt : new Date().toISOString(),
    from_version: typeof record.fromVersion === "string" ? record.fromVersion : "",
    to_version: typeof record.toVersion === "string" ? record.toVersion : "",
    reasons: Array.isArray(record.reasons)
      ? record.reasons.filter((entry) => typeof entry === "string" && entry.trim()).slice(0, 8)
      : [],
  };
  fs.mkdirSync(path.dirname(recordPath), { recursive: true, mode: 0o700 });
  writeJsonFileAtomicallySync(recordPath, payload, { mode: 0o600 });
  return payload;
}

function clearPreviousHomeRecord(recordPath) {
  try {
    fs.rmSync(recordPath, { force: true });
    return { cleared: true };
  } catch (error) {
    if (error?.code === "ENOENT") return { cleared: true };
    throw error;
  }
}

function formatArchiveStamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function proposedArchiveHomePath(currentHome, now = new Date()) {
  const resolved = requireAbsolutePath(currentHome, "OCTOPUS_HOME");
  const parent = path.dirname(resolved);
  const base = path.basename(resolved);
  const stamp = formatArchiveStamp(now);
  for (let suffix = 0; suffix < 100; suffix += 1) {
    const candidate = path.join(parent, `${base}-previous-${stamp}${suffix === 0 ? "" : `-${suffix}`}`);
    if (!fs.lstatSync(candidate, { throwIfNoEntry: false })) return candidate;
  }
  throw new Error(`Could not choose an unused backup path beside ${resolved}`);
}

function homeHasPersistedState(currentHome) {
  const resolved = requireAbsolutePath(currentHome, "OCTOPUS_HOME");
  for (const relative of ["registry", "state/runs", "state/ee_instances", "ledger/movements.jsonl", "client-state/workspace/receipts", "client/package-state"]) {
    const candidate = path.join(resolved, relative);
    const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isFile()) return true;
    if (stat.isDirectory()) {
      try {
        if (fs.readdirSync(candidate).length > 0) return true;
      } catch {}
    }
  }
  return false;
}

function readLiveRuntimePid(currentHome) {
  const file = path.join(currentHome, "state", "runtime-instance", "state.json");
  let state;
  try {
    state = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new Error(`Could not check the Octopus runtime at ${file}: ${error.message}`, { cause: error });
  }
  const pid = state?.pid;
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fff_ffff) {
    throw new Error(`Invalid Octopus runtime PID in ${file}`);
  }
  try {
    process.kill(pid, 0);
    return pid;
  } catch (error) {
    if (error?.code === "ESRCH") return null;
    if (error?.code === "EPERM") return pid;
    throw error;
  }
}

function sendControlStop(currentHome, timeoutMs = CONTROL_TIMEOUT_MS) {
  const socketPath = path.join(currentHome, "state", "runtime-instance", "control.sock");
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.createConnection(hostPlatform.localEndpoint(socketPath));
    const finish = (accepted) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(accepted);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    socket.once("connect", () => socket.write('{"request":"stop"}\n'));
    socket.once("data", () => finish(true));
    socket.once("error", () => finish(false));
    socket.once("end", () => finish(true));
  });
}

async function stopRuntimeCleanly(currentHome, timeoutMs = 10_000) {
  const resolved = requireAbsolutePath(currentHome, "OCTOPUS_HOME");
  const initialPid = readLiveRuntimePid(resolved);
  if (!initialPid) return { stopped: true, pid: null };
  await sendControlStop(resolved);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!readLiveRuntimePid(resolved)) return { stopped: true, pid: initialPid };
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return { stopped: false, pid: readLiveRuntimePid(resolved) };
}

function readJsonQuiet(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function summarizeDoctorOutput(output) {
  const lines = String(output || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("{") && !line.startsWith("}"))
    .slice(0, 2);
  const joined = lines.join(" ").replace(/\s+/g, " ").trim();
  return joined.length > 220 ? `${joined.slice(0, 219)}…` : joined;
}

function releaseBodyRequestsFreshHome(body) {
  const text = String(body || "");
  return EXPLICIT_FRESH_HOME_PATTERNS.some((pattern) => pattern.test(text));
}

function runRuntimeDoctorProcess(doctorBinary, currentHome, timeoutMs = DOCTOR_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const env = { ...process.env, OCTOPUS_HOME: currentHome };
    const currentPath = env.PATH || "";
    if (!currentPath.split(":").includes("/usr/local/bin")) {
      env.PATH = currentPath ? `${currentPath}:/usr/local/bin` : "/usr/local/bin";
    }
    let settled = false;
    let stdout = "";
    let stderr = "";
    const maxBytes = 1024 * 1024;
    const child = spawn(doctorBinary, ["doctor"], { env, stdio: ["ignore", "pipe", "pipe"] });
    const finish = (ok, detail) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok, detail });
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      finish(false, `Runtime doctor timed out after ${Math.round(timeoutMs / 1000)}s`);
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (chunk) => {
      if (stdout.length < maxBytes) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < maxBytes) stderr += chunk.toString("utf8");
    });
    child.once("error", (error) => finish(false, error instanceof Error ? error.message : String(error)));
    child.once("close", (code, signal) => {
      if (code === 0) finish(true, "");
      else finish(false, stderr || stdout || (signal ? `terminated by ${signal}` : `exited with status ${code}`));
    });
  });
}

async function inspectHomeUpdateConflicts({
  currentHome,
  stagedAppPath,
  releaseBody = "",
  runClientDoctor,
  runRuntimeDoctor,
}) {
  const resolvedHome = requireAbsolutePath(currentHome, "OCTOPUS_HOME");
  const proposedArchivePath = proposedArchiveHomePath(resolvedHome);
  if (!homeHasPersistedState(resolvedHome)) {
    return { hasConflict: false, reasons: [], proposedArchivePath };
  }

  const reasons = [];
  if (releaseBodyRequestsFreshHome(releaseBody)) {
    reasons.push("This release notes an incompatible Home format that requires a fresh Home.");
  }

  const stagedAppResources = path.join(stagedAppPath, "Contents", "Resources", "app");
  const stagedCodexReceipt = readJsonQuiet(path.join(stagedAppResources, "bin", "codex-cli-receipt.json"));
  const homeCodexReceipt = readJsonQuiet(
    path.join(resolvedHome, "registry", "interface", "world_provider_codex", "packages", "bin", "codex-cli-receipt.json"),
  );
  if (
    stagedCodexReceipt?.version
    && homeCodexReceipt?.version
    && stagedCodexReceipt.version !== homeCodexReceipt.version
  ) {
    reasons.push(
      `Bundled Codex CLI changed (${homeCodexReceipt.version} → ${stagedCodexReceipt.version}), which can conflict with installed provider descriptors in your current Home.`,
    );
  }

  const doctorBinary = path.join(stagedAppResources, "bin", "octopus");
  if (typeof runRuntimeDoctor === "function") {
    const result = await runRuntimeDoctor({ doctorBinary, currentHome: resolvedHome });
    if (result && result.ok === false) {
      const detail = summarizeDoctorOutput(result.detail);
      reasons.push(
        detail
          ? `The updated runtime doctor flagged your current Home: ${detail}`
          : "The updated runtime doctor reported compatibility findings with your current Home.",
      );
    }
  } else if (fs.existsSync(doctorBinary)) {
    const result = await runRuntimeDoctorProcess(doctorBinary, resolvedHome);
    if (!result.ok) {
      const detail = summarizeDoctorOutput(result.detail);
      reasons.push(
        detail
          ? `The updated runtime doctor flagged your current Home: ${detail}`
          : "The updated runtime doctor reported compatibility findings with your current Home.",
      );
    }
  }

  if (typeof runClientDoctor === "function") {
    const stagedSourceRegistry = path.join(stagedAppResources, "local-packages", "registry");
    const stagedLibraryRoot = path.join(stagedAppResources, "local-packages");
    if (fs.existsSync(stagedSourceRegistry) && fs.existsSync(stagedLibraryRoot)) {
      try {
        const report = await runClientDoctor({
          roots: {
            sourceRegistryRoot: stagedSourceRegistry,
            activeRegistryRoot: path.join(resolvedHome, "registry"),
            libraryRoot: stagedLibraryRoot,
            stateRoot: path.join(resolvedHome, "client", "package-state"),
          },
        });
        const blocking = (report?.findings ?? []).filter((entry) => entry?.code !== "client.home_not_configured");
        if (blocking.length > 0) {
          reasons.push(
            `Installed Home packages or receipts have ${blocking.length} compatibility finding${blocking.length === 1 ? "" : "s"} (${blocking[0].code}).`,
          );
        }
      } catch (error) {
        const detail = summarizeDoctorOutput(error instanceof Error ? error.message : String(error));
        reasons.push(
          detail
            ? `Client package inspection reported a Home conflict: ${detail}`
            : "Client package inspection reported a compatibility conflict with your current Home.",
        );
      }
    }
  }

  return {
    hasConflict: reasons.length > 0,
    reasons,
    proposedArchivePath,
  };
}

function checkHomeDirectory(source, expected = null) {
  if (requireAbsolutePath(source, "OCTOPUS_HOME") !== source || source === path.parse(source).root) {
    throw new Error("The Octopus Home must be a normalized absolute directory below the filesystem root.");
  }
  const stat = fs.lstatSync(source, { throwIfNoEntry: false, bigint: true });
  if (!stat?.isDirectory() || fs.realpathSync.native(source) !== source) {
    throw new Error(`Current Octopus Home is not a regular directory: ${source}`);
  }
  if (expected && (expected.dev !== stat.dev || expected.ino !== stat.ino)) {
    throw new Error(`The Octopus Home changed: ${source}`);
  }
  return stat;
}

function checkHomeArchive(source, destination, expected = null) {
  if (destination === source || path.dirname(destination) !== path.dirname(source)) {
    throw new Error("Backup Home must be a sibling of the current Octopus Home.");
  }
  const stat = checkHomeDirectory(source, expected);
  if (fs.lstatSync(destination, { throwIfNoEntry: false })) {
    throw new Error(`Backup Home path already exists: ${destination}`);
  }
  return stat;
}

function runtimeLockCommand() {
  if (process.platform === "darwin") return { command: "/usr/bin/lockf", args: ["-t", "0", "3"], busy: 75 };
  if (process.platform === "linux") return { command: "/usr/bin/flock", args: ["-n", "3"], busy: 1 };
  throw new Error("The Octopus runtime ownership lock is unavailable on this platform.");
}

function fileIdentity(stat) {
  return `${stat.dev}:${stat.ino}`;
}

function acquireHomeUpdateLock(home, expected = null) {
  const { command, args, busy } = runtimeLockCommand();
  const homeStat = checkHomeDirectory(home, expected);
  const state = path.join(home, "state");
  try {
    fs.mkdirSync(state, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const flags = fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  const stateFd = fs.openSync(state, flags | fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    const stateId = fileIdentity(fs.fstatSync(stateFd, { bigint: true }));
    const file = path.join(state, "runtime-instance.lock");
    const fd = fs.openSync(file, flags | fs.constants.O_RDWR | fs.constants.O_CREAT, 0o600);
    try {
      const lockStat = fs.fstatSync(fd, { bigint: true });
      if (!lockStat.isFile()) throw new Error(`The Octopus runtime lock is not a regular file: ${file}`);
      const result = spawnSync(command, args, { stdio: ["ignore", "pipe", "pipe", fd], encoding: "utf8" });
      if (result.error) throw result.error;
      if (result.status === busy) throw new Error(`The Octopus runtime lock is busy. Stop the runtime before updating ${home}.`);
      if (result.status !== 0) {
        throw new Error(`Could not lock the Octopus runtime at ${file}: ${result.stderr.trim() || result.signal || result.status}`);
      }
      const lockId = fileIdentity(lockStat);
      function verify(current = home) {
        checkHomeDirectory(current, homeStat);
        const namedState = fs.lstatSync(path.join(current, "state"), { bigint: true });
        const namedLock = fs.lstatSync(path.join(current, "state", "runtime-instance.lock"), { bigint: true });
        if (!namedState.isDirectory() || fileIdentity(namedState) !== stateId
            || !namedLock.isFile() || fileIdentity(namedLock) !== lockId) {
          throw new Error(`The Octopus runtime ownership path changed: ${current}`);
        }
      }
      verify();
      fs.fsyncSync(stateFd);
      return { fd, home, homeId: fileIdentity(homeStat), stateId, lockId, verify };
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
  } finally {
    fs.closeSync(stateFd);
  }
}

async function archiveHomeDirectory({
  currentHome,
  archivePath,
  fromVersion = "",
  toVersion = "",
  reasons = [],
  recordPath,
  stopRuntime = stopRuntimeCleanly,
}) {
  const source = requireAbsolutePath(currentHome, "OCTOPUS_HOME");
  const destination = archivePath
    ? requireAbsolutePath(archivePath, "Archive Home")
    : proposedArchiveHomePath(source);
  const sourceStat = checkHomeArchive(source, destination);

  const stopped = await stopRuntime(source);
  if (!stopped.stopped) {
    throw new Error(`Octopus runtime (PID ${stopped.pid}) is still running. Stop it before archiving this Home.`);
  }

  const record = {
    previousHome: destination,
    currentHome: source,
    archivedAt: new Date().toISOString(),
    fromVersion,
    toVersion,
    reasons,
  };
  const lock = acquireHomeUpdateLock(source, sourceStat);
  try {
    checkHomeArchive(source, destination, sourceStat);
    lock.verify();
    fs.renameSync(source, destination);
    try {
      lock.verify(destination);
      if (recordPath) writePreviousHomeRecord(recordPath, record);
    } catch (error) {
      try {
        checkHomeArchive(destination, source, sourceStat);
        fs.renameSync(destination, source);
      } catch (restoreError) {
        throw new Error(`Could not archive the Home (${error.message}) or restore ${destination} to ${source}: ${restoreError.message}`, { cause: restoreError });
      }
      throw error;
    }
    return record;
  } finally {
    fs.closeSync(lock.fd);
  }
}

module.exports = {
  acquireHomeUpdateLock,
  archiveHomeDirectory,
  checkHomeArchive,
  checkHomeDirectory,
  clearPreviousHomeRecord,
  homeHasPersistedState,
  inspectHomeUpdateConflicts,
  proposedArchiveHomePath,
  readLiveRuntimePid,
  readPreviousHomeRecord,
  releaseBodyRequestsFreshHome,
  runtimeLockCommand,
  sendControlStop,
  stopRuntimeCleanly,
  writePreviousHomeRecord,
};
