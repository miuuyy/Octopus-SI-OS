import { settingsTargetProps } from "./settingsCatalog";
import { useEffect, useState } from "react";
import { OcButton, OcCard, OcGroup, OcSettingsRow, OcStatus } from "../../design-system/components";
import type { OctopusAppInfo, OctopusClientDoctorReport, OctopusTransportDefaults } from "../../electron";
import { useProjectionGeneration } from "../../projectionLive";
import { appToast, useAppErrorToast } from "../../toasts";
import { resetOnboardingState } from "../../onboarding/onboardingStorage";
import { useAppUpdateState } from "../updates/AppUpdateHost";
import { SettingsHeading } from "./SettingsHeading";
import { OpenSourceLicensesDialog } from "./OpenSourceLicensesDialog";

import { FactRow, useDeclaredProviders } from "./SettingsProviderState";
import { useTranslate } from "../../i18n/I18nProvider";
export function AboutSection() {
  const t = useTranslate();
  const providerState = useDeclaredProviders();
  const generation = useProjectionGeneration();
  const [info, setInfo] = useState<OctopusAppInfo | null>(null);
  const [defaults, setDefaults] = useState<OctopusTransportDefaults | null>(null);
  const [reportError, setReportError] = useState("");
  const [licensesOpen, setLicensesOpen] = useState(false);
  const [logsState, setLogsState] = useState<"idle" | "opening" | "opened" | "error">("idle");
  const [doctorReport, setDoctorReport] = useState<OctopusClientDoctorReport | null>(null);
  const [doctorState, setDoctorState] = useState<"idle" | "running" | "complete" | "error">("idle");
  const [welcomeState, setWelcomeState] = useState<"idle" | "ready" | "error">("idle");
  const windows = window.octopusTransport?.platform === "win32";
  const updateState = useAppUpdateState();
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateNow, setUpdateNow] = useState(() => Date.now());
  const updateRetryAt = updateState?.status === "error" ? updateState.retryAt : undefined;
  useEffect(() => {
    setUpdateNow(Date.now());
    if (!updateRetryAt || updateRetryAt <= Date.now()) return;
    const timer = window.setTimeout(() => setUpdateNow(Date.now()), updateRetryAt - Date.now());
    return () => window.clearTimeout(timer);
  }, [updateRetryAt]);
  useAppErrorToast(welcomeState === "error" ? "Could not reset the welcome screen." : "");
  useAppErrorToast(logsState === "error" ? "Could not open the client logs directory." : "");
  useAppErrorToast(doctorState === "error" ? "Doctor could not inspect the current Octopus Home." : "");
  useAppErrorToast(reportError);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      window.octopusTransport?.appInfo?.() ?? Promise.resolve(null),
      window.octopusTransport?.defaults?.() ?? Promise.resolve(null),
    ])
      .then(([nextInfo, nextDefaults]) => {
        if (cancelled) return;
        setInfo(nextInfo);
        setDefaults(nextDefaults);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  async function openReport() {
    setReportError("");
    try {
      if (!window.octopusTransport?.openProblemReport) throw new Error("Problem reports are available in the desktop app.");
      await window.octopusTransport.openProblemReport();
    } catch (error) { setReportError(error instanceof Error ? error.message : String(error)); }
  }

  async function runDoctor() {
    if (!window.octopusTransport?.runClientDoctor) {
      setDoctorState("error");
      return;
    }
    setDoctorState("running");
    try {
      setDoctorReport(await window.octopusTransport.runClientDoctor());
      setDoctorState("complete");
    } catch {
      setDoctorState("error");
    }
  }

  async function openLogs() {
    if (!window.octopusTransport?.openClientLogs) {
      setLogsState("error");
      return;
    }
    setLogsState("opening");
    try {
      await window.octopusTransport.openClientLogs();
      setLogsState("opened");
    } catch {
      setLogsState("error");
    }
  }

  function resetWelcome() {
    try {
      resetOnboardingState();
      setWelcomeState("ready");
    } catch {
      setWelcomeState("error");
    }
  }

  async function checkForUpdates() {
    if (!window.octopusTransport?.checkForUpdates || updateChecking) return;
    setUpdateChecking(true);
    try {
      await window.octopusTransport.checkForUpdates();
    } catch (error) {
      appToast.danger(error instanceof Error ? error.message : String(error));
    } finally {
      setUpdateChecking(false);
    }
  }

  async function startAppUpdate() {
    if (!window.octopusTransport?.startAppUpdate) return;
    try {
      await window.octopusTransport.startAppUpdate();
    } catch (error) {
      appToast.danger(error instanceof Error ? error.message : String(error));
    }
  }

  async function openReleases(url?: string) {
    try {
      await window.octopusTransport?.openReleasePage?.(url);
    } catch (error) {
      appToast.danger(error instanceof Error ? error.message : String(error));
    }
  }

  const updateBusy = updateChecking
    || updateState?.status === "checking"
    || updateState?.status === "downloading"
    || updateState?.status === "verifying"
    || updateState?.status === "extracting"
    || updateState?.status === "checking_compatibility"
    || updateState?.status === "installing";
  const updateRateLimited = Boolean(updateRetryAt && updateRetryAt > updateNow);
  const updateDescription = updateState?.status === "available"
    ? windows
      ? t("settings.about.updateAvailableWindows", { version: updateState.version })
      : t("settings.about.updateAvailableMac", { version: updateState.version })
    : updateState?.status === "up-to-date"
      ? t("settings.about.updateCurrent", { version: updateState.currentVersion })
      : updateState?.status === "error"
        ? updateRateLimited && updateRetryAt
          ? t("settings.about.updateErrorRetry", { message: updateState.message, time: new Date(updateRetryAt).toLocaleTimeString() })
          : updateState.message
        : !info?.isPackaged
          ? t("settings.about.updateDevelopmentNote")
          : windows
            ? t("settings.about.updateCheckWindows")
            : t("settings.about.updateCheckMac");

  return (
    <section className="settings-section">
      <SettingsHeading
        description={t("settings.about.description")}
        title={t("settings.section.about")}
      />

      <OcGroup title={t("settings.about.applicationGroup")} description={t("settings.about.applicationGroupDescription")}>
        <OcCard>
          <FactRow label={t("settings.about.application")} value={info?.name ?? t("settings.connections.notReportedEnvironment")} />
          <FactRow label={t("settings.about.version")} value={info ? (info.isPackaged ? info.version : t("settings.connections.versionDevelopment", { version: info.version })) : t("settings.connections.notReported")} />
          <FactRow label={t("settings.about.platform")} value={windows ? t("settings.about.windowsPlatform") : info?.platform ?? t("settings.connections.notReported")} />
          <OcSettingsRow {...settingsTargetProps("about.update-channel")}
            control={(
              <div className="settings-inline-actions">
                {updateState?.status === "available" ? (
                  <>
                    {!windows ? <OcButton onClick={() => void startAppUpdate()} size="sm" variant="primary">
                      {t("settings.about.updateToVersion", { version: updateState.version })}
                    </OcButton> : null}
                    <OcButton onClick={() => void openReleases(updateState.releaseUrl)} size="sm" variant={windows ? "primary" : "secondary"}>
                      {windows ? t("settings.about.openReleasePage") : t("settings.about.releaseNotes")}
                    </OcButton>
                  </>
                ) : (
                  <>
                    {updateState?.status === "up-to-date" ? <OcStatus label={t("settings.about.upToDate")} tone="success" /> : null}
                    {updateState?.status === "error" ? <OcStatus label={t("settings.about.checkFailed")} tone="warning" /> : null}
                    {!info?.isPackaged ? <OcStatus label={t("settings.about.developmentBuild")} tone="neutral" /> : null}
                    {info?.isPackaged ? (
                      <OcButton
                        disabled={updateBusy || updateRateLimited}
                        onClick={() => void checkForUpdates()}
                        size="sm"
                        variant="secondary"
                      >
                        {updateBusy ? t("settings.about.checking") : t("settings.about.checkForUpdates")}
                      </OcButton>
                    ) : null}
                    <OcButton onClick={() => void openReleases(updateState?.releasePageUrl)} size="sm" variant="ghost">
                      {t("settings.about.releases")}
                    </OcButton>
                  </>
                )}
              </div>
            )}
            description={updateDescription}
            label={t("settings.about.updates")}
          />
          <OcSettingsRow {...settingsTargetProps("about.licenses")}
            control={<OcButton onClick={() => setLicensesOpen(true)} size="sm" variant="secondary">{t("settings.about.view")}</OcButton>}
            description={t("settings.about.licensesDescription")}
            label={t("settings.licenses.title")}
          />
        </OcCard>
      </OcGroup>

      <OcGroup title={t("settings.about.diagnosticsGroup")} description={t("settings.about.diagnosticsGroupDescription")}>
        <OcCard>
          <OcSettingsRow {...settingsTargetProps("about.diagnostics")}
            control={<OcButton onClick={() => void openReport()}>{t("settings.about.reportProblem")}</OcButton>}
            description={t("settings.about.diagnosticsReportDescription")}
            label={t("settings.about.diagnosticsReport")}
          />
          <OcSettingsRow
            control={(
              <div className="settings-inline-actions">
                {doctorState === "complete" ? <OcStatus label={doctorReport?.findings.length
                  ? t(doctorReport.findings.length === 1 ? "settings.about.findingCount_one" : "settings.about.findingCount_other", { count: doctorReport.findings.length })
                  : t("settings.about.passed")} tone={doctorReport?.findings.length ? "warning" : "success"} /> : null}
                <OcButton disabled={doctorState === "running"} onClick={() => void runDoctor()}>
                  {doctorState === "running" ? t("settings.about.inspecting") : t("settings.about.runDoctor")}
                </OcButton>
              </div>
            )}
            description={t("settings.about.doctorDescription")}
            label={t("settings.about.doctor")}
          />
          {doctorReport?.findings.map((finding) => (
            <div className="mx-4 my-2 rounded-xl border border-token-border-default bg-token-main-surface-secondary px-4 py-3 text-sm" key={`${finding.code}:${finding.subject}`}>
              <div className="font-medium text-token-foreground">{finding.code} · {finding.subject}</div>
              <div className="mt-1 text-token-text-secondary">{finding.reason}</div>
              <div className="mt-2 text-token-text-secondary"><span className="font-medium text-token-foreground">{t("settings.about.nextManualStep")}</span> {finding.next_step}</div>
            </div>
          ))}
          <OcSettingsRow {...settingsTargetProps("about.logs")}
            control={(
              <div className="settings-inline-actions">
                {logsState === "opened" ? <OcStatus label={t("settings.about.opened")} tone="success" /> : null}
                <OcButton disabled={logsState === "opening"} onClick={() => void openLogs()}>
                  {logsState === "opening" ? t("settings.about.opening") : t("settings.about.openLogs")}
                </OcButton>
              </div>
            )}
            description={t("settings.about.logsDescription")}
            label={t("settings.about.logs")}
          />
          <FactRow label={t("settings.about.projectionGeneration")} value={String(generation)} />
        </OcCard>
      </OcGroup>

      <OcGroup title={t("settings.about.runtimeFactsGroup")} description={t("settings.about.runtimeFactsGroupDescription")}>
        <OcCard>
          <FactRow label={t("settings.connections.octopusHome")} mono value={defaults?.octopusHome || t("settings.connections.notResolved")} />
          <FactRow label={t("settings.connections.activeRegistry")} mono value={defaults?.registryRoot || providerState.registryRoot || t("settings.connections.notResolved")} />
          <FactRow label={t("settings.connections.runtimeState")} mono value={defaults?.stateRoot || t("settings.connections.notResolved")} />
          <FactRow label={t("settings.connections.movementLedger")} mono value={defaults?.ledgerPath || t("settings.connections.notResolved")} />
          <FactRow label={t("settings.connections.sourceCheckout")} mono value={defaults?.repoRoot || providerState.repoRoot || t("settings.connections.notResolved")} />
          <FactRow label={t("settings.connections.desktopEndpoint")} mono value={defaults?.endpoint || t("settings.connections.notReported")} />
        </OcCard>
      </OcGroup>

      <OcGroup title={t("settings.about.welcomeGroup")} description={t("settings.about.welcomeGroupDescription")}>
        <OcCard>
          <OcSettingsRow {...settingsTargetProps("about.welcome")}
            control={(
              <div className="settings-inline-actions">
                {welcomeState === "ready" ? <OcStatus label={t("settings.about.readyForNextLaunch")} tone="success" /> : null}
                {welcomeState === "error" ? <OcStatus label={t("settings.about.couldNotReset")} tone="danger" /> : null}
                <OcButton onClick={resetWelcome} variant="secondary">{t("settings.about.showOnNextLaunch")}</OcButton>
              </div>
            )}
            description={t("settings.about.welcomeDescription")}
            label={t("settings.about.welcomeWindow")}
          />
        </OcCard>
      </OcGroup>
      <OpenSourceLicensesDialog onClose={() => setLicensesOpen(false)} open={licensesOpen} />
    </section>
  );
}
