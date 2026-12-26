import { useEffect, useMemo, useRef, useState } from "react";
import "../icon-glyphs/chat";
import { loadChatRuns, readChatRunMessagesSince, type ChatRun, type ChatRunMessage } from "../../chatRuns";
import type { OctopusClientAccessProfile } from "../../electron";
import type { RunProjection, WorkerEnvironmentProjection } from "../../data/topology";
import { useProjectionGeneration } from "../../projectionLive";
import { useRuntimeTopology } from "../../runtimeTopology";
import { appToast } from "../../toasts";
import { useClientSurfaceDocuments } from "../../client-surfaces/useClientSurfaceDocuments";
import { Glyph } from "../IconGlyphs";
import { ShellTooltip } from "../shell/ShellTooltip";
import { defaultWorkerEnvironmentPaneTarget } from "../worker-environment/workerEnvironmentPane";
import { MessageContent } from "./MessageContent";
import { useTranslate, type Translate } from "../../i18n/I18nProvider";
import { statusText } from "../../statusText";
import "./chat.css";

export function TaskMonitorWindow({ accessProfile }: { accessProfile: OctopusClientAccessProfile }) {
  const t = useTranslate();
  const runId = useMemo(() => new URLSearchParams(window.location.search).get("runId")?.trim() ?? "", []);
  const generation = useProjectionGeneration();
  const topology = useRuntimeTopology(Boolean(runId), runId ? [runId] : []);
  const clientSurfaces = useClientSurfaceDocuments(accessProfile);
  const [run, setRun] = useState<ChatRun | null>(null);
  const [messages, setMessages] = useState<ChatRunMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [missingRunId, setMissingRunId] = useState(false);
  const [pinned, setPinned] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);
  const messagesReadRef = useRef({ runId: "", revision: "" });
  const projection = useMemo(() => findRunProjection(topology, runId), [runId, topology]);
  const workerEnvironments = projection?.workerEnvironments.length
    ? projection.workerEnvironments
    : projection?.workerEnvironment.id
      ? [projection.workerEnvironment]
      : [];
  const visibleMessages = messages.filter((message) => (
    message.eventData._movement_evidence !== true
    && message.eventKind !== "usage"
    && message.eventKind !== "hook"
    && !["item_started", "turn_started", "turn_completed", "model_verification", "rate_limits"].includes(message.eventKind ?? "")
    && (message.text.trim() || message.attachments.length)
  )).slice(-14);
  const errorLabel = missingRunId ? t("chat.taskMonitor.requiresRunId") : error;
  const statusLabel = loading && !run
    ? t("chat.taskMonitor.readingTask")
    : run?.turnState === "working"
      ? t("chat.taskMonitor.working")
      : run?.turnState === "waiting"
        ? t("chat.taskMonitor.waitingForOutput")
        : run?.turnState === "failed"
          ? t("chat.taskMonitor.needsAttention")
      : errorLabel
        ? t("chat.taskMonitor.unavailable")
        : run
          ? t("chat.taskMonitor.ready")
          : visibleMessages.length
            ? t("chat.taskMonitor.recordedEvidence")
            : t("chat.taskMonitor.unavailable");

  useEffect(() => {
    let cancelled = false;
    setMissingRunId(!runId);
    if (!runId) {
      setError("");
      setLoading(false);
      return () => { cancelled = true; };
    }
    setLoading(true);
    setError("");
    const knownRevision = messagesReadRef.current.runId === runId ? messagesReadRef.current.revision : "";
    void Promise.all([loadChatRuns(), readChatRunMessagesSince(runId, knownRevision)])
      .then(([runs, next]) => {
        if (cancelled) return;
        setRun(runs.find((candidate) => candidate.runId === runId) ?? null);
        if (next.messages) setMessages(next.messages);
        messagesReadRef.current = { runId, revision: next.revision };
      })
      .catch((failure) => {
        if (!cancelled) setError(formatFailure(failure));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [generation, runId]);

  useEffect(() => {
    document.title = t("chat.taskMonitor.documentTitle", { title: run?.title || t("chat.taskMonitor.title") });
  }, [run?.title, t]);

  useEffect(() => {
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [visibleMessages.length, run?.turnState]);

  const openMain = () => {
    if (!runId) return;
    void window.octopusTransport?.openRunInMain?.(runId).catch((failure) => appToast.danger(formatFailure(failure)));
  };

  const togglePinned = () => {
    void window.octopusTransport?.setTaskMonitorWindowPinned?.(!pinned)
      .then((outcome) => setPinned(outcome.pinned))
      .catch((failure) => appToast.danger(formatFailure(failure)));
  };

  return (
    <main className="task-monitor-window">
      <header className="task-monitor-titlebar">
        <div className="task-monitor-titlebar-left">
          <ShellTooltip label={t("chat.taskMonitor.dismiss")}><button aria-label={t("chat.taskMonitor.dismissAria")} onClick={closeWindow} type="button"><Glyph name="close" size={15} /></button></ShellTooltip>
        </div>
        <div className="task-monitor-titlebar-title"><span>{run?.title || t("chat.taskMonitor.title")}</span></div>
        <div className="task-monitor-titlebar-actions">
          <ShellTooltip label={pinned ? t("chat.taskMonitor.stopOnTop") : t("chat.taskMonitor.keepOnTop")}><button aria-label={pinned ? t("chat.taskMonitor.stopOnTop") : t("chat.taskMonitor.keepOnTop")} aria-pressed={pinned} className={pinned ? "is-active" : ""} onClick={togglePinned} type="button"><Glyph name="pin" size={15} /></button></ShellTooltip>
          <ShellTooltip label={t("chat.taskMonitor.openInMain")}><button aria-label={t("chat.taskMonitor.openInMain")} onClick={openMain} type="button"><Glyph name="openExternal" size={15} /></button></ShellTooltip>
        </div>
      </header>

      <section className="task-monitor-status">
        <span className={`task-monitor-status-dot${run?.turnState === "working" ? " is-working" : run?.turnState === "failed" || errorLabel || (!loading && !run && !visibleMessages.length) ? " is-error" : ""}`} />
        <strong>{statusLabel}</strong>
        {run?.providerInterfaceId ? <span>{run.providerInterfaceId}</span> : null}
        {run?.turnState === "working" ? <span className="composer-spinner" /> : null}
      </section>

      <div className="task-monitor-scroll" ref={scrollRef}>
        {loading && !visibleMessages.length ? <TaskMonitorState label={t("chat.taskMonitor.readingProjectedTask")} loading /> : null}
        {!loading && errorLabel ? <TaskMonitorState label={errorLabel} /> : null}
        {!loading && !errorLabel && !visibleMessages.length ? <TaskMonitorState label={t("chat.taskMonitor.noAdmittedMessages")} /> : null}
        {visibleMessages.map((message) => (
          <article className={`task-monitor-message is-${message.role}${message.error ? " is-error" : ""}`} key={message.id}>
            <header><span>{messageTitle(message, t)}</span><time>{formatTime(message.createdAtMs)}</time></header>
            {message.role === "assistant" ? <MessageContent text={message.text} /> : <p>{message.text}</p>}
            {message.attachments.length ? <small>{t(message.attachments.length === 1 ? "chat.taskMonitor.attachmentCount_one" : "chat.taskMonitor.attachmentCount_other", { count: message.attachments.length })}</small> : null}
          </article>
        ))}
        {run?.turnState === "working" ? <div className="task-monitor-live-edge"><span className="composer-spinner" />{t("chat.taskMonitor.receivingOutput")}</div> : null}
      </div>

      {workerEnvironments.length ? (
        <section className="task-monitor-environments" aria-label={t("chat.taskMonitor.workerEnvironmentsAria")}>
          <header><span>{t("chat.taskMonitor.workerEnvironments")}</span><small>{workerEnvironments.length}</small></header>
          <div>
            {workerEnvironments.map((environment) => (
              <button key={environment.id} onClick={() => openWorkerEnvironment(runId, environment, clientSurfaces.workerEnvironmentSurfaces)} type="button">
                <Glyph name="environment" size={14} />
                <span><strong>{environment.label}</strong><small>{statusText(environment.status, t)}</small></span>
                <Glyph name="openExternal" size={12} />
              </button>
            ))}
          </div>
        </section>
      ) : null}
    </main>
  );
}

export function TaskMonitorAccessUnavailable() {
  const t = useTranslate();
  return (
    <main className="task-monitor-window">
      <header className="task-monitor-titlebar">
        <div className="task-monitor-titlebar-left"><button aria-label={t("chat.taskMonitor.dismissAria")} onClick={closeWindow} type="button"><Glyph name="close" size={15} /></button></div>
        <div className="task-monitor-titlebar-title"><span>{t("chat.taskMonitor.title")}</span></div>
      </header>
      <TaskMonitorState label={t("chat.taskMonitor.unlockFirst")} />
    </main>
  );
}

function TaskMonitorState({ label, loading = false }: { label: string; loading?: boolean }) {
  return <div className="task-monitor-state">{loading ? <span className="composer-spinner" /> : <Glyph name="pulse" size={18} />}<span>{label}</span></div>;
}

function findRunProjection(topology: ReturnType<typeof useRuntimeTopology>, runId: string): RunProjection | null {
  for (const environment of topology.environments) {
    const run = environment.runs.find((candidate) => candidate.id === runId);
    if (run) return run;
  }
  return null;
}

function openWorkerEnvironment(
  runId: string,
  environment: WorkerEnvironmentProjection,
  surfaces: ReturnType<typeof useClientSurfaceDocuments>["workerEnvironmentSurfaces"],
) {
  const target = defaultWorkerEnvironmentPaneTarget(environment, surfaces);
  void window.octopusTransport?.openWorkerEnvironmentWindow?.({
    runId,
    workerEnvironmentId: environment.id,
    panelKind: target.panelKind === "file" ? "files" : target.panelKind ?? "overview",
    ...(target.surfaceId ? { surfaceId: target.surfaceId } : {}),
    ...(target.clientSurface ? { clientSurface: target.clientSurface } : {}),
  }).catch((failure) => appToast.danger(formatFailure(failure)));
}

function messageTitle(message: ChatRunMessage, t: Translate): string {
  if (message.eventKind === "steering") return t("chat.taskMonitor.titleSteer");
  if (message.eventKind === "tool") return t("chat.taskMonitor.titleToolActivity");
  if (message.eventKind === "plan") return t("chat.taskMonitor.titlePlan");
  if (message.eventKind === "web_search") return t("chat.taskMonitor.titleWebSearch");
  if (message.eventKind === "approval" || message.eventKind === "elicitation" || message.eventKind === "user_input") return t("chat.taskMonitor.titleOperatorRequest");
  return message.role === "user" ? t("chat.taskMonitor.titleOperator") : message.error ? t("chat.taskMonitor.titleError") : "Octopus";
}

function formatTime(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "";
  return new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(value);
}

function closeWindow() {
  window.octopusTransport?.windowControl("close");
}

function formatFailure(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}
