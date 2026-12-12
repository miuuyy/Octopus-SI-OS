const { absoluteHostPath, windowsSegment } = require("./windowsStorage.cjs");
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

function workspaceSetupForHome(recipe, home, platform = process.platform) {
  if (!recipe || platform !== "win32") return recipe;
  if (!absoluteHostPath(home, platform) || path.win32.resolve(home) !== home) {
    throw new Error("Windows setup requires a canonical Home on a local drive.");
  }
  const drive = path.win32.parse(home).root;
  const bound = structuredClone(recipe);
  for (const target of [bound.home, ...(bound.triggers ?? []).map(entry => entry.task)]) {
    for (const [door, slots] of Object.entries(target?.door_host_slots ?? {})) {
      for (const [slot, root] of Object.entries(slots)) {
        if (slot === "host_filesystem_root" && root === "/") continue;
        if (slot === "workspace_root" && root === "/") slots[slot] = drive;
        else if (absoluteHostPath(root, platform)) slots[slot] = path.win32.resolve(root);
        else throw new Error(`Windows setup requires a drive path for '${door}.${slot}'.`);
      }
    }
  }
  return bound;
}

module.exports = { expandSetupPath, workspaceSetupForHome };
