import { useEffect, useState } from "react";
import { OcButton } from "../../design-system/components";
import type {
  OctopusAppUpdateState,
  OctopusClientAccessProfile,
  OctopusPreviousHomeRecord,
} from "../../electron";
import { useTranslate, type Translate } from "../../i18n/I18nProvider";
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

export function migrationPromptForPreviousHome(previousHome: string, toVersion: string | undefined, t: Translate): string {
  return toVersion
    ? t("update.previousHome.migrationPrompt", { path: previousHome, version: toVersion })
    : t("update.previousHome.migrationPromptNoVersion", { path: previousHome });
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
  const t = useTranslate();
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
        onCopyPath={(value) => void copyValue(value, () => appToast.success(t("update.previousHome.pathCopied")))}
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
        <section className="app-update-banner" role="status" aria-label={t("update.banner.updateAvailableAria", { version: update.version })}>
          <div className="app-update-banner-head">
            <div className="app-update-banner-copy">
              <strong className="app-update-banner-title">{t("update.banner.availableTitle", { version: update.version })}</strong>
              <span className="app-update-banner-detail">
                {update.assetBytes
                  ? t("update.banner.releaseReadyWithSize", { size: formatStorageBytes(update.assetBytes) })
                  : t("update.banner.releaseReady")}
                {windows
                  ? <>{" "}{t("update.banner.windowsInstallHint")}</>
                  : !canInstall ? <>{" "}{t("update.banner.unlockInstallHint")}</> : null}
              </span>
            </div>
            <button
              aria-label={t("update.banner.closeAria")}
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
                {t("update.banner.downloadAndUpdate")}
              </OcButton>
            ) : null}
            <OcButton
              onClick={() => void openRelease(update.releaseUrl)}
              size="sm"
              variant={canInstall ? "secondary" : "primary"}
            >
              {windows ? t("update.banner.openReleasePage") : t("update.banner.viewRelease")}
            </OcButton>
          </div>
        </section>
      ) : null}

      {showPreviousBanner && previousHome.record ? (
        <section className="app-update-banner app-previous-home-banner" role="status" aria-label={t("update.previousHome.noticeAria")}>
          <div className="app-update-banner-head">
            <div className="app-update-banner-copy">
              <strong className="app-update-banner-title">{t("update.previousHome.title")}</strong>
              <span className="app-update-banner-detail">
                {t("update.previousHome.detail")}
              </span>
              <code className="app-update-path-code">{previousHome.record.previousHome}</code>
            </div>
            <button
              aria-label={t("update.previousHome.dismissAria")}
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
                migrationPromptForPreviousHome(
                  previousHome.record!.previousHome,
                  previousHome.record!.toVersion,
                  t,
                ),
                () => {
                  setCopiedPrompt(true);
                  window.setTimeout(() => setCopiedPrompt(false), 2500);
                },
              )}
              size="sm"
              variant="primary"
            >
              {copiedPrompt ? t("update.previousHome.promptCopied") : t("update.previousHome.copyPrompt")}
            </OcButton>
            <OcButton onClick={() => void previousHome.reveal()} size="sm" variant="secondary">
              {t("update.previousHome.openFolder")}
            </OcButton>
            <OcButton
              onClick={() => void copyValue(previousHome.record!.previousHome, () => appToast.success(t("update.previousHome.pathCopied")))}
              size="sm"
              variant="ghost"
            >
              {t("update.previousHome.copyPath")}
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
  const t = useTranslate();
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
              <span className="welcome-tag">{t("update.conflict.tag")}</span>
              <h1 id="update-title" className="welcome-title">{t("update.conflict.title")}</h1>
              <p className="welcome-body">
                {t("update.conflict.body", { version: state.version })}
              </p>
              <div className="app-update-conflict-grid">
                <div className="welcome-card app-update-conflict-card">
                  <span className="welcome-card-title">{t("update.conflict.detected")}</span>
                  <ul className="app-update-conflict-list">
                    {state.conflictReasons.map((reason) => (
                      <li key={reason}>{reason}</li>
                    ))}
                  </ul>
                </div>
                <div className="welcome-card app-update-conflict-card">
                  <span className="welcome-card-title">{t("update.conflict.previousHomeSavedAt")}</span>
                  <div className="app-update-path-row">
                    <code className="app-update-path-code">{state.proposedArchivePath}</code>
                    <button
                      className="welcome-pill"
                      onClick={() => onCopyPath(state.proposedArchivePath)}
                      type="button"
                    >
                      {t("update.conflict.copyPath")}
                    </button>
                  </div>
                  <p className="app-update-conflict-hint">
                    {t("update.conflict.hint")}
                  </p>
                </div>
              </div>
            </section>
          ) : isError && state.status === "error" ? (
            <section className="welcome-centered">
              <span className="welcome-tag">{t("update.progress.errorTag")}</span>
              <h1 id="update-title" className="welcome-title">{t("update.progress.errorTitle")}</h1>
              <p className="welcome-body" data-tone="danger">{state.message}</p>
              <div className="welcome-support">
                <button className="welcome-pill" onClick={() => onOpenRelease(releaseUrl)} type="button">
                  {t("update.progress.openGithubRelease")}
                </button>
              </div>
            </section>
          ) : (
            <section className="welcome-centered">
              <span className="setup-loading-logo"><OctopusLoadingLogo /></span>
              <span className="welcome-tag">{t("update.progress.tag")}</span>
              <h1 id="update-title" className="welcome-title">
                {isRunning && state.label ? state.label : t("update.progress.updatingTitle")}
              </h1>
              <p className="welcome-body">
                {isRunning && state.detail ? state.detail : t("update.progress.downloadingDetail")}
              </p>
              <div aria-label={isRunning ? state.label : t("update.progress.updatingTitle")} className="setup-progress" role="status">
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
                {isError ? t("update.progress.back") : cancelling ? t("update.progress.cancelling") : t("update.progress.cancel")}
              </button>
            ) : null}
          </div>
          <div className="welcome-step-count" aria-hidden="true" />
          <div className="welcome-footer-side welcome-footer-right">
            {isConflict ? (
              <button className="welcome-next" disabled={confirming || cancelling} onClick={onConfirmConflict} type="button">
                {confirming ? t("update.progress.preparing") : t("update.progress.continue")}
              </button>
            ) : isError ? (
              <button className="welcome-next" disabled={retrying || cancelling} onClick={onRetry} type="button">
                {t("update.progress.tryAgain")}
              </button>
            ) : (
              <button className="welcome-next" disabled type="button">
                {t("update.progress.updatingButton")}
              </button>
            )}
          </div>
        </footer>
      </main>
    </div>
  );
}
