import type { OctopusChatgptLimit, OctopusChatgptUsage, OctopusIndividualLimit } from "../electron";
import type { Translate } from "../i18n/I18nProvider";

export function accountIndividualUsage({ limit, used, unit = "credit" }: OctopusIndividualLimit, t: Translate): string {
  const amount = limit === "unlimited" ? used : t("account.usage.individualUsageAmount", { limit, used });
  return t("account.usage.individualUsage", {
    amount,
    unit: unit === "usd" ? "USD" : t("account.usage.individualUsageCredits"),
  });
}

export type AccountUsageWindow = {
  key: string;
  label: string;
  compactLabel: string;
  durationMins: number | null;
  reported: boolean;
  remaining: number | null;
  resetsAt: number | null;
};
export type AccountUsageGroup = { key: string; label: string; limit: OctopusChatgptLimit; windows: AccountUsageWindow[] };

export function accountUsageGroups(usage: OctopusChatgptUsage, t: Translate): AccountUsageGroup[] {
  const entries: Array<[string, OctopusChatgptLimit]> = usage.rateLimitsByLimitId === null
    ? [[usage.rateLimits.limitId ?? "account", usage.rateLimits]]
    : Object.entries(usage.rateLimitsByLimitId);
  return entries.map(([key, limit]) => ({
    key, limit, label: limit.limitName || limit.limitId || t("account.usage.accountUsage"),
    windows: (["primary", "secondary"] as const).map((slot) => {
      const window = limit[slot];
      const duration = window?.windowDurationMins ?? null;
      const label = duration === 300 ? t("account.usage.fiveHour") : duration === 10_080 ? t("account.usage.weekly")
        : duration === 1440 ? t("account.usage.daily") : t("account.usage.usageLimit");
      const compactLabel = duration === 300 ? t("account.usage.compactFiveHour") : duration === 10_080 ? t("account.usage.compactWeekly")
        : duration === 1440 ? t("account.usage.compactDaily") : duration && duration > 0 ? t("account.usage.compactMinutes", { count: duration }) : t("account.usage.compactUsage");
      return { key: slot, label, compactLabel, durationMins: duration, reported: window != null,
        remaining: window && Number.isFinite(window.usedPercent) ? Math.max(0, Math.min(100, 100 - window.usedPercent)) : null,
        resetsAt: window?.resetsAt != null && Number.isFinite(window.resetsAt) ? window.resetsAt : null };
    }),
  }));
}

export function accountResetTime(resetsAt: number | null, durationMins: number | null = null, t: Translate, nowMs = Date.now()): string {
  if (resetsAt === null) return t("account.usage.resetUnavailable");
  const date = new Date(resetsAt * 1000);
  if (Number.isNaN(date.getTime())) return t("account.usage.resetUnavailable");
  const seconds = Math.floor((date.getTime() - nowMs) / 1000);
  const time = durationMins === 10_080
    ? new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date)
    : seconds <= 0 ? new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(0, "second")
      : seconds < 86_400 ? new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format(date)
        : new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(date);
  return t("account.usage.resets", { time });
}

const PLAN_NAMES: Record<string, string> = {
  free: "Free", go: "Go", plus: "Plus", pro: "Pro", prolite: "Pro Lite", promax: "Pro (Max)", team: "Team",
  self_serve_business_prolite: "Self Serve Business ProLite", self_serve_business_usage_based: "Self Serve Business Usage Based",
  business: "Business", ent26: "Enterprise", enterprise_cbp_automation: "Enterprise (Automation)",
  enterprise_cbp_usage_based: "Enterprise CBP Usage Based", enterprise: "Enterprise", hc: "Enterprise",
  edu: "Edu", education: "Edu", edu_plus: "Edu Plus", edu_pro: "Edu Pro", sci: "Academic Researchers", sci_plus: "Academic Researchers Plus",
};

export function accountPlanLabel(plan: string | null | undefined): string {
  const value = plan?.trim();
  if (!value) return "Plan unavailable";
  return PLAN_NAMES[value.toLowerCase()] ?? value.replace(/[_-]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

export function accountRemainingLabel(remaining: number | null, t: Translate, suffix = "left"): string {
  if (remaining === null) return t("settings.account.unavailable");
  const value = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(remaining);
  return t(suffix === "remaining" ? "account.usage.remainingSuffix" : "account.usage.remaining", { value });
}
