import { settingsTargetProps } from "./settingsCatalog";
import { useEffect, useState } from "react";
import { useClientPreferences, useSetClientPreferences, type ClientPreferences, type NotificationSound } from "../../clientPreferences";
import { OcButton, OcCard, OcGroup, OcSelect, OcSettingsRow, OcStatus, OcSwitch, type OcTone } from "../../design-system/components";
import { useAppErrorToast } from "../../toasts";
import { SettingsHeading } from "./SettingsHeading";
import { useTranslate } from "../../i18n/I18nProvider";
import type { MessageKey } from "../../i18n/catalog";

export function MarkActivitySettingsRow() {
  const t = useTranslate();
  const preferences = useClientPreferences();
  const setClientPreferences = useSetClientPreferences();
  return (
    <OcSettingsRow {...settingsTargetProps("notifications.mark-activity")}
      control={(
        <OcSelect<ClientPreferences["markNotifications"]>
          label={t("settings.notifications.inboxNotifications")}
          onChange={(markNotifications) => setClientPreferences({ markNotifications })}
          options={[
            { value: "never", label: t("settings.notifications.inboxNever") },
            { value: "unfocused", label: t("settings.notifications.inboxOnlyUnfocused") },
            { value: "always", label: t("settings.notifications.inboxAlways") },
          ]}
          value={preferences.markNotifications}
        />
      )}
      description={window.octopusTransport?.platform === "win32"
        ? t("settings.notifications.inboxNotificationsWindowsDescription")
        : t("settings.notifications.inboxNotificationsDescription")}
      label={t("settings.notifications.inboxNotifications")}
    />
  );
}

export function NotificationSoundSettingsRow() {
  const t = useTranslate();
  const preferences = useClientPreferences();
  const setClientPreferences = useSetClientPreferences();
  return (
    <OcSettingsRow {...settingsTargetProps("notifications.sound")}
      control={(
        <OcSelect<NotificationSound>
          label={t("settings.notifications.notificationSound")}
          onChange={(notificationSound) => setClientPreferences({ notificationSound })}
          options={[
            { value: "system", label: t("settings.notifications.soundSystemDefault") },
            { value: "silent", label: t("settings.notifications.soundSilent") },
          ]}
          value={preferences.notificationSound}
        />
      )}
      description={t("settings.notifications.soundDescription")}
      label={t("settings.notifications.sound")}
    />
  );
}

export function NotificationsSection() {
  const t = useTranslate();
  const preferences = useClientPreferences();
  const setClientPreferences = useSetClientPreferences();
  const [permission, setPermission] = useState<NotificationPermission | "unsupported" | "native">(readNotificationPermission);
  const [notificationError, setNotificationError] = useState("");
  useAppErrorToast(notificationError);

  useEffect(() => {
    function refreshPermission() {
      setPermission(readNotificationPermission());
    }
    window.addEventListener("focus", refreshPermission);
    return () => window.removeEventListener("focus", refreshPermission);
  }, []);

  async function requestNotificationPermission() {
    setNotificationError("");
    try {
      if (!("Notification" in window)) throw new Error("Desktop notifications are unavailable in this environment.");
      const next = await Notification.requestPermission();
      setPermission(next);
    } catch (error) {
      setNotificationError(error instanceof Error ? error.message : String(error));
    }
  }

  return (
    <section className="settings-section">
      <SettingsHeading
        description={t("settings.notifications.description")}
        title={t("settings.notifications.title")}
      />

      <OcGroup title={t("settings.notifications.runsGroup")} description={t("settings.notifications.runsGroupDescription")}>
        <OcCard>
          <MarkActivitySettingsRow />
          <OcSettingsRow {...settingsTargetProps("notifications.operator-input")}
            control={(
              <OcSwitch
                checked={preferences.notifyOperatorInputRequired}
                label={t("settings.notifications.operatorInput")}
                onCheckedChange={(notifyOperatorInputRequired) => setClientPreferences({ notifyOperatorInputRequired })}
              />
            )}
            description={t("settings.notifications.operatorInputDescription")}
            label={t("settings.notifications.operatorInput")}
          />
          <OcSettingsRow {...settingsTargetProps("notifications.blocked")}
            control={(
              <OcSwitch
                checked={preferences.notifyBlockedOrDeliveryFailed}
                label={t("settings.notifications.blocked")}
                onCheckedChange={(notifyBlockedOrDeliveryFailed) => setClientPreferences({ notifyBlockedOrDeliveryFailed })}
              />
            )}
            description={t("settings.notifications.blockedDescription")}
            label={t("settings.notifications.blocked")}
          />
        </OcCard>
      </OcGroup>

      <OcGroup title={t("settings.notifications.systemGroup")} description={t("settings.notifications.systemGroupDescription")}>
        <OcCard>
          <OcSettingsRow {...settingsTargetProps("notifications.worker-environment")}
            control={(
              <OcSwitch
                checked={preferences.notifyWorkerEnvironmentDisconnected}
                label={t("settings.notifications.workerEnvironment")}
                onCheckedChange={(notifyWorkerEnvironmentDisconnected) => setClientPreferences({ notifyWorkerEnvironmentDisconnected })}
              />
            )}
            description={t("settings.notifications.workerEnvironmentDescription")}
            label={t("settings.notifications.workerEnvironment")}
          />
          <OcSettingsRow {...settingsTargetProps("notifications.home-voice")}
            control={(
              <OcSwitch
                checked={preferences.notifyVoiceSession}
                label={t("settings.notifications.homeVoice")}
                onCheckedChange={(notifyVoiceSession) => setClientPreferences({ notifyVoiceSession })}
              />
            )}
            description={t("settings.notifications.homeVoiceDescription")}
            label={t("settings.notifications.homeVoice")}
          />
          <NotificationSoundSettingsRow />
          <OcSettingsRow {...settingsTargetProps("notifications.permission")}
            control={(
              <div className="settings-inline-actions">
                <OcStatus
                  label={t(notificationPermissionLabel(permission))}
                  tone={notificationPermissionTone(permission)}
                />
                {permission === "default" ? (
                  <OcButton onClick={() => void requestNotificationPermission()}>{t("settings.notifications.allow")}</OcButton>
                ) : null}
              </div>
            )}
            description={t(notificationPermissionDescription(permission))}
            label={t("settings.notifications.systemPermission")}
          />
        </OcCard>
      </OcGroup>
    </section>
  );
}

function readNotificationPermission(): NotificationPermission | "unsupported" | "native" {
  if (window.octopusTransport?.platform === "win32") return window.octopusTransport.canShowWindowsNotifications ? "native" : "unsupported";
  return "Notification" in window ? Notification.permission : "unsupported";
}

function notificationPermissionLabel(permission: NotificationPermission | "unsupported" | "native"): MessageKey {
  if (permission === "native") return "settings.notifications.permissionManagedByWindows";
  if (permission === "granted") return "settings.notifications.permissionAllowed";
  if (permission === "denied") return "settings.notifications.permissionDenied";
  if (permission === "default") return "settings.notifications.permissionNotRequested";
  return "settings.notifications.permissionUnavailable";
}

function notificationPermissionTone(permission: NotificationPermission | "unsupported" | "native"): OcTone {
  if (permission === "granted") return "success";
  if (permission === "denied") return "danger";
  return "muted";
}

function notificationPermissionDescription(permission: NotificationPermission | "unsupported" | "native"): MessageKey {
  if (permission === "native") return "settings.notifications.permissionNativeDetail";
  if (permission === "granted") return "settings.notifications.permissionGrantedDetail";
  if (permission === "denied") return "settings.notifications.permissionDeniedDetail";
  if (permission === "default") return "settings.notifications.permissionNotRequestedDetail";
  return "settings.notifications.permissionUnavailableDetail";
}
