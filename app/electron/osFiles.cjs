const fs = require("node:fs/promises");
const path = require("node:path");
const { requiredString } = require("./projection/values.cjs");
const {
  listDirectoryInsideRoot,
  readTextFileInsideRoot,
  resolvePathInsideRoot,
  writeTextFileInsideRoot,
} = require("./workerEnvironmentFiles.cjs");

const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const OS_ROOT_OPTIONS = {
  checkRootStat: false,
  label: "OS Files",
  pathLabel: "OS file",
  limitError: (count, limit) => `Directory has ${count} entries; OS Files limit is ${limit}`,
  maxTextBytes: MAX_TEXT_BYTES,
  writeLabel: "OS Files save",
  digestLabel: "OS Files",
  maxTextError: (limit) => `OS Files save exceeds ${limit / (1024 * 1024)} MB`,
  changedAfterOpen: "File changed after it was opened; reload before saving",
  changedDuringPrepare: "File changed while the replacement was being prepared; reload before saving",
};

function createOsFileStore(options) {
  if (typeof options?.resolveRoots !== "function") {
    throw new Error("OS file store requires an explicit root resolver");
  }

  async function roots() {
    const resolved = await resolveRoots(options);
    return {
      roots: resolved.map(({ id, label, root }) => ({ id, label, path: root })),
    };
  }

  async function list(request) {
    const descriptor = await resolveRoot(options, request?.rootId);
    const result = await listDirectoryInsideRoot(descriptor.root, request?.path, OS_ROOT_OPTIONS);
    return { rootId: descriptor.id, ...result };
  }

  async function read(request) {
    const descriptor = await resolveRoot(options, request?.rootId);
    const result = await readTextFileInsideRoot(descriptor.root, request?.path, OS_ROOT_OPTIONS);
    return { rootId: descriptor.id, ...result };
  }

  async function write(request) {
    const descriptor = await resolveRoot(options, request?.rootId);
    const result = await writeTextFileInsideRoot(descriptor.root, request, OS_ROOT_OPTIONS);
    return { rootId: descriptor.id, ...result };
  }

  async function resolvePath(request) {
    const descriptor = await resolveRoot(options, request?.rootId);
    const result = await resolvePathInsideRoot(descriptor.root, request?.path, OS_ROOT_OPTIONS);
    return { rootId: descriptor.id, ...result };
  }

  return { list, read, resolvePath, roots, write };
}

async function resolveRoots(options) {
  const candidates = await options.resolveRoots();
  if (!Array.isArray(candidates)) throw new Error("OS file roots are unavailable");
  const seenIds = new Set();
  const seenPaths = new Set();
  const roots = [];
  for (const candidate of candidates) {
    const id = requiredId(candidate?.id, "root id");
    const label = requiredString(candidate?.label, "root label");
    const rootValue = requiredString(candidate?.root, "root path");
    if (!path.isAbsolute(rootValue)) throw new Error(`OS file root ${id} must be absolute`);
    const stat = await fs.lstat(rootValue);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`OS file root ${id} is not a regular directory`);
    const root = await fs.realpath(rootValue);
    if (seenIds.has(id)) throw new Error(`OS file root id is duplicated: ${id}`);
    seenIds.add(id);
    if (seenPaths.has(root)) continue;
    seenPaths.add(root);
    roots.push({ id, label, root });
  }
  if (!roots.length) throw new Error("OS Files has no admitted roots");
  return roots;
}

async function resolveRoot(options, rootIdValue) {
  const rootId = requiredId(rootIdValue, "rootId");
  const roots = await resolveRoots(options);
  const descriptor = roots.find((candidate) => candidate.id === rootId);
  if (!descriptor) throw new Error(`OS file root is not admitted: ${rootId}`);
  return descriptor;
}

function requiredId(value, label) {
  const text = requiredString(value, label);
  if (text.length > 128 || !/^[a-z0-9][a-z0-9_-]*$/.test(text)) throw new Error(`${label} is invalid`);
  return text;
}

module.exports = { createOsFileStore };
