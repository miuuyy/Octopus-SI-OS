import { clientExperiments, useClientExperimentState, useSetClientExperiment } from "../../clientExperiments";
import { OcCard, OcSettingsRow, OcSwitch } from "../../design-system/components";
import type { OctopusClientAccessProfile } from "../../electron";
import { settingsTargetProps } from "./settingsCatalog";
import { SettingsHeading } from "./SettingsHeading";
import { useTranslate } from "../../i18n/I18nProvider";

export function ExperimentsSection({ accessProfile }: { accessProfile: OctopusClientAccessProfile }) {
  const t = useTranslate();
  const state = useClientExperimentState(accessProfile);
  const setExperiment = useSetClientExperiment(accessProfile);
  return (
    <section {...settingsTargetProps("experiments.list")} className="settings-section">
      <SettingsHeading
        description={t("settings.experiments.description")}
        title={t("settings.experiments.title")}
      />
      <OcCard>
        {clientExperiments.map((experiment) => (
          <OcSettingsRow
            control={(
              <OcSwitch
                checked={!state.disabled.includes(experiment.id)}
                label={t(experiment.titleKey)}
                onCheckedChange={(enabled) => setExperiment(experiment.id, enabled)}
              />
            )}
            description={t("settings.experiments.signals", {
              description: t(experiment.descriptionKey),
              question: t(experiment.questionKey),
              count: state.signals[experiment.id] ?? 0,
              signalLabel: t(experiment.signalLabelKey),
            })}
            key={experiment.id}
            label={t(experiment.titleKey)}
          />
        ))}
      </OcCard>
    </section>
  );
}
