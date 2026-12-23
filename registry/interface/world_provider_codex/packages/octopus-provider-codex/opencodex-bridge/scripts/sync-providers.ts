import { supportsAdapter } from "../src/adapters.ts";
import acpRelease from "../antigravity-acp.json" with { type: "json" };
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

type Effort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

type CatalogModel = { slug: string; display_name: string; context_window?: number; input_modalities?: string[]; efforts: Effort[]; default_effort?: Effort };

type ClientSignIn = { client_module: string; disclosure: string[] };

type ProviderSpec = {
  interface: string;
  source_name: string;
  registry_entry?: string;
  adapter?: string;
  name: string;
  developer: string;
  description: string;
  icon?: string;
  icon_dark?: string[];
  logo?: string;
  local?: boolean;
  default_context_window?: number;
  input_modalities?: string[];
  allow_private_network?: boolean;
  headers?: Record<string, string>;
  cache_retention?: "none" | "short" | "long";
  options?: Record<string, unknown>;
  native_stream_max_retries?: number;
  key?: { env: string; label: string; header?: string; prefix?: string; sign_in?: ClientSignIn };
  base_url?: { env: string; label: string };
  model?: { env: string; label: string; slug: string; display_name: string; context_window?: number; efforts?: Effort[]; placeholder?: string; help?: string };
  cli?: {
    commands: string[];
    optional_commands?: string[];
    env: string[];
    home_read: string[];
    optional_home_read?: string[];
    home_write: string[];
  };
  account?: ClientSignIn & { provider: string };
  endpoint?: string;
  models?: CatalogModel[];
  additional_models?: CatalogModel[];
  model_guide?: string;
  acp?: { residual_sources: Array<Record<string, unknown>> };
  vertex?: { location: string; project: { env: string; label: string }; credentials: { env: string; label: string } };
};

type Spec = {
  schema_version: 1;
  template_interface: string;
  compaction: { prompt: string; summary_prefix: string };
  providers: ProviderSpec[];
  policy_allowances: { workers: string[]; ee_templates: string[] };
};

type ModelRow = {
  slug: string;
  display_name: string;
  context_window?: number;
  input_modalities: string[];
  efforts: Effort[];
  default_effort?: Effort;
  thinking_toggle?: true;
};

const EFFORT_ORDER: Effort[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const EFFORT_DESCRIPTIONS: Record<Effort, string> = {
  none: "No reasoning",
  minimal: "Minimal reasoning for the quickest answers",
  low: "Fast responses with lighter reasoning",
  medium: "Balances speed and reasoning depth for everyday tasks",
  high: "Greater reasoning depth for complex problems",
  xhigh: "Extra high reasoning depth for complex problems",
  max: "Maximum reasoning depth for the hardest problems",
};
const THINKING_TOGGLE_DESCRIPTIONS: Partial<Record<Effort, string>> = { none: "Thinking off", high: "Thinking on" };
const CODEX_ONLY_PRIVATE_CONFIG = ["provider_operations", "web_search", "client_metadata", "retained_tool_output", "service_tier"];
const CODEX_ONLY_OVERRIDES = [/^model_context_window=/, /^model_auto_compact_token_limit=/];
const DEFAULT_CONTEXT_WINDOW = 500000;
const LIFE_BIN = "interface://world_provider_codex/packages/octopus-provider-codex/life-bin/octopus-provider-opencodex-life";
const BRIDGE_SUBPATH = "world_provider_codex/packages/octopus-provider-codex/opencodex-bridge/bin/octopus-opencodex-bridge";
const MACHINE_AUTH_ENVS = ["OCTOPUS_MACHINE_CODEX_AUTH_FILE", "OCTOPUS_MACHINE_CODEX_AUTH_LOCK_FILE"];
const ACRONYMS = new Map([["gpt", "GPT"], ["glm", "GLM"], ["oss", "OSS"], ["ai", "AI"], ["mimo", "MiMo"], ["cn", "CN"], ["vl", "VL"]]);

const bridgeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const interfaceRoot = path.resolve(bridgeRoot, "../../../..");
const packageRoot = path.resolve(interfaceRoot, "../../app/distribution/local-packages/packages");
const argv = process.argv.slice(2);
const check = argv.includes("--check");
const sourceFlag = argv.indexOf("--opencodex");
const opencodexRoot = sourceFlag >= 0 ? path.resolve(argv[sourceFlag + 1]) : path.join(bridgeRoot, "node_modules/@bitkyc08/opencodex");

const { PROVIDER_REGISTRY } = await import(path.join(opencodexRoot, "src/providers/registry.ts"));
const { providerConfigSeed } = await import(path.join(opencodexRoot, "src/providers/derive.ts"));
const iconRoot = path.join(opencodexRoot, "gui/dist/provider-icons");

function readJson(file: string): any {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function humanize(slug: string): string {
  const words = slug.replace(/^.*\//, "").split(/[-_\s]+/).filter(Boolean);
  const out: string[] = [];
  for (const word of words) {
    const previous = out.at(-1);
    if (/^\d+$/.test(word) && previous && /\d$/.test(previous) && !/\./.test(previous)) {
      out[out.length - 1] = `${previous}.${word}`;
      continue;
    }
    out.push(ACRONYMS.get(word.toLowerCase()) ?? (/^[a-z]/.test(word) ? word[0].toUpperCase() + word.slice(1) : word));
  }
  return out.join(" ");
}

function efforts(values: unknown): Effort[] {
  if (!Array.isArray(values)) return [];
  const known = new Set(values.filter((value): value is Effort => EFFORT_ORDER.includes(value as Effort)));
  return EFFORT_ORDER.filter((effort) => known.has(effort) && effort !== "none");
}

function declaredCapabilities(seed: any, slug: string): Record<string, unknown> {
  const rows: Record<string, Record<string, unknown>> = seed.modelCapabilities ?? {};
  return rows[slug] ?? Object.entries(rows).find(([id]) => id.toLowerCase() === slug.toLowerCase())?.[1] ?? {};
}

function reasoning(seed: any, slug: string): Pick<ModelRow, "efforts" | "default_effort" | "thinking_toggle"> {
  const declared = declaredCapabilities(seed, slug);
  if ((seed.noReasoningModels ?? []).includes(slug) || declared.supportsReasoning === false) return { efforts: [] };
  if (declared.supportsReasoningEffort === false) {
    if (declared.supportsThinkingToggle !== true) return { efforts: [] };
    return { efforts: ["none", "high"], default_effort: declared.defaultThinkingEnabled === false ? "none" : "high", thinking_toggle: true };
  }
  const strengths = efforts(seed.modelReasoningEfforts?.[slug] ?? seed.reasoningEfforts);
  const toggle = declared.supportsThinkingToggle === true;
  const supported: Effort[] = toggle ? ["none", ...(strengths.length ? strengths : ["high" as const])] : strengths;
  if (!supported.length) return { efforts: [] };
  const declaredDefault = seed.modelDefaultReasoningEfforts?.[slug];
  const ladder = supported.filter((effort) => effort !== "none");
  const fallback = ladder.includes("medium") ? "medium" : ladder[0];
  const preferred = toggle && declared.defaultThinkingEnabled === false
    ? "none"
    : ladder.includes(declaredDefault) ? declaredDefault : fallback;
  return { efforts: supported, default_effort: preferred };
}

function registryModels(spec: ProviderSpec, seed: any): ModelRow[] {
  const models: string[] = Array.isArray(seed?.models) ? seed.models : [];
  if (!models.length) throw new Error(`${spec.interface}: registry entry ${spec.registry_entry} has no static models; declare a model setup field`);
  return models.map((slug) => ({
    slug,
    display_name: seed.modelDisplayNames?.[slug] ?? humanize(slug),
    ...(Number.isInteger(seed.modelContextWindows?.[slug] ?? seed.contextWindow)
      ? { context_window: seed.modelContextWindows?.[slug] ?? seed.contextWindow }
      : {}),
    input_modalities: spec.input_modalities ?? seed.modelInputModalities?.[slug] ?? ["text"],
    ...reasoning(seed, slug),
  }));
}

function declaredModels(spec: ProviderSpec, models: CatalogModel[]): ModelRow[] {
  return models.map((row) => ({
    slug: row.slug,
    display_name: row.display_name,
    ...(row.context_window ? { context_window: row.context_window } : {}),
    input_modalities: row.input_modalities ?? spec.input_modalities ?? ["text"],
    efforts: EFFORT_ORDER.filter((effort) => row.efforts.includes(effort)),
    ...(row.default_effort ? { default_effort: row.default_effort } : {}),
  }));
}

function setupModel(spec: ProviderSpec): ModelRow[] {
  const declared = spec.model!.efforts ?? [];
  if (declared.length && !declared.includes("none")) throw new Error(`${spec.interface}: a setup model's efforts must include none, its default`);
  return [{
    slug: spec.model!.slug,
    display_name: spec.model!.display_name,
    ...(spec.model!.context_window ? { context_window: spec.model!.context_window } : {}),
    input_modalities: spec.input_modalities ?? ["text"],
    efforts: EFFORT_ORDER.filter((effort) => declared.includes(effort)),
    ...(declared.length ? { default_effort: "none" as const } : {}),
  }];
}

function selectableEfforts(row: ModelRow): Effort[] {
  return row.efforts.length ? row.efforts : ["none"];
}

function defaultEffort(row: ModelRow): Effort {
  return row.default_effort ?? "none";
}

function effortRows(row: ModelRow) {
  return selectableEfforts(row).map((effort) => ({
    effort,
    description: (row.thinking_toggle ? THINKING_TOGGLE_DESCRIPTIONS[effort] : undefined) ?? EFFORT_DESCRIPTIONS[effort],
  }));
}

function codexModelInfo(row: ModelRow, priority: number, description: string, contextWindow: number) {
  return {
    slug: row.slug,
    display_name: row.display_name,
    description,
    default_reasoning_level: defaultEffort(row),
    supported_reasoning_levels: effortRows(row),
    shell_type: "shell_command",
    visibility: "list",
    supported_in_api: true,
    priority,
    base_instructions: "",
    supports_reasoning_summaries: row.efforts.length > 0,
    default_reasoning_summary: "auto",
    support_verbosity: false,
    truncation_policy: { mode: "tokens", limit: 10000 },
    supports_parallel_tool_calls: false,
    context_window: row.context_window ? Math.min(row.context_window, contextWindow) : contextWindow,
    ...(row.context_window ? { max_context_window: row.context_window } : {}),
    effective_context_window_percent: 95,
    experimental_supported_tools: [],
    input_modalities: row.input_modalities.filter((value) => value === "text" || value === "image"),
    supports_search_tool: false,
    use_responses_lite: false,
  };
}

function pickerModel(row: ModelRow, description: string) {
  return {
    model: row.slug,
    display_name: row.display_name,
    description,
    ...(row.context_window ? { context_window: row.context_window } : {}),
    input_modalities: row.input_modalities,
    output_modalities: ["text"],
    supports_tools: true,
    supports_reasoning: row.efforts.length > 0,
    default_reasoning_effort: defaultEffort(row),
    supported_reasoning_efforts: effortRows(row),
    show_in_picker: true,
  };
}

function authTransport(spec: ProviderSpec, adapter: string) {
  if (!spec.key) return {};
  const [header, prefix] = spec.key.header !== undefined
    ? [spec.key.header, spec.key.prefix ?? ""]
    : adapter === "anthropic" ? ["x-api-key", ""]
      : adapter === "google" ? ["x-goog-api-key", ""]
        : adapter === "azure" ? ["api-key", ""]
          : ["Authorization", "Bearer "];
  return { auth_env_key: spec.key.env, auth_header: header, auth_value_prefix: prefix };
}

function descriptor(spec: ProviderSpec, template: any, rows: ModelRow[], adapter: string, baseUrl: string, compaction: Spec["compaction"]) {
  const out = clone(template);
  out.id = spec.interface;
  out.source_names = [spec.source_name];
  const config = out.interface_driver_config;
  const privateConfig = config.private_config;
  for (const key of CODEX_ONLY_PRIVATE_CONFIG) delete privateConfig[key];
  const preferred = spec.model ? rows[0] : rows.find((row) => row.slug === spec.default_model) ?? rows[0];
  const cacheRetention = spec.cache_retention ?? (adapter === "anthropic" ? "short" : undefined);
  const description = (row: ModelRow) => `${row.display_name} through ${spec.name}.`;
  privateConfig.model = preferred.slug;
  privateConfig.reasoning_effort = defaultEffort(preferred);
  config.supported_reasoning_efforts = EFFORT_ORDER.filter((effort) => rows.some((row) => selectableEfforts(row).includes(effort)));
  privateConfig.model_catalog = rows.map((row) => pickerModel(row, description(row)));
  privateConfig.process_env_names = [];
  if (spec.model_guide) privateConfig.run_affordance_profile.catalog.text += ` ${spec.model_guide}`;
  privateConfig.opencodex = {
    schema_version: 1,
    adapter,
    ...(spec.native_stream_max_retries !== undefined ? { native_stream_max_retries: spec.native_stream_max_retries } : {}),
    credential_owner_interface: spec.interface,
    ...(spec.registry_entry ? { registry_entry: spec.registry_entry } : {}),
    ...(spec.account ? { oauth_provider: spec.account.provider } : {}),
    ...(spec.model ? { model_env: spec.model.env, ...(spec.models ? { model_env_slug: spec.model.slug } : {}) } : {}),
    ...(spec.cli ? { bridge_env_names: spec.cli.env } : {}),
    allow_private_network: spec.local === true || spec.allow_private_network === true,
    options: { ...clone(spec.options ?? {}), summary_prefix: compaction.summary_prefix },
    ...(cacheRetention ? { cache_retention: cacheRetention } : {}),
    ...(spec.vertex ? { vertex: { location: spec.vertex.location, project_env: spec.vertex.project.env, credentials_file_env: spec.vertex.credentials.env } } : {}),
    limits: {
      max_request_bytes: 33554432,
      max_translated_call_bytes: 2097152,
      max_translated_turn_bytes: 33554432,
    },
    model_catalog: { models: rows.map((row, index) => codexModelInfo(row, index, description(row), spec.default_context_window ?? DEFAULT_CONTEXT_WINDOW)) },
  };
  const signIn = spec.account ?? spec.key?.sign_in;
  if (signIn) {
    privateConfig.client_connection = { schema_version: 1, module: `interface://${spec.interface}/${signIn.client_module}` };
    if (spec.account) privateConfig.account_bridge = `interface://${BRIDGE_SUBPATH}`;
  }
  config.transport = {
    base_url: baseUrl,
    ...(spec.base_url ? { base_url_env: spec.base_url.env } : {}),
    ...authTransport(spec, adapter),
    headers: spec.headers ?? {},
    request_timeout_ms: 600000,
    max_response_bytes: 67108864,
  };
  const ambient = config.residual_ambient;
  delete ambient.private_auth_store;
  delete ambient.spawn.compatibility.required_features.retain_client_tool_outputs;
  ambient.spawn.isolation_overrides = [
    ...ambient.spawn.isolation_overrides.filter((value: string) => !CODEX_ONLY_OVERRIDES.some((pattern) => pattern.test(value))),
    "web_search=disabled",
    `compact_prompt=${JSON.stringify(compaction.prompt)}`,
  ];
  if (spec.acp) ambient.residual_sources = [...ambient.residual_sources, ...spec.acp.residual_sources];
  const variables = out.interface_policy.variables;
  variables.models.default = rows.map((row) => row.slug);
  if (variables.web_search_modes) variables.web_search_modes.default = ["disabled"];
  return out;
}

function life(spec: ProviderSpec, template: any) {
  const out = clone(template);
  const pointers = [
    "/interface_driver_config/private_config/process_env_names",
    ...(spec.key ? ["/interface_driver_config/transport/auth_env_key"] : []),
    ...(spec.base_url ? ["/interface_driver_config/transport/base_url_env"] : []),
    ...(spec.model ? ["/interface_driver_config/private_config/opencodex/model_env"] : []),
    ...(spec.vertex ? [
      "/interface_driver_config/private_config/opencodex/vertex/project_env",
      "/interface_driver_config/private_config/opencodex/vertex/credentials_file_env",
    ] : []),
  ];
  for (const process of out.processes) {
    process.bin = LIFE_BIN;
    process.inherit_env = process.inherit_env.filter((name: string) => !MACHINE_AUTH_ENVS.includes(name));
    process.inherit_env_from_interface = pointers;
    const authority = process.authority;
    authority.read_env_paths = authority.read_env_paths.filter((name: string) => !MACHINE_AUTH_ENVS.includes(name));
    authority.write_env_paths = authority.write_env_paths.filter((name: string) => !MACHINE_AUTH_ENVS.includes(name));
    if (Array.isArray(authority.optional_read_env_paths)) {
      const remaining = authority.optional_read_env_paths.filter((name: string) => !MACHINE_AUTH_ENVS.includes(name));
      if (remaining.length > 0) authority.optional_read_env_paths = remaining;
      else delete authority.optional_read_env_paths;
    }
    if (Array.isArray(authority.optional_write_env_paths)) {
      const remaining = authority.optional_write_env_paths.filter((name: string) => !MACHINE_AUTH_ENVS.includes(name));
      if (remaining.length > 0) authority.optional_write_env_paths = remaining;
      else delete authority.optional_write_env_paths;
    }
    if (spec.vertex) authority.read_env_paths = [...authority.read_env_paths, spec.vertex.credentials.env];
    authority.executable_root_subpaths = [
      ...authority.executable_root_subpaths,
      { root_slot: "registry_interface_root", relative_path: BRIDGE_SUBPATH },
    ];
    if (spec.acp) {
      const programs = new Set(Object.values(acpRelease.assets).flatMap(asset => [
        "executable" in asset ? asset.executable : acpRelease.executable,
        "harness" in asset ? asset.harness : acpRelease.harness,
      ]));
      authority.optional_executable_root_subpaths = [
        ...(authority.optional_executable_root_subpaths ?? []),
        ...Array.from(programs, name => ({
          root_slot: "activation_secrets_home",
          relative_path: `opencodex-account/acp/${acpRelease.version}/${name}`,
        })),
      ];
    }
    if (spec.cli) {
      process.inherit_env = [...process.inherit_env, ...spec.cli.env.filter((name) => !process.inherit_env.includes(name))];
      authority.executable_commands = [...authority.executable_commands, ...spec.cli.commands];
      if (spec.cli.optional_commands?.length) {
        authority.optional_executable_commands = [...(authority.optional_executable_commands ?? []), ...spec.cli.optional_commands];
      }
      authority.read_env_subpaths = [...authority.read_env_subpaths, ...spec.cli.home_read.map((relative_path) => ({ env: "HOME", relative_path }))];
      if (spec.cli.optional_home_read?.length) {
        authority.optional_read_env_subpaths = [
          ...(authority.optional_read_env_subpaths ?? []),
          ...spec.cli.optional_home_read.map((relative_path) => ({ env: "HOME", relative_path })),
        ];
      }
      authority.write_env_subpaths = [...(authority.write_env_subpaths ?? []), ...spec.cli.home_write.map((relative_path) => ({ env: "HOME", relative_path }))];
    }
  }
  return out;
}

function application(spec: ProviderSpec, logos: { logo?: string; logo_dark?: string }) {
  const signIn = spec.account ?? spec.key?.sign_in;
  const fields = [
    ...(spec.key ? [{ interface: spec.interface, pointer: "/interface_driver_config/transport/auth_env_key", label: spec.key.label, kind: "secret", required: !spec.key.sign_in }] : []),
    ...(spec.base_url ? [{ interface: spec.interface, pointer: "/interface_driver_config/transport/base_url_env", label: spec.base_url.label, kind: "url", required: true }] : []),
    ...(spec.model ? [{ interface: spec.interface, pointer: "/interface_driver_config/private_config/opencodex/model_env", label: spec.model.label, kind: "text", required: !spec.models, placeholder: spec.model.placeholder, help: spec.model.help }] : []),
    ...(spec.vertex ? [
      { interface: spec.interface, pointer: "/interface_driver_config/private_config/opencodex/vertex/project_env", label: spec.vertex.project.label, kind: "text", required: true },
      { interface: spec.interface, pointer: "/interface_driver_config/private_config/opencodex/vertex/credentials_file_env", label: spec.vertex.credentials.label, kind: "text", required: true },
    ] : []),
  ];
  return {
    schema_version: 3,
    id: spec.interface,
    name: spec.name,
    description: spec.description,
    category: "provider",
    developer: spec.developer,
    version: "1.0.0",
    icon: "sparkles",
    ...logos,
    interfaces: [spec.interface],
    ...(fields.length || spec.account ? { setup: { fields } } : {}),
    ...(signIn ? { connection: { disclosure: signIn.disclosure, ...(spec.key?.sign_in ? { browser_sign_in: true } : {}) } } : {}),
  };
}

function localPackage(spec: ProviderSpec, requiredPackage: string) {
  return {
    schema: "octopus.local_package",
    schema_version: 1,
    id: spec.interface,
    version: "1.0.1",
    product_kind: "application",
    product_id: spec.interface,
    release_status: "optional",
    display: { name: spec.name, description: spec.description, developer: spec.developer, category: "provider", icon: "sparkles" },
    members: [{
      registry_kind: "interface",
      owner: spec.interface,
      primary: true,
      configuration: [{
        path: "interface.json",
        fields: [
          { pointer: "/interface_driver_config/private_config/model", schema: { type: "string", minLength: 1 } },
          { pointer: "/interface_driver_config/private_config/reasoning_effort", schema: { type: "string", enum: EFFORT_ORDER } },
        ],
      }],
    }],
    required_packages: [requiredPackage],
  };
}

function darkLogo(svg: string, colors: string[]): string {
  return colors.reduce((body, color) => body.split(color).join("#FFFFFF").split(color.toLowerCase()).join("#FFFFFF"), svg);
}

const spec = readJson(path.join(bridgeRoot, "providers.json")) as Spec;
if (spec.schema_version !== 1) throw new Error("providers.json schema_version must be 1");
for (const key of ["prompt", "summary_prefix"] as const) {
  const text = spec.compaction?.[key];
  if (typeof text !== "string" || !text || text.trim() !== text) throw new Error(`providers.json compaction.${key} must be non-empty trimmed text`);
}
const templateRoot = path.join(interfaceRoot, spec.template_interface);
const templateDescriptor = readJson(path.join(templateRoot, "interface.json"));
const templateLife = readJson(path.join(templateRoot, "life.json"));
const outputs = new Map<string, string | Buffer>();
const seen = new Set<string>();

for (const provider of spec.providers) {
  if (seen.has(provider.interface)) throw new Error(`providers.json repeats ${provider.interface}`);
  seen.add(provider.interface);
  const entry = provider.registry_entry ? PROVIDER_REGISTRY.find((row: any) => row.id === provider.registry_entry) : undefined;
  if (provider.registry_entry && !entry) throw new Error(`${provider.interface}: OpenCodex has no registry entry ${provider.registry_entry}`);
  if (entry?.deprecated) throw new Error(`${provider.interface}: OpenCodex registry entry ${provider.registry_entry} is deprecated: ${entry.deprecated}`);
  const seed = entry ? providerConfigSeed(entry) : undefined;
  const adapter = provider.adapter ?? seed?.adapter;
  if (typeof adapter !== "string" || !supportsAdapter(adapter)) throw new Error(`${provider.interface}: adapter ${adapter} is not served by the bridge`);
  if (!provider.key && !provider.local && !provider.cli && !provider.account && !provider.vertex) throw new Error(`${provider.interface}: a remote provider needs a key field, an account, a signed-in CLI or Vertex credentials`);
  if (provider.vertex) {
    const { location, project, credentials } = provider.vertex;
    if (adapter !== "google" || provider.key || provider.account || provider.cli || provider.local || provider.registry_entry || provider.base_url || provider.model) {
      throw new Error(`${provider.interface}: a Vertex provider is a google adapter with only its project and credentials file`);
    }
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(location)) throw new Error(`${provider.interface}: Vertex location must be one lowercase label`);
    const origin = location === "global" ? "https://aiplatform.googleapis.com" : location === "us" || location === "eu" ? `https://aiplatform.${location}.rep.googleapis.com` : `https://${location}-aiplatform.googleapis.com`;
    if (provider.endpoint !== origin) throw new Error(`${provider.interface}: a Vertex provider in ${location} serves from ${origin}`);
    if (project.env === credentials.env) throw new Error(`${provider.interface}: Vertex project and credentials need their own env names`);
  }
  if (provider.cli && provider.key) throw new Error(`${provider.interface}: a CLI provider keeps its sign-in inside the CLI`);
  if (provider.account && (provider.key || provider.cli || provider.local || provider.model)) throw new Error(`${provider.interface}: an account is the provider's only credential`);
  const signIn = provider.account ?? provider.key?.sign_in;
  if (provider.key?.sign_in && (provider.local || provider.base_url)) throw new Error(`${provider.interface}: browser-issued keys require a fixed remote endpoint`);
  if (signIn) {
    if (!/^packages\/[A-Za-z0-9_-]+\.cjs$/.test(signIn.client_module) || !fs.statSync(path.join(interfaceRoot, provider.interface, signIn.client_module)).isFile()) {
      throw new Error(`${provider.interface}: the sign-in module must be a .cjs file in the interface's packages folder`);
    }
    const { disclosure } = signIn;
    if (!Array.isArray(disclosure) || disclosure.length > 4) throw new Error(`${provider.interface}: an account disclosure lists at most 4 statements`);
    disclosure.forEach((statement, index) => {
      if (typeof statement !== "string" || !statement.trim() || statement.trim() !== statement || statement.length > 160 || /[\u0000-\u001f\u007f]/u.test(statement)) {
        throw new Error(`${provider.interface}: account disclosure ${index} must be plain text of 1..160 characters`);
      }
    });
  }
  if (provider.models?.some(row => row.slug === provider.model?.slug)) throw new Error(`${provider.interface}: setup alias collides with a static model`);
  if (provider.acp && (adapter !== "antigravity-acp" || provider.account?.provider !== "antigravity-acp" || !provider.models
      || !Array.isArray(provider.acp.residual_sources) || provider.acp.residual_sources.some((source) => typeof source?.name !== "string"))) {
    throw new Error(`${provider.interface}: an ACP provider is the antigravity-acp adapter on its own connected account, with an explicit model catalog and named residual sources`);
  }
  if ((adapter === "antigravity-acp") !== Boolean(provider.acp)) throw new Error(`${provider.interface}: the antigravity-acp adapter is declared together with its acp block`);
  if (provider.endpoint && entry) throw new Error(`${provider.interface}: a registry entry already names its endpoint`);
  const baseUrl = provider.base_url ? "" : seed?.baseUrl ?? provider.endpoint;
  if (!provider.base_url && !baseUrl) throw new Error(`${provider.interface}: no base URL`);
  const rows = provider.models ? [...declaredModels(provider, provider.models), ...(provider.model ? setupModel(provider) : [])] : provider.model ? setupModel(provider) : registryModels(provider, seed);
  if (provider.additional_models !== undefined) {
    if (!seed || provider.models || provider.model || !Array.isArray(provider.additional_models) || !provider.additional_models.length) {
      throw new Error(`${provider.interface}: additional_models requires a static OpenCodex registry catalog`);
    }
    rows.push(...declaredModels(provider, provider.additional_models));
  }
  const slugs = new Set<string>();
  for (const row of rows) {
    if (!row.slug || row.slug !== row.slug.trim() || slugs.has(row.slug)) {
      throw new Error(`${provider.interface}: invalid or duplicate model slug '${row.slug}'`);
    }
    slugs.add(row.slug);
  }
  const folder = path.join(interfaceRoot, provider.interface);
  const logos: { logo?: string; logo_dark?: string } = {};
  if (provider.icon && provider.logo) throw new Error(`${provider.interface}: a logo comes either from an OpenCodex icon or from the interface folder`);
  if (provider.logo) {
    if (!fs.existsSync(path.join(folder, provider.logo))) throw new Error(`${provider.interface}: logo ${provider.logo} is not in the interface folder`);
    logos.logo = provider.logo;
  }
  if (provider.icon) {
    const svg = fs.readFileSync(path.join(iconRoot, provider.icon), "utf8");
    outputs.set(path.join(folder, "application-logo.svg"), svg);
    logos.logo = "application-logo.svg";
    if (provider.icon_dark?.length) {
      outputs.set(path.join(folder, "application-logo-dark.svg"), darkLogo(svg, provider.icon_dark));
      logos.logo_dark = "application-logo-dark.svg";
    }
  }
  outputs.set(path.join(folder, "interface.json"), json(descriptor({ ...provider, default_model: seed?.defaultModel } as any, templateDescriptor, rows, adapter, baseUrl, spec.compaction)));
  outputs.set(path.join(folder, "life.json"), json(life(provider, templateLife)));
  outputs.set(path.join(folder, "application.json"), json(application(provider, logos)));
  outputs.set(path.join(packageRoot, `${provider.interface}.json`), json(localPackage(provider, spec.template_interface)));
}

const registryRoot = path.resolve(interfaceRoot, "..");
const policyTargets = spec.policy_allowances;
if (!policyTargets || Object.keys(policyTargets).some((key) => key !== "workers" && key !== "ee_templates")) {
  throw new Error("providers.json must declare its exact policy_allowances");
}
for (const kind of ["workers", "ee_templates"] as const) {
  const ids = policyTargets[kind];
  if (!Array.isArray(ids) || new Set(ids).size !== ids.length
      || ids.some((id) => typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id))) {
    throw new Error(`providers.json policy_allowances.${kind} must contain distinct descriptor ids`);
  }
  for (const id of ids) {
    const file = kind === "workers" ? path.join(interfaceRoot, id, "policy.json")
      : path.join(registryRoot, "ee_template", id, "ee_template.json");
    const policy = readJson(file);
    const held = kind === "workers" ? policy.ceiling?.interfaces : policy.allowed_interfaces;
    if (policy.id !== id || !Array.isArray(held) || held.some((entry) => typeof entry !== "string")
        || new Set(held).size !== held.length) {
      throw new Error(`${file}: provider allowance must be an exact interface list`);
    }
    const missing = spec.providers.map((provider) => provider.interface).filter((provider) => !held.includes(provider));
    if (!missing.length) continue;
    held.push(...missing);
    outputs.set(file, json(policy));
  }
}

const drift: string[] = [];
for (const [file, body] of outputs) {
  const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  if (current === body) continue;
  if (check) drift.push(path.relative(path.resolve(interfaceRoot, "../.."), file));
  else {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  }
}
if (check && drift.length) {
  process.stderr.write(`OpenCodex provider descriptors drifted from providers.json and OpenCodex:\n${drift.join("\n")}\n`);
  process.exit(1);
}
process.stdout.write(`${check ? "checked" : "wrote"} ${spec.providers.length} OpenCodex providers\n`);
