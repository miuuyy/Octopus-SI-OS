import type { MessageKey } from "./i18n/catalog";
import type { Translate } from "./i18n/I18nProvider";

/**
 * Display-only Chinese copy for the runtime and projection errors that reach
 * the desktop client. The runtime keeps emitting (and logging, comparing and
 * returning) its original English text; callers pass that raw text through
 * `errorText` only where it is shown to a person, and keep the raw text for
 * tooltips and diagnostics.
 *
 * Matching is ordered: exact messages and a few strict prefixes resolve to an
 * `error.*` catalog message, with variable detail carried by `{detail}` (or
 * `{name}`/`{attempts}`). Anything not modeled returns the original text, so
 * an unfamiliar diagnostic still renders instead of disappearing.
 */

type ErrorParams = Readonly<Record<string, string | number>>;

type ErrorRule = {
  readonly pattern: RegExp;
  readonly key: MessageKey;
  readonly params?: (match: RegExpExecArray) => ErrorParams;
};

/** Electron prefixes rejected IPC calls with this wrapper. */
const REMOTE_METHOD_PREFIX = /^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/;

const ERROR_RULES: readonly ErrorRule[] = [
  // Provider and stream failures (world_provider_codex and its protocol).
  { pattern: /^stream disconnected before completion:\s*([\s\S]+)$/, key: "error.streamDisconnected", params: (match) => ({ detail: match[1] }) },
  { pattern: /^stream disconnected$/, key: "error.streamDisconnectedShort" },
  { pattern: /^Provider quota exhausted$/, key: "error.providerQuota" },
  { pattern: /^Provider rate limit reached$/, key: "error.providerRateLimit" },
  { pattern: /^Provider authentication failed$/, key: "error.providerAuthentication" },
  { pattern: /^Provider is overloaded$/, key: "error.providerOverloaded" },
  { pattern: /^Provider API key spend limit reached$/, key: "error.providerApiKeySpendLimit" },
  { pattern: /^Provider project spend limit reached$/, key: "error.providerProjectSpendLimit" },
  { pattern: /^Provider organization spend limit reached$/, key: "error.providerOrganizationSpendLimit" },
  { pattern: /^Quota exceeded\. Check your plan and billing details\.$/, key: "error.providerQuotaExceeded" },
  { pattern: /^Selected model is at capacity\. Please try a different model\.$/, key: "error.providerModelAtCapacity" },
  { pattern: /^We're currently experiencing high demand, which may cause temporary errors\.$/, key: "error.providerHighDemand" },
  { pattern: /^ChatGPT sign-in is required:\s*([\s\S]+);\s*sign in to ChatGPT in Octopus$/, key: "error.chatgptSignInRequired", params: (match) => ({ detail: match[1] }) },
  { pattern: /^ChatGPT sign-in expired — sign in again in Octopus$/, key: "error.chatgptSignInExpired" },
  { pattern: /^ChatGPT sign-in cannot be used:\s*([\s\S]+)$/, key: "error.chatgptSignInUnavailable", params: (match) => ({ detail: match[1] }) },

  // Provider usage and projection reads composed in the renderer.
  { pattern: /^Provider usage is unavailable\.$/, key: "error.usageUnavailable" },
  { pattern: /^Provider usage is unavailable\.\s+([\s\S]+)$/, key: "error.usageUnavailableDetail", params: (match) => ({ detail: match[1] }) },
  { pattern: /^Provider usage projection unavailable:\s*([\s\S]+)$/, key: "error.usageProjectionUnavailable", params: (match) => ({ detail: match[1] }) },
  { pattern: /^The movement summary is unavailable\.$/, key: "error.movementSummaryUnavailable" },
  { pattern: /^Projection read failed$/, key: "error.projectionReadFailed" },
  { pattern: /^projection read failed:\s*([\s\S]+)$/, key: "error.projectionReadFailedDetail", params: (match) => ({ detail: match[1] }) },
  { pattern: /^The runtime is unavailable\. Your message has not been sent\.$/, key: "error.runtimeUnavailable" },
  { pattern: /^The runtime Home is unavailable\. Messages have not been sent or queued\.$/, key: "error.runtimeHomeUnavailable" },
  { pattern: /^The Octopus runtime is not running, so this task stopped\.$/, key: "error.runtimeNotRunning" },
  { pattern: /^Task rooms are unavailable\.$/, key: "error.taskRoomsUnavailable" },
  { pattern: /^Task rooms are unavailable\.\s+([\s\S]+)$/, key: "error.taskRoomsUnavailableDetail", params: (match) => ({ detail: match[1] }) },
  { pattern: /^no projection reader is available: open the desktop app or the dev server$/, key: "error.noProjectionReader" },
  { pattern: /^(.+) is not declared in the provider registry projection$/, key: "error.providerNotDeclared", params: (match) => ({ name: match[1] }) },
  { pattern: /^Artifact writer unavailable$/, key: "error.artifactWriterUnavailable" },

  // Codex provider terminal turn failures.
  { pattern: /^codex turn failed terminally after 1 attempt \(movement seq (\d+)\):\s*([\s\S]+)$/, key: "error.codexTurnFailedOne", params: (match) => ({ seq: match[1], detail: match[2] }) },
  { pattern: /^codex turn failed terminally after (\d+) attempts \(movement seq (\d+)\):\s*([\s\S]+)$/, key: "error.codexTurnFailedMany", params: (match) => ({ count: Number(match[1]), seq: match[2], detail: match[3] }) },
  { pattern: /^codex turn failed terminally before any transport attempt \(movement seq (\d+)\):\s*([\s\S]+)$/, key: "error.codexTurnFailedNoAttempt", params: (match) => ({ seq: match[1], detail: match[2] }) },
  { pattern: /^Codex emitted more than one terminal error for one native turn$/, key: "error.codexMultipleTerminalErrors" },
  { pattern: /^manual compact emitted more than one terminal error$/, key: "error.codexManualCompactMultipleErrors" },

  // Package registry and descriptor reads.
  { pattern: /^Registry returned a different descriptor file\.$/, key: "error.registryDescriptorMismatch" },
  { pattern: /^The desktop Files bridge is unavailable\.$/, key: "error.desktopFilesBridgeUnavailable" },
  { pattern: /^descriptor not found by hash:\s*([\s\S]+)$/, key: "error.descriptorNotFound", params: (match) => ({ detail: match[1] }) },
  { pattern: /^registry descriptors changed while forming the live snapshot; no stable observation after (\d+) attempts$/, key: "error.registrySnapshotUnstable", params: (match) => ({ attempts: Number(match[1]) }) },
  { pattern: /^unknown interface in runtime catalog:\s*([\s\S]+)$/, key: "error.unknownRuntimeInterface", params: (match) => ({ detail: match[1] }) },

  // Computer-use start and control failures.
  { pattern: /^Computer Use requires the packaged Windows client\.$/, key: "error.computerUseDesktopOnly" },
  { pattern: /^Computer Use requires the current Octopus client document\.$/, key: "error.computerUseCurrentDocument" },
  { pattern: /^Computer Use Settings is unavailable\.$/, key: "error.computerUseSettingsUnavailable" },
  { pattern: /^The Computer Use connection is unavailable\.$/, key: "error.computerUseConnectionUnavailable" },
  { pattern: /^The Computer Use Settings connection is unavailable\.$/, key: "error.computerUseSettingsConnectionUnavailable" },
  { pattern: /^Octopus could not confirm that computer use is on\.$/, key: "error.computerUseNotConfirmedOn" },
  { pattern: /^Octopus could not confirm that computer control stopped\. Try Stop again\.$/, key: "error.computerUseStopUnconfirmed" },
  { pattern: /^Octopus could not confirm that the saved permissions were removed\.$/, key: "error.computerUsePermissionsUnconfirmed" },
  { pattern: /^The desktop host did not confirm Computer Use was disabled$/, key: "error.computerUseHostNotDisabled" },
  { pattern: /^Use Windows Computer Use controls for the selected application window\.$/, key: "error.computerUseWindowsControls" },
  { pattern: /^Unknown connection method\.$/, key: "error.unknownConnectionMethod" },
  { pattern: /^The selected Home changed during the connection\. Try again\.$/, key: "error.connectionHomeChanged" },
  { pattern: /^This application does not offer a sign-in method choice\.$/, key: "error.connectionSignInChoiceUnavailable" },
  { pattern: /^Connection settings changed during sign-in\. Check the saved settings and try again\.$/, key: "error.connectionSettingsChanged" },
];

function translateDetail(detail: string, t: Translate, depth: number): string {
  if (!detail || depth > 3) return detail;
  const trimmed = detail.trim();
  if (!trimmed) return detail;
  const direct = matchRule(trimmed, t, depth + 1);
  if (direct !== null) return direct;
  const unwrapped = trimmed.replace(REMOTE_METHOD_PREFIX, "");
  if (unwrapped !== trimmed) {
    const inner = matchRule(unwrapped.trim(), t, depth + 1);
    if (inner !== null) return inner;
  }
  return detail;
}

function matchRule(message: string, t: Translate, depth: number): string | null {
  for (const rule of ERROR_RULES) {
    const match = rule.pattern.exec(message);
    if (!match) continue;
    if (!rule.params) return t(rule.key);
    const params: Record<string, string | number> = { ...rule.params(match) };
    if (typeof params.detail === "string") params.detail = translateDetail(params.detail, t, depth);
    return t(rule.key, params);
  }
  return null;
}

/**
 * The display text for a runtime/projection error. A known message resolves
 * through the `error.*` catalog; an unknown message is returned unchanged.
 * A leading Electron IPC wrapper is removed only when the inner message is
 * known, so unknown wrappers keep their full original text.
 */
export function errorText(message: string, t: Translate): string {
  if (!message) return message;
  const trimmed = message.trim();
  if (!trimmed) return message;
  const direct = matchRule(trimmed, t, 0);
  if (direct !== null) return direct;
  const unwrapped = trimmed.replace(REMOTE_METHOD_PREFIX, "");
  if (unwrapped !== trimmed) {
    const inner = matchRule(unwrapped.trim(), t, 0);
    if (inner !== null) return inner;
  }
  return message;
}
