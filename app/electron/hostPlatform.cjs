const crypto = require("node:crypto");
const path = require("node:path");

function nativePath(value, platform = process.platform) {
  if (platform !== "win32") return value;
  const windows = value.replaceAll("/", "\\");
  if (/^\\\\\?\\UNC\\/i.test(windows)) return "\\\\" + windows.slice(8);
  if (/^\\\\\?\\[a-z]:\\/i.test(windows)) return windows.slice(4);
  return windows;
}

function localEndpoint(value, platform = process.platform) {
  if (platform !== "win32") return value;
  const logical = nativePath(value, platform);
  if (!/^[a-z]:\\/i.test(logical) || logical.includes("\0") || path.win32.normalize(logical) !== logical) {
    throw new Error("A local Windows endpoint must be an absolute, normalized drive path");
  }
  const key = logical.replace(/[A-Z]/g, ch => ch.toLowerCase());
  return "\\\\.\\pipe\\octopus-" + crypto.createHash("sha256").update(key, "utf8").digest("hex");
}

function executableName(name, platform = process.platform) {
  return platform === "win32" && !/\.exe$/i.test(name) ? name + ".exe" : name;
}

function isExecutable(stat, platform = process.platform) {
  return !!stat?.isFile() && (platform === "win32" || !!(Number(stat.mode) & 0o111));
}

function windowsCodexHome(home) {
  return path.win32.join(home, "interfaces", "world_provider_codex", "app-server-home");
}

function windowsRuntimeCommand(binary) {
  return "& '" + binary.replaceAll("'", "''") + "' up";
}

function windowsPublicationLock(home) {
  return path.win32.join(home, "state", "publication.lock");
}

function windowsHomeEnvironment(home) {
  const codex = windowsCodexHome(home);
  return {
    OCTOPUS_HOME: home,
    OCTOPUS_PUBLICATION_LOCK_FILE: windowsPublicationLock(home),
    OCTOPUS_MACHINE_CODEX_AUTH_FILE: path.win32.join(codex, "auth.json"),
    OCTOPUS_MACHINE_CODEX_AUTH_LOCK_FILE: path.win32.join(codex, "auth.lock"),
  };
}

function windowsRuntimeEnvironment({ installationRoot, home, runtimeBinary, sourceRegistry, userRoot, inheritedPath }) {
  const bin = path.win32.join(installationRoot, "bin");
  const search = new Map();
  for (const dir of [path.win32.join(bin, "python"), path.win32.dirname(runtimeBinary), bin, ...(inheritedPath ?? "").split(";")]) {
    if (!dir) continue;
    const key = path.win32.normalize(dir).toLowerCase();
    if (!search.has(key)) search.set(key, dir);
  }
  return {
    ...windowsHomeEnvironment(home),
    OCTOPUS_INSTALLATION_ROOT: installationRoot,
    OCTOPUS_SOURCE_REGISTRY: sourceRegistry,
    OCTOPUS_RUNTIME_BIN: runtimeBinary,
    HOME: userRoot,
    PATH: [...search.values()].join(";"),
  };
}

module.exports = { nativePath, localEndpoint, executableName, isExecutable, windowsCodexHome, windowsRuntimeCommand, windowsPublicationLock, windowsHomeEnvironment, windowsRuntimeEnvironment };
