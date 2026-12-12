import { settingsTargetProps } from "./settingsCatalog";
import { useClientPreferences, useSetClientPreferences, type WorkerEnvironmentDefaultPanel } from "../../clientPreferences";
import { OcCard, OcGroup, OcSelect, OcSettingsRow, OcStatus, OcSwitch } from "../../design-system/components";
import type { OctopusClientAccessProfile } from "../../electron";
import { SettingsHeading } from "./SettingsHeading";
import { GestureManager } from "./GestureManager";
import { useTranslate } from "../../i18n/I18nProvider";

export function GesturesSection({ accessProfile }: { accessProfile: OctopusClientAccessProfile }) {
  const t = useTranslate();
  return (
    <section {...settingsTargetProps("gestures.controls")} className="settings-section">
      <SettingsHeading
        description={t("settings.gestures.description")}
        title={t("settings.section.gestures")}
      />
      <GestureManager accessProfile={accessProfile} />
    </section>
  );
}

export function WorkerEnvironmentSettingsSection() {
  const t = useTranslate();
  const preferences = useClientPreferences();
  const setClientPreferences = useSetClientPreferences();
  return (
    <section className="settings-section">
      <SettingsHeading
        description={t("settings.workerEnv.description")}
        title={t("settings.section.workerEnvironments")}
      />

      <OcGroup title={t("settings.workerEnv.viewerGroup")} description={t("settings.workerEnv.viewerGroupDescription")}>
        <OcCard>
          <OcSettingsRow {...settingsTargetProps("worker-environments.default")}
            control={(
              <OcSelect<WorkerEnvironmentDefaultPanel>
                label={t("settings.workerEnv.defaultSurface")}
                onChange={(workerEnvironmentDefaultPanel) => setClientPreferences({ workerEnvironmentDefaultPanel })}
                options={[
                  { value: "auto", label: t("settings.workerEnv.bestAvailable") },
                  { value: "browser", label: t("settings.workerEnv.browser") },
                  { value: "changes", label: t("settings.workerEnv.changes") },
                ]}
                value={preferences.workerEnvironmentDefaultPanel}
              />
            )}
            description={t("settings.workerEnv.defaultSurfaceDescription")}
            label={t("settings.workerEnv.defaultSurface")}
          />
          <OcSettingsRow {...settingsTargetProps("worker-environments.restore")}
            control={(
              <OcSwitch
                checked={preferences.restoreWorkerEnvironmentLayouts}
                label={t("settings.workerEnv.restore")}
                onCheckedChange={(restoreWorkerEnvironmentLayouts) => setClientPreferences({ restoreWorkerEnvironmentLayouts })}
              />
            )}
            description={t("settings.workerEnv.restoreDescription")}
            label={t("settings.workerEnv.restore")}
          />
          <OcSettingsRow {...settingsTargetProps("worker-environments.preview")}
            control={(
              <OcSwitch
                checked={preferences.previewWorkerEnvironmentFiles}
                label={t("settings.workerEnv.filePreviewSwitch")}
                onCheckedChange={(previewWorkerEnvironmentFiles) => setClientPreferences({ previewWorkerEnvironmentFiles })}
              />
            )}
            description={t("settings.workerEnv.filePreviewDescription")}
            label={t("settings.workerEnv.filePreview")}
          />
        </OcCard>
      </OcGroup>

      <OcGroup title={t("settings.workerEnv.safetyGroup")} description={t("settings.workerEnv.safetyGroupDescription")}>
        <OcCard>
          <OcSettingsRow {...settingsTargetProps("worker-environments.browser-control")}
            control={<OcStatus label={t("settings.workerEnv.alwaysAsk")} tone="success" />}
            description={t("settings.workerEnv.manualBrowserControlDescription")}
            label={t("settings.workerEnv.manualBrowserControl")}
          />
          <OcSettingsRow {...settingsTargetProps("worker-environments.direct-viewers")}
            control={<OcStatus label={t("settings.workerEnv.descriptorBounded")} tone="success" />}
            description={t("settings.workerEnv.directViewersDescription")}
            label={t("settings.workerEnv.directViewers")}
          />
        </OcCard>
      </OcGroup>
    </section>
  );
}
