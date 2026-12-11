'use strict';

const fs = require('node:fs');
const path = require('node:path');
const modes = require('./engine-modes.json');
const crypto = require('node:crypto');
const RECEIPT = 'browser-engine.json';
const ENGINE_ROOT = 'Contents/Frameworks';

function check(value, message) { if (!value) throw new Error(message); }
function engineInfo(mode) {
  check(['standard', 'owned'].includes(mode) && Object.hasOwn(modes, mode), `Unknown browser engine mode: ${mode}`);
  const info = structuredClone(modes[mode]);
  Object.freeze(info.capabilities); Object.freeze(info.limits);
  return Object.freeze(info);
}
function packagingMode(args, env) {
  check(args.length <= 1 && (!args.length || /^--browser-engine=(standard|owned)$/.test(args[0])), 'Usage: package-macos.cjs [--browser-engine=standard|owned]');
  const flag = args.length ? args[0].split('=')[1] : null;
  const variable = env.OCTOPUS_BROWSER_ENGINE;
  if (variable !== undefined) engineInfo(variable);
  check(!flag || variable === undefined || variable === flag, 'Browser engine flag and OCTOPUS_BROWSER_ENGINE disagree');
  const mode = flag ?? variable ?? 'standard';
  const receipt = env.OCTOPUS_OWNED_ELECTRON_RECEIPT;
  check(mode !== 'owned' || typeof receipt === 'string' && receipt.length > 0, 'Owned browser mode requires OCTOPUS_OWNED_ELECTRON_RECEIPT');
  check(mode !== 'standard' || receipt === undefined, 'Standard browser mode cannot consume OCTOPUS_OWNED_ELECTRON_RECEIPT; select --browser-engine=owned or unset the receipt');
  return mode;
}
function windowsInventory(bundleRoot) {
  const locales = path.join(bundleRoot, 'locales');
  check(fs.lstatSync(locales).isDirectory() && fs.realpathSync.native(locales) === locales, 'Windows browser locales must be a canonical directory');
  const files = fs.readdirSync(bundleRoot).filter(name => ['Octopus.exe', 'icudtl.dat', 'vk_swiftshader_icd.json'].includes(name)
    || /\.(?:dll|pak|bin)$/i.test(name));
  files.push(...fs.readdirSync(locales).filter(name => /\.pak$/i.test(name)).map(name => 'locales/' + name));
  check(['Octopus.exe', 'resources.pak', 'icudtl.dat', 'locales/en-US.pak'].every(name => files.includes(name)),
    'Windows browser engine is incomplete');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const members = files.sort().map(relative => {
    const filename = path.join(bundleRoot, relative);
    const named = fs.lstatSync(filename, { bigint: true });
    check(named.isFile() && named.size > 0n && fs.realpathSync.native(filename) === filename, 'Expected a regular Windows browser engine file');
    const fd = fs.openSync(filename, 'r');
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      check(stat.dev === named.dev && stat.ino === named.ino && stat.size === named.size, 'Windows browser engine member changed during inventory');
      const hash = crypto.createHash('sha256');
      let bytes = 0;
      while (bytes < Number(stat.size)) {
        const read = fs.readSync(fd, buffer, 0, Math.min(buffer.length, Number(stat.size) - bytes));
        check(read > 0, 'Windows browser engine member was truncated');
        hash.update(buffer.subarray(0, read));
        bytes += read;
      }
      const after = fs.fstatSync(fd, { bigint: true });
      check(stat.size === after.size && stat.mtimeNs === after.mtimeNs, 'Windows browser engine member changed during inventory');
      return { path: relative, bytes, sha256: hash.digest('hex') };
    } finally { fs.closeSync(fd); }
  });
  return { members, sha256: crypto.createHash('sha256').update(JSON.stringify(members)).digest('hex') };
}
function standardInventory(bundleRoot, windows) {
  return windows ? windowsInventory(bundleRoot) : require('./macos/engine-artifact.cjs').inventory(bundleRoot, [ENGINE_ROOT]);
}
function sealBrowserEngine({ mode, bundleRoot, architecture, electronVersion, platform = process.platform }) {
  const info = engineInfo(mode);
  const windows = platform === 'win32';
  check(!windows || mode === 'standard', 'Windows requires the standard browser engine');
  check(['arm64', 'x64'].includes(architecture) && /^\d+\.\d+\.\d+$/.test(electronVersion), 'Invalid packaged browser engine identity');
  const resources = path.join(bundleRoot, windows ? 'resources' : 'Contents/Resources');
  check(fs.existsSync(path.join(resources, 'owned-browser-engine.json')) === (mode === 'owned'), 'Browser mode disagrees with its owned-engine receipt');
  const retained = mode === 'standard' ? standardInventory(bundleRoot, windows) : null;
  const receipt = { schema_version: 1, mode, architecture, electron_version: electronVersion,
    presentation_protocol: info.presentationProtocol,
    retained_engine: retained ? { root: windows ? '.' : ENGINE_ROOT, sha256: retained.sha256, member_count: retained.members.length } : null };
  fs.writeFileSync(path.join(resources, RECEIPT), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o644 });
  return receipt;
}
function verifyBrowserEngine(options) {
  check(options.isPackaged === true, 'Browser engine selection requires its explicit packaged receipt');
  const { resourcesRoot, executablePath, architecture, electronVersion } = options;
  const windows = (options.platform ?? process.platform) === 'win32';
  const bundleRoot = windows ? path.dirname(resourcesRoot) : path.dirname(path.dirname(resourcesRoot));
  const real = windows ? fs.realpathSync.native : fs.realpathSync;
  check(path.isAbsolute(resourcesRoot) && real(resourcesRoot) === resourcesRoot && real(executablePath) === executablePath
    && resourcesRoot === path.join(bundleRoot, windows ? 'resources' : 'Contents/Resources')
    && executablePath === path.join(bundleRoot, windows ? 'Octopus.exe' : 'Contents/MacOS/Octopus'), 'Browser engine receipt does not belong to this packaged client');
  const file = path.join(resourcesRoot, RECEIPT), stat = fs.lstatSync(file);
  check(stat.isFile() && !stat.isSymbolicLink() && stat.size <= 16384, 'Browser engine receipt must be a bounded regular file');
  const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
  const fields = ['schema_version', 'mode', 'architecture', 'electron_version', 'presentation_protocol', 'retained_engine'];
  check(receipt && Object.keys(receipt).length === fields.length && fields.every(key => Object.hasOwn(receipt, key)) && receipt.schema_version === 1, 'Browser engine receipt fields differ');
  const info = engineInfo(receipt.mode);
  check(!windows || receipt.mode === 'standard', 'Windows requires the standard browser engine');
  check(receipt.architecture === architecture && ['arm64', 'x64'].includes(architecture) && receipt.electron_version === electronVersion
    && receipt.presentation_protocol === info.presentationProtocol, 'Browser engine runtime identity differs from its packaged mode');
  if (receipt.mode === 'owned') {
    check(receipt.retained_engine === null, 'Owned mode must use its native acceptance receipt');
    return { mode: 'owned', info, engineProof: require('./macos/engine-artifact.cjs').verifyPackagedEngine(options) };
  }
  check(!fs.existsSync(path.join(resourcesRoot, 'owned-browser-engine.json')), 'Standard mode contains a conflicting owned-engine receipt');
  const retained = receipt.retained_engine;
  check(retained && Object.keys(retained).length === 3 && retained.root === (windows ? '.' : ENGINE_ROOT) && /^[a-f0-9]{64}$/.test(retained.sha256)
    && Number.isSafeInteger(retained.member_count) && retained.member_count > 0, 'Standard browser engine inventory is invalid');
  const current = standardInventory(bundleRoot, windows);
  check(current.sha256 === retained.sha256 && current.members.length === retained.member_count
    && (windows || current.members.some(member => member.type === 'file' && member.path === 'Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework')), 'Standard browser engine differs from the packaged inventory');
  return { mode: 'standard', info, engineProof: null };
}

module.exports = { engineInfo, packagingMode, sealBrowserEngine, verifyBrowserEngine };
