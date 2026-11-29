import { useEffect, useState } from "react";
import type { OctopusHomeStorageHealth, OctopusInterfaceFailure, OctopusRuntimeHostState } from "./electron";

export type RuntimeClientState = OctopusRuntimeHostState & {
  available: boolean;
};

const EMPTY_STATE: RuntimeClientState = {
  phase: "probing",
  ready: false,
  available: true,
  ownership: "none",
  pid: null,
  home: "",
  sourceRegistry: "",
  runtimeBinary: "",
  repoRoot: "",
  launchCwd: "",
  launchCommand: "",
  launchEnv: {},
  endpoint: "",
  error: null,
  storageHealth: null,
  interfaceFailures: [],
  updatedAtMs: 0,
};

export function useRuntimeHost(scopeKey = "") {
  const [observation, setObservation] = useState({ scope: scopeKey, state: EMPTY_STATE });

  useEffect(() => {
    let active = true;
    let receivedEvent = false;
    const set = (next: Partial<RuntimeClientState>) => {
      if (active) setObservation({ scope: scopeKey, state: { ...EMPTY_STATE, ...next } });
    };
    const bridge = window.octopusTransport;
    if (!bridge?.bootStatus) {
      set({ phase: "external_preview", ready: true, available: false });
      return;
    }
    const unsubscribe = bridge.onRuntimeHostState?.((next) => {
      receivedEvent = true;
      set(next);
    });
    void bridge.bootStatus().then((next) => {
      if (!receivedEvent) set(next);
    }).catch((error) => {
      if (receivedEvent) return;
      const message = error instanceof Error ? error.message : String(error);
      const accessRequired = /locked or expired|profile lab|profile watch|primary Octopus window/i.test(message);
      set({ phase: accessRequired ? "access_required" : "degraded", error: message, updatedAtMs: Date.now() });
    });
    return () => { active = false; unsubscribe?.(); };
  }, [scopeKey]);

  return observation.scope === scopeKey ? observation.state : EMPTY_STATE;
}

export type RuntimeHostView = ReturnType<typeof useRuntimeHost>;

const EMPTY_HOME_HEALTH = { storageHealth: null, interfaceFailures: [] as OctopusInterfaceFailure[] };

export function useRuntimeHomeHealth(home: string, enabled: boolean): Pick<OctopusRuntimeHostState, "storageHealth" | "interfaceFailures"> {
  const [observation, setObservation] = useState<{ home: string; storageHealth: OctopusHomeStorageHealth | null; interfaceFailures: OctopusInterfaceFailure[] } | null>(null);
  useEffect(() => {
    const bridge = window.octopusTransport;
    if (!enabled || !home || !bridge?.bootStatus) return;
    let active = true;
    let observedEvent = false;
    const apply = (state: OctopusRuntimeHostState) => {
      if (active && state.home === home) setObservation({ home, storageHealth: state.storageHealth, interfaceFailures: state.interfaceFailures });
    };
    const unsubscribe = bridge.onRuntimeHostState?.((state) => { observedEvent = true; apply(state); });
    void bridge.bootStatus().then((state) => { if (!observedEvent) apply(state); }).catch(() => undefined);
    return () => { active = false; unsubscribe?.(); };
  }, [home, enabled]);
  return enabled && observation?.home === home ? observation : EMPTY_HOME_HEALTH;
}
