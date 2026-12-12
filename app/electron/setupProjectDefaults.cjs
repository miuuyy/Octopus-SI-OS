const { projectionReadRequest } = require("./projectionReadContract.cjs");

async function readAllProjectDefaultContexts(store, entries, receipt) {
  if (!entries.length) return [];
  if (entries.some(entry => !["application", "driver"].includes(entry.product_kind))) {
    throw new Error("Project defaults require an application or driver owner.");
  }
  const scope = await store.read(projectionReadRequest("projection.operator.os.scope"));
  if (scope.status !== "ready" || scope.root_ee_id !== receipt.root_ee_id || scope.home_run_id !== receipt.home_run_id
    || scope.home_interface_id !== receipt.home_interface_id) throw new Error("Project defaults require the exact configured Home scope.");
  const projectIds = new Map(receipt.project_ee_ids.map((row) => [row.key, row.ee_id]));
  const environments = new Map([scope.root_environment, ...(scope.projects ?? [])].filter(Boolean).map((row) => [row.ee_id, row]));
  const applicationEntries = entries.filter((entry) => entry.product_kind === "application");
  const driverEntries = entries.filter((entry) => entry.product_kind === "driver");
  const appPackageIds = [...new Set(applicationEntries.map((entry) => entry.package_id).filter(Boolean))];
  const appProductIds = [...new Set(applicationEntries.map((entry) => entry.product_id).filter(Boolean))];
  const driverPackageIds = [...new Set(driverEntries.map((entry) => entry.package_id).filter(Boolean))];
  const [applicationsProjection, driversProjection] = await Promise.all([
    applicationEntries.length
      ? store.read(projectionReadRequest(
        "projection.operator.os.applications",
        appPackageIds.length ? { package_ids: appPackageIds, ...(appProductIds.length ? { application_ids: appProductIds } : {}) } : {},
      ))
      : Promise.resolve(null),
    driverEntries.length
      ? store.read(projectionReadRequest(
        "projection.operator.os.drivers",
        driverPackageIds.length ? { package_ids: driverPackageIds } : {},
      ))
      : Promise.resolve(null),
  ]);
  return entries.map((entry) => {
    const ids = [receipt.root_ee_id, ...entry.project_keys.map((key) => {
      if (!projectIds.has(key)) throw new Error(`Project default references unknown Project '${key}'.`);
      return projectIds.get(key);
    })];
    const capability = (entry.product_kind === "application" ? applicationsProjection.applications : driversProjection.drivers)
      .find((row) => (entry.product_kind === "application" ? row.id : row.name) === entry.product_id);
    if (!capability?.installed) throw new Error(`Project default '${entry.product_id}' is not installed.`);
    const states = new Map((capability.project_states ?? []).map((row) => [row.ee_id, row]));
    const targets = ids.map((eeId) => {
      const environment = environments.get(eeId), state = states.get(eeId);
      if (!environment || !state || state.record_digest !== environment.record_digest) throw new Error("Project default state is stale or missing.");
      return { eeId, recordDigest: environment.record_digest, policyAllowed: state.policy_allowed === true,
        selectedByDefault: state.selected_by_default === true, hostSlots: entry.product_kind === "driver" ? state.host_slots ?? {} : {} };
    });
    return {
      entry,
      context: { scope, targets, proven: targets.every((row) => row.policyAllowed && row.selectedByDefault === entry.default_for_new_tasks) },
    };
  });
}

function projectDefaultReference(entry, context, setupReference) {
  return setupReference("workspace_receipt", `default.${entry.product_kind}.${entry.product_id}`, {
    package_id: entry.package_id, product_kind: entry.product_kind, product_id: entry.product_id,
    default_for_new_tasks: entry.default_for_new_tasks, project_keys: entry.project_keys,
    targets: context.targets.map((row) => ({ ee_id: row.eeId, policy_allowed: row.policyAllowed,
      selected_by_default: row.selectedByDefault, record_digest: row.recordDigest })),
  });
}

async function projectDefaultsProof(store, entries, receipt, reference) {
  const contexts = await readAllProjectDefaultContexts(store, entries, receipt);
  if (contexts.some(({ context }) => !context.proven)) return null;
  return contexts.map(({ entry, context }) => projectDefaultReference(entry, context, reference));
}

async function applyProjectDefaults(store, entries, receipt, commit) {
  if (!entries.length) return;
  store.invalidate(true, "structure", "state/ee_instances/workspace.json");
  const contexts = await readAllProjectDefaultContexts(store, entries, receipt);
  const pending = contexts.filter(({ context }) => !context.proven);
  if (!pending.length) return;
  const changes = pending.map(({ entry, context }) => {
    const driver = entry.product_kind === "driver";
    return {
      ...(driver ? { action: "configure_driver", driverName: entry.product_id }
        : { action: "configure_application", applicationId: entry.product_id }),
      projects: context.targets.map(row => ({
        eeId: row.eeId, expectedDigest: row.recordDigest, available: true,
        selectedByDefault: entry.default_for_new_tasks,
        ...(driver ? { hostSlots: row.hostSlots } : {}),
      })),
    };
  });
  await commit(pending[0].context.scope, { action: "configure_project_defaults", entries: changes });
  store.invalidate(true, "structure", "state/ee_instances/workspace.json");
}

module.exports = { projectDefaultsProof, applyProjectDefaults };
