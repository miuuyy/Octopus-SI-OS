import type { OctopusClientAccessProfile } from "../electron";
import { conversationArea, fitVoiceWidget, type WidgetRect } from "./voiceWidgetPlacement";

export type WidgetPlacedBy = "user" | "octopus";
export type WidgetGeometry = {
  height: number | null;
  stageHeight: number | null;
  stageWidth: number | null;
  width: number | null;
  x: number | null;
  y: number | null;
  z: number;
  slot: "left" | "right" | null;
  placedBy: WidgetPlacedBy | null;
};
export type WidgetStage = { width: number; height: number; reserved: WidgetRect[] };
export type WidgetPlace = { x: number; y: number; width?: number; height?: number };

export const VOICE_WIDGET_LAYOUT_RESET_EVENT = "octopus:voice-widget-layout-reset";
export const WIDGET_EDGE_GAP = 8;
const VOICE_WIDGET_LAYOUT_KEY = "octopus.voice.widget-layout.v3";
const LAB_VOICE_WIDGET_LAYOUT_KEY = "octopus.voice.widget-layout.v4.lab";
const WIDGET_STAGE_KEY = "octopus.voice.widget-stage.v1";
const FALLBACK_SIZE = { width: 260, height: 180 };
let voiceWidgetZ = 1;

export const DEFAULT_WIDGET_GEOMETRY: WidgetGeometry = {
  height: null,
  stageHeight: null,
  stageWidth: null,
  width: null,
  x: null,
  y: null,
  z: 1,
  slot: null,
  placedBy: null,
};

export function raiseVoiceWidget(): number {
  voiceWidgetZ += 1;
  return voiceWidgetZ;
}

export function resetVoiceWidgetLayout(accessProfile: OctopusClientAccessProfile): string | null {
  const storageKey = voiceWidgetLayoutStorageKey(accessProfile);
  const previous = window.localStorage.getItem(storageKey);
  window.localStorage.removeItem(storageKey);
  if (window.localStorage.getItem(storageKey) !== null) throw new Error("Voice widget positions could not be reset.");
  announceLayout(accessProfile);
  return previous;
}

export function restoreVoiceWidgetLayout(accessProfile: OctopusClientAccessProfile, snapshot: string | null): void {
  const storageKey = voiceWidgetLayoutStorageKey(accessProfile);
  if (snapshot === null) window.localStorage.removeItem(storageKey);
  else window.localStorage.setItem(storageKey, snapshot);
  if (window.localStorage.getItem(storageKey) !== snapshot) throw new Error("Voice widget positions could not be restored.");
  announceLayout(accessProfile);
}

export function readWidgetGeometry(documentId: string, accessProfile: OctopusClientAccessProfile): WidgetGeometry {
  try {
    const value = readLayouts(accessProfile)[documentId];
    if (!value || typeof value !== "object") return { ...DEFAULT_WIDGET_GEOMETRY };
    const geometry: WidgetGeometry = {
      height: finiteDimension(value.height),
      stageHeight: finiteDimension(value.stageHeight),
      stageWidth: finiteDimension(value.stageWidth),
      width: finiteDimension(value.width),
      x: finiteCoordinate(value.x),
      y: finiteCoordinate(value.y),
      z: finiteZ(value.z),
      slot: value.slot === "left" || value.slot === "right" ? value.slot : null,
      placedBy: value.placedBy === "user" || value.placedBy === "octopus" ? value.placedBy : null,
    };
    voiceWidgetZ = Math.max(voiceWidgetZ, geometry.z);
    return geometry;
  } catch {
    return { ...DEFAULT_WIDGET_GEOMETRY };
  }
}

export function writeWidgetGeometry(
  documentId: string,
  accessProfile: OctopusClientAccessProfile,
  geometry: WidgetGeometry,
): void {
  try {
    const layouts = readLayouts(accessProfile);
    layouts[documentId] = geometry;
    window.localStorage.setItem(voiceWidgetLayoutStorageKey(accessProfile), JSON.stringify(layouts));
  } catch {}
}

export function measureWidgetStage(stage: HTMLElement): WidgetStage | null {
  const bounds = stage.getBoundingClientRect();
  if (!validWidgetStage(bounds)) return null;
  const reserved = [...(stage.closest(".home-view-transition") ?? stage.closest(".voice-view"))?.querySelectorAll<HTMLElement>("[data-voice-placement-obstacle]") ?? []]
    .map((node): WidgetRect => {
      const rect = node.getBoundingClientRect();
      return { x: rect.left - bounds.left, y: rect.top - bounds.top, width: rect.width, height: rect.height };
    })
    .filter((rect) => rect.width > 0 && rect.height > 0);
  return { width: bounds.width, height: bounds.height, reserved };
}

export function rememberWidgetStage(accessProfile: OctopusClientAccessProfile, stage: WidgetStage): void {
  try {
    window.localStorage.setItem(`${WIDGET_STAGE_KEY}.${accessProfile}`, JSON.stringify(stage));
  } catch {}
}

export function readWidgetStage(accessProfile: OctopusClientAccessProfile): WidgetStage | null {
  const mounted = window.document.querySelector<HTMLElement>(".voice-widget-canvas");
  const live = mounted ? measureWidgetStage(mounted) : null;
  if (live) return live;
  try {
    const saved = JSON.parse(window.localStorage.getItem(`${WIDGET_STAGE_KEY}.${accessProfile}`) || "null");
    if (!finiteDimension(saved?.width) || !finiteDimension(saved?.height) || !Array.isArray(saved.reserved)) return null;
    return { width: saved.width, height: saved.height, reserved: saved.reserved.filter(validRect) };
  } catch {
    return null;
  }
}

export function describeWidgetStage(accessProfile: OctopusClientAccessProfile): WidgetStage | null {
  const stage = readWidgetStage(accessProfile);
  return stage && {
    width: Math.round(stage.width),
    height: Math.round(stage.height),
    reserved: [conversationArea(stage), ...stage.reserved].map(roundRect),
  };
}

export function describeWidgetPlacement(documentId: string, accessProfile: OctopusClientAccessProfile) {
  const geometry = readWidgetGeometry(documentId, accessProfile);
  const stage = readWidgetStage(accessProfile);
  const rect = stage && widgetRect(geometry, stage);
  return rect ? { ...roundRect(rect), placed_by: geometry.placedBy ?? "automatic" } : null;
}

export function placeWidgets(
  accessProfile: OctopusClientAccessProfile,
  places: Array<{ documentId: string; place: WidgetPlace; preferred?: { width: number; height: number } }>,
  visible: readonly string[],
): void {
  if (!places.length) return;
  const stage = readWidgetStage(accessProfile);
  if (!stage) throw new Error("Home widgets have not been shown yet, so their stage is unknown. Change the state without place.");
  const moving = new Set(places.map((entry) => entry.documentId));
  const occupied = visible.filter((id) => !moving.has(id)).flatMap((id) => {
    const rect = widgetRect(readWidgetGeometry(id, accessProfile), stage);
    return rect ? [rect] : [];
  });
  const layouts = readLayouts(accessProfile);
  for (const { documentId, place, preferred } of places) {
    const current = readWidgetGeometry(documentId, accessProfile);
    const size = {
      width: place.width ?? current.width ?? preferred?.width ?? FALLBACK_SIZE.width,
      height: place.height ?? current.height ?? preferred?.height ?? FALLBACK_SIZE.height,
    };
    const position = fitVoiceWidget(stage, { ...size, x: place.x, y: place.y }, occupied, stage.reserved);
    if (!position) {
      throw new Error(`Widget ${documentId} has no free ${Math.round(size.width)}x${Math.round(size.height)} area on Home. Use a smaller size, or move or hide another widget in the same call.`);
    }
    occupied.push({ ...size, ...position });
    layouts[documentId] = { ...current, ...size, ...position,
      stageWidth: stage.width, stageHeight: stage.height, z: raiseVoiceWidget(), placedBy: "octopus" };
  }
  const key = voiceWidgetLayoutStorageKey(accessProfile);
  const next = JSON.stringify(layouts);
  window.localStorage.setItem(key, next);
  if (window.localStorage.getItem(key) !== next) throw new Error("Widget positions could not be saved.");
  announceLayout(accessProfile);
}

export function responsiveWidgetCoordinate(
  coordinate: number | null,
  previousStageSize: number | null,
  previousWidgetSize: number,
  stageSize: number,
  widgetSize: number,
): number {
  const nextTravel = Math.max(0, stageSize - widgetSize - WIDGET_EDGE_GAP * 2);
  if (coordinate == null) return WIDGET_EDGE_GAP;
  if (previousStageSize == null || Math.abs(previousStageSize - stageSize) < 0.5) {
    return clamp(coordinate, WIDGET_EDGE_GAP, WIDGET_EDGE_GAP + nextTravel);
  }
  const previousTravel = Math.max(0, previousStageSize - previousWidgetSize - WIDGET_EDGE_GAP * 2);
  const ratio = previousTravel > 0
    ? clamp((coordinate - WIDGET_EDGE_GAP) / previousTravel, 0, 1)
    : 0;
  return WIDGET_EDGE_GAP + ratio * nextTravel;
}

export function validWidgetStage(bounds: { width: number; height: number }): boolean {
  return Number.isFinite(bounds.width)
    && Number.isFinite(bounds.height)
    && bounds.width > WIDGET_EDGE_GAP * 2
    && bounds.height > WIDGET_EDGE_GAP * 2;
}

function widgetRect(geometry: WidgetGeometry, stage: WidgetStage): WidgetRect | null {
  if (geometry.x == null || geometry.y == null) return null;
  const width = geometry.width ?? FALLBACK_SIZE.width;
  const height = geometry.height ?? FALLBACK_SIZE.height;
  return {
    x: responsiveWidgetCoordinate(geometry.x, geometry.stageWidth, width, stage.width, width),
    y: responsiveWidgetCoordinate(geometry.y, geometry.stageHeight, height, stage.height, height),
    width,
    height,
  };
}

function readLayouts(accessProfile: OctopusClientAccessProfile): Record<string, any> {
  const stored = JSON.parse(window.localStorage.getItem(voiceWidgetLayoutStorageKey(accessProfile)) || "{}");
  return stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
}

function announceLayout(accessProfile: OctopusClientAccessProfile): void {
  window.dispatchEvent(new window.CustomEvent(VOICE_WIDGET_LAYOUT_RESET_EVENT, { detail: { accessProfile } }));
}

function voiceWidgetLayoutStorageKey(accessProfile: OctopusClientAccessProfile): string {
  return accessProfile === "live" ? VOICE_WIDGET_LAYOUT_KEY : LAB_VOICE_WIDGET_LAYOUT_KEY;
}

function validRect(value: unknown): value is WidgetRect {
  const rect = value as WidgetRect | null;
  return Boolean(rect) && [rect!.x, rect!.y, rect!.width, rect!.height].every(Number.isFinite);
}

function roundRect(rect: WidgetRect): WidgetRect {
  return { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
}

function finiteDimension(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function finiteCoordinate(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? clamp(value, 0, 16384) : null;
}

function finiteZ(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? clamp(Math.floor(value), 1, 100000) : 1;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}
