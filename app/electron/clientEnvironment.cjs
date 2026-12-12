const path = require("node:path");
const { parseEnv } = require("node:util");
const { windowsHomeEnvironment } = require("./hostPlatform.cjs");
const { readPrivateFileSync } = require("./windowsStorage.cjs");

function environmentKeys(input, platform = process.platform) {
  if (platform !== "win32") return { ...input };
  return Object.fromEntries(Object.entries(input).map(([key, value]) => [key.toUpperCase(), value]));
}

function mergeEnvironment(inherited, overrides, platform) {
  const env = { ...environmentKeys(inherited, platform), ...environmentKeys(overrides, platform) };
  if (platform === "win32") {
    delete env.CODEX_HOME;
    delete env.OCTOPUS_MACHINE_CODEX_HOME;
  }
  return env;
}

function readHomeEnvironment(home, inherited, platform = process.platform) {
  const source = readPrivateFileSync(path.join(home, ".env"), "Client environment", 64 * 1024);
  const env = mergeEnvironment(source === null ? {} : parseEnv(source), inherited, platform);
  if (platform === "win32") Object.assign(env, windowsHomeEnvironment(home));
  return env;
}

function clientProcessEnvironment(launchEnv, inherited = process.env, platform = process.platform) {
  const env = mergeEnvironment(inherited, launchEnv, platform);
  delete env.OCTOPUS_CLIENT_ADMIN_SECRET;
  delete env.OCTOPUS_CLIENT_LAB_SECRET;
  return env;
}

function configureDesktopEnvironment(home, target, platform = process.platform) {
  const env = readHomeEnvironment(home, target, platform);
  const administratorSecret = String(env.OCTOPUS_CLIENT_ADMIN_SECRET ?? "");
  const labSecret = String(env.OCTOPUS_CLIENT_LAB_SECRET ?? "");
  const child = clientProcessEnvironment({ OCTOPUS_HOME: home }, env, platform);
  for (const name of Object.keys(target)) {
    const key = platform === "win32" ? name.toUpperCase() : name;
    if (!Object.hasOwn(child, key)) delete target[name];
  }
  for (const [key, value] of Object.entries(child)) {
    if (target[key] !== value) target[key] = value;
  }
  return { administratorSecret, labSecret };
}

module.exports = { environmentKeys, readHomeEnvironment, configureDesktopEnvironment, clientProcessEnvironment };
