"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const storage = require("../electron/windowsStorage.cjs");
const {
  windowsHomeArchiveIdentity, prepareWindowsHomeArchive, consumeWindowsHomeArchive,
  proposedArchiveHomePath, readPreviousHomeRecord,
} = require("../electron/homeConflict.cjs");

const windows = process.platform === "win32";

function fixture(t, beforeMove = () => {}) {
  const native = windows ? storage.nativeWindowsStorage() : {
    assertPrivate(file) {
      const stat = fs.lstatSync(file);
      assert.equal(stat.uid, process.getuid());
      assert.equal(stat.mode & 0o077, 0);
    },
    moveWriteThrough(from, to, replace) {
      if (!replace && fs.existsSync(to)) throw new Error("Destination exists");
      fs.renameSync(from, to);
    },
  };
  if (windows) native.configureFileOwner();
  t.mock.method(storage, "nativeWindowsStorage", () => ({
    assertPrivate: file => native.assertPrivate(file),
    moveWriteThrough(from, to, replace) {
      beforeMove(from, to, replace);
      native.moveWriteThrough(from, to, replace);
    },
  }));
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "Octopus архив "));
  t.after(() => fs.rmSync(root, { force: true, recursive: true, maxRetries: 5 }));
  const currentHome = path.join(root, "Home");
  const recordPath = path.join(root, "Octopus", "previous-home.json");
  const state = path.join(currentHome, "state");
  storage.privateDirectorySync(currentHome);
  storage.privateDirectorySync(state);
  fs.writeFileSync(path.join(currentHome, "keep"), "original", { mode: 0o600 });
  const archivePath = proposedArchiveHomePath(currentHome);
  const plan = { currentHome, archivePath, homeId: windowsHomeArchiveIdentity(currentHome),
    recordPath, reasons: ["Operator requested a fresh Home"], fromVersion: "1", toVersion: "1" };
  const consume = (id, home = currentHome) => consumeWindowsHomeArchive({ id, currentHome: home, recordPath });
  return { root, currentHome, archivePath, state, recordPath, plan, consume };
}

test("Windows Home archive commits only after relaunch and consumes the confirmation once", t => {
  const { plan, consume, currentHome, archivePath, recordPath } = fixture(t);
  const id = prepareWindowsHomeArchive(plan);
  assert.match(id, /^[0-9a-f]{64}$/);
  assert.equal(fs.existsSync(archivePath), false);
  assert.equal(fs.existsSync(recordPath), false);
  const result = consume(id);
  assert.ok(result.ok, result.error);
  assert.equal(fs.existsSync(currentHome), false);
  assert.equal(fs.readFileSync(path.join(archivePath, "keep"), "utf8"), "original");
  assert.deepEqual(readPreviousHomeRecord(recordPath), result.record);
  assert.deepEqual(fs.readdirSync(path.dirname(recordPath)), ["previous-home.json"]);
  storage.privateDirectorySync(currentHome);
  assert.equal(consume(id).ok, false);
  assert.deepEqual(fs.readdirSync(currentHome), []);
});

for (const change of ["selected Home", "directory identity", "runtime instance", "occupied destination", "state identity"]) {
  test("Windows Home archive refuses a changed " + change, t => {
    const { plan, currentHome, state, consume, root, recordPath, archivePath } = fixture(t);
    const id = prepareWindowsHomeArchive(plan);
    const other = path.join(root, "other");
    if (change === "directory identity" || change === "state identity") {
      const source = change === "state identity" ? state : currentHome;
      fs.renameSync(source, other);
      storage.privateDirectorySync(source);
    }
    if (change === "occupied destination") storage.privateDirectorySync(archivePath);
    if (change === "runtime instance") {
      const instance = path.join(state, "runtime-instance");
      storage.privateDirectorySync(instance);
      fs.writeFileSync(path.join(instance, "state.json"), JSON.stringify({ pid: process.pid }), { mode: 0o600 });
    }
    const result = consume(id, change === "selected Home" ? other : currentHome);
    assert.equal(result.ok, false);
    assert.equal(result.restoreFailed, false);
    assert.match(result.error, /changed|already exists|still running/);
    assert.equal(fs.existsSync(recordPath), false);
    assert.equal(fs.existsSync(archivePath), change === "occupied destination");
    const original = change === "directory identity" ? other : currentHome;
    assert.equal(fs.readFileSync(path.join(original, "keep"), "utf8"), "original");
    assert.equal(consume(id).ok, false);
  });
}

test("Windows Home archive rejects an unapproved destination and altered request", t => {
  const { root, plan, consume, recordPath, currentHome } = fixture(t);
  assert.throws(() => prepareWindowsHomeArchive({ ...plan, archivePath: path.join(root, "other") }), /approved archive name/);
  assert.equal(consume("../previous-home").ok, false);
  const id = prepareWindowsHomeArchive(plan);
  const directory = path.dirname(recordPath);
  const request = path.join(directory, fs.readdirSync(directory).find(item => item.includes(id)));
  fs.appendFileSync(request, " ");
  assert.match(consume(id).error, /request changed/);
  assert.equal(fs.readFileSync(path.join(currentHome, "keep"), "utf8"), "original");
});

test("Windows Home archive restores the old Home and record when publication fails", t => {
  const { plan, currentHome, archivePath, recordPath, consume } = fixture(t, (_from, to) => {
    if (to === recordPath) throw new Error("Injected record failure");
  });
  storage.privateDirectorySync(path.dirname(recordPath));
  fs.writeFileSync(recordPath, "old record", { mode: 0o600 });
  const result = consume(prepareWindowsHomeArchive(plan));
  assert.equal(result.ok, false);
  assert.equal(result.restoreFailed, false);
  assert.match(result.error, /Injected record failure/);
  assert.equal(fs.readFileSync(path.join(currentHome, "keep"), "utf8"), "original");
  assert.equal(fs.existsSync(archivePath), false);
  assert.equal(fs.readFileSync(recordPath, "utf8"), "old record");
  assert.deepEqual(fs.readdirSync(path.dirname(recordPath)), ["previous-home.json"]);
});

test("Windows does not archive a Home still held open by another process", { skip: !windows }, async t => {
  const { plan, currentHome, archivePath, recordPath, consume } = fixture(t);
  const id = prepareWindowsHomeArchive(plan);
  const child = spawn(process.execPath, ["-e", "process.stdin.resume(); process.stdout.write('ready')"], {
    cwd: currentHome, windowsHide: true, stdio: ["pipe", "pipe", "inherit"],
  });
  const closed = once(child, "close");
  try {
    await Promise.race([once(child.stdout, "data"), closed.then(() => { throw new Error("Holder exited early"); })]);
    const result = consume(id);
    assert.equal(result.ok, false);
    assert.match(result.error, /Could not move/);
    assert.equal(fs.existsSync(archivePath) || fs.existsSync(recordPath), false);
    assert.equal(fs.readFileSync(path.join(currentHome, "keep"), "utf8"), "original");
  } finally {
    child.stdin.end();
    await closed;
  }
});
