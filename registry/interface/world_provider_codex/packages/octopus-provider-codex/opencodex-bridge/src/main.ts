import { createProviderAdapter, supportsAdapter, validateStartupProviderDestination } from "./adapters.ts";
import { isPassthroughAdapter, relayPassthroughResponse } from "./responses-passthrough.ts";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { ANTIGRAVITY_ACCOUNT_PROVIDER, closeAntigravityConversations, AntigravityAccountError, antigravityAccountStatus, antigravityInstall, antigravityLogin, antigravityLogout, type AntigravityAccountConfig } from "./antigravity-acp.ts";
import type { ProviderAdapter } from "../node_modules/@bitkyc08/opencodex/src/adapters/base.ts";
import { runGrokCaptureMcpServer } from "./grok-cli.ts";
import { runCodeBuddyMcpServer } from "../node_modules/@bitkyc08/opencodex/src/adapters/codebuddy/mcp-server.ts";
import { COALESCE_MAX_CHUNK_LENGTH, createAdapterEventQueue } from "../node_modules/@bitkyc08/opencodex/src/adapters/run-turn-queue.ts";
import {
  bridgeToResponsesSSE,
  buildResponseJSON,
  formatErrorResponse,
  formatUsageLimitReachedResponse,
} from "../node_modules/@bitkyc08/opencodex/src/bridge.ts";
import { PROVIDER_REGISTRY } from "../node_modules/@bitkyc08/opencodex/src/providers/registry.ts";
import { enrichProviderFromRegistry, providerConfigSeed } from "../node_modules/@bitkyc08/opencodex/src/providers/derive.ts";
import { buildToolBridgeMaps } from "../node_modules/@bitkyc08/opencodex/src/server/responses/collaboration.ts";
import { guardEmptyCompletionEventStream, isContentEvent } from "../node_modules/@bitkyc08/opencodex/src/server/responses/empty-completion-guard.ts";
import { isTruncatedStopReason } from "../node_modules/@bitkyc08/opencodex/src/responses/truncated-stop-reason.ts";
import {
  createTranslatorBudget,
  isTranslatorBudgetExceededError,
  type TranslatorBudget,
} from "../node_modules/@bitkyc08/opencodex/src/lib/translator-budget.ts";
import {
  assertProviderDestinationAllowed,
} from "../node_modules/@bitkyc08/opencodex/src/lib/destination-policy.ts";
import { isLocalUpstream } from "../node_modules/@bitkyc08/opencodex/src/lib/local-upstream.ts";
import { redactSecretString } from "../node_modules/@bitkyc08/opencodex/src/lib/redact.ts";
import { parseGcpCredentialJson } from "../node_modules/@bitkyc08/opencodex/src/lib/gcp-adc.ts";
import { googleVertexLocationConfigError } from "../node_modules/@bitkyc08/opencodex/src/providers/google-vertex-location.ts";
import { formatClientRetryAfter } from "../node_modules/@bitkyc08/opencodex/src/lib/client-retry-after.ts";
import { isQuotaExhaustedBody } from "../node_modules/@bitkyc08/opencodex/src/adapters/google-errors.ts";
import { SUMMARY_PREFIX } from "../node_modules/@bitkyc08/opencodex/src/responses/compaction.ts";
import { parseRequest } from "../node_modules/@bitkyc08/opencodex/src/responses/parser.ts";
import { buildWebSearchTool } from "../node_modules/@bitkyc08/opencodex/src/web-search/synthetic-tool.ts";
import { toolChoiceToolPredicate } from "../node_modules/@bitkyc08/opencodex/src/types/tools.ts";
import type {
  AdapterEvent,
  OcxMessage,
  OcxParsedRequest,
  OcxProviderConfig,
} from "../node_modules/@bitkyc08/opencodex/src/types.ts";

type AdapterName = string;
type AdapterError = Extract<AdapterEvent, { type: "error" }>;

type ProviderOptions = {
  annotate_empty_tool_outputs?: boolean;
  api_key_transport?: "bearer" | "x-api-key";
  auth_mode?: "key" | "oauth";
  codex_tool_mode?: "code_mode_only" | "shell";
  decodes_native_compaction_blobs?: boolean;
  direct_gemini_wire_renames?: boolean;
  google_safety_settings?: Array<{ category: string; threshold: string }>;
  preserve_responses_reasoning_content?: boolean;
  requires_adjacent_responses_tool_results?: boolean;
  responses_path?: string;
  show_thinking_summary?: boolean;
  stateless_responses?: boolean;
  summary_prefix?: string;
  supports_service_tier?: boolean;
  upstream_http_version?: "auto" | "h1" | "h2" | "http1.1" | "http2";
};

type Vertex = { project: string; location: string; credentials_file?: string };

type RuntimeProvider = {
  adapter: AdapterName;
  allow_private_network: boolean;
  api_key?: string;
  auth_header?: string;
  auth_value_prefix: string;
  base_url: string;
  cache_retention?: "long" | "none" | "short";
  default_model: string;
  headers: Record<string, string>;
  id: string;
  model_aliases: Record<string, string>;
  model_efforts: Record<string, string[]>;
  models: string[];
  options: ProviderOptions;
  registry_entry?: string;
  account?: AntigravityAccountConfig;
  vertex?: Vertex;
};

type BridgeConfig = {
  interface_id: string;
  limits: {
    max_request_bytes: number;
    max_response_bytes: number;
    max_translated_call_bytes: number;
    max_translated_turn_bytes: number;
    request_timeout_ms: number;
  };
  provider: RuntimeProvider;
  schema_version: 1;
};

const optionNames = new Set([
  "annotate_empty_tool_outputs",
  "api_key_transport",
  "auth_mode",
  "codex_tool_mode",
  "decodes_native_compaction_blobs",
  "direct_gemini_wire_renames",
  "google_safety_settings",
  "preserve_responses_reasoning_content",
  "requires_adjacent_responses_tool_results",
  "responses_path",
  "show_thinking_summary",
  "stateless_responses",
  "summary_prefix",
  "supports_service_tier",
  "upstream_http_version",
]);

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], path: string): void {
  const names = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!names.has(key)) throw new Error(`${path} contains unsupported field '${key}'`);
  }
}

function stringValue(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length === 0 || value.trim() !== value) {
    throw new Error(`${path} must be a non-empty trimmed string`);
  }
  return value;
}

function accountValue(value: unknown): AntigravityAccountConfig {
  if (!isObject(value)) throw new Error("provider.account must be an object");
  exactKeys(value, ["provider", "directory"], "provider.account");
  if (value.provider !== ANTIGRAVITY_ACCOUNT_PROVIDER) throw new Error("provider.account.provider is unsupported");
  const directory = stringValue(value.directory, "provider.account.directory");
  if (!isAbsolute(directory) || directory.includes("\0")) throw new Error("provider.account.directory must be absolute");
  return { provider: value.provider, directory };
}

const VERTEX_PROJECT = /^(?:[a-z0-9][a-z0-9.-]{0,61}[a-z0-9]:)?[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const VERTEX_AMBIENT_ENV = [
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_API_KEY",
  "GOOGLE_CLOUD_PROJECT",
  "GCLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "CLOUDSDK_CONFIG",
];

function vertexValue(value: unknown): Vertex {
  if (!isObject(value)) throw new Error("provider.vertex must be an object");
  exactKeys(value, ["project", "location", "credentials_file"], "provider.vertex");
  const project = stringValue(value.project, "provider.vertex.project");
  if (!VERTEX_PROJECT.test(project)) throw new Error("provider.vertex.project is not a Google Cloud project id");
  const location = stringValue(value.location, "provider.vertex.location");
  const locationError = googleVertexLocationConfigError(location);
  if (locationError) throw new Error(`provider.vertex.location: ${locationError}`);
  if (value.credentials_file === undefined) return { project, location };
  const credentialsFile = stringValue(value.credentials_file, "provider.vertex.credentials_file");
  if (!isAbsolute(credentialsFile) || credentialsFile.includes("\0")) throw new Error("provider.vertex.credentials_file must be absolute");
  return { project, location, credentials_file: credentialsFile };
}

function vertexOrigin(location: string): string {
  if (location === "global") return "https://aiplatform.googleapis.com";
  if (location === "us" || location === "eu") return `https://aiplatform.${location}.rep.googleapis.com`;
  return `https://${location}-aiplatform.googleapis.com`;
}

function bindVertexCredentials(vertex: Vertex): void {
  for (const name of VERTEX_AMBIENT_ENV) delete process.env[name];
  process.env.OPENCODEX_HOME = process.cwd();
  const file = vertex.credentials_file;
  if (file === undefined) return;
  let source: string;
  try {
    source = readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unreadable";
    throw new Error(`Vertex credentials file ${file} cannot be read (${code})`);
  }
  if (!parseGcpCredentialJson(source)) {
    throw new Error(`Vertex credentials file ${file} is neither a service_account nor an authorized_user credential`);
  }
  process.env.GOOGLE_APPLICATION_CREDENTIALS = file;
}

function boundedInteger(value: unknown, fallback: number, min: number, max: number, path: string): number {
  const resolved = value === undefined ? fallback : value;
  if (!Number.isInteger(resolved) || (resolved as number) < min || (resolved as number) > max) {
    throw new Error(`${path} must be an integer between ${min} and ${max}`);
  }
  return resolved as number;
}

function stringSet(value: unknown, path: string): string[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${path} must be a non-empty array`);
  const values = value.map((item, index) => stringValue(item, `${path}[${index}]`));
  if (new Set(values).size !== values.length) throw new Error(`${path} must not contain duplicates`);
  return values;
}

function headersValue(value: unknown, path: string): Record<string, string> {
  if (value === undefined) return {};
  if (!isObject(value)) throw new Error(`${path} must be an object`);
  const headers: Record<string, string> = {};
  for (const [name, raw] of Object.entries(value)) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) throw new Error(`${path} contains invalid header name`);
    headers[name] = stringValue(raw, `${path}.${name}`);
  }
  return headers;
}

function modelAliasesValue(value: unknown, models: string[]): Record<string, string> {
  if (value === undefined) return {};
  if (!isObject(value)) throw new Error("provider.model_aliases must be an object");
  const aliases: Record<string, string> = {};
  for (const [declared, upstream] of Object.entries(value)) {
    if (!models.includes(declared)) throw new Error(`provider.model_aliases names undeclared model '${declared}'`);
    aliases[declared] = stringValue(upstream, `provider.model_aliases.${declared}`);
  }
  return aliases;
}

function modelEffortsValue(value: unknown, models: string[]): Record<string, string[]> {
  if (value === undefined) return {};
  if (!isObject(value)) throw new Error("provider.model_efforts must be an object");
  const efforts: Record<string, string[]> = {};
  for (const [declared, levels] of Object.entries(value)) {
    if (!models.includes(declared)) throw new Error(`provider.model_efforts names undeclared model '${declared}'`);
    efforts[declared] = stringSet(levels, `provider.model_efforts.${declared}`);
  }
  return efforts;
}

function optionsValue(value: unknown): ProviderOptions {
  if (value === undefined) return {};
  if (!isObject(value)) throw new Error("provider.options must be an object");
  for (const key of Object.keys(value)) {
    if (!optionNames.has(key)) throw new Error(`provider.options contains unsupported field '${key}'`);
  }
  const booleanNames = [
    "annotate_empty_tool_outputs",
    "decodes_native_compaction_blobs",
    "direct_gemini_wire_renames",
    "preserve_responses_reasoning_content",
    "requires_adjacent_responses_tool_results",
    "show_thinking_summary",
    "stateless_responses",
    "supports_service_tier",
  ];
  for (const key of booleanNames) {
    if (value[key] !== undefined && typeof value[key] !== "boolean") {
      throw new Error(`provider.options.${key} must be boolean`);
    }
  }
  if (value.responses_path !== undefined) {
    const path = stringValue(value.responses_path, "provider.options.responses_path");
    if (!path.startsWith("/") || path.includes("?") || path.includes("#") || path.includes("://")) {
      throw new Error("provider.options.responses_path must be an absolute resource path");
    }
  }
  if (value.summary_prefix !== undefined) stringValue(value.summary_prefix, "provider.options.summary_prefix");
  if (value.api_key_transport !== undefined && value.api_key_transport !== "bearer" && value.api_key_transport !== "x-api-key") {
    throw new Error("provider.options.api_key_transport is invalid");
  }
  if (value.auth_mode !== undefined && value.auth_mode !== "key" && value.auth_mode !== "oauth") {
    throw new Error("provider.options.auth_mode is invalid");
  }
  if (value.codex_tool_mode !== undefined && value.codex_tool_mode !== "code_mode_only" && value.codex_tool_mode !== "shell") {
    throw new Error("provider.options.codex_tool_mode is invalid");
  }
  if (value.upstream_http_version !== undefined && !["auto", "h1", "h2", "http1.1", "http2"].includes(String(value.upstream_http_version))) {
    throw new Error("provider.options.upstream_http_version is invalid");
  }
  if (value.google_safety_settings !== undefined) {
    const path = "provider.options.google_safety_settings";
    if (!Array.isArray(value.google_safety_settings)) throw new Error(`${path} must be an array`);
    const categories = new Set<string>();
    for (const setting of value.google_safety_settings) {
      if (!isObject(setting)) throw new Error(`${path} entries must be objects`);
      exactKeys(setting, ["category", "threshold"], path);
      const category = stringValue(setting.category, `${path}.category`);
      stringValue(setting.threshold, `${path}.threshold`);
      if (categories.has(category)) throw new Error(`${path} must not repeat a category`);
      categories.add(category);
    }
  }
  return value as ProviderOptions;
}

function parseConfig(value: unknown): BridgeConfig {
  if (!isObject(value)) throw new Error("bridge config must be an object");
  exactKeys(value, ["schema_version", "interface_id", "provider", "limits"], "bridge config");
  if (value.schema_version !== 1) throw new Error("bridge config schema_version must be 1");
  const interfaceId = stringValue(value.interface_id, "interface_id");
  if (!isObject(value.provider)) throw new Error("provider must be an object");
  exactKeys(value.provider, [
    "id",
    "adapter",
    "base_url",
    "models",
    "default_model",
    "api_key",
    "auth_header",
    "auth_value_prefix",
    "headers",
    "allow_private_network",
    "cache_retention",
    "options",
    "registry_entry",
    "account",
    "model_aliases",
    "model_efforts",
    "vertex",
  ], "provider");
  const adapter = stringValue(value.provider.adapter, "provider.adapter") as AdapterName;
  if (!supportsAdapter(adapter)) throw new Error(`provider.adapter '${adapter}' is unsupported`);
  const options = optionsValue(value.provider.options);
  if (options.google_safety_settings !== undefined && adapter !== "google") {
    throw new Error("provider.options.google_safety_settings requires the google adapter");
  }
  if (options.show_thinking_summary !== undefined && adapter !== "google") {
    throw new Error("provider.options.show_thinking_summary requires the google adapter");
  }
  const baseUrl = stringValue(value.provider.base_url, "provider.base_url");
  const parsedUrl = new URL(baseUrl);
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") throw new Error("provider.base_url must use http or https");
  if (parsedUrl.username || parsedUrl.password || parsedUrl.hash) throw new Error("provider.base_url must not contain credentials or a fragment");
  const allowPrivateNetwork = value.provider.allow_private_network === true;
  if (parsedUrl.protocol === "http:" && !allowPrivateNetwork) {
    throw new Error("provider.base_url requires https unless allow_private_network is true");
  }
  assertProviderDestinationAllowed(interfaceId, {
    baseUrl,
    allowPrivateNetwork,
  });
  const models = stringSet(value.provider.models, "provider.models");
  const defaultModel = stringValue(value.provider.default_model, "provider.default_model");
  const account = value.provider.account === undefined ? undefined : accountValue(value.provider.account);
  if (account && value.provider.api_key !== undefined) throw new Error("An account provider cannot also declare an API key");
  if (account && adapter !== "antigravity-acp") throw new Error("An Antigravity account is served only by the antigravity-acp adapter");
  if (!account && adapter === "antigravity-acp") throw new Error("The antigravity-acp adapter requires its connected account");
  if (!models.includes(defaultModel)) throw new Error("provider.default_model is outside provider.models");
  const registryEntry = value.provider.registry_entry === undefined
    ? undefined
    : stringValue(value.provider.registry_entry, "provider.registry_entry");
  if (registryEntry !== undefined && !PROVIDER_REGISTRY.some((entry) => entry.id === registryEntry)) {
    throw new Error(`provider.registry_entry '${registryEntry}' is not an OpenCodex registry entry`);
  }
  const modelAliases = modelAliasesValue(value.provider.model_aliases, models);
  const modelEfforts = modelEffortsValue(value.provider.model_efforts, models);
  const apiKey = value.provider.api_key === undefined ? undefined : stringValue(value.provider.api_key, "provider.api_key");
  const vertex = value.provider.vertex === undefined ? undefined : vertexValue(value.provider.vertex);
  if (vertex) {
    if (adapter !== "google") throw new Error("provider.vertex requires the google adapter");
    if (account || registryEntry !== undefined) {
      throw new Error("A Vertex provider declares no account or registry entry");
    }
    if ((vertex.credentials_file === undefined) === (apiKey === undefined)) {
      throw new Error("A Vertex provider authenticates with exactly one of an API key or a credentials file");
    }
    const origin = vertexOrigin(vertex.location);
    if (parsedUrl.origin !== origin || parsedUrl.pathname !== "/" || parsedUrl.search) {
      throw new Error(`provider.base_url must be ${origin} for Vertex location '${vertex.location}'`);
    }
  }
  const authHeader = value.provider.auth_header === undefined ? undefined : stringValue(value.provider.auth_header, "provider.auth_header");
  const authValuePrefix = value.provider.auth_value_prefix === undefined
    ? ""
    : typeof value.provider.auth_value_prefix === "string"
      ? value.provider.auth_value_prefix
      : (() => { throw new Error("provider.auth_value_prefix must be a string"); })();
  const cacheRetention = value.provider.cache_retention;
  if (cacheRetention !== undefined && cacheRetention !== "none" && cacheRetention !== "short" && cacheRetention !== "long") {
    throw new Error("provider.cache_retention is invalid");
  }
  if (value.limits !== undefined && !isObject(value.limits)) throw new Error("limits must be an object");
  const limits = isObject(value.limits) ? value.limits : {};
  exactKeys(limits, [
    "max_request_bytes",
    "max_response_bytes",
    "max_translated_call_bytes",
    "max_translated_turn_bytes",
    "request_timeout_ms",
  ], "limits");
  return {
    schema_version: 1,
    interface_id: interfaceId,
    provider: {
      id: stringValue(value.provider.id, "provider.id"),
      adapter,
      ...(registryEntry === undefined ? {} : { registry_entry: registryEntry }),
      ...(account === undefined ? {} : { account }),
      ...(vertex === undefined ? {} : { vertex }),
      model_aliases: modelAliases,
      model_efforts: modelEfforts,
      base_url: baseUrl,
      models,
      default_model: defaultModel,
      ...(apiKey === undefined ? {} : { api_key: apiKey }),
      ...(authHeader === undefined ? {} : { auth_header: authHeader }),
      auth_value_prefix: authValuePrefix,
      headers: headersValue(value.provider.headers, "provider.headers"),
      allow_private_network: allowPrivateNetwork,
      ...(cacheRetention === undefined ? {} : { cache_retention: cacheRetention }),
      options,
    },
    limits: {
      max_request_bytes: boundedInteger(limits.max_request_bytes, 32 * 1024 * 1024, 1024, 256 * 1024 * 1024, "limits.max_request_bytes"),
      max_response_bytes: boundedInteger(limits.max_response_bytes, 64 * 1024 * 1024, 1024, 256 * 1024 * 1024, "limits.max_response_bytes"),
      max_translated_call_bytes: boundedInteger(limits.max_translated_call_bytes, 2 * 1024 * 1024, 1024, 32 * 1024 * 1024, "limits.max_translated_call_bytes"),
      max_translated_turn_bytes: boundedInteger(limits.max_translated_turn_bytes, 32 * 1024 * 1024, 1024, 128 * 1024 * 1024, "limits.max_translated_turn_bytes"),
      request_timeout_ms: boundedInteger(limits.request_timeout_ms, 300000, 1000, 1800000, "limits.request_timeout_ms"),
    },
  };
}

function upstreamModel(config: RuntimeProvider, model: string): string {
  return config.model_aliases[model] ?? model;
}

function upstreamProvider(config: RuntimeProvider): OcxProviderConfig {
  const entry = config.registry_entry === undefined
    ? undefined
    : PROVIDER_REGISTRY.find((row) => row.id === config.registry_entry);
  const seed: Partial<OcxProviderConfig> = entry ? providerConfigSeed(entry) : {};
  const headers = { ...(seed.headers ?? {}), ...config.headers };
  if (config.api_key !== undefined && config.auth_header !== undefined) {
    headers[config.auth_header] = `${config.auth_value_prefix}${config.api_key}`;
  }
  const models = config.models.map((model) => upstreamModel(config, model));
  const provider: OcxProviderConfig = {
    ...seed,
    adapter: config.adapter,
    baseUrl: config.base_url,
    models,
    selectedModels: [...models],
    defaultModel: upstreamModel(config, config.default_model),
    liveModels: false,
    allowPrivateNetwork: config.allow_private_network,
    authMode: config.api_key !== undefined ? "key" : seed.authMode === "local" ? "local" : "key",
    ...(config.api_key === undefined ? {} : { apiKey: config.api_key }),
    ...(Object.keys(headers).length === 0 ? {} : { headers }),
    ...(config.options.api_key_transport === undefined ? {} : { apiKeyTransport: config.options.api_key_transport }),
    ...(config.options.auth_mode === undefined ? {} : { authMode: config.options.auth_mode }),
    ...(config.options.codex_tool_mode === undefined ? {} : { codexToolMode: config.options.codex_tool_mode }),
    ...(config.options.responses_path === undefined ? {} : { responsesPath: config.options.responses_path }),
    ...(config.options.stateless_responses === undefined ? {} : { statelessResponses: config.options.stateless_responses }),
    ...(config.options.requires_adjacent_responses_tool_results === undefined ? {} : { requiresAdjacentResponsesToolResults: config.options.requires_adjacent_responses_tool_results }),
    ...(config.options.annotate_empty_tool_outputs === undefined ? {} : { annotateEmptyToolOutputs: config.options.annotate_empty_tool_outputs }),
    ...(config.options.preserve_responses_reasoning_content === undefined ? {} : { preserveResponsesReasoningContent: config.options.preserve_responses_reasoning_content }),
    ...(config.options.decodes_native_compaction_blobs === undefined ? {} : { decodesNativeCompactionBlobs: config.options.decodes_native_compaction_blobs }),
    ...(config.options.direct_gemini_wire_renames === undefined ? {} : { directGeminiWireRenames: config.options.direct_gemini_wire_renames }),
    ...(config.options.google_safety_settings === undefined ? {} : { googleSafetySettings: config.options.google_safety_settings }),
    ...(config.options.show_thinking_summary === undefined ? {} : { showThinkingSummary: config.options.show_thinking_summary }),
    ...(config.options.supports_service_tier === undefined ? {} : { supportsServiceTier: config.options.supports_service_tier }),
    ...(config.options.upstream_http_version === undefined ? {} : { upstreamHttpVersion: config.options.upstream_http_version }),
    ...(config.vertex === undefined ? {} : { googleMode: "vertex" as const, project: config.vertex.project, location: config.vertex.location }),
  };
  if (entry) enrichProviderFromRegistry(entry.id, provider);
  const existingEfforts = new Set(Object.keys(provider.modelReasoningEfforts ?? {}).map((id) => id.toLowerCase()));
  const local = Object.entries(config.model_efforts)
    .map(([model, levels]) => [upstreamModel(config, model), levels] as const)
    .filter(([model]) => !existingEfforts.has(model.toLowerCase()) && !provider.noReasoningModels?.includes(model));
  if (local.length) provider.modelReasoningEfforts = { ...(provider.modelReasoningEfforts ?? {}), ...Object.fromEntries(local) };
  for (const [model, levels] of Object.entries(config.model_efforts)) {
    if (!levels.includes("minimal")) continue;
    const upstream = upstreamModel(config, model);
    provider.modelReasoningEffortMap = { ...provider.modelReasoningEffortMap, [upstream]: { minimal: "minimal", ...provider.modelReasoningEffortMap?.[upstream] } };
  }
  return provider;
}

async function adapterFor(config: BridgeConfig, request: Request, responseModel: string, budget: TranslatorBudget): Promise<{ adapter: ProviderAdapter; provider: OcxProviderConfig }> {
  const provider = upstreamProvider(config.provider);
  const modelId = upstreamModel(config.provider, responseModel);
  const adapter = createProviderAdapter(provider, {
    adapter: config.provider.adapter,
    providerId: config.provider.registry_entry ?? config.provider.id,
    ownerId: config.interface_id,
    maxRequestBytes: config.limits.max_request_bytes,
    requestTimeoutMs: config.limits.request_timeout_ms,
    modelId,
    request,
    cacheRetention: config.provider.cache_retention,
    declaredEfforts: config.provider.model_efforts[responseModel],
    aliasedModel: Object.hasOwn(config.provider.model_aliases, responseModel),
    budget,
    ...(config.provider.account ? { account: config.provider.account } : {}),
  });
  return { adapter, provider };
}

async function readBoundedBytes(
  body: ReadableStream<Uint8Array>,
  limit: number,
  cancelReason: string,
  errorMessage: string,
): Promise<Uint8Array> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    size += next.value.byteLength;
    if (size > limit) {
      await reader.cancel(cancelReason);
      throw new Error(errorMessage);
    }
    chunks.push(next.value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function boundedBody(request: Request, limit: number): Promise<Uint8Array> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > limit)) throw new Error("request body exceeds the configured limit");
  if (request.body === null) return new Uint8Array();
  return readBoundedBytes(request.body, limit, "request body limit exceeded", "request body exceeds the configured limit");
}

async function boundedText(response: Response, limit: number): Promise<string> {
  if (response.body === null) return "";
  const body = await readBoundedBytes(response.body, limit, "response body limit exceeded", "upstream response exceeds the configured limit");
  return new TextDecoder().decode(body);
}

function boundedStream(response: Response, limit: number, abort: AbortController): Response {
  if (response.body === null) return response;
  const reader = response.body.getReader();
  let size = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) {
          controller.close();
          return;
        }
        size += next.value.byteLength;
        if (size > limit) {
          abort.abort("response body limit exceeded");
          await reader.cancel("response body limit exceeded");
          controller.error(new Error("upstream response exceeds the configured limit"));
          return;
        }
        controller.enqueue(next.value);
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

function disposingStream(stream: ReadableStream<Uint8Array>, budget: TranslatorBudget, abort: AbortController, cleanup: () => void): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  let settled = false;
  const settle = () => {
    if (settled) return;
    settled = true;
    cleanup();
    budget.dispose();
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) {
          settle();
          controller.close();
        } else {
          controller.enqueue(next.value);
        }
      } catch (error) {
        settle();
        controller.error(error);
      }
    },
    async cancel(reason) {
      abort.abort(reason);
      settle();
      await reader.cancel(reason);
    },
  });
}

async function* listedEvents(events: AdapterEvent[]): AsyncGenerator<AdapterEvent> {
  yield* events;
}

const SSE_HEADERS = {
  "Cache-Control": "no-cache",
  "Connection": "keep-alive",
  "Content-Type": "text/event-stream",
  "X-Accel-Buffering": "no",
};

function deliver(
  parsed: OcxParsedRequest,
  responseModel: string,
  events: AsyncIterable<AdapterEvent> | AdapterEvent[],
  maps: ReturnType<typeof buildToolBridgeMaps>,
  budget: TranslatorBudget,
  abort: AbortController,
  stallTimeoutSec: number | undefined,
  cleanup: () => void,
): Promise<Response> | Response {
  const options = {
    translatorBudget: budget,
    replayCacheScope: parsed._reasoningReplayScope,
    hideThinkingSummary: parsed.options.hideThinkingSummary,
    hideRawReasoning: parsed.options.hideRawReasoning,
    declaredToolNames: maps.declaredToolNames,
    bareCustomToolNames: maps.bareCustomToolNames,
    enforceDeclaredToolNames: true,
    terminalRefusalAsFailed: true,
    toolParameterSchemas: maps.toolParameterSchemas,
  };
  if (parsed.stream) {
    const stream = bridgeToResponsesSSE(
      Array.isArray(events) ? listedEvents(events) : events,
      responseModel,
      maps.toolNsMap,
      maps.freeformToolNames,
      maps.toolSearchToolNames,
      () => abort.abort("client cancelled"),
      2000,
      { ...options, stallTimeoutSec },
    );
    return new Response(disposingStream(stream, budget, abort, cleanup), { headers: SSE_HEADERS });
  }
  return (async () => {
    try {
      const collected: AdapterEvent[] = [];
      for await (const event of events) collected.push(event);
      const response = buildResponseJSON(collected, responseModel, {
        ...options,
        toolNsMap: maps.toolNsMap,
        freeformToolNames: maps.freeformToolNames,
        toolSearchToolNames: maps.toolSearchToolNames,
      });
      return Response.json(response);
    } catch (error) {
      return formatErrorResponse(502, "upstream_error", error instanceof Error ? error.message : "provider response translation failed");
    } finally {
      cleanup();
      budget.dispose();
    }
  })();
}

async function* cliLimitEvents(events: AsyncIterable<AdapterEvent>, adapter: string): AsyncGenerator<AdapterEvent> {
  for await (const event of events) {
    if (event.type === "error" && (event.status === 402 || event.code === "claude_subscription_cooldown"
      || QUOTA_CODES.has(event.code ?? "")
      || event.errorType === "insufficient_quota"
      || (adapter === "claude-cli" && /^(?:you['’]ve hit your (?:usage )?limit|usage limit reached)\b/i.test(event.message.trim())))) {
      yield { ...event, status: 429, errorType: "insufficient_quota", code: "insufficient_quota",
        message: "Provider quota exhausted", retryable: false };
    } else {
      yield event;
    }
  }
}

function flattenRootSchemaAlternatives(parsed: OcxParsedRequest): void {
  for (const tool of parsed.context.tools ?? []) {
    const schema = tool.parameters;
    if (!isObject(schema) || !("oneOf" in schema || "anyOf" in schema || "allOf" in schema)) continue;
    const { oneOf, anyOf, allOf, ...rest } = schema;
    const properties: Record<string, unknown> = isObject(rest.properties) ? { ...rest.properties } : {};
    const required = new Set(stringList(rest.required));
    const notes: string[] = [];
    for (const branch of Array.isArray(allOf) ? allOf.filter(isObject) : []) {
      mergeBranchProperties(properties, branch);
      for (const name of stringList(branch.required)) required.add(name);
    }
    for (const [alternatives, quantity] of [[oneOf, "exactly one"], [anyOf, "at least one"]] as const) {
      if (!Array.isArray(alternatives)) continue;
      const shapes = alternatives.filter(isObject).map(branch => {
        mergeBranchProperties(properties, branch);
        const names = stringList(branch.required);
        return names.length ? `(${names.join(" + ")})` : "(no further fields)";
      });
      notes.push(`Arguments must include ${quantity} of these field sets: ${shapes.join(" | ")}.`);
    }
    tool.parameters = { ...rest, type: "object", properties, ...(required.size ? { required: [...required] } : {}) };
    if (notes.length) tool.description = [tool.description, ...notes].filter(Boolean).join("\n\n");
  }
}

function mergeBranchProperties(properties: Record<string, unknown>, branch: Record<string, unknown>): void {
  if (!isObject(branch.properties)) return;
  for (const [name, value] of Object.entries(branch.properties)) {
    if (!(name in properties)) properties[name] = value;
  }
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function withSummaryPrefix(raw: Record<string, unknown>, prefix: string | undefined): Record<string, unknown> {
  if (prefix === undefined || !Array.isArray(raw.input)) return raw;
  const input = raw.input.map((item: unknown) => {
    if (!isObject(item) || item.role !== "user" || !Array.isArray(item.content)) return item;
    return { ...item, content: item.content.map((part: unknown) => isObject(part) && typeof part.text === "string"
      && part.text.startsWith(`${SUMMARY_PREFIX}\n`)
      ? { ...part, text: prefix + part.text.slice(SUMMARY_PREFIX.length) } : part) };
  });
  return { ...raw, input };
}

async function responsesRequest(request: Request, config: BridgeConfig): Promise<Response> {
  let raw: unknown;
  try {
    const bytes = await boundedBody(request, config.limits.max_request_bytes);
    raw = JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    return formatErrorResponse(400, "invalid_request_error", error instanceof Error ? error.message : "invalid request body");
  }
  if (!isObject(raw)) return formatErrorResponse(400, "invalid_request_error", "request body must be an object");
  raw = withSummaryPrefix(raw, config.provider.options.summary_prefix);
  if (typeof raw.model !== "string" || !config.provider.models.includes(raw.model)) {
    return formatErrorResponse(400, "invalid_request_error", "request model is outside the exact interface model grant");
  }
  const responseModel = raw.model;
  const modelId = upstreamModel(config.provider, responseModel);
  const abort = new AbortController();
  const cancel = () => abort.abort(request.signal.reason);
  request.signal.addEventListener("abort", cancel, { once: true });
  if (request.signal.aborted) cancel();
  const timer = setTimeout(() => abort.abort(new DOMException(
    `Provider request deadline exceeded (${config.limits.request_timeout_ms} ms).`, "TimeoutError",
  )), config.limits.request_timeout_ms);
  const cleanup = () => {
    clearTimeout(timer);
    request.signal.removeEventListener("abort", cancel);
  };
  let parsed: OcxParsedRequest;
  const budget = createTranslatorBudget({
    maxCallArgumentBytes: config.limits.max_translated_call_bytes,
    maxTurnBytes: config.limits.max_translated_turn_bytes,
  });
  let maps: ReturnType<typeof buildToolBridgeMaps>;
  let adapter: ProviderAdapter;
  try {
    parsed = parseRequest(modelId === responseModel ? raw : { ...raw, model: modelId }, { preserveCallerContext: true });
    if (parsed.modelId !== modelId) throw new Error("parsed model disagrees with the exact interface model grant");
    if (config.provider.adapter !== "antigravity-acp") flattenRootSchemaAlternatives(parsed);
    maps = buildToolBridgeMaps(parsed, budget);
    ({ adapter } = await adapterFor(config, request, responseModel, budget));
  } catch (error) {
    cleanup();
    budget.dispose();
    const message = isTranslatorBudgetExceededError(error)
      ? "request translation buffer exceeded the configured limit"
      : error instanceof Error ? error.message : "request parsing failed";
    return formatErrorResponse(isTranslatorBudgetExceededError(error) ? 413 : error instanceof AntigravityAccountError ? 401 : 400,
      error instanceof AntigravityAccountError ? "authentication_error" : "invalid_request_error", message);
  }
  const stallTimeoutSec = isLocalUpstream(config.provider.base_url)
    ? Math.ceil(config.limits.request_timeout_ms / 1000)
    : undefined;
  if (parsed._webSearch && toolChoiceToolPredicate(parsed.options.toolChoice)(buildWebSearchTool())) {
    cleanup();
    budget.dispose();
    return formatErrorResponse(400, "invalid_request_error", "this bridge serves no hosted web_search backend, so the hosted web_search tool cannot run");
  }
  if (adapter.localTerminal?.(parsed)) {
    return deliver(parsed, responseModel, [{ type: "done", endTurn: true, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }], maps, budget, abort, stallTimeoutSec, cleanup);
  }
  if (adapter.runTurn !== undefined) {
    return deliver(parsed, responseModel, completionEvents({
      firstEvents: cliLimitEvents(turnEvents(adapter, parsed, budget, abort), config.provider.adapter),
      continuation: () => cliLimitEvents(turnEvents(adapter, parsed, budget, abort), config.provider.adapter),
    }), maps, budget, abort, stallTimeoutSec, cleanup);
  }
  if (isPassthroughAdapter(adapter)) {
    return relayPassthroughResponse({
      providerName: config.provider.registry_entry ?? config.provider.id,
      baseUrl: config.provider.base_url,
      maxResponseBytes: config.limits.max_response_bytes,
      responseModel,
      modelId,
      request,
      adapter,
      parsed,
      maps,
      budget,
      abort,
      sseHeaders: SSE_HEADERS,
      clearHeaderTimer: () => clearTimeout(timer),
      cleanup,
      boundedStream,
      boundedText,
      disposingStream,
      providerHttpError,
      transientCredentialFailure,
    });
  }
  const first = await upstreamAttempt(config, request, adapter, parsed, budget, abort);
  if (first instanceof Response) {
    cleanup();
    budget.dispose();
    return first;
  }
  clearTimeout(timer);
  let dropped: AdapterError | undefined;
  const watched = async function* (events: AsyncIterable<AdapterEvent>): AsyncGenerator<AdapterEvent> {
    for await (const event of events) {
      if (isDroppedOutput(event)) dropped = event;
      yield event;
    }
  };
  return deliver(parsed, responseModel, endDroppedOutput(completionEvents({
    firstEvents: watched(first),
    continuation: async () => {
      const retry = dropped
        ? { ...parsed, context: { ...parsed.context, messages: [...parsed.context.messages, droppedOutput.note(dropped)] } }
        : parsed;
      const next = await adapterFor(config, request, responseModel, budget);
      const retried = await upstreamAttempt(config, request, next.adapter, retry, budget, abort);
      return retried instanceof Response ? listedEvents([await retryFailure(retried)]) : watched(retried);
    },
  })), maps, budget, abort, stallTimeoutSec, cleanup);
}

async function* completionEvents(options: Parameters<typeof guardEmptyCompletionEventStream>[0]): AsyncGenerator<AdapterEvent> {
  const events = guardEmptyCompletionEventStream({ ...options, preserveRetryError: event => event.type === "error" });
  let hasOutput = false;
  for await (const event of events) {
    if (event.type === "text_delta" ? /\S/.test(event.text) : isContentEvent(event)) hasOutput = true;
    if (event.type === "done" && !hasOutput && !isTruncatedStopReason(event.stopReason)) {
      yield { type: "error", status: 502, errorType: "upstream_error", code: "empty_completion",
        message: "The provider returned no answer or tool call.", usage: event.usage };
      return;
    }
    yield event;
  }
}

async function retryFailure(response: Response): Promise<AdapterError> {
  const { error } = await response.json() as { error: { type: string; code: string | null; message: string } };
  const status = response.status;
  const quota = status === 429 && error.code === "usage_limit_reached";
  const delay = retryAdvice(response.headers, Date.now());
  return {
    type: "error", status,
    errorType: quota ? "insufficient_quota" : error.type,
    code: quota ? "insufficient_quota" : error.code ?? undefined,
    message: delay === null ? error.message : `${error.message}. Retry after ${delay}s.`,
    retryable: !quota && (status === 408 || status === 429 || status >= 500),
  };
}

const droppedOutput = {
  note: (event: AdapterError): OcxMessage => ({
    role: "developer",
    content: `The provider dropped your previous response before any of it was delivered: ${event.message}. No tool ran. `
      + "Respond again; the provider drops a tool call it cannot parse, most often one with a very large argument, "
      + "so split large content across several smaller calls.",
    timestamp: Date.now(),
  }),
  failure: (event: AdapterError): AdapterError => ({
    type: "error",
    status: 400,
    errorType: "invalid_request_error",
    code: "invalid_prompt",
    message: `The provider dropped the model's response before any output: ${event.message}. The turn stops instead of resending it.`,
    ...(event.usage ? { usage: event.usage } : {}),
  }),
};

function isDroppedOutput(event: AdapterEvent): event is AdapterError {
  return event.type === "error" && event.replaySafeBeforeOutput === true;
}

async function* endDroppedOutput(events: AsyncIterable<AdapterEvent>): AsyncGenerator<AdapterEvent> {
  for await (const event of events) yield isDroppedOutput(event) ? droppedOutput.failure(event) : event;
}

const QUOTA_CODES = new Set([
  "insufficient_quota", "usage_limit_reached", "usage_limit_exceeded",
  "credit_balance_exhausted", "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded", "organization_usage_limit_exceeded",
]);
const MAX_TRANSIENT_RETRY_AFTER_SECONDS = 300;

function retryAdvice(headers: Headers, now: number) {
  const delay = Number(formatClientRetryAfter(headers.get("retry-after"), now));
  return Number.isSafeInteger(delay) && delay > 0 && now + delay * 1000 <= 8.64e15 ? delay : null;
}

function upstreamErrorReason(text: string, detail: string): string {
  let body: unknown;
  try { body = JSON.parse(text); } catch { return redactSecretString(detail).slice(0, 600); }
  const metadata = isObject(body) && isObject(body.error) && isObject(body.error.metadata) ? body.error.metadata : undefined;
  const raw = typeof metadata?.raw === "string" ? metadata.raw.trim() : "";
  let reason = raw || (isObject(body) && isObject(body.error) && typeof body.error.message === "string" ? body.error.message
    : isObject(body) && typeof body.message === "string" ? body.message : detail);
  for (let depth = 0; depth < 3; depth++) {
    try {
      const inner: unknown = JSON.parse(reason);
      const message = isObject(inner) && isObject(inner.error) && typeof inner.error.message === "string" ? inner.error.message
        : isObject(inner) && typeof inner.message === "string" ? inner.message : undefined;
      if (!message || message === reason) break;
      reason = message;
    } catch { break; }
  }
  reason = redactSecretString(reason).slice(0, 600);
  return raw && detail && detail !== reason ? redactSecretString(`${detail}: ${reason}`).slice(0, 600) : reason;
}

async function providerHttpError(upstream: Response, maxBytes: number, adapter: ProviderAdapter): Promise<Response> {
  const status = upstream.status;
  const now = Date.now();
  const delay = retryAdvice(upstream.headers, now);
  let body = "";
  try { body = await boundedText(upstream, Math.min(maxBytes, 1024 * 1024)); } catch { /* no body evidence */ }
  let error: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(body);
    if (isObject(parsed)) error = isObject(parsed.error) ? parsed.error : parsed;
  } catch { /* a non-JSON error may still carry a quota phrase */ }
  const excessiveRetryAfter = delay !== null && delay > MAX_TRANSIENT_RETRY_AFTER_SECONDS;
  if (status === 402 || (status === 429 && (
    QUOTA_CODES.has(String(error.code)) || QUOTA_CODES.has(String(error.type)) || isQuotaExhaustedBody(body) || excessiveRetryAfter
  ))) {
    const reset = error.resets_at;
    const resetMs = typeof reset === "number" && Number.isSafeInteger(reset) && reset * 1000 > now
      && reset * 1000 <= 8.64e15 ? reset * 1000 : null;
    const retryAfterSeconds = delay ?? (resetMs === null ? null : Math.ceil((resetMs - now) / 1000));
    return formatUsageLimitReachedResponse("Provider quota exhausted", resetMs ?? (delay === null ? null : now + delay * 1000), retryAfterSeconds);
  }
  if (status === 429 || status === 401) {
    const message = status === 429 ? "Provider rate limit reached" : "Provider authentication failed";
    return formatErrorResponse(status, "upstream_error", message, { retryAfter: delay });
  }
  const reason = upstreamErrorReason(body, adapter.formatErrorBody?.(status, upstream.headers, body) ?? "");
  if (status === 403 || status === 404) {
    return formatErrorResponse(400, "upstream_error", `Provider HTTP ${status}: ${reason || upstream.statusText}`, {
      code: `provider_http_${status}`, classified: true,
    });
  }
  return formatErrorResponse(status, "upstream_error", reason || `Provider HTTP ${status}`, { retryAfter: delay });
}

async function upstreamAttempt(
  config: BridgeConfig,
  request: Request,
  adapter: ProviderAdapter,
  parsed: OcxParsedRequest,
  budget: TranslatorBudget,
  abort: AbortController,
): Promise<Response | AsyncIterable<AdapterEvent>> {
  let upstream: Response;
  let built: Awaited<ReturnType<ProviderAdapter["buildRequest"]>> | undefined;
  try {
    built = await adapter.buildRequest(parsed, {
      headers: request.headers,
      providerName: config.provider.registry_entry ?? config.provider.id,
      translatorBudget: budget,
      abortSignal: abort.signal,
    });
    const target = new URL(built.url);
    const declared = new URL(config.provider.base_url);
    if (target.origin !== declared.origin) throw new Error("adapter target escaped the declared provider origin");
    upstream = adapter.fetchResponse
      ? await adapter.fetchResponse(built, { abortSignal: abort.signal, stream: parsed.stream, returnRawErrors: true })
      : await fetch(target, {
        method: built.method,
        headers: built.headers,
        body: built.body,
        signal: abort.signal,
        redirect: "error",
      });
  } catch (error) {
    built?.releaseBodyObservation?.();
    const reason = error instanceof Error ? error.message : "provider request failed";
    const message = config.provider.vertex && /token exchange failed/.test(reason)
      ? `Vertex credentials file ${config.provider.vertex.credentials_file} was refused by Google: ${reason}`
      : reason;
    if (isTranslatorBudgetExceededError(error)) {
      return formatErrorResponse(413, "request_too_large", "request translation buffer exceeded the configured limit");
    }
    return built || transientCredentialFailure(error, abort.signal)
      ? formatErrorResponse(502, "upstream_error", message)
      : formatErrorResponse(400, "invalid_request_error", message);
  }
  built.releaseBodyObservation?.();
  if (!upstream.ok) return providerHttpError(upstream, config.limits.max_response_bytes, adapter);
  const bounded = boundedStream(upstream, config.limits.max_response_bytes, abort);
  if (!parsed.stream && adapter.parseResponse) {
    try {
      return listedEvents(await adapter.parseResponse(bounded, budget, built.tierLog));
    } catch (error) {
      return formatErrorResponse(502, "upstream_error", error instanceof Error ? error.message : "provider response translation failed");
    }
  }
  return adapter.parseStream(bounded, budget, built.tierLog);
}

function transientCredentialFailure(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted || !(error instanceof Error)) return false;
  if (/token exchange failed \((?:429|5\d\d)\)$/.test(error.message)) return true;
  return error.name === "TimeoutError" || typeof (error as NodeJS.ErrnoException).code === "string";
}

function turnEvents(
  adapter: ProviderAdapter,
  parsed: OcxParsedRequest,
  budget: TranslatorBudget,
  abort: AbortController,
): AsyncIterable<AdapterEvent> {
  const queue = createAdapterEventQueue({ onBacklogExceeded: () => abort.abort("adapter event backlog exceeded") });
  let pendingArguments = "";
  let flushScheduled = false;
  const flushArguments = () => {
    if (pendingArguments.length === 0) return;
    const argumentsText = pendingArguments;
    pendingArguments = "";
    queue.push({ type: "tool_call_delta", arguments: argumentsText });
  };
  const emit = (event: AdapterEvent) => {
    if (event.type === "error" && abort.signal.reason instanceof DOMException && abort.signal.reason.name === "TimeoutError") {
      event = { type: "error", message: abort.signal.reason.message, status: 504,
        errorType: "upstream_error", code: "timeout", retryable: false };
    }
    if (event.type !== "tool_call_delta") {
      flushArguments();
      queue.push(event);
      return;
    }
    if (pendingArguments.length + event.arguments.length > COALESCE_MAX_CHUNK_LENGTH) flushArguments();
    if (event.arguments.length >= COALESCE_MAX_CHUNK_LENGTH) {
      queue.push(event);
      return;
    }
    pendingArguments += event.arguments;
    if (!flushScheduled && pendingArguments.length > 0) {
      flushScheduled = true;
      queueMicrotask(() => {
        flushScheduled = false;
        flushArguments();
      });
    }
  };
  adapter.runTurn!(parsed, { headers: new Headers(), translatorBudget: budget, abortSignal: abort.signal }, emit)
    .catch((error) => {
      emit({ type: "error", message: error instanceof Error ? error.message : "provider turn failed", retryable: false });
    })
    .finally(() => {
      flushArguments();
      queue.close();
    });
  return queue.stream();
}

async function serve(config: BridgeConfig): Promise<void> {
  const budget = createTranslatorBudget();
  try {
    await adapterFor(config, new Request("http://127.0.0.1/health"), config.provider.default_model, budget);
  } finally { budget.dispose(); }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/health") {
        return Response.json({ status: "ready", interface_id: config.interface_id });
      }
      if (request.method === "GET" && url.pathname === "/v1/models") {
        return Response.json({
          object: "list",
          data: config.provider.models.map((model) => ({ id: model, object: "model", owned_by: config.provider.id })),
        });
      }
      if (request.method === "POST" && url.pathname === "/v1/responses") {
        return responsesRequest(request, config);
      }
      return formatErrorResponse(404, "not_found", "route is not declared by this provider interface");
    },
  });
  process.stdout.write(`${JSON.stringify({ schema_version: 1, status: "ready", port: server.port, interface_id: config.interface_id })}\n`);
  const stop = async () => {
    server.stop(true);
    await closeAntigravityConversations();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  await new Promise(() => undefined);
}

if (process.argv[2] === "__codebuddy-mcp") {
  await runCodeBuddyMcpServer(process.argv[3] ?? "");
  await new Promise<never>(() => undefined);
}

if (process.argv[2] === "__grok-mcp") {
  await runGrokCaptureMcpServer(process.argv[3] ?? "");
  process.exit(0);
}

try {
  const source = await Bun.stdin.text();
  if (Buffer.byteLength(source) > 1024 * 1024) throw new Error("bridge config exceeds 1 MiB");
  const raw: unknown = JSON.parse(source);
  if (process.argv[2] === "__account") {
    if (!isObject(raw)) throw new Error("Account request must be an object");
    exactKeys(raw, ["operation", "account"], "account request");
    const account = accountValue(raw.account);
    const publish = (event: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(event)}\n`);
    const abort = new AbortController();
    process.on("SIGTERM", () => abort.abort());
    process.on("SIGINT", () => abort.abort());
    let result: unknown;
    switch (raw.operation) {
      case "status": result = await antigravityAccountStatus(account); break;
      case "install": result = await antigravityInstall(account, {
        signal: abort.signal,
        onProgress: (message) => { publish({ event: "progress", message }); },
      }); break;
      case "login": result = await antigravityLogin(account, {
        signal: abort.signal,
        onAuth: (url) => { publish({ event: "auth", url }); },
        onProgress: (message) => { publish({ event: "progress", message }); },
      }); break;
      case "logout": result = await antigravityLogout(account); break;
      default: throw new Error("Unsupported account operation");
    }
    publish({ event: "result", result });
    process.exit(0);
  }
  const config = parseConfig(raw);
  await validateStartupProviderDestination(config.provider);
  if (config.provider.vertex) bindVertexCredentials(config.provider.vertex);
  await serve(config);
} catch (error) {
  const message = redactSecretString(error instanceof Error ? error.message : "unknown error").slice(0, 600);
  if (process.argv[2] === "__account") {
    process.stdout.write(`${JSON.stringify({ event: "error", code: error instanceof AntigravityAccountError ? error.code : "account_error", message })}\n`);
  }
  process.stderr.write(`opencodex bridge failed closed: ${message}\n`);
  process.exit(1);
}
