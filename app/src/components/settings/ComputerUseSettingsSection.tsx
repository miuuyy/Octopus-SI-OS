import { useEffect, useState } from "react";
import { OcButton, OcCard, OcDialog, OcDialogFooter, OcDialogHeader, OcGroup, OcSettingsRow, OcStatus, OcSwitch } from "../../design-system/components";
import { OcLoadingRows } from "../../design-system/LoadingSkeleton";
import { Glyph } from "../IconGlyphs";
import { useWindowsComputerUse } from "../shell/WindowsComputerUse";
import { SettingsHeading } from "./SettingsHeading";
import { SavedApplicationPermissionsSection } from "./SavedPermissionsSection";
import { settingsTargetProps } from "./settingsCatalog";
import { useTranslate } from "../../i18n/I18nProvider";
import { errorText } from "../../errorText";

type ComputerUseStatus = { enabled: boolean; ready: boolean; permissions: Array<{ kind: "screen_capture" | "accessibility"; status: string }> };

export function ComputerUseSettingsSection() {
  return window.octopusTransport?.platform === "win32" ? <WindowsComputerUseSettings /> : <MacComputerUseSettings />;
}

function WindowsComputerUseSettings() {
  const t = useTranslate();
  const control = useWindowsComputerUse();
  const [removingId, setRemovingId] = useState("");
  const status = control?.status;
  const removing = status?.saved.find(app => app.appId === removingId);
  const busy = Boolean(control?.busy);
  const send = control?.send;
  useEffect(() => {
    if (send) void send({ operation: "status" });
  }, [send]);
  return <section className="settings-section">
    <SettingsHeading title={t("settings.computerUse.title")} description={t("settings.computerUse.windowsDescription")} />
    <OcGroup title={t("settings.computerUse.controlGroup")}>
      <OcCard {...settingsTargetProps("computer-use.setup")}>
        <OcSettingsRow label={<span className="flex items-center gap-3"><Glyph name="desktop" size={20} />{t("settings.computerUse.anyApp")}</span>}
          description={t("settings.computerUse.windowsAnyAppDescription")}
          control={<OcSwitch label={t("settings.computerUse.enable")} checked={status?.enabled ?? false} disabled={busy || !status}
            onCheckedChange={enabled => void send?.({ operation: enabled ? "enable" : "disable" })} />} />
        {status?.enabled ? <OcSettingsRow label={t("settings.computerUse.stopLabel")}
          description={t("settings.computerUse.stopDescription")}
          control={<OcButton tone="danger" variant="secondary" disabled={control?.busy === "stop"}
            onClick={() => void send?.({ operation: "stop" })}>{t("settings.computerUse.stopAction")}</OcButton>} /> : null}
        {!control || control.error ? <OcSettingsRow label={status ? t("settings.computerUse.windowsCheckLabel") : t("settings.computerUse.windowsUnavailableLabel")}
          description={<span role="alert" title={control?.error || undefined}>{control?.error ? errorText(control.error, t) : t("settings.computerUse.windowsOpenInLive")}</span>}
          control={control ? <div className="settings-inline-actions">
            {!status ? <OcButton onClick={control.openDrivers} variant="secondary">{t("settings.computerUse.windowsDrivers")}</OcButton> : null}
            <OcButton disabled={busy} onClick={() => void control.send({ operation: "status" })} variant="ghost">{t("settings.computerUse.tryAgain")}</OcButton>
          </div> : undefined} /> : null}
      </OcCard>
    </OcGroup>
    <OcGroup title={t("settings.permissions.appGroup")} description={t("settings.permissions.appGroupDescription")}>
      <OcCard {...settingsTargetProps("access.application-permissions")}>
        {!status ? !control || control.error ? <OcSettingsRow label={t("settings.permissions.appUnavailable")} /> : <OcLoadingRows label={t("settings.permissions.appLoading")} />
          : status.saved.length === 0 ? <OcSettingsRow label={t("settings.permissions.appEmpty")} />
          : status.saved.map(app => <OcSettingsRow key={app.appId} label={<bdi>{app.name}</bdi>}
            description={<>{app.permissions.map(permission => t(permission === "launch" ? "settings.computerUse.permissionLaunch" : "settings.computerUse.permissionWindows")).join(" · ")}
              <bdi className="block break-all">{app.path}</bdi></>}
            control={<OcButton disabled={busy} onClick={() => setRemovingId(app.appId)} variant="ghost">{t("common.remove")}</OcButton>} />)}
      </OcCard>
    </OcGroup>
    <OcDialog open={Boolean(removing)} onClose={() => { if (!busy) setRemovingId(""); }} size="compact" busy={busy}>
      <OcDialogHeader title={t("settings.permissions.removeAppTitle", { name: removing?.name ?? "" })}
        description={t("settings.permissions.windowsRemoveAppDescription")} />
      <OcDialogFooter>
        <OcButton disabled={busy} onClick={() => setRemovingId("")} variant="ghost">{t("common.cancel")}</OcButton>
        <OcButton disabled={busy || !removing} tone="danger" variant="primary" onClick={() => {
          if (!removing) return;
          setRemovingId("");
          void send?.({ operation: "revoke", appId: removing.appId });
        }}>{t("common.remove")}</OcButton>
      </OcDialogFooter>
    </OcDialog>
  </section>;
}

function MacComputerUseSettings() {
  const t = useTranslate();
  const [status, setStatus] = useState<ComputerUseStatus | null>(null);
  const [error, setError] = useState<{ title: string; detail: string } | null>(null);
  const [readError, setReadError] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (busy) return;
    let latest = 0;
    const read = async () => {
      const request = ++latest;
      try {
        if (!window.octopusTransport?.desktopComputerUseSettings) throw new Error("Computer Use Settings is unavailable.");
        const value = await window.octopusTransport.desktopComputerUseSettings({ operation: "status" });
        if (latest === request) { setStatus(value); setReadError(""); }
      } catch (failure) { if (latest === request) { setStatus(null); setReadError(failure instanceof Error ? failure.message : String(failure)); } }
    };
    void read();
    const refresh = () => { void read(); };
    window.addEventListener("focus", refresh);
    return () => { ++latest; window.removeEventListener("focus", refresh); };
  }, [busy, revision]);

  async function configure(enabled?: boolean) {
    if (busy) return;
    setBusy(true); setError(null);
    let opening = enabled === undefined;
    try {
      const settings = window.octopusTransport?.desktopComputerUseSettings;
      if (!settings) throw new Error("Computer Use Settings is unavailable.");
      if (enabled !== undefined) {
        const value = await settings({ operation: "set_enabled", enabled });
        setStatus(value);
        if (!value.enabled || value.ready) return;
      }
      opening = true;
      const result = await settings({ operation: "setup" });
      if (!result?.opened) throw new Error("The permissions window did not open.");
    } catch (failure) {
      setError({
        title: opening ? "Could not open macOS permissions." : enabled ? "Could not confirm computer use is on." : "Could not confirm computer use stopped.",
        detail: failure instanceof Error ? failure.message : String(failure),
      });
    } finally { setBusy(false); setRevision(value => value + 1); }
  }

  return <section className="settings-section">
    <SettingsHeading title={t("settings.computerUse.title")} description={t("settings.computerUse.description")} />
    <OcGroup title={t("settings.computerUse.controlGroup")}>
      <OcCard {...settingsTargetProps("computer-use.setup")}>
        <OcSettingsRow label={<span className="flex items-center gap-3"><Glyph name="desktop" size={20} />{t("settings.computerUse.anyApp")}</span>}
          description={t("settings.computerUse.anyAppDescription")}
          control={<div className="settings-inline-actions">
            <OcSwitch label={t("settings.computerUse.enable")} checked={status?.enabled ?? false} disabled={busy || !status} onCheckedChange={enabled => void configure(enabled)} />
          </div>} />
        {status?.enabled ? <OcSettingsRow label={t("settings.computerUse.permissions")} description={status.ready ? t("settings.computerUse.permissionsReady") : t("settings.computerUse.permissionsNeeded")}
          control={<OcButton disabled={busy} onClick={() => void configure()} variant="secondary">{busy ? t("settings.computerUse.opening") : t("settings.computerUse.manage")}</OcButton>} /> : null}
        {status?.permissions.map(permission => <OcSettingsRow key={permission.kind}
          label={permission.kind === "screen_capture" ? t("settings.computerUse.screenRecording") : t("settings.computerUse.accessibility")}
          control={<OcStatus label={permission.status === "granted" ? t("settings.computerUse.allowed") : t("settings.computerUse.off")} tone={permission.status === "granted" ? "success" : "muted"} />} />)}
      </OcCard>
      {error || readError ? <div className="px-3 text-sm text-token-description-foreground" role="alert">
        <p>{error?.title ?? t("settings.computerUse.unavailable")}</p>
        <details><summary>{t("settings.computerUse.errorDetails")}</summary>{error ? <p title={error.detail}>{errorText(error.detail, t)}</p> : null}{readError ? <p title={readError}>{errorText(readError, t)}</p> : null}</details>
        <OcButton disabled={busy} onClick={() => { setError(null); setRevision(value => value + 1); }} variant="ghost" size="sm">{t("settings.computerUse.tryAgain")}</OcButton></div> : null}
    </OcGroup>
    <SavedApplicationPermissionsSection />
  </section>;
}
