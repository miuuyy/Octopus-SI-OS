import { settingsTargetProps } from "./settingsCatalog";
import { useState } from "react";
import { OcButton, OcCard, OcDialog, OcDialogFooter, OcDialogHeader, OcGroup, OcSettingsRow, OcStatus } from "../../design-system/components";
import { SettingsHeading } from "./SettingsHeading";
import type { ClientSurfaceAdmissionVerdict } from "../../client-surfaces/types";
import type { OctopusClientAccessProfile } from "../../electron";
import { replaceClientProfileStorageWithRecovery } from "../../clientLocalDataRecovery";

import { FactRow } from "./SettingsProviderState";
import { useTranslate } from "../../i18n/I18nProvider";
export function TestLabSection({
  accessProfile,
  documentRoot,
  documentVerdicts,
  surfaceErrors,
}: {
  accessProfile: OctopusClientAccessProfile;
  documentRoot: string;
  documentVerdicts: ClientSurfaceAdmissionVerdict[];
  surfaceErrors: string[];
}) {
  const t = useTranslate();
  const [resetState, setResetState] = useState<"idle" | "resetting" | "error">("idle");
  const [confirmReset, setConfirmReset] = useState(false);
  const admitted = documentVerdicts.filter((verdict) => verdict.passed);
  const refused = documentVerdicts.filter((verdict) => !verdict.passed);

  function resetTestState() {
    setResetState("resetting");
    setConfirmReset(false);
    try {
      replaceClientProfileStorageWithRecovery(
        accessProfile,
        [],
        "replace",
        "Test state reset",
      );
    } catch {
      setResetState("error");
    }
  }

  return (
    <>
    <section className="settings-section">
      <SettingsHeading
        description={t("settings.testLab.description")}
        title={t("settings.section.testLab")}
      />

      <OcGroup title={t("settings.testLab.fixturesGroup")} description={t("settings.testLab.fixturesGroupDescription")}>
        <OcCard>
          <OcSettingsRow {...settingsTargetProps("test.fixtures")}
            control={<OcStatus label={t("settings.testLab.enabled")} tone="success" />}
            description={t("settings.testLab.projectionFixturesDescription")}
            label={t("settings.testLab.projectionFixtures")}
          />
          <OcSettingsRow {...settingsTargetProps("test.widgets")}
            control={<OcStatus label={t("settings.testLab.enabled")} tone="success" />}
            description={t("settings.testLab.widgetDocumentsDescription")}
            label={t("settings.testLab.widgetDocuments")}
          />
          <OcSettingsRow {...settingsTargetProps("test.voice")}
            control={<OcStatus label={t("settings.testLab.enabled")} tone="success" />}
            description={t("settings.testLab.voiceActivityDescription")}
            label={t("settings.testLab.voiceActivity")}
          />
        </OcCard>
      </OcGroup>

      <OcGroup title={t("settings.experiments.title")} description={t("settings.testLab.experimentsGroupDescription")}>
        <OcCard>
          <OcSettingsRow {...settingsTargetProps("test.channel")}
            control={<OcStatus label={t("settings.testLab.testOnly")} tone="warning" />}
            description={t("settings.testLab.labChannelDescription")}
            label={t("settings.testLab.labChannel")}
          />
          <OcSettingsRow {...settingsTargetProps("test.worker-environments")}
            control={<OcStatus label={t("settings.testLab.enabled")} tone="success" />}
            description={t("settings.testLab.workerEnvironmentFixturesDescription")}
            label={t("settings.testLab.workerEnvironmentFixtures")}
          />
          <OcSettingsRow {...settingsTargetProps("test.reset")}
            control={(
              <div className="settings-inline-actions">
                {resetState === "error" ? <OcStatus label={t("settings.testLab.couldNotReset")} tone="danger" /> : null}
                <OcButton disabled={resetState === "resetting"} onClick={() => setConfirmReset(true)} variant="secondary">
                  {resetState === "resetting" ? t("settings.testLab.resetting") : t("settings.testLab.reset")}
                </OcButton>
              </div>
            )}
            description={t("settings.testLab.resetTestStateDescription")}
            label={t("settings.testLab.resetTestState")}
          />
        </OcCard>
      </OcGroup>

      <OcGroup title={t("settings.testLab.admissionGroup")} description={t("settings.testLab.admissionGroupDescription")}>
        <OcCard>
          <FactRow label={t("settings.testLab.documentRoot")} mono value={documentRoot || t("settings.connections.notReported")} />
          <FactRow label={t("settings.testLab.admitted")} value={String(admitted.length)} />
          <FactRow label={t("settings.testLab.refused")} value={String(refused.length)} />
          <FactRow label={t("settings.testLab.transportErrors")} value={String(surfaceErrors.length)} />
          {documentVerdicts.slice(0, 8).map((verdict) => (
            <OcSettingsRow
              control={<OcStatus label={verdict.passed ? t("settings.testLab.admitted") : t("settings.testLab.refused")} tone={verdict.passed ? "success" : "danger"} />}
              description={verdict.passed
                ? t("settings.testLab.verdictLine", { count: verdict.details.node_count, depth: verdict.details.max_depth, digest: verdict.details.source_digest.slice(0, 12) })
                : verdict.details.issues[0]?.message || t("settings.testLab.notPassed")}
              key={`${verdict.details.source_digest}:${verdict.details.document_id || "unknown"}`}
              label={verdict.details.document_id || t("settings.testLab.unreadable")}
            />
          ))}
          {surfaceErrors.slice(0, 3).map((error) => (
            <OcSettingsRow
              control={<OcStatus label={t("settings.testLab.transportError")} tone="danger" />}
              description={error}
              key={error}
              label={t("settings.testLab.transportErrorLabel")}
            />
          ))}
        </OcCard>
      </OcGroup>
    </section>
    <OcDialog
      ariaLabelledBy="test-lab-reset-title"
      busy={resetState === "resetting"}
      onClose={() => setConfirmReset(false)}
      open={confirmReset}
      panelClassName="max-w-md"
    >
      <OcDialogHeader
        closeDisabled={resetState === "resetting"}
        description={t("settings.testLab.resetDialogDescription")}
        onClose={() => setConfirmReset(false)}
        title={t("settings.testLab.resetDialogTitle")}
        titleId="test-lab-reset-title"
      />
      <OcDialogFooter>
        <OcButton disabled={resetState === "resetting"} onClick={() => setConfirmReset(false)} variant="ghost">{t("common.cancel")}</OcButton>
        <OcButton disabled={resetState === "resetting"} onClick={resetTestState} tone="danger" variant="primary">
          {resetState === "resetting" ? t("settings.testLab.resetting") : t("settings.testLab.resetTestData")}
        </OcButton>
      </OcDialogFooter>
    </OcDialog>
    </>
  );
}
