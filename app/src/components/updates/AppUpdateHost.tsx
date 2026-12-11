import { useEffect, useState } from "react";
import { OcButton } from "../../design-system/components";
import type {
  OctopusAppUpdateState,
  OctopusClientAccessProfile,
  OctopusPreviousHomeRecord,
} from "../../electron";
import { appToast } from "../../toasts";
import { Glyph } from "../IconGlyphs";
import { OctopusLoadingLogo } from "../OctopusLoadingLogo";

const DISMISSED_VERSION_KEY = "octopus.update.dismissed-version.v1";

export function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes)} B`;
}

export function migrationPromptForPreviousHome(previousHome: string, toVersion?: string): string {
  const versionSuffix = toVersion ? ` after updating to Octopus ${toVersion}` : "";
  return `My previous Octopus Home was preserved at ${previousHome}${versionSuffix}. Please inspect it and help me migrate the projects, notes, preferences, and custom files I want into my new Home.`;
}

function readDismissedVersion(): string {
  try {
    return window.localStorage.getItem(DISMISSED_VERSION_KEY) ?? "";
  } catch {
    return "";
  }
}

function saveDismissedVersion(version: string) {
  try {
    if (version) window.localStorage.setItem(DISMISSED_VERSION_KEY, version);
    else window.localStorage.removeItem(DISMISSED_VERSION_KEY);
  } catch {}
}

export function useAppUpdateState(): OctopusAppUpdateState | null {
  const [state, setState] = useState<OctopusAppUpdateState | null>(null);

  useEffect(() => {
    const transport = window.octopusTransport;
    if (!transport?.updateState) return;
    let active = true;
    void transport.updateState().then((initial) => {
      if (active) setState(initial);
    }).catch(() => undefined);
    const unsubscribe = transport.onUpdateState?.((next) => {
      if (active) setState(next);
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, []);

  return state;
}

export function usePreviousHomeRecord(): {
  record: OctopusPreviousHomeRecord | null;
  dismiss: () => Promise<void>;
  reveal: () => Promise<void>;
} {
  const [record, setRecord] = useState<OctopusPreviousHomeRecord | null>(null);

  useEffect(() => {
    const transport = window.octopusTransport;
    if (!transport?.readPreviousHome) return;
    let active = true;
    void transport.readPreviousHome().then((value) => {
      if (active) setRecord(value);
    }).catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  async function dismiss() {
    setRecord(null);
    try {
      await window.octopusTransport?.dismissPreviousHome?.();
    } catch {}
  }

  async function reveal() {
    try {
      await window.octopusTransport?.revealPreviousHome?.();
    } catch (error) {
      appToast.danger(error instanceof Error ? error.message : String(error));
    }
  }

  return { record, dismiss, reveal };
}

function isFullscreenUpdateState(state: OctopusAppUpdateState | null): boolean {
  if (!state) return false;
  if ([
    "downloading",
    "verifying",
    "extracting",
    "checking_compatibility",
    "conflict_warning",
    "installing",
  ].includes(state.status)) {
    return true;
  }
  return state.status === "error" && state.phase === "install";
}

export function AppUpdateHost({
  accessProfile,
  showPreviousHomeBanner = false,
}: {
  accessProfile: OctopusClientAccessProfile | null;
  showPreviousHomeBanner?: boolean;
}) {
  const update = useAppUpdateState();
  const windows = window.octopusTransport?.platform === "win32";
  const canInstall = accessProfile === "live" && !windows;
  const previousHome = usePreviousHomeRecord();
  const [dismissedVersion, setDismissedVersion] = useState<string>(readDismissedVersion);
  const [actionInFlight, setActionInFlight] = useState<null | "starting" | "confirming" | "cancelling">(null);
  const [copiedPrompt, setCopiedPrompt] = useState(false);

  const availableVersion = update?.status === "available" ? update.version : "";
  useEffect(() => {
    if (update?.status === "checking") {
      saveDismissedVersion("");
      setDismissedVersion("");
    }
  }, [update?.status]);

  async function copyValue(text: string, onSuccess?: () => void) {
    try {
      if (window.octopusTransport?.copyText) {
        await window.octopusTransport.copyText(text);
      } else {
        await navigator.clipboard.writeText(text);
      }
      onSuccess?.();
    } catch (error) {
      appToast.danger(error instanceof Error ? error.message : String(error));
    }
  }

  async function openRelease(url?: string) {
    try {
      await window.octopusTransport?.openReleasePage?.(url);
    } catch (error) {
      appToast.danger(error instanceof Error ? error.message : String(error));
    }
  }

  async function startUpdate() {
    if (actionInFlight !== null) return;
    setActionInFlight("starting");
    try {
      await window.octopusTransport?.startAppUpdate?.();
    } catch (error) {
      const latest = await window.octopusTransport?.updateState?.().catch(() => null);
      if (!latest || latest.status !== "error" || latest.phase !== "install") {
        appToast.danger(error instanceof Error ? error.message : String(error));
      }
    } finally {
      setActionInFlight((current) => (current === "starting" ? null : current));
    }
  }

  async function confirmConflict() {
    if (actionInFlight !== null) return;
    setActionInFlight("confirming");
    try {
      await window.octopusTransport?.confirmAppUpdateConflict?.();
    } catch (error) {
      const latest = await window.octopusTransport?.updateState?.().catch(() => null);
      if (!latest || latest.status !== "error" || latest.phase !== "install") {
        appToast.danger(error instanceof Error ? error.message : String(error));
      }
    } finally {
      setActionInFlight((current) => (current === "confirming" ? null : current));
    }
  }

  async function cancelUpdate() {
    if (actionInFlight === "cancelling") return;
    setActionInFlight("cancelling");
    try {
      await window.octopusTransport?.cancelAppUpdate?.();
    } catch (error) {
      appToast.danger(error instanceof Error ? error.message : String(error));
    } finally {
      setActionInFlight((current) => (current === "cancelling" ? null : current));
    }
  }

  function dismissAvailable() {
    if (!availableVersion) return;
    saveDismissedVersion(availableVersion);
    setDismissedVersion(availableVersion);
  }

  if (isFullscreenUpdateState(update) && update) {
    return (
      <UpdateProgressOverlay
        cancelling={actionInFlight === "cancelling"}
        confirming={actionInFlight === "confirming"}
        onCancel={() => void cancelUpdate()}
        onConfirmConflict={() => void confirmConflict()}
        onCopyPath={(value) => void copyValue(value, () => appToast.success("Previous Home path copied."))}
        onOpenRelease={(url) => void openRelease(url)}
        onRetry={() => void startUpdate()}
        retrying={actionInFlight === "starting"}
        state={update}
      />
    );
  }

  const showUpdateBanner = update?.status === "available" && dismissedVersion !== update.version;
  const showPreviousBanner = showPreviousHomeBanner && accessProfile === "live" && Boolean(previousHome.record);
  if (!showUpdateBanner && !showPreviousBanner) return null;

  return (
    <div className="app-update-stack no-drag" aria-live="polite">
      {showUpdateBanner && update.status === "available" ? (
        <section className="app-update-banner" role="status" aria-label={`Octopus ${update.version} update available`}>
          <div className="app-update-banner-head">
            <div className="app-update-banner-copy">
              <strong className="app-update-banner-title">Octopus {update.version} is available</strong>
              <span className="app-update-banner-detail">
                New release ready{update.assetBytes ? ` · ${formatStorageBytes(update.assetBytes)}` : ""}.
                {windows
                  ? " Download the Windows installer and quit Octopus before running it."
                  : !canInstall ? " Unlock Administrator to install in-app, or open the release page." : ""}
              </span>
            </div>
            <button
              aria-label="Close update notification"
              className="app-update-banner-close"
              onClick={dismissAvailable}
              type="button"
            >
              <Glyph name="close" size={14} />
            </button>
          </div>
          <div className="app-update-banner-actions">
            {canInstall ? (
              <OcButton disabled={actionInFlight !== null} onClick={() => void startUpdate()} size="sm" variant="primary">
                Download &amp; update
              </OcButton>
            ) : null}
            <OcButton
              onClick={() => void openRelease(update.releaseUrl)}
              size="sm"
              variant={canInstall ? "secondary" : "primary"}
            >
              {windows ? "Open release page" : "View release"}
            </OcButton>
          </div>
        </section>
      ) : null}

      {showPreviousBanner && previousHome.record ? (
        <section className="app-update-banner app-previous-home-banner" role="status" aria-label="Previous Octopus Home saved">
          <div className="app-update-banner-head">
            <div className="app-update-banner-copy">
              <strong className="app-update-banner-title">Previous Home saved</strong>
              <span className="app-update-banner-detail">
                Your earlier Home is preserved intact. Paste this path into Home chat and ask Octopus to help migrate what you need:
              </span>
              <code className="app-update-path-code">{previousHome.record.previousHome}</code>
            </div>
            <button
              aria-label="Dismiss previous Home notice"
              className="app-update-banner-close"
              onClick={() => void previousHome.dismiss()}
              type="button"
            >
              <Glyph name="close" size={14} />
            </button>
          </div>
          <div className="app-update-banner-actions">
            <OcButton
              onClick={() => void copyValue(
                migrationPromptForPreviousHome(previousHome.record!.previousHome, previousHome.record!.toVersion),
                () => {
                  setCopiedPrompt(true);
                  window.setTimeout(() => setCopiedPrompt(false), 2500);
                },
              )}
              size="sm"
              variant="primary"
            >
              {copiedPrompt ? "Prompt copied" : "Copy prompt for Octopus"}
            </OcButton>
            <OcButton onClick={() => void previousHome.reveal()} size="sm" variant="secondary">
              Open folder
            </OcButton>
            <OcButton
              onClick={() => void copyValue(previousHome.record!.previousHome, () => appToast.success("Previous Home path copied."))}
              size="sm"
              variant="ghost"
            >
              Copy path
            </OcButton>
          </div>
        </section>
      ) : null}
    </div>
  );
}

function UpdateProgressOverlay({
  cancelling,
  confirming,
  onCancel,
  onConfirmConflict,
  onCopyPath,
  onOpenRelease,
  onRetry,
  retrying,
  state,
}: {
  cancelling: boolean;
  confirming: boolean;
  onCancel: () => void;
  onConfirmConflict: () => void;
  onCopyPath: (value: string) => void;
  onOpenRelease: (url?: string) => void;
  onRetry: () => void;
  retrying: boolean;
  state: OctopusAppUpdateState;
}) {
  const isConflict = state.status === "conflict_warning";
  const isError = state.status === "error";
  const isInstalling = state.status === "installing";
  const isRunning = !isConflict && !isError && "percent" in state;
  const percent = isRunning && typeof state.percent === "number" ? Math.max(0, Math.min(100, state.percent)) : 0;
  const releaseUrl = "releaseUrl" in state && state.releaseUrl ? state.releaseUrl : state.releasePageUrl;

  return (
    <div className="app-update-overlay no-drag">
      <main className="welcome" aria-labelledby="update-title">
        <header className="welcome-top">
          <div className="welcome-brand">
            <img className="welcome-brand-mark" src="./octopus-logo.png" alt="" />
            <span className="welcome-brand-name">Octopus&nbsp;OS</span>
          </div>
        </header>

        <div className="welcome-stage setup-stage" data-applying={isRunning || undefined}>
          {isConflict && state.status === "conflict_warning" ? (
            <section className="welcome-centered app-update-conflict">
              <span className="welcome-tag">Compatibility conflict</span>
              <h1 id="update-title" className="welcome-title">Update conflicts with your current Home</h1>
              <p className="welcome-body">
                Octopus {state.version} found state or database differences with your existing Home.
                Cancel keeps your current version untouched. Continue installs {state.version} and starts a fresh Home while preserving your previous Home safely on disk.
              </p>
              <div className="app-update-conflict-grid">
                <div className="welcome-card app-update-conflict-card">
                  <span className="welcome-card-title">Detected conflict</span>
                  <ul className="app-update-conflict-list">
                    {state.conflictReasons.map((reason) => (
                      <li key={reason}>{reason}</li>
                    ))}
                  </ul>
                </div>
                <div className="welcome-card app-update-conflict-card">
                  <span className="welcome-card-title">Your previous Home will be saved at</span>
                  <div className="app-update-path-row">
                    <code className="app-update-path-code">{state.proposedArchivePath}</code>
                    <button
                      className="welcome-pill"
                      onClick={() => onCopyPath(state.proposedArchivePath)}
                      type="button"
                    >
                      Copy path
                    </button>
                  </div>
                  <p className="app-update-conflict-hint">
                    Nothing is deleted, and your ChatGPT sign-in stays intact. After fresh setup finishes, paste this path into Home and ask Octopus itself to inspect your previous Home and migrate what you want.
                  </p>
                </div>
              </div>
            </section>
          ) : isError && state.status === "error" ? (
            <section className="welcome-centered">
              <span className="welcome-tag">Needs attention</span>
              <h1 id="update-title" className="welcome-title">Update needs attention</h1>
              <p className="welcome-body" data-tone="danger">{state.message}</p>
              <div className="welcome-support">
                <button className="welcome-pill" onClick={() => onOpenRelease(releaseUrl)} type="button">
                  Open GitHub Release
                </button>
              </div>
            </section>
          ) : (
            <section className="welcome-centered">
              <span className="setup-loading-logo"><OctopusLoadingLogo /></span>
              <span className="welcome-tag">Update</span>
              <h1 id="update-title" className="welcome-title">
                {isRunning && state.label ? state.label : "Updating Octopus"}
              </h1>
              <p className="welcome-body">
                {isRunning && state.detail ? state.detail : "Downloading and verifying the latest Octopus release."}
              </p>
              <div aria-label={isRunning ? state.label : "Updating Octopus"} className="setup-progress" role="status">
                <span className="setup-progress-track">
                  <span className="setup-progress-fill" style={{ width: `${percent}%` }} />
                </span>
                <span className="setup-progress-value">{Math.round(percent)}%</span>
              </div>
            </section>
          )}
        </div>

        <footer className="welcome-footer" data-hidden="false">
          <div className="welcome-footer-side welcome-footer-left">
            {!isInstalling ? (
              <button className="welcome-back" disabled={cancelling || confirming} onClick={onCancel} type="button">
                {isError ? "Back" : cancelling ? "Cancelling…" : "Cancel"}
              </button>
            ) : null}
          </div>
          <div className="welcome-step-count" aria-hidden="true" />
          <div className="welcome-footer-side welcome-footer-right">
            {isConflict ? (
              <button className="welcome-next" disabled={confirming || cancelling} onClick={onConfirmConflict} type="button">
                {confirming ? "Preparing…" : "Continue"}
              </button>
            ) : isError ? (
              <button className="welcome-next" disabled={retrying || cancelling} onClick={onRetry} type="button">
                Try again
              </button>
            ) : (
              <button className="welcome-next" disabled type="button">
                Updating…
              </button>
            )}
          </div>
        </footer>
      </main>
    </div>
  );
}
