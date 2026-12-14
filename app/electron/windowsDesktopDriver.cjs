"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { windows_x64: { cua_driver: driver } } = require("../native/runtime.json");

const localHelper = "octopus-windows-desktop.exe";
const fileNames = ["cua-driver.exe", "cua-driver-uia.exe", localHelper];
const receiptName = "desktop-runtime.json";

async function inspectProgram(directory, name) {
  const file = path.join(directory, name);
  const meta = await fs.lstat(file, { bigint: true });
  if (!meta.isFile() || meta.nlink !== 1n || meta.size < 512n || meta.size > 128n * 1024n * 1024n || await fs.realpath(file) !== file) {
    throw new Error("Computer Use requires a regular installed executable for " + name);
  }
  const handle = await fs.open(file, "r");
  try {
    const hash = createHash("sha256");
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    const sameFile = stat => stat.isFile() && stat.nlink === 1n
      && stat.dev === meta.dev && stat.ino === meta.ino && stat.size === meta.size && stat.mtimeNs === meta.mtimeNs;
    if (!sameFile(await handle.stat({ bigint: true })) || !sameFile(await fs.lstat(file, { bigint: true }))
        || await fs.realpath(file) !== file) {
      throw new Error("Computer Use executable changed during verification");
    }
    const digest = hash.digest("hex");
    if (name !== localHelper && digest !== driver.files[name]) throw new Error("Unexpected Computer Use executable " + name);
    return digest;
  } finally {
    await handle.close();
  }
}

async function describeWindowsDesktopDriver(directory) {
  if (!path.isAbsolute(directory) || await fs.realpath(directory) !== directory) {
    throw new Error("Computer Use requires the canonical installation directory");
  }
  const files = {};
  for (const name of fileNames) files[name] = await inspectProgram(directory, name);
  return { schema_version: 1, version: driver.version, files };
}

async function verifyWindowsDesktopDriver(directory) {
  const actual = await describeWindowsDesktopDriver(directory);
  const file = path.join(directory, receiptName);
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > 4096 || await fs.realpath(file) !== file) throw new Error("Invalid Computer Use installation record");
  const record = JSON.parse(await fs.readFile(file, "utf8"));
  if (!require("node:util").isDeepStrictEqual(record, actual)) throw new Error("Computer Use installation is incomplete or has changed. Reinstall Octopus.");
  return { version: actual.version, directory };
}

module.exports = { describeWindowsDesktopDriver, verifyWindowsDesktopDriver, receiptName };
