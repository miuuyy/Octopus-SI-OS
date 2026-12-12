"use strict";

const path = require("node:path");
const { requireCondition: check, shape } = require("./transport.cjs");
const { digest, requestId } = require("./authority.cjs");

function createApplicationPermissions({ hostRoot, windowsStorage, safeStorage, writeJson }) {
  const directory = path.dirname(hostRoot);
  const file = path.join(directory, "windows-application-permissions.json");
  const maxSize = 2 * 1024 * 1024;
  const sessions = new Map();
  const revoking = new Set();
  let records = [], supported = false, encrypted = null, revision = 0;

  function inspect() {
    const text = windowsStorage.readPrivateFileSync(file, "Computer Use permissions", maxSize);
    if (text === null) return null;
    const value = JSON.parse(text);
    shape(value, ["schema_version", "sealed"]);
    check(value.schema_version === 1 && typeof value.sealed === "string" && value.sealed
      && Buffer.from(value.sealed, "base64").toString("base64") === value.sealed, "Invalid Windows permission storage.");
    return value.sealed;
  }

  function validate(list) {
    check(Array.isArray(list) && list.length <= 1024, "Windows application permissions exceeded their storage limit.");
    const keys = new Set();
    for (const record of list) {
      shape(record, ["appId", "name", "path", "purpose", "requestId", "operatorArtifact"]);
      const key = record.appId + "/" + record.purpose;
      check(digest(record.appId) && requestId(record.requestId) && digest(record.operatorArtifact)
        && typeof record.name === "string" && record.name.trim() && record.name.length <= 4096
        && typeof record.path === "string" && windowsStorage.absoluteHostPath(record.path)
        && ["window", "launch"].includes(record.purpose) && !keys.has(key), "Windows application permission is malformed or duplicated.");
      keys.add(key);
    }
  }

  async function load() {
    supported = await safeStorage.isAsyncEncryptionAvailable();
    encrypted = inspect();
    if (encrypted === null) return;
    check(supported, "Windows cannot decrypt the saved application permissions.");
    const opened = await safeStorage.decryptStringAsync(Buffer.from(encrypted, "base64"));
    const value = JSON.parse(opened.result);
    shape(value, ["schema_version", "host_root", "records"]);
    check(value.schema_version === 1 && value.host_root === hostRoot, "Saved application permissions belong to another Home.");
    validate(value.records);
    records = value.records;
  }

  async function save(next, current) {
    check(supported, "Windows cannot protect the saved application permissions.");
    validate(next);
    const prior = revision;
    const text = JSON.stringify({ schema_version: 1, host_root: hostRoot, records: next });
    const sealed = (await safeStorage.encryptStringAsync(text)).toString("base64");
    check(sealed.length < maxSize - 128, "The saved application permission file is full.");
    current();
    check(prior === revision && inspect() === encrypted, "Saved application permissions changed during the operation.");
    windowsStorage.nativeWindowsStorage().assertPrivate(directory);
    writeJson(file, { schema_version: 1, sealed });
    check(inspect() === sealed, "Windows did not publish the saved application permissions.");
    records = next;
    encrypted = sealed;
    revision++;
  }

  function sessionKey(body, target, purpose) {
    return JSON.stringify([body.formation.run, body.operator_interface, target.app_id, purpose]);
  }

  function lookup(body, target, purpose) {
    check(!revoking.has(target.app_id), "Application permission is being removed.");
    check(inspect() === encrypted, "Saved application permissions changed. Restart Octopus to reload them.");
    const session = sessions.get(sessionKey(body, target, purpose));
    const saved = records.find(row => row.appId === target.app_id && row.purpose === purpose);
    const grant = session || saved;
    if (grant) check(grant.path === target.path, "The selected application no longer has the approved executable.");
    return grant;
  }

  async function remember(body, target, purpose, current) {
    const decision = body.resume;
    check(!revoking.has(target.app_id), "Application permission is being removed.");
    check(decision.decision === "accept", "Only an accepted operator response can grant application access.");
    const grant = { appId: target.app_id, name: target.name, path: target.path, purpose,
      requestId: decision.request_id, operatorArtifact: body.artifact_content_hash };
    if (decision.selected_persistence === "always") {
      await save([...records.filter(row => row.appId !== grant.appId || row.purpose !== purpose), grant], current);
    } else {
      check(decision.selected_persistence === "session", "Invalid task application permission.");
      current();
      sessions.set(sessionKey(body, target, purpose), grant);
    }
    return grant;
  }

  async function revoke(appId, current) {
    check(digest(appId), "Invalid Windows application permission.");
    check(!revoking.has(appId), "Application permission is already being removed.");
    const next = records.filter(record => record.appId !== appId);
    check(next.length !== records.length, "This application no longer has a saved permission.");
    revoking.add(appId);
    try {
      await save(next, current);
      for (const [key, permission] of sessions) if (permission.appId === appId) sessions.delete(key);
    } finally { revoking.delete(appId); }
  }

  function list() {
    const apps = new Map();
    for (const { appId, name, path, purpose } of records) {
      const row = apps.get(appId) || { appId, name, path, permissions: [] };
      check(row.path === path, "Saved permissions disagree on the approved executable.");
      row.permissions.push(purpose);
      apps.set(appId, row);
    }
    return [...apps.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  return {
    load, lookup, remember, revoke, list,
    persistent: () => supported,
    forgetTask(runId) {
      for (const key of sessions.keys()) if (JSON.parse(key)[0] === runId) sessions.delete(key);
    },
    clearTasks() { sessions.clear(); },
  };
}

module.exports = { createApplicationPermissions };
