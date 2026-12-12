import { useEffect, useState } from "react";
import { OcButton, OcCard, OcGroup, OcSettingsRow, OcStatus, OcSwitch } from "../../design-system/components";
import { Glyph } from "../IconGlyphs";
import { SettingsHeading } from "./SettingsHeading";
import { SavedApplicationPermissionsSection } from "./SavedPermissionsSection";
import { settingsTargetProps } from "./settingsCatalog";
import { useTranslate } from "../../i18n/I18nProvider";

type ComputerUseStatus = { enabled: boolean; ready: boolean; permissions: Array<{ kind: "screen_capture" | "accessibility"; status: string }> };

export function ComputerUseSettingsSection() {
  const t = useTranslate();
  const [status, setStatus] = useState<ComputerUseStatus | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let cancelled = false;
    const read = async () => {
      try {
        if (!window.octopusTransport?.desktopComputerUseSettings) throw new Error("Computer Use Settings is unavailable.");
        const value = await window.octopusTransport.desktopComputerUseSettings({ operation: "status" });
        if (!cancelled) { setStatus(value); setError(""); }
      } catch (failure) { if (!cancelled) { setStatus(null); setError(failure instanceof Error ? failure.message : String(failure)); } }
    };
    void read();
    const refresh = () => { void read(); };
    window.addEventListener("focus", refresh);
    return () => { cancelled = true; window.removeEventListener("focus", refresh); };
  }, [revision]);

  async function setup() {
    if (busy) return;
    setBusy(true); setError("");
    try {
      if (!window.octopusTransport?.desktopComputerUseSettings) throw new Error("Computer Use Settings is unavailable.");
      await window.octopusTransport.desktopComputerUseSettings({ operation: "setup" });
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setBusy(false); setRevision(value => value + 1); }
  }
  async function toggle(enabled: boolean) {
    if (busy) return;
    setBusy(true); setError("");
    try {
      if (!window.octopusTransport?.desktopComputerUseSettings) throw new Error("Computer Use Settings is unavailable.");
      const value = await window.octopusTransport.desktopComputerUseSettings({ operation: "set_enabled", enabled });
      setStatus(value);
      if (value.enabled && !value.ready) await window.octopusTransport.desktopComputerUseSettings({ operation: "setup" });
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setBusy(false); setRevision(value => value + 1); }
  }

  return <section className="settings-section">
    <SettingsHeading title={t("settings.computerUse.title")} description={t("settings.computerUse.description")} />
    <OcGroup title={t("settings.computerUse.controlGroup")}>
      <OcCard {...settingsTargetProps("computer-use.setup")}>
        <OcSettingsRow label={<span className="flex items-center gap-3"><Glyph name="desktop" size={20} />{t("settings.computerUse.anyApp")}</span>}
          description={t("settings.computerUse.anyAppDescription")}
          control={<div className="settings-inline-actions">
            <OcSwitch label={t("settings.computerUse.enable")} checked={status?.enabled ?? false} disabled={busy || !status} onCheckedChange={enabled => void toggle(enabled)} />
          </div>} />
        {status?.enabled ? <OcSettingsRow label={t("settings.computerUse.permissions")} description={status.ready ? t("settings.computerUse.permissionsReady") : t("settings.computerUse.permissionsNeeded")}
          control={<OcButton disabled={busy} onClick={() => void setup()} variant="secondary">{busy ? t("settings.computerUse.opening") : t("settings.computerUse.manage")}</OcButton>} /> : null}
        {status?.permissions.map(permission => <OcSettingsRow key={permission.kind}
          label={permission.kind === "screen_capture" ? t("settings.computerUse.screenRecording") : t("settings.computerUse.accessibility")}
          control={<OcStatus label={permission.status === "granted" ? t("settings.computerUse.allowed") : t("settings.computerUse.off")} tone={permission.status === "granted" ? "success" : "muted"} />} />)}
      </OcCard>
      {error ? <div className="px-3 text-sm text-token-description-foreground" role="alert"><p>{t("settings.computerUse.unavailable")}</p><details><summary>{t("settings.computerUse.errorDetails")}</summary><p>{error}</p></details>
        <OcButton onClick={() => setRevision(value => value + 1)} variant="ghost" size="sm">{t("settings.computerUse.tryAgain")}</OcButton></div> : null}
    </OcGroup>
    <SavedApplicationPermissionsSection />
  </section>;
}
