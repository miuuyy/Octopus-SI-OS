const fs = require("node:fs/promises");
const { moveFile, openPlainFile, windowsSegment } = require("./windowsStorage.cjs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { readClientAgentCatalog } = require("./clientAgentCatalog.cjs");
const { armSetupTriggers, mutateOctopusOsWorkspace, setupScheduleEntries, setupTriggerProof, setupTriggerTaskPlanner } = require("./projection.cjs");
const { expandSetupPath } = require("./setupPaths.cjs");

const SETUP_FILE_MAX_BYTES = 1024 * 1024;
const TEXT_ROWS = ["files", "skills", "artifacts", "triggers"];
const SOURCE_SEGMENT = /^[A-Za-z0-9_.-][A-Za-z0-9 _.-]*$/;

async function readSetupFile(filePath) {
  const source = await readPlainText(filePath, "This setup file", SETUP_FILE_MAX_BYTES);
  let document;
  try {
    document = JSON.parse(source);
  } catch {
    return source;
  }
  if (!document || typeof document !== "object" || Array.isArray(document)) return source;
  const root = await fs.realpath(path.dirname(filePath));
  let remaining = SETUP_FILE_MAX_BYTES - Buffer.byteLength(source);
  let expanded = false;
  for (const field of TEXT_ROWS) {
    if (!Array.isArray(document[field])) continue;
    for (const row of document[field]) {
      if (!row || typeof row !== "object" || row.from === undefined) continue;
      if (row.text !== undefined) throw new Error(`An entry in '${field}' has both 'text' and 'from'.`);
      const text = await readSetupSource(root, row.from, Math.max(remaining, 0));
      remaining -= Buffer.byteLength(text);
      delete row.from;
      row.text = text;
      expanded = true;
    }
  }
  return expanded ? `${JSON.stringify(document, null, 2)}\n` : source;
}

async function readSetupSource(root, relative, limit) {
  const segments = typeof relative === "string" ? relative.split("/") : [];
  if (!segments.length || segments.some((segment) => segment === "." || segment === ".." || !SOURCE_SEGMENT.test(segment)
    || (process.platform === "win32" && !windowsSegment(segment)))) {
    throw new Error(`'${String(relative)}' is not a file beside the setup file.`);
  }
  const file = path.join(root, ...segments);
  if (await fs.realpath(file).catch(() => "") !== file) throw new Error(`'${relative}' is not a file beside the setup file.`);
  return readPlainText(file, `'${relative}'`, limit);
}

async function readPlainText(file, label, limit) {
  const handle = await openPlainFile(file);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(`${label} is not a file.`);
    if (stat.size > limit) throw new Error(`${label} is larger than Octopus accepts.`);
    return new TextDecoder("utf-8", { fatal: true }).decode(await handle.readFile());
  } finally {
    await handle.close();
  }
}

async function createSetupFolders(folders, files, homeDirectory = os.homedir()) {
  for (const folder of folders) await ensureDirectory(homeDirectory, folder);
  for (const file of files) {
    await ensureDirectory(homeDirectory, file.path.slice(0, file.path.lastIndexOf("/")));
    const target = expandSetupPath(file.path, homeDirectory);
    if (await existingKind(target) === "file") continue;
    if (await existingKind(target)) throw new Error(`'${file.path}' exists and is not a file.`);
    const pending = `${target}.${crypto.randomUUID()}.setup`;
    try {
      await fs.writeFile(pending, file.text, { flag: "wx", mode: 0o644 });
      await moveFile(pending, target, false).catch(async (error) => {
        if (error?.code !== "EEXIST" || await existingKind(target) !== "file") throw error;
      });
    } finally {
      await fs.rm(pending, { force: true });
    }
  }
}

async function setupFoldersExist(folders, files, homeDirectory = os.homedir()) {
  for (const folder of folders) if (await existingKind(expandSetupPath(folder, homeDirectory)) !== "directory") return false;
  for (const file of files) if (await existingKind(expandSetupPath(file.path, homeDirectory)) !== "file") return false;
  return true;
}

async function ensureDirectory(homeDirectory, folder) {
  expandSetupPath(folder, homeDirectory);
  let cursor = homeDirectory;
  for (const segment of folder.slice(2).split("/")) {
    cursor = path.join(cursor, segment);
    await fs.mkdir(cursor, { mode: 0o755 }).catch((error) => { if (error?.code !== "EEXIST") throw error; });
    if (await existingKind(cursor) !== "directory") throw new Error(`'${cursor}' exists and is not a plain folder.`);
  }
}

async function existingKind(target) {
  const stat = await fs.lstat(target).catch((error) => {
    if (error?.code === "ENOENT") return null;
    throw error;
  });
  if (!stat) return "";
  if (stat.isSymbolicLink()) return "link";
  return stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "other";
}

function setupRegistryEntries(registryRoot, additions, { libraryArtifactId, artifactId, eeIdFor }) {
  return [
    ...(additions.artifacts ?? []).map((artifact) => ({
      label: `create attached artifact ${artifact.id}`,
      file: path.join(registryRoot, "artifact", artifactId(artifact.id), "artifact.json"),
      document: {
        id: artifactId(artifact.id),
        label: "context.reference",
        description: artifact.description,
        text: artifact.text,
      },
    })),
    ...(additions.skills ?? []).map((skill) => ({
      label: `create skill ${skill.id}`,
      file: path.join(registryRoot, "artifact", libraryArtifactId, "entries", `${skill.id}.json`),
      document: {
        schema_version: 1,
        id: skill.id,
        title: skill.title,
        description: skill.description,
        applicability: skill.applicability,
        state: "active",
        scope: skill.project_keys.length ? { ee_ids: skill.project_keys.map(eeIdFor).sort() } : {},
        selection: {},
        requires: [],
        content: { text: skill.text },
      },
    })),
  ];
}

async function setupRegistryEntriesExist(entries) {
  for (const entry of entries) if (await existingKind(entry.file) !== "file") return false;
  return true;
}

async function publishSetupRegistryEntries(entries, commitClientAuthoring) {
  for (const entry of entries) {
    const content = `${JSON.stringify(entry.document, null, 2)}\n`;
    const current = await fs.readFile(entry.file, "utf8").catch((error) => {
      if (error?.code === "ENOENT") return null;
      throw error;
    });
    if (current === content) continue;
    if (current !== null) throw new Error(`${entry.label}: this Home already has another one with that id.`);
    await commitClientAuthoring({
      label: entry.label,
      writes: [{ file: entry.file, beforeDigest: null, content }],
      removals: [],
      publishBarrierPath: entry.file,
    });
  }
}

function setupAgentOperationId(operationId, agentId) {
  return `agent_${crypto.createHash("sha256").update(`${operationId}\0setup\0${agentId}`).digest("hex").slice(0, 32)}`;
}

function setupAgentRequest({ scope, contexts, operationId, agent, projectEeId, artifactId }) {
  const context = (contexts?.contexts ?? []).find((row) => row.ee_id === projectEeId);
  const source = (context?.workers ?? []).find((row) => row.agent_source_template === true);
  if (!source) throw new Error(`Agent '${agent.name}' has no task source in its project.`);
  return {
    action: "create_agent_template",
    operationId: setupAgentOperationId(operationId, agent.id),
    workspace: {
      rootEeId: scope.root_ee_id,
      homeRunId: scope.home_run_id,
      homeInterfaceId: scope.home_interface_id,
      expectedHomeSidecarDigest: scope.home_sidecar_digest,
      expectedAgentCatalogDigest: scope.agent_catalog_digest,
    },
    projectEeId,
    sourceWorkerInterfaceId: source.id,
    name: agent.name,
    icon: agent.icon,
    providerInterfaceId: agent.model.provider,
    providerModel: agent.model.id,
    reasoningEffort: agent.model.reasoning_effort ?? "",
    ...(agent.model.service_tier ? { serviceTier: agent.model.service_tier } : {}),
    applicationIds: (source.applications ?? []).filter((row) => row.selected_by_default).map((row) => row.id),
    driverNames: (source.drivers ?? []).filter((row) => row.selected_by_default).map((row) => row.name),
    ...(agent.artifact_ids.length ? { contextArtifactBindings: agent.artifact_ids.map((id) => ({ id: artifactId(id) })) } : {}),
  };
}

function setupAgents(catalog, additions, eeIdFor) {
  const agents = catalog?.agents ?? [];
  return (additions.agents ?? []).map((agent) => {
    const projectEeId = eeIdFor(agent.project_key);
    const match = agents.find((row) => row.project_ee_id === projectEeId && row.name === agent.name);
    return { agent, projectEeId, workerInterfaceId: match?.worker_interface ?? "" };
  });
}

function setupTriggerBindings(entry, contexts, rootEeId) {
  const ee = entry.ee_id ?? rootEeId;
  const project = contexts.contexts.find(row => row.ee_id === ee);
  const worker = project?.workers.find(row => row.id === entry.task.worker_interface_id);
  if (!worker) throw new Error(`Cannot resolve the task profile for trigger '${entry.interface_id}'.`);
  const bindings = new Map(worker.context_artifact_bindings.map(binding => [binding.id, binding]));
  const selected = new Set(entry.task.selected_worker_environment_kinds);
  const drivers = worker.drivers.filter(driver => selected.has(driver.name));
  const doors = new Set(drivers.flatMap(driver => driver.door_interfaces));
  const tools = drivers.flatMap(driver => driver.tools);
  return entry.task.context_artifact_bindings.filter(binding => {
    const prelude = bindings.get(binding.id)?.prelude;
    if (!prelude) return true;
    if (!prelude.owners.some(owner => doors.has(owner))) return false;
    if (!prelude.tools.length || prelude.tools.some(role => !role.interface || !role.tool)) {
      throw new Error(`Context artifact '${binding.id}' has no valid declared tool roles.`);
    }
    return prelude.tools.some(role => tools.some(tool => tool.interface === role.interface && tool.tool === role.tool));
  });
}

function createSetupAdditions(options) {
  const { registryRoot, octopusHomeRoot } = options;

  async function compile(plan, pack) {
    const semantics = await import("./setupAdditions.mjs");
    const projects = plan.workspace.request.projects;
    for (const project of projects) {
      if (project.folders !== undefined) semantics.parseSetupFolders(project.folders, `The folders of project '${project.name}'`);
    }
    const additions = semantics.parseSetupAdditions(plan.workspace.additions ?? {}, projects);
    const recipe = pack.workspace_setup?.additions;
    if (Object.keys(additions).length && !recipe) throw new Error(`Application Pack '${pack.id}' does not support setup additions.`);
    return { additions, folders: semantics.setupFolders(additions, projects), recipe, semantics };
  }

  function bind({ additions, recipe, semantics }, plan, pack, receipt) {
    const eeIds = new Map(receipt.project_ee_ids.map((entry) => [entry.key, entry.ee_id]));
    const eeIdFor = (key) => {
      const eeId = eeIds.get(key);
      if (!eeId) throw new Error(`Setup project '${key}' has no receipt.`);
      return eeId;
    };
    const artifactId = semantics.setupArtifactId;
    return {
      eeIdFor,
      artifactId,
      registry: setupRegistryEntries(registryRoot, additions, { libraryArtifactId: recipe?.library_artifact_id, artifactId, eeIdFor }),
      triggers: setupScheduleEntries(pack, additions, {
        eeIdFor,
        interfaceIdFor: semantics.setupTriggerInterfaceId,
        artifactIdFor: artifactId,
        expandPath: (folder) => expandSetupPath(folder),
        projectDefaults: plan.workspace.project_defaults,
      }),
    };
  }

  return {
    async validate(plan, pack) {
      await compile(plan, pack);
    },
    async prepare(plan, pack) {
      const { additions, folders } = await compile(plan, pack);
      await createSetupFolders(folders, additions.files ?? []);
    },
    async proof(plan, pack, receipt) {
      const compiled = await compile(plan, pack);
      const { additions, folders } = compiled;
      const bound = bind(compiled, plan, pack, receipt);
      const files = additions.files ?? [];
      if (!await setupFoldersExist(folders, files) || !await setupRegistryEntriesExist(bound.registry)) return null;
      const catalog = (await readClientAgentCatalog(octopusHomeRoot)).document;
      const agents = setupAgents(catalog, additions, bound.eeIdFor);
      if (agents.some((entry) => !entry.workerInterfaceId)) return null;
      const triggers = await setupTriggerProof(registryRoot, octopusHomeRoot, bound.triggers);
      if (!triggers) return null;
      return [
        ...(folders.length ? [{ id: "folders", evidence: { folders, files: files.map((file) => file.path) } }] : []),
        ...bound.registry.map((entry) => ({ id: `artifact.${entry.document.id}`, evidence: { file: path.relative(registryRoot, entry.file) } })),
        ...agents.map((entry) => ({ id: `agent.${entry.agent.id}`, evidence: { ee_id: entry.projectEeId, worker_interface: entry.workerInterfaceId } })),
        ...triggers.map((trigger) => ({ id: `trigger.${trigger.interface_id}`, evidence: trigger })),
      ];
    },
    async apply(plan, pack, receipt) {
      const compiled = await compile(plan, pack);
      const bound = bind(compiled, plan, pack, receipt);
      await publishSetupRegistryEntries(bound.registry, options.commitClientAuthoring);
      const catalog = (await readClientAgentCatalog(octopusHomeRoot)).document;
      for (const { agent, projectEeId, workerInterfaceId } of setupAgents(catalog, compiled.additions, bound.eeIdFor)) {
        if (workerInterfaceId) continue;
        options.invalidate();
        const scope = await options.readScope();
        const contexts = await options.readContexts();
        await mutateOctopusOsWorkspace(registryRoot, octopusHomeRoot, scope,
          setupAgentRequest({ scope, contexts, operationId: receipt.operation_id, agent, projectEeId, artifactId: bound.artifactId }),
          { commitClientAuthoring: options.commitClientAuthoring, chatContexts: contexts });
      }
      if (bound.triggers.length) {
        options.invalidate();
        const contexts = await options.readContexts();
        for (const entry of bound.triggers) {
          entry.task.context_artifact_bindings = setupTriggerBindings(entry, contexts, receipt.root_ee_id);
        }
      }
      await armSetupTriggers(registryRoot, octopusHomeRoot, bound.triggers, {
        commitClientAuthoring: options.commitClientAuthoring,
        planTriggerTask: setupTriggerTaskPlanner(options.planSurface, {
          eeInstancesRoot: path.join(octopusHomeRoot, "state", "ee_instances"),
          rootEeId: receipt.root_ee_id,
          home: plan.workspace.request.home,
        }),
      });
      options.invalidate();
    },
  };
}

module.exports = { SETUP_FILE_MAX_BYTES, createSetupAdditions, createSetupFolders, readSetupFile, setupTriggerBindings };
