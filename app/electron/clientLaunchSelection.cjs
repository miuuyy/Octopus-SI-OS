"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { writeJsonFileAtomicallySync } = require("./atomicJsonFile.cjs");
const { absoluteHostPath, nativeWindowsStorage, privateDirectorySync } = require("./windowsStorage.cjs");
const { windowsCodexHome } = require("./hostPlatform.cjs");

function absolute(value, name) {
  if (!absoluteHostPath(value) || !value.trim() || value.length > 4096) {
    throw new Error(`${name} must be an absolute path`);
  }
  return path.resolve(value);
}

function readSelection(file) {
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
  try {
    if (process.platform === "win32") {
      const native = nativeWindowsStorage();
      native.assertPrivate(path.dirname(file));
      native.assertPrivate(file);
      const opened = fs.fstatSync(fd, { bigint: true });
      const named = fs.lstatSync(file, { bigint: true });
      if (!named.isFile() || named.dev !== opened.dev || named.ino !== opened.ino) {
        throw new Error("Client launch selection changed while opening");
      }
    }
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 16384 || stat.nlink !== 1
        || process.platform !== "win32" && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)) {
      throw new Error("Client launch selection must be an owned private file");
    }
    const value = JSON.parse(fs.readFileSync(fd, "utf8"));
    if (!value || value.schema_version !== 1 || Object.keys(value).length !== 3
        || value.home !== absolute(value.home, "Saved Home") || value.codex_home !== absolute(value.codex_home, "Saved Codex Home")) {
      throw new Error("Client launch selection is malformed");
    }
    return { home: value.home, codexHome: value.codex_home };
  } finally { fs.closeSync(fd); }
}

function resolveClientLaunchSelection({ selectionPath, userRoot, env }) {
  const configuredHome = env.OCTOPUS_HOME?.trim();
  const saved = configuredHome ? null : readSelection(selectionPath);
  const home = absolute(configuredHome || saved?.home || path.join(userRoot, ".octopus"), "OCTOPUS_HOME");
  if (process.platform === "win32") {
    const codexHome = windowsCodexHome(home);
    if (saved && saved.codexHome !== codexHome) throw new Error("Saved Codex account directory is outside the selected Home");
    return { home, codexHome };
  }
  const configuredCodex = env.CODEX_HOME?.trim();
  return {
    home,
    codexHome: configuredCodex ? absolute(configuredCodex, "CODEX_HOME") : saved?.codexHome,
  };
}

function saveClientLaunchSelection(file, selection) {
  const value = { schema_version: 1, home: absolute(selection.home, "Home"), codex_home: absolute(selection.codexHome, "Codex Home") };
  const root = path.dirname(file);
  if (process.platform === "win32" && value.codex_home !== windowsCodexHome(value.home)) {
    throw new Error("Codex account directory must belong to the selected Home");
  }
  privateDirectorySync(root);
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink() || process.platform !== "win32" && stat.uid !== process.getuid()) {
    throw new Error("Client launch selection directory is not owned by this user");
  }
  try {
    const saved = readSelection(file);
    if (saved?.home === value.home && saved?.codexHome === value.codex_home) return;
  } catch (error) {
    throw new Error(`Client launch selection cannot be updated: ${error.message}`);
  }
  writeJsonFileAtomicallySync(file, value);
  if (process.platform !== "win32") {
    const directory = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
  }
}

module.exports = { resolveClientLaunchSelection, saveClientLaunchSelection };
