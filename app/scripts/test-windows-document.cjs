const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { readRegularJsonDocument } = require("../electron/projection/jsonFiles.cjs");
const { hashVerifiedRegularFile, WORKER_HASH_MIN_BYTES } = require("../electron/parallelFileHash.cjs");

for (const size of [37, WORKER_HASH_MIN_BYTES + 1]) {
  test("Windows package digest rechecks bytes across NTFS permission changes (" + size + " bytes)", {
    skip: process.platform !== "win32",
  }, async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "Octopus package "));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const file = path.join(directory, "module.bin");
    const body = Buffer.alloc(size, 65);
    const stamp = new Date("2026-01-01T00:00:00Z");
    const touch = async () => {
      await fs.chmod(file, 0o444);
      await fs.chmod(file, 0o666);
      await fs.utimes(file, stamp, stamp);
    };
    await fs.writeFile(file, body);
    await touch();
    const original = await fs.lstat(file, { bigint: true });
    const first = await hashVerifiedRegularFile(file, original);
    await touch();
    assert.notEqual((await fs.lstat(file, { bigint: true })).ctimeNs, original.ctimeNs);
    assert.deepEqual(await hashVerifiedRegularFile(file, original), first);
    assert.deepEqual(await hashVerifiedRegularFile(file, original, { useVerifiedCache: true }), first);
    const before = await fs.lstat(file, { bigint: true });
    const cache = new Map();
    await hashVerifiedRegularFile(file, before, { inodeDigestCache: cache });
    body[body.length - 1] = 66;
    await fs.writeFile(file, body);
    await touch();
    await assert.rejects(hashVerifiedRegularFile(file, before, { inodeDigestCache: cache }), /changed while reading/);
    await fs.rename(file, file + ".old");
    await fs.writeFile(file, body);
    await touch();
    await assert.rejects(hashVerifiedRegularFile(file, before), /changed while reading/);
  });
}

for (const change of ["attributes", "content", "replacement"]) {
  test("Windows descriptor read during " + change + " change", { skip: process.platform !== "win32" }, async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "Octopus file "));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const file = path.join(directory, "tool.json");
    const body = JSON.stringify({ value: "a".repeat(70000) });
    const timestamp = new Date("2026-01-01T00:00:00Z");
    await fs.writeFile(file, body);
    await fs.utimes(file, timestamp, timestamp);
    const before = await fs.stat(file, { bigint: true });
    const open = fs.open;
    let changed = false;
    t.mock.method(fs, "open", async (...args) => {
      const handle = await open(...args);
      if (args[0] !== file) return handle;
      const read = handle.readFile.bind(handle);
      t.mock.method(handle, "readFile", async () => {
        const bytes = await read();
        if (change === "content") {
          await fs.writeFile(file, body.slice(0, -3) + 'b"}');
        } else if (change === "replacement") {
          await fs.rename(file, file + ".old");
          await fs.writeFile(file, body);
        }
        await fs.chmod(file, 0o444);
        await fs.chmod(file, 0o666);
        await fs.utimes(file, timestamp, timestamp);
        const after = await fs.stat(file, { bigint: true });
        assert.equal(after.mtimeNs, before.mtimeNs);
        assert.equal(after.size, before.size);
        assert.notEqual(after.ctimeNs, before.ctimeNs);
        changed = true;
        return bytes;
      });
      return handle;
    });
    const result = readRegularJsonDocument(file, "tool");
    if (change === "attributes") assert.equal((await result).body.toString(), body);
    else await assert.rejects(result, /tool changed while it was read/);
    assert.ok(changed);
  });
}
