"use strict";

const fs = require("node:fs");
const path = require("node:path");

const windowsEnvironment = [
  "USERPROFILE", "SYSTEMROOT", "COMSPEC", "PATHEXT", "APPDATA", "LOCALAPPDATA", "ProgramFiles", "ProgramData", "TEMP", "TMP",
];
const shellCommands = new Set(["sh", "bash", "zsh"]);
const binaries = new Set(["bin", "account_bridge", "executable", "relative_path", "command", "executables"]);
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
const unique = entries => Array.from(new Set(entries));

function commands(list, optional) {
  return unique(list.flatMap(command => {
    if (command === "/usr/bin/env" || optional && command === "security") return [];
    if (shellCommands.has(command)) return [optional ? "pwsh.exe" : "powershell.exe"];
    if (command === "python3") return ["python.exe"];
    if (command.startsWith("/")) throw new Error("Undeclared Windows command for " + command);
    return [command.endsWith(".exe") ? command : command + ".exe"];
  }));
}

function windowsAuthority(value, workspace) {
  if (value.executable_commands) value.executable_commands = commands(value.executable_commands, false);
  if (value.optional_executable_commands) value.optional_executable_commands = commands(value.optional_executable_commands, true);
  if (workspace && value.executable_commands?.includes("git.exe")) {
    value.executable_commands = value.executable_commands.filter(name => name !== "git.exe");
    value.optional_executable_commands = unique([...(value.optional_executable_commands ?? []), "git.exe"]);
  }
  for (const key of ["read_paths", "optional_read_paths", "optional_executable_paths"]) {
    if (value[key]) value[key] = value[key].filter(entry => !["/etc", "/usr/lib", "/System/Library", "/usr/bin/open", "/usr/bin/xdg-open"].includes(entry));
  }
  if (value.optional_read_env_subpaths) {
    value.optional_read_env_subpaths = value.optional_read_env_subpaths.filter(item => item.relative_path !== "Library/Keychains");
  }
  for (const item of value.read_executable_relative_paths ?? []) {
    if (item.executable === "python3") {
      item.executable = "python.exe";
      item.relative_path = ".";
    }
  }
}

function windowsPythonLife(process) {
  const authority = process.authority;
  if (!authority.executable_commands?.includes("python.exe")) throw new Error("Python life requires declared interpreter authority");
  const libraries = (authority.read_executable_relative_paths ??= []);
  if (!libraries.some(item => item.executable === "python.exe" && item.relative_path === ".")) {
    libraries.push({ executable: "python.exe", relative_path: "." });
  }
  process.args = ["-IB", ...(process.args ?? [])];
  if (!authority.read_root_slots?.includes("timezone_database_root")) return;
  const owner = "registry/interface/world_cron/";
  if (!process.required_files?.includes(owner + "cron_life.py") || process.doctor) {
    throw new Error("Unknown Python clock contract in Windows distribution");
  }
  authority.read_root_slots = authority.read_root_slots.filter(name => name !== "timezone_database_root");
  process.required_files.push(owner + "windows_clock.py");
  process.doctor = {
    args: ["-IB", "-c", "import os,runpy;runpy.run_path(os.path.join(os.path.dirname(os.environ['OCTOPUS_INTERFACE_DIR']),'world_cron','windows_clock.py'),run_name='__main__')"],
    timeout_ms: 10000,
  };
}

function windowsDescriptor(descriptor, { kind, owner, filename }) {
  const workspace = owner === "system_workspace_env" || kind === "tool" && owner.startsWith("workspace.");
  function map(node, key) {
    if (Array.isArray(node)) return node.map(item => map(item, key));
    if (node !== null && typeof node === "object") {
      for (const field of Object.keys(node)) node[field] = map(node[field], field);
      if (node.authority) {
        windowsAuthority(node.authority, workspace);
        if (node.bin) {
          if (node.bin === "python.exe" && filename === "life.json") windowsPythonLife(node);
          const env = node.inherit_env ?? [];
          node.inherit_env = unique([...env, ...(env.includes("PATH") || env.includes("HOME") ? windowsEnvironment : ["SYSTEMROOT"])]);
        }
      }
      return node;
    }
    if (typeof node !== "string") return node;
    if (key === "bin" && node === "python3") return "python.exe";
    if (binaries.has(key) && /(?:^|\/)(?:life-bin|bin)\/(?:octopus-[\w-]+|codex|codex-code-mode-host)$/.test(node)) return node + ".exe";
    return node;
  }
  map(descriptor);
  const slots = descriptor.interface_driver_config?.host_slots;
  if (slots?.timezone_database_root) {
    if (descriptor.interface_driver_ref !== "cron_life" || slots.timezone_database_root.path !== "/usr/share/zoneinfo") {
      throw new Error(`Unknown timezone source for ${owner}`);
    }
    delete slots.timezone_database_root;
  }
  const cfg = descriptor.handler_config;
  if (cfg?.default_shell && cfg.allowed_shells?.some(name => shellCommands.has(name))) {
    cfg.default_shell = "powershell.exe";
    cfg.allowed_shells = ["powershell.exe", "pwsh.exe"];
    cfg.allow_login_shell = false;
    const schema = descriptor.args_schema?.properties;
    if (schema?.shell) schema.shell.enum = cfg.allowed_shells;
    if (schema?.login) schema.login = { type: "boolean", const: false };
  }
  return descriptor;
}

function omitMembers(node, names) {
  if (Array.isArray(node)) {
    return node.filter(item => !names.has(item) && !names.has(item?.package_id)
      && !names.has(item?.component_package_id) && !names.has(item?.id)).map(item => omitMembers(item, names));
  }
  if (!node || typeof node !== "object") return node;
  return Object.fromEntries(Object.entries(node).filter(([key]) => !names.has(key)).map(([key, item]) => [key, omitMembers(item, names)]));
}

function specializeRegistry(root, names) {
  const descriptorNames = new Set(["life.json", "tool.json", "verifier.json", "policy.json", "interface.json", "ee_template.json", "worker_environment_kind.json"]);
  for (const kind of ["interface", "tool", "verifier", "worker_environment_kind", "ee_template"]) {
    const directory = path.join(root, kind);
    for (const owner of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!owner.isDirectory()) continue;
      const folder = path.join(directory, owner.name);
      for (const filename of fs.readdirSync(folder)) {
        const file = path.join(folder, filename);
        if (kind === "verifier" && filename.endsWith(".py")) {
          const script = fs.readFileSync(file, "utf8");
          if (script.startsWith("#!/usr/bin/env python3\n")) fs.writeFileSync(file, script.replace(/^#!\/usr\/bin\/env python3\n/, "#!python.exe\n"));
        }
        if (!descriptorNames.has(filename)) continue;
        const data = read(file), before = JSON.stringify(data);
        const surface = filename === "policy.json" || filename === "ee_template.json" ? omitMembers(data, names) : data;
        const mapped = windowsDescriptor(surface, { kind, owner: owner.name, filename });
        if (JSON.stringify(mapped) !== before) write(file, mapped);
      }
    }
  }
}

function prepareWindowsRegistry({ registry, baselineRegistry, localPackages, distribution, appRoot }) {
  for (const root of [registry, baselineRegistry, localPackages]) {
    const relative = path.relative(appRoot, root);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative) || fs.realpathSync(root) === fs.realpathSync(path.resolve(__dirname, "../../registry"))) {
      throw new Error("Windows registry materialization requires a staged installation");
    }
  }
  const packages = path.join(localPackages, "packages");
  const omitted = new Set(["artifact-code-mode-cua-prelude"]);
  const manifests = fs.readdirSync(packages).filter(file => file.endsWith(".json")).map(file => {
    const source = path.join(packages, file);
    return { source, manifest: read(source) };
  });
  const desktop = manifests.find(({ manifest }) => manifest.id === "driver.desktop_session");
  if (!desktop) throw new Error("Windows package selection requires the full source catalog");
  omitted.add(desktop.manifest.id);
  const retained = new Set(manifests.filter(row => row !== desktop).flatMap(({ manifest }) =>
    manifest.members.map(member => member.registry_kind + "/" + member.owner)));
  for (const { registry_kind: kind, owner } of desktop.manifest.members) {
    if (retained.has(kind + "/" + owner)) continue;
    if (!/^[a-z_]+$/.test(kind) || !/^[a-zA-Z0-9][\w.-]*$/.test(owner)) throw new Error("Invalid registry owner");
    fs.rmSync(path.join(registry, kind, owner), { recursive: true });
    omitted.add(owner);
  }
  fs.unlinkSync(desktop.source);
  for (const { manifest, source } of manifests) {
    if (manifest.id === desktop.manifest.id || !manifest.required_packages?.includes(desktop.manifest.id)) continue;
    manifest.required_packages = manifest.required_packages.filter(id => !omitted.has(id));
    write(source, manifest);
  }
  const codexFile = path.join(localPackages, "packs", "codex.json");
  const pack = omitMembers(read(codexFile), omitted);
  pack.description = "Antigravity and Codex providers, voice, working context, browser, files, PowerShell and Git worktrees.";
  for (const component of pack.components) {
    if (component.package_id === "world_provider_codex") component.reason = "Provides Codex and the Home's ChatGPT sign-in for Codex, voice and dictation.";
    if (component.package_id === "driver.audio_device_session") component.reason = "Provides audio device tools for explicitly selected environments.";
  }
  write(codexFile, pack);
  const setups = path.join(distribution, "setups");
  for (const item of fs.readdirSync(setups, { recursive: true })) {
    if (!item.endsWith(".octopus-setup.json")) continue;
    const file = path.join(setups, item);
    const data = read(file);
    if (!Array.isArray(data.capabilities)) continue;
    const selected = data.capabilities.filter(entry => !omitted.has(entry.id));
    if (selected.length !== data.capabilities.length) write(file, { ...data, capabilities: selected });
  }
  for (const root of [registry, baselineRegistry]) specializeRegistry(root, omitted);
}

module.exports = { prepareWindowsRegistry, windowsDescriptor };
