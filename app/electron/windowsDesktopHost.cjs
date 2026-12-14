"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const { blake3 } = require("@noble/hashes/blake3.js");
const Ajv = require("ajv/dist/2020");
const { nativePath, localEndpoint } = require("./hostPlatform.cjs");
const { readContentAddressedArtifactPayload } = require("./contentAddressedArtifact.cjs");
const { projectionReadRequest } = require("./projectionReadContract.cjs");
const { validWorkerEnvironmentFormation } = require("./projection/values.cjs");
const { stableJson } = require("./projection/jsonFiles.cjs");
const { requireInstalledDriver } = require("./workspaceDrivers.cjs");
const { writeJsonFileAtomicallySync } = require("./atomicJsonFile.cjs");
const windowsStorage = require("./windowsStorage.cjs");

const packageId = "driver.desktop_session";
const unavailable = "Install and configure the Computer Use driver in Drivers to use it on Windows.";
const channel = "octopus:windows-computer-use-changed";
const interruptions = ["lock-screen", "suspend", "shutdown", "user-did-resign-active"];
const sessionChange = 0x02b1;
const descriptorHash = bytes => Buffer.from(blake3(bytes)).toString("hex");

function validFormation(formation) {
  if (!validWorkerEnvironmentFormation(formation)) return false;
  const { formation_pin, worker_environment_id, ...fields } = formation;
  return descriptorHash(Buffer.from(stableJson({ schema_version: 5, ...fields }))) === formation_pin
    && "we_" + descriptorHash(Buffer.from("weid\0" + formation_pin)).slice(0, 32) === worker_environment_id;
}

async function readConfig(file, maximum = 2 * 1024 * 1024) {
  if (await fs.realpath(file) !== file) throw new Error("Computer Use configuration must use a canonical path.");
  const handle = await windowsStorage.openPlainFile(file);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maximum) throw new Error("Invalid Windows Computer Use configuration file.");
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(bytes);
    if (bytesRead !== stat.size) throw new Error("Computer Use configuration changed during startup.");
    return JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes.subarray(0, bytesRead)));
  } finally { await handle.close(); }
}

async function readDesktopConfig(home, registry) {
  const folder = path.join(registry, "interface", "system_gui");
  const [machine, door, config] = await Promise.all([
    readConfig(path.join(home, "host.json")),
    readConfig(path.join(folder, "interface.json")),
    readConfig(path.join(folder, "desktop.json"), 64 * 1024),
  ]);
  const slot = "desktop_native_host_root", hostRoot = path.join(home, "client", "desktop-native-host");
  const timeout = config.transport?.request_timeout_ms;
  if (machine.host_manifest_version !== 1 || typeof machine.root_refs?.[slot] !== "string"
    || nativePath(machine.root_refs[slot]) !== hostRoot || door.id !== "system_gui" || door.interface_driver_ref !== "system_gui"
    || Object.hasOwn(door.interface_driver_config?.host_slots ?? {}, slot)
    || config.schema_version !== 1 || config.transport?.wire !== "desktop.windows.v1" || config.transport.host_root_slot !== slot
    || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 30_000
    || config.app_approval?.operator_interface !== "world_operator_chat" || config.app_approval.resume_tool !== "gui.app_resume") {
    throw new Error("Windows Computer Use requires the configured desktop driver, private host directory and operator approval route.");
  }
  return { hostRoot, timeout };
}

async function readDesktopSource(home, read, body, label) {
  const seq = body.source_movement_seq, hash = body.artifact_content_hash, f = body.formation;
  if (!windowsStorage.windowsSegment(f.door_interface)) throw new Error("Invalid Computer Use door.");
  const config = await readConfig(path.join(home, "registry", "interface", f.door_interface, "desktop.json"), 64 * 1024);
  if (descriptorHash(Buffer.from(stableJson(config))) !== f.instance_config_hashes["desktop.json"]
    || config.transport?.wire !== "desktop.windows.v1" || config.transport.host_root_slot !== "desktop_native_host_root"
    || config.app_approval?.operator_interface !== body.operator_interface || config.app_approval.resume_tool !== body.resume_tool) {
    throw new Error("The Computer Use task configuration changed.");
  }
  if (body.tool.operation.startsWith("app_") && !["app_state", "app_launch"].includes(body.tool.operation)) {
    const file = path.join(home, "interfaces", f.door_interface, "worker-environments", f.worker_environment_id, "worker_environment.json");
    const record = await readConfig(file);
    if (record.schema_version !== 5 || record.lifecycle !== "active" || !isDeepStrictEqual(record.formation, f)
      || !Number.isSafeInteger(record.last_activity_movement_seq) || record.last_activity_movement_seq >= seq) {
      throw new Error("Computer Use input requires the original, active desktop environment.");
    }
  }
  const { movements } = await read("projection.movements.list", { after_seq: seq - 1, before_seq: seq + 1, limit: 1 });
  const row = movements?.[0];
  if (row?.seq !== seq || row.kind !== "InterfaceOutbound" || row.raw_run_id !== f.run
    || row.to?.id !== f.door_interface || row.raw?.invocation_metadata?.runtime?.interface !== f.door_interface
    || label === "operator.approval.response" && row.from?.id !== body.operator_interface
    || row.content_hash !== hash || row.artifact_id !== label + ":" + hash
    || row.raw_ee_id && row.raw_ee_id !== f.ee || row.raw_worker && row.raw_worker !== f.worker) {
    throw new Error("Computer Use could not verify the exact admitted movement to the desktop door.");
  }
  const { payload } = await readContentAddressedArtifactPayload({ blobsRoot: path.join(home, "ledger", "blobs"),
    manifestHash: hash, artifactId: row.artifact_id, label, maxPayloadBytes: 8 * 1024 * 1024 });
  return payload;
}

function createWindowsDesktopClient({ electron, clientWindows, requireSession, ownsClientDocument, homePath,
  packageRoots, withLocalPackageInstallation, readPublishedWorkspace, onLoad, projection, report, quitting }) {
  const { app, globalShortcut, powerMonitor, safeStorage } = electron;
  let host, home, starting, failure, owner, expiry, refreshing, refreshAgain = false, escape = false, stopped = false;

  function currentHome() {
    if (stopped || quitting() || home !== homePath()) throw new Error("Computer Use lost its active Octopus Home.");
  }

  function client(id, frame, token, focused) {
    const entry = clientWindows.entryForWebContents(id);
    const win = entry?.win;
    if (!entry?.ready || entry.accessToken !== token || !token || win.isDestroyed() || win.webContents.isDestroyed()
      || !ownsClientDocument(win, win.webContents, frame)
      || focused && (!win.isVisible() || win.isMinimized() || !win.isFocused() || !win.webContents.isFocused())) {
      throw new Error("Open Computer Use in the current unlocked Octopus window.");
    }
    return requireSession(token, ["live"]);
  }

  function requireLive() {
    currentHome();
    if (!owner) throw new Error("Enable Computer Use from the current Windows client.");
    client(owner.id, owner.frame, owner.token, false);
    const win = clientWindows.entryForWebContents(owner.id).win;
    if (!win.isVisible() || win.isMinimized()) throw new Error("Computer Use requires its visible client window.");
  }

  function forgetOwner() {
    clearTimeout(expiry);
    const previous = owner;
    owner = null;
    if (previous && !previous.win.isDestroyed()) {
      try {
        previous.win.unhookWindowMessage(sessionChange);
        windowsStorage.nativeWindowsStorage().releaseSessionChanges(previous.handle);
      } catch (error) { report(error); }
    }
  }

  function disable(reason) {
    forgetOwner();
    host?.disable(reason);
  }

  function setEscape(active) {
    if (active === escape) return;
    if (active) {
      if (!globalShortcut.register("Escape", () => disable())) {
        throw new Error("Computer Use could not reserve Escape for Stop. Clear the shortcut conflict and try again.");
      }
    } else globalShortcut.unregister("Escape");
    escape = active;
  }

  function publish(value) {
    if (!value.enabled) forgetOwner();
    if (stopped || quitting() || home !== homePath()) return;
    for (const entry of clientWindows.entries()) {
      const win = entry.win;
      if (!entry.ready || win.isDestroyed() || win.webContents.isDestroyed()) continue;
      try {
        requireSession(entry.accessToken, ["live"]);
        if (ownsClientDocument(win, win.webContents, win.webContents.mainFrame)) win.webContents.send(channel, value);
      } catch (error) {
        if (entry.webContentsId === owner?.id) return disable(error.message);
      }
    }
  }

  async function read(method, params) {
    currentHome();
    const result = await projection().read(projectionReadRequest(method, params));
    currentHome();
    return result;
  }

  async function start(selectedHome, operationId) {
    const receipt = await readPublishedWorkspace({ octopusHomeRoot: selectedHome, registryRoot: path.join(selectedHome, "registry") });
    if (!receipt && !operationId) return;
    if (!receipt || operationId && receipt.operation_id !== operationId) throw new Error("Computer Use setup does not match the published workspace.");
    if (home && home !== selectedHome) throw new Error("Restart Octopus before changing the Windows Computer Use Home.");
    home = selectedHome;
    currentHome();
    if (host) return;
    await app.whenReady();
    const roots = packageRoots();
    const appRoot = app.getAppPath(), registry = path.join(appRoot, "local-packages", "registry");
    if (!app.isPackaged || !path.isAbsolute(appRoot) || await fs.realpath(appRoot) !== appRoot
      || roots.sourceRegistryRoot !== registry || roots.activeRegistryRoot !== path.join(home, "registry")) {
      throw new Error("Windows Computer Use requires its packaged client and selected Home.");
    }
    await withLocalPackageInstallation({ ...roots, packageId }, async installation => {
      if (installation.receipt_state === "missing" && installation.materialized === false
        && installation.partially_materialized === false && installation.member_states.every(value => !value.materialized)) return;
      requireInstalledDriver(installation, "desktop_session");
      if (!installation.member_states.some(value => value.registry_kind === "interface" && value.owner === "system_gui" && value.materialized)) {
        throw new Error("The installed Computer Use driver has no desktop door. Restore it in Drivers.");
      }
      const config = await readDesktopConfig(home, roots.activeRegistryRoot);
      const directory = path.join(appRoot, "bin", "cua");
      const folder = path.join(registry, "worker_environment_kind", "desktop_session", "packages", "octopus-system-gui-env", "native", "windows");
      for (const name of ["host", "authority", "catalog", "transport", "permissions", "driver", "worker"]) {
        const file = path.join(folder, name + ".cjs");
        if (await fs.realpath(file) !== file || !(await fs.lstat(file)).isFile()) throw new Error("Computer Use requires trusted client modules.");
      }
      const { verifyWindowsDesktopDriver } = require("./windowsDesktopDriver.cjs");
      await verifyWindowsDesktopDriver(directory);
      currentHome();
      const { createWindowsDesktopHost } = require(path.join(folder, "host.cjs"));
      const { createWindowsDriver } = require(path.join(folder, "driver.cjs"));
      if (typeof createWindowsDriver !== "function") throw new Error("Windows Computer Use driver is missing.");
      const validator = new Ajv({ strict: false, logger: false, ownProperties: true });
      const instance = createWindowsDesktopHost({
        ...config, windowsStorage, localEndpoint, safeStorage, writeJson: writeJsonFileAtomicallySync,
        createDriver: () => createWindowsDriver({ directory }), requireLive, onEvent: publish, setEscape,
        descriptorHash, validFormation, compile: schema => validator.compile(schema),
        readSource: (body, label) => readDesktopSource(home, read, body, label),
        async readTurn(runId) {
          const { chats } = await read("projection.operator.chats.status", { run_ids: [runId] });
          const turn = chats.find(value => value.run_id === runId);
          return turn?.turn_open && !turn.archived ? turn.turn_opened_movement_seq : null;
        },
      });
      try {
        await instance.start();
        currentHome();
        onLoad(packageId);
        host = instance;
        failure = null;
      } catch (error) {
        await instance.stop();
        throw error;
      }
    });
  }

  async function activate(selectedHome, operationId) {
    if (stopped || quitting() || !app.isPackaged) return;
    if (starting) {
      await starting;
      if (!operationId) return;
    }
    starting = start(selectedHome, operationId).catch(error => {
      failure = error;
      disable(error.message);
      report(error);
    }).finally(() => { starting = null; });
    return starting;
  }

  async function settings(event, token, request) {
    const id = event.sender.id, frame = event.senderFrame;
    const focused = request?.operation !== "status";
    const current = () => {
      if (event.sender.isDestroyed() || event.sender !== clientWindows.entryForWebContents(id)?.win.webContents)
        throw new Error("Computer Use lost its client document.");
      return client(id, frame, token, focused);
    };
    current();
    await starting;
    if (!host) throw failure ?? new Error(unavailable);
    currentHome();
    const session = current();
    if (request?.operation === "enable") {
      if (owner && (owner.id !== id || owner.token !== token || owner.frame !== frame)) disable();
      if (!owner) {
        const win = clientWindows.entryForWebContents(id).win, handle = win.getNativeWindowHandle();
        windowsStorage.nativeWindowsStorage().observeSessionChanges(handle);
        owner = { id, frame, token, win, handle };
        try { win.hookWindowMessage(sessionChange, interrupt); }
        catch (error) { forgetOwner(); throw error; }
      }
      clearTimeout(expiry);
      expiry = setTimeout(() => disable("Computer Use stopped because the client session expired."), Math.max(0, session.expiresAt - Date.now()));
      expiry.unref();
    }
    try {
      return await host.settings(request, () => { currentHome(); current(); });
    } catch (error) {
      if (request?.operation === "enable" || request?.operation === "revoke") disable(error.message);
      throw error;
    }
  }

  function refresh() {
    if (!owner || !host || stopped) return;
    if (refreshing) { refreshAgain = true; return; }
    const prior = owner;
    refreshing = host.refresh().catch(error => {
      if (owner === prior) disable(error.message);
    }).finally(() => {
      refreshing = null;
      if (refreshAgain) { refreshAgain = false; refresh(); }
    });
  }

  const interrupt = () => disable();
  function monitor() {
    for (const name of interruptions) powerMonitor.on(name, interrupt);
  }
  async function stop() {
    stopped = true;
    forgetOwner();
    for (const name of interruptions) powerMonitor.removeListener(name, interrupt);
    setEscape(false);
    await starting;
    await host?.stop();
  }

  return {
    activate, monitor, settings, refresh, disable, stop,
    operatorResponse(event, token, request) {
      host?.operatorResponse(request, () => {
        requireLive();
        if (owner.token !== token || event.sender !== clientWindows.entryForWebContents(event.sender.id)?.win.webContents) {
          throw new Error("Approve Computer Use from the client that enabled it.");
        }
        client(event.sender.id, event.senderFrame, token, true);
      });
    },
    closeOwner(id) { if (id === owner?.id) disable(); },
    trackWindow(win) {
      const id = win.webContents.id;
      const close = () => { if (owner?.id === id) disable(); };
      for (const name of ["close", "closed", "hide", "minimize", "unresponsive", "query-session-end", "session-end"]) win.on(name, close);
      for (const name of ["render-process-gone", "destroyed"]) win.webContents.on(name, close);
      win.webContents.on("did-start-navigation", (_event, details, inPlace, mainFrame) => {
        if (typeof details === "object" ? details.isMainFrame && !details.isSameDocument : mainFrame && !inPlace) close();
      });
    },
  };
}

module.exports = { createWindowsDesktopClient, readDesktopSource, readDesktopConfig, validFormation };
