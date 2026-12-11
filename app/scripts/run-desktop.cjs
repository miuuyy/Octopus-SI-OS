const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

async function start() {
  if (process.platform === "win32") {
    const { executable } = await require("./package-windows.cjs").packageWindows({ installer: false });
    require("./build-space-notice.cjs").printBuildSpaceNotice();
    const child = spawn(executable, [], { cwd: path.dirname(executable), detached: true, stdio: "ignore" });
    child.once("error", error => { console.error(error.message); process.exitCode = 1; });
    child.unref();
    return;
  }
  if (process.platform !== "darwin") throw new Error("The desktop client requires macOS or Windows x64");
  for (const [command, args] of [
    [process.execPath, [path.join(__dirname, "package-macos.cjs")]],
    ["/usr/bin/open", ["-n", path.resolve(__dirname, "../build/Octopus.app")]],
  ]) {
    const result = spawnSync(command, args, { stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(command + " failed with " + (result.signal ?? result.status));
  }
}

start().catch(error => { console.error(error.message); process.exitCode = 1; });
