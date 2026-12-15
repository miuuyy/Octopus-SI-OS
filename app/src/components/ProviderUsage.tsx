import type { OctopusProviderRateLimits, OctopusProviderRateLimitWindow } from "../electron";
import { useTranslate, type Translate } from "../i18n/I18nProvider";

export function ProviderUsage({ rateLimits }: { rateLimits: OctopusProviderRateLimits }) {
  const t = useTranslate();
  const rows = providerUsageRows(rateLimits, t);
  const observed = rateLimits.observedAtMs ? new Date(rateLimits.observedAtMs).toLocaleString() : "";
  return (
    <div className="mx-[var(--padding-row-x)] mt-1 border-t border-token-border/70 pt-2 pb-1" title={observed ? t("usage.providerUsage.observed", { time: observed }) : undefined}>
      <div className="mb-1.5 flex items-center justify-between gap-2 text-xs text-token-text-tertiary">
        <span>{rateLimits.limitName || rateLimits.planType || t("usage.providerUsage.title")}</span>
        {rateLimits.reachedType ? <span className="text-token-error-foreground">{t("usage.providerUsage.limitReached")}</span> : null}
      </div>
      <div className="flex flex-col gap-2">
        {rows.map((row) => (
          <div className="flex min-w-0 flex-col gap-1" key={row.key}>
            <div className="flex min-w-0 items-center justify-between gap-2 text-xs">
              <span className="truncate text-token-text-secondary">{row.label}</span>
              <span className="shrink-0 tabular-nums text-token-text-tertiary">{t("usage.providerUsage.percentLeft", { percent: row.remaining })}</span>
            </div>
            <div className="flex items-center gap-2">
              <progress
                aria-label={t("usage.providerUsage.remaining", { label: row.label })}
                className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full [&::-moz-progress-bar]:bg-token-foreground [&::-ms-fill]:bg-token-foreground [&::-webkit-progress-bar]:bg-token-foreground/10 [&::-webkit-progress-value]:bg-token-foreground"
                max={100}
                value={row.remaining}
              />
              {row.reset ? <span className="shrink-0 text-[11px] text-token-input-placeholder-foreground">{row.reset}</span> : null}
            </div>
          </div>
        ))}
        {rateLimits.credits ? (
          <div className="flex items-center justify-between gap-2 text-xs text-token-text-secondary">
            <span>{t("usage.providerUsage.credits")}</span>
            <span className="tabular-nums text-token-text-tertiary">
              {rateLimits.credits.unlimited ? t("usage.providerUsage.unlimited") : rateLimits.credits.balance ?? (rateLimits.credits.hasCredits ? t("usage.providerUsage.available") : t("usage.providerUsage.none"))}
            </span>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function providerUsageRows(rateLimits: OctopusProviderRateLimits, t: Translate): Array<{ key: string; label: string; remaining: number; reset: string }> {
  const windows: Array<[string, OctopusProviderRateLimitWindow | null]> = [
    ["primary", rateLimits.primary],
    ["secondary", rateLimits.secondary],
  ];
  return windows.flatMap(([key, window]) => {
    if (!window) return [];
    return [{
      key,
      label: rateLimitWindowLabel(window, t),
      remaining: Math.max(0, Math.min(100, Math.round(100 - window.usedPercent))),
      reset: rateLimitResetLabel(window.resetsAt, t),
    }];
  });
}

function rateLimitWindowLabel(window: OctopusProviderRateLimitWindow, t: Translate): string {
  const minutes = window.windowDurationMins ?? 0;
  if (minutes >= 9_500 && minutes <= 10_600) return t("usage.providerUsage.weeklyLimit");
  if (minutes >= 285 && minutes <= 315) return t("usage.providerUsage.fiveHourLimit");
  if (minutes >= 1_360 && minutes <= 1_520) return t("usage.providerUsage.dailyLimit");
  if (minutes >= 40_000 && minutes <= 46_000) return t("usage.providerUsage.monthlyLimit");
  return minutes > 0 ? t("usage.providerUsage.durationLimit", { duration: formatDurationMinutes(minutes) }) : t("usage.providerUsage.usageLimit");
}

function formatDurationMinutes(minutes: number): string {
  if (minutes % 1_440 === 0) return `${minutes / 1_440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

function rateLimitResetLabel(value: number | null, t: Translate): string {
  if (!value) return "";
  const milliseconds = value < 10_000_000_000 ? value * 1_000 : value;
  const date = new Date(milliseconds);
  if (!Number.isFinite(date.getTime())) return "";
  return t("usage.providerUsage.resets", { time: date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) });
}
