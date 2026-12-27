import { settingsTargetProps } from "./settingsCatalog";
import { useEffect, useMemo, useState } from "react";
import { useClientPreferences, useSetClientPreferences, type SendShortcut } from "../../clientPreferences";
import { OcButton, OcCard, OcGroup, OcSelect, OcSlider, OcSettingsRow, OcStatus, OcSwitch } from "../../design-system/components";
import { type GlyphName } from "../IconGlyphs";
import type { OctopusClientAccessProfile } from "../../electron";
import { useAppErrorToast } from "../../toasts";
import { loadChatSettings, saveChatSettings } from "../chat/storage";
import { providerDefaultModel, providerDefaultReasoningEffort } from "../chat/chatWorkspaceCapabilities";
import type { ClientSurfaceDescriptor } from "../../shell/surfaceTypes";
import { clientNavigationDestinations } from "../../shell/navigation";
import { SettingsHeading } from "./SettingsHeading";
import { MarkActivitySettingsRow, NotificationSoundSettingsRow } from "./NotificationSettingsSection";

import { ProviderSummary, useDeclaredProviders } from "./SettingsProviderState";
import { readProjection, saveSetupFile } from "../../projectionClient";
import { serializeSetupFile, setupFileFromHome, setupFileName } from "../../onboarding/setupFile";
import { useClientExtensions } from "../../extensions/useClientExtensions";
import { useTranslate } from "../../i18n/I18nProvider";
import { interfaceLanguages, type InterfaceLanguage } from "../../i18n/catalog";
import { setInterfaceLanguage, useInterfaceLanguage } from "../../i18n/language";
export function GeneralSection({ accessProfile, surfaces }: { accessProfile: OctopusClientAccessProfile; surfaces: ClientSurfaceDescriptor[] }) {
  const t = useTranslate();
  const interfaceLanguage = useInterfaceLanguage();
  const preferences = useClientPreferences();
  const setClientPreferences = useSetClientPreferences();
  const providerState = useDeclaredProviders();
  const [providerInterfaceId, setProviderInterfaceId] = useState(
    () => loadChatSettings(accessProfile).providerInterfaceId,
  );
  const [loginItem, setLoginItem] = useState<{ supported: boolean; enabled: boolean; loading: boolean; error: string }>({
    supported: false,
    enabled: false,
    loading: accessProfile === "live",
    error: "",
  });
  const storedProviderMissing = Boolean(
    !providerState.loading && !providerState.error && providerInterfaceId
      && !providerState.providers.some((provider) => provider.id === providerInterfaceId),
  );
  const extensions = useClientExtensions(accessProfile);
  const [setupExport, setSetupExport] = useState<{ busy: boolean; note: string; error: string }>({ busy: false, note: "", error: "" });
  useAppErrorToast(providerState.error);
  useAppErrorToast(loginItem.error);
  useAppErrorToast(setupExport.error);

  async function exportHomeSetup() {
    setSetupExport({ busy: true, note: "", error: "" });
    try {
      const [scope, localPackages, applications, drivers] = await Promise.all([
        readProjection("projection.operator.os.scope"),
        readProjection("projection.operator.os.local_packages"),
        readProjection("projection.operator.os.applications"),
        readProjection("projection.operator.os.drivers"),
      ]);
      const file = setupFileFromHome({
        scope,
        localPackages,
        applications,
        drivers,
        installedExtensionIds: new Set(extensions.extensions.filter((extension) => extension.installed).map((extension) => extension.manifest.id)),
      });
      const saved = await saveSetupFile({ text: serializeSetupFile(file), suggestedName: setupFileName(file) });
      setSetupExport({ busy: false, note: saved.saved ? t("settings.general.exportSaved", { name: saved.name }) : "", error: "" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setSetupExport({ busy: false, note: "", error: message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "") || t("settings.general.exportFailed") });
    }
  }

  useEffect(() => {
    if (accessProfile !== "live" || !window.octopusTransport?.loginItemSettings) return;
    let cancelled = false;
    window.octopusTransport.loginItemSettings()
      .then((state) => {
        if (!cancelled) setLoginItem({ ...state, loading: false, error: "" });
      })
      .catch((error) => {
        if (!cancelled) setLoginItem({ supported: false, enabled: false, loading: false, error: error instanceof Error ? error.message : String(error) });
      });
    return () => { cancelled = true; };
  }, [accessProfile]);

  async function setOpenAtLogin(enabled: boolean) {
    const bridge = window.octopusTransport;
    if (!bridge?.loginItemSettings) return;
    setLoginItem((current) => ({ ...current, loading: true, error: "" }));
    try {
      const state = await bridge.loginItemSettings({ enabled });
      setLoginItem({ ...state, loading: false, error: "" });
    } catch (error) {
      setLoginItem((current) => ({ ...current, loading: false, error: error instanceof Error ? error.message : String(error) }));
    }
  }
  const providerOptions = useMemo(() => {
    const options = [
      { value: "", label: t("settings.general.providerInherit") },
      ...providerState.providers.map((provider) => ({ value: provider.id, label: provider.label })),
    ];
    if (storedProviderMissing) {
      return [{ value: providerInterfaceId, label: t("settings.general.providerNotDeclared", { name: providerInterfaceId }), disabled: true }, ...options];
    }
    return options;
  }, [providerInterfaceId, providerState.providers, storedProviderMissing, t]);
  const selectedProvider = providerState.providers.find((provider) => provider.id === providerInterfaceId);
  const effectiveStartupSurfaceId = preferences.startupSurfaceId === "inbox" ? "voice" : preferences.startupSurfaceId;
  const startupSurfaceOptions = useMemo(() => {
    const options: Array<{ value: string; label: string; glyph: GlyphName; disabled?: boolean }> = clientNavigationDestinations
      .filter((destination) => destination.id !== "inbox" && surfaces.some((surface) => surface.id === destination.surfaceId))
      .map((destination) => ({ value: destination.surfaceId, label: t(destination.labelKey), glyph: destination.glyph }));
    for (const surface of surfaces) {
      if (surface.id === "inbox" || options.some((option) => option.value === surface.id)) continue;
      options.push({ value: surface.id, label: surface.label, glyph: surface.glyph });
    }
    if (!options.some((option) => option.value === effectiveStartupSurfaceId)) {
      options.unshift({ value: effectiveStartupSurfaceId, label: t("settings.general.startupUnavailable", { name: effectiveStartupSurfaceId }), glyph: "descriptor", disabled: true });
    }
    return options;
  }, [effectiveStartupSurfaceId, surfaces, t]);

  function selectProvider(next: string) {
    const provider = providerState.providers.find((candidate) => candidate.id === next);
    const model = provider ? providerDefaultModel(provider) : null;
    const reasoningEffort = provider && model
      ? providerDefaultReasoningEffort(provider, model.model)
      : "";
    setProviderInterfaceId(next);
    saveChatSettings({
      providerInterfaceId: next,
      providerModel: model?.model ?? "",
      reasoningEffort,
    }, accessProfile);
  }

  return (
    <section className="settings-section">
      <SettingsHeading
        description={t("settings.general.description")}
        title={t("settings.section.general")}
      />

      <OcGroup title={t("settings.general.language")} description={t("settings.general.languageDescription")}>
        <OcCard>
          <OcSettingsRow {...settingsTargetProps("general.language")}
            control={(
              <OcSelect<string>
                label={t("settings.general.language")}
                onChange={(next) => setInterfaceLanguage(next as InterfaceLanguage)}
                options={[
                  { value: "system", label: t("settings.general.languageSystem") },
                  { value: "en", label: t("settings.general.languageEnglish") },
                  { value: "zh-Hans", label: t("settings.general.languageChinese") },
                ].filter((option) => interfaceLanguages.includes(option.value as InterfaceLanguage))}
                value={interfaceLanguage}
              />
            )}
            description={t("settings.general.languageDescription")}
            label={t("settings.general.language")}
          />
        </OcCard>
      </OcGroup>

      <OcGroup title={t("settings.general.startupGroup")} description={t("settings.general.startupGroupDescription")}>
        <OcCard>
          <OcSettingsRow {...settingsTargetProps("general.first-surface")}
            control={(
              <OcSelect<string>
                label={t("settings.general.openOnLaunch")}
                onChange={(startupSurfaceId) => setClientPreferences({ startupSurfaceId })}
                options={startupSurfaceOptions}
                value={effectiveStartupSurfaceId}
              />
            )}
            description={t("settings.general.openOnLaunchDescription")}
            label={t("settings.general.openOnLaunch")}
          />
          <OcSettingsRow {...settingsTargetProps("general.internal-runs")}
            control={(
              <OcSwitch
                checked={preferences.showInternalRuns}
                label={t("settings.general.internalRunsSwitch")}
                onCheckedChange={(showInternalRuns) => setClientPreferences({ showInternalRuns })}
              />
            )}
            description={t("settings.general.internalRunsDescription")}
            label={t("settings.general.internalRuns")}
          />
          <OcSettingsRow {...settingsTargetProps("general.task-pane-width")}
            control={(
              <OcSlider
                className="settings-slider-control"
                formatValue={(value) => `${value}%`}
                label={t("settings.general.taskPaneWidth")}
                max={68}
                min={28}
                onChange={(secondaryTaskPaneWidthPercent) => setClientPreferences({ secondaryTaskPaneWidthPercent })}
                step={1}
                value={preferences.secondaryTaskPaneWidthPercent}
              />
            )}
            description={t("settings.general.taskPaneWidthDescription")}
            label={t("settings.general.taskPaneWidth")}
          />
        </OcCard>
      </OcGroup>

      <OcGroup title={t("settings.general.composerGroup")} description={t("settings.general.composerGroupDescription")}>
        <OcCard>
          <OcSettingsRow {...settingsTargetProps("general.send-shortcut")}
            control={(
              <OcSelect<SendShortcut>
                label={t("settings.general.sendShortcut")}
                onChange={(sendShortcut) => setClientPreferences({ sendShortcut })}
                options={[
                  { value: "enter", label: t("settings.general.sendShortcutEnter") },
                  { value: "cmd-if-multiline", label: window.octopusTransport?.platform === "win32" ? t("settings.general.sendShortcutCtrlMultiline") : t("settings.general.sendShortcutCmdMultiline") },
                  { value: "cmd-always", label: window.octopusTransport?.platform === "win32" ? t("settings.general.sendShortcutCtrlAlways") : t("settings.general.sendShortcutCmdAlways") },
                ]}
                value={preferences.sendShortcut}
              />
            )}
            description={t("settings.general.sendShortcutDescription")}
            label={t("settings.general.sendShortcut")}
          />
          <OcSettingsRow {...settingsTargetProps("general.spell-check")}
            control={(
              <OcSwitch
                checked={preferences.spellcheckEnabled}
                label={t("settings.general.spellCheck")}
                onCheckedChange={(spellcheckEnabled) => setClientPreferences({ spellcheckEnabled })}
              />
            )}
            description={t("settings.general.spellCheckDescription")}
            label={t("settings.general.spellCheck")}
          />
          <OcSettingsRow {...settingsTargetProps("general.active-reply")}
            control={<span className="text-sm text-token-text-secondary">{t("settings.general.activeReplyValue")}</span>}
            description={t("settings.general.activeReplyDescription")}
            label={t("settings.general.activeReplyLabel")}
          />
          <OcSettingsRow {...settingsTargetProps("general.work-mode")}
            control={(
              <OcSelect<"detailed" | "concise">
                label={t("settings.general.technicalDetail")}
                onChange={(technicalDetailLevel) => setClientPreferences({ technicalDetailLevel })}
                options={[
                  { value: "detailed", label: t("settings.general.technicalDetailDetailed") },
                  { value: "concise", label: t("settings.general.technicalDetailConcise") },
                ]}
                value={preferences.technicalDetailLevel}
              />
            )}
            description={t("settings.general.workModeDescription")}
            label={t("settings.general.workMode")}
          />
        </OcCard>
      </OcGroup>

      <OcGroup
        title={t("settings.general.providerGroup")}
        description={t("settings.general.providerGroupDescription")}
      >
        <OcCard>
          <OcSettingsRow {...settingsTargetProps("general.provider")}
            control={(
              <OcSelect<string>
                className="settings-provider-select"
                disabled={providerState.loading || providerOptions.length === 0}
                error={providerState.error || (storedProviderMissing ? t("settings.general.providerUnavailable") : undefined)}
                label={t("settings.general.providerSelect")}
                onChange={selectProvider}
                options={providerOptions}
                placeholder={providerState.loading ? t("settings.general.providerLoading") : t("settings.general.providerPlaceholder")}
                value={providerInterfaceId}
              />
            )}
            description={providerInterfaceId
              ? t("settings.general.providerStored")
              : t("settings.general.providerInherited")}
            label={t("settings.general.provider")}
          />
          {selectedProvider ? <ProviderSummary provider={selectedProvider} compact /> : null}
        </OcCard>
      </OcGroup>

      <OcGroup title={t("settings.general.applicationGroup")} description={t("settings.general.applicationGroupDescription")}>
        <OcCard>
          <OcSettingsRow {...settingsTargetProps("general.on-launch")}
            control={<OcStatus label={t("settings.general.restoreLastSurface")} tone="neutral" />}
            description={t("settings.general.onLaunchDescription")}
            label={t("settings.general.onLaunch")}
          />
          <OcSettingsRow {...settingsTargetProps("general.open-at-login")}
            control={accessProfile === "live" ? (
              <OcSwitch
                checked={loginItem.enabled}
                disabled={loginItem.loading || !loginItem.supported}
                label={t("settings.general.openAtLogin")}
                onCheckedChange={(enabled) => void setOpenAtLogin(enabled)}
              />
            ) : <OcStatus label={t("settings.general.administratorOnly")} tone="muted" />}
            description={t("settings.general.openAtLoginDescription")}
            label={t("settings.general.openAtLogin")}
            meta={accessProfile === "live" && !loginItem.loading && !loginItem.supported ? t("settings.general.openAtLoginUnavailable") : undefined}
          />
          <OcSettingsRow {...settingsTargetProps("general.keep-awake")}
            control={(
              <OcSwitch
                checked={preferences.keepAwakeDuringRuns}
                label={t("settings.general.keepAwakeSwitch")}
                onCheckedChange={(keepAwakeDuringRuns) => setClientPreferences({ keepAwakeDuringRuns })}
              />
            )}
            description={t("settings.general.keepAwakeDescription")}
            label={t("settings.general.keepAwake")}
          />
        </OcCard>
      </OcGroup>
      {accessProfile === "live" ? (
        <OcGroup title={t("settings.general.setupGroup")} description={t("settings.general.setupGroupDescription")}>
          <OcCard>
            <OcSettingsRow {...settingsTargetProps("general.export-setup")}
              control={(
                <OcButton busy={setupExport.busy} disabled={setupExport.busy || extensions.loading} onClick={() => void exportHomeSetup()}>
                  {t("settings.general.exportSetup")}
                </OcButton>
              )}
              description={t("settings.general.setupFileDescription")}
              label={t("settings.general.setupFile")}
              meta={setupExport.note || undefined}
            />
          </OcCard>
        </OcGroup>
      ) : null}
      <OcGroup title={t("settings.general.notificationsGroup")}>
        <OcCard>
          <MarkActivitySettingsRow />
          <NotificationSoundSettingsRow />
        </OcCard>
      </OcGroup>
    </section>
  );
}
