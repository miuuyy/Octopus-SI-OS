import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import "../icon-glyphs/navigation";
import "../icon-glyphs/shell";
import type { ChatExecutionContext, ChatRun } from "../../chatRuns";
import type { ApplicationCatalogTarget } from "../ApplicationsView";
import { OcMenuItem, OcMenuSeparator } from "../../design-system/components";
import { OcDropdown } from "../../design-system/OcDropdown";
import { subscribeClientCommands } from "../../clientActions";
import { requestDriverFocus } from "../../shell/catalogFocus";
import { clientNavigationDestinations, type ClientNavigationSection } from "../../shell/navigation";
import type { ClientSurfaceDescriptor } from "../../shell/surfaceTypes";
import { ApplicationLogo } from "../applications/ApplicationLogo";
import { dashboardViews } from "./DashboardViewMenu";
import { isFixedDashboardSurfaceId } from "../../shell/clientWorkspaces";
import { Glyph } from "../IconGlyphs";
import { TasksPanel } from "./TasksPanel";

const MENU_CATALOG_LIMIT = 10;

type MenuId = Exclude<ClientNavigationSection, "home" | "inbox">;
type CatalogMenuId = Exclude<MenuId, "tasks">;

export function NavigationMenuBar({
  activeSection,
  activeSurfaceId,
  contexts,
  homeIsDesktop,
  homeRunId,
  runs,
  surfaces,
  pinnedViewIds,
  onNavigate,
  onPinnedViewIdsChange,
  onSelectSurface,
  onTasksOpenChange,
  tasksInMenu,
  tasksNavigation,
}: {
  activeSection: ClientNavigationSection | null;
  activeSurfaceId: string;
  contexts: readonly ChatExecutionContext[];
  homeIsDesktop: boolean;
  homeRunId: string;
  runs: readonly ChatRun[];
  surfaces: readonly ClientSurfaceDescriptor[];
  pinnedViewIds: readonly string[];
  onNavigate: (section: ClientNavigationSection, application?: ApplicationCatalogTarget) => void;
  onPinnedViewIdsChange: (surfaceIds: string[]) => void;
  onSelectSurface: (surfaceId: string) => void;
  onTasksOpenChange: (open: boolean) => void;
  tasksInMenu: boolean;
  tasksNavigation: (done: () => void) => ReactNode;
}) {
  const [openMenu, setOpenMenu] = useState<MenuId | null>(null);
  const barRef = useRef<HTMLElement>(null);
  const destinations = clientNavigationDestinations.filter((destination) =>
    destination.id !== "inbox" && !(homeIsDesktop && destination.id === "home") && surfaces.some((surface) => surface.id === destination.surfaceId));
  const menuIds = destinations.flatMap((destination) => (
    destination.id === "home" || destination.id === "inbox" || (destination.id === "tasks" && !tasksInMenu)
      ? []
      : [destination.id]
  ));
  const working = useMemo(() => runs.filter((run) => run.runId !== homeRunId && !run.archived && run.turnOpen && run.turnState === "working").length, [homeRunId, runs]);
  const tasksAnchor = useRef<HTMLButtonElement>(null);
  const tasksOpen = tasksInMenu && openMenu === "tasks";
  useEffect(() => { onTasksOpenChange(tasksOpen); }, [onTasksOpenChange, tasksOpen]);
  useEffect(() => subscribeClientCommands((command) => {
    if (command === "toggle_sidebar" && tasksInMenu) setOpenMenu((value) => value === "tasks" ? null : "tasks");
  }), [tasksInMenu]);
  const applications = useMemo(() => menuApplications(contexts), [contexts]);
  const drivers = useMemo(() => menuDrivers(contexts), [contexts]);
  const views = useMemo(() => dashboardViews(surfaces, pinnedViewIds), [pinnedViewIds, surfaces]);
  const activeView = activeSection === "dashboard" ? views.find((view) => view.id === activeSurfaceId) : undefined;
  const activeViewPinned = pinnedViewIds.includes(activeSurfaceId);

  const content: Record<CatalogMenuId, ReactNode> = {
    applications: <CatalogMenu
      browseLabel="Browse applications"
      items={applications}
      onBrowse={() => onNavigate("applications", { view: "browse" })}
      onOpen={(applicationId) => onNavigate("applications", { applicationId })}
    />,
    drivers: <CatalogMenu
      browseLabel="Browse drivers"
      items={drivers}
      onBrowse={() => onNavigate("drivers")}
      onOpen={(id) => { requestDriverFocus(id); onNavigate("drivers"); }}
    />,
    dashboard: <>{views.map((view) => <OcMenuItem
      aria-checked={activeSection === "dashboard" && view.id === activeSurfaceId}
      key={view.id}
      label={view.label}
      leadingIcon={view.glyph}
      onClick={() => onSelectSurface(view.id)}
      role="menuitemradio"
      selected={activeSection === "dashboard" && view.id === activeSurfaceId}
    />)}
    {activeView && !isFixedDashboardSurfaceId(activeView.id) ? <>
      <OcMenuSeparator />
      <OcMenuItem
        label={`${activeViewPinned ? "Unpin" : "Pin"} ${activeView.label}`}
        leadingIcon="pin"
        onClick={() => onPinnedViewIdsChange(activeViewPinned ? pinnedViewIds.filter((id) => id !== activeView.id) : [...pinnedViewIds, activeView.id])}
        role="menuitem"
      />
    </> : null}</>,
  };

  const step = (event: KeyboardEvent<HTMLElement>, from: MenuId) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    if (menuIds.length === 0) return;
    event.preventDefault();
    const index = menuIds.indexOf(from) + (event.key === "ArrowRight" ? 1 : -1);
    setOpenMenu(menuIds[(index + menuIds.length) % menuIds.length]);
  };

  return (
    <nav aria-label="App navigation" className="navigation-rail" data-app-navigation-rail="true" onKeyDown={moveBarFocus} ref={barRef}>
      {destinations.map((destination) => {
        const current = !homeIsDesktop && destination.id === activeSection;
        if (destination.id === "home" || destination.id === "inbox") {
          return <button
            aria-current={current ? "page" : undefined}
            aria-label={destination.label}
            className="navigation-menu-item no-drag"
            data-navigation-destination={destination.id}
            key={destination.id}
            onClick={() => { setOpenMenu(null); onNavigate(destination.id); }}
            onPointerEnter={() => setOpenMenu(null)}
            type="button"
          ><Glyph className="icon-xs navigation-menu-glyph" name={current ? destination.selectedGlyph : destination.glyph} size={16} /><span className="navigation-menu-label">{destination.label}</span></button>;
        }
        const id = destination.id;
        if (id === "tasks") {
          return <Fragment key={id}>
            <button
              aria-current={current ? "page" : undefined}
              aria-expanded={tasksInMenu ? tasksOpen : undefined}
              aria-haspopup={tasksInMenu ? "dialog" : undefined}
              aria-label={working > 0 ? `${destination.label}, ${working} working` : destination.label}
              className="navigation-menu-item no-drag"
              data-navigation-destination={id}
              data-state={tasksOpen ? "open" : "closed"}
              onClick={() => {
                if (tasksInMenu) setOpenMenu(tasksOpen ? null : "tasks");
                else { setOpenMenu(null); onNavigate(id); }
              }}
              onKeyDown={(event) => { if (tasksOpen) step(event, id); }}
              onPointerEnter={(event) => { if (openMenu !== null && event.pointerType === "mouse") setOpenMenu(tasksInMenu ? "tasks" : null); }}
              ref={tasksAnchor}
              type="button"
            >
              <Glyph className="icon-xs navigation-menu-glyph" name={current ? destination.selectedGlyph : destination.glyph} size={16} />
              <span className="navigation-menu-label">{destination.label}</span>
              {working > 0 ? <span aria-hidden="true" className="navigation-menu-count">{working}</span> : null}
            </button>
            {tasksOpen ? <TasksPanel anchorRef={tasksAnchor} onClose={() => setOpenMenu((value) => value === "tasks" ? null : value)}>
              {tasksNavigation(() => setOpenMenu(null))}
            </TasksPanel> : null}
          </Fragment>;
        }
        return <BarMenu
          current={current}
          glyph={<Glyph className="icon-xs navigation-menu-glyph" name={current ? destination.selectedGlyph : destination.glyph} size={16} />}
          id={id}
          key={id}
          label={destination.label}
          menuOpen={openMenu !== null}
          onOpenChange={(open) => setOpenMenu((value) => open ? id : value === id ? null : value)}
          onStep={(event) => step(event, id)}
          open={openMenu === id}
        >{content[id]}</BarMenu>;
      })}
    </nav>
  );
}

function BarMenu({ children, current, glyph, id, label, menuOpen, onOpenChange, onStep, open }: {
  children: ReactNode;
  current: boolean;
  glyph: ReactNode;
  id: MenuId;
  label: string;
  menuOpen: boolean;
  onOpenChange: (open: boolean) => void;
  onStep: (event: KeyboardEvent<HTMLElement>) => void;
  open: boolean;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const switching = useRef(false);
  switching.current = menuOpen && !open;
  return <>
    <button
      aria-current={current ? "page" : undefined}
      aria-label={label}
      className="navigation-menu-item no-drag"
      data-navigation-destination={id}
      onClick={() => onOpenChange(!open)}
      onPointerEnter={(event) => { if (menuOpen && event.pointerType === "mouse") onOpenChange(true); }}
      ref={trigger}
      type="button"
    >
      {glyph}
      <span className="navigation-menu-label">{label}</span>
    </button>
    <OcDropdown
      anchorRef={trigger as RefObject<HTMLElement | null>}
      aria-label={label}
      contentWidth="menuWide"
      onCloseAutoFocus={(event) => { if (switching.current) event.preventDefault(); }}
      onKeyDown={onStep}
      onOpenChange={onOpenChange}
      open={open}
      sideOffset={6}
    >{children}</OcDropdown>
  </>;
}

function CatalogMenu({ browseLabel, items, onBrowse, onOpen }: {
  browseLabel: string;
  items: readonly CatalogItem[];
  onBrowse: () => void;
  onOpen: (id: string) => void;
}) {
  return <>
    {items.slice(0, MENU_CATALOG_LIMIT).map((item) => <OcMenuItem key={item.id} label={item.label} leading={item.leading} onClick={() => onOpen(item.id)} role="menuitem" />)}
    {items.length ? <OcMenuSeparator /> : null}
    <OcMenuItem label={browseLabel} onClick={onBrowse} role="menuitem" />
  </>;
}

type CatalogItem = Readonly<{ id: string; label: string; leading?: ReactNode }>;

function menuApplications(contexts: readonly ChatExecutionContext[]): CatalogItem[] {
  const items = new Map<string, CatalogItem>();
  for (const context of contexts) for (const worker of context.workers) for (const application of worker.applications) {
    items.set(application.id, {
      id: application.id,
      label: application.name,
      leading: <ApplicationLogo
        application={{ category: application.category, icon: application.icon, logo_data_url: application.logoDataUrl, logo_dark_data_url: application.logoDarkDataUrl }}
        className="size-4"
        logoSize={16}
      />,
    });
  }
  return sortedItems(items);
}

function menuDrivers(contexts: readonly ChatExecutionContext[]): CatalogItem[] {
  const items = new Map<string, CatalogItem>();
  for (const context of contexts) for (const worker of context.workers) for (const driver of worker.drivers) {
    items.set(driver.name, { id: driver.name, label: readableName(driver.name) });
  }
  return sortedItems(items);
}

function sortedItems(items: ReadonlyMap<string, CatalogItem>): CatalogItem[] {
  return [...items.values()].sort((left, right) => left.label.localeCompare(right.label));
}

function readableName(name: string): string {
  const text = name.replace(/[_-]+/g, " ").trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function moveBarFocus(event: KeyboardEvent<HTMLElement>): void {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key) || event.defaultPrevented || !(event.target instanceof HTMLButtonElement)) return;
  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(".navigation-menu-item"));
  const index = buttons.indexOf(event.target);
  if (index < 0) return;
  event.preventDefault();
  const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
    : (index + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
  buttons[next].focus();
}
