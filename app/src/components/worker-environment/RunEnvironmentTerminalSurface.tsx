import { useEffect, useMemo, useState } from "react";
import type { WorkerEnvironmentProjection, WorkerEnvironmentSurfaceProjection } from "../../data/topology";
import { useTranslate, type Translate } from "../../i18n/I18nProvider";
import { statusText } from "../../statusText";
import {
  OctopusTerminal,
  type OctopusTerminalSession,
  type OctopusTerminalSessionHandlers,
} from "../terminal/OctopusTerminal";
import {
  createProcessViewerTerminalSession,
  type ProcessViewerTerminalState,
  createTranscriptTerminalSession,
  createWebSocketTerminalSession,
  type WebSocketTerminalState,
} from "../terminal/webSocketSession";
import { Glyph } from "../IconGlyphs";
import { LiveSurfaceEmpty, dataText } from "./RunEnvironmentSurfacePrimitives";

export function TerminalSurface({ active, environment, surface }: {
  active: boolean;
  environment: WorkerEnvironmentProjection;
  surface?: WorkerEnvironmentSurfaceProjection;
}) {
  const t = useTranslate();
  if (!surface) {
    return (
      <LiveSurfaceEmpty
        detail={t("workerEnv.runEnvironmentTerminalSurface.noTerminalSurfaceDetail")}
        glyph="terminal"
        title={t("workerEnv.runEnvironmentTerminalSurface.noTerminalSurface")}
      />
    );
  }

  const protocol = surface.protocol.trim().toLowerCase();
  const transcript = terminalTranscript(surface);
  if (surface.mode === "direct") {
    if (protocol === "process_session.direct.v1") {
      return <ProcessRoomTerminal active={active} environment={environment} surface={surface} />;
    }
    if (protocol !== "xterm.websocket" || surface.readOnly || !validWebSocketUrl(surface.viewerUrl)) {
      return (
        <LiveSurfaceEmpty
          detail={dataText(surface.data, "detail") || t("workerEnv.runEnvironmentTerminalSurface.unsupportedStreamDetail")}
          glyph="terminal"
          title={t("workerEnv.runEnvironmentTerminalSurface.terminalUnavailable")}
        />
      );
    }
    return <LiveTerminal active={active} environment={environment} surface={surface} />;
  }

  if (protocol === "terminal_transcript" || transcript || surface.mode === "fixture") {
    return <TranscriptTerminal active={active} environment={environment} surface={surface} transcript={transcript} />;
  }

  return (
    <LiveSurfaceEmpty
      detail={dataText(surface.data, "unavailable") || dataText(surface.data, "detail") || t("workerEnv.runEnvironmentTerminalSurface.evidenceUnavailableDetail")}
      glyph="terminal"
      title={t("workerEnv.runEnvironmentTerminalSurface.evidenceUnavailable")}
    />
  );
}

function ProcessRoomTerminal({ active, environment, surface }: {
  active: boolean;
  environment: WorkerEnvironmentProjection;
  surface: WorkerEnvironmentSurfaceProjection;
}) {
  const t = useTranslate();
  const [connectionError, setConnectionError] = useState("");
  const [viewer, setViewer] = useState<ProcessViewerTerminalState | null>(null);
  const [manualControlConfirmed, setManualControlConfirmed] = useState(() => (
    sessionStorage.getItem("octopus.process-viewer.manual-control-warning.v1") === "acknowledged"
  ));
  const session = useMemo(
    () => createProcessViewerTerminalSession(
      environment.id,
      surface.id,
      (next, error) => {
        setViewer(next);
        setConnectionError(error ?? "");
      },
    ),
    [environment.id, surface.id],
  );
  const warning = dataText(surface.data, "warning")
    || t("workerEnv.runEnvironmentTerminalSurface.manualTerminalWarning");
  const state = viewer?.state;
  const status = state?.status || dataText(surface.data, "process_status") || surface.status;
  const tty = state ? state.tty && !surface.readOnly : surface.data.tty === true && !surface.readOnly;
  const mayStartFirstShell = Boolean(state && !state.processId && state.startNewShellAvailable);
  const manualControlAvailable = tty || mayStartFirstShell;
  const running = status === "running";
  const control = (action: () => void) => {
    if (!manualControlAvailable || !manualControlConfirmed) return;
    action();
  };
  const confirmManualControl = () => {
    sessionStorage.setItem("octopus.process-viewer.manual-control-warning.v1", "acknowledged");
    setManualControlConfirmed(true);
  };
  return (
    <div className="we-terminal-workspace">
      <div className="we-terminal-tabs-bar">
        <div className="we-terminal-meta">
          <span title={surface.root || environment.root || environment.label}>
            {surface.root || environment.root || environment.label}
          </span>
          <small>{tty ? statusLabel(status, state?.exitCode ?? null, state?.closed ?? false, t) : t("workerEnv.runEnvironmentTerminalSurface.outputWithStatus", { status: statusLabel(status, state?.exitCode ?? null, state?.closed ?? false, t) })}</small>
        </div>
        {manualControlAvailable ? <div className="we-terminal-actions">
          {running ? (
            <>
              <button onClick={() => control(() => session.interrupt())} type="button">{t("workerEnv.runEnvironmentTerminalSurface.interrupt")}</button>
              <button onClick={() => control(() => session.terminate())} type="button">{t("workerEnv.runEnvironmentTerminalSurface.terminate")}</button>
            </>
          ) : null}
          {tty && state?.restartAvailable ? (
            <button onClick={() => control(() => {
              setConnectionError("");
              session.restart();
            })} type="button">{t("workerEnv.runEnvironmentTerminalSurface.restart")}</button>
          ) : null}
          {state?.startNewShellAvailable ? (
            <button onClick={() => control(() => {
              setConnectionError("");
              session.startNewShell();
            })} type="button">{t("workerEnv.runEnvironmentTerminalSurface.newShell")}</button>
          ) : null}
        </div> : null}
      </div>
      {manualControlAvailable && !manualControlConfirmed ? (
        <div className="we-terminal-manual-warning" role="note">
          <span>{warning}</span>
          <button onClick={confirmManualControl} type="button">{t("workerEnv.runEnvironmentTerminalSurface.continue")}</button>
        </div>
      ) : null}
      <div className="we-terminal-session">
        <OctopusTerminal
          autoFocus={active && tty && manualControlConfirmed}
          id={`worker-environment-process-terminal-${environment.id}-${surface.id}`}
          readOnly={!tty || !manualControlConfirmed || !running}
          session={session}
        />
        {connectionError ? (
          <div className="we-terminal-connection-state" role="alert">
            <div><strong>{tty ? t("workerEnv.runEnvironmentTerminalSurface.terminalDisconnected") : t("workerEnv.runEnvironmentTerminalSurface.outputDisconnected")}</strong><span>{connectionError}</span></div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function statusLabel(status: string, exitCode: number | null, closed: boolean, t: Translate): string {
  const normalized = status.trim().toLowerCase();
  if (normalized === "exited") return exitCode == null ? t("workerEnv.runEnvironmentTerminalSurface.exited") : t("workerEnv.runEnvironmentTerminalSurface.exitedWithCode", { code: exitCode });
  if (normalized === "failed") return statusText("failed", t);
  if (closed || normalized === "closed") return statusText("closed", t);
  if (normalized === "running") return statusText("running", t);
  if (normalized === "ready") return statusText("ready", t);
  if (!normalized || normalized === "unavailable" || normalized === "not projected") return statusText("unavailable", t);
  return normalized.replaceAll("_", " ").replace(/(^|\s)\S/g, (letter) => letter.toUpperCase());
}

function LiveTerminal({ active, environment, surface }: {
  active: boolean;
  environment: WorkerEnvironmentProjection;
  surface: WorkerEnvironmentSurfaceProjection;
}) {
  const t = useTranslate();
  const [generation, setGeneration] = useState(0);
  const [connection, setConnection] = useState<WebSocketTerminalState>({
    detail: t("workerEnv.runEnvironmentTerminalSurface.openingTerminalSocket"),
    state: "connecting",
  });
  const session = useMemo(
    () => createRestartableWebSocketTerminalSession(surface.viewerUrl, setConnection),
    [generation, surface.viewerUrl],
  );

  useEffect(() => {
    setConnection({ detail: t("workerEnv.runEnvironmentTerminalSurface.openingTerminalSocket"), state: "connecting" });
  }, [generation, surface.id, surface.viewerUrl, t]);

  const retryable = connection.state === "failed" || connection.state === "disconnected";
  return (
    <div className="we-terminal-workspace">
      <TerminalSurfaceBar environment={environment} surface={surface} />
      <div className="we-terminal-session">
        <OctopusTerminal
          autoFocus={active}
          id={`worker-environment-terminal-${environment.id}-${surface.id}-${generation}`}
          session={session}
        />
        {connection.state !== "connected" ? (
          <div className="we-terminal-connection-state" role={retryable ? "alert" : "status"}>
            <div>
              <strong>{connection.state === "connecting" ? t("workerEnv.runEnvironmentTerminalSurface.connectingToRoomTerminal") : t("workerEnv.runEnvironmentTerminalSurface.roomTerminalDisconnected")}</strong>
              <span>{connection.detail}</span>
            </div>
            {retryable ? (
              <button className="we-terminal-reconnect" onClick={() => setGeneration((value) => value + 1)} type="button">
                <Glyph name="retry" size={12} />
                {t("workerEnv.runEnvironmentTerminalSurface.tryAgain")}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function TranscriptTerminal({ active, environment, surface, transcript }: {
  active: boolean;
  environment: WorkerEnvironmentProjection;
  surface: WorkerEnvironmentSurfaceProjection;
  transcript: string;
}) {
  const session = useMemo(
    () => createTranscriptTerminalSession(transcript),
    [surface.id, transcript],
  );
  return (
    <div className="we-terminal-workspace">
      <TerminalSurfaceBar environment={environment} surface={surface} />
      <div className="we-terminal-session">
        <OctopusTerminal
          autoFocus={active}
          id={`worker-environment-terminal-${environment.id}-${surface.id}`}
          readOnly
          session={session}
        />
      </div>
    </div>
  );
}

function TerminalSurfaceBar({ environment, surface }: {
  environment: WorkerEnvironmentProjection;
  surface: WorkerEnvironmentSurfaceProjection;
}) {
  const t = useTranslate();
  const workspace = dataText(surface.data, "workspace") || surface.root || environment.root || environment.label;
  return (
    <div className="we-terminal-tabs-bar">
      <div className="we-terminal-meta">
        <span title={workspace}>{workspace}</span>
        <small>{surface.mode === "direct" ? surface.protocol : t("workerEnv.runEnvironmentTerminalSurface.readOnly")}</small>
      </div>
    </div>
  );
}

function terminalTranscript(surface: WorkerEnvironmentSurfaceProjection): string {
  const lines = Array.isArray(surface.data.lines)
    ? surface.data.lines.filter((value): value is string => typeof value === "string")
    : [];
  return lines.join("\r\n");
}

function validWebSocketUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "ws:" || url.protocol === "wss:";
  } catch {
    return false;
  }
}

function createRestartableWebSocketTerminalSession(
  socketUrl: string,
  onState: (state: WebSocketTerminalState) => void,
): OctopusTerminalSession {
  let handlers: OctopusTerminalSessionHandlers | null = null;
  let inner: OctopusTerminalSession | null = null;
  let unsubscribeInner: (() => void) | null = null;
  const disposeInner = () => {
    unsubscribeInner?.();
    unsubscribeInner = null;
    inner = null;
  };
  return {
    async open(dimensions) {
      disposeInner();
      inner = createWebSocketTerminalSession(socketUrl, onState);
      if (handlers) unsubscribeInner = inner.subscribe(handlers);
      await inner.open(dimensions);
    },
    resize(dimensions) {
      inner?.resize(dimensions);
    },
    subscribe(next) {
      handlers = next;
      return () => {
        if (handlers === next) handlers = null;
        disposeInner();
      };
    },
    write(data) {
      inner?.write(data);
    },
  };
}
