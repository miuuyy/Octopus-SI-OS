import { useEffect, useId, useState, type ReactNode } from "react";
import type { OctopusClientAccessProfile } from "../../electron";
import { OcButton, OcDialog, OcIconButton, OcStatus } from "../../design-system/components";
import { readCameraPermission, requestCameraPermission, type CameraPermission } from "../../gestureRecognition";
import { useGestureShortcutPreferences, useSetGestureShortcutPreferences } from "../../gestureShortcuts";
import { GESTURE_GUIDE } from "./gestureGuide";
import { GestureIllustration, type GestureArtId } from "./GestureIllustration";
import { useTranslate } from "../../i18n/I18nProvider";
import type { MessageKey } from "../../i18n/catalog";

type TourStep = "welcome" | "focus" | "commands";

const STEP_ART: Readonly<Record<TourStep, GestureArtId>> = { welcome: "point", focus: "pinch", commands: "two_finger_swipe_right" };
const STEP_TITLE: Readonly<Record<TourStep, MessageKey>> = {
  welcome: "settings.gestures.tourWelcomeTitle",
  focus: "settings.gestures.tourFocusTitle",
  commands: "settings.gestures.tourCommandsTitle",
};
const STEP_PRIMARY: Readonly<Record<TourStep, MessageKey>> = {
  welcome: "settings.gestures.tourWelcomePrimary",
  focus: "settings.gestures.tourFocusPrimary",
  commands: "settings.gestures.tourCommandsPrimary",
};

export function GestureTourHost({ accessProfile, onOpenSettings }: {
  accessProfile: OctopusClientAccessProfile;
  onOpenSettings: () => void;
}) {
  const preferences = useGestureShortcutPreferences(accessProfile);
  const setPreferences = useSetGestureShortcutPreferences(accessProfile);
  const open = preferences.enabled && !preferences.tourCompleted;
  return (
    <GestureTourDialog
      onComplete={() => setPreferences({ tourCompleted: true })}
      onOpenSettings={() => {
        setPreferences({ tourCompleted: true });
        onOpenSettings();
      }}
      open={open}
    />
  );
}

function GestureTourDialog({ onComplete, onOpenSettings, open }: { onComplete: () => void; onOpenSettings: () => void; open: boolean }) {
  const t = useTranslate();
  const titleId = useId();
  const [step, setStep] = useState<TourStep>("welcome");
  useEffect(() => {
    if (open) setStep("welcome");
  }, [open]);
  const advance = () => {
    if (step === "welcome") setStep("focus");
    else if (step === "focus") setStep("commands");
    else onComplete();
  };
  return (
    <OcDialog ariaLabelledBy={titleId} onClose={onComplete} open={open} size="feature">
      {open ? (
        <div className="relative flex min-h-0 flex-col gap-6 overflow-y-auto pb-8">
          <OcIconButton appearance="dialog-close" className="absolute top-3.5 right-3.5 z-10" glyph="close" label={t("settings.gestures.close")} onClick={onComplete} />
          <div className="flex h-[266px] w-full shrink-0 items-center justify-center bg-surface-secondary">
            <GestureIllustration gesture={STEP_ART[step]} key={step} size="large" />
          </div>
          <div className="flex flex-col items-center gap-6 px-8 text-center">
            <div className="flex flex-col items-center gap-2">
              <h2 className="heading-dialog m-0 font-semibold text-default" id={titleId}>{t(STEP_TITLE[step])}</h2>
              <TourBody step={step} />
            </div>
            <div className="flex flex-wrap items-center justify-center gap-3">
              {step === "welcome" ? <OcButton onClick={onComplete} variant="secondary">{t("settings.gestures.tourSkip")}</OcButton> : null}
              {step === "commands" ? <OcButton onClick={onOpenSettings} variant="secondary">{t("settings.gestures.tourSettings")}</OcButton> : null}
              <OcButton onClick={advance} variant="primary">{t(STEP_PRIMARY[step])}</OcButton>
            </div>
          </div>
        </div>
      ) : null}
    </OcDialog>
  );
}

function TourBody({ step }: { step: TourStep }) {
  const t = useTranslate();
  if (step === "welcome") {
    return (
      <div className="flex w-full flex-col gap-4">
        <TourCopy>{t("settings.gestures.tourWelcomeBody")}</TourCopy>
        <TourCameraAccess />
      </div>
    );
  }
  if (step === "focus") {
    return (
      <div className="flex w-full flex-col gap-2">
        <TourCopy>{t(GESTURE_GUIDE.point.sentenceKey)}</TourCopy>
        <TourCopy>{t(GESTURE_GUIDE.pinch.sentenceKey)}</TourCopy>
      </div>
    );
  }
  return (
    <div className="flex w-full flex-col gap-2">
      <TourCopy>{t("settings.gestures.tourCommandsBody")}</TourCopy>
      <TourCopy>{t(GESTURE_GUIDE.carry.sentenceKey)}</TourCopy>
    </div>
  );
}

function TourCopy({ children }: { children: ReactNode }) {
  return <p className="m-0 text-sm leading-5 text-secondary">{children}</p>;
}

function TourCameraAccess() {
  const t = useTranslate();
  const [permission, setPermission] = useState<CameraPermission | null>(null);
  const [requesting, setRequesting] = useState(false);
  useEffect(() => {
    let disposed = false;
    void readCameraPermission().then((value) => {
      if (!disposed) setPermission(value);
    });
    return () => {
      disposed = true;
    };
  }, []);
  if (!permission) return null;
  if (permission.granted) {
    return <div className="flex justify-center"><OcStatus label={t("settings.gestures.cameraReady")} tone="success" /></div>;
  }
  const denied = permission.status === "denied";
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1 text-start">
        <span className="text-sm font-medium text-default">{t("settings.gestures.allowCamera")}</span>
        <span className="text-xs leading-4 text-secondary">
          {denied
            ? t("settings.gestures.cameraDenied")
            : t("settings.gestures.cameraNeeded")}
        </span>
      </div>
      {denied ? null : (
        <OcButton
          className="justify-center self-center"
          disabled={requesting}
          onClick={() => {
            setRequesting(true);
            void requestCameraPermission().then(setPermission).finally(() => setRequesting(false));
          }}
          variant="secondary"
        >
          {requesting ? t("settings.gestures.requesting") : t("settings.gestures.allowCameraAccess")}
        </OcButton>
      )}
    </div>
  );
}
