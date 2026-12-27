'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { constants } = fs;

function canonical(value) {
  return Array.isArray(value) ? `[${value.map(canonical).join(',')}]` : value !== null && typeof value === 'object'
    ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value);
}
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const canonicalDigest = value => sha(canonical(value));
function isExactObject(value, allowed, required = allowed) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every(key => allowed.includes(key)) && required.every(key => Object.hasOwn(value, key));
}

function createBrowserStorage(windowsStorage, nativePath, hostRoot) {
  const windows = process.platform === 'win32';
  if (windows && (!windowsStorage || typeof nativePath !== 'function')) throw new Error('The Windows browser host requires native storage access checks');
  const exclusiveWrite = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY;
  function absolute(filename) {
    return typeof filename === 'string' && (windows ? windowsStorage.absoluteHostPath(filename) : path.isAbsolute(filename));
  }
  function access(filename, stat, mode) {
    if (!windows) return Number(stat.uid) === process.getuid() && (mode === undefined || (Number(stat.mode) & 0o777) === mode);
    if (!absolute(filename)) return false;
    if (filename === hostRoot || path.dirname(filename) === hostRoot) {
      windowsStorage.nativeWindowsStorage().assertPrivateHostEntry(filename);
      return true;
    }
    return windowsStorage.privateEntry(filename);
  }
  function ownedFile(filename, stat) {
    if (!windows) return stat.uid === process.getuid();
    if (!absolute(filename)) return false;
    windowsStorage.nativeWindowsStorage().assertOwned(filename);
    return true;
  }
  function mkdirSync(directory) {
    if (windows) return windowsStorage.privateDirectorySync(directory);
    try { fs.mkdirSync(directory, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  async function mkdir(directory, exclusive = false) {
    if (windows) return windowsStorage.createPrivateDirectory(directory, { exclusive });
    try { await fs.promises.mkdir(directory, { mode: 0o700 }); }
    catch (error) { if (exclusive || error.code !== 'EEXIST') throw error; }
  }
  async function open(filename, flags = constants.O_RDONLY) {
    if (!windows) return fs.promises.open(filename, flags | constants.O_NOFOLLOW, 0o600);
    if (!absolute(filename)) throw new Error('Expected a canonical local browser file path');
    return windowsStorage.openPlainFile(filename, flags);
  }
  async function create(filename) {
    const handle = await open(filename, exclusiveWrite);
    try {
      if (!access(filename, await handle.stat(), 0o600)) throw new Error('Expected a private browser file');
      return handle;
    } catch (error) {
      await handle.close();
      await fs.promises.unlink(filename);
      throw error;
    }
  }
  function createEmptySync(filename) {
    if (!absolute(filename)) throw new Error('Expected a canonical local browser file path');
    fs.closeSync(fs.openSync(filename, windows ? exclusiveWrite : exclusiveWrite | constants.O_NOFOLLOW, 0o600));
  }
  async function replace(temporary, filename) {
    if (windows) return windowsStorage.moveFile(temporary, filename);
    await fs.promises.rename(temporary, filename);
  }
  async function syncDirectory(directory) {
    if (windows) return windowsStorage.syncDirectory(directory);
    const handle = await fs.promises.open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { await handle.sync(); } finally { await handle.close(); }
  }
  return Object.freeze({
    absolute, access, ownedFile, mkdir, mkdirSync, open, create, createEmptySync, replace, syncDirectory,
    nativePath: filename => windows && typeof filename === 'string' ? nativePath(filename) : filename,
    validName: name => !windows || windowsStorage.windowsSegment(name),
  });
}

module.exports = { createBrowserStorage, canonical, sha, canonicalDigest, isExactObject };
