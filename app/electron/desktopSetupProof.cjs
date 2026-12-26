const { createHash } = require("node:crypto");
const path = require("node:path");
const { readLocalPackageCatalog } = require("./localPackages.cjs");
const { workspaceInitializeRequestDigest } = require("./workspaceSetup.cjs");
const { setupTriggerEntries, setupTriggerProof } = require("./projection.cjs");
const { projectDefaultsProof } = require("./setupProjectDefaults.cjs");

function requireClientSetupPack(catalog, plan) {
  const pack = catalog.packs.find((entry) => entry.id === plan.pack.id);
  if (!pack || pack.manifest_digest !== plan.pack.manifest_digest) {
    throw new Error(`Client setup Application Pack '${plan.pack.id}' no longer matches its immutable manifest digest.`);
  }
  const recommended = new Set(pack.components
    .filter((component) => component.selection === "recommended")
    .map((component) => component.package_id));
  if (plan.pack.selected_recommended.some((id) => !recommended.has(id))) {
    throw new Error(`Client setup Application Pack '${plan.pack.id}' contains an invalid recommended selection.`);
  }
  const expectedPackages = pack.components.flatMap((component) => (
    component.selection !== "recommended" || plan.pack.selected_recommended.includes(component.package_id)
      ? [component.package_id]
      : []
  )).sort();
  if (stableClientSetupJson(expectedPackages) !== stableClientSetupJson(plan.packages.map((entry) => entry.id).sort())) {
    throw new Error(`Client setup Application Pack '${plan.pack.id}' package closure does not match its immutable plan.`);
  }
  const packExtensions = [...(pack.extensions ?? [])].sort((left, right) => left.extension_id.localeCompare(right.extension_id));
  const plannedExtensions = [...plan.extensions].sort((left, right) => left.id.localeCompare(right.id));
  if (
    packExtensions.length !== plannedExtensions.length
    || packExtensions.some((extension, index) => (
      extension.extension_id !== plannedExtensions[index]?.id
    ))
  ) {
    throw new Error(`Client setup Application Pack '${plan.pack.id}' Extension closure does not match its immutable plan.`);
  }
  const recipe = pack.workspace_setup?.home;
  const taskRecipe = pack.workspace_setup?.task;
  const requestHome = plan.workspace.request?.home;
  const requestTask = plan.workspace.request?.task;
  const selectedPackageIds = new Set(expectedPackages);
  const expectedProjectDefaults = (pack.workspace_setup?.project_defaults ?? [])
    .filter((entry) => selectedPackageIds.has(entry.package_id))
    .map((entry) => {
      const components = pack.components.filter((component) => component.package_id === entry.package_id);
      if (components.length !== 1 || !["application", "driver"].includes(components[0].product_kind)) {
        throw new Error(`Client setup Project default '${entry.package_id}' has no ordinary Application or Driver owner.`);
      }
      return {
        package_id: entry.package_id,
        product_kind: components[0].product_kind,
        product_id: components[0].product_id,
        default_for_new_tasks: entry.default_for_new_tasks,
      };
    })
    .sort((left, right) => left.package_id.localeCompare(right.package_id));
  const plannedProjectDefaults = [...(plan.workspace.project_defaults ?? [])]
    .sort((left, right) => left.package_id.localeCompare(right.package_id));
  const plannedProjectDefaultContract = plannedProjectDefaults.map((entry) => ({
    package_id: entry.package_id,
    product_kind: entry.product_kind,
    product_id: entry.product_id,
    default_for_new_tasks: entry.default_for_new_tasks,
  }));
  const requestProjectKeys = new Set((plan.workspace.request?.projects ?? []).map((project) => project.key));
  const allowedHomeProviders = Array.isArray(recipe?.provider_interface_ids) && recipe.provider_interface_ids.length
    ? recipe.provider_interface_ids
    : recipe?.provider_interface_id ? [recipe.provider_interface_id] : [];
  const presetChoices = plan.workspace.request?.agentPresets ?? [];
  const presetIds = new Set();
  for (const choice of presetChoices) {
    const preset = pack.workspace_setup?.agent_presets?.find((entry) => entry.id === choice.presetId);
    const expectedPresetProvider = preset?.provider_interface_id === recipe?.provider_interface_id
      ? requestHome?.providerInterfaceId
      : preset?.provider_interface_id;
    if (!preset || presetIds.has(choice.presetId)
        || choice.packId !== pack.id || choice.expectedPackManifestDigest !== pack.manifest_digest
        || !selectedPackageIds.has(preset.component_package_id)
        || !Array.isArray(choice.projectKeys) || choice.projectKeys.length === 0
        || new Set(choice.projectKeys).size !== choice.projectKeys.length || choice.projectKeys.some((key) => !requestProjectKeys.has(key))
        || choice.providerInterfaceId !== expectedPresetProvider || choice.providerInterfaceId !== requestHome?.providerInterfaceId
        || choice.providerModel !== requestHome?.providerModel || choice.reasoningEffort !== (requestHome?.reasoningEffort ?? "")
        || (choice.serviceTier ?? "") !== (requestHome?.serviceTier ?? "")) {
      throw new Error(`Client setup Agent preset does not match its reviewed pack, Projects, or provider selection.`);
    }
    presetIds.add(choice.presetId);
  }
  if (plan.workspace.request?.applicationConsentAuthority !== undefined) {
    throw new Error("Home applicationConsentAuthority setup selection is retired and requires an explicit new setup plan");
  }
  const validVoiceModel = requestHome?.voiceModel === undefined
    || (Boolean(recipe?.voice?.provider_interface_id) && typeof requestHome.voiceModel === "string" && requestHome.voiceModel.trim().length > 0);
  if (
    !recipe
    || !taskRecipe
    || !allowedHomeProviders.includes(requestHome?.providerInterfaceId)
    || !pack.components.some(component => component.product_id === requestHome.providerInterfaceId && selectedPackageIds.has(component.package_id))
    || plan.provider.interface_id !== requestHome?.providerInterfaceId
    || !validVoiceModel
    || requestHome?.workerInterfaceId !== recipe.worker_interface_id
    || stableClientSetupJson(requestHome?.doorHostSlots ?? {}) !== stableClientSetupJson(recipe.door_host_slots ?? {})
    || typeof requestHome?.providerModel !== "string" || !requestHome.providerModel.trim()
    || stableClientSetupJson(requestHome?.contextArtifactBindings ?? []) !== stableClientSetupJson(recipe.context_artifact_bindings)
    || stableClientSetupJson(requestHome?.selectedWorkerEnvironmentKinds ?? []) !== stableClientSetupJson(recipe.selected_worker_environment_kinds)
    || stableClientSetupJson(requestTask) !== stableClientSetupJson({
      workerInterfaceId: taskRecipe.worker_interface_id,
      contextArtifactBindings: taskRecipe.context_artifact_bindings,
      selectedWorkerEnvironmentKinds: taskRecipe.selected_worker_environment_kinds,
    })
    || stableClientSetupJson(plannedProjectDefaultContract) !== stableClientSetupJson(expectedProjectDefaults)
    || plannedProjectDefaults.some((entry) => entry.project_keys.some((projectKey) => !requestProjectKeys.has(projectKey)))
    || plan.workspace.request_digest !== workspaceInitializeRequestDigest(plan.workspace.request)
  ) {
    throw new Error(`Client setup Application Pack '${plan.pack.id}' workspace recipe does not match its immutable plan.`);
  }
  return pack;
}

async function clientSetupPackageProof(plan, roots) {
  const catalog = await readLocalPackageCatalog(roots);
  requireClientSetupPack(catalog, plan);
  const packages = new Map(catalog.packages.map((entry) => [entry.id, entry]));
  const references = [];
  for (const expected of plan.packages) {
    const actual = packages.get(expected.id);
    if (
      !actual
      || actual.installed !== true
      || actual.receipt_state !== "valid"
      || actual.source_digest !== expected.source_digest
    ) return null;
    references.push(clientSetupReference("package_install_evidence", expected.id, {
      installed_digest: actual.installed_digest,
      receipt_operation_id: actual.receipt_operation_id,
      source_digest: actual.source_digest,
    }));
  }
  return references;
}

async function clientSetupExtensionProof(plan, extensions) {
  const snapshot = await extensions.snapshot();
  if (snapshot.stateStatus !== "valid") return null;
  const references = [];
  for (const expected of plan.extensions) {
    const evidence = snapshot.lifecycle[expected.id];
    if (
      evidence?.receiptState !== "valid"
      || evidence.desiredState !== expected.desired_state
      || evidence.sourceRevision?.digest !== expected.source_digest
      || evidence.sourceRevision?.revision !== expected.version
      || !/^[a-f0-9]{64}$/.test(evidence.receiptDigest)
    ) return null;
    references.push(clientSetupReference("extension_lifecycle_receipt", expected.id, {
      extension_id: expected.id,
      operation_id: evidence.operationId,
      request_digest: evidence.requestDigest,
      desired_state: evidence.desiredState,
      source_revision: evidence.sourceRevision,
      completed_at: evidence.completedAt,
      receipt_digest: evidence.receiptDigest,
    }));
  }
  return references;
}

async function clientSetupWorkspaceProof(plan, operationId, { home, roots, readWorkspaceSetupState, projection, additionsOwner }) {
  const state = await readWorkspaceSetupState({
    octopusHomeRoot: home,
    registryRoot: path.join(home, "registry"),
  });
  if (
    state.status !== "configured"
    || state.receipt?.operation_id !== operationId
    || state.receipt.request_digest !== plan.workspace.request_digest
  ) return null;
  const defaultReferences = await clientSetupProjectDefaultProof(plan, state.receipt, projection);
  if (!defaultReferences) return null;
  const pack = requireClientSetupPack(await readLocalPackageCatalog(roots), plan);
  const triggers = await setupTriggerProof(path.join(home, "registry"), home, setupTriggerEntries(pack, plan.pack.selected_recommended));
  if (!triggers) return null;
  const additions = await additionsOwner.proof(plan, pack, state.receipt);
  if (!additions) return null;
  return [
    clientSetupReference("workspace_receipt", operationId, state.receipt),
    ...defaultReferences,
    ...triggers.map((trigger) => clientSetupReference("workspace_receipt", `trigger.${trigger.interface_id}`, trigger)),
    ...additions.map((entry) => clientSetupReference("workspace_receipt", entry.id, entry.evidence)),
  ];
}

async function clientSetupProjectDefaultProof(plan, receipt, store) {
  store.invalidate(true, "structure", "state/ee_instances/workspace.json");
  return projectDefaultsProof(store, plan.workspace.project_defaults, receipt, clientSetupReference);
}

function clientSetupReference(kind, id, evidence) {
  return {
    kind,
    id,
    digest: createHash("sha256").update(stableClientSetupJson(evidence)).digest("hex"),
    evidence,
  };
}

function stableClientSetupJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableClientSetupJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableClientSetupJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

module.exports = {
  clientSetupReference, requireClientSetupPack, clientSetupPackageProof, clientSetupExtensionProof,
  clientSetupProjectDefaultProof, clientSetupWorkspaceProof,
};
