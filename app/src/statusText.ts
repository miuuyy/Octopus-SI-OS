import type { MessageKey } from "./i18n/catalog";
import type { Translate } from "./i18n/I18nProvider";

/**
 * Display-only names for the status tokens the client projects and shows as
 * words. The map is keyed by the token exactly as the projections spell it,
 * and every entry points at a `status.*` catalog message.
 *
 * This module is presentation only: it never decides a comparison, a filter,
 * a tone or a `data-*` value. Callers keep the raw token for all of that and
 * pass the token through `statusText` only where a word reaches the user.
 */
export const STATUS_TEXT: Record<string, MessageKey> = {
  projected: "status.projected",
  active: "status.active",
  idle: "status.idle",
  settled: "status.settled",
  done: "status.done",
  completed: "status.completed",
  blocked: "status.blocked",
  stale: "status.stale",
  offline: "status.offline",
  unknown: "status.unknown",
  open: "status.open",
  closed: "status.closed",
  disconnected: "status.disconnected",
  made: "status.made",
  declared: "status.declared",
  verified: "status.verified",
  failed: "status.failed",
  cancelled: "status.cancelled",
  canceled: "status.cancelled",
  timeout: "status.timeout",
  timed_out: "status.timedOut",
  pending: "status.pending",
  running: "status.running",
  success: "status.success",
  ready: "status.ready",
  queued: "status.queued",
  archived: "status.archived",
  draft: "status.draft",
  installed: "status.installed",
  installed_and_enabled: "status.installedAndEnabled",
  missing: "status.missing",
  invalid: "status.invalid",
  repaired: "status.repaired",
  partial: "status.partial",
  available: "status.available",
  unavailable: "status.unavailable",
};

/**
 * Separator-insensitive index so `timed_out`, `timed out` and `Timed-Out` all
 * resolve to the same message while the map itself keeps readable tokens.
 */
function tokenKey(token: string): string {
  return token.trim().toLowerCase().replace(/[\s_-]+/g, "");
}

const STATUS_TEXT_BY_TOKEN = new Map<string, MessageKey>(
  Object.entries(STATUS_TEXT).map(([token, key]) => [tokenKey(token), key]),
);

/** The previous humanized fallback: `installed_and_enabled` -> `Installed and enabled`. */
function humanizeToken(token: string): string {
  const words = token.trim().replace(/[_-]+/g, " ").trim();
  return words ? `${words[0].toUpperCase()}${words.slice(1)}` : "";
}

/**
 * The user-facing word for a projected status token.
 *
 * A known token resolves through the catalog. An unknown token keeps the old
 * humanized form so an unmodeled status still renders instead of vanishing.
 * An empty token keeps its historical meaning of an unrealized projection.
 */
export function statusText(token: string, t: Translate): string {
  const trimmed = token.trim();
  if (!trimmed) return t("status.projected");
  const key = STATUS_TEXT_BY_TOKEN.get(tokenKey(trimmed));
  return key ? t(key) : humanizeToken(trimmed);
}
