const fs = require("node:fs/promises");
const path = require("node:path");

const browser = {
  owner: "browser_session", packageId: "driver.browser_session",
  file: "packages/octopus-browser-session-env/native/setup-host.cjs", planner: "planBrowserNativeHost",
};
const desktop = {
  owner: "desktop_session", packageId: "driver.desktop_session",
  file: "packages/octopus-system-gui-env/native/setup-preferences.cjs", planner: "planDesktopApplicationPreferences",
};

function requireInstalledDriver(installation, owner) {
  const members = installation.member_states?.filter(member => member.registry_kind === "worker_environment_kind" && member.owner === owner);
  if (!installation.available || members?.length !== 1 || !members[0].materialized) {
    throw new Error(`The installed driver '${owner}' is missing its worker environment. Restore the package before use.`);
  }
  if (!installation.installed || installation.receipt_state !== "valid" || !/^[a-f0-9]{64}$/.test(installation.receipt_digest)) {
    throw new Error(`Driver '${owner}' requires a valid installation receipt. Restore the package before use.`);
  }
  return members[0];
}

function createWorkspaceDriverSetup({ home, installationRoot, packageRoots, withLocalPackageInstallation, prepare, onLoad }) {
  async function plan(driver, request) {
    const selected = home();
    const roots = packageRoots();
    if (request.octopusHomeRoot !== selected || roots.activeRegistryRoot !== path.join(selected, "registry")) {
      throw new Error(`Driver '${driver.owner}' setup belongs to another Home.`);
    }
    await prepare?.();
    if (home() !== selected) throw new Error("Home changed while preparing a workspace driver.");
    return withLocalPackageInstallation({ ...roots, packageId: driver.packageId }, async installation => {
      requireInstalledDriver(installation, driver.owner);
      let registry = roots.activeRegistryRoot;
      if (process.platform === "win32") {
        const installation = installationRoot();
        if (!path.isAbsolute(installation) || path.resolve(installation) !== installation) {
          throw new Error("Workspace driver setup requires the trusted Windows installation root.");
        }
        registry = path.join(installation, "local-packages", "registry");
      }
      const file = path.join(registry, "worker_environment_kind", driver.owner, driver.file);
      if (await fs.realpath(file) !== file) throw new Error(`Driver '${driver.owner}' setup must have a canonical path.`);
      if (home() !== selected) throw new Error("Home changed while loading a workspace driver.");
      const helper = require(file);
      onLoad?.(driver.packageId);
      if (typeof helper[driver.planner] !== "function") throw new Error(`Driver '${driver.owner}' does not export '${driver.planner}'.`);
      const result = await helper[driver.planner](request);
      try {
        if (home() !== selected) throw new Error("Home changed during workspace driver setup.");
        return result;
      } catch (error) {
        await result.rollback();
        throw error;
      }
    });
  }
  return {
    planBrowserNativeHost: request => plan(browser, request),
    planDesktopApplicationPreferences: request => plan(desktop, request),
  };
}

module.exports = { createWorkspaceDriverSetup, requireInstalledDriver };
