module.exports = { jsonDocumentDigest, readJsonFile, readOptionalRegularJsonDocument, readRegularJsonDocument, requirePlainDirectory, requireUnchangedJsonDigest, stableJson };

const fs = require("node:fs/promises");
const crypto = require("node:crypto");
const { openPlainFile } = require("../windowsStorage.cjs");

async function readJsonFile(file) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new Error(`json parse failed: ${file}: ${error.message}`);
  }
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function jsonDocumentDigest(value) {
  return crypto.createHash("sha256").update(`${JSON.stringify(value, null, 2)}\n`).digest("hex");
}

async function readWindowsDocument(file, label) {
  const before = await fs.lstat(file, { bigint: true });
  if (before.isSymbolicLink() || !before.isFile()) throw new Error(`${label} must be a regular file`);
  const changed = () => new Error(`${label} changed while it was read`);
  const handle = await openPlainFile(file).catch(error => {
    if (error.code === "ENOENT") throw changed();
    throw error;
  });
  try {
    const verify = async () => {
      const [opened, named] = await Promise.all([
        handle.stat({ bigint: true }),
        fs.lstat(file, { bigint: true }).catch(error => {
          if (error.code === "ENOENT") throw changed();
          throw error;
        }),
      ]);
      for (const stat of [opened, named]) {
        if (!stat.isFile() || stat.isSymbolicLink() || stat.dev !== before.dev || stat.ino !== before.ino
          || stat.size !== before.size || stat.mtimeNs !== before.mtimeNs || stat.mode !== before.mode
          || stat.nlink !== before.nlink) throw changed();
      }
      return before.ctimeNs !== opened.ctimeNs || before.ctimeNs !== named.ctimeNs;
    };
    const body = await handle.readFile();
    if (BigInt(body.byteLength) !== before.size) throw changed();
    const stat = await handle.stat();
    const metadataChanged = await verify();
    if (metadataChanged) {
      const chunk = Buffer.allocUnsafe(Math.min(body.length, 64 * 1024));
      for (let offset = 0; offset < body.length;) {
        const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, body.length - offset), offset);
        if (!bytesRead || !chunk.subarray(0, bytesRead).equals(body.subarray(offset, offset + bytesRead))) throw changed();
        offset += bytesRead;
      }
      await verify();
    }
    return { body, stat };
  } finally {
    await handle.close();
  }
}

async function readPosixDocument(file, label) {
  const before = await fs.lstat(file);
  if (before.isSymbolicLink() || !before.isFile()) throw new Error(`${label} must be a regular file`);
  const body = await fs.readFile(file);
  const after = await fs.lstat(file);
  if (after.isSymbolicLink() || !after.isFile() || before.ino !== after.ino || before.dev !== after.dev || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
    throw new Error(`${label} changed while it was read`);
  }
  return { body, stat: after };
}

async function readRegularJsonDocument(file, label) {
  const observedBeforeReadMs = Date.now();
  const { body, stat } = process.platform === "win32"
    ? await readWindowsDocument(file, label)
    : await readPosixDocument(file, label);
  let document;
  try {
    document = JSON.parse(body.toString("utf8"));
  } catch (error) {
    throw new Error(`${label} is malformed JSON: ${error.message}`);
  }
  return { document, digest: crypto.createHash("sha256").update(body).digest("hex"), body, stat, observedBeforeReadMs };
}

async function readOptionalRegularJsonDocument(file, label) {
  try {
    return await readRegularJsonDocument(file, label);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function requireUnchangedJsonDigest(file, expectedDigest, label) {
  const current = await readRegularJsonDocument(file, label);
  if (current.digest !== expectedDigest) throw new Error(`${label} changed before the edit could be committed`);
}

async function requirePlainDirectory(directory, label) {
  const stat = await fs.lstat(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${label} must be a directory and not a symbolic link`);
}
