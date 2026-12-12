import type { OctopusTerminalOpenRequest, OctopusTerminalResizeRequest, OctopusTerminalSnapshot } from "../../electron";
import type { OctopusTerminalSession, OctopusTerminalSessionHandlers } from "./OctopusTerminal";

export type ShellLaunch = Omit<OctopusTerminalOpenRequest, "cols" | "rows">;

type HostedShell = {
  open(launch: ShellLaunch, dimensions: OctopusTerminalResizeRequest): Promise<OctopusTerminalSnapshot>;
  resize(terminalId: string, sessionId: string, dimensions: OctopusTerminalResizeRequest): Promise<OctopusTerminalSnapshot>;
  write(terminalId: string, sessionId: string, data: string): Promise<OctopusTerminalSnapshot>;
};

export function createShellSession(resolveLaunch: () => ShellLaunch | null): OctopusTerminalSession {
  const bridge = window.octopusTransport;
  return createHostedShellSession(resolveLaunch, {
    open(launch, dimensions) {
      if (!bridge?.openTerminal) return Promise.reject(new Error("The terminal is only available inside the desktop app"));
      return bridge.openTerminal({ ...launch, ...dimensions });
    },
    resize(terminalId, sessionId, dimensions) {
      if (!bridge?.resizeTerminal) return Promise.reject(new Error("The terminal is only available inside the desktop app"));
      return bridge.resizeTerminal(terminalId, sessionId, dimensions);
    },
    write(terminalId, sessionId, data) {
      if (!bridge?.writeTerminal) return Promise.reject(new Error("The terminal is only available inside the desktop app"));
      return bridge.writeTerminal(terminalId, sessionId, data);
    },
  });
}

export function createLaunchShellSession(): OctopusTerminalSession {
  const bridge = window.octopusTransport;
  return createHostedShellSession(() => ({ terminalId: "launch" }), {
    open(_launch, dimensions) {
      if (!bridge?.openLaunchTerminal) return Promise.reject(new Error("The launch terminal is unavailable"));
      return bridge.openLaunchTerminal(dimensions);
    },
    resize(_terminalId, sessionId, dimensions) {
      if (!bridge?.resizeLaunchTerminal) return Promise.reject(new Error("The launch terminal is unavailable"));
      return bridge.resizeLaunchTerminal(sessionId, dimensions);
    },
    write(_terminalId, sessionId, data) {
      if (!bridge?.writeLaunchTerminal) return Promise.reject(new Error("The launch terminal is unavailable"));
      return bridge.writeLaunchTerminal(sessionId, data);
    },
  });
}

function createHostedShellSession(resolveLaunch: () => ShellLaunch | null, host: HostedShell): OctopusTerminalSession {
  const bridge = window.octopusTransport;
  type Shell = Pick<OctopusTerminalSnapshot, "terminalId" | "sessionId" | "running">;
  type View = { handlers: OctopusTerminalSessionHandlers; shell: Shell | null };
  let current: View | null = null;
  let dimensions = { cols: 100, rows: 32 };

  const reportFailure = (shell: Shell, error: unknown) => {
    if (current?.shell !== shell) return;
    current.handlers.onData(`\r\n\x1b[31m${error instanceof Error ? error.message : String(error)}\x1b[0m\r\n`);
  };
  const openShell = async (view: View) => {
    const launch = resolveLaunch();
    if (!launch) throw new Error("The terminal launch parameters are not resolved yet");
    const opened = await host.open(launch, dimensions);
    if (current !== view) return;
    view.shell = { terminalId: opened.terminalId, sessionId: opened.sessionId, running: opened.running };
    view.handlers.onInitLog(opened.transcript);
  };

  return {
    async open(next) {
      if (!current) throw new Error("The terminal view is closed");
      dimensions = next;
      await openShell(current);
    },
    write(data) {
      const view = current;
      if (!view?.shell) return;
      const shell = view.shell;
      if (!shell.running) {
        if (!data.includes("\r") && !data.includes("\n")) return;
        view.shell = null;
        void openShell(view).catch((error) => {
          if (current !== view) return;
          view.shell = shell;
          reportFailure(shell, error);
        });
        return;
      }
      void host.write(shell.terminalId, shell.sessionId, data).catch((error) => reportFailure(shell, error));
    },
    resize(next) {
      dimensions = next;
      const shell = current?.shell;
      if (!shell?.running) return;
      void host.resize(shell.terminalId, shell.sessionId, next).catch((error) => reportFailure(shell, error));
    },
    subscribe(next) {
      const view: View = { handlers: next, shell: null };
      current = view;
      const unsubscribeData = bridge?.onTerminalData((event) => {
        const shell = view.shell;
        if (current === view && shell?.running && event.terminalId === shell.terminalId && event.sessionId === shell.sessionId) next.onData(event.data);
      });
      const unsubscribeExit = bridge?.onTerminalExit((event) => {
        const shell = view.shell;
        if (current !== view || !shell?.running || event.terminalId !== shell.terminalId || event.sessionId !== shell.sessionId) return;
        shell.running = false;
        const signal = event.signal == null ? "" : ` (signal ${event.signal})`;
        const status = event.error || `Shell exited with status ${event.exitCode ?? "unknown"}${signal}`;
        next.onData(`\r\n\x1b[31m${status}\x1b[0m\r\n\x1b[2mPress Enter to open a new shell.\x1b[0m\r\n`);
      });
      return () => {
        if (current === view) current = null;
        unsubscribeData?.();
        unsubscribeExit?.();
      };
    },
  };
}
