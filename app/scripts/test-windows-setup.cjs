const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { copySnapshot } = require("../electron/localPackages.cjs");
const { localEndpoint, windowsRuntimeEnvironment } = require("../electron/hostPlatform.cjs");
const { configureDesktopEnvironment, readHomeEnvironment, clientProcessEnvironment } = require("../electron/clientEnvironment.cjs");
const { workspaceSetupForHome } = require("../electron/setupPaths.cjs");
const { compileSetupPlan } = require("../cli/setup.cjs");
const { workspaceInitializeRequestDigest } = require("../electron/workspaceSetup.cjs");
const {
  absoluteHostPath, createPrivateDirectory, fileIdentityValue, isIdentityValue, moveFile,
  nativeWindowsStorage, prepareAccountDirectory, preparePublicationLock, syncDirectory, windowsSegment,
} = require("../electron/windowsStorage.cjs");
const { pipeName } = require("../../registry/interface/world_operator_chat/client/windowsHost.cjs");

async function temporary(t) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "Octopus ß 漢字 "));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test("Windows desktop and CLI pin Home before reading .env and share the runtime environment", async t => {
  const home = path.join(await temporary(t), "Home");
  await createPrivateDirectory(home);
  await fs.writeFile(path.join(home, ".env"), [
    "OCTOPUS_HOME=X:\\Other", "Codex_Home=X:\\Unrelated", "Octopus_machine_codex_home=X:\\Elsewhere",
    "OCTOPUS_MACHINE_CODEX_AUTH_FILE=X:\\Other\\auth.json", "OCTOPUS_PUBLICATION_LOCK_FILE=X:\\Other\\lock",
    "OCTOPUS_CLIENT_LAB_SECRET=local", "Path=E:\\ignored",
  ].join("\n"), { mode: 0o600 });
  const inherited = { Path: "C:\\Tools;;C:\\APP\\BIN", octopus_client_admin_secret: "private", CODEX_HOME: "X:\\Personal" };
  const desktop = { ...inherited };
  assert.deepEqual(configureDesktopEnvironment(home, desktop, "win32"), { administratorSecret: "private", labSecret: "local" });
  const cli = readHomeEnvironment(home, inherited, "win32");
  const launch = windowsRuntimeEnvironment({ home, installationRoot: "C:\\App", runtimeBinary: "D:\\Run\\octopus.exe",
    sourceRegistry: "E:\\Registry", userRoot: "C:\\Users\\Alex", inheritedPath: cli.PATH });
  const child = clientProcessEnvironment(launch, cli, "win32");
  assert.deepEqual(child, clientProcessEnvironment(launch, desktop, "win32"));
  assert.equal(child.PATH, "C:\\App\\bin\\python;D:\\Run;C:\\App\\bin;C:\\Tools");
  assert.equal(child.OCTOPUS_HOME, home);
  assert.equal(child.OCTOPUS_PUBLICATION_LOCK_FILE, path.win32.join(home, "state", "publication.lock"));
  assert.equal(child.OCTOPUS_MACHINE_CODEX_AUTH_FILE, path.win32.join(home, "interfaces", "world_provider_codex", "app-server-home", "auth.json"));
  for (const env of [child, desktop]) {
    assert.doesNotMatch(Object.keys(env).join("\n"), /^(CODEX_HOME|OCTOPUS_MACHINE_CODEX_HOME|OCTOPUS_CLIENT_(LAB|ADMIN)_SECRET)$/im);
  }
});

test("Windows setup distinguishes explicit full access from a physical folder on another drive", () => {
  const home = "D:\\Пользователь\\My Home";
  const recipe = { home: { door_host_slots: { files: { workspace_root: "F:\\Work\\Проект", host_filesystem_root: "F:\\" } } } };
  assert.deepEqual(workspaceSetupForHome(recipe, home, "win32"), recipe);
  delete recipe.home.door_host_slots.files.host_filesystem_root;
  assert.deepEqual(workspaceSetupForHome(recipe, home, "win32"), recipe);
  for (const invalid of ["\\", "/project", "D:project", "C:\\bad\\..\\foo", "\\\\server\\share"]) {
    recipe.home.door_host_slots.files.workspace_root = invalid;
    assert.throws(() => workspaceSetupForHome(recipe, home, "win32"), /drive path/);
  }
  assert.throws(() => workspaceSetupForHome(recipe, "\\Home", "win32"), /canonical Home/);
});

for (const id of ["headless", "codex"]) {
  test("The " + id + " recipe preserves its Home access and compiles a first-project plan", () => {
    const library = path.join(__dirname, "../distribution/local-packages");
    const source = require(path.join(library, "packs", id + ".json"));
    const bound = workspaceSetupForHome(source.workspace_setup, "D:\\Рабочая среда", "win32");
    for (const target of [bound.home, ...bound.triggers.map(entry => entry.task)]) {
      if (!target.door_host_slots) continue;
      assert.deepEqual(target.door_host_slots.system_workspace_env, { workspace_root: "D:\\", host_filesystem_root: "/" });
    }
    assert.equal(source.workspace_setup.home.door_host_slots.system_workspace_env.workspace_root, "/");
    const pack = {
      ...source,
      components: source.components.map(row => ({
        ...row, ...require(path.join(library, "packages", row.package_id + ".json")),
      })),
      workspace_setup: process.platform === "win32" ? bound : source.workspace_setup,
    };
    const plan = compileSetupPlan(pack, {
      operationId: randomUUID(), workspaceName: "My Home", workspaceGoal: "Test", projects: [{ name: "Первый проект" }],
      model: bound.home.default_model, reasoningEffort: bound.home.default_reasoning_effort, recommended: [], agentPresets: [],
    });
    const { request, request_digest } = plan.workspace;
    assert.equal(request_digest, workspaceInitializeRequestDigest(request));
    assert.deepEqual(request.home.doorHostSlots, pack.workspace_setup.home.door_host_slots);
    assert.equal(request.projects[0].name, "Первый проект");
    if (process.platform === "win32") {
      const slots = request.home.doorHostSlots.system_workspace_env;
      slots.workspace_root = "/";
      assert.throws(() => workspaceInitializeRequestDigest(request), /absolute path/);
      slots.workspace_root = "D:\\";
      slots.host_filesystem_root = "D:\\";
      assert.notEqual(workspaceInitializeRequestDigest(request), request_digest);
    }
  });
}

test("Operator topology and task projection keep whole-host access separate from working folders", () => {
  const { operatorDoorHostSlots } = require("../../registry/interface/world_operator_chat/client/topologyPlan.cjs");
  const { parseDriverHostSlots } = require("../electron/projection/applicationConfiguration.cjs");
  const { parseOctopusOsAuthoringProfile } = require("../electron/projection/authoringProfiles.cjs");
  const { projectedFilesystemRootSurfaces, workerEnvironmentWorkspace } = require("../electron/projection/registryRows.cjs");
  const descriptor = require("../../registry/worker_environment_kind/filesystem_workspace/worker_environment_kind.json");
  const configure = slots => parseDriverHostSlots(slots, descriptor, "filesystem_workspace");
  const plan = slots => operatorDoorHostSlots({ system_workspace_env: slots });
  const project = slots => parseOctopusOsAuthoringProfile({
    ee_id: "project", worker_choice_interface: "worker", door_host_slots: { system_workspace_env: slots },
  }, "worker", "task").door_host_slots.system_workspace_env;
  const win = process.platform === "win32";
  const folder = win ? "D:\\Мой проект" : "/work/Мой проект";
  for (const host of ["/", win ? "F:\\" : "/limited"]) {
    const expected = { workspace_root: folder, host_filesystem_root: host };
    const selected = project(plan(configure(expected)).system_workspace_env);
    assert.deepEqual(selected, expected);
    const rootBindings = Object.entries(selected);
    assert.equal(workerEnvironmentWorkspace({}, rootBindings), folder);
    const surfaces = projectedFilesystemRootSurfaces({
      rootBindings, lifecycle: "active", formation: { writable_root_slots: Object.keys(selected) },
    });
    assert.deepEqual(surfaces.map(row => row.root), win && host === "/" ? [folder] : [host, folder]);
  }
  const invalid = [{ host_filesystem_root: " / " }, { workspace_root: "relative" }];
  if (win) invalid.push({ workspace_root: "/" }, { host_filesystem_root: "\\" }, { workspace_root: "D:relative" });
  for (const slots of invalid) for (const stage of [configure, plan, project]) assert.throws(() => stage(slots));
});

test("Windows setup preserves local Unicode paths, exact file indices and the operator pipe address", () => {
  const logical = "C:\\Users\\Илья\\My Home\\app-server-control\\a.sock";
  assert.ok(absoluteHostPath(logical, "win32"));
  assert.equal(pipeName(logical), localEndpoint(logical, "win32"));
  assert.equal(pipeName("\\\\?\\" + logical), pipeName(logical));
  assert.notEqual(pipeName(logical), pipeName(logical.replace("И", "и")));
  for (const value of ["C:", "\\file", "\\\\host\\share", "C:\\Home\\..\\bad", "D:\\x:stream", "D:\\AUX.txt"]) {
    assert.equal(absoluteHostPath(value, "win32"), false, value);
  }
  for (const segment of ["CON", "a/b", "a\\b", "COM1.ini", ".", "test.", "a ", "NUL", "bad?"]) assert.ok(!windowsSegment(segment));
  const high = 18446744073709551615n;
  assert.equal(fileIdentityValue(high, "win32"), String(high));
  assert.ok(isIdentityValue(String(high), "win32"));
  for (const value of [10, "00", "-1", "1.5", String(high + 1n)]) assert.ok(!isIdentityValue(value, "win32"));
});

test("Windows package staging copies exact bytes into independent files and rejects a stale source", async t => {
  const root = await temporary(t);
  const source = path.join(root, "binary.exe");
  const body = Buffer.alloc(1024 * 1024 + 47, 0xad);
  await fs.writeFile(source, body);
  const stat = await fs.lstat(source);
  const entry = { path: source, relative_path: "bin/worker.exe", size: body.length, mode: stat.mode & 0o777,
    sha256: createHash("sha256").update(body).digest("hex") };
  const snapshot = { directories: ["", "bin"], files: [entry] };
  const destination = path.join(root, "installed");
  const options = { platform: "win32", collectPreimage: true, syncFiles: true };
  const { preimage } = await copySnapshot(snapshot, destination, undefined, options);
  const copy = path.join(destination, entry.relative_path);
  assert.deepEqual(await fs.readFile(copy), body);
  const installed = await fs.lstat(copy, { bigint: true });
  assert.notEqual(installed.ino, (await fs.lstat(source, { bigint: true })).ino);
  assert.equal(preimage.entries[1].identity.inode, fileIdentityValue(installed.ino));
  assert.deepEqual(preimage.entries.map(row => row.relative_path), ["bin", "bin/worker.exe"]);
  await fs.writeFile(source, Buffer.alloc(body.length, 1));
  await assert.rejects(copySnapshot(snapshot, path.join(root, "changed"), undefined, options), /source changed/);
});

test("Windows private Home, exclusive moves and named pipes use the current user", { skip: process.platform !== "win32" }, async t => {
  const root = await temporary(t);
  const home = path.join(root, "workspace", "Home");
  await createPrivateDirectory(home);
  const native = nativeWindowsStorage();
  native.assertPrivate(home);
  const marker = preparePublicationLock(home);
  assert.equal(preparePublicationLock(home), marker);
  const codex = path.join(home, "interfaces", "world_provider_codex", "app-server-home");
  prepareAccountDirectory(codex);
  const lock = path.join(codex, "auth.lock");
  const created = await fs.lstat(lock, { bigint: true });
  prepareAccountDirectory(codex);
  assert.equal((await fs.lstat(lock, { bigint: true })).ino, created.ino);
  assert.deepEqual(await fs.readdir(codex), ["auth.lock"]);
  await fs.writeFile(lock, "unexpected contents");
  assert.throws(() => prepareAccountDirectory(codex), /integrity/);
  assert.equal(await fs.readFile(lock, "utf8"), "unexpected contents");
  const file = path.join(home, "current"), replacement = path.join(home, "next");
  await fs.writeFile(file, "previous");
  await fs.writeFile(replacement, "new");
  native.assertPrivate(file);
  await assert.rejects(moveFile(replacement, file, false), { code: "EEXIST" });
  assert.equal(await fs.readFile(file, "utf8"), "previous");
  await moveFile(replacement, file);
  await syncDirectory(home);
  assert.equal(await fs.readFile(file, "utf8"), "new");

  const name = localEndpoint(path.join(home, randomUUID() + ".sock"));
  const server = net.createServer(socket => socket.end());
  server.listen(name);
  t.after(() => server.close());
  await once(server, "listening");
  native.secureOwnerPipe(name);
  await new Promise(resolve => setImmediate(resolve));
  const actual = native.pipeIdentity(name);
  assert.match(actual, new RegExp(`^${process.pid}:[0-9]+:[0-9]+$`));
});

test("Windows relaunch keeps each account in its selected Home", { skip: process.platform !== "win32" }, async t => {
  const { resolveClientLaunchSelection, saveClientLaunchSelection } = require("../electron/clientLaunchSelection.cjs");
  const userRoot = await temporary(t);
  const selectionPath = path.join(userRoot, "Octopus", "launch.json");
  const resolve = env => resolveClientLaunchSelection({ userRoot, selectionPath, env });
  const home = path.join(userRoot, "Рабочая среда");
  const selected = resolve({ OCTOPUS_HOME: home, CODEX_HOME: "unrelated" });
  assert.deepEqual(selected, { home, codexHome: path.join(home, "interfaces", "world_provider_codex", "app-server-home") });
  saveClientLaunchSelection(selectionPath, selected);
  assert.deepEqual(resolve({ CODEX_HOME: path.join(userRoot, ".codex") }), selected);
  const other = resolve({ OCTOPUS_HOME: path.join(userRoot, "Other") });
  assert.throws(() => saveClientLaunchSelection(selectionPath, { ...other, codexHome: selected.codexHome }), /selected Home/);
  saveClientLaunchSelection(selectionPath, other);
  assert.deepEqual(resolve({}), other);
});

require("./test-windows-browser.cjs");
