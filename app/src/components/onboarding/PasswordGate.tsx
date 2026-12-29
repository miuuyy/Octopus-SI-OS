import { useEffect, useState } from "react";
import {
  configureClientAccess,
  listWatchProfiles,
  removeWatchProfile,
  saveWatchProfile,
  unlockClientAccess,
  unlockWatcherProfile,
} from "../../clientAccess";
import type { OctopusClientAccessStatus, OctopusWatchProfile } from "../../electron";
import { appToast } from "../../toasts";
import { OcDialog } from "../../design-system/components";
import { useTranslate } from "../../i18n/I18nProvider";

const MIN_LENGTH = 8;

type Props = {
  mode: "set" | "unlock";
  onDone: (status: OctopusClientAccessStatus) => void;
  onLaunchingChange?: (launching: boolean) => void;
};

export function PasswordGate({ mode, onDone, onLaunchingChange }: Props) {
  const t = useTranslate();
  const [view, setView] = useState<"password" | "add-watcher">("password");
  const [value, setValue] = useState("");
  const [show, setShow] = useState(false);
  const [forgotOpen, setForgotOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [launching, setLaunching] = useState(false);

  const [watchProfiles, setWatchProfiles] = useState<OctopusWatchProfile[]>([]);
  const [connectingWatchId, setConnectingWatchId] = useState("");

  const canWatch = Boolean(window.octopusTransport?.listWatchProfiles);
  const isSet = mode === "set";
  const tooShort = value.trim().length < MIN_LENGTH;

  useEffect(() => {
    if (!canWatch || view !== "password") return;
    let active = true;
    void listWatchProfiles()
      .then((profiles) => { if (active) setWatchProfiles(profiles); })
      .catch((failure) => { if (active) appToast.danger(failure instanceof Error ? failure.message : String(failure)); });
    return () => { active = false; };
  }, [canWatch, view]);

  async function submit() {
    if (busy || launching) return;
    if (isSet) {
      if (tooShort) {
        appToast.danger(t("onboarding.password.tooShort", { min: MIN_LENGTH }));
        return;
      }
      setBusy(true);
      try {
        finish(await configureClientAccess(value));
      } catch (failure) {
        appToast.danger(failure instanceof Error ? failure.message : String(failure));
      } finally {
        setBusy(false);
      }
      return;
    }
    setBusy(true);
    try {
      finish(await unlockClientAccess(value));
    } catch (failure) {
      appToast.danger(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }

  async function connectWatcher(profileId: string) {
    if (busy || launching) return;
    setBusy(true);
    setConnectingWatchId(profileId);
    try {
      finish(await unlockWatcherProfile(profileId));
    } catch (failure) {
      appToast.danger(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
      setConnectingWatchId("");
    }
  }

  async function deleteWatcher(profileId: string) {
    if (busy || launching) return;
    try {
      const result = await removeWatchProfile(profileId);
      setWatchProfiles(result.profiles);
    } catch (failure) {
      appToast.danger(failure instanceof Error ? failure.message : String(failure));
    }
  }

  function finish(status: OctopusClientAccessStatus) {
    setLaunching(true);
    onLaunchingChange?.(true);
    window.setTimeout(() => onDone(status), 520);
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter") {
      event.preventDefault();
      void submit();
    }
  }

  if (view === "add-watcher") {
    return <WatcherProfileForm disabled={launching} onBack={() => setView("password")}
      onJoin={async (id) => { finish(await unlockWatcherProfile(id)); }} />;
  }

  return (
    <div className="welcome-lock-form">
      <span className="welcome-tag">{isSet ? t("onboarding.password.tagSet") : t("onboarding.password.tagLocked")}</span>
      <h1 id="welcome-title" className="welcome-title">
        {isSet ? t("onboarding.password.titleSet") : t("onboarding.password.titleUnlock")}
      </h1>
      <p className="welcome-body">
        {isSet ? t("onboarding.password.bodySet") : t("onboarding.password.bodyUnlock")}
      </p>

      <div className="welcome-lock-actions">
        <div className="welcome-lock-row">
          <input
            autoComplete={isSet ? "new-password" : "current-password"}
            className="welcome-lock-input"
            type={show ? "text" : "password"}
            spellCheck={false}
            autoFocus
            placeholder={isSet ? t("onboarding.password.placeholderSet") : t("onboarding.password.placeholderUnlock")}
            value={value}
            onChange={(event) => setValue(event.target.value)}
            onKeyDown={onKeyDown}
            aria-label={isSet ? t("onboarding.password.placeholderSet") : t("onboarding.password.placeholderUnlock")}
          />
          <button
            className="welcome-lock-eye"
            type="button"
            onClick={() => setShow((s) => !s)}
            aria-label={show ? t("onboarding.password.hide") : t("onboarding.password.show")}
            tabIndex={-1}
          >
            {show ? <EyeOff /> : <Eye />}
          </button>
        </div>
        <button
          className="welcome-lock-go"
          type="button"
          onClick={() => void submit()}
          disabled={busy || (isSet && tooShort)}
          aria-label={isSet ? t("onboarding.password.submitSet") : t("onboarding.password.submitUnlock")}
        >
          <KeyIcon />
        </button>
      </div>

      {canWatch && watchProfiles.length > 0 ? (
        <div className="welcome-watcher-list" role="region" aria-label={t("onboarding.passwordGate.savedProfilesAria")}>
          <span className="welcome-watcher-list-label">{t("onboarding.passwordGate.watchRemote")}</span>
          <div className="welcome-watcher-items">
            {watchProfiles.map((profile) => (
              <div className="welcome-watcher-item" key={profile.id}>
                <button
                  className="welcome-watcher-connect"
                  disabled={busy || launching}
                  onClick={() => void connectWatcher(profile.id)}
                  type="button"
                >
                  <span className="welcome-watcher-name">{profile.name}</span>
                  <span className="welcome-watcher-meta">
                    {connectingWatchId === profile.id ? t("onboarding.passwordGate.connecting") : `${profile.host}:${profile.port}`}
                  </span>
                </button>
                <button
                  aria-label={t("onboarding.passwordGate.removeWatcher", { name: profile.name })}
                  className="welcome-watcher-remove"
                  disabled={busy || launching}
                  onClick={() => void deleteWatcher(profile.id)}
                  type="button"
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {!isSet ? (
        <div className="welcome-lock-forgot-wrap">
          <button className="welcome-lock-forgot" type="button" onClick={() => setForgotOpen((o) => !o)}>
            {t("onboarding.password.forgot")}
          </button>
          {forgotOpen ? (
            <p className="welcome-lock-forgot-info">
              {t("onboarding.password.forgotInfo")}
            </p>
          ) : null}
        </div>
      ) : null}
      {canWatch ? (
        <button
          className="welcome-lock-forgot welcome-lock-watcher-link"
          disabled={busy || launching}
          onClick={() => {
            setForgotOpen(false);
            setView("add-watcher");
          }}
          type="button"
        >
          {watchProfiles.length > 0 ? t("onboarding.passwordGate.addAnotherWatcher") : t("onboarding.passwordGate.watchRemoteOctopus")}
        </button>
      ) : null}
    </div>
  );
}

function KeyIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="25"
      height="25"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="15.4" cy="8.6" r="4.3" />
      <path d="M12.4 11.6 4.8 19.2" />
      <path d="M7.7 16.3 10 18.6" />
      <path d="M5.7 18.3 7.6 20.2" />
    </svg>
  );
}

type WatcherFormProps = {
  onJoin: (id: string) => Promise<void>;
  onBack: () => void;
  disabled?: boolean;
  onBusyChange?: (busy: boolean) => void;
};

export function WatcherProfileDialog({ onJoin, onBack }: Pick<WatcherFormProps, "onJoin" | "onBack">) {
  const t = useTranslate();
  const [busy, setBusy] = useState(false);
  return (
    <OcDialog open busy={busy} onClose={onBack} ariaLabel={t("onboarding.passwordGate.addWatcherProfile")} size="narrow">
      <div className="watcher-profile-dialog">
        <WatcherProfileForm onJoin={onJoin} onBack={onBack} onBusyChange={setBusy} />
      </div>
    </OcDialog>
  );
}

function WatcherProfileForm({ onJoin, onBack, disabled = false, onBusyChange }: WatcherFormProps) {
  const t = useTranslate();
  const [busy, setBusy] = useState(false);
  const [watchName, setWatchName] = useState("");
  const [watchHost, setWatchHost] = useState("");
  const [watchPort, setWatchPort] = useState("");
  const [watchKey, setWatchKey] = useState("");
  const [showWatchKey, setShowWatchKey] = useState(false);

  async function submitAddWatcher() {
    if (busy || disabled) return;
    setBusy(true);
    onBusyChange?.(true);
    try {
      const saved = await saveWatchProfile({
        name: watchName.trim() || watchHost.trim(),
        host: watchHost.trim(),
        port: watchPort.trim(),
        accessKey: watchKey.trim(),
        verify: true,
      });
      await onJoin(saved.profile.id);
    } catch (failure) {
      appToast.danger(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
      onBusyChange?.(false);
    }
  }

  function onWatcherKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter") {
      event.preventDefault();
      void submitAddWatcher();
    }
  }

  return (
    <div className="welcome-lock-form welcome-watcher-form">
      <span className="welcome-tag">{t("onboarding.passwordGate.watcherTag")}</span>
      <h1 id="welcome-title" className="welcome-title">
        {t("onboarding.passwordGate.addWatcherProfile")}
      </h1>
      <p className="welcome-body">
        {t("onboarding.passwordGate.watcherBody")}
      </p>

      <div className="welcome-watcher-fields">
        <div className="welcome-lock-row welcome-watcher-field">
          <input
            aria-label={t("onboarding.passwordGate.profileNameAria")}
            autoFocus
            className="welcome-lock-input"
            onChange={(event) => setWatchName(event.target.value)}
            onKeyDown={onWatcherKeyDown}
            placeholder={t("onboarding.passwordGate.profileNamePlaceholder")}
            spellCheck={false}
            type="text"
            value={watchName}
          />
        </div>

        <div className="welcome-watcher-host-row">
          <div className="welcome-lock-row welcome-watcher-field welcome-watcher-host">
            <input
              aria-label={t("onboarding.passwordGate.hostAria")}
              className="welcome-lock-input"
              onChange={(event) => setWatchHost(event.target.value)}
              onKeyDown={onWatcherKeyDown}
              placeholder={t("onboarding.passwordGate.hostPlaceholder")}
              spellCheck={false}
              type="text"
              value={watchHost}
            />
          </div>
          <div className="welcome-lock-row welcome-watcher-field welcome-watcher-port">
            <input
              aria-label={t("onboarding.passwordGate.portAria")}
              className="welcome-lock-input"
              inputMode="numeric"
              onChange={(event) => setWatchPort(event.target.value)}
              onKeyDown={onWatcherKeyDown}
              placeholder="8790"
              spellCheck={false}
              type="text"
              value={watchPort}
            />
          </div>
        </div>

        <div className="welcome-lock-row welcome-watcher-field">
          <input
            aria-label={t("onboarding.passwordGate.accessKey")}
            autoComplete="off"
            className="welcome-lock-input"
            onChange={(event) => setWatchKey(event.target.value)}
            onKeyDown={onWatcherKeyDown}
            placeholder={t("onboarding.passwordGate.accessKey")}
            spellCheck={false}
            type={showWatchKey ? "text" : "password"}
            value={watchKey}
          />
          <button
            aria-label={showWatchKey ? t("onboarding.passwordGate.hideAccessKey") : t("onboarding.passwordGate.showAccessKey")}
            className="welcome-lock-eye"
            onClick={() => setShowWatchKey((current) => !current)}
            tabIndex={-1}
            type="button"
          >
            {showWatchKey ? <EyeOff /> : <Eye />}
          </button>
        </div>
      </div>

      <div className="welcome-lock-actions welcome-lock-choice-actions">
        <button
          className="welcome-lock-primary"
          disabled={busy || disabled || !watchHost.trim()}
          onClick={() => void submitAddWatcher()}
          type="button"
        >
          {busy ? t("onboarding.passwordGate.connecting") : t("onboarding.passwordGate.connectWatch")}
        </button>
        <button
          className="welcome-lock-forgot"
          disabled={busy || disabled}
          onClick={onBack}
          type="button"
        >
          {t("onboarding.passwordGate.back")}
        </button>
      </div>
    </div>
  );
}

function Eye() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false">
      <path fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z" />
      <circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" strokeWidth="1.7" />
    </svg>
  );
}

function EyeOff() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false">
      <path fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" d="M4 4l16 16M9.9 5.6A9.5 9.5 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a16 16 0 0 1-2.8 3.4M6.3 7.7A16 16 0 0 0 2.5 12S6 18.5 12 18.5a9 9 0 0 0 3-.5M9.5 9.5a3 3 0 0 0 4.2 4.2" />
    </svg>
  );
}
