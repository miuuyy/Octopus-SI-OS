import type { OctopusClientContext } from "../electron";
import type { WorkspacePaneTabState, WorkspacePaneTarget } from "../shell/clientWindowModel";
import type { ClientSurfaceDescriptor } from "../shell/surfaceTypes";
import { readHomeWidgetInventory, type HomeWidgetControls } from "./homeWidgetControls";

export const CLIENT_OBSERVATION_BYTES = 4 * 1024;
const RIGHT_PANE_TABS = 8;
const RIGHT_PANE_URLS = 3;
const RIGHT_PANE_URL_LENGTH = 300;

export type RightPaneObservation = {
  open: boolean;
  active: string | null;
  tabs: string[];
  operator_browser_urls?: string[];
};

export function observeRightPane(state: { open: boolean; activeTabId: string; tabs: readonly WorkspacePaneTabState[] }): RightPaneObservation {
  const active = state.tabs.find((tab) => tab.id === state.activeTabId);
  const pages = state.tabs.filter((tab) => tab.target.kind === "client_browser");
  const urls = [...new Set((active && pages.includes(active) ? [active, ...pages] : pages)
    .flatMap((tab) => tab.target.kind === "client_browser" && tab.target.url.length <= RIGHT_PANE_URL_LENGTH ? [tab.target.url] : []))]
    .slice(0, RIGHT_PANE_URLS);
  return {
    open: state.open,
    active: state.open && active ? paneContent(active.target) : null,
    tabs: [...new Set(state.tabs.map((tab) => paneContent(tab.target)))].slice(0, RIGHT_PANE_TABS),
    ...(urls.length ? { operator_browser_urls: urls } : {}),
  };
}

function paneContent(target: WorkspacePaneTarget): string {
  if (target.kind === "surface") return target.surfaceId;
  if (target.kind === "worker_environment") return target.target.panelKind ?? "environment";
  return target.kind === "client_browser" ? "operator_browser" : target.kind;
}

export function clientObservationContext(options: HomeWidgetControls & {
  availableSurfaces: readonly ClientSurfaceDescriptor[];
  ready: boolean;
  rightPane?: RightPaneObservation;
}): OctopusClientContext {
  const surfaces = options.availableSurfaces.map(surface => ({
    surface_id: surface.id,
    title: surface.label,
    source_digest: surface.document?.sourceDigest ?? options.extensions.extensions.find(extension =>
      extension.manifest.id === surface.extension?.extensionId)?.sourceDigest ?? null,
    available: true,
  }));
  let widgets: ReturnType<typeof readHomeWidgetInventory> = [];
  let widgetsStatus = "ready";
  if (!options.ready || !options.extensions.hydrated || !options.runId || !options.interfaceId) {
    widgetsStatus = "unavailable";
  } else {
    try { widgets = readHomeWidgetInventory(options); }
    catch { widgetsStatus = "unavailable"; }
  }
  const snapshot = {
    schema: "octopus.client_observation", schema_version: 1, authority: "observation_only",
    ...(options.rightPane ? { right_pane: options.rightPane } : {}),
    surfaces: [] as typeof surfaces, widgets: [] as typeof widgets,
    widgets_status: widgetsStatus, omitted_surfaces: surfaces.length, omitted_widgets: widgets.length,
  };
  const size = () => new TextEncoder().encode(JSON.stringify(snapshot)).length;
  for (let index = 0; index < Math.max(surfaces.length, widgets.length); index += 1) {
    if (index < widgets.length) {
      snapshot.widgets.push(widgets[index]); snapshot.omitted_widgets -= 1;
      if (size() > CLIENT_OBSERVATION_BYTES) { snapshot.widgets.pop(); snapshot.omitted_widgets += 1; }
    }
    if (index < surfaces.length) {
      snapshot.surfaces.push(surfaces[index]); snapshot.omitted_surfaces -= 1;
      if (size() > CLIENT_OBSERVATION_BYTES) { snapshot.surfaces.pop(); snapshot.omitted_surfaces += 1; }
    }
  }
  return [{ name: "client_observation", text: JSON.stringify(snapshot) }];
}
