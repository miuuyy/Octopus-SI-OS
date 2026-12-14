const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const installed = process.argv[2] === "--installed";
const appRoot = installed ? path.resolve(path.dirname(process.execPath), "..") : path.resolve(__dirname, "..");
const load = require("node:module").createRequire(path.join(appRoot, "package.json"));
const { blake3 } = load("@noble/hashes/blake3.js");
const { localEndpoint, nativePath } = load("./electron/hostPlatform.cjs");
const windowsStorage = load("./electron/windowsStorage.cjs");
const registry = path.join(appRoot, installed ? "local-packages" : "..", "registry");
const browser = path.join(registry, "worker_environment_kind/browser_session/packages/octopus-browser-session-env/native");
const { planBrowserNativeHost } = require(browser + "/setup-host.cjs");
const { createBrowserEngineHost } = require(browser + "/electron-host.cjs");

test("Browser setup publishes a private authenticated endpoint and withdraws it on shutdown", { timeout: 15000 }, async () => {
  const windows = process.platform === "win32";
  if (windows) windowsStorage.nativeWindowsStorage().configureFileOwner();
  const root = await fs.realpath(await fs.mkdtemp(path.join(windows ? os.tmpdir() : "/tmp", "browser-ipc-")));
  const home = path.join(root, windows ? "Мой браузер ".repeat(6) + "歷史" : "Home");
  let host, client;
  try {
    await windowsStorage.createPrivateDirectory(home);
    await fs.writeFile(path.join(home, "host.json"), JSON.stringify({ host_manifest_version: 1, root_refs: {} }), { mode: 0o600 });
    const transport = { wire: "browser.native.v1", host_root_slot: "browser_native_host_root" };
    const plannedWrites = [{ destination: path.join(home, "interface.json"),
      content: JSON.stringify({ interface_driver_config: { private_config: { browser_room: { transport } } } }) }];
    const plan = await planBrowserNativeHost({ octopusHomeRoot: home, plannedWrites, windowsStorage, nativePath });
    const hostRoot = JSON.parse(plan.writes[0].content).root_refs.browser_native_host_root;
    host = createBrowserEngineHost({ hostRoot, engineMode: "standard", windowsStorage, nativePath, localEndpoint,
      electron: { WebContentsView: class {} }, descriptorHash: bytes => Buffer.from(blake3(bytes)).toString("hex") });
    const descriptor = await host.start();
    assert.equal(descriptor.socket_path, path.join(hostRoot, "engine.sock"));
    const manifest = path.join(hostRoot, "host.json"), secret = path.join(hostRoot, "auth.key");
    assert.deepEqual(JSON.parse(await fs.readFile(manifest, "utf8")), descriptor);
    for (const file of [manifest, secret]) assert.ok(windowsStorage.privateEntry(file, (await fs.lstat(file)).mode));
    if (windows) await assert.rejects(fs.lstat(descriptor.socket_path), { code: "ENOENT" });
    client = net.createConnection(localEndpoint(descriptor.socket_path));
    const [line] = await once(client, "data");
    const proof = JSON.parse(line.toString("utf8"));
    assert.equal(proof.host_generation, descriptor.host_generation);
    const mac = createHmac("sha256", await fs.readFile(secret)).update(
      `browser.native.v1.challenge\n${descriptor.host_generation}\n${proof.challenge}`).digest("hex");
    assert.equal(proof.mac, mac);
    const closed = once(client, "close");
    client.write(JSON.stringify({ payload: "e30=", mac: "0".repeat(64) }) + "\n");
    await closed;
    await host.stop();
    for (const file of [manifest, secret]) await assert.rejects(fs.lstat(file), { code: "ENOENT" });
    await plan.rollback();
    await assert.rejects(fs.lstat(hostRoot), { code: "ENOENT" });
  } finally {
    client?.destroy();
    await host?.stop();
    await fs.rm(root, { recursive: true, force: true });
  }
});
