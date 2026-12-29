import { OcLoadingRows } from "../../design-system/LoadingSkeleton";
import { useEffect, useState } from "react";
import { OcButton, OcCard, OcDialog, OcDialogFooter, OcDialogHeader, OcGroup, OcSettingsRow } from "../../design-system/components";
import type { OctopusSavedApplicationPermissions, OctopusSavedBrowserPermissions } from "../../electron";
import { useProjectionGeneration } from "../../projectionLive";
import { settingsTargetProps } from "./settingsCatalog";
import { useTranslate } from "../../i18n/I18nProvider";

export function SavedPermissionsSection() {
  const t = useTranslate();
  const generation = useProjectionGeneration();
  const [revision, setRevision] = useState(0);
  const [browser, setBrowser] = useState<OctopusSavedBrowserPermissions | null>(null);
  const [browserError, setBrowserError] = useState("");
  const [browserLoading, setBrowserLoading] = useState(true);
  const [browserBusy, setBrowserBusy] = useState(false);
  useEffect(() => {
    let cancelled = false;
    setBrowserLoading(true); setBrowserError("");
    const read = async () => {
      if (!window.octopusTransport?.browserSavedPermissions) throw new Error("The native browser Settings connection is unavailable.");
      return window.octopusTransport.browserSavedPermissions({ operation: "list" });
    };
    void read().then(value => { if (!cancelled) setBrowser(value); })
      .catch(error => { if (!cancelled) { setBrowser(null); setBrowserError(String(error.message ?? error)); } })
      .finally(() => { if (!cancelled) setBrowserLoading(false); });
    return () => { cancelled = true; };
  }, [generation, revision]);

  async function removeBrowser(id: string) {
    if (!browser || browserBusy) return;
    setBrowserBusy(true); setBrowserError("");
    try {
      if (!window.octopusTransport?.browserSavedPermissions) throw new Error("The native browser Settings connection is unavailable.");
      setBrowser(await window.octopusTransport.browserSavedPermissions({ operation: "remove", home: browser.home, hostGeneration: browser.hostGeneration, id }));
    } catch (error) { setBrowserError(error instanceof Error ? error.message : String(error)); }
    finally { setBrowserBusy(false); }
  }

  return <>
    <OcGroup title={t("settings.permissions.browserGroup")} description={t("settings.permissions.browserGroupDescription")}>
      <OcCard {...settingsTargetProps("access.browser-permissions")}>
        {browserLoading && !browser ? <OcLoadingRows label={t("settings.permissions.browserLoading")} /> : browserError ? <OcSettingsRow label={t("settings.permissions.browserUnavailable")} description={browserError} />
          : browser?.entries.length === 0 ? <OcSettingsRow label={t("settings.permissions.browserEmpty")} /> : browser?.entries.map(entry => <OcSettingsRow key={entry.id}
            label={entry.subject.type === "upload" ? entry.subject.origin : entry.subject.source.id}
            description={t("settings.permissions.savedEntry", {
              kind: t(entry.subject.type === "upload" ? "settings.permissions.kindUpload" : "settings.permissions.kindHistory"),
              decision: t(entry.decision === "accept" ? "settings.permissions.decisionAllowed" : "settings.permissions.decisionDeclined"),
            })}
            control={<OcButton disabled={browserBusy || browserLoading} onClick={() => void removeBrowser(entry.id)} variant="ghost">{t("common.remove")}</OcButton>} />)}
        <OcSettingsRow label={t("settings.permissions.refreshBrowser")} control={<OcButton disabled={browserBusy || browserLoading} onClick={() => setRevision(value => value + 1)}>{t("settings.permissions.refresh")}</OcButton>} />
      </OcCard>
    </OcGroup>
  </>;
}

export function SavedApplicationPermissionsSection() {
  const t = useTranslate();
  const generation = useProjectionGeneration();
  const [revision, setRevision] = useState(0);
  const [applications, setApplications] = useState<OctopusSavedApplicationPermissions | null>(null);
  const [applicationError, setApplicationError] = useState("");
  const [applicationLoading, setApplicationLoading] = useState(true);
  const [applicationBusy, setApplicationBusy] = useState(false);
  const [removing, setRemoving] = useState<{ bundle_id: string; display_name: string } | null>(null);
  useEffect(() => {
    let cancelled = false;
    const read = async () => {
      setApplicationLoading(true);
      try {
        if (!window.octopusTransport?.desktopSavedApplicationPermissions) throw new Error("The Computer Use Settings connection is unavailable.");
        const result = await window.octopusTransport.desktopSavedApplicationPermissions({ operation: "list" });
        if (!cancelled) { setApplications(result); setApplicationError(""); }
      } catch (error) { if (!cancelled) { setApplications(null); setApplicationError(error instanceof Error ? error.message : String(error)); } }
      finally { if (!cancelled) setApplicationLoading(false); }
    };
    const refresh = () => { void read(); };
    void read(); window.addEventListener("focus", refresh);
    return () => { cancelled = true; window.removeEventListener("focus", refresh); };
  }, [generation, revision]);
  async function removeApplication() {
    if (!applications || !removing || applicationBusy) return;
    setApplicationBusy(true); setApplicationError("");
    try {
      if (!window.octopusTransport?.desktopSavedApplicationPermissions) throw new Error("The Computer Use Settings connection is unavailable.");
      setApplications(await window.octopusTransport.desktopSavedApplicationPermissions({ sourceId: applications.sourceId, operation: "remove", bundleId: removing.bundle_id }));
      setRemoving(null); setRevision(value => value + 1);
    } catch (error) { setApplicationError(error instanceof Error ? error.message : String(error)); }
    finally { setApplicationBusy(false); }
  }
  return <>
    <OcGroup title={t("settings.permissions.appGroup")}>
      <OcCard {...settingsTargetProps("access.application-permissions")}>
        {applicationLoading && !applications ? <OcLoadingRows label={t("settings.permissions.appLoading")} />
          : applicationError ? <OcSettingsRow label={t("settings.permissions.appUnavailable")} description={<details><summary>{t("settings.permissions.errorDetails")}</summary>{applicationError}</details>} />
          : applications?.applications.length === 0 ? <OcSettingsRow label={t("settings.permissions.appEmpty")} />
          : applications?.applications.map(item => <OcSettingsRow key={item.bundle_id} label={item.display_name}
            control={<OcButton disabled={applicationBusy || applicationLoading} onClick={() => setRemoving(item)} variant="ghost">{t("common.remove")}</OcButton>} />)}
        {applicationError ? <OcSettingsRow label={t("settings.permissions.checkSavedApps")} control={<OcButton disabled={applicationBusy || applicationLoading} onClick={() => setRevision(value => value + 1)}>{t("settings.permissions.refresh")}</OcButton>} /> : null}
      </OcCard>
    </OcGroup>
    <OcDialog open={removing !== null} onClose={() => { if (!applicationBusy) setRemoving(null); }} size="compact" busy={applicationBusy}>
      <OcDialogHeader title={t("settings.permissions.removeAppTitle", { name: removing?.display_name ?? "" })}
        description={t("settings.permissions.removeAppDescription", { name: removing?.display_name ?? "" })} />
      {applicationError ? <div className="text-sm text-token-error-foreground" role="alert">{applicationError}</div> : null}
      <OcDialogFooter>
        <OcButton disabled={applicationBusy} onClick={() => setRemoving(null)} variant="ghost">{t("common.cancel")}</OcButton>
        <OcButton disabled={applicationBusy} onClick={() => void removeApplication()} tone="danger" variant="primary">{t("common.remove")}</OcButton>
      </OcDialogFooter>
    </OcDialog>
  </>;
}
