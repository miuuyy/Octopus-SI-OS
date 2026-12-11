const { windowsSegment } = require("./windowsStorage.cjs");
const os = require("node:os");
const path = require("node:path");

function expandSetupPath(value, homeDirectory = os.homedir()) {
  if (typeof value !== "string" || !value.startsWith("~/") || value.includes("\0")
    || value.slice(2).split("/").some((segment) => !segment || segment === "." || segment === ".." || segment.includes("\\")
      || (process.platform === "win32" && !windowsSegment(segment)))) {
    throw new Error(`'${String(value)}' is not a path in the user's folder.`);
  }
  return path.join(homeDirectory, value.slice(2));
}

module.exports = { expandSetupPath };
