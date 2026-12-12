import { Fragment, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode, type Ref } from "react";
import { AnimatePresence, motion } from "motion/react";
import { useShouldReduceMotion } from "../../appearance";
import { Glyph, type GlyphName } from "../IconGlyphs";
import { clientDialogOwnsCommands, formatKeyboardShortcuts, useKeyboardShortcuts } from "../../keyboardShortcuts";
import type { OctopusClientAccessProfile } from "../../electron";
import {
  NATIVE_CONTROL_INSET_DEFAULT_PX,
  TITLEBAR_CLUSTER_GAP_PX,
  TITLEBAR_END_INSET_PX,
  TITLEBAR_SAFE_LEFT_GAP_PX,
  TITLEBAR_TRAY_RIGHT_OFFSET_PX,
  windowsTitlebarLayout,
} from "../../shell/shellMetrics";
import { ShellTooltip } from "./ShellTooltip";

type Props = {
  accessProfile: OctopusClientAccessProfile;
  chromeRevealed?: boolean;
  dock?: ReactNode;
  fullScreen?: boolean;
  inboxOpen?: boolean;
  nativeInset?: number;
  systemTray?: ReactNode;
  onPrimaryActionsHostChange?: (host: HTMLDivElement | null) => void;
  contentDisabled?: boolean;
  primaryPaneBlocked?: boolean;
  settingsOpen?: boolean;
  canNavigateBack: boolean;
  canNavigateForward: boolean;
  homeIsDesktop?: boolean;
  sidebarOpen: boolean;
  sidebarAvailable?: boolean;
  secondaryPaneFocused: boolean;
  secondaryPaneOpen: boolean;
  surfaceActions?: TitlebarSurfaceAction[];
  surfaceContext?: TitlebarSurfaceContext;
  surfaceContextAccessory?: ReactNode;
  surfaceContextRedundant?: boolean;
  surfaceTitle?: string;
  sidebarToggleRef?: Ref<HTMLButtonElement>;
  onSurfaceTitleClick?: () => void;
  onSurfaceContextPointerDown?: (event: PointerEvent<HTMLSpanElement>) => void;
  onNavigateBack: () => void;
  onNavigateForward: () => void;
  onToggleSidebar: () => void;
  onToggleSecondaryPane: () => void;
  onSlotWidthsChange: (widths: { left: number; right: number }) => void;
};

export type TitlebarSurfaceAction = {
  actionId?: string;
  badge?: boolean;
  glyph: GlyphName;
  global?: boolean;
  label: string;
  onClick: () => void;
  pressed?: boolean;
};

export type TitlebarSurfaceContext = {
  glyph?: GlyphName;
  title: string;
};

export function DesktopTitleBar({
  accessProfile,
  chromeRevealed = true,
  dock,
  fullScreen: controlledFullScreen,
  inboxOpen = false,
  nativeInset: controlledNativeInset,
  systemTray,
  onPrimaryActionsHostChange,
  contentDisabled = false,
  primaryPaneBlocked = false,
  settingsOpen = false,
  canNavigateBack,
  canNavigateForward,
  homeIsDesktop = false,
  sidebarOpen,
  sidebarAvailable = true,
  secondaryPaneFocused,
  secondaryPaneOpen,
  surfaceActions = [],
  surfaceContext,
  surfaceContextAccessory,
  surfaceContextRedundant = false,
  surfaceTitle,
  sidebarToggleRef,
  onSurfaceTitleClick,
  onSurfaceContextPointerDown,
  onNavigateBack,
  onNavigateForward,
  onToggleSidebar,
  onToggleSecondaryPane,
  onSlotWidthsChange,
}: Props) {
  const shortcuts = useKeyboardShortcuts(accessProfile);
  const reduceMotion = useShouldReduceMotion();
  const isElectron = Boolean(window.octopusTransport);
  const windows = window.octopusTransport?.platform === "win32";
  const Tools = windows ? WindowsTitlebarTools : Fragment;
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuError, setMenuError] = useState("");
  const [uncontrolledFullScreen, setUncontrolledFullScreen] = useState(false);
  const [uncontrolledNativeInset, setUncontrolledNativeInset] = useState(isElectron && !windows ? NATIVE_CONTROL_INSET_DEFAULT_PX : 0);
  const fullScreen = controlledFullScreen ?? uncontrolledFullScreen;
  const nativeInset = controlledNativeInset ?? uncontrolledNativeInset;
  const hasControlledWindowState = controlledFullScreen !== undefined && controlledNativeInset !== undefined;
  const headerRef = useRef<HTMLElement>(null);
  const controlsRef = useRef<HTMLDivElement>(null);
  const paneActionsRef = useRef<HTMLDivElement>(null);
  const systemTrayRef = useRef<HTMLDivElement>(null);
  const [trayWidth, setTrayWidth] = useState(0);
  const hasSystemTray = Boolean(systemTray);
  const systemOverlayOpen = inboxOpen || settingsOpen;
  const context = systemOverlayOpen || primaryPaneBlocked ? undefined : surfaceContext;
  const contextTransfer = systemOverlayOpen ? undefined : onSurfaceContextPointerDown;

  useEffect(() => {
    const transport = window.octopusTransport;
    if (hasControlledWindowState || !transport) return;
    let cancelled = false;
    void transport.windowState().then((state) => {
      if (!cancelled) {
        setUncontrolledFullScreen(state.fullScreen);
        setUncontrolledNativeInset(state.nativeControlInset);
      }
    });
    const unsubscribe = transport.onWindowStateChanged((state) => {
      setUncontrolledFullScreen(state.fullScreen);
      setUncontrolledNativeInset(state.nativeControlInset);
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [hasControlledWindowState]);

  useEffect(() => {
    const transport = window.octopusTransport;
    if (!transport) return;
    const blocked = systemOverlayOpen || clientDialogOwnsCommands();
    transport.setHistoryNavigationState({ canNavigateBack: !blocked && canNavigateBack, canNavigateForward: !blocked && canNavigateForward });
    const unsubscribeBack = transport.onNavigateBack(() => { if (!systemOverlayOpen && !clientDialogOwnsCommands()) onNavigateBack(); });
    const unsubscribeForward = transport.onNavigateForward(() => { if (!systemOverlayOpen && !clientDialogOwnsCommands()) onNavigateForward(); });
    return () => {
      unsubscribeBack();
      unsubscribeForward();
    };
  }, [canNavigateBack, canNavigateForward, onNavigateBack, onNavigateForward, systemOverlayOpen]);

  useLayoutEffect(() => {
    const controls = controlsRef.current;
    const paneActions = paneActionsRef.current;
    if (!controls || !paneActions) return;

    const measure = () => {
      const header = headerRef.current;
      if (!header) return;
      const headerRect = header.getBoundingClientRect();
      const controlsRect = controls.getBoundingClientRect();
      const paneActionsRect = paneActions.getBoundingClientRect();
      const nextTrayWidth = systemTrayRef.current
        ? Math.ceil(systemTrayRef.current.getBoundingClientRect().width) + TITLEBAR_TRAY_RIGHT_OFFSET_PX
        : 0;
      setTrayWidth((previous) => (previous === nextTrayWidth ? previous : nextTrayWidth));
      const left = (windows
        ? Math.ceil(controlsRect.width) + TITLEBAR_SAFE_LEFT_GAP_PX
        : Math.ceil(controlsRect.right - headerRect.left)) + TITLEBAR_CLUSTER_GAP_PX;
      const right = Math.ceil(paneActionsRect.width + nextTrayWidth + TITLEBAR_END_INSET_PX);
      if (windows) {
        const dockWidth = header.querySelector<HTMLElement>("[data-app-navigation-rail]")?.scrollWidth ?? 0;
        const layout = windowsTitlebarLayout({
          captionWidth: headerRect.width,
          viewportWidth: document.documentElement.clientWidth,
          controls: left,
          tray: nextTrayWidth,
          navigation: dockWidth,
          actions: Math.ceil(paneActionsRect.width),
          fullScreen,
        });
        header.toggleAttribute("data-stacked-tools", layout.stacked);
        header.toggleAttribute("data-tool-strip", layout.strip);
        header.toggleAttribute("data-lower-controls", layout.lowerControls);
        header.style.setProperty("--windows-strip-left", layout.stripLeft + "px");
      }
      onSlotWidthsChange({ left, right });
    };

    measure();
    const observer = new ResizeObserver(measure);
    if (headerRef.current) {
      observer.observe(headerRef.current);
      const navigation = headerRef.current.querySelector<HTMLElement>("[data-app-navigation-rail]");
      if (navigation) observer.observe(navigation);
    }
    observer.observe(controls);
    observer.observe(paneActions);
    if (systemTrayRef.current) observer.observe(systemTrayRef.current);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [
    fullScreen,
    hasSystemTray,
    nativeInset,
    onSlotWidthsChange,
    primaryPaneBlocked,
    secondaryPaneFocused,
    secondaryPaneOpen,
    sidebarAvailable,
    systemOverlayOpen,
    windows,
  ]);

  return (
    <header
      aria-label="Window navigation"
      className={`app-titlebar${chromeRevealed ? " is-chrome-revealed" : " is-chrome-hidden"}${isElectron ? " is-electron" : ""}${fullScreen ? " is-fullscreen" : ""}${secondaryPaneOpen ? " has-secondary-pane" : ""}`}
      ref={headerRef}
      style={{
        "--app-titlebar-safe-left": `${(fullScreen ? 0 : nativeInset) + TITLEBAR_SAFE_LEFT_GAP_PX}px`,
        "--app-titlebar-tray-width": `${trayWidth}px`,
      } as CSSProperties}
    >
      {!fullScreen ? <div aria-hidden="true" className="app-titlebar-drag-region" /> : null}
      <div className="app-titlebar-controls no-drag" ref={controlsRef}>
        {windows ? (
          <ShellTooltip asChild label="Octopus menu" shortcut="Alt">
            <button
              aria-label="Octopus menu"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              className="app-titlebar-action windows-menu-button"
              type="button"
              onClick={(event) => {
                const transport = window.octopusTransport;
                if (menuOpen) return;
                if (!transport?.showWindowsMenu) {
                  setMenuError("The application menu is unavailable.");
                  return;
                }
                const anchor = event.currentTarget.getBoundingClientRect();
                setMenuOpen(true);
                setMenuError("");
                void transport.showWindowsMenu({ x: Math.round(anchor.left), y: Math.ceil(anchor.bottom) })
                  .catch((error) => setMenuError(error instanceof Error ? error.message : String(error)))
                  .finally(() => setMenuOpen(false));
              }}
            >
              <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeLinecap="round">
                <path d="M2 3.5h12M2 8h12M2 12.5h12" />
              </svg>
            </button>
          </ShellTooltip>
        ) : null}
        {menuError ? <button type="button" aria-live="assertive" className="windows-menu-error" onClick={() => setMenuError("")}>{menuError}</button> : null}
        {!systemOverlayOpen && !homeIsDesktop ? (
          <span className="app-titlebar-history">
            <TitlebarButton
              disabled={!canNavigateBack}
              glyph="navigateBack"
              label="Back"
              onClick={onNavigateBack}
              shortcut={formatKeyboardShortcuts(shortcuts.navigate_back ?? [])}
            />
            <TitlebarButton
              disabled={!canNavigateForward}
              glyph="navigateBack"
              glyphClassName="-scale-x-100"
              label="Forward"
              onClick={onNavigateForward}
              shortcut={formatKeyboardShortcuts(shortcuts.navigate_forward ?? [])}
            />
          </span>
        ) : null}
        {!systemOverlayOpen && sidebarAvailable ? <TitlebarButton
          buttonRef={sidebarToggleRef}
          glyph={sidebarOpen ? "sidebarOpen" : "sidebarClosed"}
          label={`${sidebarOpen ? "Hide" : "Show"} sidebar`}
          onClick={onToggleSidebar}
          shortcut={formatKeyboardShortcuts(shortcuts.toggle_sidebar ?? [])}
        /> : null}
      </div>
      <Tools>
        <AnimatePresence initial={false}>
          {dock ? (
            <motion.div
              animate={{ opacity: 1, y: 0 }}
              className="app-titlebar-dock-slot"
              exit={{ opacity: 0, y: -4 }}
              initial={{ opacity: 0, y: -4 }}
              key="top-dock"
              transition={reduceMotion ? { duration: 0 } : { duration: 0.16, ease: [0.23, 1, 0.32, 1] }}
            >
              {dock}
            </motion.div>
          ) : null}
        </AnimatePresence>
        {context ? (
          <div className={`app-titlebar-surface-context-slot${surfaceContextRedundant && !contextTransfer ? " is-redundant" : ""}`}>
            <span
              className={`app-titlebar-surface-context${contextTransfer ? " is-transferable no-drag" : ""}`}
              onPointerDown={contextTransfer}
            >
              {context.glyph ? <Glyph className="icon-xs shrink-0" name={context.glyph} size={15} /> : null}
              <span title={context.title}>{context.title}</span>
              {surfaceContextAccessory}
            </span>
          </div>
        ) : null}
        {!systemOverlayOpen && !primaryPaneBlocked && surfaceTitle ? (
          <div className="app-titlebar-surface-title-inline">
            <button
              aria-label={onSurfaceTitleClick ? `Close ${surfaceTitle}` : surfaceTitle}
              className="app-titlebar-surface-title no-drag"
              onClick={onSurfaceTitleClick}
              type="button"
            >
              {onSurfaceTitleClick ? <Glyph className="icon-2xs" name="chevronUp" size={12} /> : null}
              <span>{surfaceTitle}</span>
            </button>
          </div>
        ) : null}
        <div
          className="app-titlebar-pane-actions no-drag"
          data-pane-role="primary"
          hidden={systemOverlayOpen || primaryPaneBlocked}
          inert={contentDisabled || systemOverlayOpen || primaryPaneBlocked}
          ref={paneActionsRef}
          style={{ right: windows ? "var(--windows-actions-right)" : trayWidth + TITLEBAR_END_INSET_PX }}
        >
          <div className="workspace-pane-header-actions no-drag" ref={onPrimaryActionsHostChange} />
          {(systemOverlayOpen ? [] : surfaceActions).map((surfaceAction) => (
            <TitlebarButton
              actionId={surfaceAction.actionId}
              badge={surfaceAction.badge}
              glyph={surfaceAction.glyph}
              key={surfaceAction.label}
              label={surfaceAction.label}
              onClick={surfaceAction.onClick}
              open={surfaceAction.pressed}
              surfaceAction
            />
          ))}
          {!systemOverlayOpen ? (
            <TitlebarButton
              glyph="splitPane"
              label={secondaryPaneOpen ? "Close secondary pane" : "Open secondary pane"}
              onClick={onToggleSecondaryPane}
              open={secondaryPaneOpen}
              shortcut={formatKeyboardShortcuts(shortcuts.toggle_split ?? [])}
            />
          ) : null}
        </div>
        {systemTray ? (
          <div className="app-titlebar-system-tray no-drag" ref={systemTrayRef}>
            {systemTray}
          </div>
        ) : null}
      </Tools>
    </header>
  );
}

function WindowsTitlebarTools({ children }: { children: ReactNode }) {
  const row = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ previous: false, next: false });

  useLayoutEffect(() => {
    const container = row.current;
    const scroll = viewport.current;
    const content = track.current;
    if (!container || !scroll || !content) return;
    const update = () => {
      const overflow = content.scrollWidth > container.clientWidth && container.clientWidth > 0;
      const previous = overflow && scroll.scrollLeft > 0.5;
      const next = overflow && scroll.scrollLeft + scroll.clientWidth < scroll.scrollWidth - 0.5;
      setEdges(old => old.previous === previous && old.next === next ? old : { previous, next });
    };
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.shiftKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
      if (scroll.scrollWidth <= scroll.clientWidth) return;
      event.preventDefault();
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? scroll.clientWidth
        : event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 28 : 1;
      scroll.scrollLeft += event.deltaY * unit;
    };
    const observer = new ResizeObserver(update);
    observer.observe(container);
    observer.observe(scroll);
    observer.observe(content);
    scroll.addEventListener("scroll", update);
    scroll.addEventListener("wheel", wheel, { passive: false });
    update();
    return () => {
      observer.disconnect();
      scroll.removeEventListener("scroll", update);
      scroll.removeEventListener("wheel", wheel);
    };
  }, []);

  const page = (direction: number) => {
    const scroll = viewport.current;
    if (scroll) scroll.scrollBy({ left: direction * Math.max(28, scroll.clientWidth - 28) });
  };
  const overflow = edges.previous || edges.next;
  return (
    <div className="windows-titlebar-tools" ref={row}>
      {overflow ? <TitlebarButton disabled={!edges.previous} glyph="navigateBack" label="Scroll tools left" onClick={() => page(-1)} /> : null}
      <div className="windows-titlebar-scroll" ref={viewport}>
        <div className="windows-titlebar-track" ref={track}>{children}</div>
      </div>
      {overflow ? <TitlebarButton disabled={!edges.next} glyph="navigateBack" glyphClassName="-scale-x-100" label="Scroll tools right" onClick={() => page(1)} /> : null}
    </div>
  );
}

function TitlebarButton({
  actionId,
  badge = false,
  buttonRef,
  disabled = false,
  glyph,
  glyphClassName,
  label,
  onClick,
  open = false,
  surfaceAction = false,
  shortcut,
}: {
  actionId?: string;
  badge?: boolean;
  buttonRef?: Ref<HTMLButtonElement>;
  disabled?: boolean;
  glyph: GlyphName;
  glyphClassName?: string;
  label: string;
  onClick: () => void;
  open?: boolean;
  surfaceAction?: boolean;
  shortcut?: string;
}) {
  return (
    <ShellTooltip asChild label={label} shortcut={shortcut} disabled={disabled}>
      <button
        aria-label={label}
        className="app-titlebar-action no-drag"
        data-state={open ? "open" : "closed"}
        data-titlebar-action={actionId}
        data-titlebar-surface-action={surfaceAction || undefined}
        disabled={disabled}
        onClick={(event) => {
          event.stopPropagation();
          onClick();
        }}
        onPointerDown={(event) => event.stopPropagation()}
        ref={buttonRef}
        type="button"
      >
        <Glyph className={`icon-xs${glyphClassName ? ` ${glyphClassName}` : ""}`} name={glyph} size={16} />
        {badge ? <i aria-hidden="true" className="app-titlebar-action-badge" /> : null}
      </button>
    </ShellTooltip>
  );
}
