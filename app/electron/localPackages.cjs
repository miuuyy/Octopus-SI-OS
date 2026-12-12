const {
  absoluteHostPath, createPrivateDirectory, fileIdentityValue, isIdentityValue, moveFile, openPlainFile,
  privateEntry, syncDirectory, windowsSegment,
} = require("./windowsStorage.cjs");
const { workspaceSetupForHome } = require("./setupPaths.cjs");
const crypto = require("node:crypto");
const fsSync = require("node:fs");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const Ajv = require("ajv/dist/2020");
const { hashVerifiedRegularFile, recordVerifiedFileDigest } = require("./parallelFileHash.cjs");
const packageManifestSchema = require("../schemas/local_package_manifest.schema.json");
const applicationPackSchema = require("../schemas/local_application_pack.schema.json");
const packageReceiptSchema = require("../schemas/local_package_receipt.schema.json");
const packageTransactionSchema = require("../schemas/local_package_transaction.schema.json");

const validators = new Ajv({ allErrors: true, strict: false, logger: false });
validators.addSchema(packageReceiptSchema);
const validatePackageManifest = validators.compile(packageManifestSchema);
const APPLICATION_HOST_FIELDS = Object.freeze({ interfaces: "/ceiling/interfaces", tools: "/ceiling/tools", wek: "/ceiling/wek" });
const validateApplicationPack = validators.compile(applicationPackSchema);
const validatePackageReceipt = validators.compile(packageReceiptSchema);
const validatePackageTransaction = validators.compile(packageTransactionSchema);

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_OPERATION_ID = /^[A-Za-z0-9_-]{8,96}$/;
const PREPARED_TRANSACTION_ROOT = /^\.prepare\.([A-Za-z0-9_-]{8,96})\.[a-f0-9]{12}$/;
const PREPARATION_PUBLICATION_FILE = /^\.prepare\.([A-Za-z0-9_-]{8,96})\.([a-f0-9]{32})\.json$/;
const TRANSACTION_PUBLICATION_TEMP = /^\.\.(?:cleanup\.[A-Za-z0-9_-]{8,96}|prepare\.[A-Za-z0-9_-]{8,96}\.[a-f0-9]{32})\.json\.[0-9]+\.[a-f0-9]{12}\.tmp$/;
const CLEANUP_PUBLICATION_FILE = /^\.cleanup\.([A-Za-z0-9_-]{8,96})\.json$/;
const CLEANUP_TRANSACTION_ROOT = /^\.cleanup\.([A-Za-z0-9_-]{8,96})\.[a-f0-9]{12}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const PACKAGE_IO_CONCURRENCY = 8;
const HASH_CONCURRENCY = Math.min(8, Math.max(2, (os.cpus?.().length) || 2));
const COPY_BUFFER_BYTES = 1024 * 1024;
const DEDUP_MIN_BYTES = 4096;
const REFLINK_UNSUPPORTED_CODES = new Set(["EOPNOTSUPP", "ENOTSUP", "ENOSYS", "EXDEV", "EINVAL"]);
const HARDLINK_SKIP_CODES = new Set(["EXDEV", "EPERM", "EACCES", "EMLINK", "ENOTSUP", "EOPNOTSUPP", "EROFS"]);
const MAX_DIRECTORY_BATCH_MOVES = 128;
const MAX_DIRECTORY_BATCH_DIRS = 300;
const MAX_DIRECTORY_BATCH_ENTRIES = 8000;
const MAX_CONFIGURATION_BYTES = 2 * 1024 * 1024;
const INTERFACE_IMPORT_PREFIX = "interface://";
const PACKAGE_KINDS = new Set(["application", "driver", "artifact"]);
const REGISTRY_KINDS = new Set([
  "interface",
  "worker_environment_kind",
  "tool",
  "artifact",
  "mark",
  "verifier",
  "ee_template",
]);
const SOURCE_EXCLUDES = new Set([".DS_Store", ".git", "__pycache__", "node_modules", "target"]);
const sourceSnapshotCache = new Map();
const snapshotFileMetadata = new WeakMap();
const validatedReceiptDocuments = new WeakMap();
const validatedPackagePublications = new WeakMap();
const configurationValidators = new Map();
const packageMutationGuards = new Map();

function selectCatalogPackages(library, options = {}) {
  const hasPackageIds = Array.isArray(options?.packageIds);
  const hasPackId = typeof options?.packId === "string" && options.packId.trim().length > 0;
  const hasProviderId = typeof options?.providerId === "string" && options.providerId.trim().length > 0;
  if (!hasPackageIds && !hasPackId && !hasProviderId) return library.packages;
  const wanted = new Set();
  if (hasPackageIds) {
    for (const id of options.packageIds) {
      if (typeof id === "string" && id.trim()) wanted.add(id.trim());
    }
  }
  if (hasPackId) {
    const packId = options.packId.trim();
    const pack = library.packs.find((entry) => entry.pack.id === packId);
    if (pack) {
      for (const component of pack.pack.components) wanted.add(component.package_id);
      const packProviders = new Set();
      if (pack.pack.workspace_setup?.home?.provider_interface_id) {
        packProviders.add(pack.pack.workspace_setup.home.provider_interface_id);
      }
      for (const preset of pack.pack.workspace_setup?.agent_presets ?? []) {
        if (preset?.provider_interface_id) packProviders.add(preset.provider_interface_id);
      }
      for (const entry of library.packages) {
        if (entry.manifest.members.some((member) => member.registry_kind === "interface" && packProviders.has(member.owner))) {
          wanted.add(entry.manifest.id);
        }
      }
    }
  }
  if (hasProviderId) {
    const providerId = options.providerId.trim();
    for (const entry of library.packages) {
      if (entry.manifest.id === providerId
        || entry.manifest.product_id === providerId
        || entry.manifest.members.some((member) => member.registry_kind === "interface" && member.owner === providerId)) {
        wanted.add(entry.manifest.id);
      }
    }
  }
  const byId = new Map(library.packages.map((entry) => [entry.manifest.id, entry]));
  const queue = [...wanted];
  while (queue.length > 0) {
    const id = queue.pop();
    const entry = byId.get(id);
    if (!entry) continue;
    for (const dependency of entry.manifest.required_packages ?? []) {
      if (!wanted.has(dependency)) {
        wanted.add(dependency);
        queue.push(dependency);
      }
    }
  }
  return library.packages.filter((entry) => wanted.has(entry.manifest.id));
}

async function readLocalPackageCatalog(options) {
  const roots = normalizeRoots(options);
  return withPackageStateRead(roots, async () => {
    const library = await loadLocalPackageLibrary(roots);
    const sourceRead = { library, snapshots: new Map(), inodeDigestCache: new Map() };
    const targetEntries = selectCatalogPackages(library, options);
    const packages = new Array(targetEntries.length);
    await boundedEach(targetEntries, async (entry, index) => {
      try {
        const source = await snapshotPackageSource(roots, entry.manifest, sourceRead);
        const state = await readPackageState(roots, entry.manifest, source, { cacheActive: true });
        packages[index] = packageCatalogRecord(entry, source, state);
      } catch (error) {
        packages[index] = {
          ...entry.manifest,
          manifest_digest: entry.manifestDigest,
          available: false,
          installed: false,
          materialized: false,
          partially_materialized: false,
          receipt_state: "invalid",
          source_digest: "",
          installed_digest: "",
          source_file_count: 0,
          error: errorMessage(error),
        };
      }
    }, HASH_CONCURRENCY);
    const packageById = new Map(packages.map((entry) => [entry.id, entry]));
    for (const entry of packages) {
      try {
        entry.install_packages = packageDependencyOrder(library, [entry.id]).map(({ manifest }) => {
          const record = packageById.get(manifest.id);
          return { id: manifest.id, name: manifest.display.name, source_digest: record?.source_digest ?? "", installed: record?.installed === true, receipt_state: record?.receipt_state ?? "missing" };
        });
      } catch (error) {
        entry.available = false;
        entry.error = errorMessage(error);
      }
    }
    const home = path.dirname(roots.activeRegistryRoot);
    const packs = library.packs.map((entry) => packCatalogRecord(entry, packageById, home));
    return { packages, packs, errors: library.errors };
  });
}

async function readLocalPackageSourcePackage(options) {
  const sourceRegistryRoot = path.resolve(requiredAbsolutePath(options?.sourceRegistryRoot, "sourceRegistryRoot"));
  const libraryRoot = path.resolve(requiredAbsolutePath(options?.libraryRoot, "libraryRoot"));
  await requirePlainDirectory(sourceRegistryRoot, sourceRegistryRoot);
  await requirePlainDirectory(libraryRoot, libraryRoot);
  const library = await loadLocalPackageLibrary({ sourceRegistryRoot, libraryRoot });
  const packageId = requiredId(options?.packageId, "packageId");
  const entry = requireLibraryPackage(library, packageId);
  const source = await snapshotPackageSource({ sourceRegistryRoot, libraryRoot }, entry.manifest, { fresh: true });
  return {
    manifest: structuredClone(entry.manifest),
    manifest_path: entry.file,
    manifest_digest: source.manifestDigest,
    source_digest: source.sourceDigest,
    source_file_count: source.fileCount,
    members: source.members.map((member) => ({
      registry_kind: member.registry_kind,
      owner: member.owner,
      primary: member.primary === true,
      source_directory: member.source_directory,
      digest: member.digest,
      files: member.files.map((file) => ({ ...file })),
    })),
  };
}

async function readLocalPackageInstallation(options) {
  return withLocalPackageInstallation(options, (installation) => installation);
}

async function inspectLocalPackageInstallation(options) {
  const roots = normalizeRoots(options);
  await requirePlainDirectory(roots.sourceRegistryRoot, roots.sourceRegistryRoot);
  await requirePlainDirectory(roots.activeRegistryRoot, roots.activeRegistryRoot);
  await requirePlainDirectory(roots.libraryRoot, roots.libraryRoot);
  if (await pathExists(roots.stateRoot)) {
    await requirePlainDirectory(roots.stateRoot, roots.stateRoot);
  }
  if (await pathExists(roots.receiptsRoot)) {
    await requirePlainDirectory(roots.receiptsRoot, roots.receiptsRoot);
  }
  const library = await loadLocalPackageLibrary(roots);
  const packageId = requiredId(options?.packageId, "packageId");
  const entry = requireLibraryPackage(library, packageId);
  const source = await snapshotPackageSource(roots, entry.manifest, { fresh: true });
  const state = await readPackageState(roots, entry.manifest, source);
  return {
    ...packageCatalogRecord(entry, source, state),
    ...(options.includeFileSnapshot === true ? { file_snapshot: packageMemberFileSnapshot(source, state) } : {}),
  };
}

async function inspectLocalPackageCatalog(options) {
  const roots = normalizeRoots(options);
  await requirePlainDirectory(roots.sourceRegistryRoot, roots.sourceRegistryRoot);
  await requirePlainDirectory(roots.activeRegistryRoot, roots.activeRegistryRoot);
  await requirePlainDirectory(roots.libraryRoot, roots.libraryRoot);
  if (await pathExists(roots.stateRoot)) {
    await requirePlainDirectory(roots.stateRoot, roots.stateRoot);
  }
  if (await pathExists(roots.receiptsRoot)) {
    await requirePlainDirectory(roots.receiptsRoot, roots.receiptsRoot);
  }
  const library = await loadLocalPackageLibrary(roots);
  const packages = [];
  const snapshots = new Map();
  for (const entry of library.packages) {
    try {
      const source = await snapshotPackageSource(roots, entry.manifest, { fresh: true, snapshots, library });
      const state = await readPackageState(roots, entry.manifest, source, { review: options.review === true });
      packages.push(packageCatalogRecord(entry, source, state));
    } catch (error) {
      packages.push({
        ...entry.manifest,
        manifest_path: entry.file,
        manifest_digest: entry.manifestDigest,
        available: false,
        member_states: [],
        error: errorMessage(error),
      });
    }
  }
  return { packages, errors: library.errors };
}

async function inspectLocalPackageDrift(options) {
  const roots = normalizeRoots(options);
  const report = { schema_version: 1, ok: true, packages: [], transfers: [], issues: [] };
  const issue = (code, member = null) => ({ code, member });
  let library;
  try { library = await loadLocalPackageLibrary(roots); }
  catch (error) {
    const duplicate = /registry owner '([^']+)' belongs to both/.exec(String(error.message));
    report.issues.push(issue(duplicate ? "duplicate_target_owner" : "catalog_invalid", duplicate?.[1] ?? null));
    report.ok = false; return report;
  }
  if (library.errors.length) report.issues.push(issue("catalog_invalid"));
  try {
    if ((await packageTransactionEntries(roots, { allowMissing: true })).length) report.issues.push(issue("pending_transaction"));
  } catch { report.issues.push(issue("invalid_transaction_state")); }
  const targets = new Map(), owners = new Map(), rows = new Map();
  for (const entry of library.packages) for (const member of entry.manifest.members) {
    targets.set(memberKey(member), entry);
  }
  const files = await readOptionalDirectory(roots.receiptsRoot), observedReceipts = new Map();
  for (const file of files.filter(file => file.name.endsWith(".json")).sort((a, b) => a.name.localeCompare(b.name))) {
    const id = file.name.slice(0, -5);
    const row = { id, receipt_state: "valid", update_available: null, files: [], issues: [] };
    report.packages.push(row); rows.set(id, row);
    let receipt;
    try { receipt = await readReceipt(roots, id); if (!receipt) throw new Error("missing"); }
    catch { row.receipt_state = "invalid"; row.issues.push(issue("invalid_receipt")); continue; }
    observedReceipts.set(id, hashJson(receipt));
    const entry = library.packages.find(entry => entry.manifest.id === id);
    if (!entry) row.issues.push(issue("package_unavailable"));
    else {
      try {
        const source = await snapshotPackageSource(roots, entry.manifest, { fresh: true });
        await verifyPackageDefinition(entry);
        row.update_available = source.sourceDigest !== receipt.source_digest || source.manifestDigest !== receipt.manifest_digest;
      } catch { row.issues.push(issue("source_unavailable")); }
    }
    for (const baseline of receipt.members) {
      const key = memberKey(baseline);
      if (owners.has(key)) {
        row.issues.push(issue("duplicate_installed_owner", key));
        rows.get(owners.get(key).id).issues.push(issue("duplicate_installed_owner", key));
      } else owners.set(key, { id, member: baseline });
      const target = targets.get(key)?.manifest.members.find(member => memberKey(member) === key);
      const member = { ...target, ...baseline };
      const savedJson = new Map((baseline.json_files ?? []).map(file => [file.path, file]));
      const saved = new Map((baseline.materialized_files ?? []).map(file => [file.path, { ...file, ...savedJson.get(file.path) }]));
      if (!baseline.materialized_files) { row.issues.push(issue("unsupported_receipt_baseline", key)); continue; }
      let current = new Map();
      try {
        const snapshot = await snapshotDirectory(memberPath(roots.activeRegistryRoot, member));
        let projected;
        try { projected = await projectMemberConfiguration(snapshot, baseline.configuration ?? []); }
        catch {
          row.issues.push(issue("invalid_configuration", key));
          projected = { ...snapshot, projectedFiles: new Map() };
        }
        current = sourceFileMap(projected);
      } catch (error) {
        if (error.code !== "ENOENT" && !String(error.message).includes("ENOENT")) row.issues.push(issue("unreadable_owner", key));
      }
      for (const relative of [...new Set([...saved.keys(), ...current.keys()])].sort(compareSnapshotPaths)) {
        const before = saved.get(relative), now = current.get(relative);
        if (!before && now && isMemberDataPath(member, relative)) continue;
        if (sameOwnedFile(before, now)) continue;
        row.files.push({ registry_kind: baseline.registry_kind, owner: baseline.owner, path: relative,
          reason: !before ? "added" : !now ? "missing" : before.mode !== now.mode ? "mode_changed" : "modified" });
      }
    }
  }
  for (const entry of library.packages) {
    for (const member of entry.manifest.members) {
      const key = memberKey(member);
      if (!owners.has(key) && await pathExists(memberPath(roots.activeRegistryRoot, member))) {
        let row = rows.get(entry.manifest.id);
        if (!row) {
          row = { id: entry.manifest.id, receipt_state: "missing", update_available: null, files: [], issues: [] };
          rows.set(row.id, row); report.packages.push(row);
        }
        row.issues.push(issue("unreceipted_owner", key));
      }
    }
  }
  const finalFiles = await readOptionalDirectory(roots.receiptsRoot);
  if (stableJson(files.map(file => file.name).sort()) !== stableJson(finalFiles.map(file => file.name).sort())) {
    report.issues.push(issue("receipt_set_changed_during_read"));
  }
  for (const [id, digest] of observedReceipts) {
    try {
      if (hashJson(await readReceipt(roots, id)) !== digest) throw new Error("changed");
    } catch { rows.get(id).issues.push(issue("receipt_changed_during_read")); }
  }
  for (const [key, prior] of owners) {
    const target = targets.get(key)?.manifest.id;
    if (target === prior.id) continue;
    if (!target) { rows.get(prior.id).issues.push(issue("owner_removal_requires_review", key)); continue; }
    const donor = rows.get(prior.id), recipient = rows.get(target);
    const blocked = report.issues.length > 0 || !recipient || [donor, recipient].some(row => row.receipt_state !== "valid" || row.files.length || row.issues.length);
    report.transfers.push({ registry_kind: prior.member.registry_kind, owner: prior.member.owner,
      from: prior.id, to: target, state: blocked ? "blocked" : "ready",
      reason: !recipient ? "recipient_not_installed" : blocked ? "drift_or_issue" : "ownership_transfer" });
  }
  report.packages.sort((a, b) => a.id.localeCompare(b.id));
  for (const row of report.packages) {
    row.files.sort((a, b) => `${a.registry_kind}/${a.owner}/${a.path}`.localeCompare(`${b.registry_kind}/${b.owner}/${b.path}`));
    row.issues.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
  report.transfers.sort((a, b) => `${a.registry_kind}/${a.owner}`.localeCompare(`${b.registry_kind}/${b.owner}`));
  report.ok = !report.issues.length && report.packages.every(row => !row.files.length && !row.issues.length)
    && report.transfers.every(transfer => transfer.state === "ready");
  return report;
}

async function inspectLocalPackageDiagnostics(options) {
  const roots = normalizeRoots(options);
  for (const root of [roots.sourceRegistryRoot, roots.activeRegistryRoot, roots.libraryRoot]) {
    await requirePlainDirectory(root, root);
  }
  for (const root of [roots.stateRoot, roots.receiptsRoot]) {
    if (await pathExists(root)) await requirePlainDirectory(root, root);
  }
  const library = await loadLocalPackageLibrary(roots);
  const entry = requireLibraryPackage(library, requiredId(options.packageId, "packageId"));
  const source = await snapshotPackageSource(roots, entry.manifest, { fresh: true });
  let receipt = null, receiptState = "missing";
  try {
    receipt = await readReceipt(roots, entry.manifest.id);
    if (receipt) receiptState = "present";
  } catch {
    receiptState = "invalid";
  }
  const includePaths = options.includePaths === true;
  const members = [];
  for (const member of source.members) {
    const baseline = receipt?.members.find((candidate) => memberKey(candidate) === memberKey(member));
    const report = {
      index: members.length,
      ...(includePaths ? { registry_kind: member.registry_kind, owner: member.owner } : {}),
      source_matches_receipt: baseline ? member.digest === (baseline.source_files ? snapshotDigest(receiptSourceFiles(baseline)) : baseline.digest) : null,
      active_matches_source: null,
      active_matches_receipt: null,
      state: "missing",
      files: [],
      omitted_files: 0,
      active_files_not_in_source: 0,
    };
    members.push(report);
    let active;
    try {
      const target = memberPath(roots.activeRegistryRoot, member);
      if (!await pathExists(target)) continue;
      await requirePlainDirectory(path.dirname(target), path.dirname(target));
      active = await snapshotDirectory(target);
    } catch {
      report.state = "unreadable";
      continue;
    }
    report.state = "present";
    report.active_matches_source = active.digest === member.digest;
    report.active_matches_receipt = baseline ? active.digest === baseline.digest : null;
    const sourcePaths = new Set(member.files.map((file) => snapshotRelativePath(file.relative_path)));
    report.active_files_not_in_source = active.files.filter((file) => !sourcePaths.has(snapshotRelativePath(file.relative_path))).length;
    const rows = [];
    for (const [index, file] of member.files.entries()) {
      const relative = snapshotRelativePath(file.relative_path);
      const current = snapshotFile(active, relative);
      const saved = baseline?.json_files?.find((candidate) => candidate.path === relative);
      const savedSource = baseline?.source_files?.find(candidate => candidate.path === relative) ?? (baseline?.source_files ? null : saved);
      const row = {
        index,
        ...(includePaths ? { path: relative } : {}),
        state: !current ? "missing" : current.sha256 === file.sha256 && current.mode === file.mode ? "matches_source" : "modified",
        source_matches_receipt: savedSource ? file.sha256 === savedSource.sha256 && file.size === savedSource.size
          && (savedSource.mode === undefined || file.mode === savedSource.mode) : null,
        active_matches_receipt: saved && current ? current.sha256 === saved.sha256 : null,
      };
      const configuration = member.configuration?.find((candidate) => candidate.path === relative);
      if (configuration && current) {
        try {
          const baselineConfig = baseline && isAdditiveConfigurationExtension(member.configuration ?? [], baseline.configuration ?? [])
            ? baseline.configuration ?? []
            : undefined;
          const projection = await projectMemberConfiguration(
            active,
            [configuration],
            baselineConfig !== undefined ? { baselineConfiguration: baselineConfig } : {},
          );
          const actual = projection.projectedFiles.get(relative), expected = member.projectedFiles.get(relative);
          const baselineEntry = baselineConfig?.find((candidate) => candidate.path === relative);
          const baselineActual = baselineEntry
            ? (await projectMemberConfiguration(active, [baselineEntry])).projectedFiles.get(relative)
            : null;
          row.configuration = {
            state: actual.invalid_added_pointers?.length ? "invalid_or_changed_during_read" : "valid",
            owned_matches_source: actual.owned_sha256 === expected.owned_sha256,
            owned_matches_receipt: saved?.configuration_digest === actual.configuration_digest
              ? actual.owned_sha256 === saved.owned_sha256
              : baselineActual && saved?.configuration_digest === baselineActual.configuration_digest
                ? baselineActual.owned_sha256 === saved.owned_sha256
                : null,
            fields: actual.fields.map((field, fieldIndex) => ({
              index: fieldIndex,
              ...(includePaths ? { pointer: field.pointer } : {}),
              present: field.present,
              matches_source: stableJson(field) === stableJson(expected.fields[fieldIndex]),
            })),
          };
        } catch {
          row.configuration = { state: "invalid_or_changed_during_read" };
        }
      }
      rows.push(row);
    }
    rows.sort((left, right) => Number(left.state === "matches_source") - Number(right.state === "matches_source") || left.index - right.index);
    report.files = rows.slice(0, 256);
    report.omitted_files = Math.max(0, rows.length - report.files.length);
  }
  return {
    ...(includePaths ? { package_id: entry.manifest.id, package_version: entry.manifest.version } : {}),
    product_kind: entry.manifest.product_kind,
    source_definition: entry.source,
    source_digest: source.sourceDigest,
    manifest_digest: source.manifestDigest,
    receipt: {
      state: receiptState,
      source_matches_receipt: receipt ? source.sourceDigest === receipt.source_digest : null,
      manifest_matches_receipt: receipt ? source.manifestDigest === receipt.manifest_digest : null,
      comparison: receipt?.schema_version === 2
        ? "Source comparisons use source_files (bytes and modes). Active receipt comparisons use materialized owner digests and JSON bytes; local extras are not source-owned."
        : "Last install/repair receipt, not edit history. Per-file receipt comparisons cover JSON bytes; member comparisons also cover modes.",
    },
    catalog_issue_count: library.errors.length,
    members,
  };
}

async function withLocalPackageInstallation(options, operation) {
  if (typeof operation !== "function") throw new Error("local package installation reader requires an operation");
  const roots = normalizeRoots(options);
  return withPackageStateRead(roots, async () => {
    const library = await loadLocalPackageLibrary(roots);
    const packageId = requiredId(options?.packageId, "packageId");
    const entry = requireLibraryPackage(library, packageId);
    const reuseCache = options?.reuseVerifiedCache === true;
    const source = await snapshotPackageSource(roots, entry.manifest, { fresh: !reuseCache, library });
    const state = await readPackageState(roots, entry.manifest, source, { cacheActive: reuseCache });
    return operation(packageCatalogRecord(entry, source, state), packageMemberFileSnapshot(source, state));
  });
}

function packageMemberFileSnapshot(source, state) {
  return { members: source.members.map((member) => ({
    registry_kind: member.registry_kind,
    owner: member.owner,
    source_files: member.files,
    installed_files: state.activeMembers.find((active) => memberKey(active) === memberKey(member))?.files ?? [],
  })) };
}

async function installLocalPackages(options) {
  const roots = normalizeRoots(options);
  packagePublisher(roots);
  return withPackageStateLock(roots.stateRoot, async () => {
    await ensurePackageState(roots);
    await recoverLocalPackageTransactionsUnlocked(roots);
    const operationId = requiredOperationId(options?.operationId);
    const library = await loadLocalPackageLibrary(roots);
    const packageIds = requiredUniqueIds(options?.packageIds, "packageIds");
    const expected = normalizeDigestMap(options?.expectedSourceDigests, packageIds, "expectedSourceDigests");
    const selected = requireReviewedPackageClosure(library, packageIds);
    await installedApplicationHosts(roots, library);
    const result = await installResolvedPackages(roots, selected, {
      operationId,
      expected,
      assertMutable: options?.assertMutable,
      packId: optionalId(options?.packId, "packId"),
      onProgress: options?.onProgress,
      deduplicate: options?.deduplicate,
      reuseVerifiedSourceCache: options?.reuseVerifiedSourceCache === true,
      library,
    });
    await syncApplicationHosts(roots, library, operationId, selected);
    return result;
  });
}

async function removeLocalPackages(options) {
  const roots = normalizeRoots(options);
  packagePublisher(roots);
  return withPackageStateLock(roots.stateRoot, async () => {
    await ensurePackageState(roots);
    await recoverLocalPackageTransactionsUnlocked(roots);
    const operationId = requiredOperationId(options?.operationId);
    const library = await loadLocalPackageLibrary(roots);
    const packageIds = requiredUniqueIds(options?.packageIds, "packageIds");
    await assertPackageMutationAllowed(roots, options?.assertMutable, packageIds);
    const expected = normalizeDigestMap(options?.expectedInstalledDigests, packageIds, "expectedInstalledDigests");
    const selected = packageIds.map((packageId) => requireLibraryPackage(library, packageId));
    await assertNoMaterializedPackageDependents(roots, library, packageIds);
    if (typeof options?.assertRemovable === "function") {
      for (const entry of selected) await options.assertRemovable(entry.manifest);
    }
    await installedApplicationHosts(roots, library);
    const result = await removeResolvedPackages(roots, packageDependencyOrder(library, packageIds).filter((entry) => packageIds.includes(entry.manifest.id)).reverse(), {
      operationId,
      expected,
      onProgress: options?.onProgress,
    });
    await syncApplicationHosts(roots, library, operationId, selected);
    return result;
  });
}

async function repairLocalPackages(options) {
  const roots = normalizeRoots(options);
  packagePublisher(roots);
  return withPackageStateLock(roots.stateRoot, async () => {
    await ensurePackageState(roots);
    await recoverLocalPackageTransactionsUnlocked(roots);
    const operationId = requiredOperationId(options?.operationId);
    const library = await loadLocalPackageLibrary(roots);
    const packageIds = requiredUniqueIds(options?.packageIds, "packageIds");
    await assertPackageMutationAllowed(roots, options?.assertMutable, packageIds);
    const expectedRepairs = normalizeRepairExpectations(options?.expectedRepairs, packageIds);
    const selected = packageDependencyOrder(library, packageIds).filter((entry) => packageIds.includes(entry.manifest.id));
    for (const dependency of packageDependencyOrder(library, packageIds)) {
      if (packageIds.includes(dependency.manifest.id)) continue;
      const source = await snapshotPackageSource(roots, dependency.manifest, { fresh: true });
      const state = await readPackageState(roots, dependency.manifest, source);
      if (state.receiptState !== "valid" || (!state.materialized && !canAddMissingOwners(state))) throw new Error(`Repair requires installed dependency '${dependency.manifest.id}'`);
    }
    await installedApplicationHosts(roots, library);
    const transfers = await reviewPackageTransfers(roots, library, selected);
    const result = await repairResolvedPackages(roots, selected, {
      operationId,
      expectedRepairs,
      allowOwnerAdditions: true,
      prepareMaterialization: async (manifest, source, state) => {
        const incoming = transfers.get(manifest.id) ?? [];
        return preparePackageRepair(manifest, source, incoming.length
          ? { ...state, receipt: { ...state.receipt, members: [...state.receipt.members, ...incoming] } }
          : state);
      },
      onProgress: options?.onProgress,
    });
    await syncApplicationHosts(roots, library, operationId, selected);
    return result;
  });
}

async function reviewPackageTransfers(roots, library, selected) {
  const targets = new Map();
  for (const entry of library.packages) for (const member of entry.manifest.members) {
    const key = memberKey(member);
    if (targets.has(key)) throw new Error(`Duplicate target ownership for '${key}'`);
    targets.set(key, entry.manifest.id);
  }
  const selectedIds = new Set(selected.map(entry => entry.manifest.id));
  const owners = new Map(), incoming = new Map();
  for (const file of await fs.readdir(roots.receiptsRoot)) {
    if (!file.endsWith(".json")) continue;
    const id = file.slice(0, -5);
    const receipt = await readReceipt(roots, id);
    if (!receipt) throw new Error(`Missing installed receipt '${id}'`);
    for (const member of receipt.members) {
      const key = memberKey(member);
      if (owners.has(key)) throw new Error(`Duplicate installed ownership for '${key}'`);
      owners.set(key, { receipt, member });
    }
  }
  for (const [key, { receipt, member }] of owners) {
    const next = targets.get(key);
    if (next === receipt.package_id) continue;
    if (!selectedIds.has(receipt.package_id) && !selectedIds.has(next)) continue;
    if (!next || !selectedIds.has(next) || !selectedIds.has(receipt.package_id)) {
      throw new Error(`Owner '${key}' requires both installed packages in the same repair; removal is not authorized`);
    }
    const snapshot = await snapshotDirectory(memberPath(roots.activeRegistryRoot, member));
    const active = await projectMemberConfiguration(snapshot, member.configuration ?? []);
    if (active.digest !== member.digest || receiptHasLocalChanges(member)) {
      throw new Error(`Transferred owner '${key}' has drifted; repair cannot discard authored files`);
    }
    const members = incoming.get(next) ?? [];
    members.push(member);
    incoming.set(next, members);
  }
  return incoming;
}

function canAddMissingOwners(state) {
  return state.receiptState === "valid"
    && Boolean(state.receipt)
    && state.activeMembers.some((member) => member.present)
    && state.activeMembers.every((member) => (
      member.present
      || !state.receipt.members.some((receiptMember) => memberKey(receiptMember) === memberKey(member))
    ));
}

function configurationFieldMap(configuration = []) {
  const byPath = new Map();
  for (const entry of configuration ?? []) {
    byPath.set(entry.path, new Map(entry.fields.map((field) => [field.pointer, field])));
  }
  return byPath;
}

function isAdditiveConfigurationExtension(nextConfiguration = [], baselineConfiguration = []) {
  const nextByPath = configurationFieldMap(nextConfiguration);
  for (const baseEntry of baselineConfiguration ?? []) {
    const nextFields = nextByPath.get(baseEntry.path);
    if (!nextFields) return false;
    for (const baseField of baseEntry.fields) {
      const nextField = nextFields.get(baseField.pointer);
      if (!nextField || stableJson(nextField.schema) !== stableJson(baseField.schema)) return false;
    }
  }
  return true;
}

function assertCurrentConfiguration(member, baseline) {
  if (baseline && !isAdditiveConfigurationExtension(member.configuration ?? [], baseline.configuration ?? [])) {
    throw new Error(`Package owner '${memberKey(member)}' configuration contract changed; initialize a fresh Home`);
  }
}

function sourceFileMap(member, projectedFiles = member.projectedFiles) {
  return new Map(member.files.map(file => {
    const relative = snapshotRelativePath(file.relative_path), projected = projectedFiles.get(relative);
    return [relative, { ...file, ...(projected ? { owned_sha256: projected.owned_sha256, configuration_digest: projected.configuration_digest } : {}) }];
  }));
}

function sameOwnedFile(left, right) {
  if (!left || !right) return left === right;
  if (left.mode !== right.mode) return false;
  if (left.configuration_digest !== undefined || right.configuration_digest !== undefined) {
    return left.configuration_digest === right.configuration_digest && left.owned_sha256 === right.owned_sha256;
  }
  return left.sha256 === right.sha256 && left.size === right.size;
}

function compareSnapshotPaths(left, right) {
  const a = left.split("/"), b = right.split("/");
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const order = a[index].localeCompare(b[index]);
    if (order) return order;
  }
  return a.length - b.length;
}

async function applyLocalApplicationPack(options) {
  const roots = normalizeRoots(options);
  packagePublisher(roots);
  return withPackageStateLock(roots.stateRoot, async () => {
    await ensurePackageState(roots);
    await recoverLocalPackageTransactionsUnlocked(roots);
    const operationId = requiredOperationId(options?.operationId);
    const packId = requiredId(options?.packId, "packId");
    const library = await loadLocalPackageLibrary(roots);
    const pack = library.packs.find((entry) => entry.pack.id === packId);
    if (!pack) throw new Error(`local Application Pack '${packId}' is unavailable`);
    const recommended = new Set(pack.pack.components
      .filter((component) => component.selection === "recommended")
      .map((component) => component.package_id));
    const selectedRecommended = requiredUniqueIds(options?.selectedRecommended ?? [], "selectedRecommended", true);
    for (const packageId of selectedRecommended) {
      if (!recommended.has(packageId)) {
        throw new Error(`Application Pack '${packId}' does not recommend package '${packageId}'`);
      }
    }
    const packageIds = pack.pack.components.flatMap((component) => (
      component.selection === "included"
      || component.selection === "recommended" && selectedRecommended.includes(component.package_id)
        ? [component.package_id]
        : []
    ));
    const extraPackageIds = requiredUniqueIds(options?.extraPackageIds ?? [], "extraPackageIds", true);
    const repeatedExtra = extraPackageIds.filter((packageId) => packageIds.includes(packageId));
    if (repeatedExtra.length) {
      throw new Error(`Application Pack '${packId}' extraPackageIds already included in pack: ${repeatedExtra.join(", ")}`);
    }
    const allPackageIds = [...packageIds, ...extraPackageIds];
    if (packageIds.length === 0) throw new Error(`Application Pack '${packId}' selects no installable packages`);
    const expected = normalizeDigestMap(options?.expectedSourceDigests, allPackageIds, "expectedSourceDigests");
    const selected = requireReviewedPackageClosure(library, allPackageIds);
    await installedApplicationHosts(roots, library);
    const result = await installResolvedPackages(roots, selected, {
      operationId,
      expected,
      assertMutable: options?.assertMutable,
      packId,
      onProgress: options?.onProgress,
      deduplicate: options?.deduplicate,
      reuseVerifiedSourceCache: options?.reuseVerifiedSourceCache === true,
      library,
    });
    await syncApplicationHosts(roots, library, operationId, selected);
    return { ...result, action: "apply_application_pack", packId };
  });
}

function packageDependencyOrder(library, packageIds) {
  const visited = new Set();
  const visiting = new Set();
  const ordered = [];
  const visit = (id) => {
    if (visiting.has(id)) throw new Error(`Local package dependency cycle at '${id}'`);
    if (visited.has(id)) return;
    const entry = requireLibraryPackage(library, id);
    visiting.add(id);
    for (const dependency of entry.manifest.required_packages ?? []) visit(dependency);
    visiting.delete(id);
    visited.add(id);
    ordered.push(entry);
  };
  for (const id of packageIds) visit(id);
  return ordered;
}

function requireReviewedPackageClosure(library, packageIds) {
  const ordered = packageDependencyOrder(library, packageIds);
  const missing = ordered.filter((entry) => !packageIds.includes(entry.manifest.id));
  if (missing.length) throw new Error(`Package installation requires its reviewed dependency closure and exact digests: ${missing.map((entry) => entry.manifest.id).join(", ")}`);
  return ordered;
}

async function assertNoMaterializedPackageDependents(roots, library, removedIds) {
  const entries = new Map(library.packages.map((entry) => [entry.manifest.id, entry.manifest]));
  const receipts = new Map();
  for (const file of await fs.readdir(roots.receiptsRoot)) {
    if (!file.endsWith(".json")) continue;
    const id = requiredId(file.slice(0, -5), "package receipt id");
    const receipt = await readReceipt(roots, id);
    if (receipt) receipts.set(id, receipt);
  }
  const dependencies = (id) => [...new Set([
    ...(entries.get(id)?.required_packages ?? []),
    ...(receipts.get(id)?.required_packages ?? []),
  ])];
  const reachesRemoval = (id, visited = new Set()) => {
    if (removedIds.includes(id)) return id;
    if (visited.has(id)) return null;
    visited.add(id);
    for (const dependency of dependencies(id)) {
      const removed = reachesRemoval(dependency, visited);
      if (removed) return removed;
    }
    return null;
  };
  for (const id of new Set([...entries.keys(), ...receipts.keys()])) {
    if (removedIds.includes(id)) continue;
    const removed = reachesRemoval(id);
    if (!removed) continue;
    const members = [...(entries.get(id)?.members ?? []), ...(receipts.get(id)?.members ?? [])];
    for (const member of members) {
      if (await pathExists(memberPath(roots.activeRegistryRoot, member))) {
        throw new Error(`Cannot remove package '${removed}': materialized dependent '${id}' declares or pins this dependency. Remove the dependent explicitly first; missing or stale receipts do not mean its owners are absent.`);
      }
    }
  }
}

async function recoverLocalPackageTransactions(options) {
  const roots = normalizeRoots(options);
  return withPackageStateLock(roots.stateRoot, async () => {
    await ensurePackageState(roots);
    return recoverLocalPackageTransactionsUnlocked(roots);
  });
}

function normalizeRoots(options) {
  const sourceRegistryRoot = requiredAbsolutePath(options?.sourceRegistryRoot, "sourceRegistryRoot");
  const activeRegistryRoot = requiredAbsolutePath(options?.activeRegistryRoot, "activeRegistryRoot");
  const libraryRoot = requiredAbsolutePath(options?.libraryRoot, "libraryRoot");
  const stateRoot = requiredAbsolutePath(options?.stateRoot, "stateRoot");
  return {
    sourceRegistryRoot: path.resolve(sourceRegistryRoot),
    activeRegistryRoot: path.resolve(activeRegistryRoot),
    libraryRoot: path.resolve(libraryRoot),
    stateRoot: path.resolve(stateRoot),
    receiptsRoot: path.join(path.resolve(stateRoot), "receipts"),
    transactionsRoot: path.join(path.resolve(stateRoot), "transactions"),
    publication: options?.publication,
  };
}

async function ensurePackageState(roots) {
  await requirePlainDirectory(roots.libraryRoot, roots.libraryRoot);
  await fs.mkdir(roots.activeRegistryRoot, { recursive: true, mode: 0o700 });
  await requirePlainDirectory(roots.activeRegistryRoot, roots.activeRegistryRoot);
  for (const directory of [roots.stateRoot, roots.receiptsRoot, roots.transactionsRoot]) {
    await createPrivateDirectory(directory);
    await requirePlainDirectory(directory, directory);
  }
}

async function loadLocalPackageLibrary(roots) {
  const errors = [];
  const explicit = await readExplicitPackageManifests(roots.libraryRoot, errors);
  if (errors.length) throw new Error(`local package library has invalid explicit manifests: ${errors.join("; ")}`);
  const claimedOwners = new Set(explicit.flatMap((entry) => entry.manifest.members.map(memberKey)));
  const synthesizedApplications = await synthesizeApplicationPackages(
    roots.sourceRegistryRoot,
    claimedOwners,
    errors,
  );
  for (const entry of synthesizedApplications) {
    for (const member of entry.manifest.members) claimedOwners.add(memberKey(member));
  }
  const synthesizedDrivers = await synthesizeDriverPackages(
    roots.sourceRegistryRoot,
    claimedOwners,
    errors,
  );
  const packages = [...explicit, ...synthesizedApplications, ...synthesizedDrivers]
    .sort((left, right) => left.manifest.id.localeCompare(right.manifest.id));
  validatePackageOwnership(packages);
  await boundedEach(packages, async (entry) => {
    entry.manifest = await withApplicationConfiguration(roots.sourceRegistryRoot, entry.manifest);
  });
  const packs = await readApplicationPacks(roots.libraryRoot, packages, errors);
  return { packages, packs, errors };
}

async function readExplicitPackageManifests(libraryRoot, errors) {
  const root = path.join(libraryRoot, "packages");
  const entries = (await readOptionalDirectory(root)).filter((entry) => entry.isFile() && entry.name.endsWith(".json"));
  const results = new Array(entries.length);
  await boundedEach(entries, async (entry, index) => {
    const file = path.join(root, entry.name);
    try {
      const document = await readJsonDocument(file, `local package manifest ${entry.name}`);
      const manifest = parsePackageManifest(document.value, file);
      if (`${manifest.id}.json` !== entry.name) {
        throw new Error(`local package manifest file name disagrees with id '${manifest.id}': ${file}`);
      }
      results[index] = { manifest, manifestDigest: document.digest, definitionDigest: document.digest, file, source: "explicit" };
    } catch (error) {
      results[index] = { error: errorMessage(error) };
    }
  });
  const manifests = [];
  for (const result of results) {
    if ("error" in result) errors.push(result.error);
    else manifests.push(result);
  }
  return manifests;
}

async function withApplicationConfiguration(sourceRegistryRoot, manifest) {
  let configured = null;
  for (const member of manifest.members.filter((member) => member.registry_kind === "interface")) {
    const file = path.join(memberPath(sourceRegistryRoot, member), "application.json");
    if (!await pathExists(file)) continue;
    const document = await readJsonDocument(file, `package Application setup '${member.owner}'`);
    const application = parseApplicationManifest(document.value, member.owner, file);
    for (const field of application.setup.fields) {
      configured ??= structuredClone(manifest);
      const target = configured.members.find((candidate) => candidate.registry_kind === "interface" && candidate.owner === field.interface);
      if (!target) throw new Error(`Application setup '${member.owner}' has no package member '${field.interface}'`);
      target.configuration ??= [];
      let configuration = target.configuration.find((entry) => entry.path === "interface.json");
      if (!configuration) { configuration = { path: "interface.json", fields: [] }; target.configuration.push(configuration); }
      configuration.fields.push({ pointer: field.pointer, schema: { type: "string" } });
    }
  }
  return configured ? parsePackageManifest(configured, `configuration:${manifest.id}`) : manifest;
}

async function synthesizeApplicationPackages(sourceRegistryRoot, claimedOwners, errors) {
  const root = path.join(sourceRegistryRoot, "interface");
  const entries = await readOptionalDirectory(root);
  const packages = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !SAFE_ID.test(entry.name) || claimedOwners.has(`interface/${entry.name}`)) continue;
    const file = path.join(root, entry.name, "application.json");
    if (!await pathExists(file)) continue;
    try {
      const document = await readJsonDocument(file, `application manifest ${entry.name}`);
      const application = parseApplicationManifest(document.value, entry.name, file);
      const members = application.interfaces.map((owner) => ({
        registry_kind: "interface",
        owner,
        ...(owner === entry.name ? { primary: true } : {}),
      }));
      if (members.some((member) => claimedOwners.has(memberKey(member)))) continue;
      const manifest = parsePackageManifest({
        schema: "octopus.local_package",
        schema_version: 1,
        id: application.id,
        version: application.version,
        product_kind: "application",
        product_id: application.id,
        release_status: "optional",
        display: {
          name: application.name,
          description: application.description,
          developer: application.developer,
          category: application.category,
          ...(application.icon ? { icon: application.icon } : {}),
        },
        members,
      }, file);
      packages.push({
        manifest,
        manifestDigest: hashJson(manifest),
        definitionDigest: document.digest,
        file,
        source: "application_manifest",
      });
    } catch (error) {
      errors.push(errorMessage(error));
    }
  }
  return packages;
}

async function synthesizeDriverPackages(sourceRegistryRoot, claimedOwners, errors) {
  const kindRoot = path.join(sourceRegistryRoot, "worker_environment_kind");
  const toolRoot = path.join(sourceRegistryRoot, "tool");
  const kindEntries = await readOptionalDirectory(kindRoot);
  const toolEntries = await readOptionalDirectory(toolRoot);
  const tools = [];
  for (const entry of toolEntries) {
    if (!entry.isDirectory() || !SAFE_ID.test(entry.name)) continue;
    const file = path.join(toolRoot, entry.name, "tool.json");
    if (!await pathExists(file)) continue;
    try {
      const document = await readJsonDocument(file, `tool descriptor ${entry.name}`);
      const id = requiredId(document.value?.id, `tool descriptor ${entry.name} id`);
      if (id !== entry.name || !Array.isArray(document.value?.supported_worker_environment_kinds)) {
        throw new Error(`tool descriptor '${entry.name}' has invalid ownership`);
      }
      tools.push({ id, interface: requiredId(document.value?.interface, `tool '${id}' interface`), document: document.value });
    } catch (error) {
      errors.push(errorMessage(error));
    }
  }
  const packages = [];
  for (const entry of kindEntries) {
    if (!entry.isDirectory() || !SAFE_ID.test(entry.name)) continue;
    const file = path.join(kindRoot, entry.name, "worker_environment_kind.json");
    if (!await pathExists(file)) continue;
    try {
      const document = await readJsonDocument(file, `worker environment kind ${entry.name}`);
      const descriptor = document.value;
      const identity = [
        descriptor?.worker_environment_kind_id,
        descriptor?.worker_environment_kind,
        descriptor?.kind,
        descriptor?.id,
      ].map(stringValue).find(Boolean);
      if (identity !== entry.name) throw new Error(`worker environment kind '${entry.name}' has drifted identity`);
      const ownedTools = tools.filter((tool) => (
        tool.document.supported_worker_environment_kinds.map(stringValue).includes(entry.name)
      ));
      const members = [
        { registry_kind: "worker_environment_kind", owner: entry.name, primary: true },
        ...ownedTools.map((tool) => ({ registry_kind: "tool", owner: tool.id })),
        ...[...new Set(ownedTools.map((tool) => tool.interface))].sort()
          .map((owner) => ({ registry_kind: "interface", owner })),
      ];
      if (members.some((member) => claimedOwners.has(memberKey(member)))) continue;
      const manifest = parsePackageManifest({
        schema: "octopus.local_package",
        schema_version: 1,
        id: `driver.${entry.name}`,
        version: "1.0.0",
        product_kind: "driver",
        product_id: entry.name,
        release_status: "optional",
        display: {
          name: humanizeId(entry.name),
          description: driverDescription(descriptor),
          developer: "Octopus",
          category: "worker_environment",
          icon: "environment",
        },
        members,
      }, file);
      packages.push({
        manifest,
        manifestDigest: hashJson(manifest),
        definitionDigest: document.digest,
        file,
        source: "worker_environment_kind",
        productMetadata: {
          descriptor,
          tool_ids: ownedTools.map((tool) => tool.id).sort(),
          door_interfaces: [...new Set(ownedTools.map((tool) => tool.interface))].sort(),
        },
      });
    } catch (error) {
      errors.push(errorMessage(error));
    }
  }
  return packages;
}

async function readApplicationPacks(libraryRoot, packages, errors) {
  const root = path.join(libraryRoot, "packs");
  const entries = await readOptionalDirectory(root);
  const available = new Set(packages.map((entry) => entry.manifest.id));
  const packageById = new Map(packages.map((entry) => [entry.manifest.id, entry.manifest]));
  const packs = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const file = path.join(root, entry.name);
    try {
      const document = await readJsonDocument(file, `local Application Pack ${entry.name}`);
      const pack = parseApplicationPack(document.value, file);
      if (`${pack.id}.json` !== entry.name) throw new Error(`Application Pack file name disagrees with id '${pack.id}'`);
      const repeated = repeatedValues(pack.components.map((component) => component.package_id));
      if (repeated.length) throw new Error(`Application Pack '${pack.id}' repeats packages: ${repeated.join(", ")}`);
      const unresolved = pack.components
        .map((component) => component.package_id)
        .filter((packageId) => !available.has(packageId));
      if (unresolved.length) throw new Error(`Application Pack '${pack.id}' has unavailable packages: ${unresolved.join(", ")}`);
      validatePackWorkspaceSetup(pack, packageById);
      packs.push({ pack, packDigest: document.digest, file });
    } catch (error) {
      errors.push(errorMessage(error));
    }
  }
  return packs.sort((left, right) => left.pack.id.localeCompare(right.pack.id));
}

function validatePackWorkspaceSetup(pack, packageById) {
  if (!pack.workspace_setup) return;
  const componentIds = new Set(pack.components.map((component) => component.package_id));
  const componentPackages = [...componentIds].map((packageId) => packageById.get(packageId));
  const interfaceOwners = new Set(componentPackages.flatMap((manifest) => manifest.members
    .filter((member) => member.registry_kind === "interface")
    .map((member) => member.owner)));
  const artifactOwners = new Set(componentPackages.flatMap((manifest) => manifest.members
    .filter((member) => member.registry_kind === "artifact")
    .map((member) => member.owner)));
  const driverNames = new Set(componentPackages
    .filter((manifest) => manifest.product_kind === "driver")
    .map((manifest) => manifest.product_id));
  for (const [field, interfaceId] of [
    ["home.provider_interface_id", pack.workspace_setup.home.provider_interface_id],
    ["home.worker_interface_id", pack.workspace_setup.home.worker_interface_id],
    ["task.worker_interface_id", pack.workspace_setup.task.worker_interface_id],
  ]) {
    if (!interfaceOwners.has(interfaceId)) {
      throw new Error(`Application Pack '${pack.id}' workspace_setup.${field} is not supplied by a component`);
    }
  }
  const homeProviderIds = pack.workspace_setup.home.provider_interface_ids;
  if (homeProviderIds !== undefined) {
    if (!homeProviderIds.includes(pack.workspace_setup.home.provider_interface_id)) {
      throw new Error(`Application Pack '${pack.id}' workspace_setup.home.provider_interface_ids must include provider_interface_id`);
    }
    for (const interfaceId of homeProviderIds) {
      if (!interfaceOwners.has(interfaceId)) {
        throw new Error(`Application Pack '${pack.id}' workspace_setup.home.provider_interface_ids '${interfaceId}' is not supplied by a component`);
      }
    }
  }
  const homeVoice = pack.workspace_setup.home.voice;
  if (homeVoice !== undefined) {
    if (!interfaceOwners.has(homeVoice.provider_interface_id)) {
      throw new Error(`Application Pack '${pack.id}' workspace_setup.home.voice.provider_interface_id is not supplied by a component`);
    }
    if (homeVoice.shared_auth_provider_interface_id !== undefined && !interfaceOwners.has(homeVoice.shared_auth_provider_interface_id)) {
      throw new Error(`Application Pack '${pack.id}' workspace_setup.home.voice.shared_auth_provider_interface_id is not supplied by a component`);
    }
  }
  for (const binding of [...pack.workspace_setup.home.context_artifact_bindings, ...pack.workspace_setup.task.context_artifact_bindings]) {
    if (!artifactOwners.has(binding.id)) {
      throw new Error(`Application Pack '${pack.id}' workspace context artifact '${binding.id}' is not supplied by a component`);
    }
  }
  for (const kind of [...pack.workspace_setup.home.selected_worker_environment_kinds, ...pack.workspace_setup.task.selected_worker_environment_kinds]) {
    if (!driverNames.has(kind)) {
      throw new Error(`Application Pack '${pack.id}' workspace worker environment '${kind}' is not supplied by a Driver component`);
    }
  }
  const additions = pack.workspace_setup.additions;
  if (additions !== undefined) {
    if (!artifactOwners.has(additions.library_artifact_id)) {
      throw new Error(`Application Pack '${pack.id}' workspace_setup.additions.library_artifact_id is not supplied by a component`);
    }
    if (!interfaceOwners.has(additions.trigger_template_interface_id)) {
      throw new Error(`Application Pack '${pack.id}' workspace_setup.additions.trigger_template_interface_id is not supplied by a component`);
    }
  }
  const projectDefaults = pack.workspace_setup.project_defaults.map((entry) => entry.package_id);
  const repeatedDefaults = repeatedValues(projectDefaults);
  if (repeatedDefaults.length) {
    throw new Error(`Application Pack '${pack.id}' repeats project defaults: ${repeatedDefaults.join(", ")}`);
  }
  const unknownDefaults = projectDefaults.filter((packageId) => !componentIds.has(packageId));
  if (unknownDefaults.length) {
    throw new Error(`Application Pack '${pack.id}' has project defaults outside its components: ${unknownDefaults.join(", ")}`);
  }
  const triggerIds = new Set();
  const memberOwners = new Set([...packageById.values()].flatMap((manifest) => manifest.members.map((member) => member.owner)));
  for (const trigger of pack.workspace_setup.triggers ?? []) {
    const owner = packageById.get(trigger.package_id);
    if (!componentIds.has(trigger.package_id) || !owner?.members.some((member) => member.registry_kind === "interface" && member.owner === trigger.template_interface_id)) {
      throw new Error(`Application Pack '${pack.id}' trigger '${trigger.interface_id}' template is not an interface of its component package`);
    }
    if (triggerIds.has(trigger.interface_id) || memberOwners.has(trigger.interface_id)) {
      throw new Error(`Application Pack '${pack.id}' trigger '${trigger.interface_id}' must name a new interface once`);
    }
    triggerIds.add(trigger.interface_id);
    if (!interfaceOwners.has(trigger.task.worker_interface_id)
        || trigger.task.context_artifact_bindings.some((binding) => !artifactOwners.has(binding.id))
        || trigger.task.selected_worker_environment_kinds.some((kind) => !driverNames.has(kind))) {
      throw new Error(`Application Pack '${pack.id}' trigger '${trigger.interface_id}' task is outside its component closure`);
    }
  }
  const presetIds = new Set();
  for (const preset of pack.workspace_setup.agent_presets ?? []) {
    if (presetIds.has(preset.id)) throw new Error(`Application Pack '${pack.id}' repeats Agent preset '${preset.id}'`);
    presetIds.add(preset.id);
    if (!componentIds.has(preset.component_package_id)
        || !interfaceOwners.has(preset.worker_interface_id)
        || !interfaceOwners.has(preset.provider_interface_id)
        || preset.context_artifact_bindings.some((binding) => !artifactOwners.has(binding.id))
        || preset.selected_worker_environment_kinds.some((kind) => !driverNames.has(kind))
        || preset.selected_application_ids.some((id) => !componentPackages.some((entry) => entry.product_kind === "application" && entry.product_id === id))) {
      throw new Error(`Application Pack '${pack.id}' Agent preset '${preset.id}' is outside its component closure`);
    }
  }
}

async function withInstalledAgentPreset(options, choice, operation) {
  const roots = normalizeRoots(options);
  return withPackageStateLock(roots.stateRoot, async () => {
    const library = await loadLocalPackageLibrary(roots);
    const packId = requiredId(choice?.packId, "Agent preset pack");
    const presetId = requiredId(choice?.presetId, "Agent preset");
    const pack = library.packs.find((entry) => entry.pack.id === packId);
    if (!pack || !DIGEST.test(choice.expectedPackManifestDigest ?? "") || pack.packDigest !== choice.expectedPackManifestDigest) {
      throw new Error("Agent preset pack changed or is unavailable");
    }
    const recipe = pack.pack.workspace_setup?.agent_presets?.find((entry) => entry.id === presetId);
    if (!recipe) throw new Error(`Pack '${packId}' does not declare Agent preset '${presetId}'`);
    const documents = [];
    const read = async (kind, owner, name) => {
      const directory = await realPlainDirectory(path.join(roots.activeRegistryRoot, kind, owner), `Agent preset ${kind}/${owner}`);
      if (directory !== path.join(roots.activeRegistryRoot, kind, owner)) throw new Error("Agent preset owner is not canonical");
      const file = path.join(directory, name);
      const document = await readJsonDocument(file, `Agent preset ${owner}/${name}`);
      documents.push({ file, digest: document.digest });
      return document.value;
    };
    const sourceInterface = await read("interface", recipe.worker_interface_id, "interface.json");
    const sourcePolicy = await read("interface", recipe.worker_interface_id, "policy.json");
    if (sourceInterface.id !== recipe.worker_interface_id || sourceInterface.interface_type !== "system" || sourceInterface.role !== "worker"
        || sourcePolicy.id !== recipe.worker_interface_id || !isRecord(sourcePolicy.ceiling) || !Array.isArray(sourcePolicy.role_artifacts)) {
      throw new Error("Agent preset source must be an exact worker pin with a policy");
    }
    const dependencies = [{ registry_kind: "interface", owner: recipe.worker_interface_id }];
    for (const [field, kind, values] of [
      ["tools", "tool", sourcePolicy.ceiling.tools],
      ["wek", "worker_environment_kind", sourcePolicy.ceiling.wek],
      ["mark_outcomes", "mark", sourcePolicy.ceiling.mark_outcomes],
      ["role_artifacts", "artifact", sourcePolicy.role_artifacts],
    ]) {
      if (!Array.isArray(values)) throw new Error(`Agent preset source ${field} is malformed`);
      for (const owner of values) dependencies.push({ registry_kind: kind, owner: requiredId(owner, `Agent preset ${field}`) });
    }
    for (const binding of recipe.context_artifact_bindings) dependencies.push({ registry_kind: "artifact", owner: binding.id });
    if (sourcePolicy.role_artifacts.some((id) => !recipe.context_artifact_bindings.some((binding) => binding.id === id))) {
      throw new Error("Agent preset omits a source worker role artifact");
    }
    const packageIds = new Set([recipe.component_package_id]);
    for (const dependency of dependencies) {
      const owners = library.packages.filter((entry) => entry.manifest.members.some((member) => memberKey(member) === memberKey(dependency)));
      if (owners.length !== 1 || !pack.pack.components.some((component) => component.package_id === owners[0].manifest.id)) {
        throw new Error(`Agent preset dependency '${memberKey(dependency)}' has no exact pack owner`);
      }
      packageIds.add(owners[0].manifest.id);
    }
    const reuseCache = options?.reuseVerifiedCache === true;
    const verify = async () => {
      const currentPack = await readJsonDocument(pack.file, "Agent preset pack");
      if (currentPack.digest !== pack.packDigest) throw new Error("Agent preset pack changed during authoring");
      for (const entry of packageDependencyOrder(library, [...packageIds])) {
        const id = entry.manifest.id;
        if (entry.source === "explicit" && (await readJsonDocument(entry.file, `Agent preset dependency '${id}'`)).digest !== entry.manifestDigest) throw new Error(`Agent preset dependency manifest '${id}' changed during authoring`);
        const source = await snapshotPackageSource(roots, entry.manifest, { fresh: !reuseCache, library });
        const state = await readPackageState(roots, entry.manifest, source, { cacheActive: reuseCache });
        const record = packageCatalogRecord(entry, source, state);
        if (!record.installed || record.receipt_state !== "valid") throw new Error(`Agent preset requires verified installed package '${id}'`);
      }
      for (const document of documents) {
        if ((await readJsonDocument(document.file, "Agent preset source")).digest !== document.digest) throw new Error("Agent preset source changed during authoring");
      }
    };
    await verify();
    return operation({ recipe: structuredClone(recipe), sourceInterface, sourcePolicy, verify });
  });
}

function parsePackageManifest(value, file) {
  if (!validatePackageManifest(value)) throw schemaError(`local package manifest ${file}`, validatePackageManifest.errors);
  const manifest = structuredClone(value);
  const memberKeys = manifest.members.map(memberKey);
  const repeated = repeatedValues(memberKeys);
  if (repeated.length) throw new Error(`local package '${manifest.id}' repeats registry owners: ${repeated.join(", ")}`);
  if (manifest.members.filter((member) => member.primary === true).length > 1) {
    throw new Error(`local package '${manifest.id}' has more than one primary owner`);
  }
  if (!PACKAGE_KINDS.has(manifest.product_kind)) throw new Error(`local package '${manifest.id}' has invalid product kind`);
  for (const member of manifest.members) {
    const label = `${manifest.id}:${memberKey(member)}`;
    validateConfigurationOwnership(member.configuration ?? [], label, member.registry_kind);
    validateDataDirectoryOwnership(member, label);
    if (member.application_host === true && (member.registry_kind !== "interface"
      || !Object.values(APPLICATION_HOST_FIELDS).every((pointer) => (member.configuration ?? []).some((entry) => entry.path === "policy.json"
        && entry.fields.some((field) => field.pointer === pointer))))) {
      throw new Error(`${label} hosts applications only as a worker whose policy.json configures ${Object.values(APPLICATION_HOST_FIELDS).map((pointer) => `'${pointer}'`).join(", ")}`);
    }
  }
  return manifest;
}

async function installedApplicationHosts(roots, library) {
  const installed = [];
  const hosts = [];
  for (const entry of library.packages) {
    const receipt = await readReceipt(roots, entry.manifest.id);
    if (!receipt) continue;
    installed.push(entry);
    for (const member of entry.manifest.members.filter((candidate) => candidate.application_host === true)) {
      const baseline = receipt.members.find((candidate) => memberKey(candidate) === memberKey(member));
      if (!baseline) throw new Error(`Package owner '${memberKey(member)}' configuration contract changed; initialize a fresh Home`);
      assertCurrentConfiguration(member, baseline);
      if (!Object.values(APPLICATION_HOST_FIELDS).every((pointer) => (baseline.configuration ?? []).some((configured) => configured.path === "policy.json"
        && configured.fields.some((field) => field.pointer === pointer)))) {
        throw new Error(`Package owner '${memberKey(member)}' configuration contract changed; initialize a fresh Home`);
      }
      hosts.push({ member, packageId: entry.manifest.id });
    }
  }
  return { installed, hosts };
}

async function syncApplicationHosts(roots, library, operationId, reviewed) {
  const { installed, hosts } = await installedApplicationHosts(roots, library);
  if (!hosts.length) return;
  const fields = Object.keys(APPLICATION_HOST_FIELDS);
  const grants = async (entry) => {
    const grant = Object.fromEntries(fields.map((field) => [field, []]));
    for (const member of entry.manifest.members.filter((candidate) => candidate.registry_kind === "interface")) {
      const file = path.join(memberPath(roots.sourceRegistryRoot, member), "application.json");
      if (!await pathExists(file)) continue;
      const application = parseApplicationManifest((await readJsonDocument(file, `application manifest ${member.owner}`)).value, member.owner, file);
      grant.interfaces.push(...application.interfaces);
      for (const capability of application.task_capabilities.tools) {
        grant.interfaces.push(capability.interface);
        grant.tools.push(capability.tool);
        grant.wek.push(capability.worker_environment_kind);
      }
    }
    return grant;
  };
  const known = Object.fromEntries(fields.map((field) => [field, new Set()]));
  const present = Object.fromEntries(fields.map((field) => [field, new Set()]));
  for (const entry of library.packages.filter((candidate) => candidate.manifest.product_kind === "application")) {
    const grant = await grants(entry);
    for (const field of fields) {
      for (const id of grant[field]) known[field].add(id);
      if (installed.includes(entry)) for (const id of grant[field]) present[field].add(id);
    }
  }
  const axes = { interface: "interfaces", tool: "tools", worker_environment_kind: "wek" };
  const driverOwners = Object.fromEntries(fields.map(field => [field, new Map()]));
  for (const entry of library.packages.filter(({ manifest }) => manifest.product_kind === "driver"
    && manifest.members.some(m => m.primary && m.registry_kind === "worker_environment_kind"))) {
    for (const member of entry.manifest.members) {
      const field = axes[member.registry_kind];
      if (field) driverOwners[field].set(member.owner, entry);
    }
  }
  const publisher = packagePublisher(roots);
  for (const { member: host, packageId } of hosts) {
    const required = new Set(packageDependencyOrder(library, [packageId]));
    const source = (await readJsonDocument(path.join(memberPath(roots.sourceRegistryRoot, host), "policy.json"),
      `application host source policy ${host.owner}`)).value?.ceiling ?? {};
    const file = path.join(memberPath(roots.activeRegistryRoot, host), "policy.json");
    const document = await readJsonDocument(file, `application host policy ${host.owner}`);
    const policy = structuredClone(document.value);
    let changed = false;
    for (const field of fields) {
      const current = policy?.ceiling?.[field];
      if (!Array.isArray(current) || current.some((id) => typeof id !== "string")) {
        throw new Error(`Application host '${host.owner}' has no ${field} ceiling`);
      }
      const baseline = new Set(Array.isArray(source[field]) ? source[field] : []);
      const available = new Set(present[field]);
      const absent = new Set();
      for (const id of baseline) {
        const driver = driverOwners[field].get(id);
        if (!driver || required.has(driver)) continue;
        if (!installed.includes(driver)) absent.add(id);
        else if (reviewed.includes(driver)) available.add(id);
      }
      const kept = current.filter(id => available.has(id)
        || (!absent.has(id) && (!known[field].has(id) || baseline.has(id))));
      const next = [...kept, ...[...available].filter(id => !kept.includes(id)).sort()];
      if (next.length === current.length && next.every((id, index) => id === current[index])) continue;
      policy.ceiling[field] = next;
      changed = true;
    }
    if (!changed) continue;
    await publisher.publishFiles([{
      filePath: file,
      operationId: `package:${operationId}:application-host:${host.owner}`,
      expectedBeforeHash: document.digest,
      content: `${JSON.stringify(policy, null, 2)}\n`,
    }]);
  }
}

function validateDataDirectoryOwnership(member, label) {
  const directories = [];
  for (const directory of member.data_directories ?? []) {
    if (path.posix.isAbsolute(directory) || path.win32.isAbsolute(directory)
      || path.posix.normalize(directory) !== directory
      || directory.split("/").some(component => !component || component === "." || component === ".."
        || /[\\\u0000-\u001f:]/.test(component) || SOURCE_EXCLUDES.has(component))) {
      throw new Error(`${label} has an invalid data directory '${directory}'`);
    }
    if (directories.some(other => directory === other || directory.startsWith(`${other}/`) || other.startsWith(`${directory}/`))) {
      throw new Error(`${label} has overlapping data directories at '${directory}'`);
    }
    if ((member.configuration ?? []).some(entry => entry.path.startsWith(`${directory}/`))) {
      throw new Error(`${label} data directory '${directory}' overlaps configuration ownership`);
    }
    directories.push(directory);
  }
}

function isMemberDataPath(member, relative) {
  return (member.data_directories ?? []).some(directory => relative.startsWith(`${directory}/`));
}

function isMemberDataDirectory(member, relative) {
  return (member.data_directories ?? []).some(directory => relative === directory || relative.startsWith(`${directory}/`));
}

// Installed files under a declared data directory that the package does not ship are installation data:
// they are not local changes, and repair carries them into the replacement owner unchanged.
function memberRuntimeData(member, active) {
  if (!active?.present) return { files: [], directories: [] };
  const shipped = new Set(member.files.map(file => snapshotRelativePath(file.relative_path)));
  return {
    files: active.files.filter(file => {
      const relative = snapshotRelativePath(file.relative_path);
      return !shipped.has(relative) && isMemberDataPath(member, relative);
    }),
    directories: active.directories.filter(directory => isMemberDataDirectory(member, snapshotRelativePath(directory))),
  };
}

function validateMemberDataPaths(member, snapshot) {
  for (const absolute of snapshot.excludedEntries) {
    const relative = snapshotRelativePath(path.relative(snapshot.root, absolute));
    if (isMemberDataPath(member, relative)) {
      throw new Error(`Package owner '${memberKey(member)}' has an excluded data entry without materialization proof at '${relative}'`);
    }
  }
  for (const file of snapshot.files) {
    const relative = snapshotRelativePath(file.relative_path);
    if ((member.data_directories ?? []).some(directory => directory === relative || directory.startsWith(`${relative}/`))) {
      throw new Error(`Package owner '${memberKey(member)}' data directory is a file at '${relative}'`);
    }
  }
}

function validateConfigurationOwnership(configuration, label, registryKind) {
  const paths = new Set();
  for (const entry of configuration) {
    const relative = configurationPath(entry.path);
    if (paths.has(relative)) throw new Error(`${label} repeats configuration file '${relative}'`);
    paths.add(relative);
    const pointers = [];
    for (const field of entry.fields) {
      const components = configurationPointer(field.pointer);
      if (entry.path === `${registryKind}.json` && ["id", "worker_environment_kind_id"].includes(components[0])) {
        throw new Error(`${label} configuration cannot change registry identity at '${field.pointer}'`);
      }
      if (pointers.some((other) => other.every((value, index) => components[index] === value)
        || components.every((value, index) => other[index] === value))) {
        throw new Error(`${label} has overlapping configuration ownership at '${field.pointer}'`);
      }
      pointers.push(components);
      configurationValidator(field.schema);
    }
  }
}

function configurationPath(value) {
  if (typeof value !== "string" || path.extname(value) !== ".json"
    || value.split("/").some((component) => !component || component === "." || component === ".." || component.includes("\\") || component.includes("\0"))) {
    throw new Error(`invalid package configuration path '${value}'`);
  }
  return value;
}

function configurationPointer(value) {
  if (typeof value !== "string" || !value.startsWith("/") || /~(?![01])/.test(value)) {
    throw new Error(`invalid package configuration pointer '${value}'`);
  }
  const components = value.slice(1).split("/").map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"));
  if (components.some((part) => !part || ["__proto__", "prototype", "constructor"].includes(part))) {
    throw new Error(`invalid package configuration pointer '${value}'`);
  }
  return components;
}

function configurationValidator(schema) {
  const key = stableJson(schema);
  if (key.length > 8192) throw new Error("package configuration schema exceeds its bound");
  if (!configurationValidators.has(key)) {
    if (configurationValidators.size >= 128) configurationValidators.clear();
    configurationValidators.set(key, validators.compile(schema));
  }
  return configurationValidators.get(key);
}

function configurationSlot(document, pointer, allowMissingParents = false) {
  const components = configurationPointer(pointer);
  const key = components.at(-1);
  let parent = document;
  for (const component of components.slice(0, -1)) {
    if (!isRecord(parent) && !Array.isArray(parent)) {
      if (allowMissingParents) return { parent: null, key, present: false, value: undefined };
      throw new Error(`package configuration field has no object parent at '${pointer}'`);
    }
    if (!Object.hasOwn(parent, component)) {
      if (allowMissingParents && isRecord(parent)) return { parent: null, key, present: false, value: undefined };
      throw new Error(`package configuration parent is missing at '${pointer}'`);
    }
    parent = parent[component];
  }
  if (!isRecord(parent)) {
    if (allowMissingParents) return { parent: null, key, present: false, value: undefined };
    throw new Error(`package configuration field has no object parent at '${pointer}'`);
  }
  return { parent, key, present: Object.hasOwn(parent, key), value: parent[key] };
}

async function projectMemberConfiguration(snapshot, configuration = [], options = {}) {
  const baselineByPath = options.baselineConfiguration !== undefined
    ? configurationFieldMap(options.baselineConfiguration)
    : null;
  const projectedFiles = new Map();
  for (const entry of configuration) {
    const baselineFields = baselineByPath?.get(entry.path) ?? null;
    const isAddedFile = baselineByPath !== null && baselineFields === null;
    const file = snapshotFile(snapshot, entry.path);
    if (!file) {
      if (isAddedFile) continue;
      throw new Error(`package configuration file '${entry.path}' is missing`);
    }
    if (file.size > MAX_CONFIGURATION_BYTES || file.mode & 0o111) throw new Error(`package configuration file '${entry.path}' exceeds its data boundary`);
    const document = await readSnapshotJson(file, `package configuration '${entry.path}'`);
    if (!isRecord(document)) throw new Error(`package configuration '${entry.path}' must be a JSON object`);
    const owned = structuredClone(document);
    const fields = [];
    const invalidAddedPointers = [];
    for (const field of entry.fields) {
      const isAddedField = baselineByPath !== null && !baselineFields?.has(field.pointer);
      const slot = configurationSlot(document, field.pointer, isAddedField);
      const validate = configurationValidator(field.schema);
      let valid = true;
      if (slot.present && !validate(slot.value)) {
        if (!isAddedField) {
          throw schemaError(`package configuration '${entry.path}${field.pointer}'`, validate.errors);
        }
        valid = false;
        invalidAddedPointers.push(field.pointer);
      }
      const ownedSlot = configurationSlot(owned, field.pointer, isAddedField);
      if (ownedSlot.present) delete ownedSlot.parent[ownedSlot.key];
      fields.push({ pointer: field.pointer, present: slot.present, ...(slot.present ? { value: slot.value } : {}), ...(valid ? {} : { invalid: true }) });
    }
    const body = Buffer.from(stableJson(owned));
    projectedFiles.set(entry.path, {
      document,
      fields,
      owned_sha256: sha256Bytes(body),
      owned_size: body.byteLength,
      configuration_digest: hashJson(entry),
      ...(invalidAddedPointers.length ? { invalid_added_pointers: invalidAddedPointers } : {}),
    });
  }
  return {
    ...snapshot,
    configuration,
    projectedFiles,
    contentDigest: snapshotDigest(snapshot.files.map((file) => {
      const projected = projectedFiles.get(snapshotRelativePath(file.relative_path));
      return projected ? { ...file, size: projected.owned_size, sha256: projected.owned_sha256 } : file;
    })),
  };
}

function sha256Bytes(body) {
  return crypto.createHash("sha256").update(body).digest("hex");
}

function snapshotDigest(files) {
  return hashJson(files.map((file) => ({
    path: snapshotRelativePath(file.relative_path), size: file.size, mode: file.mode, sha256: file.sha256,
  })));
}

function parseApplicationPack(value, file) {
  if (!validateApplicationPack(value)) throw schemaError(`local Application Pack ${file}`, validateApplicationPack.errors);
  return structuredClone(value);
}

function parseApplicationManifest(value, owner, file) {
  if (!isRecord(value) || value.schema_version !== 3 || value.id !== owner) {
    throw new Error(`application manifest does not satisfy schema v3: ${file}`);
  }
  for (const key of ["name", "description", "developer", "version", "category"]) {
    if (!stringValue(value[key])) throw new Error(`application manifest '${owner}' has no ${key}`);
  }
  if (!["connector", "plugin", "artifact", "provider"].includes(value.category)) {
    throw new Error(`application manifest '${owner}' has invalid category '${value.category}'`);
  }
  if (!Array.isArray(value.interfaces) || value.interfaces.length === 0) {
    throw new Error(`application manifest '${owner}' has no interfaces`);
  }
  const interfaces = value.interfaces.map((candidate, index) => requiredId(candidate, `application '${owner}' interface ${index}`));
  if (!interfaces.includes(owner) || new Set(interfaces).size !== interfaces.length) {
    throw new Error(`application manifest '${owner}' has invalid owner membership`);
  }
  const taskCapabilities = parseApplicationTaskCapabilities(value.task_capabilities, owner, file);
  const setup = parseApplicationSetup(value.setup, interfaces, owner, file);
  return {
    id: owner,
    name: value.name,
    description: value.description,
    developer: value.developer,
    version: value.version,
    category: value.category,
    icon: stringValue(value.icon),
    interfaces,
    task_capabilities: taskCapabilities,
    setup,
  };
}

function parseApplicationTaskCapabilities(value, owner, file) {
  if (value === undefined) return { tools: [] };
  if (!isRecord(value) || Object.keys(value).some((key) => key !== "tools")) {
    throw new Error(`application manifest '${owner}' has invalid task_capabilities: ${file}`);
  }
  if (!Array.isArray(value.tools)) {
    throw new Error(`application manifest '${owner}' has invalid task capability lists: ${file}`);
  }
  const tools = value.tools.map((entry, index) => {
    if (
      !isRecord(entry)
      || Object.keys(entry).sort().join("\0") !== ["interface", "tool", "worker_environment_kind"].join("\0")
    ) {
      throw new Error(`application manifest '${owner}' task capability tool ${index} is invalid`);
    }
    return {
      tool: requiredId(entry.tool, `application '${owner}' task capability tool ${index}`),
      interface: requiredId(entry.interface, `application '${owner}' task capability interface ${index}`),
      worker_environment_kind: requiredId(
        entry.worker_environment_kind,
        `application '${owner}' task capability worker environment ${index}`,
      ),
    };
  });
  if (new Set(tools.map((tool) => tool.tool)).size !== tools.length) {
    throw new Error(`application manifest '${owner}' repeats a task capability tool`);
  }
  return { tools };
}

function parseApplicationSetup(value, interfaces, owner, file) {
  if (value === undefined) return { fields: [] };
  if (!isRecord(value) || Object.keys(value).some((key) => key !== "fields") || !Array.isArray(value.fields)) {
    throw new Error(`application manifest '${owner}' has invalid setup: ${file}`);
  }
  const interfaceIds = new Set(interfaces);
  const fields = value.fields.map((entry, index) => {
    const presentation = ["placeholder", "help"].filter((key) => isRecord(entry) && Object.prototype.hasOwnProperty.call(entry, key));
    if (
      !isRecord(entry)
      || Object.keys(entry).filter((key) => !presentation.includes(key)).sort().join("\0") !== ["interface", "kind", "label", "pointer", "required"].join("\0")
      || presentation.some((key) => (
        typeof entry[key] !== "string"
        || !entry[key].trim()
        || entry[key].trim() !== entry[key]
        || entry[key].length > (key === "placeholder" ? 96 : 160)
        || /[\u0000-\u001f\u007f]/u.test(entry[key])
      ))
    ) {
      throw new Error(`application manifest '${owner}' setup field ${index} is invalid`);
    }
    const interfaceId = requiredId(entry.interface, `application '${owner}' setup interface ${index}`);
    const pointer = stringValue(entry.pointer);
    const label = stringValue(entry.label);
    if (
      !interfaceIds.has(interfaceId)
      || !pointer.startsWith("/")
      || pointer === "/"
      || pointer.split("/").slice(1).some((token) => /~(?:[^01]|$)/.test(token))
      || !label
      || label.length > 96
      || !["text", "url", "secret"].includes(entry.kind)
      || typeof entry.required !== "boolean"
    ) {
      throw new Error(`application manifest '${owner}' setup field ${index} is invalid`);
    }
    return { interface: interfaceId, pointer, label, kind: entry.kind, required: entry.required };
  });
  if (new Set(fields.map((field) => `${field.interface}\0${field.pointer}`)).size !== fields.length) {
    throw new Error(`application manifest '${owner}' repeats a setup field`);
  }
  return { fields };
}

function validatePackageOwnership(packages) {
  const packageIds = new Set();
  const owners = new Map();
  for (const entry of packages) {
    const packageId = entry.manifest.id;
    if (packageIds.has(packageId)) throw new Error(`local package library repeats package '${packageId}'`);
    packageIds.add(packageId);
    for (const member of entry.manifest.members) {
      const key = memberKey(member);
      const previous = owners.get(key);
      if (previous) throw new Error(`registry owner '${key}' belongs to both '${previous}' and '${packageId}'`);
      owners.set(key, packageId);
    }
  }

}

async function snapshotPackageSource(roots, manifest, options = {}) {
  const manifestDigest = hashJson(manifest);
  const members = [];
  for (const member of orderedMembers(manifest.members)) {
    const sourceDirectory = memberPath(roots.sourceRegistryRoot, member);
    await requirePlainDirectory(path.dirname(sourceDirectory), path.dirname(sourceDirectory));
    const snapshot = await snapshotSourceMember(roots, member, sourceDirectory, options);
    validateMemberDataPaths(member, snapshot);
    members.push({ ...member, source_directory: sourceDirectory, ...await projectMemberConfiguration(snapshot, member.configuration) });
  }
  await assertApplicationInterfaceImportClosure(manifest, members, roots, options);
  const sourceDigest = hashJson({
    manifest_digest: manifestDigest,
    members: members.map((member) => ({
      registry_kind: member.registry_kind,
      owner: member.owner,
      digest: member.digest,
    })),
  });
  return {
    manifestDigest,
    sourceDigest,
    members,
    fileCount: members.reduce((total, member) => total + member.files.length, 0),
  };
}

function snapshotSourceMember(roots, member, sourceDirectory, options) {
  const passed = options.snapshots?.get(sourceDirectory);
  if (passed) return passed;
  const snapshot = snapshotDirectory(sourceDirectory, {
    cacheKey: options.fresh ? "" : `${roots.sourceRegistryRoot}\0${memberKey(member)}`,
    inodeDigestCache: options.inodeDigestCache,
  });
  options.snapshots?.set(sourceDirectory, snapshot);
  return snapshot;
}

async function assertApplicationInterfaceImportClosure(manifest, members, roots, options) {
  if (manifest.product_kind !== "application") return;
  const jsonDocuments = new Map();
  const imports = [];
  for (const member of members) {
    for (const file of member.files) {
      if (path.extname(file.relative_path).toLowerCase() !== ".json") continue;
      const relativePath = snapshotRelativePath(file.relative_path);
      const value = await readSnapshotJson(file, `local Application package '${manifest.id}' member '${memberKey(member)}/${relativePath}'`);
      jsonDocuments.set(file.path, value);
      collectInterfaceImports(value, "", imports, {
        member: memberKey(member),
        relativePath,
        packageId: manifest.id,
      });
    }
  }
  if (imports.length === 0) return;
  const interfaceMembers = new Map(members
    .filter((member) => member.registry_kind === "interface")
    .map((member) => [member.owner, member]));
  const externalOwners = new Set(imports.filter(imported => !interfaceMembers.has(imported.owner)).map(imported => imported.owner));
  if (externalOwners.size && manifest.required_packages?.length) {
    const library = options.library ?? await loadLocalPackageLibrary(roots);
    for (const dependency of packageDependencyOrder(library, manifest.required_packages)) {
      for (const member of dependency.manifest.members) {
        if (member.registry_kind !== "interface" || !externalOwners.has(member.owner)) continue;
        const sourceDirectory = memberPath(roots.sourceRegistryRoot, member);
        await requirePlainDirectory(path.dirname(sourceDirectory), path.dirname(sourceDirectory));
        const snapshot = await snapshotSourceMember(roots, member, sourceDirectory, options);
        interfaceMembers.set(member.owner, { ...member, source_directory: sourceDirectory, ...snapshot });
      }
    }
  }
  const validatedOwners = new Set();
  for (const imported of imports) {
    const source = interfaceMembers.get(imported.owner);
    if (!source) {
      throw new Error(
        `local Application package '${manifest.id}' imports interface owner '${imported.owner}' at ${imported.location} but manifest members do not include 'interface/${imported.owner}' and no explicit required package owns it`,
      );
    }
    if (!validatedOwners.has(imported.owner)) {
      const descriptorFile = snapshotFile(source, "interface.json");
      if (!descriptorFile) {
        throw new Error(`local Application package '${manifest.id}' imported interface owner '${imported.owner}' has no interface.json in its snapshot`);
      }
      const descriptor = jsonDocuments.has(descriptorFile.path)
        ? jsonDocuments.get(descriptorFile.path)
        : await readSnapshotJson(
          descriptorFile,
          `local Application package '${manifest.id}' imported interface descriptor '${imported.owner}'`,
        );
      if (!isRecord(descriptor) || descriptor.id !== imported.owner) {
        throw new Error(`local Application package '${manifest.id}' imported interface owner '${imported.owner}' has a drifted descriptor id`);
      }
      validatedOwners.add(imported.owner);
    }
    if (!snapshotFile(source, imported.relativePath) && !snapshotDirectoryEntry(source, imported.relativePath)) {
      throw new Error(
        `local Application package '${manifest.id}' interface import '${imported.uri}' at ${imported.location} does not exist in the '${imported.owner}' snapshot`,
      );
    }
  }
}

async function readSnapshotJson(file, label) {
  const body = file.body === undefined ? await fs.readFile(file.path) : file.body;
  const digest = crypto.createHash("sha256").update(body).digest("hex");
  if (body.byteLength !== file.size || digest !== file.sha256) {
    throw new Error(`${label} changed after its package snapshot was formed`);
  }
  try {
    const value = JSON.parse(body.toString("utf8"));
    requireFiniteJson(value, label);
    return value;
  } catch (error) {
    throw new Error(`${label} is malformed JSON: ${errorMessage(error)}`);
  }
}

function requireFiniteJson(value, label) {
  if (typeof value === "number" && !Number.isFinite(value)) throw new Error(`${label} contains a non-finite number`);
  if (value && typeof value === "object") for (const entry of Object.values(value)) requireFiniteJson(entry, label);
}

function collectInterfaceImports(value, pointer, imports, source) {
  if (typeof value === "string") {
    if (!value.includes(INTERFACE_IMPORT_PREFIX)) return;
    const location = `${source.member}/${source.relativePath}${pointer || "/"}`;
    imports.push(parseInterfaceImport(value, location, source.packageId));
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => collectInterfaceImports(entry, `${pointer}/${index}`, imports, source));
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    collectInterfaceImports(entry, `${pointer}/${jsonPointerToken(key)}`, imports, source);
  }
}

function parseInterfaceImport(uri, location, packageId) {
  if (!uri.startsWith(INTERFACE_IMPORT_PREFIX) || uri.indexOf(INTERFACE_IMPORT_PREFIX, INTERFACE_IMPORT_PREFIX.length) !== -1) {
    throw new Error(`local Application package '${packageId}' has an invalid interface import value at ${location}`);
  }
  const components = uri.slice(INTERFACE_IMPORT_PREFIX.length).split("/");
  const owner = components.shift();
  if (
    !SAFE_ID.test(owner ?? "")
    || components.length === 0
    || components.some((component) => !component || component === "." || component === ".." || component.includes("\\") || component.includes("\0"))
  ) {
    throw new Error(`local Application package '${packageId}' has invalid interface import '${uri}' at ${location}`);
  }
  return { uri, owner, relativePath: components.join("/"), location };
}

function snapshotFile(member, relativePath) {
  return member.files.find((file) => snapshotRelativePath(file.relative_path) === relativePath);
}

function snapshotDirectoryEntry(member, relativePath) {
  return member.directories.some((directory) => snapshotRelativePath(directory) === relativePath);
}

function snapshotRelativePath(value) {
  return value.split(path.sep).join("/");
}

function jsonPointerToken(value) {
  return value.replaceAll("~", "~0").replaceAll("/", "~1");
}

async function readPackageState(roots, manifest, source, options = {}) {
  const receiptResult = await readReceipt(roots, manifest.id);
  const activeMembers = [];
  let present = 0;
  const installedMembers = [...manifest.members, ...(receiptResult?.members ?? [])
    .filter(member => !manifest.members.some(target => memberKey(target) === memberKey(member)))];
  for (const member of orderedMembers(installedMembers)) {
    const target = memberPath(roots.activeRegistryRoot, member);
    if (!await pathExists(target)) {
      activeMembers.push({ ...member, target, present: false, digest: "" });
      continue;
    }
    await requirePlainDirectory(path.dirname(target), path.dirname(target));
    present += 1;
    const snapshot = await snapshotDirectory(target, {
      cacheKey: options.cacheActive ? `active\0${roots.activeRegistryRoot}\0${memberKey(member)}` : "",
    });
    validateMemberDataPaths(member, snapshot);
    await validateInstalledDescriptor(member, snapshot);
    const baseline = receiptResult?.members.find(candidate => memberKey(candidate) === memberKey(member));
    assertCurrentConfiguration(member, baseline);
    const configurationExtended = Boolean(
      baseline && stableJson(member.configuration ?? []) !== stableJson(baseline.configuration ?? []),
    );
    const projected = await projectMemberConfiguration(
      snapshot,
      member.configuration,
      configurationExtended ? { baselineConfiguration: baseline.configuration ?? [] } : {},
    );
    const baselineProjectedFiles = configurationExtended
      ? (await projectMemberConfiguration(snapshot, baseline.configuration ?? [])).projectedFiles
      : null;
    activeMembers.push({
      ...member,
      target,
      present: true,
      ...projected,
      ...(options.review ? { reviewDigest: reviewMemberDigest(member, snapshot,
        source.members.find((m) => memberKey(m) === memberKey(member)), baseline) } : {}),
      ...(baselineProjectedFiles ? { baselineProjectedFiles } : {}),
    });
  }
  const materialized = present === installedMembers.length;
  const partiallyMaterialized = present > 0 && !materialized;
  const packageDigest = (field) => present > 0 ? hashJson({
    manifest_digest: source.manifestDigest,
    members: activeMembers.map((member) => ({
      registry_kind: member.registry_kind,
      owner: member.owner,
      digest: member.present ? member[field] : null,
    })),
  }) : "";
  const installedDigest = packageDigest("digest");
  let receiptState = receiptResult ? "valid" : "missing";
  if (receiptResult && (
    receiptResult.product_kind !== manifest.product_kind
    || receiptResult.product_id !== manifest.product_id
    || receiptResult.members.some((receiptMember) => {
      const active = activeMembers.find((candidate) => (
        candidate.registry_kind === receiptMember.registry_kind && candidate.owner === receiptMember.owner
      ));
      return !active?.present || receiptMember.target !== memberRelative(active);
    })
  )) receiptState = "stale";
  const customizations = source.members.flatMap((member) => {
    const active = activeMembers.find((candidate) => memberKey(candidate) === memberKey(member));
    if (!active?.present) return [];
    const baseline = receiptResult?.members.find((candidate) => memberKey(candidate) === memberKey(member));
    const baselineByPath = baseline && stableJson(member.configuration ?? []) !== stableJson(baseline.configuration ?? [])
      ? configurationFieldMap(baseline.configuration ?? [])
      : null;
    return [...member.projectedFiles].flatMap(([file, expected]) => {
      const installed = active.projectedFiles.get(file);
      if (!installed) return [];
      const baselineFields = baselineByPath?.get(file);
      return expected.fields.flatMap((field, index) => {
        if (baselineByPath !== null && !baselineFields?.has(field.pointer)) return [];
        const actual = installed.fields[index];
        if (stableJson(field) === stableJson(actual)) return [];
        return [{ registry_kind: member.registry_kind, owner: member.owner, path: file, pointer: field.pointer,
          source_digest: hashJson(field), installed_digest: hashJson(actual) }];
      });
    });
  });
  return {
    materialized,
    partiallyMaterialized,
    installedDigest,
    ...(options.review ? { reviewDigest: packageDigest("reviewDigest") } : {}),
    activeMembers,
    receipt: receiptResult,
    receiptState,
    updateAvailable: Boolean(receiptResult && (receiptResult.source_digest !== source.sourceDigest
      || receiptResult.manifest_digest !== source.manifestDigest)),
    customizations,
    localChanges: receiptResult?.schema_version === 2 ? receiptResult.members.flatMap(member => {
      const active = activeMembers.find(candidate => memberKey(candidate) === memberKey(member));
      const baseline = new Map(member.source_files.map(file => [file.path, file]));
      const installed = active?.present ? sourceFileMap(active, active.baselineProjectedFiles ?? active.projectedFiles) : new Map();
      return [...new Set([...baseline.keys(), ...installed.keys()])].sort(compareSnapshotPaths).flatMap(relative => {
        const before = baseline.get(relative), current = installed.get(relative);
        if (!before && current && isMemberDataPath(active, relative)) return [];
        return sameOwnedFile(before, current) ? [] : [{ registry_kind: member.registry_kind, owner: member.owner, path: relative,
          change: !before ? "added" : !current ? "removed" : "modified",
          source_digest: before?.sha256 ?? null, installed_digest: current?.sha256 ?? null,
          source_mode: before?.mode ?? null, installed_mode: current?.mode ?? null }];
      });
    }) : [],
  };
}

// A release review is not an optimistic-write preimage. Permit Home-only JSON data in
// artifact collections to change *between* reviews. Never omit an old or incoming shipped
// path, configuration, executable, or non-collection owner; repair still hashes all bytes.
function reviewMemberDigest(member, active, incoming, baseline) {
  if (member.registry_kind !== "artifact" || !incoming?.data_directories?.length || !baseline?.source_files) return active.digest;
  const owned = new Set([...baseline.source_files.map((f) => f.path),
    ...incoming.files.map((f) => snapshotRelativePath(f.relative_path))]);
  return snapshotDigest(active.files.filter((f) => {
    const p = snapshotRelativePath(f.relative_path);
    return owned.has(p) || (f.mode & 0o111) !== 0 || !p.endsWith(".json") || !isMemberDataPath(incoming, p);
  }));
}

async function validateInstalledDescriptor(member, snapshot) {
  const name = `${member.registry_kind}.json`;
  const file = snapshot.files.find(candidate => snapshotRelativePath(candidate.relative_path) === name);
  if (!file) throw new Error(`Installed owner '${memberKey(member)}' is missing ${name}`);
  const descriptor = await readSnapshotJson(file, `Installed owner '${memberKey(member)}'`);
  const identity = member.registry_kind === "worker_environment_kind" ? "worker_environment_kind_id" : "id";
  if (!isRecord(descriptor) || descriptor[identity] !== member.owner) {
    throw new Error(`Installed owner '${memberKey(member)}' has an invalid descriptor identity`);
  }
}

function packageCatalogRecord(entry, source, state) {
  return {
    ...entry.manifest,
    manifest_path: entry.file,
    manifest_digest: source.manifestDigest,
    source_kind: "local",
    available: true,
    installed: state.receiptState === "valid",
    materialized: state.materialized,
    partially_materialized: state.partiallyMaterialized,
    receipt_state: state.receiptState,
    update_available: state.updateAvailable,
    receipt_operation_id: state.receipt?.operation_id ?? "",
    receipt_digest: state.receipt ? hashJson(state.receipt) : "",
    source_digest: source.sourceDigest,
    installed_digest: state.installedDigest,
    ...(state.reviewDigest !== undefined ? { review_digest: state.reviewDigest } : {}),
    customized: state.customizations.length > 0,
    customizations: state.customizations,
    locally_modified: state.localChanges.length > 0,
    local_changes: state.localChanges,
    source_file_count: source.fileCount,
    ...(entry.productMetadata ? { product_metadata: entry.productMetadata } : {}),
    member_states: source.members.map((member) => {
      const active = state.activeMembers.find((candidate) => memberKey(candidate) === memberKey(member));
      return {
        registry_kind: member.registry_kind,
        owner: member.owner,
        source_digest: member.digest,
        installed_digest: active?.digest ?? "",
        content_source_digest: member.contentDigest,
        content_installed_digest: active?.contentDigest ?? "",
        materialized: active?.present === true,
      };
    }),
    error: state.partiallyMaterialized && state.receiptState !== "valid"
      ? `package '${entry.manifest.id}' is only partially materialized`
      : state.receiptState === "stale"
        ? `package '${entry.manifest.id}' is missing a receipted owner or has inconsistent ownership`
        : state.materialized && state.receiptState !== "valid"
          ? `package '${entry.manifest.id}' has materialized owner folders without a valid install receipt`
        : "",
  };
}

function packCatalogRecord(entry, packageById, home) {
  const components = entry.pack.components.map((component) => {
    const packageRecord = packageById.get(component.package_id);
    return {
      ...component,
      product_kind: packageRecord?.product_kind ?? "",
      product_id: packageRecord?.product_id ?? "",
      name: packageRecord?.display?.name ?? component.package_id,
      available: packageRecord?.available === true,
      installed: packageRecord?.installed === true,
      materialized: packageRecord?.materialized === true,
      partially_materialized: packageRecord?.partially_materialized === true,
      receipt_state: packageRecord?.receipt_state ?? "missing",
      receipt_digest: packageRecord?.receipt_digest ?? "",
      source_digest: packageRecord?.source_digest ?? "",
      installed_digest: packageRecord?.installed_digest ?? "",
      error: packageRecord?.error ?? "",
    };
  });
  return {
    ...entry.pack,
    ...(entry.pack.workspace_setup ? { workspace_setup: workspaceSetupForHome(entry.pack.workspace_setup, home) } : {}),
    manifest_path: entry.file,
    manifest_digest: entry.packDigest,
    components,
    required_components_materialized: components
      .filter((component) => component.selection !== "recommended")
      .every((component) => component.installed && component.receipt_state === "valid"),
  };
}

async function snapshotDirectory(rootValue, options = {}) {
  const root = await realPlainDirectory(rootValue, rootValue);
  const inventory = [];
  const files = [];
  const directories = [""];
  const excludedEntries = [];
  const visit = async (directory, relativeDirectory) => {
    const entries = (await fs.readdir(directory, { withFileTypes: true }))
      .sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      const relative = path.posix.join(relativeDirectory, entry.name);
      if (SOURCE_EXCLUDES.has(entry.name)) { excludedEntries.push(absolute); continue; }
      const stat = await lstatExact(absolute);
      if (entry.name === ".octopus-publication") {
        if (!stat.isDirectory() || stat.isSymbolicLink() || !privateEntry(absolute, stat.mode)) throw new Error(`Invalid private publication directory: ${absolute}`);
        continue;
      }
      if (stat.isSymbolicLink()) throw new Error(`local package contains a symbolic link: ${absolute}`);
      if (stat.isDirectory()) {
        directories.push(relative);
        await visit(absolute, relative);
        continue;
      }
      if (!stat.isFile()) throw new Error(`local package contains a non-regular entry: ${absolute}`);
      inventory.push({ path: absolute, relative_path: relative, stat });
    }
  };
  await visit(root, "");
  const fingerprint = hashJson({ directories, excludedEntries, files: inventory.map((file) => ({
    path: file.relative_path,
    dev: String(file.stat.dev),
    size: Number(file.stat.size),
    mode: Number(file.stat.mode),
    mtimeNs: String(file.stat.mtimeNs),
    ctimeNs: String(file.stat.ctimeNs),
    inode: String(file.stat.ino),
  })) });
  const cached = options.cacheKey ? sourceSnapshotCache.get(options.cacheKey) : null;
  if (cached?.fingerprint === fingerprint) {
    sourceSnapshotCache.delete(options.cacheKey);
    sourceSnapshotCache.set(options.cacheKey, cached);
    return cached.snapshot;
  }
  const inodeDigestCache = options.inodeDigestCache instanceof Map ? options.inodeDigestCache : new Map();
  const hashedFiles = new Array(inventory.length);
  const metadata = new Array(inventory.length);
  await boundedEach(inventory, async ({ path: absolute, relative_path: relative, stat }, index) => {
    const inodeKey = inodeCacheKey(stat);
    let contentPromise = inodeDigestCache.get(inodeKey);
    if (!contentPromise) {
      contentPromise = hashVerifiedRegularFile(absolute, stat, {
        useVerifiedCache: Boolean(options.cacheKey),
      });
      inodeDigestCache.set(inodeKey, contentPromise);
      contentPromise.catch(() => {
        if (inodeDigestCache.get(inodeKey) === contentPromise) inodeDigestCache.delete(inodeKey);
      });
    }
    const content = await contentPromise;
    const current = await lstatExact(absolute);
    if (content.size !== Number(stat.size) || current.size !== stat.size || current.mtimeNs !== stat.mtimeNs
      || current.ctimeNs !== stat.ctimeNs || current.mode !== stat.mode || current.ino !== stat.ino
      || current.dev !== stat.dev || !current.isFile()) {
      throw new Error(`local package file changed while reading: ${absolute}`);
    }
    hashedFiles[index] = { path: absolute, relative_path: relative, size: Number(stat.size), mode: Number(stat.mode) & 0o777, sha256: content.sha256 };
    metadata[index] = {
      path: absolute,
      relative_path: relative,
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mode: stat.mode,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
    };
  }, HASH_CONCURRENCY);
  files.push(...hashedFiles);
  const digest = snapshotDigest(files);
  const snapshot = { root, directories, files, digest, excludedEntries };
  snapshotFileMetadata.set(files, metadata);
  if (options.cacheKey) {
    if (sourceSnapshotCache.size >= 1024) sourceSnapshotCache.delete(sourceSnapshotCache.keys().next().value);
    sourceSnapshotCache.set(options.cacheKey, { fingerprint, snapshot });
  }
  return snapshot;
}

function assertNoExcludedActiveEntries(snapshot) {
  if (snapshot.excludedEntries.length) {
    throw new Error(`Package owner '${snapshot.root}' has excluded active entries without receipt ownership proof; replacement/removal is blocked: ${snapshot.excludedEntries.join(", ")}`);
  }
}

async function installResolvedPackages(roots, entries, operation) {
  const prepared = [];
  const installInodeDigestCache = new Map();
  const reuseVerifiedSourceCache = operation.reuseVerifiedSourceCache === true;
  for (const entry of entries) {
    reportProgress(operation.onProgress, {
      operationId: operation.operationId,
      packageId: entry.manifest.id,
      operation: "install",
      phase: "verifying",
      percent: 0,
    });
    if (entry.manifest.release_status === "system") {
      throw new Error(`System package '${entry.manifest.id}' cannot be installed independently`);
    }
    const source = await snapshotPackageSource(roots, entry.manifest, {
      fresh: !reuseVerifiedSourceCache,
      inodeDigestCache: installInodeDigestCache,
      library: operation.library,
    });
    await verifyPackageDefinition(entry);
    if (operation.expected[entry.manifest.id] !== source.sourceDigest) {
      throw new Error(`local package '${entry.manifest.id}' changed before installation`);
    }
    const state = await readPackageState(roots, entry.manifest, source, { cacheActive: reuseVerifiedSourceCache });
    if (state.materialized && state.receiptState === "valid") {
      prepared.push({ entry, source, state, alreadyInstalled: true });
      continue;
    }
    if (state.materialized || state.partiallyMaterialized || state.receipt) {
      throw new Error(`local package '${entry.manifest.id}' has ambiguous active ownership and requires repair`);
    }
    prepared.push({ entry, source, state, alreadyInstalled: false });
  }
  const pending = prepared.filter((candidate) => !candidate.alreadyInstalled);
  if (pending.length === 0) {
    return {
      action: "install_packages",
      installed: true,
      changed: false,
      packageIds: entries.map((entry) => entry.manifest.id),
    };
  }
  await assertPackageMutationAllowed(roots, operation.assertMutable, pending.map((candidate) => candidate.entry.manifest.id));
  assertNoRepeatedTransactionOwners(pending);
  const existingReceipts = await readOptionalDirectory(roots.receiptsRoot);
  const hadPreExistingPackages = existingReceipts.some((entry) => entry.isFile() && entry.name.endsWith(".json"));
  const shouldDeduplicate = operation.deduplicate ?? (process.platform === "linux");
  const receipts = pending.map(({ entry, source }) => packageReceipt(
    entry.manifest,
    source,
    operation.operationId,
  ));
  const moves = pending.flatMap(({ entry, source }) => installationMembers(source).map((member) => ({
    package_id: entry.manifest.id,
    registry_kind: member.registry_kind,
    owner: member.owner,
    target: memberRelative(member),
    stage: transactionRelative(member, operation.operationId, "stage"),
    backup: transactionRelative(member, operation.operationId, "backup"),
    digest: member.digest,
    state: "planned",
  })));
  let journal = {
    schema: "octopus.local_package_transaction",
    schema_version: 3,
    publication_id: crypto.randomBytes(16).toString("hex"),
    publications: {},
    file_publications: {},
    operation: "install",
    operation_id: operation.operationId,
    ...(operation.packId ? { pack_id: operation.packId } : {}),
    phase: "prepared",
    receipts,
    moves,
  };
  const transactionRoot = await createTransactionRoot(roots, operation.operationId, journal);
  const journalPath = path.join(transactionRoot, "journal.json");
  try {
    const totalFiles = pending.reduce((total, candidate) => total + candidate.source.fileCount, 0);
    let copiedFiles = 0;
    const copyState = { reflinkUnsupported: false };
    const txDedup = shouldDeduplicate ? {
      minBytes: DEDUP_MIN_BYTES,
      keepers: new Map(),
      pending: new Map(),
      verifiedSourceInodes: new Map(),
      hardlinkDisabled: false,
    } : null;
    const stagedPreimages = new Array(journal.moves.length);
    const fileStatsByMove = new Map();
    const moveMetrics = new Array(journal.moves.length);
    for (const [index, move] of journal.moves.entries()) {
      const sourceMember = pending
        .find((candidate) => candidate.entry.manifest.id === move.package_id)
        .source.members.find((member) => memberKey(member) === `${move.registry_kind}/${move.owner}`);
      if (!sourceMember) throw new Error(`transaction lost source member '${move.registry_kind}/${move.owner}'`);
      const stage = resolveTransactionPath(roots, move.stage);
      const target = resolveTransactionPath(roots, move.target);
      const backup = resolveTransactionPath(roots, move.backup);
      if (await pathExists(stage) || await pathExists(backup) || await pathExists(target)) {
        throw new Error(`package target or transaction path already exists for '${move.target}'`);
      }
      await fs.mkdir(path.dirname(stage), { recursive: true, mode: 0o755 });
      await requirePlainDirectory(path.dirname(stage), path.dirname(stage));
      const prepared = await preparePackageSnapshot(sourceMember, stage, transactionRoot, index, () => {
        copiedFiles += 1;
        reportProgress(operation.onProgress, {
          operationId: operation.operationId,
          packageId: move.package_id,
          operation: "install",
          phase: "copying",
          percent: totalFiles ? Math.round(copiedFiles / totalFiles * 70) : 70,
        });
      }, copyState, { txDedup });
      if (packageDirectoryDigest(prepared.preimage) !== move.digest) {
        throw new Error(`staged owner '${move.target}' does not match its source`);
      }
      stagedPreimages[index] = prepared.preimage;
      fileStatsByMove.set(index, prepared.fileStats);
      moveMetrics[index] = preimageMetrics(prepared.preimage);
    }
    const stageBatches = chunkMoveIndices(
      journal.moves.map((_, index) => index),
      (index) => moveMetrics[index],
    );
    for (const batch of stageBatches) {
      const key = publicationRangeKey("stage", batch.start, batch.end);
      const retained = batch.indices.map((index) => stagedPreimages[index]);
      await publishPackageMoves(roots, journalPath, journal, key, retained, async () => {
        const publication = journal.publications[key];
        for (const [offset, moveIndex] of batch.indices.entries()) {
          const move = journal.moves[moveIndex];
          const receipt = publication?.receipts?.[offset];
          if (!receipt || receipt.outcome !== "applied" || packageDirectoryDigest(receipt.movement.expected) !== move.digest) {
            throw new Error(`staged owner '${move.target}' does not match its source`);
          }
          journal.moves[moveIndex].state = "staged";
        }
        await writeJournal(journalPath, journal);
      });
    }
    for (const candidate of pending) {
      await verifyPackageDefinition(candidate.entry);
      const unchanged = await sourceSnapshotMetadataUnchanged(candidate.source);
      if (!unchanged) {
        const refreshed = await snapshotPackageSource(roots, candidate.entry.manifest, { fresh: true });
        if (refreshed.sourceDigest !== candidate.source.sourceDigest) {
          throw new Error(`local package '${candidate.entry.manifest.id}' changed while staging`);
        }
      }
    }
    journal.phase = "committing";
    await writeJournal(journalPath, journal);
    const commitBatches = chunkMoveIndices(
      journal.moves.map((_, index) => index),
      (index) => moveMetrics[index],
    );
    for (const batch of commitBatches) {
      const key = publicationRangeKey("commit", batch.start, batch.end);
      const retained = batch.indices.map((index) => stagedPreimages[index]);
      await publishPackageMoves(roots, journalPath, journal, key, retained, async () => {
        for (const moveIndex of batch.indices) journal.moves[moveIndex].state = "materialized";
        await writeJournal(journalPath, journal);
      });
      for (const moveIndex of batch.indices) {
        const move = journal.moves[moveIndex];
        reportProgress(operation.onProgress, {
          operationId: operation.operationId,
          packageId: move.package_id,
          operation: "install",
          phase: "installing",
          percent: Math.round(72 + (moveIndex + 1) / journal.moves.length * 22),
        });
      }
    }
    await verifyMaterializedMoves(roots, journal.moves, { journal, fileStatsByMove });
    await preparePackageReceiptPublications(roots, journal);
    journal.phase = "owners_materialized";
    await writeJournal(journalPath, journal);
    for (const entry of pending) {
      reportProgress(operation.onProgress, {
        operationId: operation.operationId,
        packageId: entry.entry.manifest.id,
        operation: "install",
        phase: "finalizing",
        percent: 96,
      });
    }
    await publishPackageReceipts(roots, journalPath, journal);
    journal.phase = "committed";
    const committedJournalWrite = await writeJournal(journalPath, journal);
    await removeTransactionRoot(transactionRoot, roots, { journal, journalWrite: committedJournalWrite });
    let postCommitDedupLinked = 0;
    if (shouldDeduplicate && hadPreExistingPackages) {
      const dedupResult = await deduplicateInstalledRegistryFiles(roots, {
        members: pending.flatMap((candidate) => candidate.entry.manifest.members),
        knownDigests: buildKnownDigestMap(fileStatsByMove),
      });
      postCommitDedupLinked = dedupResult.linked;
    }
    if (postCommitDedupLinked === 0) {
      await seedActiveMemberSnapshotCache(roots, pending, journal, fileStatsByMove);
    }
  } catch (error) {
    let recovery;
    try {
      recovery = await recoverTransaction(roots, transactionRoot, journalPath);
    } catch (recoveryError) {
      throw new Error(`${errorMessage(error)}; package transaction recovery failed closed: ${errorMessage(recoveryError)}`, { cause: error });
    }
    if (recovery !== "committed") throw error;
  }
  for (const entry of entries) {
    reportProgress(operation.onProgress, {
      operationId: operation.operationId,
      packageId: entry.manifest.id,
      operation: "install",
      phase: "complete",
      percent: 100,
    });
  }
  return {
    action: "install_packages",
    installed: true,
    changed: true,
    packageIds: entries.map((entry) => entry.manifest.id),
  };
}

function installationMembers(source) {
  const worker = (member) => member.registry_kind === "interface" && member.files.some((file) => file.relative_path === "policy.json");
  return [...source.members].sort((left, right) => Number(worker(left)) - Number(worker(right)));
}

async function repairResolvedPackages(roots, entries, operation) {
  const prepared = [];
  for (const entry of entries) {
    reportProgress(operation.onProgress, {
      operationId: operation.operationId,
      packageId: entry.manifest.id,
      operation: "repair",
      phase: "verifying",
      percent: 0,
    });
    if (entry.manifest.release_status === "system") {
      throw new Error(`System package '${entry.manifest.id}' cannot be repaired independently`);
    }
    const expected = operation.expectedRepairs[entry.manifest.id];
    const source = await snapshotPackageSource(roots, entry.manifest, { fresh: true });
    await verifyPackageDefinition(entry);
    if (expected.sourceDigest !== source.sourceDigest) {
      throw new Error(`local package '${entry.manifest.id}' source changed before repair`);
    }
    const state = await readPackageState(roots, entry.manifest, source);
    const currentReceiptDigest = state.receipt ? hashJson(state.receipt) : null;
    const alreadyCurrent = state.materialized
      && state.receiptState === "valid"
      && state.receipt?.operation_id === operation.operationId
      && state.receipt.members.every(member => state.activeMembers.some(active => memberKey(active) === memberKey(member)
        && active.digest === member.digest));
    if (alreadyCurrent) {
      prepared.push({ entry, source, state, alreadyCurrent: true });
      continue;
    }
    if ((!state.materialized || state.partiallyMaterialized)
      && !(operation.allowOwnerAdditions === true && canAddMissingOwners(state))) {
      throw new Error(`local package '${entry.manifest.id}' repair requires every declared active owner`);
    }
    if (expected.installedDigest !== state.installedDigest) {
      throw new Error(`local package '${entry.manifest.id}' active owners changed before repair`);
    }
    if (state.receiptState !== expected.receiptState || currentReceiptDigest !== expected.receiptDigest) {
      throw new Error(`local package '${entry.manifest.id}' receipt changed before repair`);
    }
    const materialization = await (operation.prepareMaterialization ?? preparePackageRepair)(entry.manifest, source, state);
    prepared.push({ entry, source, state, materialization, alreadyCurrent: false });
  }

  const pending = prepared.filter((candidate) => !candidate.alreadyCurrent);
  if (pending.length === 0) {
    return {
      action: "repair_packages",
      installed: true,
      changed: false,
      packageIds: entries.map((entry) => entry.manifest.id),
    };
  }

  assertNoRepeatedTransactionOwners(pending);
  const replacements = pending.filter((candidate) => (
    candidate.materialization.members.some(member => candidate.state.receipt
      && !candidate.state.receipt.members.some(prior => memberKey(prior) === memberKey(member)))
    || candidate.state.installedDigest !== hashJson({ manifest_digest: candidate.source.manifestDigest,
      members: candidate.materialization.members.map((member) => ({ registry_kind: member.registry_kind, owner: member.owner, digest: member.digest })) })
  ));
  for (const candidate of replacements) {
    for (const member of candidate.state.activeMembers.filter(member => member.present)) assertNoExcludedActiveEntries(member);
  }
  const receipts = pending.map(({ entry, source, materialization }) => packageReceipt(
    entry.manifest,
    source,
    operation.operationId,
    materialization,
  ));
  const previousReceipts = pending.flatMap(({ state }) => state.receipt ? [state.receipt] : []);

  const moves = replacements.flatMap(({ entry, materialization, state }) => installationMembers(materialization).map((member) => {
    const active = state.activeMembers.find((candidate) => memberKey(candidate) === memberKey(member));
    const prior = state.receipt?.members.find(candidate => memberKey(candidate) === memberKey(member));
    const added = operation.allowOwnerAdditions === true
      && state.receiptState === "valid"
      && Boolean(state.receipt)
      && !prior
      && active?.present === false;
    if (!added && (!active?.present || !DIGEST.test(active.digest))) {
      throw new Error(`local package '${entry.manifest.id}' repair lost active owner '${memberKey(member)}'`);
    }
    return {
      package_id: entry.manifest.id,
      registry_kind: member.registry_kind,
      owner: member.owner,
      target: memberRelative(member),
      stage: transactionRelative(member, operation.operationId, "stage"),
      backup: transactionRelative(member, operation.operationId, "backup"),
      digest: member.digest,
      previous_digest: added ? null : active.digest,
      state: "planned",
    };
  }));
  const retirements = pending.flatMap(({ entry, materialization }) => (materialization.retired ?? []).map(member => ({
    package_id: entry.manifest.id,
    registry_kind: member.registry_kind,
    owner: member.owner,
    target: memberRelative(member),
    backup: transactionRelative(member, operation.operationId, "backup"),
    previous_digest: member.previous_digest,
    state: "planned",
  })));
  let journal = {
    schema: "octopus.local_package_transaction",
    schema_version: 3,
    publication_id: crypto.randomBytes(16).toString("hex"),
    publications: {},
    file_publications: {},
    operation: "repair",
    operation_id: operation.operationId,
    phase: "prepared",
    receipts,
    previous_receipts: previousReceipts,
    moves,
    ...(retirements.length ? { retirements } : {}),
  };
  const transactionRoot = await createTransactionRoot(roots, operation.operationId, journal);
  const journalPath = path.join(transactionRoot, "journal.json");
  try {
    const totalFiles = replacements.reduce((total, candidate) => total + candidate.materialization.fileCount, 0);
    let copiedFiles = 0;
    const copyState = { reflinkUnsupported: false };
    const stagedPreimages = new Array(journal.moves.length);
    const fileStatsByMove = new Map();
    const moveMetrics = new Array(journal.moves.length);
    for (const [index, move] of journal.moves.entries()) {
      const sourceMember = replacements
        .find((candidate) => candidate.entry.manifest.id === move.package_id)
        .materialization.members.find((member) => memberKey(member) === `${move.registry_kind}/${move.owner}`);
      if (!sourceMember) throw new Error(`repair transaction lost source member '${move.registry_kind}/${move.owner}'`);
      const stage = resolveTransactionPath(roots, move.stage);
      const backup = resolveTransactionPath(roots, move.backup);
      if (await pathExists(stage) || await pathExists(backup)
        || move.previous_digest === null && await pathExists(resolveTransactionPath(roots, move.target))) {
        throw new Error(`package repair transaction path already exists for '${move.target}'`);
      }
      await fs.mkdir(path.dirname(stage), { recursive: true, mode: 0o755 });
      await requirePlainDirectory(path.dirname(stage), path.dirname(stage));
      const preparedMove = await preparePackageSnapshot(sourceMember, stage, transactionRoot, index, () => {
        copiedFiles += 1;
        reportProgress(operation.onProgress, {
          operationId: operation.operationId,
          packageId: move.package_id,
          operation: "repair",
          phase: "copying",
          percent: totalFiles ? Math.round(copiedFiles / totalFiles * 55) : 55,
        });
      }, copyState);
      if (packageDirectoryDigest(preparedMove.preimage) !== move.digest) {
        throw new Error(`staged repair owner '${move.target}' does not match its authored content`);
      }
      stagedPreimages[index] = preparedMove.preimage;
      fileStatsByMove.set(index, preparedMove.fileStats);
      moveMetrics[index] = preimageMetrics(preparedMove.preimage);
    }
    const stageBatches = chunkMoveIndices(
      journal.moves.map((_, index) => index),
      (index) => moveMetrics[index],
    );
    for (const batch of stageBatches) {
      const key = publicationRangeKey("stage", batch.start, batch.end);
      const retained = batch.indices.map((index) => stagedPreimages[index]);
      await publishPackageMoves(roots, journalPath, journal, key, retained, async () => {
        const publication = journal.publications[key];
        for (const [offset, moveIndex] of batch.indices.entries()) {
          const move = journal.moves[moveIndex];
          const receipt = publication?.receipts?.[offset];
          if (!receipt || receipt.outcome !== "applied" || packageDirectoryDigest(receipt.movement.expected) !== move.digest) {
            throw new Error(`staged repair owner '${move.target}' does not match its authored content`);
          }
          journal.moves[moveIndex].state = "staged";
        }
        await writeJournal(journalPath, journal);
      });
    }
    for (const candidate of pending) {
      await verifyPackageDefinition(candidate.entry);
      const refreshed = await snapshotPackageSource(roots, candidate.entry.manifest, { fresh: true });
      if (refreshed.sourceDigest !== candidate.source.sourceDigest) {
        throw new Error(`local package '${candidate.entry.manifest.id}' source changed while staging repair`);
      }
    }
    await assertPackageMutationAllowed(roots, operation.assertMutable, pending.map(candidate => candidate.entry.manifest.id));
    journal.phase = "committing";
    await writeJournal(journalPath, journal);
    const commitBatches = chunkMoveIndices(
      journal.moves.map((_, index) => index),
      (index) => {
        const base = moveMetrics[index];
        const multiplier = journal.moves[index].previous_digest === null ? 1 : 2;
        return { dirs: base.dirs * multiplier, entries: base.entries * multiplier };
      },
      (index) => (journal.moves[index].previous_digest === null ? 1 : 2),
    );
    for (const batch of commitBatches) {
      const key = publicationRangeKey("commit", batch.start, batch.end);
      const retained = [
        ...batch.indices.filter((index) => journal.moves[index].previous_digest !== null).map(() => undefined),
        ...batch.indices.map((index) => stagedPreimages[index]),
      ];
      await publishPackageMoves(roots, journalPath, journal, key, retained, async () => {
        for (const moveIndex of batch.indices) journal.moves[moveIndex].state = "materialized";
        await writeJournal(journalPath, journal);
      });
      for (const moveIndex of batch.indices) {
        const move = journal.moves[moveIndex];
        reportProgress(operation.onProgress, {
          operationId: operation.operationId,
          packageId: move.package_id,
          operation: "repair",
          phase: "materializing",
          percent: Math.round(57 + moveIndex / journal.moves.length * 34),
        });
        reportProgress(operation.onProgress, {
          operationId: operation.operationId,
          packageId: move.package_id,
          operation: "repair",
          phase: "installing",
          percent: Math.round(58 + (moveIndex + 1) / journal.moves.length * 34),
        });
      }
    }
    await retireOwners(roots, journalPath, journal);
    const verifiedTargets = await verifyMaterializedMoves(roots, journal.moves, { journal, fileStatsByMove });
    await verifyRetiredOwners(roots, journal);
    await verifyRepairReceiptOwners(roots, journal.receipts, { verifiedTargets });
    journal.phase = "owners_materialized";
    await writeJournal(journalPath, journal);
    for (const candidate of pending) {
      reportProgress(operation.onProgress, {
        operationId: operation.operationId,
        packageId: candidate.entry.manifest.id,
        operation: "repair",
        phase: "finalizing",
        percent: 96,
      });
    }
    await publishPackageReceipts(roots, journalPath, journal);
    for (const candidate of pending) {
      reportProgress(operation.onProgress, {
        operationId: operation.operationId,
        packageId: candidate.entry.manifest.id,
        operation: "repair",
        phase: "receipting",
        percent: 98,
      });
    }
    journal.phase = "receipts_written";
    await writeJournal(journalPath, journal);
    await removeRepairBackups(roots, journal);
    journal.phase = "committed";
    const committedJournalWrite = await writeJournal(journalPath, journal);
    await removeTransactionRoot(transactionRoot, roots, { journal, journalWrite: committedJournalWrite });
  } catch (error) {
    let recovery;
    try {
      recovery = await recoverTransaction(roots, transactionRoot, journalPath);
    } catch (recoveryError) {
      throw new Error(`${errorMessage(error)}; package repair recovery failed closed: ${errorMessage(recoveryError)}`, { cause: error });
    }
    if (recovery !== "committed") throw error;
  }
  for (const entry of entries) {
    reportProgress(operation.onProgress, {
      operationId: operation.operationId,
      packageId: entry.manifest.id,
      operation: "repair",
      phase: "complete",
      percent: 100,
    });
  }
  return {
    action: "repair_packages",
    installed: true,
    changed: true,
    packageIds: entries.map((entry) => entry.manifest.id),
  };
}

async function preparePackageRepair(manifest, source, state) {
  const changedData = state.localChanges.some(change => {
    const member = source.members.find(candidate => memberKey(candidate) === memberKey(change));
    return member && isMemberDataPath(member, change.path);
  });
  if (changedData) {
    throw new Error(`local package '${manifest.id}' has local changes in declared data directories; repair cannot discard authored files`);
  }
  if (state.receipt?.schema_version === 2 && state.localChanges.length && state.receipt.members.some(receiptHasLocalChanges)) {
    throw new Error(`local package '${manifest.id}' contains preserved local changes; repair cannot discard authored files`);
  }
  const members = [];
  for (const member of source.members) {
    const active = state.activeMembers.find((candidate) => memberKey(candidate) === memberKey(member));
    if (!active?.present) {
      members.push(member);
      continue;
    }
    const receipt = state.receipt?.members.find((candidate) => memberKey(candidate) === memberKey(member));
    const baselines = new Map((receipt?.source_files ?? []).map((file) => [file.path, file]));
    const baselineConfigByPath = receipt && stableJson(member.configuration ?? []) !== stableJson(receipt.configuration ?? [])
      ? configurationFieldMap(receipt.configuration ?? [])
      : null;
    const runtimeData = memberRuntimeData(member, active);
    const baselineMatchesByRelative = new Map();
    for (const file of active.files.filter((file) => path.extname(file.relative_path).toLowerCase() === ".json"
      && !runtimeData.files.includes(file))) {
      const relative = snapshotRelativePath(file.relative_path);
      const expected = snapshotFile(member, relative);
      const configured = member.projectedFiles.get(relative);
      const projected = active.projectedFiles.get(relative);
      const baselineProjected = (active.baselineProjectedFiles ?? active.projectedFiles).get(relative);
      const baseline = baselines.get(relative);
      const matchesSource = configured
        ? Boolean(projected && !projected.invalid_added_pointers?.length && projected.owned_sha256 === configured.owned_sha256)
        : expected?.sha256 === file.sha256;
      const matchesBaseline = !receipt?.source_files && receipt?.digest === active.digest || baseline && (file.sha256 === baseline.sha256
        || baselineProjected && baseline.configuration_digest === baselineProjected.configuration_digest && baseline.owned_sha256 === baselineProjected.owned_sha256);
      baselineMatchesByRelative.set(relative, Boolean(matchesBaseline));
      if (!matchesSource && !matchesBaseline) {
        throw new Error(`local package '${manifest.id}' has unowned JSON changes at '${memberKey(member)}/${relative}'; author exact configuration fields or review the descriptor before repair`);
      }
    }
    const files = [];
    const projectedFiles = new Map(member.projectedFiles);
    for (const file of member.files) {
      const relative = snapshotRelativePath(file.relative_path);
      const configuration = member.projectedFiles.get(relative);
      if (!configuration) { files.push(file); continue; }
      const preservedPointers = baselineConfigByPath && baselineMatchesByRelative.get(relative)
        ? new Set((baselineConfigByPath.get(relative) ?? new Map()).keys())
        : null;
      const merged = mergeConfiguredFile(file, configuration, active.projectedFiles.get(relative), snapshotFile(active, relative), preservedPointers);
      files.push(merged.file);
      projectedFiles.set(relative, merged.projected);
    }
    if (!runtimeData.files.length) {
      members.push({ ...member, files, digest: snapshotDigest(files), projectedFiles });
      continue;
    }
    files.push(...runtimeData.files);
    files.sort((left, right) => compareSnapshotPaths(snapshotRelativePath(left.relative_path), snapshotRelativePath(right.relative_path)));
    const directories = [...new Set([...member.directories, ...runtimeData.directories])]
      .sort((left, right) => compareSnapshotPaths(snapshotRelativePath(left), snapshotRelativePath(right)));
    members.push({ ...member, files, directories, digest: snapshotDigest(files), projectedFiles });
  }
  return { ...source, members };
}

function receiptHasLocalChanges(member) {
  const materialized = new Map((member.json_files ?? []).map(file => [file.path, file]));
  return snapshotDigest(receiptSourceFiles(member).map(file => {
    const saved = materialized.get(file.path);
    return file.configuration_digest && saved?.configuration_digest === file.configuration_digest && saved.owned_sha256 === file.owned_sha256
      ? { ...file, size: saved.size, sha256: saved.sha256 } : file;
  })) !== member.digest;
}

function mergeConfiguredFile(file, configuration, installed, installedFile, preservedPointers = null) {
  if (!installed) return { file, projected: configuration };
  const document = structuredClone(configuration.document);
  const fields = configuration.fields.map((sourceField, index) => {
    const installedField = installed.fields[index];
    if (preservedPointers !== null && !preservedPointers.has(sourceField.pointer)) {
      return structuredClone(sourceField);
    }
    const slot = configurationSlot(document, installedField.pointer);
    if (installedField.present) slot.parent[slot.key] = structuredClone(installedField.value);
    else delete slot.parent[slot.key];
    return structuredClone(installedField);
  });
  if (stableJson(document) === stableJson(configuration.document)) return { file, projected: configuration };
  const body = Buffer.from(`${JSON.stringify(document, null, 2)}\n`);
  if (body.byteLength > MAX_CONFIGURATION_BYTES) throw new Error(`package repair configuration '${file.relative_path}' exceeds its bound`);
  return { file: { ...file, body, size: body.byteLength, sha256: sha256Bytes(body),
    input_sha256: file.sha256, input_size: file.size, configuration_input: { ...installedFile } },
    projected: { ...configuration, document, fields } };
}

async function verifyPackageDefinition(entry) {
  const expected = entry.definitionDigest ?? entry.manifestDigest;
  if ((await readJsonDocument(entry.file, `local package definition '${entry.manifest.id}'`)).digest !== expected) {
    throw new Error(`local package '${entry.manifest.id}' definition changed during the operation`);
  }
}

async function removeResolvedPackages(roots, entries, operation) {
  const prepared = [];
  for (const entry of entries) {
    reportProgress(operation.onProgress, {
      operationId: operation.operationId,
      packageId: entry.manifest.id,
      operation: "remove",
      phase: "verifying",
      percent: 0,
    });
    if (entry.manifest.release_status === "system") {
      throw new Error(`System package '${entry.manifest.id}' cannot be removed independently`);
    }
    const source = await snapshotPackageSource(roots, entry.manifest, { fresh: true });
    const state = await readPackageState(roots, entry.manifest, source);
    if (state.localChanges.length) throw new Error(`local package '${entry.manifest.id}' has local changes; removal cannot delete authored files`);
    for (const member of source.members) {
      const active = state.activeMembers.find((candidate) => memberKey(candidate) === memberKey(member));
      if (memberRuntimeData(member, active).files.length) {
        throw new Error(`local package '${entry.manifest.id}' holds installation data in '${memberKey(member)}' data directories; removal cannot delete it`);
      }
    }
    if (!state.materialized || state.receiptState !== "valid" || !state.receipt) {
      throw new Error(`local package '${entry.manifest.id}' has no valid installed receipt`);
    }
    if (operation.expected[entry.manifest.id] !== state.installedDigest) {
      throw new Error(`local package '${entry.manifest.id}' changed before removal`);
    }
    for (const member of state.activeMembers) assertNoExcludedActiveEntries(member);
    prepared.push({ entry, source, state });
  }
  assertNoRepeatedTransactionOwners(prepared);
  const receipts = prepared.map((candidate) => candidate.state.receipt);
  const moves = prepared.flatMap(({ entry, state }) => [...state.activeMembers]
    .sort((left, right) => (
      Number(right.primary === true) - Number(left.primary === true)
      || memberKey(left).localeCompare(memberKey(right))
    ))
    .map((member) => ({
    package_id: entry.manifest.id,
    registry_kind: member.registry_kind,
    owner: member.owner,
    target: memberRelative(member),
    stage: transactionRelative(member, operation.operationId, "stage"),
    backup: transactionRelative(member, operation.operationId, "backup"),
    digest: member.digest,
    state: "planned",
  })));
  let journal = {
    schema: "octopus.local_package_transaction",
    schema_version: 3,
    publication_id: crypto.randomBytes(16).toString("hex"),
    publications: {},
    file_publications: {},
    operation: "remove",
    operation_id: operation.operationId,
    phase: "prepared",
    receipts,
    moves,
  };
  const transactionRoot = await createTransactionRoot(roots, operation.operationId, journal);
  const journalPath = path.join(transactionRoot, "journal.json");
  try {
    journal.phase = "committing";
    await writeJournal(journalPath, journal);
    const removeBatches = chunkMoveIndices(
      journal.moves.map((_, index) => index),
      (index) => {
        const move = journal.moves[index];
        const active = prepared
          .find((candidate) => candidate.entry.manifest.id === move.package_id)
          ?.state.activeMembers.find((member) => memberKey(member) === `${move.registry_kind}/${move.owner}`);
        return {
          dirs: active ? active.directories.length : 1,
          entries: active ? active.directories.length + active.files.length : 1,
        };
      },
    );
    for (const batch of removeBatches) {
      const key = publicationRangeKey("commit", batch.start, batch.end);
      await publishPackageMoves(roots, journalPath, journal, key, undefined, async () => {
        for (const moveIndex of batch.indices) journal.moves[moveIndex].state = "backed_up";
        await writeJournal(journalPath, journal);
      });
      for (const moveIndex of batch.indices) {
        const move = journal.moves[moveIndex];
        reportProgress(operation.onProgress, {
          operationId: operation.operationId,
          packageId: move.package_id,
          operation: "remove",
          phase: "removing",
          percent: Math.round(5 + (moveIndex + 1) / journal.moves.length * 85),
        });
      }
    }
    journal.phase = "owners_removed";
    await writeJournal(journalPath, journal);
    for (const entry of prepared) {
      reportProgress(operation.onProgress, {
        operationId: operation.operationId,
        packageId: entry.entry.manifest.id,
        operation: "remove",
        phase: "finalizing",
        percent: 94,
      });
    }
    for (const move of journal.moves) {
      if (await pathExists(resolveTransactionPath(roots, move.target))
        || (await snapshotDirectory(resolveTransactionPath(roots, move.backup))).digest !== move.digest) {
        throw new Error(`package owner '${move.target}' changed before removal commit`);
      }
    }
    await publishPackageReceipts(roots, journalPath, journal);
    journal.phase = "receipts_written";
    await writeJournal(journalPath, journal);
    for (const index of journal.moves.keys()) {
      const entry = findPublicationForIndex(journal, "commit", index);
      const slots = entry ? commitSlotsForMove(journal, entry.key, index) : null;
      await reclaimPackagePublication(roots, entry?.publication, slots?.backupSlot ?? 0);
    }
    journal.phase = "committed";
    const committedJournalWrite = await writeJournal(journalPath, journal);
    await removeTransactionRoot(transactionRoot, roots, { journal, journalWrite: committedJournalWrite });
  } catch (error) {
    let recovery;
    try {
      recovery = await recoverTransaction(roots, transactionRoot, journalPath);
    } catch (recoveryError) {
      throw new Error(`${errorMessage(error)}; package transaction recovery failed closed: ${errorMessage(recoveryError)}`, { cause: error });
    }
    if (recovery !== "committed") throw error;
  }
  for (const entry of entries) {
    reportProgress(operation.onProgress, {
      operationId: operation.operationId,
      packageId: entry.manifest.id,
      operation: "remove",
      phase: "complete",
      percent: 100,
    });
  }
  return {
    action: "remove_packages",
    installed: false,
    changed: true,
    packageIds: entries.map((entry) => entry.manifest.id),
  };
}

async function packageTransactionEntries(roots, { allowMissing = false } = {}) {
  const entries = allowMissing ? await readOptionalDirectory(roots.transactionsRoot)
    : await fs.readdir(roots.transactionsRoot, { withFileTypes: true });
  if (entries.some(entry => entry.name === ".octopus-publication")) {
    const stat = await fs.lstat(path.join(roots.transactionsRoot, ".octopus-publication"));
    if (!stat.isDirectory() || stat.isSymbolicLink() || !privateEntry(path.join(roots.transactionsRoot, ".octopus-publication"), stat.mode)) throw new Error("Invalid package publication metadata directory");
  }
  return entries.filter(entry => entry.name !== ".octopus-publication");
}

async function recoverLocalPackageTransactionsUnlocked(roots) {
  const entries = await packageTransactionEntries(roots);
  if (entries.length === 0) return { recovered: [] };
  packagePublisher(roots);
  const recovered = [];
  for (const entry of entries.filter(entry => TRANSACTION_PUBLICATION_TEMP.test(entry.name))) {
    const file = path.join(roots.transactionsRoot, entry.name), stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || !privateEntry(file, stat.mode)) throw new Error("Invalid uncommitted package publication file");
    await fs.unlink(file);
    await syncDirectory(roots.transactionsRoot);
  }
  for (const entry of entries.filter(entry => CLEANUP_PUBLICATION_FILE.test(entry.name))) {
    await finishPackageCleanup(roots, path.join(roots.transactionsRoot, entry.name));
  }
  for (const entry of entries.filter(entry => PREPARATION_PUBLICATION_FILE.test(entry.name))) {
    const published = await finishPackagePreparation(roots, path.join(roots.transactionsRoot, entry.name));
    await recoverTransaction(roots, published, path.join(published, "journal.json"));
    recovered.push(path.basename(published));
  }
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const original = path.join(roots.transactionsRoot, entry.name);
    if (CLEANUP_PUBLICATION_FILE.test(entry.name) || PREPARATION_PUBLICATION_FILE.test(entry.name) || !await pathExists(original)) continue;
    if (!entry.isDirectory()) throw new Error(`local package transaction root contains an invalid entry '${entry.name}'`);
    if (PREPARED_TRANSACTION_ROOT.test(entry.name)) {
      if (!await pathExists(path.join(original, "journal.json"))) {
        await discardUnpublishedPreparation(roots, original);
        recovered.push(entry.name);
        continue;
      }
      const published = await publishPreparedTransaction(roots, original);
      await recoverTransaction(roots, published, path.join(published, "journal.json"));
      recovered.push(entry.name);
      continue;
    }
    if (!SAFE_OPERATION_ID.test(entry.name)) throw new Error(`Package cleanup '${entry.name}' has no retained native publication proof`);
    await recoverTransaction(roots, original, path.join(original, "journal.json"));
    recovered.push(entry.name);
  }
  return { recovered };
}

async function recoverTransaction(roots, transactionRoot, journalPath) {
  const document = await readJsonDocument(journalPath, `local package transaction ${journalPath}`, 64 * 1024 * 1024);
  const journal = parseTransaction(document.value, journalPath);
  if (path.basename(transactionRoot) !== journal.operation_id) throw new Error("Package transaction directory disagrees with its operation");
  for (const move of journal.moves) validateMovePaths(roots, move, journal.operation_id);
  for (const retirement of journal.retirements ?? []) {
    if (retirement.target !== memberRelative(retirement) || retirement.backup !== transactionRelative(retirement, journal.operation_id, "backup")) {
      throw new Error(`transaction retirement disagrees with owner '${memberKey(retirement)}'`);
    }
    for (const relative of [retirement.target, retirement.backup]) resolveTransactionPath(roots, relative);
  }
  await assertRegisteredPackageMutationAllowed(roots, transactionPackageIds(journal));
  validatePackagePublications(roots, journal);
  const complete = ["owners_materialized", "owners_removed", "receipts_written", "committed"].includes(journal.phase);
  if (complete) {
    const seenCommitKeys = new Set();
    for (const index of journal.moves.keys()) {
      const entry = findPublicationForIndex(journal, "commit", index);
      if (!entry) throw new Error("Committed package owner has no saved publication");
      if (!seenCommitKeys.has(entry.key)) {
        seenCommitKeys.add(entry.key);
        await publishPackageMoves(roots, journalPath, journal, entry.key);
      }
    }
    if (journal.operation === "remove") {
      for (const move of journal.moves) {
        if (await pathExists(resolveTransactionPath(roots, move.target))) throw new Error("Removed package owner was recreated before transaction recovery");
      }
    } else {
      if (journal.operation === "repair") {
        for (const [index, retirement] of (journal.retirements ?? []).entries()) {
          if (retirement.previous_digest === null) continue;
          if (!journal.publications[`retire:${index}`]) throw new Error("Committed retired package owner has no saved publication");
          await publishPackageMoves(roots, journalPath, journal, `retire:${index}`);
        }
        await verifyRetiredOwners(roots, journal);
      }
      await verifyMaterializedMoves(roots, journal.moves);
      if (journal.operation === "repair") await verifyRepairReceiptOwners(roots, journal.receipts);
    }
    await publishPackageReceipts(roots, journalPath, journal);
    journal.phase = "receipts_written";
    await writeJournal(journalPath, journal);
    if (journal.operation === "remove") {
      for (const index of journal.moves.keys()) {
        const entry = findPublicationForIndex(journal, "commit", index);
        const slots = entry ? commitSlotsForMove(journal, entry.key, index) : null;
        await reclaimPackagePublication(roots, entry?.publication, slots?.backupSlot ?? 0);
      }
    } else if (journal.operation === "repair") await removeRepairBackups(roots, journal);
    journal.phase = "committed";
    const committedJournalWrite = await writeJournal(journalPath, journal);
    await removeTransactionRoot(transactionRoot, roots, { journal, journalWrite: committedJournalWrite });
    return "committed";
  }
  journal.phase = "rolling_back";
  await writeJournal(journalPath, journal);
  await restoreRetiredOwners(roots, journalPath, journal);
  const settledCommits = new Set();
  const settledStages = new Set();
  const settlePublicationOnce = async (entry, settledSet) => {
    if (!entry || settledSet.has(entry.key)) return;
    settledSet.add(entry.key);
    const pub = journal.publications[entry.key];
    if (pub.receipts.length === pub.moves.length && pub.receipts.every(receipt => receipt.outcome === "applied")) {
      return;
    }
    try { await publishPackageMoves(roots, journalPath, journal, entry.key); }
    catch (error) {
      if (pub.receipts.length !== pub.moves.length
        || pub.receipts.some(receipt => receipt.outcome === "uncertain")) throw error;
    }
  };
  for (const index of [...journal.moves.keys()].reverse()) {
    const move = journal.moves[index];
    const commitEntry = findPublicationForIndex(journal, "commit", index);
    await settlePublicationOnce(commitEntry, settledCommits);
    const slots = commitEntry ? commitSlotsForMove(journal, commitEntry.key, index) : { backupSlot: null, installSlot: null };
    const receipts = commitEntry?.publication.receipts ?? [];
    const installReceipt = slots.installSlot !== null ? receipts[slots.installSlot] : null;
    const backupReceipt = slots.backupSlot !== null ? receipts[slots.backupSlot] : null;
    const installed = journal.operation !== "remove" && installReceipt?.outcome === "applied";
    const backedUp = journal.operation !== "install" && (journal.operation !== "repair" || move.previous_digest !== null)
      && backupReceipt?.outcome === "applied";
    if (installed) await discardPackageDirectory(roots, journalPath, journal, `discard_target:${index}`, installReceipt.movement.expected);
    if (backedUp) await publishPackageMoves(roots, journalPath, journal, `undo:${index}`, [backupReceipt.movement.expected]);
    if (!installed && journal.publications[`discard_stage:${index}`]) {
      await publishPackageMoves(roots, journalPath, journal, `discard_stage:${index}`);
      await reclaimPackagePublication(roots, journal.publications[`discard_stage:${index}`], 0);
    } else if (!installed) {
      const stageEntry = findPublicationForIndex(journal, "stage", index);
      if (stageEntry) {
        await settlePublicationOnce(stageEntry, settledStages);
        const stageOffset = index - stageEntry.start;
        const stageReceipt = stageEntry.publication.receipts[stageOffset];
        if (stageReceipt?.outcome === "applied") {
          await discardPackageDirectory(roots, journalPath, journal, `discard_stage:${index}`, stageEntry.publication.moves[stageOffset].expected);
        }
      }
    }
  }
  await removeTransactionRoot(transactionRoot, roots, { journal });
  return "rolled_back";
}

function parseTransaction(value, file) {
  validateTransactionDocument(value, file);
  return structuredClone(value);
}

function validateTransactionDocument(value, file) {
  if (!validatePackageTransaction(value)) {
    throw schemaError(`local package transaction ${file}`, validatePackageTransaction.errors);
  }
  for (const receipt of value.receipts) validateReceiptDocument(receipt, file);
  for (const receipt of value.previous_receipts ?? []) validateReceiptDocument(receipt, file);
  for (const [label, receipts] of [
    ["receipts", value.receipts],
    ["previous_receipts", value.previous_receipts ?? []],
  ]) {
    const ids = receipts.map((receipt) => receipt.package_id);
    if (new Set(ids).size !== ids.length) throw new Error(`local package transaction repeats ${label}`);
  }
  if (value.operation === "repair") {
    validateRepairJournalContract(value);
  } else {
    validateInstallRemoveJournalContract(value);
  }
}

function validateInstallRemoveJournalContract(journal) {
  if (journal.retirements) throw new Error(`${journal.operation} transaction cannot retire package owners`);
  const installing = journal.operation === "install";
  const terminal = installing ? "owners_materialized" : "owners_removed";
  const complete = [terminal, "receipts_written", "committed"].includes(journal.phase);
  if (!["prepared", "committing", terminal, "receipts_written", "committed", "rolling_back"].includes(journal.phase)) {
    throw new Error(`${journal.operation} transaction has invalid phase '${journal.phase}'`);
  }
  const receipts = new Map(journal.receipts.map((receipt) => [receipt.package_id, receipt]));
  const moved = new Set(), paths = new Set();
  for (const move of journal.moves) {
    const receipt = receipts.get(move.package_id), key = `${move.package_id}:${memberKey(move)}`;
    const member = receipt?.members.find((member) => memberKey(member) === memberKey(move));
    if (!member || member.target !== move.target || moved.has(key)
      || (installing || !member.content_digest) && member.digest !== move.digest) {
      throw new Error(`${journal.operation} move has no exact receipt owner '${key}'`);
    }
    if (installing && receipt.operation_id !== journal.operation_id) throw new Error("install receipt disagrees with transaction operation");
    const states = installing ? ["planned", "staged", "materialized"] : ["planned", "backed_up"];
    if (!states.includes(move.state) || complete && move.state !== (installing ? "materialized" : "backed_up")) {
      throw new Error(`${journal.operation} transaction contains an incomplete move`);
    }
    moved.add(key);
    for (const relative of [move.target, move.stage, move.backup]) {
      if (paths.has(relative)) throw new Error(`${journal.operation} transaction repeats path '${relative}'`);
      paths.add(relative);
    }
  }
  for (const receipt of journal.receipts) {
    if (receipt.members.some((member) => !moved.has(`${receipt.package_id}:${memberKey(member)}`))) {
      throw new Error(`${journal.operation} moves do not cover receipt '${receipt.package_id}' exactly`);
    }
  }
}

function validateRepairJournalContract(journal) {
  const allowedPhases = new Set([
    "prepared",
    "committing",
    "owners_materialized",
    "receipts_written",
    "committed",
    "rolling_back",
  ]);
  if (!allowedPhases.has(journal.phase)) {
    throw new Error(`repair transaction has invalid phase '${journal.phase}'`);
  }
  const receiptsByPackage = new Map(journal.receipts.map((receipt) => [receipt.package_id, receipt]));
  const previousReceipts = journal.previous_receipts ?? [];
  const priorByPackage = new Map(previousReceipts.map(receipt => [receipt.package_id, receipt]));
  if (previousReceipts.some((receipt) => !receiptsByPackage.has(receipt.package_id))) {
    throw new Error("repair transaction has previous receipt without replacement");
  }
  const retirements = journal.retirements ?? [];
  const retiredByPackage = new Map();
  for (const retirement of retirements) {
    const key = memberKey(retirement), previous = priorByPackage.get(retirement.package_id);
    const retired = retiredByPackage.get(retirement.package_id) ?? new Set();
    if (retired.has(key) || !previous?.members.some(member => memberKey(member) === key && member.target === retirement.target)
      || receiptsByPackage.get(retirement.package_id).members.some(member => memberKey(member) === key)) {
      throw new Error(`repair retirement '${retirement.package_id}:${key}' has no exact prior owner`);
    }
    if (retirement.state !== "retired" && ["owners_materialized", "receipts_written", "committed"].includes(journal.phase)) {
      throw new Error(`repair transaction contains an incomplete retirement '${retirement.package_id}:${key}'`);
    }
    retired.add(key);
    retiredByPackage.set(retirement.package_id, retired);
  }
  for (const previous of previousReceipts) {
    const next = receiptsByPackage.get(previous.package_id), retired = retiredByPackage.get(previous.package_id) ?? new Set();
    if (next.product_kind !== previous.product_kind || next.product_id !== previous.product_id
      || previous.members.some(member => !retired.has(memberKey(member))
        && !next.members.some(candidate => memberKey(candidate) === memberKey(member) && candidate.target === member.target)
        && !journal.receipts.some(recipient => recipient.package_id !== previous.package_id
          && recipient.members.some(candidate => memberKey(candidate) === memberKey(member) && candidate.target === member.target)
          && journal.moves.some(move => move.package_id === recipient.package_id && move.target === member.target
            && move.previous_digest === member.digest)))) {
      throw new Error(`repair receipt '${previous.package_id}' removes or renames a prior owner`);
    }
  }
  for (const receipt of journal.receipts) {
    if (receipt.operation_id !== journal.operation_id) {
      throw new Error(`repair receipt '${receipt.package_id}' disagrees with transaction operation`);
    }
    const memberKeys = new Set();
    const targets = new Set();
    for (const member of receipt.members) {
      const key = memberKey(member);
      if (memberKeys.has(key)) throw new Error(`repair receipt '${receipt.package_id}' repeats owner '${key}'`);
      if (targets.has(member.target)) throw new Error(`repair receipt '${receipt.package_id}' repeats target '${member.target}'`);
      if (member.target !== memberRelative(member)) {
        throw new Error(`repair receipt '${receipt.package_id}' has mismatched target '${member.target}'`);
      }
      memberKeys.add(key);
      targets.add(member.target);
    }
  }

  const moveKeys = new Set();
  const transactionPaths = new Set();
  const movedMembersByPackage = new Map();
  for (const move of journal.moves) {
    const receipt = receiptsByPackage.get(move.package_id);
    if (!receipt) throw new Error(`repair move references unknown package '${move.package_id}'`);
    const key = memberKey(move);
    const moveIdentity = `${move.package_id}\0${key}`;
    if (moveKeys.has(moveIdentity)) throw new Error(`repair transaction repeats owner '${key}'`);
    moveKeys.add(moveIdentity);
    for (const candidate of [move.target, move.stage, move.backup]) {
      if (transactionPaths.has(candidate)) throw new Error(`repair transaction repeats path '${candidate}'`);
      transactionPaths.add(candidate);
    }
    const receiptMember = receipt.members.find((member) => memberKey(member) === key);
    if (!receiptMember || receiptMember.target !== move.target || receiptMember.digest !== move.digest) {
      throw new Error(`repair move disagrees with receipt member '${move.package_id}:${key}'`);
    }
    const previous = priorByPackage.get(move.package_id);
    const priorMember = previous?.members.find(member => memberKey(member) === key);
    if (move.previous_digest === null) {
      if (!previous || priorMember || receipt.schema_version !== 2 || !receiptMember.materialized_files
        || snapshotDigest(receiptSourceFiles(receiptMember)) !== move.digest || move.state === "backed_up") {
        throw new Error(`repair move '${move.package_id}:${key}' has no proven absent new-owner preimage`);
      }
    } else if (previous && !priorMember) {
      const donors = previousReceipts.filter(donor => donor.package_id !== move.package_id
        && donor.members.some(member => memberKey(member) === key && member.target === move.target
          && member.digest === move.previous_digest)
        && !receiptsByPackage.get(donor.package_id).members.some(member => memberKey(member) === key));
      if (donors.length !== 1) throw new Error(`repair move '${move.package_id}:${key}' cannot claim an existing unowned owner`);
    }
    const moved = movedMembersByPackage.get(move.package_id) ?? new Set();
    moved.add(key);
    movedMembersByPackage.set(move.package_id, moved);
  }
  for (const [packageId, moved] of movedMembersByPackage) {
    const receiptMembers = new Set(receiptsByPackage.get(packageId).members.map(memberKey));
    if (moved.size !== receiptMembers.size || [...receiptMembers].some((key) => !moved.has(key))) {
      throw new Error(`repair moves do not cover receipt '${packageId}' exactly`);
    }
  }
  if (["owners_materialized", "receipts_written", "committed"].includes(journal.phase)
    && journal.moves.some((move) => move.state !== "materialized")) {
    throw new Error(`repair transaction phase '${journal.phase}' contains an incomplete move`);
  }
}

function parseReceipt(value, file) {
  validateReceiptDocument(value, file);
  return structuredClone(value);
}

function validateReceiptDocument(value, file) {
  const validated = validatedReceiptDocuments.get(value);
  if (validated !== undefined && validated === JSON.stringify(value)) return;
  if (!validatePackageReceipt(value)) throw schemaError(`local package receipt ${file}`, validatePackageReceipt.errors);
  const members = new Set();
  for (const member of value.members) {
    requiredRegistryKind(member.registry_kind);
    if (members.has(memberKey(member)) || member.target !== memberRelative(member)) throw new Error(`local package receipt '${value.package_id}' has ambiguous owner '${memberKey(member)}'`);
    members.add(memberKey(member));
    const files = new Set();
    for (const entry of member.json_files ?? []) {
      configurationPath(entry.path);
      if (files.has(entry.path)) throw new Error(`local package receipt '${value.package_id}' repeats JSON baseline '${entry.path}'`);
      files.add(entry.path);
    }
    const sourcePaths = new Set();
    for (const entry of member.source_files ?? []) {
      if (entry.path.split("/").some(part => !part || part === "." || part === ".." || part.includes("\\") || part.includes("\0"))
        || sourcePaths.has(entry.path)) throw new Error(`local package receipt '${value.package_id}' has an invalid source path '${entry.path}'`);
      sourcePaths.add(entry.path);
    }
    if (member.configuration) {
      validateConfigurationOwnership(member.configuration, `receipt:${value.package_id}:${memberKey(member)}`, member.registry_kind);
      const declarations = new Map(member.configuration.map(entry => [entry.path, hashJson(entry)]));
      const configured = new Set();
      for (const entry of [...(member.source_files ?? []), ...(member.json_files ?? [])]) {
        if (entry.configuration_digest !== declarations.get(entry.path)) {
          throw new Error(`local package receipt '${value.package_id}' configuration declaration disagrees with '${entry.path}'`);
        }
        if (entry.configuration_digest !== undefined) configured.add(entry.path);
      }
      if (configured.size !== declarations.size) throw new Error(`local package receipt '${value.package_id}' has unproved configuration declarations`);
    }
    if (member.materialized_files) validateReceiptMaterialization(member, value.package_id);
  }
  if (value.schema_version === 2 && hashJson({ manifest_digest: value.manifest_digest,
    members: value.members.map(member => ({ registry_kind: member.registry_kind, owner: member.owner,
      digest: snapshotDigest(receiptSourceFiles(member)) })) }) !== value.source_digest) {
    throw new Error(`local package receipt '${value.package_id}' source baseline does not match its source digest`);
  }
  validatedReceiptDocuments.set(value, JSON.stringify(value));
}

function validateReceiptMaterialization(member, packageId) {
  const paths = new Map();
  for (const file of member.materialized_files) {
    if (path.posix.isAbsolute(file.path) || path.win32.parse(file.path).root
      || file.path.split("/").some(part => !part || part === "." || part === ".." || /[\\\u0000-\u001f]/.test(part))
      || paths.has(file.path)) {
      throw new Error(`local package receipt '${packageId}' has an invalid materialized path '${file.path}'`);
    }
    paths.set(file.path, file);
  }
  for (const relative of paths.keys()) {
    const components = relative.split("/");
    for (let length = 1; length < components.length; length += 1) {
      if (paths.has(components.slice(0, length).join("/"))) {
        throw new Error(`local package receipt '${packageId}' has overlapping materialized paths at '${relative}'`);
      }
    }
  }
  const files = member.materialized_files.map(file => ({ ...file, relative_path: file.path }));
  if (snapshotDigest(files) !== member.digest) {
    throw new Error(`local package receipt '${packageId}' materialized baseline does not match its saved digest`);
  }
  const jsonFiles = new Map((member.json_files ?? []).map(file => [file.path, file]));
  for (const [relative, file] of paths) {
    if (path.extname(relative) !== ".json") continue;
    const saved = jsonFiles.get(relative);
    if (!saved || saved.sha256 !== file.sha256 || saved.size !== file.size) {
      throw new Error(`local package receipt '${packageId}' JSON baseline disagrees with materialization at '${relative}'`);
    }
    jsonFiles.delete(relative);
  }
  if (jsonFiles.size) throw new Error(`local package receipt '${packageId}' has JSON baselines outside its materialization`);
}

function receiptSourceFiles(member) {
  return member.source_files.map(file => ({ ...file, relative_path: file.path }));
}

function packageReceipt(manifest, source, operationId, materialization = source) {
  const sourceMembers = new Map(source.members.map(member => [memberKey(member), member]));
  const receipt = {
    schema: "octopus.local_package_receipt",
    schema_version: 2,
    package_id: manifest.id,
    package_version: manifest.version,
    product_kind: manifest.product_kind,
    product_id: manifest.product_id,
    operation_id: operationId,
    manifest_digest: source.manifestDigest,
    source_digest: source.sourceDigest,
    ...(manifest.required_packages?.length ? { required_packages: manifest.required_packages } : {}),
    members: materialization.members.map((member) => ({
      registry_kind: member.registry_kind,
      owner: member.owner,
      target: memberRelative(member),
      digest: member.digest,
      ...(member.configuration?.length ? { configuration: structuredClone(member.configuration) } : {}),
      materialized_files: member.files.map(file => ({ path: snapshotRelativePath(file.relative_path),
        sha256: file.sha256, size: file.size, mode: file.mode })),
      source_files: sourceMembers.get(memberKey(member)).files.map(file => {
        const relative = snapshotRelativePath(file.relative_path);
        const projected = sourceMembers.get(memberKey(member)).projectedFiles.get(relative);
        return { path: relative, sha256: file.sha256, size: file.size, mode: file.mode,
          ...(projected ? { owned_sha256: projected.owned_sha256, configuration_digest: projected.configuration_digest } : {}) };
      }),
      ...(member.configuration?.length ? { content_digest: member.contentDigest } : {}),
      json_files: member.files.filter((file) => path.extname(file.relative_path) === ".json").map((file) => {
        const relative = snapshotRelativePath(file.relative_path);
        const projected = member.projectedFiles.get(relative);
        return { path: relative, sha256: file.sha256, size: file.size,
          ...(projected ? { owned_sha256: projected.owned_sha256, configuration_digest: projected.configuration_digest } : {}) };
      }),
    })),
  };
  return parseReceipt(receipt, `generated:${manifest.id}`);
}

async function readReceipt(roots, packageId) {
  const file = receiptPath(roots, packageId);
  if (!await pathExists(file)) return null;
  const document = await readJsonDocument(file, `local package receipt ${packageId}`);
  const receipt = parseReceipt(document.value, file);
  if (receipt.package_id !== packageId) throw new Error(`local package receipt '${packageId}' has drifted identity`);
  return receipt;
}

async function preparePackageReceiptPublications(roots, journal) {
  const previous = new Map((journal.previous_receipts ?? []).map((receipt) => [receipt.package_id, receipt]));
  const missing = journal.receipts.filter((receipt) => !journal.file_publications[receipt.package_id]);
  if (missing.length === 0) return false;
  const prepared = await Promise.all(missing.map(async (receipt) => {
    const file = receiptPath(roots, receipt.package_id);
    const document = await pathExists(file) ? await readJsonDocument(file, "package receipt predecessor") : null;
    const current = document ? parseReceipt(document.value, file) : null;
    const prior = journal.operation === "remove" ? receipt : journal.operation === "repair" ? previous.get(receipt.package_id) ?? null : null;
    if (stableJson(current) !== stableJson(prior)) throw new Error(`Package receipt changed before publication: ${receipt.package_id}`);
    return [receipt.package_id, {
      filePath: file,
      operationId: `${packagePublicationId(journal, "receipt")}:${receipt.package_id}`,
      expectedBeforeHash: document?.digest ?? null,
      content: journal.operation === "remove" ? null : `${JSON.stringify(receipt, null, 2)}\n`,
    }];
  }));
  for (const [packageId, publication] of prepared) {
    journal.file_publications[packageId] = publication;
  }
  return true;
}

async function publishPackageReceipts(roots, journalPath, journal) {
  const publisher = packagePublisher(roots);
  const journalUpdated = await preparePackageReceiptPublications(roots, journal);
  const publications = journal.receipts.map((receipt) => journal.file_publications[receipt.package_id]);
  if (journalUpdated) await writeJournal(journalPath, journal);
  if (publications.length > 0) {
    const MAX_RECEIPT_BATCH_WRITES = 128;
    const MAX_RECEIPT_BATCH_BYTES = 4 * 1024 * 1024;
    let batch = [];
    let batchBytes = 0;
    for (const publication of publications) {
      const estimatedBytes = Buffer.byteLength(publication.content ?? "", "utf8") + 512;
      if (batch.length > 0 && (batch.length >= MAX_RECEIPT_BATCH_WRITES || batchBytes + estimatedBytes > MAX_RECEIPT_BATCH_BYTES)) {
        await publisher.publishFiles(batch);
        batch = [];
        batchBytes = 0;
      }
      batch.push(publication);
      batchBytes += estimatedBytes;
    }
    if (batch.length > 0) await publisher.publishFiles(batch);
  }
  await Promise.all(journal.receipts.map(async (receipt) => {
    const current = await readReceipt(roots, receipt.package_id);
    if (stableJson(current) !== stableJson(journal.operation === "remove" ? null : receipt)) throw new Error("Package receipt changed after native publication");
  }));
}

async function verifyRepairReceiptOwners(roots, receipts, options = {}) {
  const verifiedTargets = options.verifiedTargets instanceof Map ? options.verifiedTargets : null;
  for (const receipt of receipts) {
    for (const member of receipt.members) {
      if (verifiedTargets && verifiedTargets.get(member.target) === member.digest) continue;
      const target = resolveTransactionPath(roots, member.target);
      const snapshot = await snapshotDirectory(target);
      if (snapshot.digest !== member.digest) {
        throw new Error(`repair receipt owner '${member.target}' changed before commit`);
      }
    }
  }
}

async function copySnapshot(snapshot, targetRoot, onFile = () => {}, options = {}) {
  const copyState = options.copyState ?? { reflinkUnsupported: false };
  const platform = options.platform ?? process.platform;
  const syncFiles = options.syncFiles === true;
  const collectPreimage = options.collectPreimage === true;
  const collectedFileStats = collectPreimage ? new Map() : null;
  const protectedRelative = new Set((snapshot.configuration ?? []).map((entry) => entry.path));
  const isProtectedForDedup = (relative) => (
    protectedRelative.has(relative) || isMemberDataPath(snapshot, relative)
  );
  const fileOptions = { ...options, copyState, platform, syncFiles, collectedFileStats, isProtectedForDedup };
  await fs.mkdir(targetRoot, { recursive: false, mode: 0o755 });
  for (const relativeDirectory of snapshot.directories.filter(Boolean)) {
    await fs.mkdir(path.join(targetRoot, relativeDirectory), { mode: 0o755 });
  }
  let filesToCopy = snapshot.files;
  if (platform === "linux" && !copyState.reflinkUnsupported && snapshot.files.length > 1) {
    const probeIndex = snapshot.files.findIndex((file) => file.body === undefined);
    if (probeIndex >= 0) {
      await copySnapshotFile(snapshot.files[probeIndex], targetRoot, fileOptions);
      onFile();
      filesToCopy = snapshot.files.filter((_, index) => index !== probeIndex);
    }
  }
  await boundedEach(filesToCopy, async (file) => {
    await copySnapshotFile(file, targetRoot, fileOptions);
    onFile();
  });
  if (syncFiles) {
    for (const relativeDirectory of [...snapshot.directories].sort((left, right) => right.length - left.length)) {
      await syncDirectory(path.join(targetRoot, relativeDirectory));
    }
    await syncDirectory(path.dirname(targetRoot));
  }
  if (!collectPreimage) return undefined;
  const rootStat = await lstatExact(targetRoot);
  const entries = [];
  for (const relativeDirectory of snapshot.directories.filter(Boolean)) {
    const dirStat = await lstatExact(path.join(targetRoot, relativeDirectory));
    entries.push({
      relative_path: snapshotRelativePath(relativeDirectory),
      kind: "directory",
      identity: { device: fileIdentityValue(dirStat.dev), inode: fileIdentityValue(dirStat.ino) },
      mode: Number(dirStat.mode) & 0o7777,
      bytes: 0,
      digest: null,
    });
  }
  for (const fileStat of collectedFileStats.values()) {
    entries.push({
      relative_path: fileStat.relative_path,
      kind: "file",
      identity: { device: fileStat.dev, inode: fileStat.ino },
      mode: fileStat.mode & 0o7777,
      bytes: fileStat.size,
      digest: fileStat.sha256,
    });
  }
  entries.sort((left, right) => compareDirectoryPaths(left.relative_path, right.relative_path));
  return {
    preimage: {
      identity: { device: fileIdentityValue(rootStat.dev), inode: fileIdentityValue(rootStat.ino) },
      mode: Number(rootStat.mode) & 0o7777,
      digest_algorithm: "sha256",
      entries,
    },
    fileStats: collectedFileStats,
  };
}

async function copySnapshotFile(file, targetRoot, options = {}) {
  const copyState = options.copyState ?? { reflinkUnsupported: false };
  const copyFileFn = typeof options.copyFile === "function" ? options.copyFile : fs.copyFile;
  const platform = options.platform ?? process.platform;
  const syncFiles = options.syncFiles === true;
  const collectedFileStats = options.collectedFileStats instanceof Map ? options.collectedFileStats : null;
  const txDedup = options.txDedup && typeof options.txDedup === "object" ? options.txDedup : null;
  const isProtectedForDedup = typeof options.isProtectedForDedup === "function" ? options.isProtectedForDedup : () => false;
  const recordFileStat = async (handle) => {
    if (!collectedFileStats && !txDedup) return null;
    const finalStat = await fstatExact(handle);
    const rel = snapshotRelativePath(file.relative_path);
    const record = {
      relative_path: rel,
      dev: fileIdentityValue(finalStat.dev),
      ino: fileIdentityValue(finalStat.ino),
      mode: Number(finalStat.mode),
      size: Number(finalStat.size),
      devBig: finalStat.dev,
      inoBig: finalStat.ino,
      modeBig: finalStat.mode,
      sizeBig: finalStat.size,
      mtimeNs: finalStat.mtimeNs,
      ctimeNs: finalStat.ctimeNs,
      sha256: file.sha256,
    };
    if (collectedFileStats) collectedFileStats.set(rel, record);
    return record;
  };
  const source = await openPlainFile(file.path);
  try {
    const before = await fstatExact(source);
    if (!before.isFile()) throw new Error(`local package source is not a regular file: ${file.path}`);
    const expectedSize = file.input_size ?? file.size;
    const expectedMode = file.input_mode ?? file.mode;
    const expectedSha256 = file.input_sha256 ?? file.sha256;
    const rel = snapshotRelativePath(file.relative_path);
    const eligibleForTxDedup = Boolean(
      txDedup
      && !txDedup.hardlinkDisabled
      && file.body === undefined
      && expectedSize >= txDedup.minBytes
      && path.extname(rel).toLowerCase() !== ".json"
      && !isProtectedForDedup(rel),
    );
    const dedupKey = eligibleForTxDedup ? `${file.mode}:${expectedSize}:${expectedSha256}` : "";
    let releasePendingKeeper = null;
    if (file.configuration_input) {
      const input = file.configuration_input;
      const current = await fs.lstat(input.path);
      if (!current.isFile() || current.isSymbolicLink() || current.size !== input.size || (current.mode & 0o777) !== input.mode
        || sha256Bytes(await fs.readFile(input.path)) !== input.sha256) throw new Error(`package configuration changed while copying '${input.path}'`);
    }
    const target = path.join(targetRoot, file.relative_path);
    if (eligibleForTxDedup) {
      while (!txDedup.keepers.has(dedupKey) && txDedup.pending.has(dedupKey) && !txDedup.hardlinkDisabled) {
        await txDedup.pending.get(dedupKey).catch(() => {});
      }
      const keeper = !txDedup.hardlinkDisabled ? txDedup.keepers.get(dedupKey) : null;
      if (keeper) {
        if (Number(before.size) !== expectedSize || (Number(before.mode) & 0o777) !== expectedMode) {
          throw new Error(`local package source changed while copying '${file.path}'`);
        }
        const sourceInodeKey = inodeCacheKey(before);
        const verifiedSource = txDedup.verifiedSourceInodes.get(sourceInodeKey);
        if (!verifiedSource || verifiedSource.size !== expectedSize || verifiedSource.sha256 !== expectedSha256) {
          const content = await hashFileHandle(source);
          if (content.size !== expectedSize || content.sha256 !== expectedSha256) {
            throw new Error(`local package source changed while copying '${file.path}'`);
          }
          txDedup.verifiedSourceInodes.set(sourceInodeKey, content);
        }
        const afterVerify = await fstatExact(source);
        if (!afterVerify.isFile() || afterVerify.size !== before.size || afterVerify.mode !== before.mode
          || afterVerify.mtimeNs !== before.mtimeNs || afterVerify.ctimeNs !== before.ctimeNs
          || afterVerify.ino !== before.ino || afterVerify.dev !== before.dev) {
          throw new Error(`local package source changed while copying '${file.path}'`);
        }
        let linked = false;
        try {
          await fs.link(keeper.path, target);
          linked = true;
        } catch (error) {
          await fs.unlink(target).catch(() => {});
          if (!HARDLINK_SKIP_CODES.has(error?.code)) throw error;
          if (error.code !== "EMLINK") txDedup.hardlinkDisabled = true;
        }
        if (linked) {
          const handle = await fs.open(target, fsSync.constants.O_RDONLY | fsSync.constants.O_NOFOLLOW);
          try {
            const installed = await fstatExact(handle);
            if (!installed.isFile()
              || installed.dev !== keeper.devBig || installed.ino !== keeper.inoBig
              || (installed.dev === before.dev && installed.ino === before.ino)
              || Number(installed.size) !== expectedSize
              || (Number(installed.mode) & 0o777) !== file.mode) {
              throw new Error(`local package copy is not isolated: ${target}`);
            }
            if (syncFiles) await handle.sync();
            const record = await recordFileStat(handle);
            if (keeper.latestCtimeNs === undefined || installed.ctimeNs >= keeper.latestCtimeNs) {
              keeper.latestCtimeNs = installed.ctimeNs;
              keeper.latestMtimeNs = installed.mtimeNs;
            }
            if (record) keeper.allFileStats.push(record);
            for (const sharedStat of keeper.allFileStats) {
              sharedStat.mtimeNs = keeper.latestMtimeNs;
              sharedStat.ctimeNs = keeper.latestCtimeNs;
            }
          } catch (error) {
            await fs.unlink(target).catch(() => {});
            throw error;
          } finally { await handle.close(); }
          return;
        }
      } else if (!txDedup.hardlinkDisabled && !txDedup.pending.has(dedupKey)) {
        let resolvePending;
        const pendingPromise = new Promise((resolve) => { resolvePending = resolve; });
        txDedup.pending.set(dedupKey, pendingPromise);
        releasePendingKeeper = () => {
          txDedup.pending.delete(dedupKey);
          resolvePending();
        };
      }
    }
    let recordedStat = null;
    try {
      if (file.body === undefined && (platform === "linux" || platform === "win32")) {
        const beforeSize = Number(before.size);
        if (beforeSize !== expectedSize || (Number(before.mode) & 0o777) !== expectedMode) {
          throw new Error(`local package source changed while copying '${file.path}'`);
        }
        let reflinked = false;
        if (platform === "linux" && !copyState.reflinkUnsupported) {
          try {
            await copyFileFn(
              file.path,
              target,
              fsSync.constants.COPYFILE_EXCL | fsSync.constants.COPYFILE_FICLONE_FORCE,
            );
            reflinked = true;
          } catch (error) {
            if (!REFLINK_UNSUPPORTED_CODES.has(error?.code)) throw error;
            copyState.reflinkUnsupported = true;
          }
        }
        if (reflinked) {
          try {
            const handle = await fs.open(target, fsSync.constants.O_RDONLY | fsSync.constants.O_NOFOLLOW);
            try {
              const installed = await fstatExact(handle);
              if (!installed.isFile() || Number(installed.nlink) !== 1 || (installed.dev === before.dev && installed.ino === before.ino)) {
                throw new Error(`local package copy is not isolated: ${target}`);
              }
              const content = await hashFileHandle(handle);
              if (content.size !== expectedSize || content.sha256 !== expectedSha256) {
                throw new Error(`local package source changed while copying '${file.path}'`);
              }
              await handle.chmod(file.mode);
              if (syncFiles) await handle.sync();
              recordedStat = await recordFileStat(handle);
            } finally { await handle.close(); }
          } catch (error) {
            await fs.unlink(target).catch(() => {});
            throw error;
          }
        } else {
          const handle = await fs.open(target, "wx", file.mode);
          try {
            const hash = crypto.createHash("sha256");
            const buffer = Buffer.allocUnsafe(Math.max(1, Math.min(beforeSize, COPY_BUFFER_BYTES)));
            let offset = 0;
            while (offset < beforeSize) {
              const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, beforeSize - offset), offset);
              if (!bytesRead) throw new Error(`local package source was truncated while copying '${file.path}'`);
              hash.update(buffer.subarray(0, bytesRead));
              let written = 0;
              while (written < bytesRead) {
                const result = await handle.write(buffer, written, bytesRead - written);
                if (!result.bytesWritten) throw new Error(`local package short write while copying '${target}'`);
                written += result.bytesWritten;
              }
              offset += bytesRead;
            }
            const probe = Buffer.allocUnsafe(1);
            const trailing = await source.read(probe, 0, 1, offset);
            if (trailing.bytesRead !== 0 || offset !== expectedSize || hash.digest("hex") !== expectedSha256) {
              throw new Error(`local package source changed while copying '${file.path}'`);
            }
            const installed = await fstatExact(handle);
            if (!installed.isFile() || Number(installed.nlink) !== 1 || (installed.dev === before.dev && installed.ino === before.ino) || Number(installed.size) !== expectedSize) {
              throw new Error(`local package copy is not isolated: ${target}`);
            }
            await handle.chmod(file.mode);
            if (syncFiles) await handle.sync();
            recordedStat = await recordFileStat(handle);
          } catch (error) {
            await handle.close().catch(() => {});
            await fs.unlink(target).catch(() => {});
            throw error;
          }
          await handle.close();
        }
        const after = await fstatExact(source);
        if (!after.isFile() || after.size !== before.size || after.mode !== before.mode || after.mtimeNs !== before.mtimeNs
          || after.ctimeNs !== before.ctimeNs || after.ino !== before.ino || after.dev !== before.dev) {
          await fs.unlink(target).catch(() => {});
          throw new Error(`local package source changed while copying '${file.path}'`);
        }
      } else {
        const content = await hashFileHandle(source);
        const stat = await fstatExact(source);
        const statSize = Number(stat.size);
        if (!stat.isFile() || statSize !== expectedSize || content.size !== statSize
          || (Number(stat.mode) & 0o777) !== expectedMode || content.sha256 !== expectedSha256
          || before.mtimeNs !== stat.mtimeNs || before.ctimeNs !== stat.ctimeNs) {
          throw new Error(`local package source changed while copying '${file.path}'`);
        }
        const clone = file.body === undefined && platform === "darwin";
        if (clone) {
          const parent = await fs.open(path.dirname(target), fsSync.constants.O_RDONLY | fsSync.constants.O_DIRECTORY | fsSync.constants.O_NOFOLLOW);
          try { require("./nativeFiles.cjs").cloneFile(source.fd, parent.fd, path.basename(target)); }
          finally { await parent.close(); }
        }
        const handle = await fs.open(target, clone ? fsSync.constants.O_RDONLY | fsSync.constants.O_NOFOLLOW : "wx", file.mode);
        try {
          if (file.body !== undefined) await handle.writeFile(file.body);
          else if (!clone) {
            const buffer = Buffer.allocUnsafe(Math.max(1, Math.min(statSize, COPY_BUFFER_BYTES)));
            for (let offset = 0; offset < statSize;) {
              const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, statSize - offset), offset);
              if (!bytesRead) throw new Error(`local package source was truncated while copying '${file.path}'`);
              await handle.writeFile(buffer.subarray(0, bytesRead));
              offset += bytesRead;
            }
          }
          const installed = await fstatExact(handle);
          if (!installed.isFile() || Number(installed.nlink) !== 1 || installed.dev === stat.dev && installed.ino === stat.ino) {
            throw new Error(`local package copy is not isolated: ${target}`);
          }
          await handle.chmod(file.mode);
          if (syncFiles) await handle.sync();
          recordedStat = await recordFileStat(handle);
        } finally { await handle.close(); }
        const after = await fstatExact(source);
        if (after.size !== stat.size || after.mode !== stat.mode || after.mtimeNs !== stat.mtimeNs || after.ctimeNs !== stat.ctimeNs) {
          throw new Error(`local package source changed while copying '${file.path}'`);
        }
      }
      if (eligibleForTxDedup && recordedStat && !txDedup.keepers.has(dedupKey)) {
        txDedup.verifiedSourceInodes.set(inodeCacheKey(before), { size: expectedSize, sha256: expectedSha256 });
        txDedup.keepers.set(dedupKey, {
          path: target,
          devBig: recordedStat.devBig,
          inoBig: recordedStat.inoBig,
          size: recordedStat.size,
          mode: recordedStat.mode,
          sha256: recordedStat.sha256,
          latestCtimeNs: recordedStat.ctimeNs,
          latestMtimeNs: recordedStat.mtimeNs,
          allFileStats: [recordedStat],
        });
      }
    } finally {
      if (releasePendingKeeper) releasePendingKeeper();
    }
  } finally { await source.close(); }
}

async function boundedEach(items, operation, concurrency = PACKAGE_IO_CONCURRENCY) {
  const failures = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (!failures.length && next < items.length) {
      const index = next;
      next += 1;
      try { await operation(items[index], index); }
      catch (error) { failures.push({ index, error }); }
    }
  }));
  if (failures.length) throw failures.reduce((first, failure) => failure.index < first.index ? failure : first).error;
}

async function sourceSnapshotMetadataUnchanged(source) {
  for (const member of source.members) {
    const entries = snapshotFileMetadata.get(member.files);
    if (!entries) return false;
    try {
      const visitedFiles = [];
      const visitedDirectories = [""];
      const visit = async (directory, relativeDirectory) => {
        const dirEntries = (await fs.readdir(directory, { withFileTypes: true }))
          .sort((left, right) => left.name.localeCompare(right.name));
        for (const entry of dirEntries) {
          if (SOURCE_EXCLUDES.has(entry.name) || entry.name === ".octopus-publication") continue;
          const absolute = path.join(directory, entry.name);
          const relative = path.posix.join(relativeDirectory, entry.name);
          const stat = await lstatExact(absolute);
          if (stat.isSymbolicLink()) return false;
          if (stat.isDirectory()) {
            visitedDirectories.push(relative);
            if (!await visit(absolute, relative)) return false;
            continue;
          }
          if (!stat.isFile()) return false;
          visitedFiles.push({ path: absolute, relative_path: relative, stat });
        }
        return true;
      };
      if (!await visit(member.root, "")) return false;
      if (visitedDirectories.length !== member.directories.length || visitedFiles.length !== entries.length) return false;
      for (let i = 0; i < visitedDirectories.length; i += 1) {
        if (visitedDirectories[i] !== member.directories[i]) return false;
      }
      for (let i = 0; i < entries.length; i += 1) {
        const expected = entries[i];
        const actual = visitedFiles[i];
        if (actual.path !== expected.path || actual.relative_path !== expected.relative_path
          || actual.stat.dev !== expected.dev || actual.stat.ino !== expected.ino
          || actual.stat.size !== expected.size || actual.stat.mode !== expected.mode
          || actual.stat.mtimeNs !== expected.mtimeNs || actual.stat.ctimeNs !== expected.ctimeNs) {
          return false;
        }
      }
    } catch {
      return false;
    }
  }
  return true;
}

async function deduplicateInstalledRegistryFiles(roots, options = {}) {
  const normalized = roots?.activeRegistryRoot ? roots : normalizeRoots(roots);
  const minBytes = Number.isInteger(options.minBytes) && options.minBytes >= 1 ? options.minBytes : DEDUP_MIN_BYTES;
  const linkFile = typeof options.linkFile === "function" ? options.linkFile : (existing, target) => fs.link(existing, target);
  let activeRoot;
  try { activeRoot = await realPlainDirectory(normalized.activeRegistryRoot, normalized.activeRegistryRoot); }
  catch { return { linked: 0, savedBytes: 0, skipped: 0, groups: 0 }; }

  const protectedExact = new Set();
  const protectedPrefixes = [];
  const addProtectedMember = (member) => {
    if (!member || !REGISTRY_KINDS.has(member.registry_kind) || !SAFE_ID.test(member.owner ?? "")) return;
    const ownerRoot = path.join(activeRoot, member.registry_kind, member.owner);
    for (const config of member.configuration ?? []) {
      if (typeof config?.path === "string" && config.path) {
        protectedExact.add(path.resolve(ownerRoot, config.path));
      }
    }
    for (const dataDir of member.data_directories ?? []) {
      if (typeof dataDir === "string" && dataDir) {
        const resolved = path.resolve(ownerRoot, dataDir);
        protectedExact.add(resolved);
        protectedPrefixes.push(resolved.endsWith(path.sep) ? resolved : `${resolved}${path.sep}`);
      }
    }
  };
  for (const member of options.members ?? []) addProtectedMember(member);
  if (normalized.receiptsRoot && await pathExists(normalized.receiptsRoot)) {
    const receiptEntries = await readOptionalDirectory(normalized.receiptsRoot);
    for (const entry of receiptEntries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      try {
        const doc = await readJsonDocument(path.join(normalized.receiptsRoot, entry.name), "dedup receipt");
        for (const member of doc.value?.members ?? []) addProtectedMember(member);
      } catch {}
    }
  }
  const packagesDir = normalized.libraryRoot ? path.join(normalized.libraryRoot, "packages") : "";
  if (packagesDir && await pathExists(packagesDir)) {
    const manifestEntries = await readOptionalDirectory(packagesDir);
    for (const entry of manifestEntries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      try {
        const doc = await readJsonDocument(path.join(packagesDir, entry.name), "dedup package manifest");
        for (const member of doc.value?.members ?? []) addProtectedMember(member);
      } catch {}
    }
  }
  const isProtected = (absolute) => {
    if (protectedExact.has(absolute)) return true;
    return protectedPrefixes.some((prefix) => absolute.startsWith(prefix));
  };

  const buckets = new Map();
  const visit = async (directory) => {
    const entries = (await fs.readdir(directory, { withFileTypes: true }))
      .sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (SOURCE_EXCLUDES.has(entry.name) || entry.name === ".octopus-publication") continue;
      if (entry.name.startsWith(".dedup.") && entry.name.endsWith(".tmp")) continue;
      const absolute = path.join(directory, entry.name);
      if (isProtected(absolute)) continue;
      let stat;
      try { stat = await lstatExact(absolute); } catch { continue; }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        await visit(absolute);
        continue;
      }
      if (!stat.isFile()) continue;
      if (Number(stat.size) < minBytes) continue;
      if (path.extname(entry.name).toLowerCase() === ".json") continue;
      const key = `${stat.dev}:${Number(stat.mode) & 0o777}:${stat.size}`;
      let list = buckets.get(key);
      if (!list) {
        list = [];
        buckets.set(key, list);
      }
      list.push({ path: absolute, stat });
    }
  };
  await visit(activeRoot);

  const candidatesToHash = [];
  for (const list of buckets.values()) {
    if (list.length < 2) continue;
    const distinctInodes = new Set(list.map((item) => item.stat.ino));
    if (distinctInodes.size < 2) continue;
    candidatesToHash.push(...list);
  }
  if (candidatesToHash.length === 0) return { linked: 0, savedBytes: 0, skipped: 0, groups: 0 };

  const digestGroups = new Map();
  const knownDigests = options.knownDigests instanceof Map ? options.knownDigests : null;
  await boundedEach(candidatesToHash, async (item) => {
    try {
      const inodeKey = inodeCacheKey(item.stat);
      let sha256 = knownDigests?.get(inodeKey);
      if (!sha256) {
        const handle = await fs.open(item.path, fsSync.constants.O_RDONLY | fsSync.constants.O_NOFOLLOW);
        let content;
        try { content = await hashFileHandle(handle); }
        finally { await handle.close(); }
        if (content.size !== Number(item.stat.size)) return;
        sha256 = content.sha256;
      }
      const current = await lstatExact(item.path);
      if (!current.isFile() || current.isSymbolicLink()
        || current.size !== item.stat.size || current.mode !== item.stat.mode
        || current.mtimeNs !== item.stat.mtimeNs || current.ctimeNs !== item.stat.ctimeNs
        || current.ino !== item.stat.ino || current.dev !== item.stat.dev) {
        return;
      }
      const key = `${item.stat.dev}:${Number(item.stat.mode) & 0o777}:${item.stat.size}:${sha256}`;
      let group = digestGroups.get(key);
      if (!group) {
        group = [];
        digestGroups.set(key, group);
      }
      group.push(item);
    } catch {}
  }, HASH_CONCURRENCY);

  let linked = 0;
  let savedBytes = 0;
  let skipped = 0;
  let groups = 0;
  for (const group of digestGroups.values()) {
    if (group.length < 2) continue;
    group.sort((left, right) => left.path.localeCompare(right.path));
    const keeper = group[0];
    let groupLinked = false;
    for (let i = 1; i < group.length; i += 1) {
      const candidate = group[i];
      if (candidate.stat.dev === keeper.stat.dev && candidate.stat.ino === keeper.stat.ino) continue;
      let keeperNow;
      let candidateNow;
      try {
        keeperNow = await lstatExact(keeper.path);
        candidateNow = await lstatExact(candidate.path);
      } catch {
        skipped += 1;
        continue;
      }
      if (!keeperNow.isFile() || keeperNow.isSymbolicLink() || !candidateNow.isFile() || candidateNow.isSymbolicLink()
        || keeperNow.dev !== keeper.stat.dev || keeperNow.ino !== keeper.stat.ino
        || keeperNow.size !== keeper.stat.size || keeperNow.mode !== keeper.stat.mode
        || keeperNow.mtimeNs !== keeper.stat.mtimeNs || keeperNow.ctimeNs !== keeper.stat.ctimeNs
        || candidateNow.dev !== candidate.stat.dev || candidateNow.ino !== candidate.stat.ino
        || candidateNow.size !== candidate.stat.size || candidateNow.mode !== candidate.stat.mode
        || candidateNow.mtimeNs !== candidate.stat.mtimeNs || candidateNow.ctimeNs !== candidate.stat.ctimeNs) {
        skipped += 1;
        continue;
      }
      const tempPath = path.join(
        path.dirname(candidate.path),
        `.dedup.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
      );
      try {
        await linkFile(keeper.path, tempPath);
        await fs.rename(tempPath, candidate.path);
        const verified = await lstatExact(candidate.path);
        if (verified.isFile() && !verified.isSymbolicLink()
          && verified.dev === keeper.stat.dev && verified.ino === keeper.stat.ino) {
          linked += 1;
          savedBytes += Number(candidate.stat.size);
          keeper.stat = await lstatExact(keeper.path);
          groupLinked = true;
        }
      } catch (error) {
        await fs.unlink(tempPath).catch(() => {});
        if (HARDLINK_SKIP_CODES.has(error?.code)) {
          skipped += 1;
          continue;
        }
        throw error;
      }
    }
    if (groupLinked) groups += 1;
  }
  return { linked, savedBytes, skipped, groups };
}

async function hashFileHandle(handle) {
  const hash = crypto.createHash("sha256");
  const stat = await handle.stat();
  if (!stat.isFile()) throw new Error("Local package hashing requires a regular file");
  const buffer = Buffer.allocUnsafe(Math.max(1, Math.min(stat.size, 1024 * 1024)));
  let size = 0;
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, size);
    if (bytesRead === 0) return { size, sha256: hash.digest("hex") };
    hash.update(buffer.subarray(0, bytesRead));
    size += bytesRead;
  }
}

function packagePublisher(roots) {
  const publisher = roots.publication;
  if (!publisher || ["snapshotDirectory", "publishDirectoryMoves", "reclaimDirectory", "publishFiles"].some(key => typeof publisher[key] !== "function")) {
    throw new Error("Package mutation requires its native publication boundary");
  }
  return publisher;
}

function packageDirectoryDigest(preimage) {
  const files = preimage.entries.filter(entry => entry.kind === "file").map(entry => ({
    relative_path: entry.relative_path, size: entry.bytes, mode: entry.mode & 0o777, sha256: entry.digest,
  }));
  files.sort((left, right) => {
    const a = left.relative_path.split("/"), b = right.relative_path.split("/");
    for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
      const order = a[i].localeCompare(b[i]); if (order) return order;
    }
    return a.length - b.length;
  });
  return snapshotDigest(files);
}

function packagePublicationId(journal, key) { return `package:${journal.operation_id}:${journal.publication_id}:${key}`; }

function compareDirectoryPaths(left, right) {
  const a = left.split("/"), b = right.split("/");
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const compared = Buffer.compare(Buffer.from(a[index]), Buffer.from(b[index]));
    if (compared) return compared;
  }
  return a.length - b.length;
}

function parsePublicationKey(key) {
  const match = /^(stage|commit|undo|discard_stage|discard_target|retire|unretire):([0-9]+)(?:-([0-9]+))?$/.exec(key);
  if (!match) throw new Error("Package publication has an invalid owner step");
  const kind = match[1];
  const start = Number(match[2]);
  const end = match[3] !== undefined ? Number(match[3]) : start;
  if (String(start) !== match[2] || (match[3] !== undefined && String(end) !== match[3]) || end < start) {
    throw new Error("Package publication has an invalid owner index range");
  }
  if (end > start && kind !== "stage" && kind !== "commit") {
    throw new Error("Package publication range is only supported for stage and commit steps");
  }
  return { kind, start, end };
}

function publicationRangeKey(kind, start, end) {
  return start === end ? `${kind}:${start}` : `${kind}:${start}-${end}`;
}

function findPublicationForIndex(journal, kind, index) {
  for (const [key, publication] of Object.entries(journal.publications ?? {})) {
    const parsed = parsePublicationKey(key);
    if (parsed.kind === kind && index >= parsed.start && index <= parsed.end) {
      return { key, start: parsed.start, end: parsed.end, publication };
    }
  }
  return null;
}

function commitSlotsForMove(journal, key, index) {
  const { kind, start, end } = parsePublicationKey(key);
  if (kind !== "commit" || index < start || index > end) {
    throw new Error("Package commit publication does not cover owner index");
  }
  if (journal.operation === "install") {
    return { backupSlot: null, installSlot: index - start };
  }
  if (journal.operation === "remove") {
    return { backupSlot: index - start, installSlot: null };
  }
  let backupCount = 0;
  let backupSlot = null;
  for (let i = start; i <= end; i += 1) {
    if (journal.moves[i].previous_digest !== null) {
      if (i === index) backupSlot = backupCount;
      backupCount += 1;
    }
  }
  return { backupSlot, installSlot: backupCount + (index - start) };
}

function preimageMetrics(preimage) {
  let dirs = 1;
  for (const entry of preimage.entries) {
    if (entry.kind === "directory") dirs += 1;
  }
  return { dirs, entries: preimage.entries.length };
}

function chunkMoveIndices(indices, getMetrics, moveWeight = () => 1) {
  if (indices.length === 0) return [];
  const batches = [];
  let current = [];
  let currentMoves = 0;
  let currentDirs = 0;
  let currentEntries = 0;
  const flush = () => {
    if (!current.length) return;
    batches.push({ start: current[0], end: current[current.length - 1], indices: current });
    current = [];
    currentMoves = 0;
    currentDirs = 0;
    currentEntries = 0;
  };
  for (const index of indices) {
    const weight = moveWeight(index);
    const metrics = getMetrics(index);
    if (current.length > 0 && (
      currentMoves + weight > MAX_DIRECTORY_BATCH_MOVES
      || currentDirs + metrics.dirs > MAX_DIRECTORY_BATCH_DIRS
      || currentEntries + metrics.entries > MAX_DIRECTORY_BATCH_ENTRIES
    )) {
      flush();
    }
    current.push(index);
    currentMoves += weight;
    currentDirs += metrics.dirs;
    currentEntries += metrics.entries;
  }
  flush();
  return batches;
}

function buildKnownDigestMap(fileStatsByMove) {
  const map = new Map();
  for (const fileStats of fileStatsByMove.values()) {
    for (const stat of fileStats.values()) {
      const key = `${stat.devBig ?? stat.dev}:${stat.inoBig ?? stat.ino}:${stat.sizeBig ?? stat.size}:${stat.modeBig ?? stat.mode}:${stat.mtimeNs}:${stat.ctimeNs}`;
      map.set(key, stat.sha256);
    }
  }
  return map;
}

async function seedActiveMemberSnapshotCache(roots, pending, journal, fileStatsByMove) {
  for (const [index, move] of journal.moves.entries()) {
    const fileStats = fileStatsByMove.get(index);
    if (!fileStats) continue;
    const candidate = pending.find((item) => item.entry.manifest.id === move.package_id);
    const sourceMember = candidate?.source.members.find(
      (member) => memberKey(member) === `${move.registry_kind}/${move.owner}`,
    );
    if (!sourceMember) continue;
    let activeRoot;
    try {
      activeRoot = await realPlainDirectory(resolveTransactionPath(roots, move.target), move.target);
    } catch {
      continue;
    }
    const files = [];
    const metadata = [];
    const fingerprintFiles = [];
    let complete = true;
    for (const file of sourceMember.files) {
      const saved = fileStats.get(snapshotRelativePath(file.relative_path));
      if (!saved || saved.sha256 !== file.sha256) {
        complete = false;
        break;
      }
      const activePath = path.join(activeRoot, file.relative_path);
      files.push({
        path: activePath,
        relative_path: file.relative_path,
        size: file.size,
        mode: file.mode,
        sha256: file.sha256,
      });
      metadata.push({
        path: activePath,
        relative_path: file.relative_path,
        dev: saved.devBig,
        ino: saved.inoBig,
        size: saved.sizeBig,
        mode: saved.modeBig,
        mtimeNs: saved.mtimeNs,
        ctimeNs: saved.ctimeNs,
      });
      recordVerifiedFileDigest({
        dev: saved.devBig,
        ino: saved.inoBig,
        size: saved.sizeBig,
        mode: saved.modeBig,
        mtimeNs: saved.mtimeNs,
        ctimeNs: saved.ctimeNs,
      }, saved.sha256);
      fingerprintFiles.push({
        path: file.relative_path,
        dev: String(saved.devBig),
        size: Number(saved.sizeBig),
        mode: Number(saved.modeBig),
        mtimeNs: String(saved.mtimeNs),
        ctimeNs: String(saved.ctimeNs),
        inode: String(saved.inoBig),
      });
    }
    if (!complete) continue;
    const directories = [...sourceMember.directories];
    const excludedEntries = [];
    const fingerprint = hashJson({ directories, excludedEntries, files: fingerprintFiles });
    const snapshot = { root: activeRoot, directories, files, digest: move.digest, excludedEntries };
    snapshotFileMetadata.set(files, metadata);
    const cacheKey = `active\0${roots.activeRegistryRoot}\0${move.registry_kind}/${move.owner}`;
    if (sourceSnapshotCache.size >= 1024) sourceSnapshotCache.delete(sourceSnapshotCache.keys().next().value);
    sourceSnapshotCache.set(cacheKey, { fingerprint, snapshot });
  }
}

function packageMoveCoordinates(roots, journal, key) {
  const { kind, start, end } = parsePublicationKey(key);
  if (kind === "retire" || kind === "unretire") {
    const retirement = journal.operation === "repair" ? journal.retirements?.[start] : undefined;
    if (!retirement || start !== end || retirement.previous_digest === null) throw new Error("Package publication has no exact retired owner index");
    const target = resolveTransactionPath(roots, retirement.target), backup = resolveTransactionPath(roots, retirement.backup);
    return kind === "retire" ? [[target, backup, retirement.previous_digest]] : [[backup, target, retirement.previous_digest]];
  }
  const tx = path.join(roots.transactionsRoot, journal.operation_id);
  for (let index = start; index <= end; index += 1) {
    if (!journal.moves[index]) throw new Error("Package publication has no exact owner index");
  }
  if (kind === "stage" && journal.operation !== "remove") {
    const coordinates = [];
    for (let index = start; index <= end; index += 1) {
      const move = journal.moves[index];
      coordinates.push([path.join(tx, `owner-${index}`), resolveTransactionPath(roots, move.stage), move.digest]);
    }
    return coordinates;
  }
  if (kind === "commit") {
    if (journal.operation === "install") {
      const coordinates = [];
      for (let index = start; index <= end; index += 1) {
        const move = journal.moves[index];
        coordinates.push([resolveTransactionPath(roots, move.stage), resolveTransactionPath(roots, move.target), move.digest]);
      }
      return coordinates;
    }
    if (journal.operation === "remove") {
      const coordinates = [];
      for (let index = start; index <= end; index += 1) {
        const move = journal.moves[index];
        coordinates.push([resolveTransactionPath(roots, move.target), resolveTransactionPath(roots, move.backup), move.digest]);
      }
      return coordinates;
    }
    // Repair commit: emit all backups first (wave 0), then all installs (wave 1).
    const backups = [];
    const installs = [];
    for (let index = start; index <= end; index += 1) {
      const move = journal.moves[index];
      const target = resolveTransactionPath(roots, move.target);
      const stage = resolveTransactionPath(roots, move.stage);
      const backup = resolveTransactionPath(roots, move.backup);
      if (move.previous_digest !== null) backups.push([target, backup, move.previous_digest]);
      installs.push([stage, target, move.digest]);
    }
    return [...backups, ...installs];
  }
  const move = journal.moves[start];
  const target = resolveTransactionPath(roots, move.target), stage = resolveTransactionPath(roots, move.stage), backup = resolveTransactionPath(roots, move.backup);
  const next = move.digest, previous = journal.operation === "repair" ? move.previous_digest : move.digest;
  if (kind === "undo" && journal.operation !== "install" && previous !== null) return [[backup, target, previous]];
  if (kind === "discard_stage" && journal.operation !== "remove") return [[stage, path.join(tx, `discard-stage-${start}`), next]];
  if (kind === "discard_target" && journal.operation !== "remove") return [[target, path.join(tx, `discard-target-${start}`), next]];
  throw new Error("Package publication has an invalid owner step");
}

function validatePackagePublications(roots, journal) {
  if (journal.schema_version !== 3) return;
  for (const [id, publication] of Object.entries(journal.file_publications)) {
    const receipt = journal.receipts.find(receipt => receipt.package_id === id);
    if (!receipt || publication.filePath !== receiptPath(roots, id)
      || publication.operationId !== `${packagePublicationId(journal, "receipt")}:${id}`
      || publication.content !== (journal.operation === "remove" ? null : `${JSON.stringify(receipt, null, 2)}\n`)
      || journal.operation === "remove" && publication.expectedBeforeHash === null) {
      throw new Error("Package receipt publication differs from its saved transaction");
    }
  }
  const coveredByKind = new Map();
  for (const [key, publication] of Object.entries(journal.publications)) {
    const parsed = parsePublicationKey(key);
    let covered = coveredByKind.get(parsed.kind);
    if (!covered) {
      covered = new Set();
      coveredByKind.set(parsed.kind, covered);
    }
    for (let i = parsed.start; i <= parsed.end; i += 1) {
      if (covered.has(i)) throw new Error("Package publication overlaps an existing owner index");
      covered.add(i);
    }
    const coordinates = packageMoveCoordinates(roots, journal, key);
    const content = JSON.stringify([packagePublicationId(journal, key), coordinates, publication]);
    if (validatedPackagePublications.get(publication) === content) continue;
    if (publication.moves.length !== coordinates.length) throw new Error("Package publication has a different owner movement set");
    for (const [index, movement] of publication.moves.entries()) {
      const [source, destination, digest] = coordinates[index];
      if (!isIdentityValue(movement.expected.identity.device) || !isIdentityValue(movement.expected.identity.inode)
        || movement.source !== source || movement.destination !== destination || movement.expected.digest_algorithm !== "sha256"
        || packageDirectoryDigest(movement.expected) !== digest) throw new Error("Package publication differs from its exact owner paths or content");
      const names = new Set();
      for (const entry of movement.expected.entries) {
        const parts = entry.relative_path.split("/");
        if (parts.some(part => !part || part === "." || part === ".." || part.includes("\\") || part.includes("\0") || (process.platform === "win32" && !windowsSegment(part)) || part === ".octopus-publication" || SOURCE_EXCLUDES.has(part))
          || path.isAbsolute(entry.relative_path) || names.has(entry.relative_path)
          || !isIdentityValue(entry.identity.device) || !isIdentityValue(entry.identity.inode)
          || !Number.isSafeInteger(entry.bytes)) throw new Error("Package publication has an invalid exact directory manifest");
        names.add(entry.relative_path);
      }
    }
    for (const [index, receipt] of publication.receipts.entries()) {
      if (receipt.index !== index || receipt.operation_id !== packagePublicationId(journal, key)
        || stableJson(receipt.movement) !== stableJson(publication.moves[index])
        || receipt.outcome === "applied" && receipt.error !== null
        || index && receipt.plan_hash !== publication.receipts[0].plan_hash) throw new Error("Package publication receipt differs from its original owner movement");
    }
    validatedPackagePublications.set(publication, content);
  }
}

async function publishPackageMoves(roots, journalPath, journal, key, retained, applied) {
  const publisher = packagePublisher(roots);
  if (!journal.publications[key]) {
    const moves = [];
    for (const [index, [source, destination, digest]] of packageMoveCoordinates(roots, journal, key).entries()) {
      const expected = retained?.[index] ?? await publisher.snapshotDirectory(source);
      if (packageDirectoryDigest(expected) !== digest) throw new Error(`Package owner changed before native publication: ${source}`);
      moves.push({ source, destination, expected });
    }
    journal.publications[key] = { moves, receipts: [] };
    validatePackagePublications(roots, journal);
    await writeJournal(journalPath, journal);
  } else validatePackagePublications(roots, journal);
  const publication = journal.publications[key];
  try {
    publication.receipts = await publisher.publishDirectoryMoves(packagePublicationId(journal, key), publication.moves);
  } catch (error) {
    if (Array.isArray(error.publicationReceipts)) {
      publication.receipts = error.publicationReceipts;
      validatePackagePublications(roots, journal);
      await writeJournal(journalPath, journal);
    }
    throw error;
  }
  if (applied) await applied();
  else await writeJournal(journalPath, journal);
  return publication.receipts;
}

async function reclaimPackagePublication(roots, publication, index) {
  const receipt = publication?.receipts[index];
  if (!receipt || receipt.outcome !== "applied") throw new Error("Package cleanup has no attributable directory publication");
  await packagePublisher(roots).reclaimDirectory(receipt.movement.destination, receipt, receipt.movement.expected);
}

async function discardPackageDirectory(roots, journalPath, journal, key, expected) {
  await publishPackageMoves(roots, journalPath, journal, key, [expected]);
  await reclaimPackagePublication(roots, journal.publications[key], 0);
}

async function preparePackageSnapshot(snapshot, stage, transactionRoot, index, onFile, copyState = { reflinkUnsupported: false }, extraOptions = {}) {
  const preparation = path.join(transactionRoot, `owner-${index}`);
  const prepared = await copySnapshot(snapshot, preparation, onFile, {
    copyState,
    syncFiles: false,
    collectPreimage: true,
    ...extraOptions,
  });
  if (await pathExists(stage)) throw new Error(`package stage appeared during preparation '${stage}'`);
  return prepared;
}

async function verifyMaterializedMoveMetadata(target, expectedPreimage, fileStats) {
  try {
    const rootStat = await lstatExact(target);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()
      || fileIdentityValue(rootStat.dev) !== expectedPreimage.identity.device
      || fileIdentityValue(rootStat.ino) !== expectedPreimage.identity.inode
      || (Number(rootStat.mode) & 0o7777) !== expectedPreimage.mode) {
      return false;
    }
    const observed = [];
    const visit = async (directory, relativeDirectory) => {
      const entries = await fs.readdir(directory, { withFileTypes: true });
      for (const entry of entries) {
        if (SOURCE_EXCLUDES.has(entry.name)) return false;
        const absolute = path.join(directory, entry.name);
        const stat = await lstatExact(absolute);
        if (entry.name === ".octopus-publication") {
          if (!stat.isDirectory() || stat.isSymbolicLink() || !privateEntry(absolute, stat.mode)) return false;
          continue;
        }
        if (stat.isSymbolicLink()) return false;
        const relative = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
        if (stat.isDirectory()) {
          observed.push({ relative_path: relative, kind: "directory", stat });
          if (!await visit(absolute, relative)) return false;
        } else if (stat.isFile()) {
          observed.push({ relative_path: relative, kind: "file", stat });
        } else {
          return false;
        }
      }
      return true;
    };
    if (!await visit(target, "")) return false;
    if (observed.length !== expectedPreimage.entries.length) return false;
    observed.sort((left, right) => compareDirectoryPaths(left.relative_path, right.relative_path));
    for (let i = 0; i < observed.length; i += 1) {
      const actual = observed[i];
      const expected = expectedPreimage.entries[i];
      if (actual.relative_path !== expected.relative_path
        || actual.kind !== expected.kind
        || fileIdentityValue(actual.stat.dev) !== expected.identity.device
        || fileIdentityValue(actual.stat.ino) !== expected.identity.inode
        || (Number(actual.stat.mode) & 0o7777) !== expected.mode) {
        return false;
      }
      if (expected.kind === "file") {
        const saved = fileStats.get(expected.relative_path);
        if (!saved
          || fileIdentityValue(actual.stat.dev) !== saved.dev
          || fileIdentityValue(actual.stat.ino) !== saved.ino
          || Number(actual.stat.mode) !== saved.mode
          || Number(actual.stat.size) !== saved.size
          || Number(actual.stat.size) !== expected.bytes
          || actual.stat.mtimeNs !== saved.mtimeNs
          || actual.stat.ctimeNs !== saved.ctimeNs
          || saved.sha256 !== expected.digest) {
          return false;
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

async function verifyMaterializedMoves(roots, moves, options = {}) {
  const journal = options.journal ?? null;
  const fileStatsByMove = options.fileStatsByMove instanceof Map ? options.fileStatsByMove : null;
  const verifiedTargets = new Map();
  for (const [index, move] of moves.entries()) {
    const target = resolveTransactionPath(roots, move.target);
    if (journal && fileStatsByMove) {
      const commitEntry = findPublicationForIndex(journal, "commit", index);
      const slots = commitEntry ? commitSlotsForMove(journal, commitEntry.key, index) : null;
      const installReceipt = slots?.installSlot !== null && slots?.installSlot !== undefined
        ? commitEntry.publication.receipts[slots.installSlot]
        : null;
      const fileStats = fileStatsByMove.get(index);
      if (installReceipt?.outcome === "applied"
        && fileStats
        && packageDirectoryDigest(installReceipt.movement.expected) === move.digest
        && await verifyMaterializedMoveMetadata(target, installReceipt.movement.expected, fileStats)) {
        verifiedTargets.set(move.target, move.digest);
        continue;
      }
    }
    const snapshot = await snapshotDirectory(target);
    if (snapshot.digest !== move.digest) throw new Error(`materialized owner '${move.target}' failed digest verification`);
    verifiedTargets.set(move.target, move.digest);
  }
  return verifiedTargets;
}

async function removeRepairBackups(roots, journal) {
  for (const [index, move] of journal.moves.entries()) {
    if (move.previous_digest !== null) {
      const entry = findPublicationForIndex(journal, "commit", index);
      const slots = entry ? commitSlotsForMove(journal, entry.key, index) : null;
      await reclaimPackagePublication(roots, entry?.publication, slots?.backupSlot ?? 0);
    }
  }
  for (const [index, retirement] of (journal.retirements ?? []).entries()) {
    if (retirement.previous_digest !== null) await reclaimPackagePublication(roots, journal.publications[`retire:${index}`], 0);
  }
}

async function retireOwners(roots, journalPath, journal) {
  for (const [index, retirement] of (journal.retirements ?? []).entries()) {
    if (retirement.previous_digest !== null) await publishPackageMoves(roots, journalPath, journal, `retire:${index}`);
    journal.retirements[index].state = "retired";
    await writeJournal(journalPath, journal);
  }
}

async function verifyRetiredOwners(roots, journal) {
  for (const retirement of journal.retirements ?? []) {
    if (await pathExists(resolveTransactionPath(roots, retirement.target))) {
      throw new Error(`retired package owner '${retirement.target}' is still present`);
    }
  }
}

async function restoreRetiredOwners(roots, journalPath, journal) {
  for (const index of [...(journal.retirements ?? []).keys()].reverse()) {
    const key = `retire:${index}`;
    if (!journal.publications[key]) continue;
    try { await publishPackageMoves(roots, journalPath, journal, key); }
    catch (error) {
      if (journal.publications[key].receipts.length !== journal.publications[key].moves.length
        || journal.publications[key].receipts.some(receipt => receipt.outcome === "uncertain")) throw error;
    }
    const receipt = journal.publications[key].receipts[0];
    if (receipt?.outcome === "applied") await publishPackageMoves(roots, journalPath, journal, `unretire:${index}`, [receipt.movement.expected]);
  }
}

async function createTransactionRoot(roots, operationId, journal) {
  const transactionRoot = path.join(roots.transactionsRoot, operationId);
  if (!isPathInside(roots.transactionsRoot, transactionRoot) || journal.operation_id !== operationId) throw new Error("Invalid package operation root");
  if (await pathExists(transactionRoot)) throw new Error(`package transaction '${operationId}' already exists`);
  const preparationRoot = path.join(roots.transactionsRoot, `.prepare.${operationId}.${crypto.randomBytes(6).toString("hex")}`);
  await createPrivateDirectory(preparationRoot, { exclusive: true });
  const journalWrite = await writeJournal(path.join(preparationRoot, "journal.json"), journal);
  return publishPreparedTransaction(roots, preparationRoot, { journal, journalWrite });
}

async function buildSingleJournalPreimage(directory, journalWrite) {
  if (!journalWrite || typeof journalWrite.sha256 !== "string" || !Number.isSafeInteger(journalWrite.bytes)) return null;
  try {
    const rootStat = await lstatExact(directory);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null;
    const entries = await fs.readdir(directory, { withFileTypes: true });
    const visible = [];
    for (const entry of entries) {
      if (entry.name === ".octopus-publication") {
        const metaStat = await fs.lstat(path.join(directory, entry.name));
        if (!metaStat.isDirectory() || metaStat.isSymbolicLink() || !privateEntry(path.join(directory, entry.name), metaStat.mode)) return null;
        continue;
      }
      visible.push(entry);
    }
    if (visible.length !== 1 || visible[0].name !== "journal.json") return null;
    const journalStat = await lstatExact(path.join(directory, "journal.json"));
    if (!journalStat.isFile() || journalStat.isSymbolicLink() || journalStat.size !== BigInt(journalWrite.bytes)) return null;
    return {
      identity: { device: fileIdentityValue(rootStat.dev), inode: fileIdentityValue(rootStat.ino) },
      mode: Number(rootStat.mode) & 0o7777,
      digest_algorithm: "sha256",
      entries: [{
        relative_path: "journal.json",
        kind: "file",
        identity: { device: fileIdentityValue(journalStat.dev), inode: fileIdentityValue(journalStat.ino) },
        mode: Number(journalStat.mode) & 0o7777,
        bytes: Number(journalStat.size),
        digest: journalWrite.sha256,
      }],
    };
  } catch {
    return null;
  }
}

async function publishPreparedTransaction(roots, preparationRoot, options = {}) {
  const match = PREPARED_TRANSACTION_ROOT.exec(path.basename(preparationRoot));
  if (!match || path.dirname(preparationRoot) !== roots.transactionsRoot) throw new Error("Invalid prepared package root");
  const journal = options.journal ?? parseTransaction((await readJsonDocument(path.join(preparationRoot, "journal.json"), "prepared package transaction", 64 * 1024 * 1024)).value, preparationRoot);
  if (journal.schema_version !== 3 || journal.operation_id !== match[1] || journal.phase !== "prepared"
    || journal.moves.some(move => move.state !== "planned") || Object.keys(journal.publications).length || Object.keys(journal.file_publications).length) {
    throw new Error("Prepared package root has an uncertain or already-started publication");
  }
  const destination = path.join(roots.transactionsRoot, journal.operation_id);
  const file = path.join(roots.transactionsRoot, `.prepare.${journal.operation_id}.${journal.publication_id}.json`);
  let knownRecord = null;
  if (!await pathExists(file)) {
    const expected = await buildSingleJournalPreimage(preparationRoot, options.journalWrite)
      ?? await packagePublisher(roots).snapshotDirectory(preparationRoot);
    knownRecord = {
      schema_version: 1,
      operation_id: journal.operation_id,
      publication_id: journal.publication_id,
      attempt: 0,
      movement: { source: preparationRoot, destination, expected },
    };
    await writeJsonAtomic(file, knownRecord, 0o600, true);
  }
  return finishPackagePreparation(roots, file, knownRecord);
}

async function finishPackagePreparation(roots, file, knownRecord = null) {
  const match = PREPARATION_PUBLICATION_FILE.exec(path.basename(file));
  const record = knownRecord ?? (await readJsonDocument(file, "package preparation publication", 64 * 1024 * 1024)).value;
  if (!match || path.dirname(file) !== roots.transactionsRoot || record.schema_version !== 1
    || record.operation_id !== match[1] || record.publication_id !== match[2] || Object.keys(record).length !== 5
    || !Number.isSafeInteger(record.attempt) || record.attempt < 0
    || !PREPARED_TRANSACTION_ROOT.test(path.basename(record.movement?.source ?? ""))
    || PREPARED_TRANSACTION_ROOT.exec(path.basename(record.movement.source))[1] !== record.operation_id
    || path.dirname(record.movement.source) !== roots.transactionsRoot
    || record.movement.destination !== path.join(roots.transactionsRoot, record.operation_id)
    || record.movement.expected?.entries?.length !== 1 || record.movement.expected.entries[0].relative_path !== "journal.json"
    || record.movement.expected.entries[0].kind !== "file") throw new Error("Invalid exact package preparation plan");
  const publisher = packagePublisher(roots), operation = () => `${packagePublicationId(record, "prepare")}:${record.attempt}`;
  try { await publisher.publishDirectoryMoves(operation(), [record.movement]); }
  catch (error) {
    if (error.publicationReceipts?.length !== 1 || error.publicationReceipts[0].outcome !== "not_applied"
      || await pathExists(record.movement.destination)
      || stableJson(await publisher.snapshotDirectory(record.movement.source)) !== stableJson(record.movement.expected)) throw error;
    record.attempt += 1;
    await writeJsonAtomic(file, record, 0o600, true);
    await publisher.publishDirectoryMoves(operation(), [record.movement]);
  }
  await fs.unlink(file);
  await syncDirectory(roots.transactionsRoot);
  const destination = record.movement.destination;
  return destination;
}

async function removeTransactionRoot(transactionRoot, roots, options = {}) {
  const operationId = path.basename(transactionRoot);
  if (!SAFE_OPERATION_ID.test(operationId) || path.dirname(transactionRoot) !== roots.transactionsRoot) throw new Error("Invalid package transaction cleanup root");
  const file = path.join(roots.transactionsRoot, `.cleanup.${operationId}.json`);
  let knownRecord = null;
  if (!await pathExists(file)) {
    const expected = await buildSingleJournalPreimage(transactionRoot, options.journalWrite)
      ?? await packagePublisher(roots).snapshotDirectory(transactionRoot);
    const destination = path.join(roots.transactionsRoot, `.cleanup.${operationId}.${sha256Bytes(Buffer.from(operationId)).slice(0, 12)}`);
    const journal = options.journal ?? parseTransaction((await readJsonDocument(path.join(transactionRoot, "journal.json"), "package cleanup transaction", 64 * 1024 * 1024)).value, transactionRoot);
    knownRecord = {
      schema_version: 1,
      operation_id: operationId,
      publication_id: journal.publication_id,
      movement: { source: transactionRoot, destination, expected },
    };
    await writeJsonAtomic(file, knownRecord, 0o600, true);
  }
  await finishPackageCleanup(roots, file, knownRecord);
}

async function discardUnpublishedPreparation(roots, source) {
  const match = PREPARED_TRANSACTION_ROOT.exec(path.basename(source));
  if (!match || path.dirname(source) !== roots.transactionsRoot || await pathExists(path.join(roots.transactionsRoot, match[1]))) {
    throw new Error("Unpublished package preparation has conflicting ownership");
  }
  const publisher = packagePublisher(roots), expected = await publisher.snapshotDirectory(source);
  if (!privateEntry(source, expected.mode) || expected.entries.length > 1 || expected.entries.some(entry =>
    entry.kind !== "file" || !/^\.journal\.json\.[0-9]+\.[a-f0-9]{12}\.tmp$/.test(entry.relative_path) || !privateEntry(path.join(source, entry.relative_path), entry.mode))) {
    throw new Error("Unpublished package preparation contains foreign entries");
  }
  const operationId = match[1], file = path.join(roots.transactionsRoot, `.cleanup.${operationId}.json`);
  const destination = path.join(roots.transactionsRoot, `.cleanup.${operationId}.${sha256Bytes(Buffer.from(operationId)).slice(0, 12)}`);
  await writeJsonAtomic(file, { schema_version: 1, operation_id: operationId,
    publication_id: sha256Bytes(Buffer.from(path.basename(source))).slice(0, 32), movement: { source, destination, expected } }, 0o600);
  await finishPackageCleanup(roots, file);
}

async function finishPackageCleanup(roots, file, knownRecord = null) {
  const match = CLEANUP_PUBLICATION_FILE.exec(path.basename(file));
  if (!match || path.dirname(file) !== roots.transactionsRoot) throw new Error("Invalid package cleanup proof path");
  const record = knownRecord ?? (await readJsonDocument(file, "package cleanup publication", 64 * 1024 * 1024)).value;
  const operationId = match[1], source = record.movement?.source;
  const preparation = typeof source === "string" ? PREPARED_TRANSACTION_ROOT.exec(path.basename(source)) : null;
  const destination = path.join(roots.transactionsRoot, `.cleanup.${operationId}.${sha256Bytes(Buffer.from(operationId)).slice(0, 12)}`);
  if (record.schema_version !== 1 || record.operation_id !== operationId || !/^[a-f0-9]{32}$/.test(record.publication_id) || Object.keys(record).length !== 4
    || typeof source !== "string" || path.dirname(source) !== roots.transactionsRoot
    || !(source === path.join(roots.transactionsRoot, operationId) || preparation?.[1] === operationId)
    || record.movement?.destination !== destination) throw new Error("Package cleanup proof differs from its original transaction");
  const publisher = packagePublisher(roots);
  const receipts = await publisher.publishDirectoryMoves(`package:${operationId}:${record.publication_id}:cleanup`, [record.movement]);
  await publisher.reclaimDirectory(destination, receipts[0], record.movement.expected);
  await fs.unlink(file);
  await syncDirectory(roots.transactionsRoot);
}

async function writeJournal(file, journal) {
  validateTransactionDocument(journal, file);
  return writeJsonAtomic(file, journal, 0o600, true);
}

async function writeJsonAtomic(file, value, mode, compact = false) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const body = Buffer.from(`${compact ? JSON.stringify(value) : JSON.stringify(value, null, 2)}\n`, "utf8");
  const temporary = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  const handle = await fs.open(temporary, "wx", mode);
  try {
    await handle.writeFile(body);
    await handle.chmod(mode);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await moveFile(temporary, file);
  await syncDirectory(path.dirname(file));
  return { bytes: body.byteLength, sha256: sha256Bytes(body) };
}


function validateMovePaths(roots, move, operationId) {
  const member = { registry_kind: move.registry_kind, owner: move.owner };
  if (move.target !== memberRelative(member)) throw new Error(`transaction target disagrees with owner '${memberKey(member)}'`);
  if (move.stage !== transactionRelative(member, operationId, "stage")) throw new Error(`transaction stage disagrees with owner '${memberKey(member)}'`);
  if (move.backup !== transactionRelative(member, operationId, "backup")) throw new Error(`transaction backup disagrees with owner '${memberKey(member)}'`);
  for (const relative of [move.target, move.stage, move.backup]) resolveTransactionPath(roots, relative);
}

function resolveTransactionPath(roots, relative) {
  if (typeof relative !== "string" || path.isAbsolute(relative)) throw new Error(`transaction path must be registry-relative: ${relative}`);
  const resolved = path.resolve(roots.activeRegistryRoot, relative);
  if (!isPathInside(roots.activeRegistryRoot, resolved)) throw new Error(`transaction path escapes active registry: ${relative}`);
  const parent = path.dirname(resolved);
  if (fsSync.existsSync(parent)) {
    const stat = fsSync.lstatSync(parent);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`transaction parent is not a plain directory: ${parent}`);
  }
  return resolved;
}

function transactionRelative(member, operationId, suffix) {
  return path.posix.join(member.registry_kind, `.${member.owner}.${operationId}.${suffix}`);
}

function receiptPath(roots, packageId) {
  const id = requiredId(packageId, "package receipt id");
  return path.join(roots.receiptsRoot, `${id}.json`);
}

function orderedMembers(members) {
  return [...members].sort((left, right) => (
    Number(left.primary === true) - Number(right.primary === true)
    || memberKey(left).localeCompare(memberKey(right))
  ));
}

function memberPath(registryRoot, member) {
  const registryKind = requiredRegistryKind(member.registry_kind);
  const owner = requiredId(member.owner, "registry owner");
  return path.join(registryRoot, registryKind, owner);
}

function memberRelative(member) {
  return path.posix.join(requiredRegistryKind(member.registry_kind), requiredId(member.owner, "registry owner"));
}

function memberKey(member) {
  return `${requiredRegistryKind(member.registry_kind)}/${requiredId(member.owner, "registry owner")}`;
}

function assertNoRepeatedTransactionOwners(candidates) {
  const seen = new Map();
  for (const candidate of candidates) {
    for (const member of candidate.entry.manifest.members) {
      const key = memberKey(member);
      const previous = seen.get(key);
      if (previous) throw new Error(`transaction packages '${previous}' and '${candidate.entry.manifest.id}' share owner '${key}'`);
      seen.set(key, candidate.entry.manifest.id);
    }
  }
}

function requireLibraryPackage(library, packageId) {
  const entry = library.packages.find((candidate) => candidate.manifest.id === packageId);
  if (!entry) throw new Error(`local package '${packageId}' is unavailable`);
  return entry;
}

function normalizeDigestMap(value, packageIds, label) {
  if (!isRecord(value)) throw new Error(`${label} must be an object`);
  const result = {};
  for (const packageId of packageIds) {
    const digest = value[packageId];
    if (typeof digest !== "string" || !DIGEST.test(digest)) throw new Error(`${label}.${packageId} must be a SHA-256 digest`);
    result[packageId] = digest;
  }
  const unexpected = Object.keys(value).filter((packageId) => !packageIds.includes(packageId));
  if (unexpected.length) throw new Error(`${label} contains unselected packages: ${unexpected.join(", ")}`);
  return result;
}

function normalizeRepairExpectations(value, packageIds) {
  if (!isRecord(value)) throw new Error("expectedRepairs must be an object");
  const result = {};
  for (const packageId of packageIds) {
    const expected = value[packageId];
    if (!isRecord(expected)) throw new Error(`expectedRepairs.${packageId} must be an object`);
    const sourceDigest = expected.sourceDigest;
    const installedDigest = expected.installedDigest;
    const receiptState = expected.receiptState;
    const receiptDigest = expected.receiptDigest;
    if (!DIGEST.test(sourceDigest)) throw new Error(`expectedRepairs.${packageId}.sourceDigest must be a SHA-256 digest`);
    if (!DIGEST.test(installedDigest)) throw new Error(`expectedRepairs.${packageId}.installedDigest must be a SHA-256 digest`);
    if (!new Set(["missing", "stale", "valid"]).has(receiptState)) {
      throw new Error(`expectedRepairs.${packageId}.receiptState must be missing, stale or valid`);
    }
    if (receiptState === "missing" ? receiptDigest !== null : !DIGEST.test(receiptDigest)) {
      throw new Error(`expectedRepairs.${packageId}.receiptDigest does not match receiptState`);
    }
    result[packageId] = { sourceDigest, installedDigest, receiptState, receiptDigest };
  }
  const unexpected = Object.keys(value).filter((packageId) => !packageIds.includes(packageId));
  if (unexpected.length) throw new Error(`expectedRepairs contains unselected packages: ${unexpected.join(", ")}`);
  return result;
}

function requiredUniqueIds(value, label, allowEmpty = false) {
  if (!Array.isArray(value) || !allowEmpty && value.length === 0) throw new Error(`${label} must be ${allowEmpty ? "an" : "a non-empty"} array`);
  const ids = value.map((candidate, index) => requiredId(candidate, `${label}[${index}]`));
  const repeated = repeatedValues(ids);
  if (repeated.length) throw new Error(`${label} repeats ids: ${repeated.join(", ")}`);
  return ids;
}

function requiredOperationId(value) {
  if (typeof value !== "string" || !SAFE_OPERATION_ID.test(value)) throw new Error("operationId is invalid");
  return value;
}

function requiredRegistryKind(value) {
  if (typeof value !== "string" || !REGISTRY_KINDS.has(value)) throw new Error(`registry kind is invalid: ${value}`);
  return value;
}

function requiredId(value, label) {
  if (typeof value !== "string" || !SAFE_ID.test(value)) throw new Error(`${label} is invalid`);
  return value;
}

function optionalId(value, label) {
  if (value === undefined || value === null || value === "") return "";
  return requiredId(value, label);
}

function requiredAbsolutePath(value, label) {
  if (!absoluteHostPath(value)) throw new Error(`${label} must be absolute`);
  return value;
}

function repeatedValues(values) {
  const seen = new Set();
  const repeated = new Set();
  for (const value of values) {
    if (seen.has(value)) repeated.add(value);
    seen.add(value);
  }
  return [...repeated].sort();
}

function driverDescription(descriptor) {
  const capabilities = Array.isArray(descriptor?.capabilities)
    ? descriptor.capabilities.map(stringValue).filter(Boolean).slice(0, 6)
    : [];
  return capabilities.length
    ? `Provides ${capabilities.map(humanizeId).join(", ")}.`
    : "Provides a worker environment for agent operations.";
}

function humanizeId(value) {
  return String(value).split(/[._-]+/).filter(Boolean).map((part) => (
    part.charAt(0).toUpperCase() + part.slice(1)
  )).join(" ");
}

function hashJson(value) {
  return crypto.createHash("sha256").update(stableJson(value)).digest("hex");
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function schemaError(label, errors) {
  const detail = (errors ?? []).slice(0, 8).map((error) => `${error.instancePath || "/"} ${error.message}`).join("; ");
  return new Error(`${label} is invalid${detail ? `: ${detail}` : ""}`);
}

async function readJsonDocument(file, label, maximum = 4 * 1024 * 1024) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`${label} is not a regular file: ${file}`);
  if (stat.size <= 0 || stat.size > maximum) throw new Error(`${label} size is invalid: ${file}`);
  const body = await fs.readFile(file);
  if (body.byteLength !== stat.size) throw new Error(`${label} changed while reading: ${file}`);
  let value;
  try {
    value = JSON.parse(body.toString("utf8"));
    requireFiniteJson(value, label);
  } catch (error) {
    throw new Error(`${label} is malformed JSON: ${errorMessage(error)}`);
  }
  if (!isRecord(value)) throw new Error(`${label} must be a JSON object`);
  return { value, digest: crypto.createHash("sha256").update(body).digest("hex") };
}

async function readOptionalDirectory(directory) {
  try {
    await requirePlainDirectory(directory, directory);
    return await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

async function requirePlainDirectory(directory, label) {
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`${label} is not a plain directory`);
}

async function realPlainDirectory(directory, label) {
  await requirePlainDirectory(directory, label);
  const resolved = await fs.realpath(directory);
  await requirePlainDirectory(resolved, label);
  return resolved;
}

async function lstatExact(filePath) {
  return fs.lstat(filePath, { bigint: true });
}

async function fstatExact(handle) {
  return handle.stat({ bigint: true });
}

function inodeCacheKey(stat) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mode}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

async function pathExists(candidate) {
  try {
    await fs.lstat(candidate);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function isPathInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== "" && !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative);
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringValue(value) {
  return typeof value === "string" ? value.trim() : "";
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function reportProgress(onProgress, payload) {
  if (typeof onProgress !== "function") return;
  onProgress({ ...payload, percent: Math.max(0, Math.min(100, Number(payload.percent) || 0)) });
}

function registerLocalPackageMutationGuard(options) {
  const stateRoot = path.resolve(requiredAbsolutePath(options?.stateRoot, "stateRoot"));
  const guard = options?.guard;
  if (typeof guard !== "function") throw new Error("local package mutation guard must be a function");
  const guards = packageMutationGuards.get(stateRoot) ?? new Set();
  guards.add(guard);
  packageMutationGuards.set(stateRoot, guards);
  return () => {
    guards.delete(guard);
    if (guards.size === 0) packageMutationGuards.delete(stateRoot);
  };
}

async function assertPackageMutationAllowed(roots, assertMutable, packageIds) {
  await assertRegisteredPackageMutationAllowed(roots, packageIds);
  if (assertMutable === undefined) return;
  if (typeof assertMutable !== "function") throw new Error("assertMutable must be a function");
  await assertMutable([...packageIds]);
}

async function assertRegisteredPackageMutationAllowed(roots, packageIds) {
  const guards = packageMutationGuards.get(path.resolve(roots.stateRoot));
  if (!guards) return;
  for (const guard of guards) await guard([...packageIds]);
}

function transactionPackageIds(journal) {
  return [...new Set([
    ...journal.receipts.map((receipt) => receipt.package_id),
    ...journal.moves.map((move) => move.package_id),
  ])].sort();
}

async function withPackageStateRead(roots, operation) {
  return withPackageStateLock(roots.stateRoot, async (acquireExclusive) => {
    await ensurePackageState(roots);
    if ((await packageTransactionEntries(roots)).length) {
      packagePublisher(roots);
      await acquireExclusive();
      await recoverLocalPackageTransactionsUnlocked(roots);
    }
    return operation();
  }, true);
}

function withPackageStateLock(stateRoot, operation, shared = false) {
  return require("./clientFileLock.cjs").withClientFileLock({
    directory: path.resolve(stateRoot), filename: "maintenance-lock.sqlite", shared,
    busyCode: "package_maintenance_busy",
    busyMessage: "Package files are in use by another client. Wait for the current read or update to finish and retry.",
  }, operation);
}

module.exports = {
  withInstalledAgentPreset,
  applyLocalApplicationPack,
  copySnapshot,
  deduplicateInstalledRegistryFiles,
  inspectLocalPackageCatalog,
  inspectLocalPackageDiagnostics,
  inspectLocalPackageDrift,
  inspectLocalPackageInstallation,
  installLocalPackages,
  readLocalPackageCatalog,
  readLocalPackageInstallation,
  readLocalPackageSourcePackage,
  registerLocalPackageMutationGuard,
  recoverLocalPackageTransactions,
  repairLocalPackages,
  removeLocalPackages,
  withLocalPackageInstallation,
};
