const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { nativePath } = require("../electron/hostPlatform.cjs");

function absolute(value, label, platform = process.platform) {
  const paths = platform === "win32" ? path.win32 : path.posix;
  if (typeof value !== "string" || !value.trim() || value.includes("\0") || !paths.isAbsolute(value)) {
    throw new Error(label + " must be an absolute path.");
  }
  const input = nativePath(value, platform);
  if (platform === "win32" && !/^(?:[a-z]:\\|\\\\[^\\?.][^\\]*\\[^\\]+)/i.test(input)) {
    throw new Error(label + " must specify a drive or UNC share.");
  }
  return paths.resolve(input);
}

function argumentPath(value, cwd = process.cwd(), userRoot = os.homedir(), label = "File", platform = process.platform) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) throw new Error(label + " requires a path.");
  const paths = platform === "win32" ? path.win32 : path.posix;
  const input = nativePath(value, platform);
  if (platform === "win32" && /^[a-z]:(?!\\)/i.test(input)) {
    throw new Error(label + " requires a full drive path or a path relative to the current directory.");
  }
  if (input === "~") return paths.resolve(userRoot);
  if (input.startsWith("~" + paths.sep)) return paths.resolve(paths.join(userRoot, input.slice(2)));
  return paths.resolve(cwd, input);
}

function bundleRoot(root, platform = process.platform) {
  if (platform === "win32") {
    if (fs.existsSync(path.win32.join(root, "runtime-build-receipt.json"))) return root;
    if (path.win32.basename(root).toLowerCase() === "octopus.exe") root = path.win32.dirname(root);
    if (path.win32.basename(root).toLowerCase() === "app" && path.win32.basename(path.win32.dirname(root)).toLowerCase() === "resources") return root;
    return path.win32.join(root, "resources", "app");
  }
  return root.endsWith(".app") ? path.join(root, "Contents", "Resources", "app") : root;
}

function environmentKeys(input, platform = process.platform) {
  if (platform !== "win32") return { ...input };
  return Object.fromEntries(Object.entries(input).map(([key, value]) => [key.toUpperCase(), value]));
}

function clientProcessEnvironment(environment, inherited = process.env) {
  const env = { ...environmentKeys(inherited), ...environment.launchEnv };
  if (process.platform === "win32") {
    delete env.CODEX_HOME;
    delete env.OCTOPUS_MACHINE_CODEX_HOME;
  }
  delete env.OCTOPUS_CLIENT_ADMIN_SECRET;
  delete env.OCTOPUS_CLIENT_LAB_SECRET;
  return env;
}

module.exports = { absolute, argumentPath, bundleRoot, environmentKeys, clientProcessEnvironment };
