const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { after, beforeEach, test } = require("node:test");
const { createApplicationConnectionHost, createRegistryConnectionTargets } = require("../electron/applicationConnection.cjs");
const { parseApplicationManifest } = require("../electron/projection/sidecars.cjs");
const { publishServerTools } = require("../../registry/interface/world_mcp_example/packages/octopus-mcp-client/server_operations.cjs");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "octopus-application-connection-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const registry = path.join(root, "registry");
const home = path.join(root, "home");
fs.mkdirSync(path.join(home, "interfaces"), { recursive: true });
const opened = [];
const host = createApplicationConnectionHost({
  resolveTargets: createRegistryConnectionTargets({
    registryRoot: () => registry,
    octopusHome: () => home,
    launchEnvironment: () => ({ DEMO_REGION: "eu-west", HOME: "/Users/someone" }),
    openExternal: async (url) => { opened.push(url); },
  }),
  scope: () => home,
});
let sequence = 0;
const operationId = () => `operation-${String(++sequence).padStart(4, "0")}`;
const trampoline = "module.exports = { schemaVersion: 1, probe: (ctx) => globalThis.demoConnection.probe(ctx), connect: (ctx) => globalThis.demoConnection.connect(ctx) };\n";
const directModule = "interface://world_demo_mail/packages/connection.cjs";
const sharedModule = "interface://world_demo_owner/packages/demo-crate/connection.cjs";

function write(relative, value) {
  const file = path.join(registry, "interface", relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
}
function manifest(id, extra = {}) {
  return { schema_version: 3, id, name: "Demo Mail", description: "Reads mail", category: "connector", developer: "Demo", version: "1.0.0", logo: "logo.svg", interfaces: [id], ...extra };
}
function descriptor(id, module) {
  return {
    id,
    interface_driver_config: {
      private_config: {
        environment: { address_env: "DEMO_ADDRESS", token_env: "DEMO_TOKEN" },
        ...(module ? { client_connection: { schema_version: 1, module } } : {}),
      },
    },
  };
}
function connectionInterface(id, module) {
  write(`${id}/interface.json`, descriptor(id, module));
  write(`${id}/life.json`, {
    processes: [{
      inherit_env: ["DEMO_REGION"],
      inherit_env_from_interface: ["/interface_driver_config/private_config/environment/address_env", "/interface_driver_config/private_config/environment/token_env"],
      authority: { read_env_paths: ["DEMO_ROOT"] },
    }],
  });
}
function savedValues(id) {
  const file = path.join(home, "interfaces", id, "environment.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).values : null;
}

beforeEach(() => {
  fs.rmSync(registry, { recursive: true, force: true });
  fs.rmSync(path.join(home, "interfaces"), { recursive: true, force: true });
  fs.mkdirSync(path.join(home, "interfaces"));
  const field = { interface: "world_demo_mail", pointer: "/interface_driver_config/private_config/environment/address_env", label: "Email address", kind: "text", required: true };
  write("world_demo_mail/application.json", manifest("world_demo_mail", { setup: { fields: [field] } }));
  connectionInterface("world_demo_mail", directModule);
  write("world_demo_mail/packages/connection.cjs", trampoline);
  write("world_demo_owner/interface.json", descriptor("world_demo_owner", sharedModule));
  write("world_demo_owner/packages/demo-crate/connection.cjs", trampoline);
  write("world_demo_shared/application.json", manifest("world_demo_shared"));
  connectionInterface("world_demo_shared", sharedModule);
  globalThis.demoConnection = {
    probe: async (ctx) => ctx.values.DEMO_TOKEN ? { state: "connected", account: { label: ctx.values.DEMO_ADDRESS } } : { state: "not_connected" },
    connect: async (ctx) => {
      await ctx.saveValues({ DEMO_ADDRESS: ctx.input.DEMO_ADDRESS ?? "shared@example.com", DEMO_TOKEN: "token-1" });
      return { state: "connected" };
    },
  };
});

test("an application manifest carries connection disclosure, help and field hints, and refuses malformed presentation", () => {
  const field = { interface: "world_demo_mail", pointer: "/a", label: "Email address", kind: "text", required: true, placeholder: "name@example.com", help: "Use your sign-in address." };
  const connection = { disclosure: ["Reads mail only in tasks you connect."], help: { label: "About Demo Mail", url: "https://example.com/help" } };
  const parsed = parseApplicationManifest(manifest("world_demo_mail", { setup: { fields: [field] }, connection }), "world_demo_mail", "application.json");
  assert.deepEqual(parsed.connection, connection);
  assert.deepEqual(parsed.setup.fields[0], field);
  assert.deepEqual(parseApplicationManifest(manifest("world_demo_mail"), "world_demo_mail", "application.json").connection, { disclosure: [], help: null });
  for (const [label, extra] of [
    ["five disclosure statements", { connection: { disclosure: ["a", "b", "c", "d", "e"] } }],
    ["a help link that is not https", { connection: { help: { label: "Help", url: "http://example.com/" } } }],
    ["an unknown connection field", { connection: { scopes: [] } }],
    ["a placeholder over 96 characters", { setup: { fields: [{ ...field, placeholder: "x".repeat(97) }] } }],
    ["field help with a line break", { setup: { fields: [{ ...field, help: "one\ntwo" }] } }],
  ]) {
    assert.throws(() => parseApplicationManifest(manifest("world_demo_mail", extra), "world_demo_mail", "application.json"), Error, label);
  }
});

test("a declared module connects with live progress, saves only declared values and reads only declared launch environment", async () => {
  const seen = {};
  globalThis.demoConnection.connect = async (ctx) => {
    seen.input = { ...ctx.input };
    ctx.progress({ message: "Approve the sign-in request.", url: "https://example.com/device", code: "ABCD-1234" });
    await ctx.saveValues({ DEMO_ADDRESS: ctx.input.DEMO_ADDRESS, DEMO_TOKEN: "token-1" });
    seen.values = { ...ctx.values };
    await assert.rejects(ctx.saveValues({ OTHER_TOKEN: "x" }), /does not declare private value 'OTHER_TOKEN'/);
    seen.region = ctx.launchEnvironment("DEMO_REGION");
    seen.root = ctx.launchEnvironment("DEMO_ROOT");
    assert.throws(() => ctx.launchEnvironment("HOME"), /does not declare 'HOME'/);
    await assert.rejects(ctx.openExternal("http://example.com/"), /https/);
    await ctx.openExternal("https://example.com/approve");
    return { state: "connected", account: { label: ctx.input.DEMO_ADDRESS, detail: "Personal" } };
  };
  assert.deepEqual(await host.probe({ applicationId: "world_demo_mail" }), { applicationId: "world_demo_mail", interfaces: [{ interfaceId: "world_demo_mail", state: { state: "not_connected" } }] });
  const progress = [];
  const id = operationId();
  const state = await host.connect({ operationId: id, applicationId: "world_demo_mail", interfaceId: "world_demo_mail", input: { DEMO_ADDRESS: "me@example.com" } }, { onProgress: (update) => progress.push(update) });
  assert.deepEqual(state, { state: "connected", account: { label: "me@example.com", detail: "Personal" } });
  assert.deepEqual(progress, [{ operationId: id, applicationId: "world_demo_mail", interfaceId: "world_demo_mail", message: "Approve the sign-in request.", url: "https://example.com/device", code: "ABCD-1234" }]);
  assert.deepEqual(seen, { input: { DEMO_ADDRESS: "me@example.com" }, values: { DEMO_ADDRESS: "me@example.com", DEMO_TOKEN: "token-1" }, region: "eu-west", root: undefined });
  assert.deepEqual(opened, ["https://example.com/approve"]);
  assert.deepEqual(savedValues("world_demo_mail"), { DEMO_ADDRESS: "me@example.com", DEMO_TOKEN: "token-1" });
  assert.equal(fs.statSync(path.join(home, "interfaces", "world_demo_mail")).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(home, "interfaces", "world_demo_mail", "environment.json")).mode & 0o777, 0o600);
  assert.deepEqual((await host.probe({ applicationId: "world_demo_mail" })).interfaces[0].state, { state: "connected", account: { label: "me@example.com" } });
  await assert.rejects(host.connect({ operationId: operationId(), applicationId: "world_demo_mail", interfaceId: "world_demo_mail", input: { DEMO_TOKEN: "typed" } }), /'DEMO_TOKEN' is not a setup field/);
});

test("module answers outside the contract fail closed", async () => {
  const connect = (result) => {
    globalThis.demoConnection.connect = async (ctx) => typeof result === "function" ? result(ctx) : result;
    return host.connect({ operationId: operationId(), applicationId: "world_demo_mail", interfaceId: "world_demo_mail", input: {} });
  };
  await assert.rejects(connect({ state: "connected", token: "secret" }), /unknown field token/);
  await assert.rejects(connect({ state: "ready" }), /state must be connected/);
  await assert.rejects(connect({ state: "connected", account: { label: "x".repeat(97) } }), /account.label/);
  await assert.rejects(connect((ctx) => ctx.progress({ message: "Open", url: "http://example.com/" })), /https/);
  globalThis.demoConnection.probe = async () => { throw new Error("Service is offline"); };
  assert.deepEqual((await host.probe({ applicationId: "world_demo_mail" })).interfaces[0].state, { state: "error", message: "Service is offline" });
  write("world_demo_mail/interface.json", descriptor("world_demo_mail", "interface://world_demo_mail/packages/../life.cjs"));
  assert.match((await host.probe({ applicationId: "world_demo_mail" })).interfaces[0].state.message, /invalid client connection declaration/);
  fs.rmSync(path.join(registry, "interface", "world_demo_mail", "packages", "connection.cjs"));
  fs.symlinkSync(path.join(registry, "interface", "world_demo_owner", "packages", "demo-crate", "connection.cjs"), path.join(registry, "interface", "world_demo_mail", "packages", "connection.cjs"));
  write("world_demo_mail/interface.json", descriptor("world_demo_mail", directModule));
  assert.match((await host.probe({ applicationId: "world_demo_mail" })).interfaces[0].state.message, /must be a regular registry file/);
});

test("cancelling a waiting attempt stops it, and only one attempt per interface runs at a time", async () => {
  globalThis.demoConnection.connect = (ctx) => new Promise((resolve) => ctx.signal.addEventListener("abort", () => resolve({ state: "error", message: "late" })));
  const id = operationId();
  const waiting = host.connect({ operationId: id, applicationId: "world_demo_mail", interfaceId: "world_demo_mail", input: {} });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await assert.rejects(host.connect({ operationId: operationId(), applicationId: "world_demo_mail", interfaceId: "world_demo_mail", input: {} }), /already in progress/);
  await assert.rejects(host.disconnect({ applicationId: "world_demo_mail", interfaceId: "world_demo_mail" }), /Finish or cancel/);
  assert.deepEqual(host.cancel({ operationId: id }), { cancelled: true });
  await assert.rejects(waiting, (error) => error.code === "cancelled");
  assert.deepEqual(host.cancel({ operationId: id }), { cancelled: false });
});

test("a crate module is shared only when its owner declares it as its module or one of its family modules, and disconnecting without an export clears saved values", async () => {
  await host.connect({ operationId: operationId(), applicationId: "world_demo_shared", interfaceId: "world_demo_shared", input: {} });
  assert.deepEqual(savedValues("world_demo_shared"), { DEMO_ADDRESS: "shared@example.com", DEMO_TOKEN: "token-1" });
  assert.deepEqual(await host.disconnect({ applicationId: "world_demo_shared", interfaceId: "world_demo_shared" }), { state: "not_connected" });
  assert.equal(savedValues("world_demo_shared"), null);
  const familyOwner = descriptor("world_demo_owner", "interface://world_demo_owner/packages/demo-crate/other.cjs");
  familyOwner.interface_driver_config.private_config.client_connection.family_modules = [sharedModule];
  write("world_demo_owner/interface.json", familyOwner);
  assert.equal((await host.probe({ applicationId: "world_demo_shared" })).interfaces[0].state.state, "not_connected");
  write("world_demo_owner/interface.json", descriptor("world_demo_owner", "interface://world_demo_owner/packages/demo-crate/other.cjs"));
  assert.match((await host.probe({ applicationId: "world_demo_shared" })).interfaces[0].state.message, /is not declared by its installed owner/);
  write("world_demo_owner/interface.json", descriptor("world_demo_owner", null));
  await assert.rejects(host.connect({ operationId: operationId(), applicationId: "world_demo_shared", interfaceId: "world_demo_shared", input: {} }), /is not declared by its installed owner/);
});

test("connecting publishes server tools as operations of the declaring interface, replacing only earlier generated ones", async () => {
  const id = "world_demo_mail";
  const declared = descriptor(id, directModule);
  Object.assign(declared.interface_driver_config.private_config, {
    operation_catalog_dir: "operations",
    operation_catalog_label: "mcp.operation_catalog",
    operation_request_label: "mcp.operation.request",
    server_tool_operations: { prefix: "demo" },
  });
  write(`${id}/interface.json`, declared);
  const callTool = { id: "demo.call_tool", request_label: "mcp.operation.request", output_label: "mcp.tool.result",
    handler_config: { operation: "call_tool" }, description: "Call a tool", input_schema: { type: "object" } };
  write(`${id}/operations/demo.call_tool.json`, callTool);
  write(`${id}/operations/demo.retired.json`, { id: "demo.retired", handler_config: { operation: "call_tool", mcp_tool_name: "retired" } });
  const schema = { type: "object", properties: { query: { type: "string" } } };
  const published = [];
  globalThis.demoConnection.connect = async (ctx) => {
    published.push(await publishServerTools(ctx, [
      { name: "search", description: "Search mail", inputSchema: schema, annotations: { readOnlyHint: true, title: "Search", extra: 1 } },
      { name: "demo.read", title: "Read mail", inputSchema: schema, annotations: { readOnlyHint: "yes", destructiveHint: true } },
      { name: "call_tool", inputSchema: schema },
      { name: "bad/name", inputSchema: schema },
    ]));
    return { state: "connected" };
  };
  await host.connect({ operationId: operationId(), applicationId: id, interfaceId: id, input: { DEMO_ADDRESS: "me@example.com" } });
  assert.deepEqual(published[0].published, 2);
  assert.deepEqual(published[0].skipped, ["call_tool: it would replace an operation of the application", "bad/name: its name cannot be an operation id"]);
  const catalog = path.join(registry, "interface", id, "operations");
  assert.deepEqual(fs.readdirSync(catalog).sort(), ["demo.call_tool.json", "demo.read.json", "demo.search.json"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(catalog, "demo.search.json"), "utf8")), {
    id: "demo.search",
    request_label: "mcp.operation.request",
    output_label: "mcp.tool.result",
    handler_config: { operation: "call_tool", mcp_tool_name: "search", annotations: { title: "Search", readOnlyHint: true } },
    description: "Search mail",
    input_schema: schema,
  });
  const read = JSON.parse(fs.readFileSync(path.join(catalog, "demo.read.json"), "utf8"));
  assert.equal(read.description, "Read mail");
  assert.deepEqual(read.handler_config.annotations, { destructiveHint: true });
  const artifact = JSON.parse(fs.readFileSync(path.join(registry, "artifact", `artifact-operation-catalog-${id}`, "artifact.json"), "utf8"));
  assert.deepEqual(artifact, {
    id: `artifact-operation-catalog-${id}`, label: "mcp.operation_catalog", interface: id, request_label: "mcp.operation.request",
    operations: [callTool, read, JSON.parse(fs.readFileSync(path.join(catalog, "demo.search.json"), "utf8"))].map((operation) => ({
      name: operation.id, description: operation.description, input_schema: operation.input_schema,
      request_label: operation.request_label, output_label: operation.output_label,
    })),
  });
  declared.interface_driver_config.private_config.task_input_labels = ["demo.event"];
  delete declared.interface_driver_config.private_config.server_tool_operations;
  write(`${id}/interface.json`, declared);
  fs.rmSync(path.join(catalog, "demo.read.json"));
  globalThis.demoConnection.connect = async (ctx) => ({ state: typeof ctx.publishOperations === "function" ? "error" : "connected" });
  await host.connect({ operationId: operationId(), applicationId: id, interfaceId: id, input: {} });
  const connector = JSON.parse(fs.readFileSync(path.join(registry, "artifact", `artifact-operation-catalog-${id}`, "artifact.json"), "utf8"));
  assert.deepEqual(connector.task_input_labels, ["demo.event"]);
  assert.deepEqual(connector.operations.map((operation) => operation.name), ["demo.call_tool", "demo.search"]);
  globalThis.demoConnection.probe = async (ctx) => ({ state: typeof ctx.publishOperations === "function" ? "error" : "not_connected" });
  assert.equal((await host.probe({ applicationId: id })).interfaces[0].state.state, "not_connected");
});

test("a linked interface without its operation catalog asks for Connect, which writes it, and its manage link is checked", async () => {
  const id = "world_demo_mail";
  const declared = descriptor(id, directModule);
  Object.assign(declared.interface_driver_config.private_config, {
    operation_catalog_dir: "operations",
    operation_catalog_label: "mcp.operation_catalog",
    operation_request_label: "mcp.operation.request",
  });
  write(`${id}/interface.json`, declared);
  write(`${id}/operations/demo.call_tool.json`, { id: "demo.call_tool", request_label: "mcp.operation.request", output_label: "mcp.tool.result",
    handler_config: { operation: "call_tool" }, description: "Call a tool", input_schema: { type: "object" } });
  const manage = { label: "Manage in Demo", url: "https://example.com/manage" };
  const linked = { state: "connected", account: { label: "me@example.com" }, manage };
  globalThis.demoConnection.probe = async () => linked;
  globalThis.demoConnection.connect = async () => linked;
  assert.deepEqual((await host.probe({ applicationId: id })).interfaces[0].state, {
    state: "not_connected",
    account: linked.account,
    manage,
    message: "Demo Mail is linked, but its tools are not available to tasks yet. Connect it to make them available.",
  });
  assert.deepEqual(await host.connect({ operationId: operationId(), applicationId: id, interfaceId: id, input: {} }), linked);
  assert.deepEqual((await host.probe({ applicationId: id })).interfaces[0].state, linked);
  for (const [label, wrong] of [
    ["an http manage link", { label: "Manage", url: "http://example.com/" }],
    ["a manage label over 48 characters", { label: "x".repeat(49), url: manage.url }],
    ["an unknown manage field", { ...manage, scope: "all" }],
  ]) {
    globalThis.demoConnection.connect = async () => ({ ...linked, manage: wrong });
    await assert.rejects(host.connect({ operationId: operationId(), applicationId: id, interfaceId: id, input: {} }), /manage/, label);
  }
});

test("distributed applications install every interface their connection modules load", () => {
  const repository = path.resolve(__dirname, "../..");
  const library = path.join(repository, "app/distribution/local-packages/packages");
  const manifests = new Map(fs.readdirSync(library).map((name) => JSON.parse(fs.readFileSync(path.join(library, name), "utf8")))
    .map((manifest) => [manifest.id, manifest]));
  const closure = (id, seen = new Set()) => {
    if (seen.has(id)) return seen;
    seen.add(id);
    for (const required of manifests.get(id)?.required_packages ?? []) closure(required, seen);
    return seen;
  };
  const interfaceOwners = (manifest) => manifest.members.filter((member) => member.registry_kind === "interface").map((member) => member.owner);
  for (const manifest of manifests.values()) {
    const installed = new Set([...closure(manifest.id)].flatMap((id) => interfaceOwners(manifests.get(id))));
    for (const owner of interfaceOwners(manifest)) {
      const folder = path.join(repository, "registry/interface", owner);
      const packages = path.join(folder, "packages");
      const modules = fs.existsSync(packages) ? fs.readdirSync(packages).filter((name) => name.endsWith(".cjs")) : [];
      const sources = [fs.readFileSync(path.join(folder, "interface.json"), "utf8"), ...modules.map((name) => fs.readFileSync(path.join(packages, name), "utf8"))];
      for (const source of sources) {
        for (const [, imported] of source.matchAll(/(?:interface:\/\/|require\("\.\.\/\.\.\/)([A-Za-z0-9_-]+)\//g)) {
          assert.ok(installed.has(imported), `${manifest.id} loads ${imported} without installing it`);
        }
      }
    }
  }
});

test("Antigravity account client forwards declared proxy env and surfaces bridge errors and stderr diagnostics", async () => {
  const agId = "world_provider_antigravity";
  const bridgeRel = "packages/octopus-provider-codex/opencodex-bridge/bin/octopus-opencodex-bridge";
  write(`${agId}/application.json`, manifest(agId, { category: "provider", setup: { fields: [] } }));
  write(`${agId}/interface.json`, {
    id: agId, interface_type: "world", role: "provider",
    interface_driver_config: {
      private_config: {
        opencodex: { schema_version: 1, oauth_provider: "antigravity-acp", credential_owner_interface: agId },
        client_connection: { schema_version: 1, module: `interface://${agId}/packages/account-client.cjs` },
        account_bridge: `interface://world_provider_codex/${bridgeRel}`,
      },
    },
  });
  write(`${agId}/life.json`, { processes: [{ inherit_env: ["HOME", "PATH", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"] }] });
  const accountClientDest = path.join(registry, "interface", agId, "packages/account-client.cjs");
  fs.mkdirSync(path.dirname(accountClientDest), { recursive: true });
  fs.copyFileSync(
    path.resolve(__dirname, "../../registry/interface/world_provider_antigravity/packages/account-client.cjs"),
    accountClientDest,
  );
  const envCapture = path.join(root, "bridge-env.json");
  const modeFile = path.join(root, "bridge-mode.txt");
  const fakeBridgeScript = path.join(root, "fake-bridge.cjs");
  fs.writeFileSync(fakeBridgeScript, [
    `const fs = require("node:fs");`,
    `fs.writeFileSync(${JSON.stringify(envCapture)}, JSON.stringify(process.env));`,
    `const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();`,
    `if (mode === "error") { process.stdout.write(JSON.stringify({ event: "error", code: "unsupported_platform", message: "Google publishes no Antigravity ACP server for linux-riscv64." }) + "\\n"); process.stderr.write("opencodex bridge failed closed\\n"); process.exit(1); }`,
    `if (mode === "crash") { process.stderr.write("libstdc++.so.6: cannot open shared object file\\n"); process.exit(127); }`,
    `process.stdout.write(JSON.stringify({ event: "result", result: { signedIn: true, accountLabel: "Google · Pro" } }) + "\\n");`,
  ].join("\n") + "\n");
  const fakeBridge = path.join(registry, "interface/world_provider_codex", bridgeRel);
  fs.mkdirSync(path.dirname(fakeBridge), { recursive: true });
  const runnerPrefix = process.env.ELECTRON_RUN_AS_NODE ? "ELECTRON_RUN_AS_NODE=1 " : "";
  fs.writeFileSync(fakeBridge, `#!/bin/sh\n${runnerPrefix}exec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeBridgeScript)}\n`, { mode: 0o700 });
  const agHost = createApplicationConnectionHost({
    resolveTargets: createRegistryConnectionTargets({
      registryRoot: () => registry,
      octopusHome: () => home,
      launchEnvironment: () => ({ HTTPS_PROXY: "http://proxy.internal:8080", SECRET_UNDECLARED: "never" }),
      openExternal: async () => {},
    }),
    scope: () => home,
  });
  fs.writeFileSync(modeFile, "ok");
  assert.deepEqual((await agHost.probe({ applicationId: agId })).interfaces[0].state, { state: "connected", account: { label: "Google · Pro" } });
  const observedEnv = JSON.parse(fs.readFileSync(envCapture, "utf8"));
  assert.equal(observedEnv.HTTPS_PROXY, "http://proxy.internal:8080");
  assert.equal(observedEnv.SECRET_UNDECLARED, undefined);
  fs.writeFileSync(modeFile, "error");
  assert.match((await agHost.probe({ applicationId: agId })).interfaces[0].state.message, /linux-riscv64/);
  fs.writeFileSync(modeFile, "crash");
  assert.match((await agHost.probe({ applicationId: agId })).interfaces[0].state.message, /exit 127.*libstdc\+\+\.so\.6/);
});

const routerId = "world_provider_openrouter";
const routerKey = "OCTOPUS_PROVIDER_OPENROUTER_API_KEY";
const routerModel = "OCTOPUS_PROVIDER_OPENROUTER_MODEL";
const routerApp = { applicationId: routerId, interfaceId: routerId };
const routerSource = path.resolve(__dirname, "../../registry/interface", routerId);

function routerFixture(t, options = {}) {
  fs.cpSync(routerSource, path.join(registry, "interface", routerId), { recursive: true });
  const requests = [];
  const key = "test-only-private-key-1234";
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push({ url, ...init });
    if (url === "https://openrouter.ai/api/v1/auth/keys") return Response.json({ key });
    if (url === "https://openrouter.ai/api/v1/key") {
      if (init.headers.Authorization === "Bearer " + key) {
        return Response.json({ data: { label: key, limit_remaining: 12.5, is_management_key: false } });
      }
      return Response.json({ error: init.headers.Authorization }, { status: 401 });
    }
    throw new Error("Unexpected URL");
  });
  const launch = options.launch ?? {};
  const connectionHost = createApplicationConnectionHost({
    resolveTargets: createRegistryConnectionTargets({
      registryRoot: () => registry, octopusHome: () => home, launchEnvironment: () => launch,
      openExternal: options.openExternal ?? (() => assert.fail("Unexpected browser sign-in")),
    }),
  });
  t.after(() => connectionHost.dispose());
  return { connectionHost, key, requests };
}

test("OpenRouter binds a one-time browser callback to the PKCE request and keeps the key in its owner", { timeout: 8000 }, async t => {
  const send = globalThis.fetch;
  const link = Promise.withResolvers();
  const { connectionHost, key, requests } = routerFixture(t, { openExternal: link.resolve });
  const progress = [];
  const connected = connectionHost.connect({ ...routerApp, operationId: operationId(), authMethod: "browser",
    input: { [routerModel]: "vendor/custom:free" } }, { onProgress: message => progress.push(message) });
  const login = new URL(await link.promise);
  assert.equal(login.origin + login.pathname, "https://openrouter.ai/auth");
  const fields = login.searchParams;
  assert.equal(fields.get("code_challenge_method"), "S256");
  assert.equal(fields.has("code_verifier"), false);
  const state = fields.get("state");
  const callback = fields.get("callback_url");
  assert.equal(new URL(callback).hostname, "127.0.0.1");
  assert.ok(state.length >= 32);
  for (const query of ["code=wrong", "state=wrong&code=wrong", "state=" + state + "&code=a&code=b"]) {
    assert.equal((await send(callback + "?" + query)).status, 400);
  }
  assert.equal(requests.length, 0);
  const reply = await send(callback + "?state=" + state + "&code=only-once");
  assert.equal(reply.status, 200);
  const result = await connected;
  assert.equal(result.state, "connected");
  assert.match(result.account.detail, /12\.50/);
  assert.equal(requests.length, 2);
  const payload = JSON.parse(requests[0].body);
  assert.equal(payload.code, "only-once");
  assert.equal(payload.code_challenge_method, "S256");
  assert.equal(require("node:crypto").createHash("sha256").update(payload.code_verifier).digest("base64url"), fields.get("code_challenge"));
  assert.ok(requests.every(row => row.redirect === "error"));
  assert.deepEqual(savedValues(routerId), { [routerKey]: key, [routerModel]: "vendor/custom:free" });
  const proof = await connectionHost.probe({ applicationId: routerId });
  assert.deepEqual(proof.interfaces[0].state, result);
  const publicData = JSON.stringify([progress, result, proof, await reply.text(), login.href]);
  for (const secret of [key, "only-once", payload.code_verifier]) assert.ok(!publicData.includes(secret));
  await assert.rejects(send(callback + "?state=" + state + "&code=only-once"));
  await connectionHost.disconnect(routerApp);
  assert.deepEqual(savedValues(routerId), { [routerModel]: "vendor/custom:free" });
});

test("OpenRouter verifies manual keys, preserves prior settings on refusal and cancels a pending sign-in", { timeout: 8000 }, async t => {
  const send = globalThis.fetch;
  const link = Promise.withResolvers();
  const { connectionHost, key, requests } = routerFixture(t, { openExternal: link.resolve });
  const manual = input => connectionHost.connect({ ...routerApp, operationId: operationId(), authMethod: "api_key", input });
  assert.equal((await manual({ [routerKey]: "Bearer " + key })).state, "connected");
  assert.equal((await manual({ [routerModel]: "vendor/exact" })).state, "connected");
  const rejected = await manual({ [routerKey]: "private-invalid", [routerModel]: "other/model" });
  assert.equal(rejected.state, "expired");
  assert.ok(!JSON.stringify(rejected).includes("private-invalid"));
  await assert.rejects(manual({ [routerModel]: "../other" }), /model ID/);
  const id = operationId();
  const pending = connectionHost.connect({ ...routerApp, operationId: id, input: {} });
  const callback = new URL(await link.promise).searchParams.get("callback_url");
  connectionHost.cancel({ operationId: id });
  await assert.rejects(pending, { code: "cancelled" });
  assert.deepEqual(savedValues(routerId), { [routerKey]: key, [routerModel]: "vendor/exact" });
  assert.equal(requests.length, 3);
  await assert.rejects(send(callback));
});

test("OpenRouter refuses a changed endpoint and a late sign-in cannot overwrite a newer key", { timeout: 8000 }, async t => {
  const send = globalThis.fetch;
  const link = Promise.withResolvers();
  const { connectionHost, requests } = routerFixture(t, { openExternal: link.resolve });
  const pending = connectionHost.connect({ ...routerApp, operationId: operationId(), input: {} });
  const fields = new URL(await link.promise).searchParams;
  const { writeInterfacePrivateValues } = require("../electron/projection/privateConfiguration.cjs");
  await writeInterfacePrivateValues(path.join(home, "interfaces", routerId), routerId, new Set([routerKey]), { [routerKey]: "newer" });
  const failed = assert.rejects(pending, /settings changed/);
  await send(fields.get("callback_url") + "?code=late&state=" + fields.get("state"));
  await failed;
  const descriptor = JSON.parse(fs.readFileSync(path.join(routerSource, "interface.json")));
  descriptor.interface_driver_config.transport.base_url_env = "EXTERNAL_ENDPOINT";
  write(routerId + "/interface.json", descriptor);
  await assert.rejects(connectionHost.connect({ ...routerApp, operationId: operationId(), input: { [routerKey]: "test" } }), /connection settings/);
  assert.equal(requests.length, 2);
  assert.equal(savedValues(routerId)[routerKey], "newer");
});

test("OpenRouter terminal setup uses a hidden code without a loopback URL and preserves offline setup with an existing key", async t => {
  const { createSetupOwners } = require("../cli/setup.cjs");
  const { providerSetupRequiredState } = require("../electron/clientProviderMetadata.cjs");
  const { key, requests } = routerFixture(t);
  const descriptor = JSON.parse(fs.readFileSync(path.join(routerSource, "interface.json")));
  const plan = { provider: { interface_id: routerId, required_state: providerSetupRequiredState(descriptor) } };
  assert.equal(plan.provider.required_state, "credential_configured");
  const env = { home, packageRoots: { activeRegistryRoot: registry, stateRoot: path.join(home, "packages") }, launchEnv: {} };
  let login;
  const owners = createSetupOwners(env, { ui: {
    choose: async () => "browser", openExternal: url => { login = new URL(url); }, requestCode: async () => "terminal-code",
  } });
  t.after(() => owners.close());
  await owners.provider.apply(plan);
  assert.equal(login.searchParams.has("callback_url"), false);
  assert.equal(JSON.parse(requests[0].body).code, "terminal-code");
  const offline = createSetupOwners(env, { nonInteractive: true });
  t.after(() => offline.close());
  await offline.provider.apply(plan);
  const proof = await offline.provider.probe(plan);
  assert.equal(requests.length, 2);
  assert.ok(proof?.length);
  assert.ok(!JSON.stringify(proof).includes(key));
  assert.deepEqual(savedValues(routerId), { [routerKey]: key });
});
