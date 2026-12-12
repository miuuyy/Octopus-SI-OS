import { useEffect, useMemo, useState } from "react";
import type { AdmittedClientSurfaceDocument } from "../client-surfaces/types";
import { inspectorTabs } from "../data/topology";
import type { MessageKey } from "../i18n/catalog";
import { useTranslate, type Translate } from "../i18n/I18nProvider";
import { statusText } from "../statusText";
import type {
  DetailRow,
  EnvironmentNode,
  EventLogRow,
  InterfaceSummary,
  RunProjection,
  SelectionRef,
  StatRow,
  TopologySnapshot,
  WorkerEnvironmentProjection,
} from "../data/topology";
import { Glyph } from "./IconGlyphs";
import { OctopusLoadingState } from "./OctopusLoadingLogo";
import { JsonPanel } from "./JsonPanel";
import { WorkerEnvironmentPreview } from "./worker-environment/WorkerEnvironmentPreview";
import { defaultWorkerEnvironmentPaneTarget, dispatchOpenWorkerEnvironmentPane } from "./worker-environment/workerEnvironmentPane";

type Props = {
  snapshot: TopologySnapshot;
  selection: SelectionRef | null;
  onSelect: (selection: SelectionRef | null) => void;
  onClose?: () => void;
  surfaces?: AdmittedClientSurfaceDocument[];
};

type InspectorTab = (typeof inspectorTabs)[number];

const inspectorTabKeys: Record<InspectorTab, MessageKey> = {
  Overview: "inspector.tab.overview",
  Runs: "inspector.tab.runs",
  Environments: "inspector.tab.environments",
  Interfaces: "inspector.tab.interfaces",
  Policy: "inspector.tab.policy",
  "Event Log": "inspector.tab.eventLog",
};

type ResolvedSelection =
  | { kind: "environment"; environment: EnvironmentNode }
  | { kind: "run"; environment: EnvironmentNode; run: RunProjection }
  | { kind: "interface"; summary: InterfaceSummary };

export function Inspector({ snapshot, selection, onSelect, onClose, surfaces = [] }: Props) {
  const t = useTranslate();
  const [activeTab, setActiveTab] = useState<InspectorTab>("Overview");
  const resolved = useMemo(() => resolveSelection(snapshot, selection), [snapshot, selection]);

  useEffect(() => {
    setActiveTab("Overview");
  }, [selection?.kind, selection?.id]);

  return (
    <aside className="inspector">
      {resolved ? (
        <>
          <InspectorHead resolved={resolved} onClose={onClose ?? (() => onSelect(null))} />

          {resolved.kind === "interface" ? (
            <InterfaceOverview summary={resolved.summary} snapshot={snapshot} onSelect={onSelect} />
          ) : (
          <>
          <div className="inspector-tabs">
            {inspectorTabs.map((tab) => (
              <button
                className={tab === activeTab ? "is-active" : ""}
                type="button"
                aria-pressed={tab === activeTab}
                onClick={() => setActiveTab(tab)}
                key={tab}
              >
                {t(inspectorTabKeys[tab])}
              </button>
            ))}
          </div>

          <InspectorPanel resolved={resolved} activeTab={activeTab} snapshot={snapshot} onSelect={onSelect} surfaces={surfaces} />
          </>
          )}
        </>
      ) : snapshot.projection.mode === "connecting" ? (
        <OctopusLoadingState className="surface-content-loading-state" label={t("inspector.loadingTopology")} />
      ) : (
        <EmptyInspector projectionLabel={snapshot.projection.label} projectionDetail={snapshot.projection.detail} />
      )}
    </aside>
  );
}

function InspectorHead({ resolved, onClose }: { resolved: ResolvedSelection; onClose: () => void }) {
  const t = useTranslate();
  const title = resolved.kind === "environment"
    ? resolved.environment.name
    : resolved.kind === "interface"
      ? resolved.summary.id
      : resolved.run.worker;
  const subtitle = resolved.kind === "environment"
    ? statusText(resolved.environment.status, t)
    : resolved.kind === "interface"
      ? t("inspector.head.interfaceSubtitle", { type: resolved.summary.type })
      : t("inspector.head.runSubtitle", {
        status: statusText(resolved.run.status, t),
        environment: resolved.environment.name,
      });
  const accent = resolved.kind === "environment"
    ? resolved.environment.accent
    : resolved.kind === "interface"
      ? "blue"
      : statusAccent(resolved.run.statusLabel);
  return (
    <header className="inspector-head">
      <div className="inspector-id">
        <span className="inspector-cube"><Glyph name={resolved.kind === "environment" ? "ee" : resolved.kind === "interface" ? "interfaces" : "dashboard"} size={17} /></span>
        <span>
          <strong>{title}</strong>
          <small><i className={`status-dot ${accent}`} />{subtitle}</small>
        </span>
      </div>
      <div className="inspector-actions">
        <button className="chat-rail-icon" type="button" onClick={onClose} aria-label={t("inspector.head.resetSelection")} title={t("inspector.head.resetSelection")}>
          <Glyph name="close" size={14} />
        </button>
      </div>
    </header>
  );
}

function InspectorPanel({
  resolved,
  activeTab,
  snapshot,
  onSelect,
  surfaces,
}: {
  resolved: Exclude<ResolvedSelection, { kind: "interface" }>;
  activeTab: InspectorTab;
  snapshot: TopologySnapshot;
  onSelect: (selection: SelectionRef) => void;
  surfaces: AdmittedClientSurfaceDocument[];
}) {
  const t = useTranslate();
  if (activeTab === "Runs") {
    return resolved.kind === "environment"
      ? <EnvironmentRuns environment={resolved.environment} onSelect={onSelect} />
      : <RunCheckpoints run={resolved.run} />;
  }

  if (activeTab === "Environments") {
    return (
      <WorkerEnvironmentsPanel
        projections={resolved.kind === "environment" ? resolved.environment.workerEnvironments : resolved.run.workerEnvironments}
        surfaces={surfaces}
      />
    );
  }

  if (activeTab === "Interfaces") {
    return resolved.kind === "environment"
      ? <InterfacesPanel rows={resolved.environment.interfaces} bindings={resolved.environment.bindings} artifacts={resolved.environment.artifacts} onSelect={onSelect} />
      : <InterfacesPanel rows={resolved.run.interfaces} bindings={resolved.run.bindings} artifacts={resolved.run.artifacts} onSelect={onSelect} />;
  }

  if (activeTab === "Policy") {
    return (
      <PanelScroll>
        <JsonBlock title={t("inspector.json.policy")} data={resolved.kind === "environment" ? resolved.environment.policyJson : resolved.run.policyJson} />
      </PanelScroll>
    );
  }

  if (activeTab === "Event Log") {
    return resolved.kind === "environment"
      ? <EventLogPanel events={resolved.environment.eventLog} marks={resolved.environment.marks} />
      : <EventLogPanel events={resolved.run.eventLog} marks={resolved.run.marks} />;
  }

  return resolved.kind === "environment"
    ? (
      <EnvironmentOverview
        environment={resolved.environment}
        childEnvironments={snapshot.environments.filter((env) => env.parentId === resolved.environment.id)}
        onSelect={onSelect}
      />
    )
    : <RunOverview environment={resolved.environment} run={resolved.run} onSelect={onSelect} />;
}

function EnvironmentOverview({
  environment,
  childEnvironments,
  onSelect,
}: {
  environment: EnvironmentNode;
  childEnvironments: EnvironmentNode[];
  onSelect: (selection: SelectionRef) => void;
}) {
  const t = useTranslate();
  return (
    <PanelScroll>
      <section className="inspector-section">
        <h2>{t("inspector.section.goal")}</h2>
        <p>{environment.goal}</p>
        <StatsTable rows={environment.stats} />
      </section>

      <section className="inspector-section">
        <h2>{t("inspector.section.runs")}</h2>
        <RunList runs={environment.runs} onSelect={onSelect} />
      </section>

      {childEnvironments.length > 0 ? (
        <section className="inspector-section">
          <h2>{t("inspector.section.childEnvironments")}</h2>
          <div className="child-env-list">
            {childEnvironments.map((child) => (
              <button
                className="child-env-row"
                type="button"
                onClick={() => onSelect({ kind: "environment", id: child.id })}
                key={child.id}
              >
                <Glyph name="ee" size={13} />
                <span>
                  <strong>{child.name}</strong>
                  <small> · {t(child.runs.length === 1 ? "inspector.childEnv.runCount_one" : "inspector.childEnv.runCount_other", { count: child.runs.length })}</small>
                </span>
                <i className="chevron">›</i>
              </button>
            ))}
          </div>
        </section>
      ) : null}

      <JsonBlock title={t("inspector.json.projection")} data={environment.runtimeJson} />

      <section className="inspector-section">
        <h2>{t("inspector.section.interfaces")}</h2>
        <DetailList rows={environment.interfaces} empty={t("inspector.empty.interfacesForEnvironment")} onSelect={onSelect} />
      </section>

      <section className="inspector-section">
        <h2>{t("inspector.section.workersBindings")}</h2>
        <TokenRows
          groups={[
            { label: t("inspector.tokens.workers"), rows: environment.workers },
            { label: t("inspector.section.bindings"), rows: environment.bindings },
          ]}
        />
      </section>

      <EventLogCompact events={environment.eventLog} />
    </PanelScroll>
  );
}

function RunOverview({ environment, run, onSelect }: { environment: EnvironmentNode; run: RunProjection; onSelect: (selection: SelectionRef) => void }) {
  const t = useTranslate();
  return (
    <PanelScroll>
      <section className="inspector-section">
        <h2>{t("inspector.section.goal")}</h2>
        <p>{run.goal}</p>
        <StatsTable rows={run.stats} />
      </section>

      <section className="inspector-section">
        <h2>{t("inspector.section.checkpoints")}</h2>
        <CheckpointList run={run} />
      </section>

      <section className="inspector-section">
        <h2>{t("inspector.section.interfaces")}</h2>
        <DetailList rows={run.interfaces} empty={t("inspector.empty.boundInterfacesForRun")} onSelect={onSelect} />
      </section>

      <JsonBlock title={t("inspector.json.projection")} data={{ ...run.runtimeJson, environment: environment.name }} />
    </PanelScroll>
  );
}

function EnvironmentRuns({ environment, onSelect }: { environment: EnvironmentNode; onSelect: (selection: SelectionRef) => void }) {
  const t = useTranslate();
  return (
    <PanelScroll>
      <section className="inspector-section">
        <h2>{t("inspector.section.activeRuns")}</h2>
        <RunList runs={environment.runs} onSelect={onSelect} />
      </section>
    </PanelScroll>
  );
}

function RunCheckpoints({ run }: { run: RunProjection }) {
  const t = useTranslate();
  return (
    <PanelScroll>
      <section className="inspector-section">
        <h2>{t("inspector.section.checkpoints")}</h2>
        <CheckpointList run={run} />
      </section>
    </PanelScroll>
  );
}

function WorkerEnvironmentsPanel({ projections, surfaces }: {
  projections: WorkerEnvironmentProjection[];
  surfaces: AdmittedClientSurfaceDocument[];
}) {
  const activeCount = projections.filter((projection) => projection.live).length;
  const t = useTranslate();
  return (
    <PanelScroll>
      <section className="inspector-section">
        <header className="inspector-section-title">
          <h2>{t("inspector.section.workerEnvironments")}</h2>
          {projections.length ? <span>{activeCount ? t("inspector.workerEnvironments.activeCount", { count: activeCount }) : t("inspector.workerEnvironments.projectedCount", { count: projections.length })}</span> : null}
        </header>
        {projections.length ? (
          <div className="inspector-worker-environment-previews">
            {projections.map((projection) => (
              <button
                aria-label={t("inspector.workerEnvironments.openAria", { name: projection.label || projection.id })}
                className="inspector-worker-environment-open"
                key={projection.id}
                onClick={() => dispatchOpenWorkerEnvironmentPane(defaultWorkerEnvironmentPaneTarget(projection, surfaces))}
                type="button"
              >
                <WorkerEnvironmentPreview compact environment={projection} surfaces={surfaces} />
              </button>
            ))}
          </div>
        ) : <EmptyRow>{t("inspector.empty.workerEnvironments")}</EmptyRow>}
      </section>
    </PanelScroll>
  );
}

function InterfacesPanel({ rows, bindings, artifacts, onSelect }: { rows: DetailRow[]; bindings: DetailRow[]; artifacts: DetailRow[]; onSelect?: (selection: SelectionRef) => void }) {
  const t = useTranslate();
  return (
    <PanelScroll>
      <section className="inspector-section">
        <h2>{t("inspector.section.interfaces")}</h2>
        <DetailList rows={rows} empty={t("inspector.empty.interfaces")} onSelect={onSelect} />
      </section>
      <section className="inspector-section">
        <h2>{t("inspector.section.bindings")}</h2>
        <DetailList rows={bindings} empty={t("inspector.empty.bindings")} />
      </section>
      <section className="inspector-section">
        <h2>{t("inspector.section.artifacts")}</h2>
        <DetailList rows={artifacts} empty={t("inspector.empty.artifacts")} />
      </section>
    </PanelScroll>
  );
}

function EventLogPanel({ events, marks }: { events: EventLogRow[]; marks: DetailRow[] }) {
  const t = useTranslate();
  return (
    <PanelScroll>
      <EventLogCompact events={events} />
      <section className="inspector-section">
        <h2>{t("inspector.section.marks")}</h2>
        <DetailList rows={marks} empty={t("inspector.empty.marks")} />
      </section>
    </PanelScroll>
  );
}

function CheckpointList({ run }: { run: RunProjection }) {
  const t = useTranslate();
  if (run.checkpoints.length === 0) return <EmptyRow>{t("inspector.empty.checkpoints")}</EmptyRow>;
  return (
    <div className="checkpoint-cards">
      {run.checkpoints.map((checkpoint) => {
        const artifactChips = dedupeChips([checkpoint.artifactLabel, checkpoint.tool]);
        const interfaceChips = dedupeChips([checkpoint.interfaceName]);
        return (
          <div className="checkpoint-card" key={checkpoint.id}>
            <div className="checkpoint-card-head">
              <strong>{checkpoint.label}</strong>
              <small className="checkpoint-io">{t("inspector.checkpoint.inputOutput")}</small>
              <span className="checkpoint-when">
                {checkpoint.time ? <span>{checkpoint.time}</span> : null}
                <i className={`status-dot ${checkpointAccent(checkpoint.status)}`} />
              </span>
            </div>
            <div className="checkpoint-bindings">
              <div>
                <span className="group">{t("inspector.checkpoint.artifactBindings")}</span>
                {artifactChips.length ? artifactChips.map((chip) => <i title={chip} key={chip}>{chip}</i>) : <em>{t("inspector.empty.noneProjected")}</em>}
              </div>
              <div>
                <span className="group">{t("inspector.checkpoint.interfaceBindings")}</span>
                {interfaceChips.length ? interfaceChips.map((chip) => <i title={chip} key={chip}>{chip}</i>) : <em>{t("inspector.empty.noneProjected")}</em>}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function checkpointAccent(status: string): string {
  const text = status.toLowerCase();
  if (text === "made") return "green";
  return "gray";
}

function dedupeChips(values: Array<string | undefined>): string[] {
  return Array.from(new Set(values.map((value) => (value ?? "").trim()).filter(Boolean)));
}

function RunList({ runs, onSelect }: { runs: RunProjection[]; onSelect: (selection: SelectionRef) => void }) {
  const t = useTranslate();
  if (runs.length === 0) return <EmptyRow>{t("inspector.empty.activeRuns")}</EmptyRow>;
  return (
    <div className="run-list">
      {runs.map((run) => (
        <button className="run-list-row" type="button" onClick={() => onSelect({ kind: "run", id: run.id })} key={run.id}>
          <span>
            <strong>{run.worker}</strong>
            <small>{run.goal}</small>
            <small className="run-counts">
              {t(run.checkpoints.length === 1 ? "inspector.runList.checkpoints_one" : "inspector.runList.checkpoints_other", { count: run.checkpoints.length })} · {t(run.bindings.length === 1 ? "inspector.runList.bindings_one" : "inspector.runList.bindings_other", { count: run.bindings.length })} · {t(run.artifacts.length === 1 ? "inspector.runList.artifacts_one" : "inspector.runList.artifacts_other", { count: run.artifacts.length })}
            </small>
          </span>
          <em>{statusText(run.status, t).toLowerCase()} {run.runningFor}</em>
        </button>
      ))}
    </div>
  );
}

function TokenRows({ groups }: { groups: Array<{ label: string; rows: DetailRow[] }> }) {
  const t = useTranslate();
  return (
    <div className="token-groups">
      {groups.map((group) => (
        <div className="token-group" key={group.label}>
          <span>{group.label}</span>
          <div className="token-line">
            {group.rows.length === 0 ? <em>{t("inspector.empty.none")}</em> : group.rows.map((row) => <span key={`${group.label}:${row.name}`}>{row.name}</span>)}
          </div>
        </div>
      ))}
    </div>
  );
}

function DetailList({ rows, empty, onSelect }: { rows: DetailRow[]; empty: string; onSelect?: (selection: SelectionRef) => void }) {
  if (rows.length === 0) return <EmptyRow>{empty}</EmptyRow>;
  return (
    <div className="list-stack">
      {rows.map((item) => {
        const body = (
          <>
            <span>
              <strong>{item.name}</strong>
              <small>{item.description}</small>
            </span>
            <span className={`right-meta ${item.tone ?? ""}`}>
              <i>{item.tag}</i>
              {item.status ? <em><b />{item.status}</em> : null}
            </span>
          </>
        );
        if (item.ref && onSelect) {
          const ref = item.ref;
          return (
            <button className="detail-row is-clickable" type="button" onClick={() => onSelect(ref)} key={`${item.name}:${item.status}`}>
              {body}
            </button>
          );
        }
        return (
          <div className="detail-row" key={`${item.name}:${item.status}`}>
            {body}
          </div>
        );
      })}
    </div>
  );
}

// Interface card: the registry's own words — what it is, where it is bound, its descriptor.
function InterfaceOverview({ summary, snapshot, onSelect }: { summary: InterfaceSummary; snapshot: TopologySnapshot; onSelect: (selection: SelectionRef) => void }) {
  const t = useTranslate();
  return (
    <PanelScroll>
      <section className="inspector-section">
        <h2>{t("inspector.section.interface")}</h2>
        <StatsTable rows={[
          { label: t("inspector.interface.type"), value: summary.type },
          { label: t("inspector.interface.source"), value: summary.source },
          ...(summary.status ? [{ label: t("inspector.interface.mode"), value: summary.status }] : []),
          ...(summary.artifactTransfer && summary.artifactTransfer.status !== "not_declared"
            ? [{
              label: t("inspector.interface.artifactHandIn"),
              value: interfaceArtifactTransferValue(summary.artifactTransfer, t),
              tone: interfaceArtifactTransferTone(summary.artifactTransfer),
            }]
            : []),
          { label: t("inspector.interface.boundIn"), value: summary.boundIn.length ? String(summary.boundIn.length) : t("inspector.interface.notBound") },
        ]} />
      </section>
      {summary.boundIn.length ? (
        <section className="inspector-section">
          <h2>{t("inspector.section.boundInZones")}</h2>
          <div className="child-env-list">
            {summary.boundIn.map((name) => {
              const environment = snapshot.environments.find((env) => env.name === name);
              return (
                <button
                  className="child-env-row"
                  type="button"
                  disabled={!environment}
                  onClick={() => environment && onSelect({ kind: "environment", id: environment.id })}
                  key={name}
                >
                  <Glyph name="ee" size={13} />
                  <span><strong>{name}</strong></span>
                  <i className="chevron">›</i>
                </button>
              );
            })}
          </div>
        </section>
      ) : null}
      <JsonBlock title={t("inspector.json.descriptor")} data={summary.descriptor} />
    </PanelScroll>
  );
}

function StatsTable({ rows, dense = false }: { rows: StatRow[]; dense?: boolean }) {
  return (
    <div className={`stat-table${dense ? " is-dense" : ""}`}>
      {rows.map((row) => (
        <div className="stat-line" key={`${row.label}:${row.value}`}>
          <span>{row.label}</span>
          <strong className={row.tone ? `${row.tone}-text` : ""}>{row.value}</strong>
        </div>
      ))}
    </div>
  );
}

function interfaceArtifactTransferValue(transfer: InterfaceSummary["artifactTransfer"], t: Translate): string {
  if (!transfer) return t("inspector.interface.transferUnknown");
  if (transfer.status === "ready") return t("inspector.interface.transferReady");
  if (transfer.status === "unavailable") return t("inspector.interface.transferUnavailable");
  if (transfer.status === "unbound") return t("inspector.interface.transferUnbound");
  if (transfer.status === "policy_denied") return t("inspector.interface.transferPolicyDenied");
  if (transfer.status === "unknown") return t("inspector.interface.transferUnknown");
  return transfer.status;
}

function interfaceArtifactTransferTone(transfer: InterfaceSummary["artifactTransfer"]): StatRow["tone"] {
  if (transfer?.status === "ready") return "green";
  if (transfer?.status === "unavailable") return "red";
  if (transfer?.status === "policy_denied") return "red";
  if (transfer?.status === "unbound") return "amber";
  if (transfer?.status === "unknown") return "amber";
  return undefined;
}

function JsonBlock({ title, data }: { title: string; data: Record<string, unknown> }) {
  return (
    <section className="inspector-section json-section">
      <div className="section-title-row">
        <h2>{title}</h2>
      </div>
      <JsonPanel value={pruneUndefined(data)} preClassName="json-card" />
    </section>
  );
}

function EventLogCompact({ events }: { events: EventLogRow[] }) {
  const t = useTranslate();
  return (
    <section className="inspector-section event-log-section">
      <h2>{t("inspector.section.recentEvents")}</h2>
      {events.length === 0 ? <EmptyRow>{t("inspector.empty.events")}</EmptyRow> : (
        <div className="event-list">
          {events.map((event, index) => (
            <div className="event-row" key={`${event.time}:${event.label}:${index}`}>
              <i className={`status-dot ${event.tone ?? "green"}`} />
              <time>{event.time}</time>
              <span>{event.label}</span>
              {event.detail ? <em>{event.detail}</em> : null}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function PanelScroll({ children }: { children: React.ReactNode }) {
  return <div className="inspector-scroll">{children}</div>;
}

function EmptyRow({ children }: { children: React.ReactNode }) {
  return <div className="detail-empty-row">{children}</div>;
}

function EmptyInspector({ projectionLabel, projectionDetail }: { projectionLabel: string; projectionDetail: string }) {
  return (
    <div className="inspector-empty">
      <Glyph name="ee" size={24} />
      <strong>{projectionLabel}</strong>
      <span>{projectionDetail}</span>
    </div>
  );
}

function resolveSelection(snapshot: TopologySnapshot, selection: SelectionRef | null): ResolvedSelection | null {
  if (!selection) return null;
  if (selection.kind === "environment") {
    const environment = snapshot.environments.find((item) => item.id === selection.id);
    return environment ? { kind: "environment", environment } : null;
  }
  if (selection.kind === "interface") {
    const summary = snapshot.interfaceIndex[selection.id];
    return summary ? { kind: "interface", summary } : null;
  }
  for (const environment of snapshot.environments) {
    const run = environment.runs.find((item) => item.id === selection.id);
    if (run) return { kind: "run", environment, run };
  }
  return null;
}

function statusAccent(statusLabel: string): string {
  const status = statusLabel.toLowerCase();
  if (status.includes("online")) return "green";
  if (status.includes("idle")) return "blue";
  if (status.includes("blocked")) return "amber";
  return "gray";
}

function pruneUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(pruneUndefined);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .map(([key, entry]) => [key, pruneUndefined(entry)]));
  }
  return value;
}
