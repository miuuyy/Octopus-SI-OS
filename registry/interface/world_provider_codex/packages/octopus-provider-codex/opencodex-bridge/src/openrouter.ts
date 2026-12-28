import { createHash } from "node:crypto";
import type { AdapterRequest, ProviderAdapter } from "../node_modules/@bitkyc08/opencodex/src/adapters/base.ts";
import type { TranslatorBudget } from "../node_modules/@bitkyc08/opencodex/src/lib/translator-budget.ts";
import type { OcxParsedRequest } from "../node_modules/@bitkyc08/opencodex/src/types.ts";

const EPHEMERAL = { type: "ephemeral" } as const;
const EPHEMERAL_LONG = { type: "ephemeral", ttl: "1h" } as const;

type OpenRouterOptions = {
  ownerId: string;
  modelId: string;
  cacheRetention?: "none" | "short" | "long";
  allowsReasoningOff: boolean;
};

function conversationIdentity(parsed: OcxParsedRequest, headers: Headers): string | undefined {
  for (const candidate of [
    parsed.options.promptCacheKey,
    headers.get("thread-id"),
    headers.get("session_id"),
    headers.get("session-id"),
    headers.get("x-session-id"),
  ]) {
    if (typeof candidate === "string") {
      const trimmed = candidate.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return undefined;
}

function stickySessionKey(ownerId: string, identity: string): string {
  return `oct_${createHash("sha256").update(JSON.stringify([ownerId, identity])).digest("hex").slice(0, 32)}`;
}

function isOpenAIModel(modelId: string): boolean {
  return modelId.toLowerCase().startsWith("openai/");
}

function isQwenModel(modelId: string): boolean {
  return modelId.toLowerCase().startsWith("qwen/");
}

function usesBlockCacheControl(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return lower.startsWith("qwen/") || lower.startsWith("moonshotai/");
}

function isGrokModel(modelId: string): boolean {
  return modelId.toLowerCase().startsWith("x-ai/grok");
}

function markMessageBlock(message: Record<string, unknown>): boolean {
  const content = message.content;
  if (typeof content === "string") {
    if (content.length === 0) return false;
    message.content = [{ type: "text", text: content, cache_control: EPHEMERAL }];
    return true;
  }
  if (!Array.isArray(content) || content.length === 0) return false;
  for (let index = content.length - 1; index >= 0; index -= 1) {
    const part = content[index];
    if (!part || typeof part !== "object" || Array.isArray(part)) continue;
    const block = part as Record<string, unknown>;
    if (block.type === "text" && (typeof block.text !== "string" || block.text.length === 0)) continue;
    content[index] = { ...block, cache_control: EPHEMERAL };
    return true;
  }
  return false;
}

function applyBlockCacheBreakpoints(messages: unknown): void {
  if (!Array.isArray(messages) || messages.length === 0) return;
  let systemMarkedIndex = -1;
  const first = messages[0];
  if (first && typeof first === "object" && !Array.isArray(first) && (first as Record<string, unknown>).role === "system") {
    if (markMessageBlock(first as Record<string, unknown>)) systemMarkedIndex = 0;
  }
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (index === systemMarkedIndex) continue;
    const item = messages[index];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const message = item as Record<string, unknown>;
    if (message.role !== "user" && message.role !== "tool") continue;
    if (markMessageBlock(message)) break;
  }
}

function shapeOpenRouterRequest(
  request: AdapterRequest,
  parsed: OcxParsedRequest,
  incomingHeaders: Headers,
  options: OpenRouterOptions,
  budget: TranslatorBudget,
): AdapterRequest {
  const reservation = budget.reserveTransient(8 * Buffer.byteLength(request.body), { kind: "request_copies" });
  try {
    const body = JSON.parse(request.body) as Record<string, unknown>;
    const headers = { ...request.headers };
    const identity = conversationIdentity(parsed, incomingHeaders);
    if (identity !== undefined) {
      const key = stickySessionKey(options.ownerId, identity);
      if (body.session_id === undefined) body.session_id = key;
      if (isOpenAIModel(options.modelId) && body.prompt_cache_key === undefined) body.prompt_cache_key = key;
      if (isGrokModel(options.modelId) && !Object.keys(headers).some(name => name.toLowerCase() === "x-grok-conv-id")) {
        headers["x-grok-conv-id"] = key;
      }
    }
    if (options.cacheRetention === "short" || options.cacheRetention === "long") {
      body.cache_control = options.cacheRetention === "long" && !isQwenModel(options.modelId) ? EPHEMERAL_LONG : EPHEMERAL;
      if (usesBlockCacheControl(options.modelId)) applyBlockCacheBreakpoints(body.messages);
    }
    if (typeof body.reasoning_effort === "string" && body.reasoning_effort.length > 0) {
      if (body.reasoning === undefined) body.reasoning = { enabled: true, effort: body.reasoning_effort };
      delete body.reasoning_effort;
    } else if (body.reasoning === undefined && parsed.options.reasoning === "none" && options.allowsReasoningOff) {
      body.reasoning = { enabled: false };
    }
    return { ...request, headers, body: JSON.stringify(body) };
  } finally {
    reservation.release();
  }
}

export function wrapOpenRouterAdapter(
  adapter: ProviderAdapter,
  options: OpenRouterOptions,
  budget: TranslatorBudget,
): ProviderAdapter {
  const buildRequest: ProviderAdapter["buildRequest"] = async (parsed, incoming) => {
    const request = await adapter.buildRequest(parsed, incoming);
    return shapeOpenRouterRequest(request, parsed, incoming.headers, options, budget);
  };
  return new Proxy(adapter, {
    get(target, key) {
      if (key === "buildRequest") return buildRequest;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
