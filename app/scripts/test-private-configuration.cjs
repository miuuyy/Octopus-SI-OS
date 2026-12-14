const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { createPrivateDirectory, nativeWindowsStorage, privateEntry } = require("../electron/windowsStorage.cjs");
const {
  readInterfacePrivateEnvironmentDocument, writeInterfacePrivateValues, atomicWritePrivateEnvironment,
} = require("../electron/projection/privateConfiguration.cjs");

const windows = process.platform === "win32";
const id = "world_test";
const declared = new Set(["TEST_SETTING", "OTHER_SETTING"]);

async function fixture(t) {
  if (windows) nativeWindowsStorage().configureFileOwner();
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "Octopus privé Каталог "));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const parent = path.join(root, "interfaces");
  await createPrivateDirectory(parent);
  const directory = path.join(parent, id);
  const file = path.join(directory, "environment.json");
  const read = () => readInterfacePrivateEnvironmentDocument(directory, id, declared);
  const save = changes => writeInterfacePrivateValues(directory, id, declared, changes);
  return { root, directory, file, read, save };
}

test("private interface settings stay private through creation, replacement and removal", async t => {
  const { directory, file, read, save } = await fixture(t);
  assert.equal((await read()).present, false);
  await save({ TEST_SETTING: "Пример" });
  const first = await read();
  const previous = await fs.readFile(file);
  assert.equal(first.values.get("TEST_SETTING"), "Пример");
  await save({ TEST_SETTING: "updated", OTHER_SETTING: "kept" });
  const current = await read();
  assert.notEqual(first.digest, current.digest);
  assert.equal(current.values.get("TEST_SETTING"), "updated");
  for (const item of [directory, file]) assert.ok(privateEntry(item, (await fs.lstat(item)).mode));
  await assert.rejects(atomicWritePrivateEnvironment(file, previous, first.digest, id, declared), /changed before commit/);
  assert.equal((await read()).digest, current.digest);
  assert.deepEqual(await fs.readdir(directory), ["environment.json"]);
  await save({ TEST_SETTING: null });
  assert.deepEqual([...(await read()).values], [["OTHER_SETTING", "kept"]]);
  await save({ OTHER_SETTING: null });
  assert.equal((await read()).present, false);
  assert.deepEqual(await fs.readdir(directory), []);
});

test("first provider setup creates missing interface storage below an existing Home", async t => {
  const { directory, read, save } = await fixture(t);
  const parent = path.dirname(directory);
  await fs.rmdir(parent);
  assert.equal((await read()).present, false);
  await assert.rejects(fs.stat(parent), { code: "ENOENT" });
  await save({ TEST_SETTING: "first" });
  assert.ok(privateEntry(parent, (await fs.lstat(parent)).mode));
  assert.equal((await read()).values.get("TEST_SETTING"), "first");
});

for (const kind of ["file", "directory"]) {
  test("private interface settings reject a shared " + kind + " before reading or writing", async t => {
    const { directory, file, read, save } = await fixture(t);
    await save({ TEST_SETTING: "fixture" });
    const before = await fs.readFile(file);
    const entry = kind === "file" ? file : directory;
    if (windows) {
      execFileSync(path.join(process.env.SystemRoot, "System32", "icacls.exe"), [entry, "/grant", "*S-1-1-0:(R)"], { windowsHide: true });
    } else {
      await fs.chmod(entry, kind === "file" ? 0o644 : 0o755);
    }
    const denied = windows ? { code: "EACCES" } : /not owner-only/;
    await assert.rejects(read(), denied);
    await assert.rejects(save({ TEST_SETTING: "changed" }), denied);
    await assert.rejects(save({ TEST_SETTING: null }), denied);
    assert.deepEqual(await fs.readFile(file), before);
    assert.deepEqual(await fs.readdir(directory), ["environment.json"]);
  });
}

test("private interface settings refuse linked documents and keep malformed values out of errors", async t => {
  const { root, file, read, save } = await fixture(t);
  await save({ TEST_SETTING: "fixture" });
  const alias = path.join(root, "alias");
  await fs.link(file, alias);
  await assert.rejects(read(), /single link/);
  await fs.unlink(alias);
  await fs.writeFile(file, '{"values":{"TEST_SETTING":"never-print-this" bad}}');
  await assert.rejects(read(), { message: "interface private environment 'world_test' is malformed JSON" });
});
