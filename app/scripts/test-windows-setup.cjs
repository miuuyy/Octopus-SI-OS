const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { copySnapshot } = require("../electron/localPackages.cjs");
const { localEndpoint } = require("../electron/hostPlatform.cjs");
const {
  absoluteHostPath, createPrivateDirectory, fileIdentityValue, isIdentityValue, moveFile,
  nativeWindowsStorage, prepareAccountDirectory, preparePublicationLock, syncDirectory, windowsSegment,
} = require("../electron/windowsStorage.cjs");
const { pipeName } = require("../../registry/interface/world_operator_chat/client/windowsHost.cjs");

async function temporary(t) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "Octopus ß 漢字 "));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test("Windows setup preserves local Unicode paths, exact file indices and the operator pipe address", () => {
  const logical = "C:\\Users\\Илья\\My Home\\app-server-control\\a.sock";
  assert.ok(absoluteHostPath(logical, "win32"));
  assert.equal(pipeName(logical), localEndpoint(logical, "win32"));
  assert.equal(pipeName("\\\\?\\" + logical), pipeName(logical));
  assert.notEqual(pipeName(logical), pipeName(logical.replace("И", "и")));
  for (const value of ["C:", "\\file", "\\\\host\\share", "C:\\Home\\..\\bad", "D:\\x:stream", "D:\\AUX.txt"]) {
    assert.equal(absoluteHostPath(value, "win32"), false, value);
  }
  for (const segment of ["CON", "a/b", "a\\b", "COM1.ini", ".", "test.", "a ", "NUL", "bad?"]) assert.ok(!windowsSegment(segment));
  const high = 18446744073709551615n;
  assert.equal(fileIdentityValue(high, "win32"), String(high));
  assert.ok(isIdentityValue(String(high), "win32"));
  for (const value of [10, "00", "-1", "1.5", String(high + 1n)]) assert.ok(!isIdentityValue(value, "win32"));
});

test("Windows package staging copies exact bytes into independent files and rejects a stale source", async t => {
  const root = await temporary(t);
  const source = path.join(root, "binary.exe");
  const body = Buffer.alloc(1024 * 1024 + 47, 0xad);
  await fs.writeFile(source, body);
  const stat = await fs.lstat(source);
  const entry = { path: source, relative_path: "bin/worker.exe", size: body.length, mode: stat.mode & 0o777,
    sha256: createHash("sha256").update(body).digest("hex") };
  const snapshot = { directories: ["", "bin"], files: [entry] };
  const destination = path.join(root, "installed");
  const options = { platform: "win32", collectPreimage: true, syncFiles: true };
  const { preimage } = await copySnapshot(snapshot, destination, undefined, options);
  const copy = path.join(destination, entry.relative_path);
  assert.deepEqual(await fs.readFile(copy), body);
  const installed = await fs.lstat(copy, { bigint: true });
  assert.notEqual(installed.ino, (await fs.lstat(source, { bigint: true })).ino);
  assert.equal(preimage.entries[1].identity.inode, fileIdentityValue(installed.ino));
  assert.deepEqual(preimage.entries.map(row => row.relative_path), ["bin", "bin/worker.exe"]);
  await fs.writeFile(source, Buffer.alloc(body.length, 1));
  await assert.rejects(copySnapshot(snapshot, path.join(root, "changed"), undefined, options), /source changed/);
});

test("Windows private Home, exclusive moves and named pipes use the current user", { skip: process.platform !== "win32" }, async t => {
  const root = await temporary(t);
  const home = path.join(root, "workspace", "Home");
  await createPrivateDirectory(home);
  const native = nativeWindowsStorage();
  native.assertPrivate(home);
  const marker = preparePublicationLock(home);
  assert.equal(preparePublicationLock(home), marker);
  const codex = path.join(home, "interfaces", "world_provider_codex", "app-server-home");
  prepareAccountDirectory(codex);
  const lock = path.join(codex, "auth.lock");
  const created = await fs.lstat(lock, { bigint: true });
  prepareAccountDirectory(codex);
  assert.equal((await fs.lstat(lock, { bigint: true })).ino, created.ino);
  assert.deepEqual(await fs.readdir(codex), ["auth.lock"]);
  await fs.writeFile(lock, "unexpected contents");
  assert.throws(() => prepareAccountDirectory(codex), /integrity/);
  assert.equal(await fs.readFile(lock, "utf8"), "unexpected contents");
  const file = path.join(home, "current"), replacement = path.join(home, "next");
  await fs.writeFile(file, "previous");
  await fs.writeFile(replacement, "new");
  native.assertPrivate(file);
  await assert.rejects(moveFile(replacement, file, false), { code: "EEXIST" });
  assert.equal(await fs.readFile(file, "utf8"), "previous");
  await moveFile(replacement, file);
  await syncDirectory(home);
  assert.equal(await fs.readFile(file, "utf8"), "new");

  const name = localEndpoint(path.join(home, randomUUID() + ".sock"));
  const server = net.createServer(socket => socket.end());
  server.listen(name);
  t.after(() => server.close());
  await once(server, "listening");
  native.secureOwnerPipe(name);
  await new Promise(resolve => setImmediate(resolve));
  const actual = native.pipeIdentity(name);
  assert.match(actual, new RegExp(`^${process.pid}:[0-9]+:[0-9]+$`));
});

test("Windows relaunch keeps each account in its selected Home", { skip: process.platform !== "win32" }, async t => {
  const { resolveClientLaunchSelection, saveClientLaunchSelection } = require("../electron/clientLaunchSelection.cjs");
  const userRoot = await temporary(t);
  const selectionPath = path.join(userRoot, "Octopus", "launch.json");
  const resolve = env => resolveClientLaunchSelection({ userRoot, selectionPath, env });
  const home = path.join(userRoot, "Рабочая среда");
  const selected = resolve({ OCTOPUS_HOME: home, CODEX_HOME: "unrelated" });
  assert.deepEqual(selected, { home, codexHome: path.join(home, "interfaces", "world_provider_codex", "app-server-home") });
  saveClientLaunchSelection(selectionPath, selected);
  assert.deepEqual(resolve({ CODEX_HOME: path.join(userRoot, ".codex") }), selected);
  const other = resolve({ OCTOPUS_HOME: path.join(userRoot, "Other") });
  assert.throws(() => saveClientLaunchSelection(selectionPath, { ...other, codexHome: selected.codexHome }), /selected Home/);
  saveClientLaunchSelection(selectionPath, other);
  assert.deepEqual(resolve({}), other);
});

require("./test-windows-browser.cjs");
