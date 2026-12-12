import type { OctopusWindowsComputerUseRequest, OctopusWindowsComputerUseState } from "../../electron";

type Transport = Pick<NonNullable<Window["octopusTransport"]>, "windowsComputerUse" | "onWindowsComputerUseChanged">;
type ViewState = {
  status: OctopusWindowsComputerUseState | null;
  busy: OctopusWindowsComputerUseRequest["operation"] | null;
  error: string;
};

type Activity = { runId: string; workerEnvironmentId: string; label: string; pending: boolean };

export function computerUseActivities(status: OctopusWindowsComputerUseState | null): Activity[] {
  if (!status) return [];
  const { owner, active, pending } = status;
  const activities: Activity[] = [];
  const controlling = owner && owner.runId === active?.runId && owner.workerEnvironmentId === active?.workerEnvironmentId;
  if (active) {
    const label = active.windowId === null ? `Opening ${active.name}`
      : `${controlling ? "Using" : "Viewing"} ${active.name} · ${active.title || `Window #${active.windowId}`}`;
    activities.push({ runId: active.runId, workerEnvironmentId: active.workerEnvironmentId, label, pending: false });
  }
  if (owner && !controlling) activities.push({ ...owner, label: "Computer control acquired", pending: false });
  if (pending) {
    activities.push({ runId: pending.runId, workerEnvironmentId: pending.workerEnvironmentId,
      label: `Waiting for permission to use ${pending.name}`, pending: true });
  }
  return activities;
}

export function windowsComputerUseController(transport: Transport) {
  let state: ViewState = { status: null, busy: null, error: "" };
  let requestId = 0, revision = 0;
  const listeners = new Set<() => void>();
  function publish(update: Partial<ViewState>) {
    state = { ...state, ...update };
    for (const listener of listeners) listener();
  }

  function receive(status: OctopusWindowsComputerUseState) {
    ++revision;
    publish({ status, error: status.error ?? "" });
  }

  async function send(request: OctopusWindowsComputerUseRequest) {
    if (state.busy && state.busy !== "status" && (request.operation !== "stop" || state.busy === "stop")) return;
    const id = ++requestId, previousRevision = revision;
    publish({ busy: request.operation });
    try {
      if (!transport.windowsComputerUse || !transport.onWindowsComputerUseChanged) throw new Error("The Computer Use connection is unavailable.");
      const status = await transport.windowsComputerUse(request);
      if (id !== requestId) return;
      if (previousRevision === revision) receive(status);
      if (state.status?.error) return;
      if ((request.operation === "stop" || request.operation === "disable")
          && (state.status?.enabled || computerUseActivities(state.status).length)) {
        throw new Error("Octopus could not confirm that computer control stopped. Try Stop again.");
      }
      if (request.operation === "enable" && !state.status?.enabled) {
        throw new Error("Octopus could not confirm that computer use is on.");
      }
      if (request.operation === "revoke" && state.status?.saved.some(app => app.appId === request.appId)) {
        throw new Error("Octopus could not confirm that the saved permissions were removed.");
      }
    } catch (failure) {
      if (id === requestId && (request.operation !== "status" || previousRevision === revision)) {
        publish({ error: failure instanceof Error ? failure.message : String(failure) });
      }
    } finally {
      if (id === requestId) publish({ busy: null });
    }
  }

  return {
    read: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    connect() {
      const unsubscribe = transport.onWindowsComputerUseChanged?.(receive);
      void send({ operation: "status" });
      return () => { ++requestId; unsubscribe?.(); };
    },
    send,
  };
}
