import { settingsTargetProps } from "./settingsCatalog";
import { useEffect, useRef, useState, type ChangeEvent, type RefObject } from "react";
import { OcButton, OcCard, OcGroup, OcSettingsRow, OcStatus, OcTextField } from "../../design-system/components";
import type { OctopusClientAccessDetails, OctopusClientAccessProfile, OctopusTouchIdStatus } from "../../electron";
import { readClientAccessDetails, readTouchIdStatus, setTouchIdEnabled, updateClientAdministratorAccess, updateClientLabAccess } from "../../clientAccess";
import {
  clearClientProfileStorageWithRecovery,
  clientProfileOwnsStorageKey,
  clientProfileStorageEntries,
  replaceClientProfileStorageWithRecovery,
} from "../../clientLocalDataRecovery";
import { useAppErrorToast } from "../../toasts";
import { SettingsHeading } from "./SettingsHeading";
import { SavedPermissionsSection } from "./SavedPermissionsSection";
import { useTranslate } from "../../i18n/I18nProvider";

export function AccessSection({ accessProfile }: { accessProfile: OctopusClientAccessProfile }) {
  const t = useTranslate();
  const [details, setDetails] = useState<OctopusClientAccessDetails | null>(null);
  const [currentAdministratorPassword, setCurrentAdministratorPassword] = useState("");
  const [administratorPassword, setAdministratorPassword] = useState("");
  const [administratorConfirmation, setAdministratorConfirmation] = useState("");
  const [testPassword, setTestPassword] = useState("");
  const [testConfirmation, setTestConfirmation] = useState("");
  const [administratorState, setAdministratorState] = useState<"idle" | "saving" | "saved">("idle");
  const [testState, setTestState] = useState<"idle" | "saving" | "saved">("idle");
  const [touchId, setTouchId] = useState<OctopusTouchIdStatus | null>(null);
  const [touchIdBusy, setTouchIdBusy] = useState(false);
  const [error, setError] = useState("");
  const [clearLocalState, setClearLocalState] = useState<"idle" | "confirm" | "clearing" | "error">("idle");
  const [exportState, setExportState] = useState<"idle" | "exported" | "error">("idle");
  const [importState, setImportState] = useState<"idle" | "reading" | "confirm" | "importing" | "error">("idle");
  const [pendingImport, setPendingImport] = useState<Array<[string, string]>>([]);
  const importInputRef = useRef<HTMLInputElement>(null);
  useAppErrorToast(error);

  useEffect(() => {
    let cancelled = false;
    readClientAccessDetails()
      .then((value) => {
        if (!cancelled) setDetails(value);
      })
      .catch((failure) => {
        if (!cancelled) {
          setTouchId({ available: false, enrolled: false, prompted: false });
          setError(failure instanceof Error ? failure.message : String(failure));
        }
      });
    return () => { cancelled = true; };
  }, [accessProfile]);

  useEffect(() => {
    if (accessProfile !== "live" || window.octopusTransport?.platform === "win32") return;
    let cancelled = false;
    readTouchIdStatus()
      .then((value) => {
        if (!cancelled) setTouchId(value);
      })
      .catch((failure) => {
        if (!cancelled) setError(failure instanceof Error ? failure.message : String(failure));
      });
    return () => { cancelled = true; };
  }, [accessProfile]);

  const minimumLength = details?.minimumLength ?? 8;
  const administratorManagedByEnvironment = details?.administrator.source === "environment";
  const testManagedByEnvironment = details?.test.source === "environment";

  async function saveAdministratorPassword() {
    setError("");
    if (administratorPassword !== administratorConfirmation) {
      setError("Administrator password confirmation does not match.");
      return;
    }
    setAdministratorState("saving");
    try {
      const next = await updateClientAdministratorAccess({
        currentPassword: currentAdministratorPassword,
        password: administratorPassword,
      });
      setDetails(next);
      setCurrentAdministratorPassword("");
      setAdministratorPassword("");
      setAdministratorConfirmation("");
      setAdministratorState("saved");
      setTouchId((current) => current ? { ...current, enrolled: false } : current);
    } catch (failure) {
      setAdministratorState("idle");
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }

  async function saveTestPassword() {
    setError("");
    if (testPassword !== testConfirmation) {
      setError("Test password confirmation does not match.");
      return;
    }
    setTestState("saving");
    try {
      await updateClientLabAccess(testPassword);
      setDetails(await readClientAccessDetails());
      setTestPassword("");
      setTestConfirmation("");
      setTestState("saved");
    } catch (failure) {
      setTestState("idle");
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }

  async function updateTouchId(enabled: boolean) {
    if (touchIdBusy) return;
    setError("");
    setTouchIdBusy(true);
    try {
      setTouchId(await setTouchIdEnabled(enabled));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setTouchIdBusy(false);
    }
  }

  async function exportLocalSettings() {
    try {
      const settings = Object.fromEntries(clientProfileStorageEntries(accessProfile));
      const payload = JSON.stringify({
        schema: "octopus.client_settings_export",
        schema_version: 1,
        profile: accessProfile,
        exported_at: new Date().toISOString(),
        settings,
      }, null, 2);
      const result = await window.octopusTransport?.saveClientFile({
        bytes: new TextEncoder().encode(payload),
        filename: `octopus-${accessProfile === "live" ? "administrator" : accessProfile === "watch" ? "watcher" : "test"}-settings.json`,
      });
      if (!result) throw new Error("Native file saving is unavailable.");
      if (!result.saved) return;
      setExportState("exported");
      window.setTimeout(() => setExportState("idle"), 1_500);
    } catch {
      setExportState("error");
    }
  }

  function clearLocalSettings() {
    if (clearLocalState !== "confirm") {
      setClearLocalState("confirm");
      return;
    }
    setClearLocalState("clearing");
    try {
      clearClientProfileStorageWithRecovery(accessProfile);
    } catch {
      setClearLocalState("error");
    }
  }

  async function chooseSettingsImport(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file) return;
    setImportState("reading");
    setPendingImport([]);
    setError("");
    try {
      if (file.size <= 0 || file.size > 4 * 1024 * 1024) throw new Error("Settings import must be a JSON file smaller than 4 MB.");
      const entries = parseClientSettingsImport(await file.text(), accessProfile);
      setPendingImport(entries);
      setImportState("confirm");
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : String(failure);
      setImportState("error");
      setError(message);
    }
  }

  function applySettingsImport() {
    if (importState !== "confirm" || pendingImport.length === 0) return;
    setImportState("importing");
    try {
      replaceClientProfileStorageWithRecovery(
        accessProfile,
        pendingImport,
        "merge",
        "Local settings imported",
      );
    } catch (failure) {
      setImportState("error");
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }

  if (accessProfile === "watch") {
    return (
      <section className="settings-section">
        <SettingsHeading
          description={t("settings.access.watcherDescription")}
          title={t("settings.section.access")}
        />
        <OcGroup title={t("settings.access.currentProfileGroup")} description={t("settings.access.currentProfileLock")}>
          <OcCard>
            <OcSettingsRow {...settingsTargetProps("access.administrator")}
              control={<OcStatus label={t("settings.access.readOnly")} tone="success" />}
              description={details?.watcherProfile
                ? t("settings.access.connectedTo", { host: details.watcherProfile.host, port: details.watcherProfile.port })
                : t("settings.access.observingRemote")}
              label={details?.watcherProfile?.name || t("settings.access.watcher")}
            />
          </OcCard>
        </OcGroup>
      </section>
    );
  }

  if (accessProfile === "lab") {
    return (
      <section className="settings-section">
        <SettingsHeading
          description={t("settings.access.labDescription")}
          title={t("settings.section.access")}
        />
        <OcGroup title={t("settings.access.currentProfileGroup")} description={t("settings.access.onlyAdministrator")}>
          <OcCard>
            <OcSettingsRow {...settingsTargetProps("access.test")}
              control={<OcStatus label={t("settings.access.isolated")} tone="success" />}
              description={t("settings.access.logOutToManage")}
              label={t("settings.access.test")}
            />
          </OcCard>
        </OcGroup>
        <OcGroup title={t("settings.access.localDataGroup")} description={t("settings.access.localDataGroupDescription")}>
          <OcCard>
            <LocalDataRows
              clearState={clearLocalState}
              exportState={exportState}
              importCount={pendingImport.length}
              importInputRef={importInputRef}
              importState={importState}
              onApplyImport={applySettingsImport}
              onCancelClear={() => setClearLocalState("idle")}
              onCancelImport={() => { setPendingImport([]); setImportState("idle"); }}
              onChooseImport={chooseSettingsImport}
              onClear={clearLocalSettings}
              onExport={exportLocalSettings}
            />
          </OcCard>
        </OcGroup>
      </section>
    );
  }

  return (
    <section className="settings-section">
      <SettingsHeading
        description={t("settings.access.description")}
        title={t("settings.section.access")}
      />

      <SavedPermissionsSection />

      <OcGroup
        title={t("settings.access.administratorGroup")}
        description={administratorManagedByEnvironment
          ? t("settings.access.administratorManaged")
          : t("settings.access.administratorChange")}
      >
        <OcCard>
          <div {...settingsTargetProps("access.administrator")} className="settings-access-editor">
            <div className="settings-access-fields">
              <OcTextField
                autoComplete="current-password"
                disabled={administratorManagedByEnvironment}
                label={t("settings.access.currentPassword")}
                onChange={(event) => {
                  setCurrentAdministratorPassword(event.currentTarget.value);
                  setAdministratorState("idle");
                  setError("");
                }}
                showLabel
                type="password"
                value={currentAdministratorPassword}
              />
              <OcTextField
                autoComplete="new-password"
                disabled={administratorManagedByEnvironment}
                label={t("settings.access.newPassword")}
                onChange={(event) => {
                  setAdministratorPassword(event.currentTarget.value);
                  setAdministratorState("idle");
                  setError("");
                }}
                placeholder={t("settings.access.atLeastCharacters", { count: minimumLength })}
                showLabel
                type="password"
                value={administratorPassword}
              />
              <OcTextField
                autoComplete="new-password"
                disabled={administratorManagedByEnvironment}
                error={administratorConfirmation && administratorConfirmation !== administratorPassword ? t("settings.access.passwordsDoNotMatch") : undefined}
                label={t("settings.access.confirmNewPassword")}
                onChange={(event) => {
                  setAdministratorConfirmation(event.currentTarget.value);
                  setAdministratorState("idle");
                  setError("");
                }}
                showLabel
                type="password"
                value={administratorConfirmation}
              />
            </div>
            <div className="settings-endpoint-actions">
              {administratorManagedByEnvironment ? <OcStatus label={t("settings.access.managedByEnv")} tone="neutral" /> : null}
              {details?.administrator.updatedAt ? <OcStatus label={t("settings.access.previouslyUpdated")} tone="muted" /> : null}
              {administratorState === "saved" ? <OcStatus label={t("settings.access.updated")} tone="success" /> : null}
              <OcButton
                disabled={
                  administratorManagedByEnvironment
                  || administratorState === "saving"
                  || !currentAdministratorPassword
                  || administratorPassword.length < minimumLength
                  || administratorPassword !== administratorConfirmation
                }
                onClick={() => void saveAdministratorPassword()}
                variant="primary"
              >
                {t("settings.access.updateAdministratorPassword")}
              </OcButton>
            </div>
          </div>
          {accessProfile === "live" && window.octopusTransport?.platform !== "win32" ? (
            <OcSettingsRow {...settingsTargetProps("access.touch-id")}
              className="border-t border-token-border"
              control={(
                <div className="settings-inline-actions">
                  <OcStatus
                    label={!touchId ? t("settings.access.checking") : touchId.enrolled ? t("settings.access.enabled") : touchId.available ? t("settings.access.off") : t("settings.access.unavailable")}
                    tone={touchId?.enrolled ? "success" : "muted"}
                  />
                  {touchId?.available ? (
                    <OcButton
                      disabled={touchIdBusy}
                      onClick={() => void updateTouchId(!touchId.enrolled)}
                      variant="secondary"
                    >
                      {touchIdBusy ? t("settings.access.updating") : touchId.enrolled ? t("settings.access.turnOff") : t("settings.access.enable")}
                    </OcButton>
                  ) : null}
                </div>
              )}
              description={t("settings.access.touchIdDescription")}
              label={t("settings.access.touchId")}
            />
          ) : null}
        </OcCard>
      </OcGroup>

      <OcGroup
        title={t("settings.access.test")}
        description={t("settings.access.testGroupDescription")}
      >
        <OcCard>
          <div {...settingsTargetProps("access.test")} className="settings-access-editor">
            <div className="settings-access-fields is-two-column">
              <OcTextField
                autoComplete="new-password"
                disabled={testManagedByEnvironment}
                label={t("settings.access.newTestPassword")}
                onChange={(event) => {
                  setTestPassword(event.currentTarget.value);
                  setTestState("idle");
                  setError("");
                }}
                placeholder={t("settings.access.atLeastCharacters", { count: minimumLength })}
                showLabel
                type="password"
                value={testPassword}
              />
              <OcTextField
                autoComplete="new-password"
                disabled={testManagedByEnvironment}
                error={testConfirmation && testConfirmation !== testPassword ? t("settings.access.passwordsDoNotMatch") : undefined}
                label={t("settings.access.confirmTestPassword")}
                onChange={(event) => {
                  setTestConfirmation(event.currentTarget.value);
                  setTestState("idle");
                  setError("");
                }}
                showLabel
                type="password"
                value={testConfirmation}
              />
            </div>
            <div className="settings-endpoint-actions">
              {details?.test.source ? <OcStatus label={t("settings.access.source", { name: details.test.source })} tone="muted" /> : null}
              {testState === "saved" ? <OcStatus label={t("settings.access.updated")} tone="success" /> : null}
              <OcButton
                disabled={testManagedByEnvironment || testState === "saving" || testPassword.length < minimumLength || testPassword !== testConfirmation}
                onClick={() => void saveTestPassword()}
                variant="primary"
              >
                {t("settings.access.updateTestPassword")}
              </OcButton>
            </div>
          </div>
        </OcCard>
      </OcGroup>

      <OcGroup title={t("settings.access.privacyGroup")} description={t("settings.access.privacyGroupDescription")}>
        <OcCard>
          <PermissionRows />

          <LocalDataRows
            clearState={clearLocalState}
            exportState={exportState}
            importCount={pendingImport.length}
            importInputRef={importInputRef}
            importState={importState}
            onApplyImport={applySettingsImport}
            onCancelClear={() => setClearLocalState("idle")}
            onCancelImport={() => { setPendingImport([]); setImportState("idle"); }}
            onChooseImport={chooseSettingsImport}
            onClear={clearLocalSettings}
            onExport={exportLocalSettings}
          />
        </OcCard>
      </OcGroup>
    </section>
  );
}

function LocalDataRows({
  clearState,
  exportState,
  importCount,
  importInputRef,
  importState,
  onApplyImport,
  onCancelClear,
  onCancelImport,
  onChooseImport,
  onClear,
  onExport,
}: {
  clearState: "idle" | "confirm" | "clearing" | "error";
  exportState: "idle" | "exported" | "error";
  importCount: number;
  importInputRef: RefObject<HTMLInputElement | null>;
  importState: "idle" | "reading" | "confirm" | "importing" | "error";
  onApplyImport: () => void;
  onCancelClear: () => void;
  onCancelImport: () => void;
  onChooseImport: (event: ChangeEvent<HTMLInputElement>) => void;
  onClear: () => void;
  onExport: () => void;
}) {
  const t = useTranslate();
  return (
    <>
      <OcSettingsRow {...settingsTargetProps("access.clear")}
        control={(
          <div className="settings-inline-actions">
            {clearState === "confirm" ? <OcStatus label={t("settings.access.confirmationRequired")} tone="warning" /> : null}
            {clearState === "error" ? <OcStatus label={t("settings.access.couldNotClear")} tone="danger" /> : null}
            <OcButton
              disabled={clearState === "clearing"}
              onClick={onClear}
              tone={clearState === "confirm" ? "danger" : "neutral"}
              variant={clearState === "confirm" ? "primary" : "secondary"}
            >
              {clearState === "confirm" ? t("settings.access.confirmClear") : clearState === "clearing" ? t("settings.access.clearing") : t("settings.access.clearData")}
            </OcButton>
            {clearState === "confirm" ? <OcButton onClick={onCancelClear} variant="ghost">{t("common.cancel")}</OcButton> : null}
          </div>
        )}
        description={t("settings.access.clearDescription")}
        label={t("settings.access.clearLocalData")}
      />
      <OcSettingsRow {...settingsTargetProps("access.export")}
        control={(
          <div className="settings-inline-actions">
            {exportState === "exported" ? <OcStatus label={t("settings.access.exported")} tone="success" /> : null}
            {exportState === "error" ? <OcStatus label={t("settings.access.exportFailed")} tone="danger" /> : null}
            <OcButton onClick={onExport} variant="secondary">{t("settings.access.export")}</OcButton>
          </div>
        )}
        description={t("settings.access.exportDescription")}
        label={t("settings.access.exportLocalSettings")}
      />
      <OcSettingsRow {...settingsTargetProps("access.import")}
        control={(
          <div className="settings-inline-actions">
            <input
              accept="application/json,.json"
              aria-label={t("settings.access.chooseSettingsExport")}
              className="sr-only"
              onChange={onChooseImport}
              ref={importInputRef}
              type="file"
            />
            {importState === "confirm" ? <OcStatus label={t("settings.access.readyCount", { count: importCount })} tone="warning" /> : null}
            {importState === "error" ? <OcStatus label={t("settings.access.importRefused")} tone="danger" /> : null}
            {importState === "confirm" ? (
              <>
                <OcButton onClick={onApplyImport}>{t("settings.access.applyAndReload")}</OcButton>
                <OcButton onClick={onCancelImport} variant="ghost">{t("common.cancel")}</OcButton>
              </>
            ) : (
              <OcButton
                disabled={importState === "reading" || importState === "importing"}
                onClick={() => importInputRef.current?.click()}
                variant="secondary"
              >
                {importState === "reading" ? t("settings.access.reading") : importState === "importing" ? t("settings.access.importing") : t("settings.access.chooseFile")}
              </OcButton>
            )}
          </div>
        )}
        description={t("settings.access.importDescription")}
        label={t("settings.access.importLocalSettings")}
      />
    </>
  );
}

function PermissionRows() {
  const t = useTranslate();
  const [camera, setCamera] = useState<{ granted: boolean; status: string } | null>(null);
  const [microphone, setMicrophone] = useState<{ granted: boolean; status: string } | null>(null);
  const [permissionError, setPermissionError] = useState("");
  useAppErrorToast(permissionError);

  const windows = window.octopusTransport?.platform === "win32";
  useEffect(() => {
    const transport = window.octopusTransport;
    if (!transport) return;
    let generation = 0;
    const refresh = () => {
      const current = ++generation;
      const failure = (error: unknown) => {
        if (generation === current) setPermissionError(error instanceof Error ? error.message : String(error));
      };
      setPermissionError("");
      void transport.cameraAccessStatus().then(status => {
        if (generation === current) setCamera(status);
      }).catch(failure);
      if (windows) {
        if (!transport.microphoneAccessStatus) {
          failure("The Windows microphone settings are unavailable.");
          return;
        }
        void transport.microphoneAccessStatus().then(status => {
          if (generation === current) setMicrophone(status);
        }).catch(failure);
      }
    };
    refresh();
    if (windows) window.addEventListener("focus", refresh);
    return () => {
      ++generation;
      if (windows) window.removeEventListener("focus", refresh);
    };
  }, [windows]);

  async function openWindowsSettings(device: "camera" | "microphone" | "notifications") {
    setPermissionError("");
    try {
      const open = window.octopusTransport?.openWindowsPrivacySettings;
      if (!open) throw new Error("Windows Settings is unavailable.");
      await open(device);
    } catch (error) {
      setPermissionError(error instanceof Error ? error.message : String(error));
    }
  }

  async function requestCamera() {
    setPermissionError("");
    try {
      const status = await window.octopusTransport?.requestCameraAccess?.();
      if (status) setCamera(status);
    } catch (error) {
      setPermissionError(error instanceof Error ? error.message : String(error));
    }
  }

  async function requestMicrophone() {
    setPermissionError("");
    try {
      const status = await window.octopusTransport?.requestMicrophoneAccess?.();
      if (status) setMicrophone(status);
    } catch (error) {
      setPermissionError(error instanceof Error ? error.message : String(error));
    }
  }

  return (
    <>
      <OcSettingsRow {...settingsTargetProps("access.camera")}
        control={(
          <div className="settings-inline-actions">
            <OcStatus
              label={camera ? (camera.granted ? t("settings.access.allowed") : camera.status) : windows ? t("settings.connections.notReported") : t("settings.access.notRequested")}
              tone={camera?.granted ? "success" : "muted"}
            />
            {!camera?.granted && (windows
              ? <OcButton onClick={() => void openWindowsSettings("camera")}>{t("settings.access.openCameraSettings")}</OcButton>
              : <OcButton onClick={() => void requestCamera()}>{t("settings.access.request")}</OcButton>)}
          </div>
        )}
        description={t("settings.access.cameraDescription")}
        label={t("settings.access.camera")}
      />
      <OcSettingsRow {...settingsTargetProps("access.microphone")}
        control={(
          <div className="settings-inline-actions">
            <OcStatus
              label={microphone ? (microphone.granted ? t("settings.access.allowed") : microphone.status) : windows ? t("settings.connections.notReported") : t("settings.access.notRequested")}
              tone={microphone?.granted ? "success" : "muted"}
            />
            {!microphone?.granted && (windows
              ? <OcButton onClick={() => void openWindowsSettings("microphone")}>{t("settings.access.openMicrophoneSettings")}</OcButton>
              : <OcButton onClick={() => void requestMicrophone()}>{t("settings.access.request")}</OcButton>)}
          </div>
        )}
        description={t("settings.access.microphoneDescription")}
        label={t("settings.access.microphone")}
      />
      {windows ? <OcSettingsRow
        control={<OcButton onClick={() => void openWindowsSettings("notifications")}>{t("settings.access.openNotificationSettings")}</OcButton>}
        description={t("settings.access.windowsNotificationsDescription")}
        label={t("settings.access.windowsNotifications")}
      /> : null}
    </>
  );
}

function parseClientSettingsImport(source: string, accessProfile: OctopusClientAccessProfile): Array<[string, string]> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw new Error("Settings import is not valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Settings import must be a JSON object.");
  const document = parsed as Record<string, unknown>;
  if (document.schema !== "octopus.client_settings_export" || document.schema_version !== 1) {
    throw new Error("Settings import does not satisfy octopus.client_settings_export@1.");
  }
  if (document.profile !== accessProfile) {
    throw new Error(`This export belongs to the ${document.profile === "lab" ? "Test" : "Administrator"} profile.`);
  }
  const settings = document.settings;
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error("Settings import has no settings object.");
  const entries = Object.entries(settings);
  if (entries.length === 0 || entries.length > 500) throw new Error("Settings import must contain between 1 and 500 entries.");
  return entries.map(([key, value]) => {
    if (key.length > 256 || !clientProfileOwnsStorageKey(key, accessProfile)) {
      throw new Error(`Settings key is outside the ${accessProfile === "lab" ? "Test" : accessProfile === "watch" ? "Watcher" : "Administrator"} profile: ${key.slice(0, 80)}`);
    }
    if (typeof value !== "string" || value.length > 1_000_000) throw new Error(`Settings value is invalid for ${key}.`);
    return [key, value];
  });
}
