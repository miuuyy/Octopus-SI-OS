import { useEffect, useRef, useState } from "react";
import { clientCommands, type ClientCommandId } from "../../clientActions";
import { useCustomGestures, customGestureCommandLabel, type CustomGesture } from "../../customGestures";
import type { OctopusClientAccessProfile } from "../../electron";
import type { FingerCurls } from "../../airHandEngine";
import { cancelGestureTrace, revealGestureTrace, startGestureTrace, useGestureTraceStatus, type GestureTraceStatus } from "../../gestureTraceRecorder";
import { GESTURE_GUIDE, type GestureGuideId } from "../gestures/gestureGuide";
import { GestureIllustration } from "../gestures/GestureIllustration";
import { claimGesturePreview, GestureLiveStatus, gesturePreviewNote } from "../gestures/GestureLivePreview";
import { GestureSimulateButtons } from "../gestures/GestureSimulateButtons";
import { useTranslate, type Translate } from "../../i18n/I18nProvider";
import type { MessageKey } from "../../i18n/catalog";
import {
  currentGestureState,
  readCameraPermission,
  refreshGestureCameras,
  requestCameraPermission,
  startGestureRecognition,
  useGestureDevices,
  useGestureRecognitionCoarseState,
  type CameraPermission,
} from "../../gestureRecognition";
import { airHandGestures, defaultAirHandGestureCommand, useGestureShortcutPreferences, useSetGestureShortcutPreferences, type AirHandGestureId, type GestureCommandId } from "../../gestureShortcuts";
import { OcButton, OcCard, OcEmptyState, OcGroup, OcIconButton, OcSelect, OcSettingsRow, OcStatus, OcSwitch, OcTextField } from "../../design-system/components";
import { appToast } from "../../toasts";

const CURL_KEYS: readonly (keyof FingerCurls)[] = ["thumb", "index", "middle", "ring", "little"];
const RECORD_COUNTDOWN_STEPS = 3;
const RECORD_COUNTDOWN_STEP_MS = 700;
const RECORD_CAPTURE_MS = 900;
const RECORD_SAMPLE_MS = 40;
const RECORD_MIN_SAMPLES = 6;
const GESTURE_MIN_CAMERA_FPS = 15;
const SPATIAL_GESTURES: readonly { step: GestureGuideId; actionKey: MessageKey; spatial: boolean }[] = [
  { step: "point", actionKey: "settings.gestures.actionMovesFocus", spatial: false },
  { step: "pinch", actionKey: "settings.gestures.actionPresses", spatial: false },
  { step: "carry", actionKey: "settings.gestures.actionMovesWidget", spatial: true },
  { step: "throw", actionKey: "settings.gestures.actionHidesWidget", spatial: true },
  { step: "resize", actionKey: "settings.gestures.actionResizes", spatial: true },
];
const TRACE_DURATIONS: readonly { value: string; seconds: number }[] = [
  { value: "5000", seconds: 5 },
  { value: "10000", seconds: 10 },
  { value: "20000", seconds: 20 },
  { value: "30000", seconds: 30 },
];
const CURL_LABELS: Record<keyof FingerCurls, MessageKey> = {
  thumb: "settings.gestures.curlThumb",
  index: "settings.gestures.curlIndex",
  middle: "settings.gestures.curlMiddle",
  ring: "settings.gestures.curlRing",
  little: "settings.gestures.curlPinky",
};

export function GestureManager({ accessProfile }: { accessProfile: OctopusClientAccessProfile }) {
  const t = useTranslate();
  const preferences = useGestureShortcutPreferences(accessProfile);
  const setPreferences = useSetGestureShortcutPreferences(accessProfile);
  const devicesView = useGestureDevices();
  const custom = useCustomGestures(accessProfile);
  const [permission, setPermission] = useState<CameraPermission | null>(null);
  const [requesting, setRequesting] = useState(false);
  const [recording, setRecording] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);

  const inlineCanvasRef = useRef<HTMLCanvasElement>(null);
  const pipCanvasRef = useRef<HTMLCanvasElement>(null);
  const previewFrameRef = useRef<HTMLDivElement>(null);
  const [pip, setPip] = useState(false);

  useEffect(() => {
    let disposed = false;
    void readCameraPermission().then((value) => {
      if (!disposed) setPermission(value);
    });
    return () => {
      disposed = true;
    };
  }, []);

  useEffect(() => {
    if (devicesView.phase === "running") void refreshGestureCameras();
  }, [devicesView.phase]);

  const granted = permission?.granted ?? false;
  const cameraLive = devicesView.phase === "running";

  const setMapping = (gesture: AirHandGestureId, command: GestureCommandId) => {
    setPreferences((current) => ({ mappings: { ...current.mappings, [gesture]: command } }));
  };
  const removeBuiltin = (gesture: AirHandGestureId) => {
    const previousMapping = preferences.mappings[gesture];
    const label = airHandGestures.find((candidate) => candidate.id === gesture)?.label ?? gesture;
    setPreferences((current) => ({
      removedBuiltins: [...new Set([...current.removedBuiltins, gesture])],
      mappings: { ...current.mappings, [gesture]: "none" },
    }));
    appToast.info(`Removed ${label}`, 8, {
      dedupeKey: `builtin-gesture-remove:${accessProfile}:${gesture}`,
      action: {
        label: "Undo",
        onSelect: () => setPreferences((current) => current.removedBuiltins.includes(gesture) ? {
          removedBuiltins: current.removedBuiltins.filter((id) => id !== gesture),
          mappings: { ...current.mappings, [gesture]: previousMapping },
        } : {}),
      },
    });
  };
  const restoreBuiltin = (gesture: AirHandGestureId) => {
    setPreferences((current) => ({
      removedBuiltins: current.removedBuiltins.filter((id) => id !== gesture),
      mappings: { ...current.mappings, [gesture]: defaultAirHandGestureCommand(gesture) },
    }));
  };
  const visibleBuiltins = airHandGestures.filter((gesture) => !preferences.removedBuiltins.includes(gesture.id));
  const removedBuiltins = airHandGestures.filter((gesture) => preferences.removedBuiltins.includes(gesture.id));

  useEffect(() => {
    if (!preferences.enabled) {
      setPip(false);
      return;
    }
    const frame = previewFrameRef.current;
    if (!frame) return;
    const observer = new IntersectionObserver(
      ([entry]) => setPip(!entry.isIntersecting),
      { threshold: 0.35 },
    );
    observer.observe(frame);
    return () => observer.disconnect();
  }, [preferences.enabled]);

  useEffect(() => {
    const canvas = pip ? pipCanvasRef.current : inlineCanvasRef.current;
    if (!preferences.enabled || !canvas) return;
    return claimGesturePreview(canvas);
  }, [pip, preferences.enabled]);

  const requestPermission = async () => {
    setRequesting(true);
    try {
      const result = await requestCameraPermission();
      setPermission(result);
      if (result.granted && preferences.enabled) {
        void startGestureRecognition({
          cameraDeviceId: preferences.cameraDeviceId,
          mirrorX: preferences.mirrorX,
          sensitivity: preferences.sensitivity,
        });
      }
    } finally {
      setRequesting(false);
    }
  };

  return (
    <div className="gesture-manager">
      <OcCard>
        <OcSettingsRow
          control={<OcSwitch checked={preferences.enabled} label={t("settings.gestures.enableSwitch")} onCheckedChange={(enabled) => setPreferences({ enabled })} />}
          description={t("settings.gestures.controlDescription")}
          label={t("settings.gestures.control")}
        />
        <OcSettingsRow
          control={<OcButton onClick={() => setPreferences({ enabled: true, tourCompleted: false })} size="sm" variant="secondary">{t("settings.gestures.takeTour")}</OcButton>}
          description={t("settings.gestures.tourDescription")}
          label={t("settings.gestures.gettingStarted")}
        />
      </OcCard>

      <OcGroup title={t("settings.gestures.camera")}>
        <OcCard>
          <OcSettingsRow
            control={granted ? (
              <OcStatus label={t("settings.gestures.allowed")} tone="success" />
            ) : (
              <div className="settings-inline-actions">
                <OcStatus label={permissionLabel(permission, t)} tone={permission?.status === "denied" ? "danger" : "neutral"} />
                <OcButton disabled={requesting || permission?.status === "denied"} onClick={() => void requestPermission()} size="sm">
                  {requesting ? t("settings.gestures.requesting") : t("settings.gestures.allowCameraAccess")}
                </OcButton>
              </div>
            )}
            description={permission?.status === "denied"
              ? t("settings.gestures.cameraDenied")
              : t("settings.gestures.cameraPrivacy")}
            label={t("settings.gestures.cameraAccess")}
          />
          <div className="gesture-camera-setting">
            <div className="gesture-camera-head">
              <div className="gesture-camera-copy">
                <span className="gesture-camera-label">{t("settings.gestures.camera")}</span>
                <span className="gesture-camera-detail">{t("settings.gestures.cameraDetail")}</span>
              </div>
              <div className="settings-inline-actions">
                <OcSelect<string>
                  disabled={!granted}
                  label={t("settings.gestures.gestureCamera")}
                  onChange={(cameraDeviceId) => setPreferences({ cameraDeviceId })}
                  options={[
                    { value: "", label: t("settings.gestures.automatic") },
                    ...devicesView.devices.map((device) => ({ value: device.deviceId, label: device.label })),
                  ]}
                  value={preferences.cameraDeviceId}
                />
                <OcIconButton disabled={!granted} glyph="refresh" label={t("settings.gestures.refreshCameras")} onClick={() => void refreshGestureCameras()} variant="ghost" />
              </div>
            </div>
            {preferences.enabled ? (
              <div className="gesture-preview-inline" ref={previewFrameRef}>
                <canvas ref={inlineCanvasRef} />
                <GestureLiveStatus cameraLive={cameraLive} idleNote={gesturePreviewNote(preferences.enabled, granted, devicesView.phase, t)} mappings={preferences.mappings} />
                {!cameraLive ? (
                  <span className="gesture-preview-note">{gesturePreviewNote(preferences.enabled, granted, devicesView.phase, t)}</span>
                ) : null}
              </div>
            ) : null}
            {preferences.enabled && cameraLive ? <CameraRateNote /> : null}
          </div>
        </OcCard>
      </OcGroup>

      <OcGroup title={t("settings.gestures.optionsGroup")}>
        <OcCard>
          <OcSettingsRow
            control={(
              <OcSelect
                label={t("settings.gestures.gestureResponse")}
                onChange={(sensitivity) => setPreferences({ sensitivity })}
                options={[
                  { value: "responsive", label: t("settings.gestures.responsive") },
                  { value: "balanced", label: t("settings.gestures.balanced") },
                  { value: "deliberate", label: t("settings.gestures.deliberate") },
                ]}
                value={preferences.sensitivity}
              />
            )}
            description={t("settings.gestures.responseDescription")}
            label={t("settings.gestures.response")}
          />
          <OcSettingsRow
            control={<OcSwitch checked={preferences.mirrorX} label={t("settings.gestures.mirrorSwitch")} onCheckedChange={(mirrorX) => setPreferences({ mirrorX })} />}
            description={t("settings.gestures.mirrorDescription")}
            label={t("settings.gestures.mirroring")}
          />
          <OcSettingsRow
            control={<OcSwitch checked={preferences.spatialControl} label={t("settings.gestures.spatialSwitch")} onCheckedChange={(spatialControl) => setPreferences({ spatialControl })} />}
            description={t("settings.gestures.spatialDescription")}
            label={t("settings.gestures.spatialControl")}
          />
        </OcCard>
      </OcGroup>

      <OcGroup
        description={t("settings.gestures.focusGroupDescription")}
        title={t("settings.gestures.focusGroup")}
      >
        <OcCard>
          {SPATIAL_GESTURES.map((gesture) => (
            <OcSettingsRow
              control={<span className="gesture-action-label">{gesture.spatial && !preferences.spatialControl ? t("settings.gestures.off") : t(gesture.actionKey)}</span>}
              description={t(GESTURE_GUIDE[gesture.step].sentenceKey)}
              key={gesture.step}
              label={t(GESTURE_GUIDE[gesture.step].titleKey)}
              leading={<GestureIllustration gesture={GESTURE_GUIDE[gesture.step].art} />}
            />
          ))}
        </OcCard>
      </OcGroup>

      <OcGroup
        actions={<OcButton disabled={!cameraLive || recording} onClick={() => setRecording(true)} size="sm" variant="secondary">{t("settings.gestures.recordGesture")}</OcButton>}
        description={t("settings.gestures.commandGesturesDescription")}
        title={t("settings.gestures.commandGestures")}
      >
        <OcCard>
          {recording ? (
            <GestureRecorder
              onCancel={() => setRecording(false)}
              onMissed={() => {
                setRecording(false);
                appToast.warning("No hand was visible. Keep your hand in the camera preview and record again.");
              }}
              onCaptured={(curls) => {
                setRecording(false);
                const created = custom.add({ name: `Gesture ${custom.gestures.length + 1}`, definition: "", command: "none", curls });
                setEditing(created.id);
              }}
            />
          ) : null}
          {visibleBuiltins.map((gesture) => (
            <OcSettingsRow
              control={(
                <div className="settings-inline-actions">
                  <OcSelect<GestureCommandId>
                    label={t("settings.gestures.selectCommandFor", { name: t(gesture.labelKey) })}
                    onChange={(command) => setMapping(gesture.id, command)}
                    options={[
                      { value: "none", label: t("settings.gestures.noAction") },
                      ...clientCommands.map((command) => ({ value: command.id, label: t(command.labelKey) })),
                    ]}
                    value={preferences.mappings[gesture.id]}
                  />
                  <OcIconButton glyph="trash" label={t("settings.gestures.deleteNamed", { name: t(gesture.labelKey) })} onClick={() => removeBuiltin(gesture.id)} variant="ghost" />
                </div>
              )}
              description={t(gesture.detailKey)}
              key={gesture.id}
              label={t(gesture.labelKey)}
              leading={<GestureIllustration gesture={gesture.id} />}
            />
          ))}
          {custom.gestures.map((gesture) => (
            <CustomGestureRow
              editing={editing === gesture.id}
              gesture={gesture}
              key={gesture.id}
              onEditToggle={() => setEditing(editing === gesture.id ? null : gesture.id)}
              onRemoved={() => {
                if (editing === gesture.id) setEditing(null);
                const removed = custom.remove(gesture.id);
                if (!removed) return;
                appToast.info(t("settings.gestures.removedToast", { name: gesture.name }), 8, {
                  action: { label: t("common.undo"), onSelect: () => custom.restore(removed.gesture, removed.index) },
                  dedupeKey: `custom-gesture-remove:${gesture.id}`,
                });
              }}
              onUpdate={(patch) => custom.update(gesture.id, patch)}
            />
          ))}
          {visibleBuiltins.length === 0 && custom.gestures.length === 0 && !recording ? (
            <OcEmptyState className="min-h-0 py-6" detail={t("settings.gestures.emptyDetail")} size="compact" title={t("settings.gestures.emptyTitle")} />
          ) : null}
          {removedBuiltins.length > 0 ? (
            <div className="gesture-restore-row">
              <span>{t("settings.gestures.removedDefaults")}</span>
              <div className="settings-inline-actions">
                {removedBuiltins.map((gesture) => (
                  <OcButton key={gesture.id} onClick={() => restoreBuiltin(gesture.id)} size="sm" variant="secondary">＋ {t(gesture.labelKey)}</OcButton>
                ))}
              </div>
            </div>
          ) : null}
        </OcCard>
      </OcGroup>

      {accessProfile === "live" ? (
        <OcGroup
          description={t("settings.gestures.diagnosticsDescription")}
          title={t("settings.gestures.diagnostics")}
        >
          <GestureTracePanel cameraLive={cameraLive} />
        </OcGroup>
      ) : null}

      {accessProfile === "lab" ? (
        <OcGroup description={t("settings.gestures.simulateDescription")} title={t("settings.gestures.simulate")}>
          <OcCard>
            <GestureSimulateButtons disabled={!preferences.enabled} />
          </OcCard>
        </OcGroup>
      ) : null}

      {pip && preferences.enabled ? (
        <div className="gesture-preview-pip">
          <canvas ref={pipCanvasRef} />
          <GestureLiveStatus cameraLive={cameraLive} idleNote={gesturePreviewNote(preferences.enabled, granted, devicesView.phase, t)} mappings={preferences.mappings} />
        </div>
      ) : null}
    </div>
  );
}

function GestureTracePanel({ cameraLive }: { cameraLive: boolean }) {
  const status = useGestureTraceStatus();
  const t = useTranslate();
  const [duration, setDuration] = useState("10000");
  const [note, setNote] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const active = status.phase === "countdown" || status.phase === "recording" || status.phase === "saving";
  useEffect(() => {
    if (status.phase !== "countdown" && status.phase !== "recording") return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [status.phase]);
  return (
    <OcCard>
      <OcSettingsRow
        control={(
          <div className="settings-inline-actions">
            <OcSelect<string> disabled={active} label={t("settings.gestures.traceLength")} onChange={setDuration} options={TRACE_DURATIONS.map((option) => ({ value: option.value, label: t("settings.gestures.seconds", { count: option.seconds }) }))} value={duration} />
            {active ? (
              <OcButton onClick={cancelGestureTrace} size="sm" variant="secondary">{t("common.cancel")}</OcButton>
            ) : (
              <OcButton disabled={!cameraLive} onClick={() => startGestureTrace(Number(duration), note.trim())} size="sm">{t("settings.gestures.recordGestureTrace")}</OcButton>
            )}
          </div>
        )}
        description={t("settings.gestures.traceDescription")}
        label={t("settings.gestures.recordGestureTrace")}
      />
      <div className="gesture-trace">
        <OcTextField
          disabled={active}
          label={t("settings.gestures.whatYouWillDo")}
          onChange={(event) => setNote(event.currentTarget.value)}
          placeholder={t("settings.gestures.traceNotePlaceholder")}
          showLabel
          value={note}
        />
        <GestureTraceStatusLine cameraLive={cameraLive} now={now} status={status} />
      </div>
    </OcCard>
  );
}

function GestureTraceStatusLine({ cameraLive, now, status }: { cameraLive: boolean; now: number; status: GestureTraceStatus }) {
  const t = useTranslate();
  if (status.phase === "countdown") {
    return <span className="gesture-trace-status" role="status">{t("settings.gestures.traceCountdown", { seconds: Math.max(1, Math.ceil((status.startsAt - now) / 1000)) })}</span>;
  }
  if (status.phase === "recording") {
    return <span className="gesture-trace-status is-live" role="status">{t("settings.gestures.traceRecording", { seconds: Math.max(0, Math.ceil((status.endsAt - now) / 1000)) })}</span>;
  }
  if (status.phase === "saving") return <span className="gesture-trace-status" role="status">{t("settings.gestures.traceSaving")}</span>;
  if (status.phase === "saved") {
    return (
      <span className="gesture-trace-status" role="status">
        {t("settings.gestures.traceSaved", { filename: status.filename, frames: status.frames })}
        <OcButton
          onClick={() => {
            void revealGestureTrace(status.path).catch((error: unknown) => appToast.warning(error instanceof Error ? error.message : String(error)));
          }}
          size="sm"
          variant="secondary"
        >
          {window.octopusTransport?.platform === "win32" ? t("common.showInFileExplorer") : t("settings.gestures.revealInFinder")}
        </OcButton>
      </span>
    );
  }
  if (status.phase === "error") return <span className="gesture-trace-status is-error" role="status">{status.message}</span>;
  if (!cameraLive) return <span className="gesture-trace-status">{t("settings.gestures.traceIdle")}</span>;
  return null;
}

function CameraRateNote() {
  const t = useTranslate();
  const { cameraFps } = useGestureRecognitionCoarseState();
  if (cameraFps == null || cameraFps >= GESTURE_MIN_CAMERA_FPS) return null;
  return (
    <span className="gesture-camera-rate" role="status">
      {t("settings.gestures.cameraRate", { fps: cameraFps, minimum: GESTURE_MIN_CAMERA_FPS })}
    </span>
  );
}

function GestureRecorder({
  onCancel,
  onCaptured,
  onMissed,
}: {
  onCancel: () => void;
  onCaptured: (curls: FingerCurls) => void;
  onMissed: () => void;
}) {
  const t = useTranslate();
  const [countdown, setCountdown] = useState(RECORD_COUNTDOWN_STEPS);
  const recognition = useGestureRecognitionCoarseState();
  const missedRef = useRef(onMissed);
  missedRef.current = onMissed;
  const capturedRef = useRef(onCaptured);
  capturedRef.current = onCaptured;

  useEffect(() => {
    const samples: FingerCurls[] = [];
    let sampler = 0;
    const ticker = window.setInterval(() => setCountdown((value) => Math.max(0, value - 1)), RECORD_COUNTDOWN_STEP_MS);
    const capture = window.setTimeout(() => {
      window.clearInterval(ticker);
      setCountdown(0);
      sampler = window.setInterval(() => {
        const curls = currentGestureState().hands[0]?.curls;
        if (curls) samples.push(curls);
      }, RECORD_SAMPLE_MS);
    }, RECORD_COUNTDOWN_STEPS * RECORD_COUNTDOWN_STEP_MS);
    const done = window.setTimeout(() => {
      window.clearInterval(sampler);
      const captured = steadyCurls(samples);
      if (captured) capturedRef.current(captured);
      else missedRef.current();
    }, RECORD_COUNTDOWN_STEPS * RECORD_COUNTDOWN_STEP_MS + RECORD_CAPTURE_MS);
    return () => {
      window.clearInterval(ticker);
      window.clearInterval(sampler);
      window.clearTimeout(capture);
      window.clearTimeout(done);
    };
  }, []);

  return (
    <div className="gesture-recorder">
      <div className="gesture-recorder-copy">
        <strong>{t("settings.gestures.holdThePose")}</strong>
        <span>{countdown > 0 ? t("settings.gestures.capturingIn", { count: countdown }) : t("settings.gestures.capturing")}</span>
      </div>
      <div className="gesture-recorder-live">
        {recognition.hands[0] ? <CurlBars curls={recognition.hands[0].curls} /> : <span className="gesture-preview-note">{t("settings.gestures.showOneHand")}</span>}
      </div>
      <OcButton onClick={onCancel} size="sm" variant="secondary">{t("common.cancel")}</OcButton>
    </div>
  );
}

function CustomGestureRow({
  editing,
  gesture,
  onEditToggle,
  onRemoved,
  onUpdate,
}: {
  editing: boolean;
  gesture: CustomGesture;
  onEditToggle: () => void;
  onRemoved: () => void;
  onUpdate: (patch: Partial<Omit<CustomGesture, "id">>) => void;
}) {
  const t = useTranslate();
  return (
    <div className={`gesture-custom-row${editing ? " is-editing" : ""}`}>
      <div className="gesture-custom-main">
        <div className="gesture-custom-pose"><CurlBars curls={gesture.curls} /></div>
        <div className="gesture-custom-copy">
          <span className="gesture-custom-name">{gesture.name}</span>
          <span className="gesture-custom-command">{customGestureCommandLabel(gesture.command, t)}</span>
          {gesture.definition ? <span className="gesture-custom-definition">{gesture.definition}</span> : null}
        </div>
        <div className="settings-inline-actions">
          <OcButton onClick={onEditToggle} size="sm" variant="secondary">{editing ? t("common.done") : t("common.edit")}</OcButton>
          <OcButton onClick={onRemoved} size="sm" variant="secondary" tone="danger">{t("settings.gestures.delete")}</OcButton>
        </div>
      </div>
      {editing ? (
        <div className="gesture-custom-edit">
          <OcTextField label={t("settings.gestures.name")} onChange={(event) => onUpdate({ name: event.currentTarget.value })} showLabel value={gesture.name} />
          <OcTextField label={t("settings.gestures.definition")} onChange={(event) => onUpdate({ definition: event.currentTarget.value })} placeholder={t("settings.gestures.definitionPlaceholder")} showLabel value={gesture.definition} />
          <div className="gesture-field">
            <span>{t("settings.gestures.command")}</span>
            <OcSelect<ClientCommandId | "none">
              label={t("settings.gestures.command")}
              onChange={(command) => onUpdate({ command })}
              options={[
                { value: "none", label: t("settings.gestures.noAction") },
                ...clientCommands.map((command) => ({ value: command.id, label: t(command.labelKey) })),
              ]}
              value={gesture.command}
            />
          </div>
          <OcButton
            onClick={() => {
              const curls = currentGestureState().hands[0]?.curls;
              if (curls) onUpdate({ curls });
            }}
            size="sm"
            variant="secondary"
          >
            {t("settings.gestures.recapture")}
          </OcButton>
        </div>
      ) : null}
    </div>
  );
}

function CurlBars({ curls }: { curls: FingerCurls }) {
  const t = useTranslate();
  return (
    <div className="gesture-curl-bars" role="img" aria-label={t("settings.gestures.fingerPose")}>
      {CURL_KEYS.map((key) => (
        <span className="gesture-curl-bar" key={key} title={t(CURL_LABELS[key])}>
          <span style={{ height: `${Math.round(clampUnit(curls[key]) * 100)}%` }} />
        </span>
      ))}
    </div>
  );
}

function steadyCurls(samples: FingerCurls[]): FingerCurls | null {
  if (samples.length < RECORD_MIN_SAMPLES) return null;
  const median = (key: keyof FingerCurls) => {
    const values = samples.map((sample) => sample[key]).sort((left, right) => left - right);
    const middle = Math.floor(values.length / 2);
    return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
  };
  return { thumb: median("thumb"), index: median("index"), middle: median("middle"), ring: median("ring"), little: median("little") };
}

function clampUnit(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function permissionLabel(permission: CameraPermission | null, t: Translate): string {
  if (!permission) return t("settings.gestures.permissionNotRequested");
  if (permission.status === "denied") return t("settings.gestures.permissionDenied");
  if (permission.status === "restricted") return t("settings.gestures.permissionRestricted");
  return t("settings.gestures.permissionNotRequested");
}
