import type { AdapterRequest, ProviderAdapter } from "../node_modules/@bitkyc08/opencodex/src/adapters/base.ts";
import type { TranslatorBudget } from "../node_modules/@bitkyc08/opencodex/src/lib/translator-budget.ts";

const CACHE_CONTROL = {
  short: { type: "ephemeral" },
  long: { type: "ephemeral", ttl: "1h" },
} as const;

function marked(request: AdapterRequest, retention: keyof typeof CACHE_CONTROL, budget: TranslatorBudget): AdapterRequest {
  const reservation = budget.reserveTransient(8 * Buffer.byteLength(request.body), { kind: "request_copies" });
  try {
    return { ...request, body: JSON.stringify({ ...JSON.parse(request.body), cache_control: CACHE_CONTROL[retention] }) };
  } finally {
    reservation.release();
  }
}

/** A Chat Completions gateway that declares cache retention receives it as the request's automatic cache breakpoint. */
export function wrapCacheRetentionAdapter(adapter: ProviderAdapter, retention: "none" | "short" | "long" | undefined, budget: TranslatorBudget): ProviderAdapter {
  if (retention === undefined || retention === "none") return adapter;
  return {
    ...adapter,
    async buildRequest(parsed, incoming) {
      return marked(await adapter.buildRequest(parsed, incoming), retention, budget);
    },
  };
}
