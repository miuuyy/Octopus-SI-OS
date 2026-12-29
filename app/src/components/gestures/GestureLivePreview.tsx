import { useEffect, useState } from "react";
import { clientCommands, type ClientCommandId } from "../../clientActions";
import type { HandPose } from "../../airHandEngine";
import { useGestureFocusView, type GestureFocusActivity } from "../../gestureFocus";
import { attachGesturePreview, useGestureRecognitionCoarseState, type GestureRecognitionPhase } from "../../gestureRecognition";
import { airHandGestures, subscribeAirHandGestures, type AirHandGestureId, type GestureCommandId } from "../../gestureShortcuts";
import { useTranslate, type Translate } from "../../i18n/I18nProvider";
import "./gesturePreview.css";

const RECOGNIZED_GESTURE_MS = 2_200;
const previewClaims: HTMLCanvasElement[] = [];

export function claimGesturePreview(canvas: HTMLCanvasElement): () => void {
  previewClaims.push(canvas);
  attachGesturePreview(canvas);
  return () => {
    previewClaims.splice(previewClaims.indexOf(canvas), 1);
    attachGesturePreview(previewClaims[previewClaims.length - 1] ?? null);
  };
}

export function GestureLiveStatus({ cameraLive, idleNote, mappings }: {
  cameraLive: boolean;
  idleNote: string;
  mappings: Readonly<Record<AirHandGestureId, GestureCommandId>>;
}) {
  const t = useTranslate();
  const recognition = useGestureRecognitionCoarseState();
  const focus = useGestureFocusView();
  const [command, setCommand] = useState<{ gesture: AirHandGestureId; at: number } | null>(null);
  const [now, setNow] = useState(0);
  useEffect(() => subscribeAirHandGestures((gesture) => setCommand({ gesture, at: Date.now() })), []);
  const latestAt = Math.max(command?.at ?? 0, focus.last?.at ?? 0);
  useEffect(() => {
    if (!latestAt) return;
    setNow(Date.now());
    const timer = window.setTimeout(
      () => setNow(Math.max(Date.now(), latestAt + RECOGNIZED_GESTURE_MS)),
      Math.max(0, latestAt + RECOGNIZED_GESTURE_MS - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [latestAt]);
  const activity = recentActivity(command, focus.last, mappings, now, t);
  const hands = [...recognition.hands].sort((left, right) => (left.side === right.side ? 0 : left.side === "left" ? -1 : 1));
  const summary = hands.map((hand) => `${hand.side === "left" ? t("settings.gestures.left") : t("settings.gestures.right")} · ${poseLabel(hand.pose, t)}`).join("  ·  ");
  return (
    <>
      <div className={`gesture-preview-badge${activity ? " is-recognized" : ""}`}>
        {cameraLive ? summary || t("settings.gestures.showHands") : idleNote}
      </div>
      {cameraLive && (activity || focus.target) ? (
        <div className="gesture-preview-activity" role="status">
          {activity ? <span className="gesture-preview-activity__event">{activity}</span> : null}
          {focus.target ? <span className="gesture-preview-activity__focus">{t("settings.gestures.focusTarget", { target: focus.target })}</span> : null}
        </div>
      ) : null}
    </>
  );
}

export function gestureCommandActivity(gesture: AirHandGestureId, mapped: GestureCommandId, t: Translate): string {
  return `${gestureLabel(gesture, t)} → ${mapped === "none" ? t("settings.gestures.noAction") : commandLabel(mapped, t)}`;
}

export function gesturePreviewNote(enabled: boolean, granted: boolean, phase: GestureRecognitionPhase, t: Translate): string {
  if (!enabled) return t("settings.gestures.enableSwitch");
  if (!granted) return t("settings.gestures.allowCameraAccess");
  return gestureRecognitionLabel(phase, t);
}

export function gestureRecognitionLabel(phase: GestureRecognitionPhase, t: Translate): string {
  if (phase === "requesting") return t("settings.gestures.requestingCamera");
  if (phase === "loading") return t("settings.gestures.loadingRecognition");
  if (phase === "running") return t("settings.gestures.cameraActive");
  if (phase === "denied") return t("settings.gestures.permissionDenied");
  if (phase === "error") return t("settings.gestures.unavailable");
  return t("settings.gestures.off");
}

function recentActivity(
  command: { gesture: AirHandGestureId; at: number } | null,
  focus: GestureFocusActivity | null,
  mappings: Readonly<Record<AirHandGestureId, GestureCommandId>>,
  now: number,
  t: Translate,
): string {
  if (command && command.at >= (focus?.at ?? 0)) {
    if (now - command.at >= RECOGNIZED_GESTURE_MS) return "";
    return t("settings.gestures.runsWhenClosed", { event: gestureCommandActivity(command.gesture, mappings[command.gesture], t) });
  }
  if (!focus || now - focus.at >= RECOGNIZED_GESTURE_MS) return "";
  return `${focus.gesture} → ${focus.outcome}`;
}

function gestureLabel(gesture: AirHandGestureId, t: Translate): string {
  const match = airHandGestures.find((candidate) => candidate.id === gesture);
  return match ? t(match.labelKey) : gesture;
}

function commandLabel(command: ClientCommandId, t: Translate): string {
  const match = clientCommands.find((candidate) => candidate.id === command);
  return match ? t(match.labelKey) : command;
}

function poseLabel(pose: HandPose, t: Translate): string {
  if (pose === "point") return t("settings.gestures.posePoint");
  if (pose === "pinch") return t("settings.gestures.posePinch");
  if (pose === "open") return t("settings.gestures.poseOpen");
  if (pose === "two") return t("settings.gestures.poseTwo");
  if (pose === "fist") return t("settings.gestures.poseFist");
  return t("settings.gestures.poseHand");
}
