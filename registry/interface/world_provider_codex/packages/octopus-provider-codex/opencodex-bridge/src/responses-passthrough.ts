import { createHash } from "node:crypto";
import type { AdapterRequest, ProviderAdapter } from "../node_modules/@bitkyc08/opencodex/src/adapters/base.ts";
import { formatErrorResponse } from "../node_modules/@bitkyc08/opencodex/src/bridge.ts";
import { isTranslatorBudgetExceededError, type TranslatorBudget } from "../node_modules/@bitkyc08/opencodex/src/lib/translator-budget.ts";
import { restoreRoutedCustomCallsInJson } from "../node_modules/@bitkyc08/opencodex/src/responses/custom-tool-compat.ts";
import { createRoutedNamespaceCallRestoreRewrite, restoreRoutedNamespaceCallsInJson } from "../node_modules/@bitkyc08/opencodex/src/responses/namespace-tool-compat.ts";
import { restoreRoutedToolSearchCallsInJson } from "../node_modules/@bitkyc08/opencodex/src/responses/tool-search-compat.ts";
import { relaySseWithFailedTail } from "../node_modules/@bitkyc08/opencodex/src/server/relay.ts";
import { createRoutedCustomToolRestoreBlockRewrite } from "../node_modules/@bitkyc08/opencodex/src/server/responses-custom-tool-repair.ts";
import { responsesJsonToSseStream } from "../node_modules/@bitkyc08/opencodex/src/server/responses-json-events.ts";
import { createResponsesModelPayloadRewrite, rewriteResponsesModelJson } from "../node_modules/@bitkyc08/opencodex/src/server/responses-model-rewrite.ts";
import { createRoutedToolSearchRestoreBlockRewrite } from "../node_modules/@bitkyc08/opencodex/src/server/responses-tool-search-repair.ts";
import {
  composeSseBlockRewrites,
  composeSsePayloadRewrites,
  payloadRewriteAsBlockRewrite,
  relaySseWithBlockRewrite,
  type SseBlockRewrite,
  type SsePayloadRewrite,
} from "../node_modules/@bitkyc08/opencodex/src/server/sse-payload-rewrite.ts";
import type { OcxParsedRequest } from "../node_modules/@bitkyc08/opencodex/src/types.ts";

type ToolBridgeMaps = {
  declaredToolNames: ReadonlySet<string>;
  freeformToolNames: ReadonlySet<string>;
  toolNsMap: ReadonlyMap<string, { namespace: string; name: string; freeform?: true }>;
};

export type PassthroughRelayDeps = {
  providerName: string;
  baseUrl: string;
  maxResponseBytes: number;
  responseModel: string;
  modelId: string;
  request: Request;
  adapter: ProviderAdapter;
  parsed: OcxParsedRequest;
  maps: ToolBridgeMaps;
  budget: TranslatorBudget;
  abort: AbortController;
  sseHeaders: Record<string, string>;
  clearHeaderTimer: () => void;
  cleanup: () => void;
  boundedStream: (response: Response, limit: number, abort: AbortController) => Response;
  boundedText: (response: Response, limit: number) => Promise<string>;
  disposingStream: (stream: ReadableStream<Uint8Array>, budget: TranslatorBudget, abort: AbortController, cleanup: () => void) => ReadableStream<Uint8Array>;
  providerHttpError: (upstream: Response, maxBytes: number, adapter: ProviderAdapter) => Promise<Response>;
  transientCredentialFailure: (error: unknown, signal: AbortSignal) => boolean;
};

const MAX_PROMPT_CACHE_KEY_LENGTH = 64;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function boundPromptCacheKey(bodyText: string, budget: TranslatorBudget): string {
  if (!bodyText.includes('"prompt_cache_key"')) return bodyText;
  const reservation = budget.reserveTransient(8 * Buffer.byteLength(bodyText, "utf8"), { kind: "request_copies" });
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (!isPlainObject(parsed) || typeof parsed.prompt_cache_key !== "string") return bodyText;
    const trimmed = parsed.prompt_cache_key.trim();
    if (!trimmed) {
      const { prompt_cache_key: _dropped, ...rest } = parsed;
      return JSON.stringify(rest);
    }
    if (trimmed.length <= MAX_PROMPT_CACHE_KEY_LENGTH && trimmed === parsed.prompt_cache_key) return bodyText;
    const bounded = trimmed.length <= MAX_PROMPT_CACHE_KEY_LENGTH
      ? trimmed
      : `pck_${createHash("sha256").update(trimmed).digest("hex").slice(0, 24)}`;
    return JSON.stringify({ ...parsed, prompt_cache_key: bounded });
  } catch {
    return bodyText;
  } finally {
    reservation.release();
  }
}

function filterFreeformNames(
  names: ReadonlySet<string> | undefined,
  maps: ToolBridgeMaps,
): Set<string> {
  const result = new Set<string>();
  for (const name of names ?? []) {
    if (maps.freeformToolNames.has(name) || maps.toolNsMap.get(name)?.freeform === true) {
      result.add(name);
    }
  }
  return result;
}

export function isPassthroughAdapter(adapter: ProviderAdapter): boolean {
  return "passthrough" in adapter && (adapter as ProviderAdapter & { passthrough?: unknown }).passthrough === true;
}

export async function relayPassthroughResponse(deps: PassthroughRelayDeps): Promise<Response> {
  const {
    providerName,
    baseUrl,
    maxResponseBytes,
    responseModel,
    modelId,
    request,
    adapter,
    parsed,
    maps,
    budget,
    abort,
    sseHeaders,
    clearHeaderTimer,
    cleanup,
    boundedStream,
    boundedText,
    disposingStream,
    providerHttpError,
    transientCredentialFailure,
  } = deps;
  const fail = (response: Response): Response => {
    cleanup();
    budget.dispose();
    return response;
  };

  let built: AdapterRequest | undefined;
  let upstream: Response;
  try {
    built = await adapter.buildRequest(parsed, {
      headers: request.headers,
      providerName,
      translatorBudget: budget,
      abortSignal: abort.signal,
    });
    const body = boundPromptCacheKey(built.body, budget);
    const target = new URL(built.url);
    const declared = new URL(baseUrl);
    if (target.origin !== declared.origin) throw new Error("adapter target escaped the declared provider origin");
    const outbound = body === built.body ? built : { ...built, body };
    upstream = adapter.fetchResponse
      ? await adapter.fetchResponse(outbound, { abortSignal: abort.signal, stream: parsed.stream, returnRawErrors: true })
      : await fetch(target, {
        method: outbound.method,
        headers: outbound.headers,
        body: outbound.body,
        signal: abort.signal,
        redirect: "error",
      });
  } catch (error) {
    built?.releaseBodyObservation?.();
    if (isTranslatorBudgetExceededError(error)) {
      return fail(formatErrorResponse(413, "request_too_large", "request translation buffer exceeded the configured limit"));
    }
    const message = error instanceof Error ? error.message : "provider request failed";
    return fail(built || transientCredentialFailure(error, abort.signal)
      ? formatErrorResponse(502, "upstream_error", message)
      : formatErrorResponse(400, "invalid_request_error", message));
  }
  built.releaseBodyObservation?.();

  if (!upstream.ok) {
    return fail(await providerHttpError(upstream, maxResponseBytes, adapter));
  }

  const customNames = filterFreeformNames(built.convertedRoutedCustomToolNames, maps);
  const customRepairNames = filterFreeformNames(built.routedCustomToolRepairNames, maps);
  const toolSearchNames = built.convertedRoutedToolSearchNames ?? new Set<string>();
  const namespaceAliases = built.convertedRoutedNamespaceToolAliases ?? new Map();
  const contentType = upstream.headers.get("content-type")?.toLowerCase() ?? "";
  const isEventStream = contentType.includes("text/event-stream")
    || (!contentType && parsed.stream && upstream.body !== null);

  if (isEventStream) {
    if (upstream.body === null) {
      return fail(formatErrorResponse(502, "upstream_error", "upstream Responses stream had no body"));
    }
    clearHeaderTimer();
    const payloadRewrites: SsePayloadRewrite[] = [];
    if (namespaceAliases.size > 0) payloadRewrites.push(createRoutedNamespaceCallRestoreRewrite(namespaceAliases));
    if (responseModel !== modelId) payloadRewrites.push(createResponsesModelPayloadRewrite(responseModel));
    const blockRewrites: SseBlockRewrite[] = [];
    if (payloadRewrites.length > 0) {
      blockRewrites.push(payloadRewriteAsBlockRewrite(composeSsePayloadRewrites(...payloadRewrites)));
    }
    if (customNames.size > 0 || customRepairNames.size > 0) {
      blockRewrites.push(createRoutedCustomToolRestoreBlockRewrite(
        customNames,
        budget,
        customRepairNames,
        maps.declaredToolNames,
      ));
    }
    if (toolSearchNames.size > 0) {
      blockRewrites.push(createRoutedToolSearchRestoreBlockRewrite(toolSearchNames, budget));
    }
    const bounded = boundedStream(upstream, maxResponseBytes, abort);
    const rewritten = blockRewrites.length > 0
      ? relaySseWithBlockRewrite(bounded.body!, composeSseBlockRewrites(...blockRewrites), budget)
      : bounded.body!;
    const relayed = relaySseWithFailedTail(rewritten, abort);
    return new Response(disposingStream(relayed, budget, abort, cleanup), { status: 200, headers: sseHeaders });
  }

  let text: string;
  try {
    text = await boundedText(upstream, maxResponseBytes);
  } catch (error) {
    return fail(formatErrorResponse(502, "upstream_error", error instanceof Error ? error.message : "upstream response read failed"));
  }
  if (namespaceAliases.size > 0) text = restoreRoutedNamespaceCallsInJson(text, namespaceAliases);
  if (responseModel !== modelId) text = rewriteResponsesModelJson(text, responseModel);
  if (customNames.size > 0 || customRepairNames.size > 0) {
    text = restoreRoutedCustomCallsInJson(text, customNames, customRepairNames, maps.declaredToolNames);
  }
  if (toolSearchNames.size > 0) text = restoreRoutedToolSearchCallsInJson(text, toolSearchNames);

  if (parsed.stream) {
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      return fail(formatErrorResponse(502, "upstream_error", "upstream Responses body was not valid JSON"));
    }
    if (!isPlainObject(payload)) {
      return fail(formatErrorResponse(502, "upstream_error", "upstream Responses body was not a JSON object"));
    }
    clearHeaderTimer();
    const stream = responsesJsonToSseStream(payload);
    return new Response(disposingStream(stream, budget, abort, cleanup), { status: 200, headers: sseHeaders });
  }

  return fail(new Response(text, { status: upstream.status, headers: { "Content-Type": "application/json" } }));
}
