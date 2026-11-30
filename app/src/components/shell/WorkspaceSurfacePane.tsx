import { useId, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { OcDropdown } from "../../design-system/OcDropdown";
import {
  paneTabControlId,
  PaneTabStrip,
  type PaneTabContextAction,
  type PaneTabPresentation,
} from "./PaneTabStrip";
import { PaneHeaderButton } from "./PaneHeaderButton";
import { SurfaceRenderBoundary } from "./SurfaceBoundary";
import { WorkspaceCompactTabProvider, type WorkspaceCompactTabDrag } from "./WorkspaceCompactTabContext";
import { WorkspacePaneHeaderActionsProvider } from "./WorkspacePaneHeaderActions";
import { secondaryPaneUsesTabStrip } from "./paneChromeOwnership";
import { useWindowPaneControlsHost } from "./WindowPaneControls";
import { useWorkspacePanePresentation } from "./WorkspacePaneManager";
import { WorkspacePaneActionMenu, WorkspacePaneLauncher, type WorkspacePaneAddAction } from "./WorkspacePaneLauncher";

export type WorkspacePaneTab = PaneTabPresentation & {
  launcher?: boolean;
  showWhenSingle?: boolean;
};

type Props = {
  controlsInWindowHeader?: boolean;
  activeTabId: string;
  addActions: WorkspacePaneAddAction[];
  browserAddressRef?: RefObject<HTMLInputElement | null>;
  canNativeDrag?: (tab: WorkspacePaneTab) => boolean;
  focused: boolean;
  handoffPending?: boolean;
  launcherFocus?: { tabId: string; tick: number };
  newTabShortcut?: string;
  tabs: WorkspacePaneTab[];
  contextActions?: (tab: WorkspacePaneTab) => PaneTabContextAction[];
  onAddAction: (actionId: string) => void;
  onNavigate?: (address: string) => Promise<void>;
  onNewTab?: () => void;
  onClose: () => void;
  onCloseOtherTabs: (tabId: string) => void;
  onCloseTabsToRight: (tabId: string) => void;
  onFocusedChange: (focused: boolean) => void;
  onContextAction?: (actionId: string, tab: WorkspacePaneTab) => void;
  onTabClose: (tabId: string) => void | Promise<void>;
  onTabWindowPointerDown?: (tab: WorkspacePaneTab, event: PointerEvent<HTMLElement>) => void;
  onTabReorder: (activeTabId: string, overTabId: string) => void;
  onTabSelect: (tabId: string) => void;
  children: ReactNode;
};

export function WorkspaceSurfacePane({
  controlsInWindowHeader = false,
  activeTabId,
  addActions,
  browserAddressRef,
  canNativeDrag,
  focused,
  handoffPending,
  launcherFocus,
  newTabShortcut,
  tabs,
  contextActions,
  onAddAction,
  onNavigate,
  onNewTab,
  onClose,
  onCloseOtherTabs,
  onCloseTabsToRight,
  onFocusedChange,
  onContextAction,
  onTabClose,
  onTabWindowPointerDown,
  onTabReorder,
  onTabSelect,
  children,
}: Props) {
  const windowControlsHost = useWindowPaneControlsHost();
  const { compactOverlay, managerId } = useWorkspacePanePresentation();
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [headerActionsHost, setHeaderActionsHost] = useState<HTMLDivElement | null>(null);
  const panelId = useId();
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const headerRef = useRef<HTMLElement>(null);
  const launcherRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const launcherDrafts = useRef(new Map<string, string>());
  const handledLauncherFocus = useRef(0);
  const launcherTabId = tabs.find((tab) => tab.id === activeTabId && tab.launcher)?.id;
  const showLauncher = tabs.length === 0 || Boolean(launcherTabId);
  const wasShowingLauncher = useRef(showLauncher);

  useLayoutEffect(() => {
    const retained = new Set(tabs.filter((tab) => tab.launcher).map((tab) => tab.id));
    for (const id of launcherDrafts.current.keys()) {
      if (!retained.has(id) && id !== "") launcherDrafts.current.delete(id);
    }
  }, [tabs]);

  useLayoutEffect(() => {
    if (!showLauncher || !launcherFocus || launcherFocus.tabId !== activeTabId || launcherFocus.tick === handledLauncherFocus.current) return;
    handledLauncherFocus.current = launcherFocus.tick;
    const input = browserAddressRef?.current;
    if (input && !input.disabled) {
      input.focus({ preventScroll: true });
      input.select();
    } else launcherRef.current?.querySelector<HTMLButtonElement>(".workspace-pane-launcher-edit-button")?.focus({ preventScroll: true });
  }, [activeTabId, browserAddressRef, launcherFocus, showLauncher]);

  useLayoutEffect(() => {
    if (wasShowingLauncher.current && !showLauncher && document.activeElement === document.body) {
      contentRef.current?.focus({ preventScroll: true });
    }
    wasShowingLauncher.current = showLauncher;
  }, [showLauncher]);

  const closeLauncher = () => {
    if (tabs.length === 0) onClose();
    else void Promise.resolve(onTabClose(activeTabId)).then(() => {
      window.requestAnimationFrame(() => {
        if (document.activeElement !== document.body) return;
        const selected = headerRef.current?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]');
        (selected ?? contentRef.current)?.focus({ preventScroll: true });
      });
    });
  };
  const selectAction = (actionId: string) => {
    setAddMenuOpen(false);
    onAddAction(actionId);
  };

  const compactTab = tabs.length === 1 ? tabs[0] : null;
  const tabStripVisible = secondaryPaneUsesTabStrip(tabs);
  const showTabStrip = tabStripVisible || showLauncher;
  const activeTabControlId = showTabStrip && activeTabId ? paneTabControlId(panelId, activeTabId) : undefined;
  const compactTabDrag: WorkspaceCompactTabDrag | null = compactTab && !tabStripVisible ? {
    tabId: compactTab.id,
    onPointerDown: onTabWindowPointerDown && (canNativeDrag?.(compactTab) ?? true) ? (event) => onTabWindowPointerDown(compactTab, event) : undefined,
  } : null;
  const addControl = onNewTab ? (
    <div className="workspace-pane-tab-add no-drag">
      <PaneHeaderButton
        glyph="plus"
        label="New tab"
        shortcut={newTabShortcut}
        buttonRef={addButtonRef}
        onClick={onNewTab}
        onContextMenu={(event) => { event.preventDefault(); setAddMenuOpen(true); }}
      />
    </div>
  ) : null;
  const paneControls = (
    <div className="workspace-pane-tab-controls no-drag">
      {!compactOverlay ? <PaneHeaderButton
        className="workspace-surface-focus"
        glyph={focused ? "restore" : "expand"}
        label={focused ? "Restore split workspace" : "Focus this workspace"}
        onClick={() => onFocusedChange(!focused)}
      /> : null}
      <PaneHeaderButton
        className="workspace-surface-close"
        glyph={controlsInWindowHeader ? "splitPane" : "close"}
        label="Close secondary pane"
        selected={controlsInWindowHeader}
        onClick={onClose}
      />
    </div>
  );
  const header = (
    <header className={`workspace-surface-pane-header draggable${controlsInWindowHeader ? " is-window-header" : ""}`}
      data-pane-role="secondary" data-pane-manager-controls="true" data-pane-manager-id={managerId} inert={handoffPending} ref={headerRef}>
      {showTabStrip ? <PaneTabStrip
        afterSticky={addControl}
        activeTabId={activeTabId}
        ariaLabel="Secondary workspace tabs"
        canNativeDrag={canNativeDrag}
        contextActions={contextActions}
        onCloseOtherTabs={onCloseOtherTabs}
        onCloseTabsToRight={onCloseTabsToRight}
        onContextAction={onContextAction}
        onTabClose={onTabClose}
        onTabWindowPointerDown={onTabWindowPointerDown}
        onTabReorder={onTabReorder}
        onTabSelect={onTabSelect}
        panelId={panelId}
        stretch
        tabs={tabs}
      /> : <div className="workspace-pane-compact-header-spacer" />}
      <div className="workspace-pane-header-actions no-drag" hidden={showLauncher} ref={setHeaderActionsHost} />
      {!showTabStrip ? addControl : null}
      {paneControls}
    </header>
  );

  return (
    <WorkspacePaneHeaderActionsProvider host={controlsInWindowHeader || tabStripVisible ? headerActionsHost : null}>
      <div
        className={`workspace-surface-pane @container/app-shell-detail-panel flex h-full min-h-0 flex-col${showTabStrip ? " has-tab-strip" : " has-compact-chrome"}${controlsInWindowHeader ? " has-window-controls" : ""}${focused ? " is-focused" : ""}`}
        data-app-shell-tabs={showTabStrip || undefined}
        data-pane-role="secondary"
        inert={handoffPending}
      >
        {!controlsInWindowHeader && showTabStrip ? header : !controlsInWindowHeader ? (
          <div className="workspace-surface-pane-compact-chrome">
            {addControl}
            {paneControls}
          </div>
        ) : null}
        {showLauncher ? <div aria-label={activeTabControlId ? undefined : "New tab"} aria-labelledby={activeTabControlId} className="workspace-pane-launcher-host" id={panelId} ref={launcherRef} role="tabpanel">
          <WorkspacePaneLauncher
            actions={addActions}
            addressRef={browserAddressRef}
            initialAddress={launcherDrafts.current.get(launcherTabId ?? "") ?? ""}
            key={launcherTabId ?? ""}
            onAction={selectAction}
            onAddressChange={(address) => launcherDrafts.current.set(launcherTabId ?? "", address)}
            onClose={closeLauncher}
            onNavigate={onNavigate}
          />
        </div> : null}
        <div aria-labelledby={showLauncher ? undefined : activeTabControlId} className="workspace-surface-pane-content relative flex min-h-0 flex-1 flex-col overflow-hidden" hidden={showLauncher} id={showLauncher ? undefined : panelId} inert={showLauncher || undefined} ref={contentRef} role={showTabStrip && !showLauncher ? "tabpanel" : undefined} tabIndex={-1}>
          <WorkspaceCompactTabProvider value={compactTabDrag}>
            <SurfaceRenderBoundary resetKey={activeTabId || "launcher"}>
              {children}
            </SurfaceRenderBoundary>
          </WorkspaceCompactTabProvider>
        </div>

        {controlsInWindowHeader && windowControlsHost ? createPortal(header, windowControlsHost) : null}

        <OcDropdown anchorRef={addButtonRef} align="end" aria-label="New tab" onOpenChange={setAddMenuOpen} open={addMenuOpen && addActions.length > 0} style={{ width: 280 }}>
          <WorkspacePaneActionMenu actions={addActions} onAction={selectAction} />
        </OcDropdown>
      </div>
    </WorkspacePaneHeaderActionsProvider>
  );
}
