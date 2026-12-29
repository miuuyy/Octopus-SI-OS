import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { Glyph, type GlyphName } from "./IconGlyphs";
import { OcDropdown } from "../design-system/OcDropdown";
import { hasProjectionBridge } from "../projectionClient";
import { useProjectionGeneration } from "../projectionLive";
import { useTranslate } from "../i18n/I18nProvider";
import { errorText } from "../errorText";
import type { MessageKey } from "../i18n/catalog";
import { formatTime } from "../runtimeFormat";
import {
  DAY_MS,
  METRIC_PERIODS,
  loadMetrics,
  parseDateInput,
  toDateInput,
  type MetricEvent,
  type MetricPeriod,
  type MetricRow,
  type MetricSignalId,
  type MetricsModel,
} from "./metricsModel";
import {
  ProjectionResourceFailure,
  ProjectionResourceIssue,
  ProjectionResourceLoading,
  useProjectionResource,
} from "./projectionResource";

const REFRESH_MS = 10_000;
const PANEL_ROWS = 8;
const CHART_HEIGHT = 240;

const SIGNALS: Array<{ id: MetricSignalId; labelKey: MessageKey; glyph: GlyphName }> = [
  { id: "movements", labelKey: "dashboard.metrics.movements", glyph: "worktree" },
  { id: "runs", labelKey: "dashboard.metrics.activeRuns", glyph: "pulse" },
  { id: "tool_calls", labelKey: "dashboard.metrics.toolCalls", glyph: "tool" },
  { id: "marks", labelKey: "dashboard.metrics.marks", glyph: "check" },
  { id: "refusals", labelKey: "dashboard.metrics.refusedDeliveries", glyph: "warning" },
];

function useCalmGeneration(): number {
  const generation = useProjectionGeneration();
  const [calm, setCalm] = useState(generation);
  const latest = useRef(generation);
  latest.current = generation;
  const changed = generation !== calm;
  useEffect(() => {
    if (!changed) return;
    const timer = window.setTimeout(() => setCalm(latest.current), REFRESH_MS);
    return () => window.clearTimeout(timer);
  }, [changed]);
  return calm;
}

export function MetricsView({ query }: { query: string }) {
  const t = useTranslate();
  const [period, setPeriod] = useState<MetricPeriod>("24h");
  const [signal, setSignal] = useState<MetricSignalId>("movements");
  const [customOpen, setCustomOpen] = useState(false);
  const [customRange, setCustomRange] = useState(() => ({
    start: toDateInput(Date.now() - 30 * DAY_MS),
    end: toDateInput(Date.now()),
  }));
  const [appliedCustomRange, setAppliedCustomRange] = useState(customRange);
  const customAnchorRef = useRef<HTMLButtonElement>(null);
  const projectionAvailable = hasProjectionBridge();
  const refreshKey = useCalmGeneration();
  const load = useCallback(
    async () => ({ data: await loadMetrics(period, appliedCustomRange, t) }),
    [appliedCustomRange, period, t],
  );
  const metrics = useProjectionResource<MetricsModel>({ enabled: projectionAvailable, load, resourceKey: "metrics", refreshKey });
  const customValid = customRange.start.length > 0
    && customRange.end.length > 0
    && parseDateInput(customRange.start, false) <= parseDateInput(customRange.end, true);

  if (!projectionAvailable) {
    return (
      <section className="workspace-empty">
        <Glyph name="metrics" size={28} />
        <strong>{t("dashboard.metrics.bridgeTitle")}</strong>
        <span>{t("dashboard.metrics.bridgeDetail")}</span>
      </section>
    );
  }
  const model = metrics.data;
  if (model === null) {
    return metrics.error
      ? <ProjectionResourceFailure detail={errorText(metrics.error, t)} onRetry={metrics.retry} rawDetail={metrics.error} retrying={metrics.phase === "initial-loading"} title={t("dashboard.metrics.unableToLoad")} />
      : <ProjectionResourceLoading label={t("dashboard.metrics.loading")} />;
  }
  const selected = SIGNALS.find((item) => item.id === signal) ?? SIGNALS[0];

  return (
    <section className="observability-view">
      {metrics.error ? (
        <ProjectionResourceIssue detail={errorText(metrics.error, t)} onRetry={metrics.retry} rawDetail={metrics.error} retrying={metrics.phase === "refreshing"} title={t("dashboard.metrics.refreshFailed")} />
      ) : null}
      <div className="observability-commandbar" aria-label={t("dashboard.metrics.timeRangeAria")}>
        <div className="observability-periods">
          {(Object.keys(METRIC_PERIODS) as Array<Exclude<MetricPeriod, "custom">>).map((value) => (
            <button
              aria-pressed={period === value}
              className={period === value ? "is-active" : ""}
              key={value}
              onClick={() => { setPeriod(value); setCustomOpen(false); }}
              type="button"
            >
              {value}
            </button>
          ))}
          <div className="observability-custom-anchor">
            <button
              ref={customAnchorRef}
              aria-expanded={customOpen}
              aria-pressed={period === "custom"}
              className={period === "custom" ? "is-active" : ""}
              onClick={() => setCustomOpen((open) => !open)}
              type="button"
            >
              {t("dashboard.metrics.custom")}
            </button>
            <OcDropdown anchorRef={customAnchorRef} align="end" className="observability-custom-popover" role="dialog" aria-label={t("dashboard.metrics.customRangeAria")} onOpenChange={setCustomOpen} open={customOpen} style={{ position: "fixed", width: 260, minWidth: 0 }} sideOffset={6}>
              <label>
                <span>{t("dashboard.metrics.from")}</span>
                <input type="date" value={customRange.start} onChange={(event) => setCustomRange((current) => ({ ...current, start: event.target.value }))} />
              </label>
              <label>
                <span>{t("dashboard.metrics.to")}</span>
                <input type="date" value={customRange.end} onChange={(event) => setCustomRange((current) => ({ ...current, end: event.target.value }))} />
              </label>
              <button
                disabled={!customValid}
                onClick={() => {
                  setAppliedCustomRange(customRange);
                  setPeriod("custom");
                  setCustomOpen(false);
                }}
                type="button"
              >
                {t("dashboard.metrics.applyRange")}
              </button>
            </OcDropdown>
          </div>
        </div>
      </div>

      <section className="observability-panel observability-overview">
        <div className="observability-signal-strip" role="group" aria-label={t("dashboard.metrics.chartMetric")}>
          {SIGNALS.map((item) => (
            <button
              aria-pressed={item.id === signal}
              className={`observability-signal${item.id === signal ? " is-active" : ""}`}
              key={item.id}
              onClick={() => setSignal(item.id)}
              type="button"
            >
              <span className="observability-signal-label"><Glyph name={item.glyph} size={14} />{t(item.labelKey)}</span>
              <span className="observability-signal-value">
                <strong>{compactCount(model.totals[item.id])}</strong>
                <Change current={model.totals[item.id]} previous={model.previous[item.id]} />
              </span>
            </button>
          ))}
        </div>
        <ActivityChart end={model.end} label={t(selected.labelKey)} note={model.bucketLabel} series={model.series[selected.id]} start={model.start} />
      </section>

      <div className="observability-grid">
        <Panel title={t("dashboard.metrics.busiestRuns")} detail={t("dashboard.metrics.movements")}>
          <BarList empty={t("dashboard.metrics.noRunsInThisRange")} query={query} rows={model.runs} />
        </Panel>
        <Panel title={t("dashboard.metrics.interfaces")} detail={t("dashboard.metrics.artifactsReceived")}>
          <TrendList empty={t("dashboard.metrics.noInterfaceActivityInThisRange")} query={query} rows={model.interfaces} />
        </Panel>
        <Panel title={t("dashboard.metrics.whatMoved")} detail={t("dashboard.metrics.uniqueArtifacts")}>
          <ShareList empty={t("dashboard.metrics.noArtifactsInThisRange")} query={query} rows={model.artifacts} />
        </Panel>
        <Panel title={t("dashboard.metrics.marksAndChecks")} detail={t("dashboard.metrics.outcomes")}>
          <ShareList empty={t("dashboard.metrics.noChecksInThisRange")} query={query} rows={model.checks} />
        </Panel>
      </div>

      <Panel title={t("dashboard.metrics.recentEvents")}>
        <EventTable events={model.events} query={query} />
      </Panel>
    </section>
  );
}

function matching<T>(rows: T[], query: string, text: (row: T) => string): T[] {
  const needle = query.trim().toLowerCase();
  return needle ? rows.filter((row) => text(row).toLowerCase().includes(needle)) : rows;
}

function matchingRows(rows: MetricRow[], query: string): MetricRow[] {
  return matching(rows, query, (row) => `${row.name} ${row.title ?? ""}`).slice(0, PANEL_ROWS);
}

function compactCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  return value >= 10_000 ? `${(value / 1_000).toFixed(1)}K` : value.toLocaleString();
}

function Change({ current, previous }: { current: number; previous: number }) {
  const t = useTranslate();
  if (previous === 0 || current === previous) return null;
  const change = Math.round(((current - previous) / previous) * 100);
  return <em title={t("dashboard.metrics.previousPeriod", { count: previous.toLocaleString() })}>{change > 0 ? "↑" : "↓"} {Math.abs(change)}%</em>;
}

function Panel({ title, detail, children }: { title: string; detail?: string; children: ReactNode }) {
  return (
    <section className="observability-panel">
      <header><h2>{title}</h2>{detail ? <span>{detail}</span> : null}</header>
      {children}
    </section>
  );
}

function Empty({ query, children }: { query: string; children: string }) {
  const t = useTranslate();
  return <div className="observability-empty">{query.trim() ? t("dashboard.metrics.noSearchMatch") : children}</div>;
}

function BarList({ empty, query, rows }: { empty: string; query: string; rows: MetricRow[] }) {
  const shown = matchingRows(rows, query);
  if (!shown.length) return <Empty query={query}>{empty}</Empty>;
  const peak = Math.max(...rows.map((row) => row.count), 1);
  return (
    <ul className="observability-list is-bars">
      {shown.map((row) => (
        <li key={row.key}>
          <span className="observability-row-name" title={row.title}>{row.name}{row.detail ? <em>{row.detail}</em> : null}</span>
          <strong>{compactCount(row.count)}</strong>
          <i className="observability-bar"><b style={{ width: `${(row.count / peak) * 100}%` }} /></i>
        </li>
      ))}
    </ul>
  );
}

function TrendList({ empty, query, rows }: { empty: string; query: string; rows: MetricRow[] }) {
  const shown = matchingRows(rows, query);
  if (!shown.length) return <Empty query={query}>{empty}</Empty>;
  return (
    <ul className="observability-list is-trends">
      {shown.map((row) => (
        <li key={row.key}>
          <span className="observability-row-name" title={row.title}>{row.name}</span>
          <Sparkline series={row.series ?? []} />
          <strong>{compactCount(row.count)}</strong>
        </li>
      ))}
    </ul>
  );
}

function ShareList({ empty, query, rows }: { empty: string; query: string; rows: MetricRow[] }) {
  const shown = matchingRows(rows, query);
  if (!shown.length) return <Empty query={query}>{empty}</Empty>;
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  return (
    <div className="observability-share">
      <Donut rows={rows} total={total} />
      <ul className="observability-list is-share">
        {shown.map((row) => (
          <li key={row.key}>
            <i className={`observability-dot is-${shareTone(rows.indexOf(row))}`} />
            <span className="observability-row-name" title={row.title}>{row.name}</span>
            <strong>{compactCount(row.count)}</strong>
            <em>{formatShare(row.count / total)}</em>
          </li>
        ))}
      </ul>
    </div>
  );
}

function shareTone(index: number): string {
  return index < 5 ? String(index) : "rest";
}

function formatShare(ratio: number): string {
  return ratio > 0 && ratio < 0.01 ? "<1%" : `${Math.round(ratio * 100)}%`;
}

function Donut({ rows, total }: { rows: MetricRow[]; total: number }) {
  const radius = 36;
  const circumference = 2 * Math.PI * radius;
  const visible = rows.slice(0, 5);
  let offset = 0;
  return (
    <svg className="observability-donut" viewBox="0 0 96 96" aria-hidden="true">
      <circle className="observability-donut-track" cx="48" cy="48" r={radius} />
      {visible.map((row, index) => {
        const length = (row.count / total) * circumference;
        const start = offset;
        offset += length;
        return (
          <circle
            className={`observability-donut-segment is-${index}`}
            cx="48"
            cy="48"
            key={row.key}
            r={radius}
            strokeDasharray={`${Math.max(0, length - 2)} ${circumference}`}
            strokeDashoffset={-start}
            transform="rotate(-90 48 48)"
          />
        );
      })}
      <text x="48" y="53">{compactCount(total)}</text>
    </svg>
  );
}

function Sparkline({ series }: { series: number[] }) {
  const width = 94;
  const height = 22;
  const peak = Math.max(...series, 1);
  const path = linePath(series.map((value, index) => ({
    x: (index / Math.max(series.length - 1, 1)) * width,
    y: height - 2 - (value / peak) * (height - 4),
  })));
  return (
    <svg className="observability-sparkline" preserveAspectRatio="none" viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
      <path className="observability-sparkline-baseline" d={`M 0 ${height - 2} L ${width} ${height - 2}`} />
      {path ? <path className="observability-sparkline-line" d={path} /> : null}
    </svg>
  );
}

function ActivityChart({ end, label, note, series, start }: { end: number; label: string; note: string; series: number[]; start: number }) {
  const t = useTranslate();
  const chartRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(820);
  const [hovered, setHovered] = useState<number | null>(null);
  useEffect(() => {
    const element = chartRef.current;
    if (!element) return;
    const apply = (value: number) => setWidth(Math.max(180, Math.round(value)));
    apply(element.getBoundingClientRect().width);
    const observer = new ResizeObserver(([entry]) => entry && apply(entry.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const inset = { top: 16, right: 16, bottom: 28, left: 46 };
  const plotWidth = width - inset.left - inset.right;
  const plotHeight = CHART_HEIGHT - inset.top - inset.bottom;
  const peak = axisPeak(Math.max(...series, 0));
  const bucketWidth = (end - start) / Math.max(series.length, 1);
  const points = useMemo(() => series.map((count, index) => ({
    count,
    at: start + index * bucketWidth,
    x: inset.left + (index / Math.max(series.length - 1, 1)) * plotWidth,
    y: inset.top + plotHeight - (count / peak) * plotHeight,
  })), [bucketWidth, peak, plotHeight, plotWidth, series, start]);
  const base = inset.top + plotHeight;
  const line = linePath(points);
  const area = points.length ? `${line} L ${points[points.length - 1].x} ${base} L ${points[0].x} ${base} Z` : "";
  const labelIndexes = Array.from(new Set([0, .2, .4, .6, .8, 1].map((ratio) => Math.round((points.length - 1) * ratio))));
  const point = hovered === null ? undefined : points[hovered];
  const hover = (event: PointerEvent<HTMLDivElement>) => {
    const x = event.clientX - event.currentTarget.getBoundingClientRect().left - inset.left;
    setHovered(Math.min(points.length - 1, Math.max(0, Math.round((x / plotWidth) * (points.length - 1)))));
  };
  return (
    <div aria-label={t("dashboard.metrics.chartAria", { label, note: note.toLowerCase() })} className="observability-chart" onPointerLeave={() => setHovered(null)} onPointerMove={hover} ref={chartRef} role="img">
      <svg height={CHART_HEIGHT} viewBox={`0 0 ${width} ${CHART_HEIGHT}`} width={width}>
        <defs>
          <pattern height="7" id="observability-chart-dots" patternUnits="userSpaceOnUse" width="7">
            <circle className="observability-chart-area-dot" cx="1.6" cy="1.6" r="1.05" />
          </pattern>
        </defs>
        {[0, 1, 2, 3, 4].map((step) => {
          const y = inset.top + (step / 4) * plotHeight;
          return (
            <g className="observability-chart-gridline" key={step}>
              <line x1={inset.left} x2={width - inset.right} y1={y} y2={y} />
              <text x={inset.left - 10} y={y + 3}>{compactCount(peak * (1 - step / 4))}</text>
            </g>
          );
        })}
        {area ? <path className="observability-chart-area" d={area} /> : null}
        {line ? <path className="observability-chart-line" d={line} /> : null}
        {labelIndexes.map((index, position) => points[index] ? (
          <text className="observability-chart-date" key={index} textAnchor={position === 0 ? "start" : position === labelIndexes.length - 1 ? "end" : "middle"} x={points[index].x} y={CHART_HEIGHT - 8}>
            {bucketTime(points[index].at, bucketWidth, end - start)}
          </text>
        ) : null)}
        {point ? (
          <g>
            <line className="observability-chart-cursor" x1={point.x} x2={point.x} y1={inset.top} y2={base} />
            <circle className="observability-chart-point" cx={point.x} cy={point.y} r="3.5" />
          </g>
        ) : null}
      </svg>
      {point ? (
        <div className={`observability-chart-tip${point.x > width / 2 ? " is-left" : ""}`} style={{ left: point.x }}>
          <strong>{point.count.toLocaleString()}</strong>
          <span>{bucketTime(point.at, bucketWidth, DAY_MS * 2)}</span>
        </div>
      ) : null}
    </div>
  );
}

function axisPeak(value: number): number {
  if (value <= 4) return 4;
  const scale = 10 ** Math.floor(Math.log10(value));
  const step = [1, 2, 4, 6, 8, 10].find((candidate) => candidate * scale >= value && (candidate * scale) % 4 === 0);
  return step ? step * scale : Math.ceil(value / 4) * 4;
}

function bucketTime(timestamp: number, bucketWidth: number, span: number): string {
  const date = new Date(timestamp);
  const day = date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  if (bucketWidth >= DAY_MS) return day;
  const time = date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return span > DAY_MS ? `${day}, ${time}` : time;
}

function linePath(points: Array<{ x: number; y: number }>): string {
  return points.map((point, index) => `${index ? "L" : "M"} ${point.x.toFixed(2)} ${point.y.toFixed(2)}`).join(" ");
}

function EventTable({ events, query }: { events: MetricEvent[]; query: string }) {
  const t = useTranslate();
  const shown = matching(events, query, (event) => `${event.label} ${event.action} ${event.route} ${event.run}`).slice(0, 30);
  if (!shown.length) return <Empty query={query}>{t("dashboard.metrics.noEventsInThisRange")}</Empty>;
  return (
    <ul className="observability-list is-events">
      {shown.map((event) => (
        <li key={event.key}>
          <time>{formatTime(event.timestamp)}</time>
          <i className={`observability-dot is-${event.tone}`} />
          <span className="observability-row-name">{event.label}<em>{event.action}</em></span>
          <span title={event.route}>{event.route}</span>
          <span title={event.run}>{event.run}</span>
        </li>
      ))}
    </ul>
  );
}
