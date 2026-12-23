const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const { EventEmitter } = require("node:events");
const { test, after } = require("node:test");

const appRoot = path.resolve(__dirname, "..");
const mainFile = path.join(appRoot, "electron/main.cjs");
const realRequire = createRequire(mainFile);
const roots = [];
after(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });
const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(condition, message) {
  for (const deadline = Date.now() + 5_000; Date.now() < deadline; await settle(5)) if (condition()) return;
  assert.fail(message);
}
const PASSWORD = "fixture-administrator";
const WINDOW_SETTERS = ["setBackgroundColor", "setVibrancy", "setWindowButtonVisibility", "setWindowButtonPosition", "setAlwaysOnTop",
  "setIgnoreMouseEvents", "setVisibleOnAllWorkspaces", "setContentSize", "showInactive", "hide", "maximize", "minimize", "center",
  "setBackgroundMaterial", "setTitleBarOverlay", "setOverlayIcon", "setThumbnailToolTip", "setProgressBar"];

function fakeElectron(world) {
  const windows = [];
  let focused = null;
  let nextWebContentsId = 100;
  class WebContents extends EventEmitter {
    constructor() { super(); this.id = ++nextWebContentsId; this.sent = []; this.destroyed = false; this.mainFrame = { url: "file:///index.html" }; }
    send(channel, ...args) { this.sent.push([channel, ...args]); }
    isDestroyed() { return this.destroyed; }
    isFocused() { return focused?.webContents === this; }
    setZoomFactor(value) { this.zoom = value; }
    getZoomFactor() { return this.zoom ?? 1; }
    setWindowOpenHandler(handler) { this.windowOpenHandler = handler; }
    isCrashed() { return false; }
    isLoadingMainFrame() { return false; }
    getURL() { return "file:///index.html"; }
    sentOn(channel) { return this.sent.filter(([candidate]) => candidate === channel).map(([, ...args]) => args); }
  }
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.webContents = new WebContents();
      this.calls = [];
      this.loads = [];
      this.destroyed = false;
      this.visible = false;
      this.minimized = false;
      this.fullScreen = false;
      this.bounds = { x: options.x ?? 0, y: options.y ?? 0, width: options.width ?? 800, height: options.height ?? 600 };
      windows.push(this);
      world.events.push(["window"]);
    }
    loadFile(...args) { this.loads.push(["file", ...args]); return Promise.resolve(); }
    loadURL(...args) { this.loads.push(["url", ...args]); return Promise.resolve(); }
    show() { this.visible = true; this.calls.push(["show"]); }
    focus() { focused = this; this.calls.push(["focus"]); this.emit("focus"); }
    restore() { this.minimized = false; this.calls.push(["restore"]); }
    isFocused() { return focused === this; }
    isVisible() { return this.visible; }
    isMinimized() { return this.minimized; }
    isMaximized() { return false; }
    isSnapped() { return false; }
    getMinimumSize() { return [this.options.minWidth, this.options.minHeight]; }
    setBounds(bounds) { this.bounds = { ...bounds }; }
    isFullScreen() { return this.fullScreen; }
    setFullScreen(value) { this.fullScreen = Boolean(value); this.calls.push(["setFullScreen", value]); }
    isDestroyed() { return this.destroyed; }
    getBounds() { return { ...this.bounds }; }
    getNormalBounds() { return { ...this.bounds }; }
    getContentBounds() { return { ...this.bounds }; }
    getContentSize() { return [this.bounds.width, this.bounds.height]; }
    setPosition(x, y) { Object.assign(this.bounds, { x, y }); }
    getNativeWindowHandle() { return Buffer.alloc(8); }
    close() {
      if (this.destroyed) return;
      const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      this.emit("close", event);
      if (!event.defaultPrevented) this.destroy();
    }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.webContents.destroyed = true;
      if (focused === this) focused = null;
      this.emit("closed");
      this.webContents.emit("destroyed");
    }
    static getAllWindows() { return windows.filter((win) => !win.destroyed); }
    static getFocusedWindow() { return focused && !focused.destroyed ? focused : null; }
    static fromWebContents(webContents) { return windows.find((win) => win.webContents === webContents) ?? null; }
  }
  for (const name of WINDOW_SETTERS) BrowserWindow.prototype[name] = function record(...args) { this.calls.push([name, ...args]); };
  const handlers = new Map();
  const listeners = new Map();
  const shortcuts = new Map();
  const app = new EventEmitter();
  const paths = { appData: path.join(world.root, "app-data") };
  Object.assign(app, {
    commandLine: { appendSwitch: () => {} },
    dock: { setIcon: () => {} },
    isPackaged: false,
    getAppPath: () => path.join(world.root, "app"),
    getName: () => "Octopus",
    getVersion: () => "0.0.0",
    getPath: (name) => paths[name] ?? path.join(world.root, name),
    setPath: (name, value) => { paths[name] = value; },
    setAppLogsPath: (value) => { paths.logs = value; },
    setName: () => {},
    setAppUserModelId: (id) => { world.appId = id; },
    setAboutPanelOptions: () => {},
    requestSingleInstanceLock: () => true,
    whenReady: () => world.ready,
    relaunch: () => world.events.push(["relaunch"]),
    quit() {
      world.events.push(["quit"]);
      const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      app.emit("before-quit", event);
      if (!event.defaultPrevented) world.events.push(["exit"]);
    },
  });
  const safeStorage = {
    isAsyncEncryptionAvailable: async () => { world.events.push(["safe-storage"]); return true; },
    encryptStringAsync: async (value) => { world.events.push(["safe-storage"]); return Buffer.from(`sealed:${world.sealKey ?? 1}:${value}`); },
    decryptStringAsync: async (value) => {
      world.events.push(["safe-storage"]);
      const sealed = /^sealed:(\d+):(.*)$/s.exec(value.toString());
      if (!sealed) throw new Error("not sealed here");
      return { result: sealed[2], shouldReEncrypt: Number(sealed[1]) !== (world.sealKey ?? 1) };
    },
  };
  return {
    windows,
    handlers,
    listeners,
    shortcuts,
    module: {
      app,
      BrowserWindow,
      Tray: class extends EventEmitter {
        constructor() { super(); world.tray = this; }
        setToolTip(value) { this.tooltip = value; }
        popUpContextMenu(menu) { this.menu = menu; }
        destroy() { this.destroyed = true; }
      },
      nativeImage: { createFromBitmap: (pixels, options) => ({ pixels, options }) },
      Notification: class extends EventEmitter {
        static isSupported() { return true; }
        show() { world.toast = this; }
        close() { this.emit("close"); }
      },
      clipboard: { writeText: (text) => { world.clipboard = text; } },
      dialog: { showOpenDialog: async () => world.openResult ?? ({ canceled: true, filePaths: [] }), showSaveDialog: async () => world.saveResult ?? ({ canceled: true }), showMessageBox: async (...args) => { (world.messageBoxes ??= []).push(args.at(-1)); return { response: 0 }; } },
      globalShortcut: {
        register: (accelerator, callback) => { shortcuts.set(accelerator, callback); return true; },
        unregister: (accelerator) => { shortcuts.delete(accelerator); },
      },
      ipcMain: {
        handle: (channel, handler) => { handlers.set(channel, handler); },
        on: (channel, handler) => { listeners.set(channel, handler); },
      },
      Menu: {
        buildFromTemplate: (template) => ({ template, popup: (options) => {
          world.popup = { template, options };
          options.callback?.();
        } }),
        setApplicationMenu: (menu) => { world.menu = menu; },
      },
      nativeTheme: Object.assign(new EventEmitter(), { themeSource: "system", shouldUseDarkColors: true }),
      net: { fetch: async () => { throw new Error("offline fixture"); } },
      powerSaveBlocker: { start: () => 1, stop: () => {}, isStarted: () => false },
      safeStorage,
      screen: Object.assign(new EventEmitter(), {
        getPrimaryDisplay() { return this.getAllDisplays()[0]; },
        getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: world.scaleFactor }],
        getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: world.scaleFactor }),
        getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: world.scaleFactor }),
        getCursorScreenPoint: () => world.cursorPoint ?? ({ x: 0, y: 0 }),
      }),
      session: { defaultSession: {
        setPermissionRequestHandler: handler => { world.mediaRequest = handler; },
        setPermissionCheckHandler: handler => { world.mediaCheck = handler; },
      } },
      shell: { openExternal: async (url) => { world.events.push(["external", url]); }, openPath: async () => "", showItemInFolder: () => {} },
      systemPreferences: world.touchId === false ? {} : {
        getMediaAccessStatus: device => world.mediaAccess?.[device] ?? "granted",
        getColor: (key) => ({ window: "#000000", "window-text": "#ffff00", highlight: "#003399", "highlight-text": "#ffffff" })[key],
        registerDefaults: (defaults) => { world.registeredDefaults.push(defaults); world.events.push(["register-defaults", defaults]); },
        promptTouchID: async (reason) => {
          world.events.push(["touch-id", reason]);
          if (world.touchIdRefused) throw new Error("Touch ID was cancelled.");
        },
      },
    },
  };
}

function fakeRuntimeHost(world) {
  return (options) => {
    const host = new EventEmitter();
    world.runtimeHosts.push(host);
    return Object.assign(host, {
      options,
      probe: async () => { world.events.push(["probe"]); return { ...world.runtimeState }; },
      snapshot: () => ({ ...world.runtimeState }),
      assertStorageWritable: async () => { if (world.storageError) throw world.storageError; },
      recordStorageFailure: (error) => world.events.push(["storage-failure", error]),
      observe: () => world.events.push(["observe"]),
      start: () => world.events.push(["runtime-start"]),
      waitUntilStopped: async () => { world.events.push(["wait-stopped"]); return true; },
      close: () => world.events.push(["runtime-close"]),
    });
  };
}

function fakeTerminalHost(world) {
  return () => {
    const host = new EventEmitter();
    world.terminalHosts.push(host);
    return Object.assign(host, {
      opened: [],
      openExisting: (owner, request) => { world.events.push(["terminal-open-existing", owner, request]); return world.existingLaunch ?? null; },
      open: (owner, request) => {
        world.events.push(["terminal-open", owner, request]);
        return { terminalId: request.terminalId, sessionId: "launch-session", running: true, transcript: "" };
      },
      write: (...args) => world.events.push(["terminal-write", ...args]),
      resize: (...args) => world.events.push(["terminal-resize", ...args]),
      close: () => true,
      closeOwner: (...args) => world.events.push(["terminal-close-owner", ...args]),
      closeDocument: (...args) => world.events.push(["terminal-close-document", ...args]),
      closeSender: (...args) => world.events.push(["terminal-close-sender", ...args]),
      closeAll: () => world.events.push(["terminal-close-all"]),
      interruptLaunch: () => { world.events.push(["interrupt-launch"]); return world.interruptedLaunches ?? 1; },
      terminate: async () => world.events.push(["terminal-terminate"]),
    });
  };
}

function fakeProjectionStore(world) {
  return (profile) => ({
    read: async (request) => { world.events.push(["projection-read", profile, request?.method ?? request]); return {}; },
    invalidate: (...args) => world.events.push(["projection-invalidate", profile, ...args]),
    close: () => world.events.push(["projection-close", profile]),
  });
}

function overrides(world) {
  return {
    "./clientDictationStream.cjs": () => ({ createClientDictationStream: (_request, options) => ({
      ready: Promise.resolve(),
      append: (bytes) => world.events.push(["dictation-audio", bytes.length]),
      finish: async () => { options.onEvent({ type: "transcript", text: "Final words" }); return { text: "Final words" }; },
      close: () => world.events.push(["dictation-close"]),
    }) }),
    "./runtimeHost.cjs": (real) => ({ ...real, createRuntimeHost: fakeRuntimeHost(world) }),
    "./terminalHost.cjs": () => ({ createTerminalHost: fakeTerminalHost(world) }),
    "./clientDataSource.cjs": (real) => ({ ...real, createClientProjectionStore: fakeProjectionStore(world) }),
    "./clientWindows.cjs": (real) => ({ ...real, createClientWindowRegistry: (options) => real.createClientWindowRegistry({ ...options, readyTimeoutMs: 150, transferTimeoutMs: 150 }) }),
    "./clientAccess.cjs": (real) => ({
      ...real,
      createClientAccessController: (options) => {
        const controller = real.createClientAccessController(options);
        return { ...controller, requireSession: (token, profiles) => {
          if (world.expiredTokens.has(token)) throw new Error("Client access session is locked or expired");
          return controller.requireSession(token, profiles);
        } };
      },
    }),
    "./workspaceSetup.cjs": (real) => ({ ...real, recoverWorkspaceTransactions: async () => { world.events.push(["recover-workspace"]); } }),
    "./localPackages.cjs": (real) => ({
      ...real,
      recoverLocalPackageTransactions: async ({ activeRegistryRoot }) => {
        world.events.push(["recover-packages"]);
        await world.recoveryGate;
        fs.mkdirSync(activeRegistryRoot, { recursive: true });
      },
      registerLocalPackageMutationGuard: () => () => {},
      withLocalPackageInstallation: async (roots) => { throw new Error(`${roots.packageId} is not installed in this fixture`); },
    }),
    "./operatorChatClientContract.cjs": (real) => ({
      ...real,
      createOperatorChatClientLoader: (options) => {
        world.chatLoaderOptions.push(options);
        return { load: async () => { world.events.push(["chat-client-load"]); return world.chatClient; } };
      },
    }),
    "./contentAddressedArtifact.cjs": (real) => ({
      ...real,
      readContentAddressedArtifactPayload: async (input) => { world.events.push(["read-payload", input]); return { payload: input.label }; },
      readContentAddressedArtifactProjection: async (input) => { world.events.push(["read-projection", input]); return { projection: input.label }; },
    }),
    "./clientArtifacts.cjs": (real) => ({
      ...real,
      submitClientInterfaceArtifact: async (deps, request) => { await deps.authorizeSubmission(request); world.events.push(["artifact-submitted", request]); return { submitted: true }; },
    }),
    "./clientExtensions.cjs": (real) => ({
      ...real,
      createClientExtensionStore: () => ({
        withVerifiedLifecycleSnapshot: (operation) => operation({ installedExtensionIds: ["fixture.extension"] }),
        generation: () => 7,
        close: () => {},
      }),
    }),
    "./clientExtensionActions.cjs": (real) => ({
      ...real,
      executeClientExtensionAction: async (context, request) => { world.events.push(["extension-action", context, request]); return { actionId: request.actionId, extensionId: request.extensionId }; },
    }),
  };
}

function lazyModule(id) {
  const load = () => realRequire(id);
  return new Proxy({}, { get: (_, key) => load()[key], ownKeys: () => Reflect.ownKeys(load()), getOwnPropertyDescriptor: (_, key) => Object.getOwnPropertyDescriptor(load(), key) });
}

function writeFixture(file, value, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value), { mode });
  fs.chmodSync(file, mode);
}

async function launchMain(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "octopus-main-"));
  roots.push(root);
  const home = path.join(root, options.defaultHome ? ".octopus" : "home");
  const codexHome = path.join(root, "codex");
  const library = path.join(root, "library");
  for (const dir of [path.join(library, "packages"), path.join(library, "packs"), path.join(root, "repo", "registry", "interface")]) fs.mkdirSync(dir, { recursive: true });
  writeFixture(path.join(root, "repo", "registry", ".octopus-source.json"), {});
  let releaseReady;
  const world = {
    root, home, codexHome,
    userData: path.join(home, "client"),
    events: [],
    registeredDefaults: [],
    runtimeHosts: [],
    terminalHosts: [],
    chatLoaderOptions: [],
    expiredTokens: new Set(),
    recoveryGate: null,
    scaleFactor: 2,
    runtimeState: { phase: "unmanaged", ready: false, ownership: "none", pid: null, error: null, launchCwd: root, launchEnv: { OCTOPUS_HOME: home }, launchCommand: "octopus up" },
    chatClient: null,
    ready: options.deferReady ? new Promise((resolve) => { releaseReady = resolve; }) : Promise.resolve(),
    ...options.world,
  };
  for (const [relative, value] of Object.entries(options.files ?? {})) writeFixture(path.join(home, "client", relative), value);
  const electron = fakeElectron(world);
  const replaced = overrides(world);
  if (options.platform === "win32") {
    replaced["node:os"] = () => ({ ...os, release: () => "10.0.26100" });
    const accountHome = path.join(home, "interfaces", "world_provider_codex", "app-server-home");
    replaced["./hostPlatform.cjs"] = (real) => ({ ...real, windowsCodexHome: () => accountHome });
    replaced["./codexUsage.cjs"] = () => ({ createCodexUsageReader: ({ codexHome }) => ({
      readUsage: () => ({ codexHome }),
    }) });
    const recordDictation = ({ cwd, env, codexExecutable }) => world.events.push(["dictation-scope", cwd, env?.CODEX_HOME, codexExecutable]);
    replaced["./clientDictation.cjs"] = real => ({ ...real, async transcribeClientDictation(_request, options) {
      recordDictation(options);
      return { text: "Fixture" };
    } });
    replaced["./clientDictationStream.cjs"] = () => ({ createClientDictationStream(_request, options) {
      recordDictation(options);
      return { ready: Promise.resolve(), close() {} };
    } });
    replaced["./windowsStorage.cjs"] = () => ({
      nativeWindowsStorage: () => ({ configureFileOwner() { world.fileOwnerConfigured = true; } }),
      prepareAccountDirectory(directory) { assert.equal(directory, accountHome); },
      privateDirectorySync(directory) {
        assert.equal(world.fileOwnerConfigured, true, "Configure the Windows file owner before creating Home");
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      },
      preparePublicationLock(directory) {
        assert.equal(directory, home);
        const lock = path.join(directory, "publication.lock");
        fs.writeFileSync(lock, "", { mode: 0o600 });
        return lock;
      },
    });
  }
  if (options.defaultHome) replaced["node:os"] = () => ({ ...os, homedir: () => root });
  const env = {
    PATH: process.env.PATH,
    OCTOPUS_HOME: home,
    CODEX_HOME: codexHome,
    OCTOPUS_REPO_ROOT: path.join(root, "repo"),
    OCTOPUS_RUNTIME_BIN: path.join(root, "bin", "octopus"),
    OCTOPUS_SOURCE_REGISTRY: path.join(root, "repo", "registry"),
    OCTOPUS_LOCAL_PACKAGE_REGISTRY: path.join(root, "repo", "registry"),
    OCTOPUS_LOCAL_PACKAGE_LIBRARY: library,
    OCTOPUS_INSTALLATION_ROOT: path.join(root, "install"),
  };
  const fakeProcess = Object.create(process, {
    env: { value: env, enumerable: true },
    platform: { value: options.platform ?? "darwin", enumerable: true },
    on: { value: () => fakeProcess },
    once: { value: () => fakeProcess },
  });
  if (options.defaultHome) delete env.OCTOPUS_HOME;
  const localRequire = (id) => id === "electron" ? electron.module : replaced[id] ? replaced[id](lazyModule(id)) : realRequire(id);
  const compiled = vm.runInThisContext(`(function (exports, require, module, __filename, __dirname, process) {${fs.readFileSync(mainFile, "utf8")}\n})`, { filename: mainFile });
  const module = { exports: {} };
  compiled.call(module.exports, module.exports, localRequire, module, mainFile, path.dirname(mainFile), fakeProcess);
  await settle(5);
  const event = (win, extra = {}) => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame, ...extra });
  const harness = {
    world,
    electron,
    releaseReady: async () => { releaseReady(); await settle(5); },
    windows: () => electron.module.BrowserWindow.getAllWindows(),
    invoke: (channel, win, ...args) => {
      const handler = electron.handlers.get(channel);
      assert.equal(typeof handler, "function", `${channel} is handled`);
      return Promise.resolve().then(() => handler(event(win), ...args));
    },
    sendSync: (channel, win, ...args) => {
      const handler = electron.listeners.get(channel);
      assert.equal(typeof handler, "function", `${channel} is listened`);
      const syncEvent = event(win, { returnValue: undefined });
      handler(syncEvent, ...args);
      return syncEvent.returnValue;
    },
    emitApp: (name, ...args) => electron.module.app.emit(name, ...args),
    log: () => {
      const file = path.join(home, "client", "logs", "octopus-client.jsonl");
      return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
    },
    eventsOf: (name) => world.events.filter(([candidate]) => candidate === name),
  };
  harness.unlock = async (win) => {
    const configured = fs.existsSync(path.join(home, "client-access.json"));
    const result = await harness.invoke(configured ? "octopus:access-unlock" : "octopus:access-configure", win, PASSWORD);
    return result.token;
  };
  return harness;
}

const surface = { kind: "surface", runId: "run-1", surfaceId: "chat", workspaceKey: "octopus-os" };

test("Windows usage and both dictation modes use the selected Home and bundled Codex", async () => {
  const main = await launchMain({ platform: "win32" });
  const [primary] = main.windows();
  const token = await main.unlock(primary);
  const codexHome = path.join(main.world.home, "interfaces", "world_provider_codex", "app-server-home");
  const binary = path.join(main.world.root, "install", "bin", "codex.exe");
  const usage = await main.invoke("octopus:client-codex-usage-read", primary, token, {});
  assert.notEqual(codexHome, main.world.codexHome);
  assert.equal(usage.codexHome, codexHome);
  const request = { attemptId: require("node:crypto").randomUUID(), sampleRateHz: 24_000, bytes: Buffer.alloc(44) };
  assert.equal((await main.invoke("octopus:transcribe-dictation", primary, token, request)).ok, true);
  assert.equal((await main.invoke("octopus:dictation-stream-start", primary, token, request)).ok, true);
  assert.deepEqual(main.eventsOf("dictation-scope"), Array(2).fill(["dictation-scope", codexHome, codexHome, binary]));
  primary.destroy();
});

test("streaming dictation binds audio, events and finalization to the unlocked owner window and closes on lock", async () => {
  const main = await launchMain();
  const [primary] = main.windows();
  const request = { attemptId: require("node:crypto").randomUUID(), sampleRateHz: 24_000 };
  assert.equal((await main.invoke("octopus:dictation-stream-start", primary, null, request)).ok, false);
  const token = await main.unlock(primary);
  assert.equal((await main.invoke("octopus:dictation-stream-start", primary, token, request)).ok, true);
  const other = new main.electron.module.BrowserWindow({});
  main.sendSync("octopus:dictation-stream-audio", other, token, request.attemptId, Buffer.from([0, 1]));
  assert.equal(main.eventsOf("dictation-audio").length, 0);
  assert.equal((await main.invoke("octopus:dictation-stream-finish", other, token, request.attemptId)).ok, false);
  main.sendSync("octopus:dictation-stream-audio", primary, token, request.attemptId, Buffer.from([0, 1]));
  assert.equal(main.eventsOf("dictation-audio").length, 1);
  const final = await main.invoke("octopus:dictation-stream-finish", primary, token, request.attemptId);
  assert.equal(final.value.text, "Final words");
  assert.equal(primary.webContents.sentOn("octopus:dictation-stream-event")[0][0].text, "Final words");
  assert.deepEqual(other.webContents.sentOn("octopus:dictation-stream-event"), []);
  assert.equal((await main.invoke("octopus:dictation-stream-start", primary, token, request)).ok, true);
  main.world.expiredTokens.add(token);
  main.sendSync("octopus:dictation-stream-audio", primary, token, request.attemptId, Buffer.from([0, 1]));
  assert.equal(main.eventsOf("dictation-audio").length, 1);
  assert.equal(main.eventsOf("dictation-close").length, 2);
});

test("dictation recording IPC requires access and returns saved audio or a safe failure", async () => {
  const main = await launchMain();
  const [primary] = main.windows();
  const denied = await main.invoke("octopus:dictation-recordings-read", primary, null);
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, "recording-storage");
  const token = await main.unlock(primary);
  const initial = await main.invoke("octopus:dictation-recordings-read", primary, token);
  assert.equal(initial.ok, true);
  assert.equal(initial.value.enabled, true);
  assert.deepEqual(initial.value.recordings, []);
  const bytes = Buffer.alloc(44 + 24_000 * 0.3 * 2);
  bytes.write("RIFF"); bytes.write("WAVE", 8);
  const saved = await main.invoke("octopus:dictation-recording-save", primary, token, {
    bytes, durationMs: 300, mediaType: "audio/wav", provider: "codex", sampleRateHz: 24_000,
  });
  assert.equal(saved.ok, true);
  const recording = await main.invoke("octopus:dictation-recording-read", primary, token, saved.value.id);
  assert.equal(recording.ok, true);
  assert.deepEqual(recording.value.bytes, bytes);
  const refused = await main.invoke("octopus:dictation-recording-read", primary, token, "../../outside");
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, "recording-storage");
  const deleted = await main.invoke("octopus:dictation-recording-delete", primary, token, saved.value.id);
  assert.deepEqual(deleted, { ok: true, value: null });
  assert.deepEqual((await main.invoke("octopus:dictation-recordings-read", primary, token)).value.recordings, []);
});

test("Help reports work independently of the main renderer and export the reviewed snapshot", async () => {
  const main = await launchMain();
  const [primary] = main.windows();
  const help = main.world.menu.template.find((item) => item.role === "help");
  const reportItem = help.submenu.find((item) => item.label === "Report a Problem…");
  primary.focus();
  reportItem.click();
  const locked = main.windows().at(-1);
  assert.match(locked.options.webPreferences.preload, /supportPreload\.cjs$/);
  assert.equal(locked.options.webPreferences.sandbox, true);
  const { report: basic } = await main.invoke("octopus:support-collect", locked, { includeDetails: false });
  assert.equal(basic.access, "locked");
  assert.equal(basic.client_logs, undefined);
  assert.equal(basic.runtime_evidence, undefined);
  await assert.rejects(main.invoke("octopus:support-collect", locked, { includeDetails: true }), /Unlock/);
  await assert.rejects(main.invoke("octopus:support-collect", locked, { includeDetails: false, source: "choose" }), /Unlock/);
  await assert.rejects(main.invoke("octopus:support-collect", primary, { includeDetails: false }), /report window/);
  locked.destroy();
  await main.unlock(primary);
  primary.focus();
  reportItem.click();
  const support = main.windows().at(-1);
  let reloads = 0;
  Object.assign(primary.webContents, { isCrashed: () => true, reload: () => { reloads += 1; } });
  primary.webContents.emit("render-process-gone", {}, { reason: "clean-exit", exitCode: 0 });
  assert.equal(main.world.messageBoxes, undefined);
  primary.webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 1 });
  await until(() => main.log().some((item) => item.event === "client.renderer.gone"), "renderer crash was recorded");
  await until(() => reloads === 1, "the crashed window was reloaded");
  assert.deepEqual(main.world.messageBoxes.map((box) => box.buttons), [["Reload", "Not Now"]]);
  const { report } = await main.invoke("octopus:support-collect", support, { includeDetails: true });
  assert.equal(report.access, "live");
  assert.equal(report.schema_version, 2);
  assert.ok(report.runtime_evidence.ledger);
  assert.ok(report.client_logs.events.some((item) => item.message?.includes("Renderer exited: crashed")));
  const request = { reportId: report.report_id, description: "Setup is waiting" };
  await main.invoke("octopus:support-copy", support, request);
  assert.match(main.world.clipboard, /Setup is waiting/);
  assert.deepEqual(await main.invoke("octopus:support-save", support, request), { saved: false });
  const destination = path.join(main.world.root, "report.txt");
  main.world.saveResult = { canceled: false, filePath: destination };
  assert.deepEqual(await main.invoke("octopus:support-save", support, request), { saved: true });
  assert.equal(fs.readFileSync(destination, "utf8"), main.world.clipboard);
  assert.equal(fs.statSync(destination).mode & 0o777, 0o600);
  await main.invoke("octopus:support-issue", support, request);
  assert.match(main.eventsOf("external").at(-1)[1], /^https:\/\/github.com\/miuuyy\/Octopus-SI-OS\/issues\/new\?/);
  await main.invoke("octopus:support-collect", support, { includeDetails: false });
  await assert.rejects(main.invoke("octopus:support-copy", support, request), /Refresh/);
  assert.equal(await main.invoke("octopus:support-collect", support, { includeDetails: false, source: "choose" }), null);
  const saved = path.join(main.world.root, ".octopus-preserved");
  fs.mkdirSync(path.join(saved, "client/logs"), { recursive: true });
  fs.writeFileSync(path.join(saved, "host.json"), JSON.stringify({ host_manifest_version: 1 }));
  const savedLog = path.join(saved, "client/logs/octopus-client.jsonl");
  fs.writeFileSync(savedLog, JSON.stringify({ event: "renderer.toast", level: "error", detail: { message: "Saved Home failure" } }) + "\n");
  const before = fs.statSync(savedLog).mtimeMs;
  main.world.openResult = { canceled: false, filePaths: [saved] };
  const captured = await main.invoke("octopus:support-collect", support, { includeDetails: true, source: "choose" });
  assert.equal(captured.source.name, ".octopus-preserved");
  assert.equal(captured.report.collection.mode, "saved_home");
  assert.equal(captured.report.runtime.phase, "not_observed");
  assert.deepEqual(captured.report.client_logs.events.map(item => item.message), ["Saved Home failure"]);
  assert.equal((await main.invoke("octopus:support-collect", support, { includeDetails: false })).source.kind, "saved");
  assert.equal(fs.statSync(savedLog).mtimeMs, before);
  assert.deepEqual(fs.readdirSync(saved).sort(), ["client", "host.json"]);
  assert.equal((await main.invoke("octopus:support-collect", support, { includeDetails: false, source: "current" })).source.kind, "current");
  assert.equal(main.eventsOf("runtime-start").length, 0);
});
const names = (main, wanted) => main.world.events.map(([name]) => name).filter((name) => wanted.includes(name));
const claimOf = (win) => win.options.webPreferences.additionalArguments?.[0]?.slice("--octopus-access-claim=".length);

test("a fresh desktop connects to a Watcher, reads its ledger and releases access on logout", async () => {
  const main = await launchMain({ defaultHome: true });
  const [primary] = main.windows();
  const ledger = path.join(main.world.root, "remote-ledger");
  fs.mkdirSync(ledger);
  const row = { seq: 0, lamport: 1, recorded_at_unix_ms: 123, trace: "remote", kind: "ArtifactMoved", from: { Interface: "input" }, to: { Interface: "output" } };
  fs.writeFileSync(path.join(ledger, "movements.jsonl"), JSON.stringify(row) + "\n");
  const server = require("../electron/watchStreamer.cjs").createWatchStreamerServer({ ledger, port: 0 });
  try {
    const { port } = await server.start();
    const { profile } = await main.invoke("octopus:watch-profile-save", primary, { name: "Remote", host: "127.0.0.1", port });
    const access = await main.invoke("octopus:access-unlock-watcher", primary, profile.id);
    assert.equal(access.profile, "watch");
    await until(() => primary.webContents.sentOn("octopus:runtime-host-state").some(([state]) => state.ready), "remote event stream opens");
    const state = await main.invoke("octopus:boot-status", primary, access.token);
    assert.equal(state.home, "watch://" + profile.id);
    const request = { contract_version: 1, method: "projection.movements.list", params: {} };
    const page = await main.invoke("octopus:projection-read", primary, access.token, request);
    assert.deepEqual(page.movements.map(movement => movement.trace), ["remote"]);
    await assert.rejects(main.invoke("octopus:terminal-open", primary, access.token, {}), /cannot use this capability/);
    assert.equal((await main.invoke("octopus:access-lock", primary, access.token)).authenticated, false);
    await assert.rejects(main.invoke("octopus:projection-read", primary, access.token, request), /locked or expired/);
    assert.equal(main.eventsOf("recover-packages").length, 0);
    assert.equal(main.world.terminalHosts.length, 0);
  } finally { primary.destroy(); await server.close(); }
});

async function openPeer(main, source, token, request = {}) {
  const opening = main.invoke("octopus:client-window-open", source, token, request);
  await settle();
  const peer = main.windows().at(-1);
  const inherited = main.sendSync("octopus:access-inherit", peer, claimOf(peer));
  const bootstrap = main.sendSync("octopus:client-window-bootstrap", peer);
  await main.invoke("octopus:client-window-ready", peer, inherited, { windowId: bootstrap.windowId });
  return { peer, bootstrap, opened: await opening };
}

test("startup paints the primary window before Home recovery, and a second instance or activation reveals a window", async () => {
  const main = await launchMain({ deferReady: true });
  assert.equal(main.windows().length, 0);
  await main.releaseReady();
  assert.deepEqual(names(main, ["window", "recover-packages"]), ["window", "recover-packages"]);
  assert.equal(main.world.runtimeHosts.length, 1);
  assert.equal(main.eventsOf("runtime-start").length, 0, "the client observes the runtime and never starts it");
  const [primary] = main.windows();
  await main.invoke("octopus:projection-read", primary, await main.unlock(primary), { method: "projection.operator.os.scope" });
  assert.equal(main.log().some((entry) => entry.event === "browser.native_host.unavailable"), false);
  assert.equal(main.log().some((entry) => entry.event === "client.startup_failed"), false);
  primary.minimized = true;
  main.emitApp("second-instance");
  await settle(5);
  assert.deepEqual(primary.calls.filter(([name]) => ["restore", "show", "focus"].includes(name)), [["restore"], ["show"], ["focus"]]);
  assert.equal(main.windows().length, 1);
  primary.calls.length = 0;
  main.emitApp("activate");
  assert.deepEqual(primary.calls.filter(([name]) => name === "focus"), [["focus"]]);
  primary.close();
  main.emitApp("second-instance");
  await settle(5);
  const [replacement] = main.windows();
  assert.ok(replacement && replacement !== primary);
  assert.equal(replacement.isFocused(), true);
  assert.equal(main.world.runtimeHosts.length, 1, "a second instance reuses the one runtime observer");
  const channels = [...main.electron.handlers.keys(), ...main.electron.listeners.keys()];
  assert.equal(channels.some((channel) => channel.includes("runtime-terminal")), false);
});

test("the primary window restores its saved bounds and persists them on close, with the macOS translucent chrome", async () => {
  const main = await launchMain({ files: { "window-state.json": { bounds: { x: 40, y: 50, width: 900, height: 700 } } } });
  const [primary] = main.windows();
  assert.deepEqual([primary.options.x, primary.options.y, primary.options.width, primary.options.height], [40, 50, 900, 700]);
  assert.equal(primary.options.backgroundColor, "#00000000");
  assert.equal(primary.options.titleBarStyle, "hidden");
  assert.equal(primary.options.transparent, false);
  assert.equal(primary.options.acceptFirstMouse, true);
  assert.equal(primary.options.vibrancy, "menu");
  assert.equal(primary.options.visualEffectState, "active");
  assert.deepEqual(primary.options.trafficLightPosition, require("../electron/windowChrome.cjs").nativeTrafficLightPosition(1));
  assert.equal(primary.options.webPreferences.additionalArguments, undefined);
  assert.deepEqual(primary.loads, [["file", path.join(appRoot, "dist/index.html"), undefined]]);
  const token = await main.unlock(primary);
  const { peer } = await openPeer(main, primary, token);
  peer.setPosition(300, 300);
  const savedBounds = () => JSON.parse(fs.readFileSync(path.join(main.world.userData, "window-state.json"), "utf8")).bounds;
  peer.close();
  await settle(50);
  assert.deepEqual(savedBounds(), { x: 40, y: 50, width: 900, height: 700 });
  primary.setPosition(60, 70);
  primary.close();
  await until(() => { try { return savedBounds().x === 60; } catch { return false; } }, "the primary window saves its bounds on close");
  assert.deepEqual(savedBounds(), { x: 60, y: 70, width: 900, height: 700 });
  assert.deepEqual(fs.readdirSync(main.world.userData).filter((name) => name.endsWith(".tmp")), [], "a saved window document leaves no temporary file");

  const linux = await launchMain({ platform: "linux" });
  const [plain] = linux.windows();
  assert.equal(plain.options.backgroundColor, "#181818");
  assert.equal(plain.options.transparent, false);
  assert.equal(plain.options.vibrancy, undefined);
  assert.equal(linux.world.menu, undefined);
});

test("macOS fullscreen transitions keep window controls consistent, clear live-resize state, guard chrome IPC, and reset on reload", async () => {
  const main = await launchMain();
  const [primary] = main.windows();
  primary.show();
  primary.focus();
  primary.calls.length = 0;

  // Subframe sender is ignored for chrome visibility and pointer watch
  const subframeHandler = main.electron.listeners.get("octopus:window-chrome-visibility");
  subframeHandler({ sender: primary.webContents, senderFrame: { url: "https://subframe.invalid" } }, false);
  assert.deepEqual(primary.calls.filter(([name]) => name === "setWindowButtonVisibility"), []);

  // Main-frame chrome hide hides native buttons in windowed mode
  main.sendSync("octopus:window-chrome-visibility", primary, false);
  assert.deepEqual(primary.calls.filter(([name]) => name === "setWindowButtonVisibility").at(-1), ["setWindowButtonVisibility", false]);

  // Stuck live-resize clears on enter-full-screen and restores native buttons
  primary.emit("will-resize");
  primary.fullScreen = true;
  primary.emit("enter-full-screen");
  const enteredState = primary.webContents.sentOn("octopus:window-state-changed").at(-1)?.[0];
  assert.equal(enteredState.fullScreen, true);
  assert.equal(enteredState.resizing, false);
  assert.deepEqual(primary.calls.filter(([name]) => name === "setWindowButtonVisibility").at(-1), ["setWindowButtonVisibility", true]);

  // Fullscreen menu-bar top overshoot stays insideWindow
  main.world.cursorPoint = { x: primary.bounds.x + 120, y: primary.bounds.y - 20 };
  main.sendSync("octopus:window-pointer-watch", primary, true);
  const pointerSample = primary.webContents.sentOn("octopus:window-pointer-update").at(-1)?.[0];
  assert.ok(pointerSample, "pointer watch emits edge sample on fullscreen menu-bar overshoot");
  assert.equal(pointerSample.insideWindow, true);
  assert.equal(pointerSample.resizing, false);

  // Leaving fullscreen re-applies hidden chrome visibility and zoomed traffic light state
  primary.fullScreen = false;
  primary.emit("leave-full-screen");
  assert.equal(primary.webContents.sentOn("octopus:window-state-changed").at(-1)?.[0].fullScreen, false);
  assert.deepEqual(primary.calls.filter(([name]) => name === "setWindowButtonVisibility").at(-1), ["setWindowButtonVisibility", false]);

  // Reload/navigation resets chrome visibility (restoring buttons) and stops pointer polling
  const updatesBeforeReload = primary.webContents.sentOn("octopus:window-pointer-update").length;
  primary.webContents.emit("did-start-navigation", {}, "file:///index.html", false, true);
  assert.deepEqual(primary.calls.filter(([name]) => name === "setWindowButtonVisibility").at(-1), ["setWindowButtonVisibility", true]);
  main.world.cursorPoint = { x: primary.bounds.x + 20, y: primary.bounds.y + 10 };
  await settle(70);
  assert.equal(primary.webContents.sentOn("octopus:window-pointer-update").length, updatesBeforeReload);
  primary.close();
});

test("window appearance switches the macOS backdrop between translucent vibrancy and an opaque surface", async () => {
  const main = await launchMain();
  const [win] = main.windows();
  const backdrop = () => {
    const calls = win.calls.filter(([name]) => name === "setBackgroundColor" || name === "setVibrancy");
    win.calls.length = 0;
    const states = win.webContents.sentOn("octopus:window-state-changed");
    return [calls, states.at(-1)?.[0].opaqueSurface];
  };
  backdrop();
  main.sendSync("octopus:window-appearance", win, { theme: "dark", translucent: true, preference: "dark" });
  assert.deepEqual(backdrop(), [[["setBackgroundColor", "#00000000"], ["setVibrancy", "menu"]], false]);
  assert.equal(main.electron.module.nativeTheme.themeSource, "dark");
  const appearanceFile = path.join(main.world.userData, "window-appearance.json");
  assert.deepEqual(JSON.parse(fs.readFileSync(appearanceFile, "utf8")), { preference: "dark" });
  fs.chmodSync(main.world.userData, 0o500);
  try {
    main.sendSync("octopus:window-appearance", win, { theme: "light", translucent: true, preference: "light" });
  } finally { fs.chmodSync(main.world.userData, 0o700); }
  assert.equal(main.electron.module.nativeTheme.themeSource, "light");
  if (process.getuid?.() !== 0) {
    assert.deepEqual(JSON.parse(fs.readFileSync(appearanceFile, "utf8")), { preference: "dark" });
    await until(() => main.log().some((row) => row.event === "client.window_appearance.save_failed"), "a failed window appearance save is logged");
  }
  assert.deepEqual(fs.readdirSync(main.world.userData).filter((name) => name.endsWith(".tmp")), []);
  backdrop();
  main.sendSync("octopus:window-appearance", win, { theme: "dark", translucent: false });
  assert.deepEqual(backdrop(), [[["setBackgroundColor", "#000000"], ["setVibrancy", null]], true]);
  assert.equal(main.electron.module.nativeTheme.themeSource, "system");
  win.bounds = { x: 0, y: 0, width: 1920, height: 1080 };
  main.sendSync("octopus:window-appearance", win, { theme: "dark", translucent: true });
  assert.deepEqual(backdrop(), [[["setBackgroundColor", "#000000"], ["setVibrancy", null]], true], "a 4K-class backing store stays opaque");
  assert.equal((await main.invoke("octopus:window-state", win)).opaqueSurface, true);
});

test("a peer window inherits its opener's access through a one-window claim and opens only once its renderer is ready", async () => {
  const main = await launchMain({ files: { "window-state.json": { bounds: { x: 40, y: 50, width: 900, height: 700 } } } });
  const [primary] = main.windows();
  await assert.rejects(main.invoke("octopus:client-window-open", primary, "stale-token", {}), /locked or expired/);
  const token = await main.unlock(primary);
  await assert.rejects(main.invoke("octopus:client-window-open", primary, token, { unexpected: true }), /unsupported field/);
  assert.equal(main.windows().length, 1);
  const opening = main.invoke("octopus:client-window-open", primary, token, { initialTarget: surface });
  let settled = false;
  void opening.then(() => { settled = true; });
  await settle();
  const peer = main.windows().at(-1);
  assert.deepEqual([peer.options.x, peer.options.y, peer.options.width, peer.options.height], [68, 78, 900, 700]);
  const claim = claimOf(peer);
  assert.deepEqual(peer.options.webPreferences.additionalArguments, [`--octopus-access-claim=${claim}`]);
  assert.deepEqual(peer.loads, [["file", path.join(appRoot, "dist/index.html"), undefined]]);
  assert.equal(main.sendSync("octopus:access-inherit", primary, claim), "");
  assert.equal(main.sendSync("octopus:access-inherit", peer, claim), token);
  const bootstrap = main.sendSync("octopus:client-window-bootstrap", peer);
  assert.equal(bootstrap.primary, false);
  assert.deepEqual(bootstrap.initialTarget, surface);
  assert.equal(main.sendSync("octopus:client-window-bootstrap", primary).windowId, "main");
  assert.equal(settled, false);
  await assert.rejects(main.invoke("octopus:client-window-ready", peer, "other-token", { windowId: bootstrap.windowId }), /locked or expired/);
  await main.invoke("octopus:quick-task-open", primary, token);
  const { token: unboundToken } = await main.invoke("octopus:access-unlock", main.windows().at(-1), PASSWORD);
  await assert.rejects(main.invoke("octopus:client-window-ready", peer, unboundToken, { windowId: bootstrap.windowId }), /authenticated peer bootstrap/);
  await assert.rejects(main.invoke("octopus:client-window-ready", primary, token, { windowId: "main" }), /authenticated peer bootstrap/);
  await main.invoke("octopus:client-window-ready", peer, token, { windowId: bootstrap.windowId });
  assert.deepEqual(await opening, { opened: true, windowId: bootstrap.windowId });

  const stalled = main.invoke("octopus:client-window-open", primary, token, {});
  await settle();
  const unready = main.windows().at(-1);
  await assert.rejects(stalled, /did not become ready/);
  assert.equal(unready.isDestroyed(), true, "a peer that never becomes ready is closed");
});

test("a pane moves between windows through begin, accept, commit, release and finalize", async () => {
  const main = await launchMain();
  const [primary] = main.windows();
  const token = await main.unlock(primary);
  const { peer } = await openPeer(main, primary, token);
  assert.deepEqual(main.sendSync("octopus:client-pane-transfer-begin", peer, "stale", { sourcePane: "secondary", sourceTabId: "chat:run-1", target: surface }),
    { ok: false, error: { message: "Client access session is locked or expired" } });
  const begun = main.sendSync("octopus:client-pane-transfer-begin", peer, token, { sourcePane: "secondary", sourceTabId: "chat:run-1", target: surface });
  assert.equal(begun.ok, true);
  const transferId = begun.value.transferId;
  const accepted = await main.invoke("octopus:client-pane-transfer-accept", primary, token, { transferId });
  assert.deepEqual(accepted.target, surface);
  const committed = main.invoke("octopus:client-pane-transfer-commit", primary, token, { transferId });
  await settle();
  const completion = { ...begun.value, sourcePane: "secondary", sourceTabId: "chat:run-1", target: surface };
  assert.deepEqual(peer.webContents.sentOn("octopus:client-pane-transfer-completed"), [[completion]]);
  assert.deepEqual(await main.invoke("octopus:client-pane-transfer-pending", peer, token), [completion]);
  assert.deepEqual(main.sendSync("octopus:client-pane-transfer-acknowledge", peer, token, { released: true, transferId }), { ok: true, value: { released: true, transferId } });
  assert.deepEqual(await committed, completion);
  assert.deepEqual(await main.invoke("octopus:client-pane-transfer-destination-pending", primary, token), [{ ...completion, committed: true }]);
  assert.deepEqual(await main.invoke("octopus:client-pane-transfer-resume", primary, token, { transferId }), completion);
  assert.deepEqual(await main.invoke("octopus:client-pane-transfer-finalize", primary, token, { transferId }), { finalized: true, transferId });
  assert.deepEqual(peer.webContents.sentOn("octopus:client-pane-transfer-finalized"), [[completion]]);

  for (const breakSource of [(win) => { win.webContents.destroyed = true; }, (win) => { win.webContents.send = () => { throw new Error("renderer went away"); }; }]) {
    const { peer: source } = await openPeer(main, primary, token);
    const next = main.sendSync("octopus:client-pane-transfer-begin", source, token, { sourcePane: "secondary", sourceTabId: "surface:drivers", target: { ...surface, runId: "", surfaceId: "drivers" } });
    await main.invoke("octopus:client-pane-transfer-accept", primary, token, { transferId: next.value.transferId });
    breakSource(source);
    await assert.rejects(main.invoke("octopus:client-pane-transfer-commit", primary, token, { transferId: next.value.transferId }), /closed before commit delivery|renderer went away/);
    assert.deepEqual(await main.invoke("octopus:client-pane-transfer-destination-pending", primary, token), []);
    source.destroy();
  }
});

test("logging out locks the session, tells every window of that owner, closes its peers and keeps the primary", async () => {
  const main = await launchMain();
  const [primary] = main.windows();
  const token = await main.unlock(primary);
  const { peer } = await openPeer(main, primary, token);
  await main.invoke("octopus:quick-task-open", primary, token);
  const quickTask = main.windows().at(-1);
  await main.invoke("octopus:support-open", primary, token);
  const support = main.windows().at(-1);
  await main.invoke("octopus:global-dictation-shortcut", primary, token, { enabled: true, shortcut: "Mod+Shift+KeyD" });
  assert.equal(main.electron.shortcuts.size, 1);
  await assert.rejects(main.invoke("octopus:access-lock", peer, "another-token"), /belongs to its authenticated full client window/);
  main.world.expiredTokens.add(token);
  const status = await main.invoke("octopus:access-lock", primary, token);
  assert.equal(status.authenticated, false);
  assert.equal(primary.webContents.sentOn("octopus:client-access-locked").length, 1);
  assert.equal(peer.webContents.sentOn("octopus:client-access-locked").length, 1);
  assert.equal(peer.isDestroyed(), true);
  assert.equal(quickTask.isDestroyed(), true);
  assert.equal(support.isDestroyed(), true);
  assert.equal(primary.isDestroyed(), false);
  assert.equal(main.electron.shortcuts.size, 0, "the owner's global dictation shortcut is released");
  main.world.expiredTokens.delete(token);
  assert.equal((await main.invoke("octopus:access-status", primary, token)).authenticated, false);
  await assert.rejects(main.invoke("octopus:access-lock", primary, token), /belongs to its authenticated full client window/);
});

test("File > New Window opens a peer for the focused authenticated window, or reveals the primary when there is none", async () => {
  const main = await launchMain();
  const [primary] = main.windows();
  const newWindow = () => main.world.menu.template.find((menu) => menu.label === "File").submenu.find((item) => item.label === "New Window");
  newWindow().click();
  assert.equal(main.windows().length, 1);
  assert.equal(primary.isVisible() && primary.isFocused(), true);
  const token = await main.unlock(primary);
  newWindow().click();
  const peer = main.windows().at(-1);
  assert.notEqual(peer, primary);
  assert.equal(main.sendSync("octopus:client-window-bootstrap", peer).primary, false);
  assert.equal(main.sendSync("octopus:access-inherit", peer, claimOf(peer)), token);
});

test("quick task, Worker Environment popout and global dictation hand their request to the owner's client window", async () => {
  const main = await launchMain();
  const [primary] = main.windows();
  const token = await main.unlock(primary);
  await main.invoke("octopus:quick-task-open", primary, token);
  const quickTask = main.windows().at(-1);
  await assert.rejects(main.invoke("octopus:quick-task-open-main", quickTask, token, "bad\u0000run"), /bounded run id/);
  assert.deepEqual(await main.invoke("octopus:quick-task-open-main", quickTask, token, "run-7"), { opened: true, runId: "run-7" });
  assert.deepEqual(primary.webContents.sentOn("octopus:open-run-requested"), [["run-7"]]);
  assert.equal(primary.isFocused(), true);
  assert.equal(quickTask.isDestroyed(), true);
  const target = { workerEnvironmentId: "we-1", runId: "run-7", panelKind: "changes" };
  await main.invoke("octopus:worker-environment-window-open-main", primary, token, target);
  assert.deepEqual(primary.webContents.sentOn("octopus:open-worker-environment-requested"), [[target]]);
  assert.deepEqual(await main.invoke("octopus:global-dictation-shortcut", primary, token, { enabled: true, shortcut: "Mod+Shift+KeyD" }),
    { enabled: true, shortcut: "CommandOrControl+Shift+D", registered: true });
  main.electron.shortcuts.get("CommandOrControl+Shift+D")();
  assert.equal(primary.webContents.sentOn("octopus:global-dictation-requested").length, 1);

  await main.invoke("octopus:quick-task-open", primary, token);
  const secondQuickTask = main.windows().at(-1);
  primary.close();
  await main.invoke("octopus:quick-task-open-main", secondQuickTask, token, "run-8");
  const replacement = main.windows().at(-1);
  assert.notEqual(replacement, primary);
  assert.deepEqual(replacement.webContents.sentOn("octopus:open-run-requested"), [["run-8"]]);
  assert.equal(main.sendSync("octopus:access-inherit", replacement, claimOf(replacement)), token);
});

test("terminal input belongs to the mounted view and the current window's access", async (t) => {
  const main = await launchMain();
  const [primary] = main.windows();
  const token = await main.unlock(primary);
  const request = { terminalId: "user-tab" };
  const invoke = (action, ...args) => main.invoke("octopus:terminal-" + action, primary, token, ...args);
  const pending = Promise.withResolvers();
  globalThis.window = { octopusTransport: {
    openTerminal: () => pending.promise,
    writeTerminal: (...args) => invoke("write", ...args),
    resizeTerminal: (...args) => invoke("resize", ...args),
    onTerminalExit: () => () => {},
    onTerminalData: () => () => {},
  } };
  t.after(() => { delete globalThis.window; });
  const { createShellSession } = require("../src/components/terminal/shellSession.ts");
  const shell = createShellSession(() => request);
  const output = [];
  const subscribe = () => shell.subscribe({ onInitLog: (log) => output.push(log), onData: (data) => output.push(data) });
  const detach = subscribe();
  const opening = shell.open({ cols: 90, rows: 32 });
  detach();
  const unmount = subscribe();
  pending.resolve(await invoke("open", request));
  await opening;
  shell.write("late input");
  assert.deepEqual(output, []);
  await shell.open({ cols: 90, rows: 32 });
  shell.write("current input");
  unmount();
  shell.write("\x1b[1;1R");
  shell.resize({ cols: 80, rows: 24 });
  await invoke("close", request.terminalId);
  assert.deepEqual(main.eventsOf("terminal-write").map((event) => event.at(-1)), ["current input"]);
  assert.deepEqual(main.eventsOf("terminal-resize"), []);
  primary.webContents.emit("did-navigate");
  assert.deepEqual(main.eventsOf("terminal-close-document"), [["terminal-close-document", primary.webContents.id]]);
  await main.unlock(primary);
  await assert.rejects(invoke("open", request), /current authenticated Octopus window/);
});

test("the launch terminal belongs to the primary window, reuses its shell and opens the runtime's prepared command", async () => {
  const main = await launchMain();
  const [primary] = main.windows();
  const token = await main.unlock(primary);
  const { peer } = await openPeer(main, primary, token);
  await assert.rejects(main.invoke("octopus:launch-terminal-open", peer, "", { cols: 80, rows: 24 }), /primary Octopus window/);
  await main.invoke("octopus:quick-task-open", primary, token);
  await assert.rejects(main.invoke("octopus:launch-terminal-open", main.windows().at(-1), token, { cols: 80, rows: 24 }), /full client window/);
  const opened = await main.invoke("octopus:launch-terminal-open", primary, "", { cols: 120, rows: 40 });
  assert.equal(opened.sessionId, "launch-session");
  const [, owner, request] = main.eventsOf("terminal-open").at(-1);
  assert.deepEqual(owner, { scope: "launch", senderId: primary.webContents.id, token: "" });
  assert.deepEqual(request, { terminalId: "launch", cwd: main.world.root, env: { OCTOPUS_HOME: main.world.home }, preparedCommand: "octopus up", cols: 120, rows: 40 });
  main.world.existingLaunch = { terminalId: "launch", sessionId: "existing", running: true, transcript: "ready" };
  main.world.runtimeState = { ...main.world.runtimeState, phase: "ready", ready: true };
  const probes = main.eventsOf("probe").length;
  assert.equal(await main.invoke("octopus:launch-terminal-open", primary, "", { cols: 100, rows: 30 }), main.world.existingLaunch);
  assert.deepEqual(main.eventsOf("terminal-open-existing").at(-1)[2], { terminalId: "launch", cols: 100, rows: 30 });
  assert.equal(main.eventsOf("probe").length, probes, "an existing launch shell wins before any readiness probe");
  main.world.existingLaunch = null;
  await assert.rejects(main.invoke("octopus:launch-terminal-open", primary, "", { cols: 100, rows: 30 }), /already ready for this Home/);
  const [terminal] = main.world.terminalHosts;
  terminal.emit("data", { owner: { scope: "launch", senderId: primary.webContents.id, token: "" }, terminalId: "launch", sessionId: "launch-session", data: "ready in 4.2s" });
  assert.deepEqual(primary.webContents.sentOn("octopus:terminal-data"), [[{ terminalId: "launch", sessionId: "launch-session", data: "ready in 4.2s" }]]);
  terminal.emit("data", { owner: { scope: "launch", senderId: 9999, token: "" }, data: "orphan" });
  assert.deepEqual(main.eventsOf("terminal-close-sender").at(-1), ["terminal-close-sender", 9999]);
  terminal.emit("exit", { owner: { scope: "access", senderId: primary.webContents.id, token: "stale" }, exitCode: 0 });
  assert.deepEqual(main.eventsOf("terminal-close-owner").at(-1), ["terminal-close-owner", "stale"]);
  assert.deepEqual(main.world.runtimeHosts[0].options.launchEnv(), {
    OCTOPUS_HOME: main.world.home,
    OCTOPUS_SOURCE_REGISTRY: path.join(main.world.root, "repo", "registry"),
    OCTOPUS_MACHINE_CODEX_AUTH_FILE: path.join(main.world.codexHome, "auth.json"),
    OCTOPUS_MACHINE_CODEX_AUTH_LOCK_FILE: path.join(main.world.codexHome, "auth.lock"),
  });
});

test("quit waits for startup recovery, interrupts the launch shell, waits for the runtime to stop, then exits", async () => {
  let releaseRecovery;
  const main = await launchMain({ world: { recoveryGate: new Promise((resolve) => { releaseRecovery = resolve; }) } });
  const [primary] = main.windows();
  const token = await main.unlock(primary);
  await main.invoke("octopus:terminal-open", primary, token, { terminalId: "shell" });
  await main.invoke("octopus:quick-task-open", primary, token);
  const quickTask = main.windows().at(-1);
  assert.deepEqual(await main.invoke("octopus:runtime-events-subscribe", quickTask, token), { subscribed: true });
  assert.equal(quickTask.webContents.sentOn("octopus:runtime-host-state").length, 1);
  main.world.events.length = 0;
  main.electron.module.app.quit();
  await settle(10);
  assert.deepEqual(names(main, ["quit", "exit"]), ["quit"], "the first quit is held for the close protocol");
  assert.equal(primary.isDestroyed(), true);
  main.world.runtimeHosts[0].emit("state", { phase: "unmanaged", ready: false });
  assert.equal(quickTask.webContents.sentOn("octopus:runtime-host-state").length, 1, "no runtime state is published once cleanup started");
  assert.equal(main.eventsOf("interrupt-launch").length, 0, "cleanup waits for the startup recovery in flight");
  main.world.events.push(["recovery-released"]);
  releaseRecovery();
  await until(() => main.eventsOf("exit").length, "the approved quit exits");
  assert.deepEqual(names(main, ["quit", "recovery-released", "interrupt-launch", "wait-stopped", "terminal-terminate", "runtime-close", "terminal-close-all", "exit"]),
    ["quit", "recovery-released", "interrupt-launch", "wait-stopped", "terminal-terminate", "runtime-close", "terminal-close-all", "quit", "exit"]);
});

test("the live projection is invalidated once, when the runtime first becomes ready, and every runtime state reaches subscribers", async () => {
  const main = await launchMain();
  const [primary] = main.windows();
  const token = await main.unlock(primary);
  await main.invoke("octopus:projection-read", primary, token, { method: "projection.operator.os.scope" });
  await main.invoke("octopus:runtime-events-subscribe", primary, token);
  const host = main.world.runtimeHosts[0];
  for (const phase of ["ready", "ready", "unmanaged", "ready"]) host.emit("state", { phase, ready: phase === "ready" });
  assert.equal(main.world.events.filter(([name, profile, value]) => name === "projection-invalidate" && profile === "live" && value === false).length, 1);
  assert.deepEqual(primary.webContents.sentOn("octopus:runtime-host-state").slice(1).map(([state]) => state.phase), ["ready", "ready", "unmanaged", "ready"]);
});

test("Touch ID status reads only the private preference and enrollment, and enabling, declining and unlocking go through the prompt", async () => {
  const unavailable = await launchMain({ world: { touchId: false } });
  assert.deepEqual(await unavailable.invoke("octopus:touch-id-status", unavailable.windows()[0]), { available: false, enrolled: false, prompted: false });
  for (const [mode, value, error] of [[0o644, { version: 1, prompted: true }, /permissions are too broad/], [0o600, { version: 1, prompted: false }, /unsupported shape/], [0o600, "not json", /not valid JSON/]]) {
    const broken = await launchMain();
    writeFixture(path.join(broken.world.userData, "touch-id-preference.json"), value, mode);
    await assert.rejects(broken.invoke("octopus:touch-id-status", broken.windows()[0]), error);
  }
  const linked = await launchMain();
  writeFixture(path.join(linked.world.root, "elsewhere.json"), { version: 1, prompted: true });
  fs.symlinkSync(path.join(linked.world.root, "elsewhere.json"), path.join(linked.world.userData, "touch-id-preference.json"));
  await assert.rejects(linked.invoke("octopus:touch-id-status", linked.windows()[0]), /not a valid regular file/);

  const main = await launchMain();
  const [primary] = main.windows();
  assert.deepEqual(await main.invoke("octopus:touch-id-status", primary), { available: true, enrolled: false, prompted: false });
  const token = await main.unlock(primary);
  await assert.rejects(main.invoke("octopus:touch-id-set-enabled", primary, token, "yes"), /explicit enabled state/);
  assert.deepEqual(await main.invoke("octopus:touch-id-set-enabled", primary, token, false), { available: true, enrolled: false, prompted: true });
  assert.equal(fs.statSync(path.join(main.world.userData, "touch-id-preference.json")).mode & 0o777, 0o600);
  assert.equal(main.eventsOf("touch-id").length, 0);
  assert.deepEqual(await main.invoke("octopus:touch-id-set-enabled", primary, token, true), { available: true, enrolled: true, prompted: true });
  assert.deepEqual(main.eventsOf("touch-id"), [["touch-id", "Enable Touch ID to unlock Octopus"]]);
  const sealedReads = main.eventsOf("safe-storage").length;
  assert.deepEqual(await main.invoke("octopus:touch-id-status", primary), { available: true, enrolled: true, prompted: true });
  assert.equal(main.eventsOf("safe-storage").length, sealedReads, "status never opens the sealed verifier");
  await main.invoke("octopus:access-lock", primary, token);
  const unlocked = await main.invoke("octopus:touch-id-unlock", primary);
  assert.deepEqual(main.eventsOf("touch-id").at(-1), ["touch-id", "Unlock Octopus"]);
  assert.ok(main.eventsOf("safe-storage").length > sealedReads);
  assert.equal((await main.invoke("octopus:transport-defaults", primary, unlocked.token)).octopusHome, main.world.home);
  assert.equal((await main.invoke("octopus:access-lock", primary, unlocked.token)).authenticated, false, "the Touch ID session belongs to the window that unlocked");
  const enrollmentFile = path.join(main.world.userData, "touch-id-access.json");
  const enrollment = JSON.parse(fs.readFileSync(enrollmentFile, "utf8"));
  writeFixture(enrollmentFile, { ...enrollment, sealedVerifier: Buffer.from("tampered").toString("base64") });
  await assert.rejects(main.invoke("octopus:touch-id-unlock", primary), /could not be verified/);
  writeFixture(enrollmentFile, enrollment);
  main.world.sealKey = 2;
  const rotated = await main.invoke("octopus:touch-id-unlock", primary);
  const resealed = JSON.parse(fs.readFileSync(enrollmentFile, "utf8"));
  assert.equal(resealed.credentialFingerprint, enrollment.credentialFingerprint);
  assert.match(Buffer.from(resealed.sealedVerifier, "base64").toString(), /^sealed:2:[a-f0-9]{64}$/, "a verifier the OS asks to re-encrypt is sealed again under the current key");
  await main.invoke("octopus:access-lock", primary, rotated.token);
  main.world.touchIdRefused = true;
  await assert.rejects(main.invoke("octopus:touch-id-unlock", primary), /cancelled/);
  const again = await main.unlock(primary);
  assert.deepEqual(await main.invoke("octopus:touch-id-set-enabled", primary, again, false), { available: true, enrolled: false, prompted: true });
  await assert.rejects(main.invoke("octopus:touch-id-set-enabled", primary, again, true), /cancelled/);
  assert.equal(fs.existsSync(enrollmentFile), false, "declining clears the enrollment and a refused prompt writes none");
});

test("a client extension action runs with the Home, the Codex home and the verified installed extensions only", async () => {
  const main = await launchMain();
  const [primary] = main.windows();
  const token = await main.unlock(primary);
  const request = { actionId: "repair", extensionId: "fixture.extension", incident: { id: "incident-1", interfaceId: "world_provider_codex" } };
  const result = await main.invoke("octopus:client-extension-action", primary, token, request);
  assert.equal(result.ok, true);
  assert.deepEqual(main.eventsOf("extension-action"), [["extension-action", { octopusHome: main.world.home, codexHome: main.world.codexHome, installedExtensionIds: ["fixture.extension"] }, request]]);
  await main.invoke("octopus:quick-task-open", primary, token);
  await assert.rejects(main.invoke("octopus:client-extension-action", main.windows().at(-1), token, request), /full client window/);
});

function chatClient(world) {
  return {
    submitOperatorTurn: async (deps, request) => {
      world.events.push(["submit-operator-turn", request]);
      await deps.readArtifactPayload({ artifactId: "artifact-1", label: "operator.message" });
      return { chatInterfaceId: "world_operator_chat_home", runId: "run-1", label: "operator.message", messageId: request.messageId,
        attachmentCount: 0, contentHash: "hash-1", messageRecovered: false, messageVerdict: { admitted: { seq: 4 } } };
    },
    submitClientOperatorMessageArtifact: async () => world.events.push(["message-artifact"]),
    submitOperatorTurnControl: async (deps, request) => {
      world.events.push(["turn-control", request]);
      return deps.handInArtifact({ interfaceId: request.interfaceId, label: "operator.control", endpoint: "unix:///missing/socket" });
    },
    readOperatorChatArtifacts: async (deps, request) => {
      await deps.readArtifactPayload({ artifactId: "a", label: "turn.stream" });
      await deps.readArtifactPayload({ artifactId: "b", label: "turn.message" });
      await deps.readArtifactPayload({ artifactId: "c", label: "turn.stream", projection: { kind: "tail" } });
      return world.chatBatch(request);
    },
    assertGenericOperatorChatArtifactAllowed: async (request) => {
      world.events.push(["chat-artifact-check", request.interfaceId]);
      if (request.label === "forbidden") throw new Error("operator chat refuses this artifact");
    },
  };
}

test("chat turns, steering, turn control and artifact reads use the verified chat client against the Home ledger", async () => {
  const main = await launchMain();
  main.world.chatClient = chatClient(main.world);
  main.world.chatBatch = () => ({ artifacts: [{ source: "movement", from_interface_id: "world_provider_codex", from_interface_role: "provider", movement_seq: 1, recorded_at_unix_ms: 2, artifact_id: "a", content_hash: "h", checkpoint_id: "c" }], cursor: { offset: 0, seq: 1 } });
  const [primary] = main.windows();
  const token = await main.unlock(primary);
  await main.invoke("octopus:projection-read", primary, token, { method: "projection.operator.os.scope" });
  const blobs = path.join(main.world.home, "ledger", "blobs");
  main.world.events.length = 0;
  const turn = await main.invoke("octopus:submit-chat-turn", primary, token, { runId: "run-1", messageId: "m-1", text: "hello" });
  assert.equal(turn.ok, true);
  assert.equal(turn.value.runId, "run-1");
  const [loader] = main.world.chatLoaderOptions;
  assert.equal(main.world.chatLoaderOptions.length, 1);
  assert.equal(loader.clientPath(), path.join(main.world.home, "registry", "interface", "world_operator_chat", "client.cjs"));
  assert.equal(loader.packageRoots().activeRegistryRoot, path.join(main.world.home, "registry"));
  assert.equal(loader.packageRoots().stateRoot, path.join(main.world.home, "client", "package-state"));
  assert.deepEqual(names(main, ["recover-workspace", "chat-client-load", "submit-operator-turn", "read-payload", "projection-invalidate"]),
    ["chat-client-load", "submit-operator-turn", "read-payload"], "a submitted turn leaves recovery to its transaction owner and never invalidates the live projection itself");
  assert.equal(main.eventsOf("read-payload")[0][1].blobsRoot, blobs);

  main.world.events.length = 0;
  const steered = await main.invoke("octopus:submit-chat-steer", primary, token, { runId: "run-1", messageId: "m-2", text: "steer" });
  assert.equal(steered.ok, true);
  assert.deepEqual(steered.value, {
    interfaceId: "world_operator_chat_home", runId: "run-1", label: "operator.message", messageId: "m-2", attachmentCount: 0,
    contentHash: "hash-1", messageRecovered: false, verdict: { admitted: { seq: 4 } },
  });
  assert.deepEqual(names(main, ["submit-operator-turn", "message-artifact"]), ["submit-operator-turn"]);
  assert.equal(main.eventsOf("read-payload")[0][1].blobsRoot, blobs);

  main.world.storageError = Object.assign(new Error("Disk full. Your draft is retained."), { code: "home_storage_blocked", deliveryState: "not_sent" });
  main.world.events.length = 0;
  for (const channel of ["octopus:submit-chat-turn", "octopus:submit-chat-steer"]) {
    const refused = await main.invoke(channel, primary, token, { runId: "run-1", text: "Keep this draft" });
    assert.equal(refused.ok, false);
    assert.equal(refused.error.code, "home_storage_blocked");
    assert.equal(refused.error.deliveryState, "not_sent");
  }
  assert.equal(main.eventsOf("submit-operator-turn").length, 0);
  main.world.storageError = null;

  main.world.events.length = 0;
  const control = await main.invoke("octopus:submit-operator-turn-control", primary, token, { interfaceId: "world_operator_chat_home", runId: "run-1", action: "pause", controlId: "control-1" });
  assert.deepEqual(main.eventsOf("turn-control"), [["turn-control", { interfaceId: "world_operator_chat_home", runId: "run-1", action: "pause", controlId: "control-1" }]]);
  assert.equal(control.deliveryError.stage, "not-sent");
  assert.deepEqual(names(main, ["recover-workspace", "projection-read"]), [], "turn control neither recovers the workspace nor reads the projection");

  main.world.events.length = 0;
  assert.deepEqual(await main.invoke("octopus:operator-chat-artifacts-read", primary, token, { runId: "run-1" }), main.world.chatBatch());
  assert.deepEqual(main.eventsOf("read-payload").map(([, input]) => [input.artifactId, input.blobsRoot, input.maxPayloadBytes]),
    [["a", blobs, 256 * 1024 * 1024], ["b", blobs, undefined]]);
  assert.deepEqual(main.eventsOf("read-projection").map(([, input]) => [input.artifactId, input.blobsRoot]), [["c", blobs]]);
  main.world.chatBatch = () => ({ artifacts: [{ from_interface_id: "world_provider_codex", from_interface_role: "" }], cursor: { offset: 0, seq: null } });
  await assert.rejects(main.invoke("octopus:operator-chat-artifacts-read", primary, token, { runId: "run-1" }), (error) => /from_interface_role/.test(error.message));
});

test("a client interface artifact asks the chat client only when it targets a chat interface", async () => {
  const main = await launchMain();
  main.world.chatClient = chatClient(main.world);
  const [primary] = main.windows();
  const token = await main.unlock(primary);
  main.world.events.length = 0;
  await main.invoke("octopus:submit-interface-artifact", primary, token, { interfaceId: "world_telegram", label: "note" });
  assert.deepEqual(names(main, ["chat-client-load", "chat-artifact-check", "artifact-submitted"]), ["artifact-submitted"]);
  main.world.events.length = 0;
  await main.invoke("octopus:submit-interface-artifact", primary, token, { interfaceId: "world_operator_chat_home", label: "note" });
  assert.deepEqual(names(main, ["chat-client-load", "chat-artifact-check", "artifact-submitted"]), ["chat-client-load", "chat-artifact-check", "artifact-submitted"]);
  main.world.events.length = 0;
  await assert.rejects(main.invoke("octopus:submit-interface-artifact", primary, token, { interfaceId: "world_operator_chat_home", label: "forbidden" }), /refuses this artifact/);
  assert.deepEqual(names(main, ["artifact-submitted"]), []);
});

test("the renderer's transport declaration types the client window and pane transfer calls exactly", () => {
  const ts = require("typescript");
  const parsed = ts.parseJsonConfigFileContent(ts.readConfigFile(path.join(appRoot, "tsconfig.json"), ts.sys.readFile).config, ts.sys, appRoot);
  const fixture = path.join(appRoot, "src", "clientWindowTransport.contract.ts");
  const text = `import type { ClientPaneDragPayload, ClientPaneTransferAcknowledgementRequest, ClientPaneTransferBeginRequest, ClientPaneTransferCompleted,
  ClientPaneTransferRequest, ClientWindowBootstrap, ClientWindowOpenOutcome, ClientWindowOpenRequest, ClientWindowReadyRequest } from "./shell/clientWindowModel";
type Transport = NonNullable<Window["octopusTransport"]>;
type Exact<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Expected = {
  clientWindowBootstrap: () => ClientWindowBootstrap | null;
  openClientWindow: (request?: ClientWindowOpenRequest) => Promise<ClientWindowOpenOutcome>;
  clientWindowReady: (request: ClientWindowReadyRequest) => Promise<ClientWindowOpenOutcome>;
  beginClientPaneTransfer: (request: ClientPaneTransferBeginRequest) => ClientPaneDragPayload;
  acknowledgeClientPaneTransfer: (request: ClientPaneTransferAcknowledgementRequest) => { released: boolean; transferId: string };
  pendingClientPaneTransfers: () => Promise<ClientPaneTransferCompleted[]>;
  pendingClientPaneDestinationTransfers: () => Promise<(ClientPaneTransferCompleted & { committed: boolean })[]>;
  resumeClientPaneTransfer: (request: ClientPaneTransferRequest) => Promise<ClientPaneTransferCompleted>;
  finalizeClientPaneTransfer: (request: ClientPaneTransferRequest) => Promise<{ finalized: true; transferId: string }>;
  onClientPaneTransferCompleted: (listener: (completion: ClientPaneTransferCompleted) => void) => () => void;
};
export const contract: { [K in keyof Expected]: Exact<Transport[K], Expected[K]> } = {
  clientWindowBootstrap: true, openClientWindow: true, clientWindowReady: true, beginClientPaneTransfer: true, acknowledgeClientPaneTransfer: true,
  pendingClientPaneTransfers: true, pendingClientPaneDestinationTransfers: true, resumeClientPaneTransfer: true, finalizeClientPaneTransfer: true,
  onClientPaneTransferCompleted: true,
};
export const outcome: Exact<ClientWindowOpenOutcome, { opened: true; windowId: string }> = true;
`;
  const host = ts.createCompilerHost(parsed.options);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (name, ...rest) => name === fixture ? ts.createSourceFile(name, text, ts.ScriptTarget.ES2020, true) : getSourceFile(name, ...rest);
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (name) => name === fixture || fileExists(name);
  const program = ts.createProgram([path.join(appRoot, "src/electron.d.ts"), fixture], parsed.options, host);
  const diagnostics = ts.getPreEmitDiagnostics(program, program.getSourceFile(fixture)).map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
  assert.deepEqual(diagnostics, []);
});


test("media permissions use the unlocked client frame and the platform's own prompt and settings", async () => {
  for (const platform of ["win32", "darwin"]) {
    const main = await launchMain({ platform });
    const [win] = main.windows();
    const contents = win.webContents;
    contents.mainFrame.url = require("node:url").pathToFileURL(win.loads[0][1]).href;
    const details = { isMainFrame: true, requestingUrl: contents.mainFrame.url };
    const check = () => main.world.mediaCheck(contents, "media", "file://", details);
    assert.equal(check(), false);
    const token = await main.unlock(win);
    const invoke = (channel, ...args) => main.invoke("octopus:" + channel, win, token, ...args);
    assert.equal(check(), true);
    main.world.mediaRequest(contents, "media", result => assert.equal(result, false), { ...details, isMainFrame: false });
    const prompted = [];
    main.electron.module.systemPreferences.askForMediaAccess = async device => { prompted.push(device); return true; };
    main.world.mediaAccess = { microphone: "not-determined", camera: "denied" };
    assert.equal((await invoke("microphone-access-status")).granted, false);
    assert.equal((await invoke("request-camera-access")).granted, false);
    assert.deepEqual(prompted, []);
    assert.equal((await invoke("request-microphone-access")).granted, platform === "darwin");
    assert.deepEqual(prompted, platform === "darwin" ? ["microphone"] : []);
    assert.deepEqual(main.eventsOf("external"), []);
    await invoke("system-settings", "microphone");
    assert.equal(main.eventsOf("external").at(-1)[1], platform === "darwin"
      ? "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone" : "ms-settings:privacy-microphone");
    await assert.rejects(invoke("system-settings", "ms-settings:other"), /Unknown/);
    if (platform === "win32") {
      await invoke("system-settings", "sound");
      assert.equal(main.eventsOf("external").at(-1)[1], "ms-settings:sound");
    }
    await invoke("quick-task-open");
    const quick = main.windows().at(-1);
    quick.webContents.mainFrame.url = contents.mainFrame.url + "?window=quick-task";
    main.world.mediaAccess.microphone = "granted";
    assert.equal((await main.invoke("octopus:request-microphone-access", quick, token)).granted, true);
    assert.equal(main.world.mediaCheck(quick.webContents, "media", "file://", { ...details, mediaType: "audio" }), true);
    assert.equal(main.world.mediaCheck(quick.webContents, "media", "file://", { ...details, mediaType: "video" }), false);
    quick.destroy();
    contents.mainFrame.url = "file:///other.html";
    assert.equal(check(), false);
    await assert.rejects(invoke("request-microphone-access"), /unlocked/);
    await assert.rejects(invoke("system-settings", "camera"), /unlocked/);
    win.destroy();
  }
});

test("Windows shell keeps caption controls, taskbar and menus with their client window", async () => {
  const main = await launchMain({ platform: "win32", files: {
    "window-state.json": { bounds: { x: -1850, y: -920, width: 1540, height: 1120 } },
  } });
  const [primary] = main.windows();
  const { webContents: content } = primary;
  content.mainFrame.url = require("node:url").pathToFileURL(primary.loads[0][1]).href;
  primary.show();
  primary.focus();
  assert.equal(main.world.appId, "com.octopus.os");
  assert.equal(main.world.menu, null);
  assert.deepEqual(primary.getBounds(), { x: 0, y: 0, width: 1440, height: 900 });
  assert.equal(primary.options.backgroundMaterial, "mica");
  assert.equal(primary.options.titleBarOverlay.height, 36);
  const state = () => main.invoke("octopus:window-state", primary);
  assert.equal((await state()).windowsTitlebarOverlay, true);
  assert.equal((await state()).customWindowControls, false);
  assert.equal((await state()).nativeControlInset, 0);
  const input = (code, extra) => content.emit("before-input-event", { preventDefault() {} }, { type: "keyDown", code, ...extra });
  input("Equal", { control: true });
  input("Equal", { control: true, type: "keyUp" });
  const overlay = () => primary.calls.filter(([method]) => method === "setTitleBarOverlay").at(-1)[1];
  assert.equal(overlay().height, 40);
  const theme = main.electron.module.nativeTheme;
  theme.inForcedColorsMode = true;
  theme.emit("updated");
  assert.equal(overlay().symbolColor, "#ffff00");
  assert.equal((await state()).opaqueSurface, true);
  theme.inForcedColorsMode = false;
  theme.prefersReducedTransparency = true;
  theme.emit("updated");
  assert.equal((await state()).opaqueSurface, true);
  theme.prefersReducedTransparency = false;
  theme.emit("updated");
  assert.equal((await state()).opaqueSurface, false);
  input("AltRight", { control: true, alt: true });
  input("AltRight", { type: "keyUp" });
  input("AltLeft", { alt: true });
  input("ArrowLeft", { alt: true });
  input("AltLeft", { type: "keyUp" });
  const activations = () => content.sentOn("octopus:windows-menu-activate");
  assert.deepEqual(activations(), []);
  input("F10");
  input("AltLeft", { alt: true });
  input("KeyV", { alt: true });
  input("AltLeft", { type: "keyUp" });
  assert.deepEqual(activations(), [[null], ["View"]]);
  const snapshot = () => main.invoke("octopus:windows-menu-snapshot", primary);
  const choose = (menu, item, win = primary) => main.invoke("octopus:windows-menu-finish", win, menu.id, item.command);
  const task = menu => menu.groups.File.find(item => item.label === "New Task");
  const locked = await snapshot();
  assert.deepEqual(Object.keys(locked.groups), ["File", "Edit", "View", "Help"]);
  assert.equal(task(locked).enabled, false);
  await assert.rejects(choose(locked, task(locked)), /unavailable/);
  const token = await main.unlock(primary);
  main.world.mediaAccess = { camera: "denied", microphone: "restricted" };
  assert.deepEqual(await main.invoke("octopus:camera-access-status", primary, token), { granted: false, status: "denied" });
  assert.deepEqual(await main.invoke("octopus:request-microphone-access", primary, token), { granted: false, status: "restricted" });
  main.world.mediaAccess.microphone = "granted";
  assert.deepEqual(await main.invoke("octopus:microphone-access-status", primary, token), { granted: true, status: "granted" });
  await main.invoke("octopus:native-command-shortcuts", primary, token, { new_chat: ["Mod+KeyN"], next_surface: ["Mod+PageDown"] });
  const menu = await snapshot();
  assert.equal(task(menu).accelerator, "CommandOrControl+N");
  assert.equal(menu.groups.View.find(item => item.label === "Next Surface").accelerator, "CommandOrControl+PageDown");
  assert.equal(menu.groups.View.find(item => item.label === "Main Window").checked, true);
  await choose(menu, task(menu));
  await assert.rejects(choose(menu, task(menu)), /changed/);
  assert.deepEqual(content.sentOn("octopus:native-client-command"), [["new_chat"]]);
  const copy = await snapshot();
  let copies = 0;
  content.copy = () => { copies++; };
  await choose(copy, copy.groups.Edit.find(item => item.label === "Copy"));
  assert.equal(copies, 1);
  const pendingMenu = await snapshot();
  main.sendSync("octopus:history-navigation-state", primary, { canNavigateBack: true });
  primary.emit("app-command", { preventDefault() {} }, "browser-backward");
  assert.equal(content.sentOn("octopus:navigate-back").length, 1);
  await main.invoke("octopus:windows-unread-count", primary, token, 3);
  assert.match(main.world.tray.tooltip, /3 unread/);
  const notify = () => main.invoke("octopus:windows-notification", primary, token, { title: "Ready", body: "", silent: true });
  primary.minimized = true;
  const firstClick = notify();
  await settle();
  main.world.toast.emit("click");
  assert.equal(await firstClick, true);
  assert.equal(primary.minimized, false);
  const pendingClick = notify();
  await settle();
  main.emitApp("second-instance", {}, ["Octopus.exe", "--octopus-new-window"]);
  await until(() => main.windows().length === 2, "Jump List opened a peer");
  const peer = main.windows()[1];
  peer.webContents.mainFrame.url = content.mainFrame.url;
  assert.equal(main.sendSync("octopus:access-inherit", peer, claimOf(peer)), token);
  await assert.rejects(main.invoke("octopus:windows-unread-count", peer, token, 42), /unlocked primary/);
  await assert.rejects(choose(pendingMenu, task(pendingMenu), peer), /changed/);
  await main.invoke("octopus:access-lock", primary, token);
  main.world.toast.emit("click");
  assert.equal(await pendingClick, false);
  assert.equal(main.world.tray.tooltip, "Octopus");
  assert.equal(primary.calls.filter(([method]) => method === "setOverlayIcon").at(-1)[1], null);
  primary.focus();
  await assert.rejects(choose(pendingMenu, task(pendingMenu)), /unavailable|changed/);
  assert.deepEqual(content.sentOn("octopus:native-client-command"), [["new_chat"]]);
  main.emitApp("will-quit");
  assert.equal(main.world.tray.destroyed, true);
});

test("Windows keeps a restored caption on the same display when its scale and position change", () => {
  const { placeOnDisplay, windowFrame } = require("../electron/windowsShell.cjs");
  const original = { displayId: 2, workArea: { x: 1440, y: 0, width: 2400, height: 1200 },
    bounds: { x: 2640, y: 300, width: 1200, height: 900 } };
  const primary = { id: 1, workArea: { x: 0, y: 0, width: 1366, height: 720 } };
  const left = { id: 2, workArea: { x: -1600, y: -80, width: 1600, height: 960 } };
  const restored = placeOnDisplay(original, [primary, left], primary, { width: 480, height: 600 });
  assert.deepEqual(restored.bounds, { x: -1200, y: -20, width: 1200, height: 900 });
  const ten = windowFrame({ release: "10.0.19045", nativeTheme: {}, translucent: true, zoom: 1, overlay: true });
  assert.equal(ten.backgroundMaterial, undefined);
  assert.notEqual(ten.backgroundColor, "#00000000");
});

test("Windows restores a primary from the tray, second launch or New Window after only a peer remains", async () => {
  const main = await launchMain({ platform: "win32" });
  const [primary] = main.windows();
  const token = await main.unlock(primary);
  const { peer } = await openPeer(main, primary, token);
  primary.close();
  for (const open of [
    () => main.world.tray.emit("click"),
    () => main.emitApp("second-instance", {}, ["Octopus.exe"]),
    () => peer.webContents.emit("before-input-event", { preventDefault() {} }, { type: "keyDown", control: true, shift: true, code: "KeyN" }),
  ]) {
    peer.focus();
    open();
    await until(() => main.windows().length === 2, "restored primary");
    const restored = main.windows().at(-1);
    assert.equal(main.sendSync("octopus:client-window-bootstrap", restored).primary, true);
    assert.equal(main.sendSync("octopus:access-inherit", restored, claimOf(restored)), token);
    assert.ok(restored.options.webPreferences.additionalArguments.includes("--octopus-windows-notifications"));
    restored.close();
  }
});

test("sleep prevention and native browser views follow the current client document and access owner", async () => {
  const main = await launchMain({ platform: "win32" });
  const [win] = main.windows();
  const sender = win.webContents, electron = main.electron.module;
  const token = await main.unlock(win);
  sender.mainFrame.url = require("node:url").pathToFileURL(win.loads[0][1]).href;
  const blockers = new Set(), views = new Set();
  let next = 0;
  electron.powerSaveBlocker.start = () => { blockers.add(++next); return next; };
  electron.powerSaveBlocker.stop = id => blockers.delete(id);
  electron.powerSaveBlocker.isStarted = id => blockers.has(id);
  electron.session.fromPartition = () => ({ setPermissionRequestHandler() {}, setPermissionCheckHandler() {} });
  win.contentView = { addChildView: view => views.add(view), removeChildView: view => views.delete(view) };
  sender.focus = () => win.focus();
  electron.WebContentsView = class {
    webContents = Object.assign(new EventEmitter(), {
      getURL: () => "https://example.test/", getTitle: () => "Tab", isLoading: () => false, isFocused: () => true,
      isDestroyed() { return this.closed === true; }, close() { this.closed = true; },
      navigationHistory: { canGoBack: () => false, canGoForward: () => false },
      setWindowOpenHandler(handler) { this.popup = handler; }, loadURL: async () => {},
    });
    setBounds() {}
    setVisible(value) { this.visible = value; }
    getVisible() { return this.visible; }
  };
  const awake = (owner, enabled) => main.invoke("octopus:power-save-blocker", win, owner, enabled);
  const browser = request => main.invoke("octopus:client-browser", win, token, request);
  await main.invoke("octopus:native-command-shortcuts", win, token, { focus_browser_address: ["Mod+KeyL"] });
  for (const end of ["navigation", "crash", "switch"]) {
    await awake(token, true); await awake(token, true);
    const { id } = await browser({ action: "open", url: "https://example.test/" });
    const contents = [...views][0].webContents;
    const key = (code, modifiers = {}) => {
      let handled = false;
      contents.emit("before-input-event", { preventDefault() { handled = true; } }, { type: "keyDown", code, ...modifiers });
      return handled;
    };
    assert.equal(key("KeyW", { control: true }), false);
    await browser({ action: "layout", id, visible: true, bounds: { x: 50, y: 100, width: 200, height: 200 } });
    if (end === "navigation") {
      assert.equal(key("KeyL", { control: true, alt: true }), false);
      assert.equal(key("KeyW", { control: true, isComposing: true }), false);
      assert.equal(key("KeyL", { control: true }), true);
      assert.equal(key("Tab", { control: true, shift: true }), true);
      assert.equal(key("F6"), true);
      assert.equal(key("KeyW", { control: true }), true);
      assert.deepEqual(sender.sentOn("octopus:client-browser-shortcut"), ["focus_browser_address", "previous-tab", "focus-next-pane", "close-tab"].map(action => [{ id, action }]));
      sender.emit("did-start-navigation", {}, "#same", true, true);
      assert.equal(views.size, 1); assert.equal(blockers.size, 1);
      sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
      sender.emit("did-navigate");
    } else if (end === "crash") sender.emit("render-process-gone", {}, { reason: "crashed", exitCode: 1 });
    else {
      const switched = await main.invoke("octopus:access-switch-profile", win, token, { profile: "lab" });
      assert.equal(blockers.size, 0);
      await awake(switched.token, true);
      await awake(token, false);
      assert.equal(blockers.size, 1);
      await main.invoke("octopus:access-lock", win, switched.token);
    }
    assert.equal(blockers.size, 0); assert.equal(views.size, 0);
    assert.equal(contents.closed, true); assert.equal(contents.listenerCount("before-input-event"), 0);
  }
});

test("macOS client startup disables AppKit persistent state restoration before app readiness", async () => {
  const main = await launchMain({ platform: "darwin", deferReady: true });
  assert.deepEqual(main.world.registeredDefaults, [
    { ApplePersistenceIgnoreState: true, NSQuitAlwaysKeepsWindows: false },
  ]);
  main.releaseReady();
  await until(() => main.windows().length === 1, "primary window did not open after ready");
});
