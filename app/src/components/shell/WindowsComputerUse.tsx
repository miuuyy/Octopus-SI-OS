import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { OcButton } from "../../design-system/components";
import { Glyph } from "../IconGlyphs";
import { useTranslate } from "../../i18n/I18nProvider";
import { errorText } from "../../errorText";
import { computerUseActivities, windowsComputerUseController } from "./windowsComputerUseState";

type Navigation = {
  openRun: (runId: string) => void;
  runTitle: (runId: string) => string;
  openDrivers: () => void;
  openSettings: () => void;
};

type Controller = ReturnType<typeof windowsComputerUseController>;
const ComputerUseContext = createContext<(Navigation & ReturnType<Controller["read"]> & { send: Controller["send"] }) | null>(null);

export function WindowsComputerUseProvider({ live, children, ...navigation }: Navigation & { live: boolean; children: ReactNode }) {
  const [controller] = useState(() => windowsComputerUseController(window.octopusTransport ?? {}));
  const view = useSyncExternalStore(controller.subscribe, controller.read);
  const supported = live && window.octopusTransport?.platform === "win32";
  useEffect(() => {
    if (!supported) return;
    const disconnect = controller.connect();
    const refresh = () => void controller.send({ operation: "status" });
    window.addEventListener("focus", refresh);
    return () => { window.removeEventListener("focus", refresh); disconnect(); };
  }, [controller, supported]);
  if (!supported) return children;
  return <ComputerUseContext.Provider value={{ ...navigation, ...view, send: controller.send }}>{children}</ComputerUseContext.Provider>;
}

export function useWindowsComputerUse() {
  return useContext(ComputerUseContext);
}

export function WindowsComputerUseBar() {
  const t = useTranslate();
  const control = useWindowsComputerUse();
  const activities = computerUseActivities(control?.status ?? null);
  if (!control || !activities.length) return null;
  const target = activities.find(activity => activity.pending) ?? activities[0];
  return <section className="app-shell-computer-use" aria-label={t("shell.windowsComputerUse.computerUse")}>
    <Glyph name="desktop" size={18} />
    <div className="min-w-0 flex-1 text-sm" role="status">
      {activities.map(activity => {
        const title = control.runTitle(activity.runId);
        return <div className="flex min-w-0 items-baseline gap-2" title={`${activity.label} · ${title} (${activity.runId})`}
          key={`${activity.workerEnvironmentId}:${activity.pending}`}>
          <strong className="hidden shrink-0 md:inline">{t("shell.windowsComputerUse.computerUse")}</strong>
          <bdi className="min-w-0 truncate">{activity.label}</bdi>
          <bdi className="max-w-1/3 shrink-0 truncate text-token-description-foreground">{title}</bdi>
        </div>;
      })}
      {control.error ? <div className="truncate" role="alert" title={control.error}>{errorText(control.error, t)}</div> : null}
    </div>
    <OcButton size="sm" variant="secondary" onClick={() => control.openRun(target.runId)}>{target.pending ? t("shell.windowsComputerUse.review") : t("shell.windowsComputerUse.view")}</OcButton>
    <OcButton size="sm" variant="primary" tone="danger" aria-keyshortcuts="Escape" title={t("shell.windowsComputerUse.stopTitle")}
      disabled={control.busy === "stop"} onClick={() => void control.send({ operation: "stop" })}>
      {control.busy === "stop" ? t("shell.windowsComputerUse.stopping") : <>{t("shell.windowsComputerUse.stop")} <kbd className="hidden sm:inline">Esc</kbd></>}
    </OcButton>
  </section>;
}
