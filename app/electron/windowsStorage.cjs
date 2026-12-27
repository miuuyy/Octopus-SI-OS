const fs = require("node:fs");
const path = require("node:path");

let binding;

function nativeWindowsStorage() {
  if (process.platform !== "win32") throw new Error("Windows storage requires a Windows host.");
  return binding ??= require(path.join(__dirname, "..", "native", "build", "octopus-filesystem.node"));
}

function windowsSegment(value) {
  return typeof value === "string" && !!value && !/[\u0000-\u001f<>:"/\\|?*]|[. ]$/.test(value)
    && !/^(?:CON|NUL|AUX|PRN|CONIN\$|CONOUT\$|(?:COM|LPT)[0-9¹²³]) *(?:\.|$)/i.test(value);
}

function absoluteHostPath(value, platform = process.platform) {
  if (typeof value !== "string" || value.includes("\0")) return false;
  if (platform !== "win32") return path.posix.isAbsolute(value);
  return /^[a-z]:[\\/]/i.test(value) && value.slice(3).split(/[\\/]/).every((part, index, parts) =>
    (!part && index === parts.length - 1) || windowsSegment(part));
}

function fileIdentityValue(value, platform = process.platform) {
  if (platform === "win32") {
    if (typeof value !== "bigint" || value < 0n || value > 0xffffffffffffffffn) {
      throw new Error("Windows file identity needs an exact unsigned 64-bit value.");
    }
    return value.toString(10);
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) throw new Error("File identity exceeds the supported range.");
  return number;
}

function isIdentityValue(value, platform = process.platform) {
  if (platform !== "win32") return Number.isSafeInteger(value) && value >= 0;
  return typeof value === "string" && /^(?:0|[1-9][0-9]{0,19})$/.test(value) && BigInt(value) <= 0xffffffffffffffffn;
}

function privateEntry(file, mode) {
  if (process.platform !== "win32") return (Number(mode) & 0o077) === 0;
  nativeWindowsStorage().assertPrivate(file);
  return true;
}

function readPrivateFileSync(file, label, limit) {
  const expected = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!expected) return null;
  if (!expected.isFile() || expected.isSymbolicLink() || expected.nlink !== 1n
      || expected.size <= 0n || expected.size > BigInt(limit)) {
    throw new Error(`${label} must be a nonempty regular file with a single link and at most ${limit} bytes.`);
  }
  if (process.platform === "win32") {
    const storage = nativeWindowsStorage();
    storage.assertPrivate(path.dirname(file));
    storage.assertPrivate(file);
  } else if (expected.uid !== BigInt(process.getuid()) || !privateEntry(file, expected.mode)) {
    throw new Error(`${label} must belong to the current user and have mode 0600.`);
  }
  const flags = process.platform === "win32" ? fs.constants.O_RDONLY
    : fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  const fd = fs.openSync(file, flags);
  try {
    const unchanged = (stat) => {
      if (!stat.isFile() || stat.dev !== expected.dev || stat.ino !== expected.ino || stat.nlink !== 1n
          || stat.size !== expected.size || stat.mtimeNs !== expected.mtimeNs || stat.ctimeNs !== expected.ctimeNs) {
        throw new Error(`${label} changed while being read.`);
      }
    };
    unchanged(fs.fstatSync(fd, { bigint: true }));
    const bytes = Buffer.alloc(Number(expected.size));
    for (let offset = 0; offset < bytes.length;) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) throw new Error(`${label} ended before its declared size.`);
      offset += count;
    }
    unchanged(fs.lstatSync(file, { bigint: true }));
    return bytes.toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function privateDirectorySync(directory) {
  if (process.platform !== "win32") return fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!absoluteHostPath(directory) || path.parse(directory).root === directory) {
    throw new Error("A private Windows directory must be below a local drive root.");
  }
  const parent = path.dirname(directory);
  const stat = fs.lstatSync(parent, { throwIfNoEntry: false });
  if (!stat) privateDirectorySync(parent);
  else if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync.native(parent) !== parent) {
    throw new Error(`The parent of '${directory}' must be an ordinary canonical directory.`);
  }
  nativeWindowsStorage().privateDirectory(directory, false);
}

function prepareAccountDirectory(codexHome) {
  if (process.platform !== "win32") throw new Error("The Windows account directory requires a Windows host.");
  privateDirectorySync(codexHome);
  nativeWindowsStorage().accountLock(path.join(codexHome, "auth.lock"));
}

function preparePublicationLock(home) {
  if (process.platform !== "win32") throw new Error("The Windows publication lock requires a Windows host.");
  if (!absoluteHostPath(home) || home !== path.resolve(home)) throw new Error("Invalid publication Home path.");
  const file = require("./hostPlatform.cjs").windowsPublicationLock(home);
  privateDirectorySync(path.dirname(file));
  nativeWindowsStorage().publicationLock(file);
  return file;
}

async function createPrivateDirectory(directory, { exclusive = false } = {}) {
  if (process.platform !== "win32") return fs.promises.mkdir(directory, { recursive: !exclusive, mode: 0o700 });
  if (!exclusive) return privateDirectorySync(directory);
  nativeWindowsStorage().privateDirectory(directory, true);
}

async function openPlainFile(file, flags = fs.constants.O_RDONLY) {
  if (process.platform !== "win32") return fs.promises.open(file, flags | fs.constants.O_NOFOLLOW);
  const handle = await fs.promises.open(file, flags);
  try {
    await verifyOpenedFile(file, handle);
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function openOwnedFile(file) {
  const handle = await openPlainFile(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    if (process.platform === "win32") {
      nativeWindowsStorage().assertPrivate(file);
      await verifyOpenedFile(file, handle);
    } else if ((await handle.stat()).uid !== process.getuid()) {
      throw new Error("The staged file must belong to the current user.");
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function verifyOpenedFile(file, handle) {
  const [named, opened] = await Promise.all([fs.promises.lstat(file, { bigint: true }), handle.stat({ bigint: true })]);
  if (!named.isFile() || named.isSymbolicLink() || named.dev !== opened.dev || named.ino !== opened.ino) {
    throw new Error(`Expected an unchanged regular file at '${file}'.`);
  }
}

async function syncDirectory(directory) {
  if (process.platform === "win32") return nativeWindowsStorage().syncDirectory(directory);
  const handle = await fs.promises.open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function moveFile(source, destination, replace = true) {
  if (process.platform === "win32") return nativeWindowsStorage().moveWriteThrough(source, destination, replace);
  if (replace) return fs.promises.rename(source, destination);
  await fs.promises.link(source, destination);
  await fs.promises.unlink(source);
}

async function moveDirectory(source, destination) {
  if (process.platform === "win32") return nativeWindowsStorage().moveWriteThrough(source, destination, false);
  await fs.promises.rename(source, destination);
}

async function recoverInterruptedWrites(directory, label) {
  const entries = await fs.promises.readdir(directory, { withFileTypes: true });
  let changed = false;
  for (const entry of entries) {
    if (!/^\.[A-Za-z0-9._-]+\.json-[0-9]+-[0-9a-f-]{36}\.tmp$/.test(entry.name)) continue;
    const file = path.join(directory, entry.name);
    const stat = await fs.promises.lstat(file);
    if (!entry.isFile() || !stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(`${label} interrupted write '${file}' is not a regular file`);
    }
    await fs.promises.unlink(file);
    changed = true;
  }
  if (changed) await syncDirectory(directory);
}

async function stableReadFile(filePath, maximumBytes, label, open = openPlainFile) {
  const handle = await open(filePath);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > maximumBytes) throw new Error(`${label} exceeds ${maximumBytes} bytes or is not a regular file`);
    const bytes = await handle.readFile();
    const after = await handle.stat();
    if (bytes.byteLength !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
      throw new Error(`${label} changed while it was being read`);
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

module.exports = {
  nativeWindowsStorage, windowsSegment, absoluteHostPath, fileIdentityValue, isIdentityValue, privateEntry, readPrivateFileSync,
  privateDirectorySync, prepareAccountDirectory, preparePublicationLock, createPrivateDirectory, openPlainFile, openOwnedFile, verifyOpenedFile, syncDirectory, moveFile, moveDirectory,
  recoverInterruptedWrites, stableReadFile,
};
