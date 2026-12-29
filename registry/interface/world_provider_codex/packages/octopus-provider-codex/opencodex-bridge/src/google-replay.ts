import { isDeepStrictEqual } from "node:util";
import type { AdapterRequest, ProviderAdapter } from "../node_modules/@bitkyc08/opencodex/src/adapters/base.ts";
import { maxOutputTokensForGoogleModel } from "../node_modules/@bitkyc08/opencodex/src/adapters/google.ts";
import type { AdapterEvent, OcxAssistantContentPart, OcxMessage, OcxParsedRequest, OcxToolCall } from "../node_modules/@bitkyc08/opencodex/src/types.ts";
import { namespacedToolName } from "../node_modules/@bitkyc08/opencodex/src/types/tools.ts";
import { jsonUtf8Bytes } from "../node_modules/@bitkyc08/opencodex/src/lib/json-byte-size.ts";
import { releaseTranslatedEvent, retainTranslatedEvent, type TranslatorBudget } from "../node_modules/@bitkyc08/opencodex/src/lib/translator-budget.ts";
import { encodeNativeReplay, takeNativeReplay, type NativeReplayScope } from "./native-replay.ts";

type ObjectValue = Record<string, unknown>;
type Call = { id: string; name: string; arguments: ObjectValue };
type Part = { text: string } | Call;
type Replay = {
  version: 1;
  call_signatures: Array<string | null>;
  text_signature?: string;
  projection: Part[];
};

const MIN_SIGNATURE_LENGTH = 16;
const SENTINEL_SIGNATURES = new Set([
  "skip_thought_signature_validator",
  "context_engineering_is_the_way_to_go",
]);

function isObject(value: unknown): value is ObjectValue {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function object(value: unknown): ObjectValue {
  if (!isObject(value)) throw new Error("Google replay requires a JSON object");
  return value;
}

function nonEmptyString(value: unknown): string {
  if (typeof value !== "string" || !value.length) throw new Error("Google replay has an invalid identity");
  return value;
}

function isRealThoughtSignature(value: unknown): value is string {
  return typeof value === "string"
    && value.length >= MIN_SIGNATURE_LENGTH
    && !SENTINEL_SIGNATURES.has(value);
}

function extractThoughtSignature(part: ObjectValue): string | undefined {
  const direct = part.thoughtSignature ?? part.thought_signature;
  if (isRealThoughtSignature(direct)) return direct;
  const extra = isObject(part.extra_content) && isObject(part.extra_content.google)
    ? part.extra_content.google.thought_signature
    : undefined;
  return isRealThoughtSignature(extra) ? extra : undefined;
}

function appendText(parts: Part[], text: string): void {
  if (!text) return;
  const last = parts.at(-1);
  if (last && "text" in last) last.text += text;
  else parts.push({ text });
}

function projection(parts: OcxAssistantContentPart[]): Part[] {
  const result: Part[] = [];
  for (const part of parts) {
    if (part.type === "text") appendText(result, part.text);
    else if (part.type === "toolCall") {
      result.push({
        id: nonEmptyString(part.id),
        name: namespacedToolName(part.namespace, part.name),
        arguments: object(part.arguments),
      });
    } else if (part.type !== "thinking") {
      throw new Error("Unsupported assistant part in Google replay");
    }
  }
  return result;
}

function replayValue(value: unknown): Replay {
  const replay = object(value);
  const keys = Object.keys(replay).sort().join(",");
  if (keys !== "call_signatures,projection,version" && keys !== "call_signatures,projection,text_signature,version") {
    throw new Error("Malformed Google replay carrier");
  }
  if (replay.version !== 1 || !Array.isArray(replay.projection) || !Array.isArray(replay.call_signatures)) {
    throw new Error("Malformed Google replay carrier");
  }
  const parts: Part[] = [];
  for (const raw of replay.projection) {
    const part = object(raw);
    if (Object.keys(part).join(",") === "text" && typeof part.text === "string" && part.text) {
      parts.push({ text: part.text });
      continue;
    }
    if (Object.keys(part).sort().join(",") !== "arguments,id,name") {
      throw new Error("Invalid Google replay projection");
    }
    parts.push({ id: nonEmptyString(part.id), name: nonEmptyString(part.name), arguments: object(part.arguments) });
  }
  if (!parts.length) throw new Error("Google replay projection is empty");
  const callSignatures: Array<string | null> = [];
  for (const entry of replay.call_signatures) {
    if (entry === null) {
      callSignatures.push(null);
      continue;
    }
    if (!isRealThoughtSignature(entry)) throw new Error("Invalid Google thought signature in replay carrier");
    callSignatures.push(entry);
  }
  const projectedCalls = parts.filter(part => !("text" in part));
  if (callSignatures.length > 0 && callSignatures.length !== projectedCalls.length) {
    throw new Error("Google replay signature count does not match tool calls");
  }
  let textSignature: string | undefined;
  if (replay.text_signature !== undefined) {
    if (!isRealThoughtSignature(replay.text_signature)) {
      throw new Error("Invalid Google text thought signature in replay carrier");
    }
    textSignature = replay.text_signature;
  }
  if (!callSignatures.some(sig => sig !== null) && textSignature === undefined) {
    throw new Error("Google replay carrier carries no signatures");
  }
  return {
    version: 1,
    call_signatures: callSignatures,
    ...(textSignature !== undefined ? { text_signature: textSignature } : {}),
    projection: parts,
  };
}

function restoreInput(parsed: OcxParsedRequest, scope: NativeReplayScope, budget: TranslatorBudget) {
  const messages: OcxMessage[] = [];
  const textReplays = new Map<OcxMessage, string>();
  let pending: Extract<OcxMessage, { role: "assistant" }>[] = [];
  const flush = () => {
    messages.push(...pending);
    pending = [];
  };
  for (const original of parsed.context.messages) {
    if (original.role !== "assistant") {
      flush();
      messages.push(original);
      continue;
    }
    const message = { ...original, content: [...original.content] };
    const raw = takeNativeReplay(message, scope, budget);
    pending.push(message);
    if (raw === undefined) continue;
    const replay = replayValue(raw);
    const content = pending.flatMap(part => part.content);
    if (!isDeepStrictEqual(projection(content), replay.projection)) continue;
    let callIndex = 0;
    const restoredContent = content.map(part => {
      if (part.type !== "toolCall") return part;
      const sig = replay.call_signatures[callIndex++];
      if (!sig || isRealThoughtSignature(part.providerMetadata?.google?.thoughtSignature)) return part;
      const call: OcxToolCall = {
        ...part,
        providerMetadata: {
          ...part.providerMetadata,
          google: { ...part.providerMetadata?.google, thoughtSignature: sig },
        },
      };
      return call;
    });
    const combined = { ...pending[0]!, content: restoredContent };
    messages.push(combined);
    if (replay.text_signature !== undefined) textReplays.set(combined, replay.text_signature);
    pending = [];
  }
  flush();
  return { parsed: { ...parsed, context: { ...parsed.context, messages } }, textReplays };
}

function assistantEmitsModelTurn(message: Extract<OcxMessage, { role: "assistant" }>): boolean {
  return message.content.some(part =>
    part.type === "toolCall"
    || (part.type === "text" && typeof part.text === "string" && part.text.length > 0),
  );
}

function restoreWire(
  request: AdapterRequest,
  parsed: OcxParsedRequest,
  textReplays: Map<OcxMessage, string>,
  budget: TranslatorBudget,
): AdapterRequest {
  const defaultMaxOutput = parsed.options.maxOutputTokens === undefined
    ? maxOutputTokensForGoogleModel(parsed.modelId)
    : undefined;
  if (!textReplays.size && defaultMaxOutput === undefined) return request;
  const reservation = budget.reserveTransient(8 * Buffer.byteLength(request.body), { kind: "request_copies" });
  try {
    const body = object(JSON.parse(request.body));
    const root = isObject(body.request) ? body.request : body;
    let changed = false;
    if (defaultMaxOutput !== undefined) {
      const generationConfig = isObject(root.generationConfig) ? root.generationConfig : undefined;
      if (!generationConfig || generationConfig.maxOutputTokens === undefined) {
        root.generationConfig = { ...(generationConfig ?? {}), maxOutputTokens: defaultMaxOutput };
        changed = true;
      }
    }
    if (textReplays.size > 0 && Array.isArray(root.contents)) {
      const modelTurns = root.contents.filter(
        (turn): turn is ObjectValue => isObject(turn) && turn.role === "model",
      );
      const emittedAssistants = parsed.context.messages.filter(
        (message): message is Extract<OcxMessage, { role: "assistant" }> =>
          message.role === "assistant" && assistantEmitsModelTurn(message),
      );
      if (modelTurns.length === emittedAssistants.length) {
        for (const [index, message] of emittedAssistants.entries()) {
          const signature = textReplays.get(message);
          if (!signature) continue;
          const parts = modelTurns[index]!.parts;
          if (!Array.isArray(parts) || parts.length === 0) continue;
          const last = parts[parts.length - 1];
          if (!isObject(last) || "functionCall" in last || extractThoughtSignature(last)) continue;
          last.thoughtSignature = signature;
          changed = true;
        }
      }
    }
    if (!changed) return request;
    const serialization = budget.reserveTransient(4 * jsonUtf8Bytes(body), { kind: "request_copies" });
    try {
      return { ...request, body: JSON.stringify(body) };
    } finally {
      serialization.release();
    }
  } finally {
    reservation.release();
  }
}

class GoogleObservation {
  private pendingThoughtSig: string | undefined;
  private callSignatures: Array<string | null> = [];
  private textSignature: string | undefined;
  private parts: Part[] = [];
  private call: { id: string; name: string; arguments: string } | undefined;
  private invalid: unknown;
  private lastOutput = "";
  private bytes = 0;

  constructor(private budget: TranslatorBudget) {}

  private retain(characters: number): void {
    if (characters <= 0) return;
    const bytes = 2 * characters;
    this.budget.chargeRetained(bytes, { kind: "reasoning" });
    this.bytes += bytes;
  }

  private fold(action: () => void): void {
    try { action(); } catch (error) { this.invalid ??= error; }
  }

  nativePayload(raw: unknown): void {
    if (!isObject(raw)) return;
    const root = isObject(raw.response) ? raw.response : raw;
    const candidates = root.candidates;
    if (!Array.isArray(candidates) || candidates.length === 0) return;
    const candidate = candidates[0];
    if (!isObject(candidate) || !isObject(candidate.content) || !Array.isArray(candidate.content.parts)) return;
    for (const rawPart of candidate.content.parts) {
      if (!isObject(rawPart)) continue;
      const sig = extractThoughtSignature(rawPart);
      if (rawPart.thought === true) {
        if (sig) {
          this.retain(sig.length);
          this.pendingThoughtSig = sig;
        }
        continue;
      }
      if (isObject(rawPart.functionCall) && typeof rawPart.functionCall.name === "string" && rawPart.functionCall.name.trim().length > 0) {
        const chosen = sig ?? this.pendingThoughtSig ?? null;
        if (chosen) this.retain(chosen.length);
        this.callSignatures.push(chosen);
        continue;
      }
      if (sig) {
        this.retain(sig.length);
        this.textSignature = sig;
      }
    }
  }

  event(event: AdapterEvent): void {
    if (event.type === "thinking_delta" || event.type === "reasoning_raw_delta") this.lastOutput = event.type;
    if (!["text_delta", "tool_call_start", "tool_call_delta", "tool_call_end"].includes(event.type)) return;
    this.lastOutput = event.type;
    this.fold(() => {
      if (event.type === "text_delta") {
        if (this.call) throw new Error("Google replay output interleaves text inside a tool call");
        this.retain(event.text.length);
        appendText(this.parts, event.text);
      } else if (event.type === "tool_call_start") {
        if (this.call) throw new Error("Google replay output overlaps tool calls");
        this.call = { id: nonEmptyString(event.id), name: nonEmptyString(event.name), arguments: "" };
      } else if (event.type === "tool_call_delta") {
        if (!this.call) throw new Error("Google replay output has an orphan tool delta");
        this.retain(event.arguments.length);
        this.call.arguments += event.arguments;
      } else if (event.type === "tool_call_end") {
        if (!this.call || event.incomplete) throw new Error("Google replay output has an incomplete tool call");
        this.parts.push({ ...this.call, arguments: object(JSON.parse(this.call.arguments)) });
        this.call = undefined;
      }
    });
  }

  signature(scope: NativeReplayScope): string | undefined {
    if (this.invalid || this.call || !["text_delta", "tool_call_end"].includes(this.lastOutput) || !this.parts.length) {
      return undefined;
    }
    const projectedCalls = this.parts.filter(part => !("text" in part));
    const hasCallSignatures = this.callSignatures.length === projectedCalls.length
      && this.callSignatures.some(sig => sig !== null);
    const callSignatures = hasCallSignatures ? this.callSignatures : [];
    const textSignature = this.textSignature;
    if (!hasCallSignatures && textSignature === undefined) return undefined;
    const reservation = this.budget.reserveTransient(this.bytes, { kind: "reasoning" });
    try {
      const replay = replayValue({
        version: 1,
        call_signatures: callSignatures,
        ...(textSignature !== undefined ? { text_signature: textSignature } : {}),
        projection: this.parts,
      });
      return encodeNativeReplay(scope, replay, this.budget);
    } finally {
      reservation.release();
    }
  }

  release(): void {
    this.pendingThoughtSig = undefined;
    this.callSignatures = [];
    this.textSignature = undefined;
    this.parts = [];
    this.call = undefined;
    this.budget.releaseRetained(this.bytes, { kind: "reasoning" });
    this.bytes = 0;
  }
}

function observeSseLine(line: string, observation: GoogleObservation): void {
  const trimmed = line.replace(/\r$/, "");
  if (!trimmed.startsWith("data:")) return;
  const payload = trimmed.slice(5).trim();
  if (!payload || payload === "[DONE]") return;
  try {
    observation.nativePayload(JSON.parse(payload));
  } catch {
    return;
  }
}

async function* observedRawBody(
  response: Response,
  streamed: boolean,
  observation: GoogleObservation,
  budget: TranslatorBudget,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  if (!response.body) return;
  const reader = response.body.getReader();
  if (streamed) {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        signal?.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        const decoded = decoder.decode(value, { stream: true });
        if (decoded.includes("\n")) {
          const lines = (buffer + decoded).split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) observeSseLine(line, observation);
        } else {
          buffer += decoded;
        }
        yield value;
      }
      buffer += decoder.decode();
      if (buffer.trim().length > 0) observeSseLine(buffer, observation);
    } finally {
      try { await reader.cancel(); } finally { reader.releaseLock(); }
    }
    return;
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      budget.chargeRetained(value.byteLength, { kind: "live_transient" });
      bytes += value.byteLength;
      chunks.push(value);
    }
    const body = Buffer.concat(chunks);
    try {
      observation.nativePayload(JSON.parse(new TextDecoder().decode(body)));
    } catch {
      undefined;
    }
    yield body;
  } finally {
    budget.releaseRetained(bytes, { kind: "live_transient" });
    try { await reader.cancel(); } finally { reader.releaseLock(); }
  }
}

function passthroughObservedResponse(
  response: Response,
  source: AsyncGenerator<Uint8Array>,
): Response {
  if (!response.body) return response;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await source.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() {
      await source.return();
    },
  }, { highWaterMark: 0 });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

export function wrapGoogleReplayAdapter(
  adapter: ProviderAdapter,
  scope: NativeReplayScope,
  budget: TranslatorBudget,
): ProviderAdapter {
  if ([scope.owner, scope.model, scope.format].some(value => typeof value !== "string" || !value.trim())) {
    throw new Error("Google replay requires an explicit owner, model and format");
  }
  scope = { ...scope };
  let started = false;
  let built = false;
  let consumed = false;
  let signal: AbortSignal | undefined;

  const begin = (parserBudget: TranslatorBudget) => {
    if (!built || consumed || parserBudget !== budget) {
      throw new Error("Google replay adapter belongs to one built request and budget");
    }
    consumed = true;
  };

  const buildRequest: ProviderAdapter["buildRequest"] = async (parsed, incoming) => {
    if (started || incoming.translatorBudget !== budget || parsed.modelId !== scope.model) {
      throw new Error("Google replay request does not match its scope and budget");
    }
    started = true;
    signal = incoming.abortSignal;
    const reservation = budget.reserveTransient(8 * jsonUtf8Bytes(parsed.context.messages), { kind: "request_copies" });
    try {
      const restored = restoreInput(parsed, scope, budget);
      const request = await adapter.buildRequest(restored.parsed, incoming);
      const result = restoreWire(request, restored.parsed, restored.textReplays, budget);
      built = true;
      return result;
    } finally {
      reservation.release();
    }
  };

  const parseStream: ProviderAdapter["parseStream"] = async function* (response, parserBudget, tier, context) {
    begin(parserBudget);
    const observation = new GoogleObservation(budget);
    const source = observedRawBody(response, true, observation, budget, signal);
    const observed = passthroughObservedResponse(response, source);
    try {
      for await (const event of adapter.parseStream(observed, budget, tier, context)) {
        observation.event(event);
        if (event.type === "done" && !event.stopReason) {
          const signature = observation.signature(scope);
          observation.release();
          if (signature !== undefined) yield { type: "thinking_signature", signature, afterOutput: true };
        } else if (event.type === "done" || event.type === "error" || event.type === "incomplete") {
          observation.release();
        }
        yield event;
      }
    } finally {
      observation.release();
      await source.return();
    }
  };

  const parseResponse: NonNullable<ProviderAdapter["parseResponse"]> = async (response, parserBudget, tier) => {
    begin(parserBudget);
    if (!adapter.parseResponse) throw new Error("Google adapter has no JSON response parser");
    const observation = new GoogleObservation(budget);
    const source = observedRawBody(response, false, observation, budget, signal);
    const observed = passthroughObservedResponse(response, source);
    let events: AdapterEvent[] = [];
    let inserted: AdapterEvent | undefined;
    try {
      events = await adapter.parseResponse(observed, budget, tier);
      const output: AdapterEvent[] = [];
      for (const event of events) {
        observation.event(event);
        if (event.type === "done" && !event.stopReason) {
          const signature = observation.signature(scope);
          observation.release();
          if (signature !== undefined) {
            inserted = { type: "thinking_signature", signature, afterOutput: true };
            retainTranslatedEvent(inserted, budget);
            output.push(inserted);
          }
        } else if (event.type === "done" || event.type === "error" || event.type === "incomplete") {
          observation.release();
        }
        output.push(event);
      }
      return output;
    } catch (error) {
      if (inserted) releaseTranslatedEvent(inserted, budget);
      for (const event of events) releaseTranslatedEvent(event, budget);
      throw error;
    } finally {
      observation.release();
      await source.return();
    }
  };

  return new Proxy(adapter, {
    get(target, key) {
      if (key === "buildRequest") return buildRequest;
      if (key === "parseStream") return parseStream;
      if (key === "parseResponse") return parseResponse;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
