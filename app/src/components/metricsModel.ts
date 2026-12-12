import { readProjection } from "../projectionClient";
import { loadChatRuns } from "../chatRuns";
import type { Translate } from "../i18n/I18nProvider";
import type { MessageKey } from "../i18n/catalog";

export type MetricPeriod = "1h" | "6h" | "24h" | "7d" | "30d" | "90d" | "custom";
export type MetricRange = { start: string; end: string };
export type MetricSignalId = "movements" | "runs" | "tool_calls" | "marks" | "refusals";
export type MetricRow = { key: string; name: string; count: number; detail?: string; series?: number[]; title?: string };
export type MetricEvent = { key: number; timestamp: number; label: string; action: string; route: string; run: string; tone: "green" | "purple" | "amber" | "red" };

type SummaryCounts = Record<MetricSignalId, number>;
type MovementSummary = {
  start_unix_ms: number;
  end_unix_ms: number;
  totals: SummaryCounts;
  previous: SummaryCounts;
  series: Record<MetricSignalId, number[]>;
  runs: Array<{ id: string; count: number; last_unix_ms: number; tool_calls: number }>;
  interfaces: Array<{ id: string; count: number; series: number[] }>;
  artifacts: Array<{ id: string; count: number }>;
  outcomes: Array<{ kind: string; id: string; count: number }>;
  events: Array<{
    seq: number; recorded_at_unix_ms: number; kind: string; mark: string | null; artifact_label: string | null;
    from_id: string; to_id: string; runtime_run: string | null;
  }>;
};

export type MetricsModel = Pick<MovementSummary, "totals" | "previous" | "series"> & {
  start: number;
  end: number;
  bucketLabel: string;
  runs: MetricRow[];
  interfaces: MetricRow[];
  artifacts: MetricRow[];
  checks: MetricRow[];
  events: MetricEvent[];
};

const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

export const METRIC_PERIODS: Record<Exclude<MetricPeriod, "custom">, { buckets: number; width: number; bucketLabelKey: MessageKey }> = {
  "1h": { buckets: 30, width: 120_000, bucketLabelKey: "dashboard.metrics.bucketEvery2Minutes" },
  "6h": { buckets: 36, width: 600_000, bucketLabelKey: "dashboard.metrics.bucketEvery10Minutes" },
  "24h": { buckets: 48, width: HOUR_MS / 2, bucketLabelKey: "dashboard.metrics.bucketEvery30Minutes" },
  "7d": { buckets: 42, width: 4 * HOUR_MS, bucketLabelKey: "dashboard.metrics.bucketEvery4Hours" },
  "30d": { buckets: 30, width: DAY_MS, bucketLabelKey: "dashboard.metrics.bucketDaily" },
  "90d": { buckets: 90, width: DAY_MS, bucketLabelKey: "dashboard.metrics.bucketDaily" },
};

const SIGNAL_IDS: MetricSignalId[] = ["movements", "runs", "tool_calls", "marks", "refusals"];
const INSTANCE_SUFFIX = /(?:_home)?_[0-9a-f]{24,}|_trigger_world_[a-z0-9_]+$/gu;

export function parseDateInput(value: string, endOfDay: boolean): number {
  const parsed = new Date(`${value}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}`).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

export function toDateInput(timestamp: number): string {
  return new Date(timestamp - new Date(timestamp).getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

function metricWindow(period: MetricPeriod, range: MetricRange, t: Translate) {
  if (period !== "custom") {
    const { buckets, width, bucketLabelKey } = METRIC_PERIODS[period];
    const offset = new Date().getTimezoneOffset() * 60_000;
    const end = Math.ceil((Date.now() + 1 - offset) / width) * width + offset;
    return { start: end - buckets * width, end, buckets, bucketLabel: t(bucketLabelKey) };
  }
  const start = parseDateInput(range.start, false);
  const end = parseDateInput(range.end, true) + 1;
  const days = Math.max(1, Math.round((end - start) / DAY_MS));
  if (days <= 2) return { start, end, buckets: days * 24, bucketLabel: t("dashboard.metrics.bucketHourly") };
  if (days <= 90) return { start, end, buckets: days, bucketLabel: t("dashboard.metrics.bucketDaily") };
  return { start, end, buckets: 90, bucketLabel: t("dashboard.metrics.bucketEveryDays", { days: Math.round(days / 9) / 10 }) };
}

export async function loadMetrics(period: MetricPeriod, range: MetricRange, t: Translate): Promise<MetricsModel> {
  const { start, end, buckets, bucketLabel } = metricWindow(period, range, t);
  const [response, chats] = await Promise.all([
    readProjection<{ summary?: MovementSummary }>("projection.movements.list", {
      summary: { start_unix_ms: start, end_unix_ms: end, buckets },
    }),
    loadChatRuns().catch(() => []),
  ]);
  const summary = response.summary;
  if (!summary || SIGNAL_IDS.some((id) => !Array.isArray(summary.series?.[id]))) throw new Error("The movement summary is unavailable.");
  const runName = runNames(chats);
  return {
    start: summary.start_unix_ms,
    end: summary.end_unix_ms,
    bucketLabel,
    totals: summary.totals,
    previous: summary.previous,
    series: summary.series,
    runs: grouped(summary.runs, (row) => runName(row.id)).map(({ rows, ...row }) => {
      const calls = rows.reduce((sum, item) => sum + item.tool_calls, 0);
      return { ...row, detail: calls ? t(calls === 1 ? "dashboard.metrics.toolCallCount_one" : "dashboard.metrics.toolCallCount_other", { count: calls }) : "" };
    }),
    interfaces: grouped(summary.interfaces, (row) => readableId(row.id)).map(({ rows, ...row }) => ({
      ...row,
      series: rows[0].series.map((_, index) => rows.reduce((sum, item) => sum + item.series[index], 0)),
    })),
    artifacts: grouped(summary.artifacts, (row) => artifactLabel(row.id)).map(({ rows: _, ...row }) => row),
    checks: grouped(summary.outcomes, (row) => checkName(row.kind, artifactLabel(row.id), t)).map(({ rows: _, ...row }) => row),
    events: summary.events.map((row) => ({
      key: row.seq,
      timestamp: row.recorded_at_unix_ms,
      label: row.mark ? row.mark : artifactLabel(row.artifact_label ?? "") || t("dashboard.metrics.artifactFallback"),
      action: eventAction(row.kind, t),
      route: row.from_id === row.to_id ? readableId(row.to_id) : `${readableId(row.from_id)} → ${readableId(row.to_id)}`,
      run: row.runtime_run ? runName(row.runtime_run) : "",
      tone: row.kind === "MarkOutcomeAdmitted" ? "purple" : row.kind === "DeliveryRefused" ? "red" : row.kind === "VerificationFailed" ? "amber" : "green",
    })),
  };
}

function grouped<T extends { id: string; count: number }>(rows: T[], name: (row: T) => string) {
  const groups = new Map<string, { key: string; name: string; count: number; title: string; rows: T[] }>();
  for (const row of rows) {
    const label = name(row);
    const group = groups.get(label);
    if (group) {
      group.count += row.count;
      group.rows.push(row);
    } else groups.set(label, { key: label, name: label, count: row.count, title: row.id, rows: [row] });
  }
  return [...groups.values()].sort((left, right) => right.count - left.count || left.name.localeCompare(right.name));
}

function words(value: string): string {
  const text = value.replace(/_+/gu, " ").trim();
  return text ? text[0].toUpperCase() + text.slice(1) : text;
}

function readableId(id: string): string {
  return words(id.replace(INSTANCE_SUFFIX, "").replace(/^(?:system|world)_/u, "")) || id;
}

function artifactLabel(label: string): string {
  return label.replace(/__[a-z0-9_]+(?=\.|$)/gu, "");
}

function runNames(chats: Array<{ runId: string; title: string }>) {
  const known = chats.filter((chat) => chat.runId).sort((left, right) => right.runId.length - left.runId.length);
  return (id: string) => {
    const chat = known.find((row) => id === row.runId || id.startsWith(`${row.runId}_`));
    if (!chat) return words(id.replace(INSTANCE_SUFFIX, "").replace(/^run_/u, "")) || id;
    const part = words(id.slice(chat.runId.length));
    return part ? `${chat.title} · ${part}` : chat.title;
  };
}

function checkName(kind: string, label: string, t: Translate): string {
  if (kind === "DeliveryRefused") return t("dashboard.metrics.checkDeliveryRefused", { label });
  return kind === "VerificationFailed" ? t("dashboard.metrics.checkNotMet", { label }) : label;
}

function eventAction(kind: string, t: Translate): string {
  if (kind === "InterfaceArrival") return t("dashboard.metrics.actionArrived");
  if (kind === "InterfaceOutbound") return t("dashboard.metrics.actionSent");
  if (kind === "ArtifactMoved") return t("dashboard.metrics.actionMoved");
  if (kind === "MarkOutcomeAdmitted") return t("dashboard.metrics.actionMarkAdmitted");
  if (kind === "VerificationFailed") return t("dashboard.metrics.actionCheckNotMet");
  return kind === "DeliveryRefused" ? t("dashboard.metrics.actionDeliveryRefused") : words(kind.replace(/(?<=[a-z])(?=[A-Z])/gu, "_").toLowerCase());
}
