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
export function AboutSection() {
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
      ? `Octopus ${updateState.version} is available. Download the Windows installer and quit Octopus before running it.`
      : `Octopus ${updateState.version} is available on GitHub Releases.`
    : updateState?.status === "up-to-date"
      ? `Octopus ${updateState.currentVersion} is up to date.`
      : updateState?.status === "error"
        ? `${updateState.message}${updateRateLimited && updateRetryAt ? ` Retry after ${new Date(updateRetryAt).toLocaleTimeString()}.` : ""}`
        : !info?.isPackaged
          ? "Development build. Update checks are available in the installed app."
          : windows
            ? "Check GitHub Releases for a newer Windows installer."
            : "Checks GitHub Releases for newer verified macOS builds.";

  return (
    <section className="settings-section">
      <SettingsHeading
        description="Application facts, diagnostics, and local client state."
        title="About & Diagnostics"
      />

      <OcGroup title="Application" description="Read-only facts reported by the current desktop process.">
        <OcCard>
          <FactRow label="Application" value={info?.name ?? "Not reported in this environment"} />
          <FactRow label="Version" value={info ? `${info.version}${info.isPackaged ? "" : " · development"}` : "Not reported"} />
          <FactRow label="Platform" value={windows ? "Windows" : info?.platform ?? "Not reported"} />
          <OcSettingsRow {...settingsTargetProps("about.update-channel")}
            control={(
              <div className="settings-inline-actions">
                {updateState?.status === "available" ? (
                  <>
                    {!windows ? <OcButton onClick={() => void startAppUpdate()} size="sm" variant="primary">
                      Update to v{updateState.version}
                    </OcButton> : null}
                    <OcButton onClick={() => void openReleases(updateState.releaseUrl)} size="sm" variant={windows ? "primary" : "secondary"}>
                      {windows ? "Open release page" : "Release notes"}
                    </OcButton>
                  </>
                ) : (
                  <>
                    {updateState?.status === "up-to-date" ? <OcStatus label="Up to date" tone="success" /> : null}
                    {updateState?.status === "error" ? <OcStatus label="Check failed" tone="warning" /> : null}
                    {!info?.isPackaged ? <OcStatus label="Development build" tone="neutral" /> : null}
                    {info?.isPackaged ? (
                      <OcButton
                        disabled={updateBusy || updateRateLimited}
                        onClick={() => void checkForUpdates()}
                        size="sm"
                        variant="secondary"
                      >
                        {updateBusy ? "Checking…" : "Check for updates"}
                      </OcButton>
                    ) : null}
                    <OcButton onClick={() => void openReleases(updateState?.releasePageUrl)} size="sm" variant="ghost">
                      Releases
                    </OcButton>
                  </>
                )}
              </div>
            )}
            description={updateDescription}
            label="Updates"
          />
          <OcSettingsRow {...settingsTargetProps("about.licenses")}
            control={<OcButton onClick={() => setLicensesOpen(true)} size="sm" variant="secondary">View</OcButton>}
            description="Production dependency licenses and notices generated from the packaged renderer graph."
            label="Open-source licenses"
          />
        </OcCard>
      </OcGroup>

      <OcGroup title="Diagnostics" description="Snapshot facts for support and debugging.">
        <OcCard>
          <OcSettingsRow {...settingsTargetProps("about.diagnostics")}
            control={<OcButton onClick={() => void openReport()}>Report a problem…</OcButton>}
            description="Review, save or copy diagnostics, then open a GitHub issue draft."
            label="Diagnostics report"
          />
          <OcSettingsRow
            control={(
              <div className="settings-inline-actions">
                {doctorState === "complete" ? <OcStatus label={doctorReport?.findings.length ? `${doctorReport.findings.length} finding${doctorReport.findings.length === 1 ? "" : "s"}` : "Passed"} tone={doctorReport?.findings.length ? "warning" : "success"} /> : null}
                <OcButton disabled={doctorState === "running"} onClick={() => void runDoctor()}>
                  {doctorState === "running" ? "Inspecting…" : "Run doctor"}
                </OcButton>
              </div>
            )}
            description="Reads run, ledger, package ownership, receipts, and bound context digests without changing Octopus Home."
            label="Doctor"
          />
          {doctorReport?.findings.map((finding) => (
            <div className="mx-4 my-2 rounded-xl border border-token-border-default bg-token-main-surface-secondary px-4 py-3 text-sm" key={`${finding.code}:${finding.subject}`}>
              <div className="font-medium text-token-foreground">{finding.code} · {finding.subject}</div>
              <div className="mt-1 text-token-text-secondary">{finding.reason}</div>
              <div className="mt-2 text-token-text-secondary"><span className="font-medium text-token-foreground">Next manual step:</span> {finding.next_step}</div>
            </div>
          ))}
          <OcSettingsRow {...settingsTargetProps("about.logs")}
            control={(
              <div className="settings-inline-actions">
                {logsState === "opened" ? <OcStatus label="Opened" tone="success" /> : null}
                <OcButton disabled={logsState === "opening"} onClick={() => void openLogs()}>
                  {logsState === "opening" ? "Opening…" : "Open logs"}
                </OcButton>
              </div>
            )}
            description="Opens the local rotating JSONL log written by the desktop client."
            label="Logs"
          />
          <FactRow label="Projection generation" value={String(generation)} />
        </OcCard>
      </OcGroup>

      <OcGroup title="Runtime facts" description="Read-only facts projected from the desktop and registry.">
        <OcCard>
          <FactRow label="Octopus home" mono value={defaults?.octopusHome || "Not resolved"} />
          <FactRow label="Active registry" mono value={defaults?.registryRoot || providerState.registryRoot || "Not resolved"} />
          <FactRow label="Runtime state" mono value={defaults?.stateRoot || "Not resolved"} />
          <FactRow label="Movement ledger" mono value={defaults?.ledgerPath || "Not resolved"} />
          <FactRow label="Source checkout" mono value={defaults?.repoRoot || providerState.repoRoot || "Not resolved"} />
          <FactRow label="Desktop default endpoint" mono value={defaults?.endpoint || "Not reported"} />
        </OcCard>
      </OcGroup>

      <OcGroup title="Welcome" description="The welcome flow is client state, not runtime state.">
        <OcCard>
          <OcSettingsRow {...settingsTargetProps("about.welcome")}
            control={(
              <div className="settings-inline-actions">
                {welcomeState === "ready" ? <OcStatus label="Ready for next launch" tone="success" /> : null}
                {welcomeState === "error" ? <OcStatus label="Could not reset" tone="danger" /> : null}
                <OcButton onClick={resetWelcome} variant="secondary">Show on next launch</OcButton>
              </div>
            )}
            description="Clears the local completion marker. The welcome window will appear the next time the app launches."
            label="Welcome window"
          />
        </OcCard>
      </OcGroup>
      <OpenSourceLicensesDialog onClose={() => setLicensesOpen(false)} open={licensesOpen} />
    </section>
  );
}
