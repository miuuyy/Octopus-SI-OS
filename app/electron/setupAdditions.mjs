export const SETUP_ADDITIONS_LIMITS = Object.freeze({
  bytes: 1024 * 1024,
  files: 256,
  folders: 32,
  skills: 64,
  artifacts: 64,
  agents: 64,
  triggers: 32,
});

export const SETUP_AGENT_ICONS = Object.freeze([
  "default", "strict", "calm", "curious", "glasses", "goggles", "visor", "eyepiece",
  "headphones", "headset", "headband", "hardhat",
]);

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/;
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const FIELDS = Object.freeze(["files", "skills", "artifacts", "agents", "triggers"]);

export function parseSetupFolder(value, label) {
  const segments = homeSegments(value, label);
  if (segments.some((segment) => segment.startsWith("."))) throw new Error(`${label} cannot be a hidden folder.`);
  if (segments[0].toLowerCase() === "library") throw new Error(`${label} cannot be inside the Library folder.`);
  return `~/${segments.join("/")}`;
}

export function parseSetupFolders(value, label) {
  const folders = list(value, label, SETUP_ADDITIONS_LIMITS.folders).map((folder, index) => parseSetupFolder(folder, `${label} ${index + 1}`));
  if (new Set(folders).size !== folders.length) throw new Error(`${label} repeat a folder.`);
  return folders;
}

export function setupTriggerInterfaceId(id) {
  return `world_${id.replaceAll("-", "_")}`;
}

export function setupArtifactId(id) {
  return `artifact-${id}`;
}

export function setupFolders(additions, projects) {
  const folders = [
    ...projects.flatMap((project) => project.folders ?? []),
    ...(additions?.triggers ?? []).flatMap((trigger) => trigger.folder ? [trigger.folder] : []),
  ];
  return [...new Set(folders)].sort();
}

export function parseSetupAdditions(value, projects) {
  const row = exact(value, FIELDS, FIELDS, "The setup additions");
  if (new TextEncoder().encode(JSON.stringify(row)).byteLength > SETUP_ADDITIONS_LIMITS.bytes) {
    throw new Error("This setup carries more text than Octopus accepts.");
  }
  const projectKeys = new Set(projects.map((project) => project.key));
  const artifacts = list(row.artifacts ?? [], "Attached artifacts", SETUP_ADDITIONS_LIMITS.artifacts).map((entry, index) => parseArtifact(entry, index));
  unique(artifacts, "attached artifact");
  const artifactIds = new Set(artifacts.map((artifact) => artifact.id));
  const skills = list(row.skills ?? [], "Skills", SETUP_ADDITIONS_LIMITS.skills).map((entry, index) => parseSkill(entry, index, projectKeys));
  unique(skills, "skill");
  const agents = list(row.agents ?? [], "Agents", SETUP_ADDITIONS_LIMITS.agents).map((entry, index) => parseAgent(entry, index, projectKeys, artifactIds));
  unique(agents, "Agent");
  const triggers = list(row.triggers ?? [], "Triggers", SETUP_ADDITIONS_LIMITS.triggers).map((entry, index) => parseTrigger(entry, index, projectKeys, artifactIds));
  unique(triggers, "trigger");
  const folders = setupFolders({ triggers }, projects);
  const files = list(row.files ?? [], "Files", SETUP_ADDITIONS_LIMITS.files).map((entry, index) => parseFile(entry, index, folders));
  const paths = new Set(files.map((file) => file.path.toLowerCase()));
  if (paths.size !== files.length) throw new Error("The setup writes one file twice.");
  for (const folder of folders) {
    if (paths.has(folder.toLowerCase())) throw new Error(`'${folder}' is both a folder and a file.`);
  }
  for (const file of files) {
    const segments = file.path.split("/");
    for (let depth = 2; depth < segments.length; depth += 1) {
      if (paths.has(segments.slice(0, depth).join("/").toLowerCase())) throw new Error(`'${file.path}' is inside another file.`);
    }
  }
  return {
    ...(files.length ? { files } : {}),
    ...(skills.length ? { skills } : {}),
    ...(artifacts.length ? { artifacts } : {}),
    ...(agents.length ? { agents } : {}),
    ...(triggers.length ? { triggers } : {}),
  };
}

function parseFile(value, index, folders) {
  const label = `File ${index + 1}`;
  const row = exact(value, ["path", "text"], [], label);
  const segments = homeSegments(row.path, `${label} path`);
  if (segments.some((segment) => segment.toLowerCase() === ".git")) throw new Error(`${label} cannot be inside a .git folder.`);
  const path = `~/${segments.join("/")}`;
  if (!folders.some((folder) => path.startsWith(`${folder}/`))) {
    throw new Error(`'${path}' is outside the folders this setup declares.`);
  }
  return { path, text: body(row.text, label) };
}

function parseSkill(value, index, projectKeys) {
  const label = `Skill ${index + 1}`;
  const row = exact(value, ["id", "title", "description", "applicability", "text", "project_keys"], [], label);
  return {
    id: slug(row.id, `${label} id`),
    title: line(row.title, `${label} title`, 160),
    description: line(row.description, `${label} description`, 600),
    applicability: line(row.applicability, `${label} applicability`, 600),
    text: body(row.text, label),
    project_keys: keys(row.project_keys, `${label} projects`, projectKeys),
  };
}

function parseArtifact(value, index) {
  const label = `Attached artifact ${index + 1}`;
  const row = exact(value, ["id", "description", "text"], [], label);
  return {
    id: slug(row.id, `${label} id`),
    description: line(row.description, `${label} description`, 600),
    text: body(row.text, label),
  };
}

function parseAgent(value, index, projectKeys, artifactIds) {
  const label = `Agent ${index + 1}`;
  const row = exact(value, ["id", "project_key", "name", "icon", "model", "artifact_ids"], [], label);
  const projectKey = identifier(row.project_key, `${label} project`);
  if (!projectKeys.has(projectKey)) throw new Error(`${label} belongs to a project the setup does not define.`);
  const icon = line(row.icon, `${label} icon`, 40);
  if (!SETUP_AGENT_ICONS.includes(icon)) throw new Error(`${label} uses the icon '${icon}', which Octopus does not have.`);
  return {
    id: slug(row.id, `${label} id`),
    project_key: projectKey,
    name: line(row.name, `${label} name`, 80),
    icon,
    model: parseModel(row.model, `${label} model`),
    artifact_ids: keys(row.artifact_ids, `${label} attached artifacts`, artifactIds),
  };
}

function parseTrigger(value, index, projectKeys, artifactIds) {
  const label = `Trigger ${index + 1}`;
  const row = exact(value, ["id", "project_key", "schedule", "text", "model", "folder", "artifact_ids"], ["model", "folder"], label);
  const projectKey = row.project_key === null ? null : identifier(row.project_key, `${label} project`);
  if (projectKey !== null && !projectKeys.has(projectKey)) throw new Error(`${label} belongs to a project the setup does not define.`);
  if (projectKey !== null && row.folder !== undefined) throw new Error(`${label} is in a project, whose folders it already works in.`);
  return {
    id: slug(row.id, `${label} id`),
    project_key: projectKey,
    schedule: parseSchedule(row.schedule, `${label} schedule`),
    text: body(row.text, label),
    ...(row.model === undefined ? {} : { model: parseModel(row.model, `${label} model`) }),
    ...(row.folder === undefined ? {} : { folder: parseSetupFolder(row.folder, `${label} folder`) }),
    artifact_ids: keys(row.artifact_ids, `${label} attached artifacts`, artifactIds),
  };
}

function parseSchedule(value, label) {
  const row = exact(value, ["once_after_seconds", "interval_seconds", "cron"], ["once_after_seconds", "interval_seconds", "cron"], label);
  const chosen = Object.keys(row);
  if (chosen.length !== 1) throw new Error(`${label} must declare exactly one of once_after_seconds, interval_seconds or cron.`);
  if (chosen[0] === "cron") {
    const cron = line(row.cron, label, 120).split(/\s+/).join(" ");
    if (cron.split(" ").length !== 5) throw new Error(`${label} must be a five-field cron expression.`);
    return { cron };
  }
  const seconds = row[chosen[0]];
  if (!Number.isSafeInteger(seconds) || seconds < 60 || seconds > 31536000) {
    throw new Error(`${label} must be between one minute and one year, in seconds.`);
  }
  return { [chosen[0]]: seconds };
}

function parseModel(value, label) {
  const row = exact(value, ["provider", "id", "reasoning_effort", "service_tier"], ["reasoning_effort", "service_tier"], label);
  return {
    provider: identifier(row.provider, `${label} provider`),
    id: line(row.id, `${label} id`, 256),
    ...(row.reasoning_effort === undefined ? {} : { reasoning_effort: line(row.reasoning_effort, `${label} effort`, 80) }),
    ...(row.service_tier === undefined ? {} : { service_tier: line(row.service_tier, `${label} speed`, 80) }),
  };
}

function homeSegments(value, label) {
  if (typeof value !== "string" || !value.startsWith("~/") || value.length > 512) throw new Error(`${label} must be a path that starts with ~/.`);
  const segments = value.slice(2).split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === ".." || segment.trim() !== segment
    || segment.includes("\\") || CONTROL.test(segment))) {
    throw new Error(`${label} is not a plain path.`);
  }
  return segments;
}

function keys(value, label, known) {
  const values = list(value, label, 64).map((entry) => identifier(entry, label));
  if (new Set(values).size !== values.length) throw new Error(`${label} repeat an entry.`);
  for (const entry of values) if (!known.has(entry)) throw new Error(`${label} name '${entry}', which the setup does not define.`);
  return [...values].sort();
}

function unique(rows, label) {
  const seen = new Set();
  for (const row of rows) {
    if (seen.has(row.id)) throw new Error(`The setup names the ${label} '${row.id}' twice.`);
    seen.add(row.id);
  }
}

function exact(value, allowed, optional, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object.`);
  const row = Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined));
  const unknown = Object.keys(row).filter((key) => !allowed.includes(key));
  if (unknown.length) throw new Error(`${label} has fields Octopus does not read: ${unknown.join(", ")}.`);
  const absent = allowed.filter((key) => !optional.includes(key) && !(key in row));
  if (absent.length) throw new Error(`${label} is missing ${absent.join(", ")}.`);
  return row;
}

function list(value, label, limit) {
  if (!Array.isArray(value)) throw new Error(`${label} must be a list.`);
  if (value.length > limit) throw new Error(`${label} can hold at most ${limit} entries.`);
  return value;
}

function line(value, label, limit) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} must be non-empty text.`);
  const text = value.trim();
  if (text.length > limit) throw new Error(`${label} is longer than ${limit} characters.`);
  if (CONTROL.test(text)) throw new Error(`${label} contains control characters.`);
  return text;
}

function body(value, label) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} has no text.`);
  if (value.includes("\0")) throw new Error(`${label} is not text.`);
  return value;
}

function slug(value, label) {
  if (typeof value !== "string" || !SLUG.test(value)) throw new Error(`${label} must be lowercase letters, digits and dashes.`);
  return value;
}

function identifier(value, label) {
  if (typeof value !== "string" || !ID.test(value)) throw new Error(`${label} must be a short id of letters, digits, dots, dashes or underscores.`);
  return value;
}
