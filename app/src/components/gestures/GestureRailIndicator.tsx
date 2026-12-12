import { useEffect, useRef, useState } from "react";
import { OcMenuItem, OcStatus } from "../../design-system/components";
import { OcDropdown } from "../../design-system/OcDropdown";
import type { OctopusClientAccessProfile } from "../../electron";
import { useGestureDevices, type GestureRecognitionPhase } from "../../gestureRecognition";
import { useGestureShortcutPreferences, useSetGestureShortcutPreferences } from "../../gestureShortcuts";
import { Glyph } from "../IconGlyphs";
import { ShellTooltip } from "../shell/ShellTooltip";
import { claimGesturePreview, GestureLiveStatus, gesturePreviewNote, gestureRecognitionLabel } from "./GestureLivePreview";
import { useTranslate } from "../../i18n/I18nProvider";

export function GestureRailIndicator({ accessProfile, onOpenSettings }: {
  accessProfile: OctopusClientAccessProfile;
  onOpenSettings: () => void;
}) {
  const t = useTranslate();
  const preferences = useGestureShortcutPreferences(accessProfile);
  const setPreferences = useSetGestureShortcutPreferences(accessProfile);
  const { phase } = useGestureDevices();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [canvas, setCanvas] = useState<HTMLCanvasElement | null>(null);
  useEffect(() => canvas ? claimGesturePreview(canvas) : undefined, [canvas]);
  if (!preferences.enabled) return null;
  const label = gestureRecognitionLabel(phase, t);
  return (
    <div className="navigation-rail-item" data-gesture-phase={phase}>
      <ShellTooltip asChild disabled={open} label={t("settings.gestures.railTooltip", { state: label })}>
        <button
          aria-label={t("settings.gestures.railButton", { state: label })}
          className="app-titlebar-action no-drag"
          onClick={() => setOpen(!open)}
          ref={trigger}
          type="button"
        >
          <Glyph className="icon-xs" name="hand" size={16} />
        </button>
      </ShellTooltip>
      <span aria-hidden="true" className="navigation-rail-gesture-state" />
      <OcDropdown align="end" anchorRef={trigger} aria-label={t("settings.gestures.control")} className="gesture-rail-menu" contentWidth="sidebar" onOpenChange={setOpen} open={open} side="bottom" sideOffset={6}>
        <div className="gesture-rail-menu__head">
          <span>{t("settings.gestures.control")}</span>
          <OcStatus label={label} tone={gesturePhaseTone(phase)} />
        </div>
        <div className="gesture-preview-menu">
          <canvas ref={setCanvas} />
          <GestureLiveStatus cameraLive={phase === "running"} idleNote={gesturePreviewNote(true, phase !== "denied", phase, t)} mappings={preferences.mappings} />
        </div>
        <div className="account-menu-separator" role="separator" />
        <OcMenuItem label={t("settings.gestures.gestureSettings")} leadingIcon="settings" onClick={() => { setOpen(false); onOpenSettings(); }} role="menuitem" />
        <OcMenuItem label={t("settings.gestures.turnOff")} leadingIcon="close" onClick={() => { setOpen(false); setPreferences({ enabled: false }); }} role="menuitem" />
      </OcDropdown>
    </div>
  );
}

function gesturePhaseTone(phase: GestureRecognitionPhase): "success" | "danger" | "neutral" {
  if (phase === "running") return "success";
  return phase === "denied" || phase === "error" ? "danger" : "neutral";
}
