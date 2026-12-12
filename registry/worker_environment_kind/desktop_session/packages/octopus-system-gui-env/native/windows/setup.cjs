"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");

const rootSlot = "desktop_native_host_root";
const wire = "desktop.windows.v1";

function needsWindowsDesktopHost(plannedWrites) {
  let needed = false;
  for (const write of plannedWrites) {
    if (path.basename(write.destination) !== "desktop.json") continue;
    const config = JSON.parse(write.content);
    if (config?.schema_version !== 1 || config.transport?.wire !== wire
        || config.transport.host_root_slot !== rootSlot || !Number.isSafeInteger(config.transport.request_timeout_ms)
        || config.transport.request_timeout_ms <= 0 || config.transport.request_timeout_ms > 30000
        || typeof config.app_approval?.operator_interface !== "string" || !config.app_approval.operator_interface.trim()
        || typeof config.app_approval?.resume_tool !== "string" || !config.app_approval.resume_tool.trim()) {
      throw new Error("Windows Computer Use requires a desktop transport and an operator approval route.");
    }
    needed = true;
  }
  return needed;
}

async function requirePrivateDirectory(directory, storage) {
  if (!storage || !storage.absoluteHostPath(directory) || path.resolve(directory) !== directory
      || path.parse(directory).root === directory) {
    throw new Error("Windows Computer Use requires a canonical local Home.");
  }
  const stat = await fs.lstat(directory, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || await fs.realpath(directory) !== directory
      || !storage.privateEntry(directory, stat.mode)) {
    throw new Error("Windows Computer Use requires a private directory in the selected Home.");
  }
  return stat;
}

async function bindWindowsDesktopHost({ octopusHomeRoot, host, windowsStorage, nativePath, created }) {
  const client = path.join(octopusHomeRoot, "client");
  const root = path.join(client, "desktop-native-host");
  if (Object.hasOwn(host.root_refs, rootSlot) && nativePath(host.root_refs[rootSlot]) !== root) {
    throw new Error("Windows Computer Use already declares another host directory. Setup cannot relocate it.");
  }
  for (const directory of [client, root]) {
    try { await requirePrivateDirectory(directory, windowsStorage); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      await windowsStorage.createPrivateDirectory(directory, { exclusive: true });
      const stat = await requirePrivateDirectory(directory, windowsStorage);
      created.push({ path: directory, dev: stat.dev, ino: stat.ino });
    }
  }
  host.root_refs[rootSlot] = root;
}

module.exports = { bindWindowsDesktopHost, needsWindowsDesktopHost, requirePrivateDirectory, rootSlot, wire };
