import { useCallback, useLayoutEffect, useRef, useState, type SetStateAction } from "react";
import { usePaneTabModel, type PaneTabState } from "./paneTabs";
import type { SecondaryPaneTabState, StoredSecondaryPaneState, WorkspacePaneLayout } from "./operatorShellState";

export type WorkspacePaneState = StoredSecondaryPaneState & { layout: WorkspacePaneLayout };
export type LauncherAddressDraft = { value: string; pending: boolean; error: string };

type LauncherAddressEntry = { scope: string; tabId: string; draft: LauncherAddressDraft };
const emptyLauncherAddress: LauncherAddressDraft = { value: "", pending: false, error: "" };
const launcherAddressKey = (scope: string, tabId: string) => JSON.stringify([scope, tabId]);

export function workspacePaneHasLauncher(state: WorkspacePaneState | undefined, tabId: string): boolean {
  if (!state) return false;
  if (!tabId) return state.open && state.tabs.length === 0;
  return state.tabs.some((tab) => tab.id === tabId && tab.target.kind === "launcher");
}

export function useWorkspacePaneState(scope: string, initialState: WorkspacePaneState) {
  const [states, setStates] = useState<Record<string, WorkspacePaneState>>({});
  const state = states[scope] ?? initialState;
  const statesRef = useRef(states);
  statesRef.current = { ...states, [scope]: state };
  const [launcherAddresses, setLauncherAddresses] = useState(() => new Map<string, LauncherAddressEntry>());
  const launcherAddressesRef = useRef(launcherAddresses);
  const getLauncherAddressAt = useCallback((key: string, tabId: string) => {
    if (!workspacePaneHasLauncher(statesRef.current[key], tabId)) return undefined;
    return launcherAddressesRef.current.get(launcherAddressKey(key, tabId))?.draft ?? emptyLauncherAddress;
  }, []);
  const setLauncherAddressAt = useCallback((key: string, tabId: string, draft: LauncherAddressDraft) => {
    const pane = statesRef.current[key];
    if (!workspacePaneHasLauncher(pane, tabId)) return;
    // A restored pane can receive an address before its first tab or layout change.
    setStates((current) => current[key] ? current : { ...current, [key]: pane });
    const next = new Map(launcherAddressesRef.current);
    next.set(launcherAddressKey(key, tabId), { scope: key, tabId, draft });
    launcherAddressesRef.current = next;
    setLauncherAddresses(next);
  }, []);
  useLayoutEffect(() => {
    const current = launcherAddressesRef.current;
    if (!current.size) return;
    const next = new Map([...current].filter(([, entry]) => workspacePaneHasLauncher(statesRef.current[entry.scope], entry.tabId)));
    if (next.size === current.size) return;
    launcherAddressesRef.current = next;
    setLauncherAddresses(next);
  }, [scope, state, states]);
  const launcherAddress = launcherAddresses.get(launcherAddressKey(scope, state.activeTabId))?.draft ?? emptyLauncherAddress;
  const getStates = useCallback(() => statesRef.current, []);
  const getStateAt = useCallback((key: string) => statesRef.current[key], []);
  const setStateAt = useCallback((key: string, update: SetStateAction<WorkspacePaneState>) => {
    setStates((current) => {
      const previous = current[key] ?? statesRef.current[key];
      if (typeof update === "function" && !previous) throw new Error("Workspace pane state is unavailable");
      const next = typeof update === "function" ? update(previous) : update;
      return next === previous ? current : { ...current, [key]: next };
    });
  }, []);
  const getState = useCallback(() => statesRef.current[scope] ?? initialState, [initialState, scope]);
  const setState = useCallback((update: SetStateAction<WorkspacePaneState>) => {
    setStates((current) => {
      const previous = current[scope] ?? initialState;
      const next = typeof update === "function" ? update(previous) : update;
      return next === previous ? current : { ...current, [scope]: next };
    });
  }, [initialState, scope]);
  const setTabState = useCallback((update: SetStateAction<PaneTabState<SecondaryPaneTabState>>) => {
    setState((current) => {
      const next = typeof update === "function" ? update(current) : update;
      return next === current ? current : { ...current, ...next };
    });
  }, [setState]);
  const tabs = usePaneTabModel<SecondaryPaneTabState>([state, setTabState]);
  const setOpen = useCallback((open: boolean) => setState((current) => ({
    ...current, open, layout: open ? current.layout : { ...current.layout, focused: false, activePane: "primary" },
  })), [setState]);
  const setFocused = useCallback((focused: boolean) => setState((current) => ({ ...current, layout: { ...current.layout, focused } })), [setState]);
  const setActivePane = useCallback((activePane: WorkspacePaneLayout["activePane"]) => setState((current) => (
    current.layout.activePane === activePane ? current : { ...current, layout: { ...current.layout, activePane } }
  )), [setState]);
  const setSidebarOpen = useCallback((sidebarOpen: boolean) => setState((current) => ({ ...current, layout: { ...current.layout, sidebarOpen } })), [setState]);
  const setSidebarWidth = useCallback((sidebarWidth: number) => setState((current) => ({ ...current, layout: { ...current.layout, sidebarWidth } })), [setState]);
  const setWidthPercent = useCallback((widthPercent: number) => setState((current) => ({ ...current, layout: { ...current.layout, widthPercent } })), [setState]);
  return { state, tabs, launcherAddress, getLauncherAddressAt, setLauncherAddressAt, getState, getStateAt, getStates, setStateAt, setState, setOpen, setFocused, setActivePane, setSidebarOpen, setSidebarWidth, setWidthPercent };
}
