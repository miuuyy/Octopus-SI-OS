import { spawn } from "node:child_process";
import { createRegisteredAdapter, effectiveAdapterContract } from "../node_modules/@bitkyc08/opencodex/src/adapters/registry.ts";
import { resolveWireProtocolOverride } from "../node_modules/@bitkyc08/opencodex/src/server/adapter-resolve.ts";
import { resolveOpenCodeGoTransport } from "../node_modules/@bitkyc08/opencodex/src/providers/opencode-go-transport.ts";
import { getOrAllocateRequestSessionLane } from "../node_modules/@bitkyc08/opencodex/src/server/request-log-conversation.ts";
import type { OcxProviderConfig } from "../node_modules/@bitkyc08/opencodex/src/types.ts";
import type { ProviderAdapter } from "../node_modules/@bitkyc08/opencodex/src/adapters/base.ts";
import { providerDestinationResolvedError } from "../node_modules/@bitkyc08/opencodex/src/lib/destination-policy.ts";
import { createAntigravityAcpAdapter, type AntigravityAccountConfig } from "./antigravity-acp.ts";
import { createClaudeCliAdapter } from "./claude-cli.ts";
import { createGrokCliAdapter } from "./grok-cli.ts";
import { wrapCacheRetentionAdapter } from "./cache-retention.ts";
import { wrapGoogleReplayAdapter } from "./google-replay.ts";
import { wrapOpenRouterAdapter } from "./openrouter.ts";
import { wrapReasoningDetailsAdapter } from "./reasoning-details.ts";
import type { TranslatorBudget } from "../node_modules/@bitkyc08/opencodex/src/lib/translator-budget.ts";

type Context = {
  adapter: string;
  providerId: string;
  ownerId: string;
  modelId: string;
  request: Request;
  budget: TranslatorBudget;
  maxRequestBytes: number;
  requestTimeoutMs: number;
  cacheRetention?: "none" | "short" | "long";
  declaredEfforts?: string[];
  aliasedModel?: boolean;
  account?: AntigravityAccountConfig;
};

const cli: Record<string, (provider: OcxProviderConfig, context: Context) => ProviderAdapter> = {
  "claude-cli": (provider, context) => {
    const directory = process.env.TMPDIR;
    if (!directory) throw new Error("CLI private temporary directory is missing");
    return createClaudeCliAdapter(provider, {
      timeoutMs: context.requestTimeoutMs,
      spawn: (command, args, options) => spawn(command, args, {
        ...options, windowsHide: true,
        env: {
          ...options.env,
          ...(process.platform === "win32" ? {
            SystemRoot: process.env.SystemRoot, USERPROFILE: process.env.HOME,
            TEMP: directory, TMP: directory,
          } : {}),
          CLAUDE_CODE_TMPDIR: directory,
        },
      }),
      usageAdmission: async () => ({ state: "unknown", checkedAt: Date.now() }),
      usageRefusal: () => undefined,
    });
  },
  "grok-cli": createGrokCliAdapter,
  "antigravity-acp": (provider, context) => {
    if (!context.account) throw new Error("Antigravity requires its connected account directory");
    return createAntigravityAcpAdapter(provider, context.account, { owner: context.ownerId, thread: context.request.headers.get("thread-id") ?? "",
      directory: process.cwd(), maxRequestBytes: context.maxRequestBytes, idleTimeoutMs: context.requestTimeoutMs });
  },
};
const registered = new Set(["anthropic", "azure", "google", "openai-chat", "openai-responses"]);

export function supportsAdapter(name: string): boolean {
  return Object.hasOwn(cli, name) || registered.has(name);
}

export function isLocalSubprocessAdapter(name: string): boolean {
  return Object.hasOwn(cli, name);
}

export async function validateStartupProviderDestination(
  provider: {
    id: string;
    adapter: string;
    base_url: string;
    allow_private_network: boolean;
    registry_entry?: string;
  },
  resolveDestination: typeof providerDestinationResolvedError = providerDestinationResolvedError,
): Promise<void> {
  if (isLocalSubprocessAdapter(provider.adapter)) return;
  const destinationError = await resolveDestination(
    provider.registry_entry ?? provider.id,
    {
      baseUrl: provider.base_url,
      allowPrivateNetwork: provider.allow_private_network,
      adapter: provider.adapter as OcxProviderConfig["adapter"],
    },
    { allowBenchmarkAddresses: true },
  );
  if (destinationError) throw new Error(`provider ${provider.id} ${destinationError}`);
}

export function createProviderAdapter(provider: OcxProviderConfig, context: Context): ProviderAdapter {
  if (Object.hasOwn(cli, context.adapter)) return cli[context.adapter]!(provider, context);
  const wire = resolveWireProtocolOverride(context.providerId, context.modelId, provider, "responses");
  const transport = resolveOpenCodeGoTransport(wire, getOrAllocateRequestSessionLane(context.request), provider);
  if (!registered.has(transport.adapter)) throw new Error(`Adapter '${transport.adapter}' is not served by the bridge`);
  const adapter = createRegisteredAdapter(transport, {
    cacheRetention: context.cacheRetention,
    providerId: context.providerId,
  });
  if (adapter.runTurn || adapter.localTerminal) {
    throw new Error(`Adapter '${transport.adapter}' requires an explicit execution contract`);
  }
  const wireKind = effectiveAdapterContract(transport.adapter).wire;
  if (wireKind === "google") {
    return wrapGoogleReplayAdapter(adapter, { owner: context.ownerId, model: context.modelId, format: "google-thought-sig-v1" }, context.budget);
  }
  if (wireKind !== "openai-chat") return adapter;
  const shaped = context.providerId === "openrouter"
    ? wrapOpenRouterAdapter(adapter, {
      ownerId: context.ownerId,
      modelId: context.modelId,
      cacheRetention: context.cacheRetention,
      allowsReasoningOff: !context.aliasedModel && context.declaredEfforts?.includes("none") === true,
    }, context.budget)
    : wrapCacheRetentionAdapter(adapter, context.cacheRetention, context.budget);
  return wrapReasoningDetailsAdapter(shaped, { owner: context.ownerId, model: context.modelId, format: "openai-chat-v1" }, context.budget);
}
