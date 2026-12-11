const crypto = require("node:crypto");
const path = require("node:path");

let native;
function storage() {
  if (process.platform !== "win32") throw new Error("Operator Windows storage requires a Windows host");
  return native ??= require(path.join(__dirname, "..", "packages", "bin", "octopus-filesystem.node"));
}

function pipeName(logical) {
  const absolute = logical.replaceAll("/", "\\").replace(/^\\\\\?\\/, "");
  if (!/^[a-z]:\\/i.test(absolute) || absolute.includes("\0") || path.win32.normalize(absolute) !== absolute) {
    throw new Error("An operator pipe needs an absolute normalized drive path");
  }
  const key = absolute.replace(/[A-Z]/g, char => char.toLowerCase());
  return "\\\\.\\pipe\\octopus-" + crypto.createHash("sha256").update(key, "utf8").digest("hex");
}

function launchOptions(home) {
  if (process.platform !== "win32") return {};
  if (typeof home !== "string" || !/^[a-z]:\\/i.test(home) || path.win32.resolve(home) !== home || home.includes("\0")) {
    throw new Error("An operator process requires an exact Windows Home");
  }
  return {
    windowsHide: true,
    env: { ...process.env, OCTOPUS_HOME: home, OCTOPUS_PUBLICATION_LOCK_FILE: path.win32.join(home, "state", "publication.lock") },
  };
}

function fileIdentityPart(value) {
  if (typeof value !== "string" || !/^(?:0|[1-9][0-9]{0,19})$/.test(value) || BigInt(value) > 0xffffffffffffffffn) {
    throw new Error("Windows directory identity needs unsigned 64-bit decimal strings");
  }
  return value;
}

module.exports = { pipeName, storage, launchOptions, fileIdentityPart };
