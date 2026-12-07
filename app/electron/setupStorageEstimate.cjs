"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");

async function directoryRegularFileBytes(root) {
  let total = 0;
  async function visit(current) {
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await visit(full);
      } else if (entry.isFile()) {
        try {
          const stat = await fs.lstat(full);
          if (stat.isFile() && !stat.isSymbolicLink()) total += stat.size;
        } catch {}
      }
    }
  }
  await visit(root);
  return total;
}

async function readJsonQuiet(file) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return null;
  }
}

async function nearestExistingStatfs(targetPath) {
  let current = path.resolve(targetPath);
  for (let depth = 0; depth < 32; depth += 1) {
    try {
      const stat = await fs.statfs(current, { bigint: true });
      return Number(stat.bavail * stat.bsize);
    } catch (error) {
      if (error?.code !== "ENOENT") return null;
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
  return null;
}

function resolveBridgeAssetManifestPath(localPackageRegistryRoot, accountBridge) {
  if (typeof accountBridge !== "string") return null;
  const match = accountBridge.match(/^interface:\/\/([A-Za-z0-9_-]+)\/(packages\/.+)$/);
  if (!match) return null;
  const segments = match[2].split("/");
  if (segments.some((part) => !part || part === "." || part === ".." || !/^[A-Za-z0-9_.-]+$/.test(part))) {
    return null;
  }
  const binaryPath = path.join(localPackageRegistryRoot, "interface", match[1], ...segments);
  return path.resolve(path.dirname(binaryPath), "..", "antigravity-acp.json");
}

async function estimateSetupStorage({
  baselineRegistryRoot,
  localPackageRegistryRoot,
  libraryRoot,
  octopusHome,
  platform = process.platform,
  arch = process.arch,
}) {
  const baselineBytes = baselineRegistryRoot ? await directoryRegularFileBytes(baselineRegistryRoot) : 0;
  const packageBytesById = {};
  const memberBytesCache = new Map();

  async function memberBytes(registryKind, owner) {
    const key = `${registryKind}/${owner}`;
    if (memberBytesCache.has(key)) return memberBytesCache.get(key);
    const bytes = await directoryRegularFileBytes(path.join(localPackageRegistryRoot, registryKind, owner));
    memberBytesCache.set(key, bytes);
    return bytes;
  }

  const packagesDir = path.join(libraryRoot, "packages");
  const packageFiles = await fs.readdir(packagesDir).catch(() => []);
  for (const name of packageFiles) {
    if (!name.endsWith(".json")) continue;
    const manifest = await readJsonQuiet(path.join(packagesDir, name));
    if (!manifest || typeof manifest.id !== "string" || !Array.isArray(manifest.members)) continue;
    let total = 0;
    for (const member of manifest.members) {
      if (typeof member?.registry_kind !== "string" || typeof member?.owner !== "string") continue;
      total += await memberBytes(member.registry_kind, member.owner);
    }
    packageBytesById[manifest.id] = total;
  }

  const providerDownloadById = {};
  const interfacesDir = path.join(localPackageRegistryRoot, "interface");
  const interfaceEntries = await fs.readdir(interfacesDir, { withFileTypes: true }).catch(() => []);
  const platformKey = `${platform}-${arch}`;
  for (const entry of interfaceEntries) {
    if (!entry.isDirectory()) continue;
    const descriptor = await readJsonQuiet(path.join(interfacesDir, entry.name, "interface.json"));
    const privateConfig = descriptor?.interface_driver_config?.private_config;
    if (privateConfig?.opencodex?.oauth_provider !== "antigravity-acp") continue;
    const manifestPath = resolveBridgeAssetManifestPath(localPackageRegistryRoot, privateConfig.account_bridge);
    if (!manifestPath) continue;
    const releaseManifest = await readJsonQuiet(manifestPath);
    const asset = releaseManifest?.assets?.[platformKey];
    if (
      asset
      && Number.isFinite(asset.archive_bytes)
      && Number.isFinite(asset.executable_bytes)
      && Number.isFinite(asset.harness_bytes)
    ) {
      providerDownloadById[descriptor.id] = {
        downloadBytes: asset.archive_bytes,
        installedBytes: asset.executable_bytes + asset.harness_bytes,
      };
    }
  }

  const availableBytes = octopusHome ? await nearestExistingStatfs(octopusHome) : null;
  return {
    baselineBytes,
    packageBytesById,
    providerDownloadById,
    availableBytes,
  };
}

module.exports = {
  directoryRegularFileBytes,
  estimateSetupStorage,
  nearestExistingStatfs,
};
