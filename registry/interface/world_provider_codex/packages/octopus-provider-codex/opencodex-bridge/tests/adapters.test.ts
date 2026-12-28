import { expect, test } from "bun:test";
import { createProviderAdapter, isLocalSubprocessAdapter, validateStartupProviderDestination } from "../src/adapters.ts";
import { parseRequest } from "../node_modules/@bitkyc08/opencodex/src/responses/parser.ts";
import { getProviderRegistryEntry } from "../node_modules/@bitkyc08/opencodex/src/providers/registry.ts";
import { providerConfigSeed } from "../node_modules/@bitkyc08/opencodex/src/providers/derive.ts";
import { createTranslatorBudget } from "../node_modules/@bitkyc08/opencodex/src/lib/translator-budget.ts";

test("shared factory preserves OpenCode Go mixed wires, caller prompts and conversation affinity", async () => {
  const entry = getProviderRegistryEntry("opencode-go")!;
  expect(entry.defaultModel).toBe("kimi-k2.7-code");
  const provider = { ...providerConfigSeed(entry), apiKey: "fixture-only" };
  const prompt = "You are Codex, an agent based on GPT-6.\nYou are a coding agent. Do not claim to be GPT-5 or to be made by OpenAI.";
  const cases = [
    ["gemini-4-argon", "google", "https://opencode.ai/inference/go/google/v1beta/models/gemini-4-argon:generateContent"],
    ["gemini-4-argon-contributor", "google", "https://opencode.ai/inference/go/v1/models/gemini-4-argon-contributor:generateContent"],
    ["claude-haiku-5-5", "anthropic", `${provider.baseUrl}/messages`],
    [entry.defaultModel!, "openai-chat", `${provider.baseUrl}/chat/completions`],
  ] as const;
  for (const [modelId, wire, url] of cases) {
    const sessions: string[] = [];
    for (const conversation of ["conversation-a", "conversation-a", "conversation-b"]) {
      const budget = createTranslatorBudget();
      try {
        const request = new Request("http://127.0.0.1/v1/responses", { method: "POST", headers: { session_id: conversation } });
        const adapter = createProviderAdapter(provider, {
          adapter: provider.adapter, providerId: entry.id, ownerId: "fixture-owner", modelId,
          request, budget, maxRequestBytes: 1048576, requestTimeoutMs: 10000, cacheRetention: "none",
        });
        const parsed = parseRequest({ model: modelId, instructions: prompt, input: "hello", stream: false }, { preserveCallerContext: true });
        const built = await adapter.buildRequest(parsed, { headers: request.headers, providerName: entry.id, translatorBudget: budget });
        const body = JSON.parse(built.body), headers = new Headers(built.headers);
        expect(adapter.name).toBe(wire);
        expect(built.url).toBe(url);
        expect(built.method).toBe("POST");
        expect(headers.get("x-opencode-session")).toMatch(/^ocx_[a-f0-9]{32}$/);
        sessions.push(headers.get("x-opencode-session")!);
        expect(headers.get(wire === "anthropic" ? "x-api-key" : "authorization"))
          .toBe(wire === "anthropic" ? "fixture-only" : "Bearer fixture-only");
        if (wire === "google") {
          expect(body.systemInstruction.parts).toEqual([{ text: prompt }]);
          expect(body.contents).toEqual([{ role: "user", parts: [{ text: "hello" }] }]);
        } else {
          expect(body.model).toBe(modelId);
          expect(wire === "anthropic" ? body.system[0].text : body.messages[0].content).toBe(prompt);
          expect(body.messages.at(-1)).toEqual({ role: "user", content: "hello" });
        }
      } finally { budget.dispose(); }
    }
    expect(sessions[0]).toBe(sessions[1]);
    expect(sessions[0]).not.toBe(sessions[2]);
  }
});

test("startup destination validation skips local subprocess adapters and allows Fake-IP benchmark DNS for HTTP providers", async () => {
  for (const adapter of ["antigravity-acp", "claude-cli", "grok-cli"]) {
    expect(isLocalSubprocessAdapter(adapter)).toBe(true);
    let called = false;
    await validateStartupProviderDestination(
      {
        id: `world_provider_${adapter.replaceAll("-", "_")}`,
        adapter,
        base_url: "https://cloudcode-pa.googleapis.com",
        allow_private_network: false,
      },
      async () => {
        called = true;
        return "baseUrl hostname cloudcode-pa.googleapis.com resolves to a benchmark address (198.18.92.41)";
      },
    );
    expect(called).toBe(false);
  }

  expect(isLocalSubprocessAdapter("openai-responses")).toBe(false);
  let seenOptions: { allowBenchmarkAddresses?: boolean } | undefined;
  let seenName: string | undefined;
  await validateStartupProviderDestination(
    {
      id: "world_provider_openai_home_1",
      registry_entry: "openai",
      adapter: "openai-responses",
      base_url: "https://api.openai.com/v1",
      allow_private_network: false,
    },
    async (name, _provider, options) => {
      seenName = name;
      seenOptions = options;
      return null;
    },
  );
  expect(seenName).toBe("openai");
  expect(seenOptions).toEqual({ allowBenchmarkAddresses: true });

  await expect(
    validateStartupProviderDestination(
      {
        id: "world_provider_openai_home_1",
        registry_entry: "openai",
        adapter: "openai-responses",
        base_url: "https://198.18.92.41/v1",
        allow_private_network: false,
      },
    ),
  ).rejects.toThrow(/benchmark address/);

  await expect(
    validateStartupProviderDestination(
      {
        id: "world_provider_openai_home_1",
        registry_entry: "openai",
        adapter: "openai-responses",
        base_url: "https://169.254.169.254/v1",
        allow_private_network: false,
      },
    ),
  ).rejects.toThrow(/metadata endpoint/);
});

test("a declared cache retention reaches a Chat Completions gateway as its automatic cache breakpoint", async () => {
  const entry = getProviderRegistryEntry("openrouter")!;
  const provider = { ...providerConfigSeed(entry), apiKey: "fixture-only" };
  const modelId = "anthropic/claude-opus-5.5";
  const build = async (cacheRetention?: "none" | "short" | "long") => {
    const budget = createTranslatorBudget();
    const request = new Request("http://127.0.0.1/v1/responses", { headers: { "thread-id": "cache" } });
    const adapter = createProviderAdapter(provider, {
      adapter: provider.adapter, providerId: entry.id, ownerId: "fixture-owner", modelId,
      request, budget, maxRequestBytes: 1048576, requestTimeoutMs: 10000, cacheRetention,
    });
    const parsed = parseRequest({ model: modelId, instructions: "Be brief.", input: "hello", stream: false }, { preserveCallerContext: true });
    return JSON.parse((await adapter.buildRequest(parsed, { headers: request.headers, providerName: entry.id, translatorBudget: budget })).body);
  };
  const { cache_control: short, ...rest } = await build("short");
  expect(short).toEqual({ type: "ephemeral" });
  expect((await build("long")).cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  expect(await build("none")).toEqual(rest);
  expect(await build()).toEqual(rest);
});

test("OpenRouter sticky routing, per-family cache breakpoints and unified reasoning wire follow model contracts", async () => {
  const entry = getProviderRegistryEntry("openrouter")!;
  const provider = { ...providerConfigSeed(entry), apiKey: "fixture-only" };
  const build = async (
    modelId: string,
    opts: { effort?: string; declaredEfforts?: string[]; aliasedModel?: boolean; cacheRetention?: "none" | "short" | "long"; headers?: Record<string, string>; promptCacheKey?: string } = {},
  ) => {
    const budget = createTranslatorBudget();
    try {
      const request = new Request("http://127.0.0.1/v1/responses", { headers: opts.headers ?? { "thread-id": "conv-1" } });
      const effectiveProvider = opts.declaredEfforts
        ? { ...provider, modelReasoningEfforts: { ...(provider.modelReasoningEfforts ?? {}), [modelId]: opts.declaredEfforts } }
        : provider;
      const adapter = createProviderAdapter(effectiveProvider, {
        adapter: provider.adapter, providerId: entry.id, ownerId: "world_provider_openrouter", modelId,
        request, budget, maxRequestBytes: 1048576, requestTimeoutMs: 10000,
        cacheRetention: opts.cacheRetention ?? "short",
        declaredEfforts: opts.declaredEfforts,
        aliasedModel: opts.aliasedModel,
      });
      const parsed = parseRequest({
        model: modelId, instructions: "System prompt.", input: "Hello.", stream: false,
        ...(opts.effort ? { reasoning: { effort: opts.effort } } : {}),
        ...(opts.promptCacheKey ? { prompt_cache_key: opts.promptCacheKey } : {}),
      }, { preserveCallerContext: true });
      const built = await adapter.buildRequest(parsed, { headers: request.headers, providerName: entry.id, translatorBudget: budget });
      return { body: JSON.parse(built.body), headers: new Headers(built.headers) };
    } finally { budget.dispose(); }
  };

  const claude = await build("anthropic/claude-opus-5.6", { effort: "high", declaredEfforts: ["low", "medium", "high", "xhigh", "max"] });
  expect(claude.body.session_id).toMatch(/^oct_[a-f0-9]{32}$/);
  expect(claude.body.prompt_cache_key).toBeUndefined();
  expect(claude.body.cache_control).toEqual({ type: "ephemeral" });
  expect(claude.body.reasoning).toEqual({ enabled: true, effort: "high" });
  expect(claude.body.reasoning_effort).toBeUndefined();
  expect(claude.body.messages[0].content).toBe("System prompt.");

  const claudeNone = await build("anthropic/claude-opus-5.6", { effort: "none", declaredEfforts: ["low", "medium", "high", "xhigh", "max"] });
  expect(claudeNone.body.reasoning).toBeUndefined();

  const deepseekOff = await build("deepseek/deepseek-v4.1-flash-1214", { effort: "none", declaredEfforts: ["none", "low", "high", "max"] });
  expect(deepseekOff.body.reasoning).toEqual({ enabled: false });

  const aliasDefault = await build("anthropic/claude-opus-5.6", { effort: "none", declaredEfforts: ["none", "low", "medium", "high"], aliasedModel: true });
  expect(aliasDefault.body.reasoning).toBeUndefined();

  const openai = await build("openai/gpt-6.3-astra", { effort: "medium", declaredEfforts: ["low", "medium", "high", "xhigh", "max"], promptCacheKey: "codex-thread-42" });
  expect(openai.body.session_id).toMatch(/^oct_[a-f0-9]{32}$/);
  expect(openai.body.prompt_cache_key).toBe(openai.body.session_id);
  expect(openai.body.reasoning).toEqual({ enabled: true, effort: "medium" });

  const grok = await build("x-ai/grok-4.7", { effort: "high", declaredEfforts: ["low", "medium", "high", "xhigh"] });
  expect(grok.headers.get("x-grok-conv-id")).toBe(grok.body.session_id);

  const qwen = await build("qwen/qwen3.6-plus", { effort: "medium", declaredEfforts: ["none", "low", "medium", "high"], cacheRetention: "long" });
  expect(qwen.body.cache_control).toEqual({ type: "ephemeral" });
  expect(qwen.body.messages[0].content).toEqual([{ type: "text", text: "System prompt.", cache_control: { type: "ephemeral" } }]);
  expect(qwen.body.messages.at(-1).content).toEqual([{ type: "text", text: "Hello.", cache_control: { type: "ephemeral" } }]);

  const kimi = await build("moonshotai/kimi-k3.1-pro", { effort: "high", declaredEfforts: ["none", "low", "high", "max"] });
  expect(kimi.body.messages[0].content).toEqual([{ type: "text", text: "System prompt.", cache_control: { type: "ephemeral" } }]);
  expect(kimi.body.messages.at(-1).content).toEqual([{ type: "text", text: "Hello.", cache_control: { type: "ephemeral" } }]);
});

test("Claude 5.6 never receives a thinking switch or a forced tool choice it rejects", async () => {
  const entry = getProviderRegistryEntry("anthropic-apikey")!;
  const provider = { ...providerConfigSeed(entry), apiKey: "fixture-only" };
  const tools = [{ type: "function", name: "inspect", parameters: { type: "object", properties: {} } }];
  for (const [modelId, thinking] of [["claude-opus-5-6", undefined], ["claude-sonnet-5-6", undefined], ["claude-sonnet-5-5", { type: "between_tools" }]] as const) {
    const budget = createTranslatorBudget();
    const request = new Request("http://127.0.0.1/v1/responses");
    const adapter = createProviderAdapter(provider, {
      adapter: provider.adapter, providerId: entry.id, ownerId: "fixture-owner", modelId,
      request, budget, maxRequestBytes: 1048576, requestTimeoutMs: 10000, cacheRetention: "none",
    });
    const parsed = parseRequest({ model: modelId, input: "hello", stream: false, reasoning: { effort: "none" }, tools, tool_choice: "required" }, { preserveCallerContext: true });
    const body = JSON.parse((await adapter.buildRequest(parsed, { headers: request.headers, providerName: entry.id, translatorBudget: budget })).body);
    expect(body.thinking).toEqual(thinking);
    expect(body.tool_choice).toEqual({ type: "auto" });
    budget.dispose();
  }
});
