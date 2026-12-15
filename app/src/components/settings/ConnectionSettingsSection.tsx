import { OcLoadingRows } from "../../design-system/LoadingSkeleton";
import { useEffect, useState } from "react";
import { OcButton, OcCard, OcEmptyState, OcGroup, OcStatus, OcTextField } from "../../design-system/components";
import type { OctopusAppInfo, OctopusTransportDefaults } from "../../electron";
import { loadRuntimePrefs, saveRuntimePrefs, validateRuntimeEndpoint } from "../../runtimeClient";
import { useAppErrorToast } from "../../toasts";
import { SettingsHeading } from "./SettingsHeading";

import { FactRow, ProviderCard, useDeclaredProviders } from "./SettingsProviderState";
import { settingsTargetProps } from "./settingsCatalog";
import { useTranslate } from "../../i18n/I18nProvider";
import { errorText } from "../../errorText";
export function ConnectionsSection() {
  const t = useTranslate();
  const providerState = useDeclaredProviders();
  const [info, setInfo] = useState<OctopusAppInfo | null>(null);
  const [defaults, setDefaults] = useState<OctopusTransportDefaults | null>(null);
  const [endpoint, setEndpoint] = useState(() => loadRuntimePrefs().baseUrl);
  const [savedEndpoint, setSavedEndpoint] = useState(() => loadRuntimePrefs().baseUrl);
  const [saveState, setSaveState] = useState<"idle" | "checking" | "saved" | "error">("idle");
  const [endpointError, setEndpointError] = useState("");
  useAppErrorToast(endpointError);
  useAppErrorToast(providerState.error);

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

  async function persistEndpoint() {
    setSaveState("checking");
    setEndpointError("");
    try {
      await validateRuntimeEndpoint(endpoint);
      saveRuntimePrefs({ baseUrl: endpoint });
      const stored = loadRuntimePrefs().baseUrl;
      setEndpoint(stored);
      setSavedEndpoint(stored);
      setSaveState("saved");
    } catch (error) {
      setSaveState("error");
      setEndpointError(error instanceof Error ? error.message : String(error));
    }
  }

  return (
    <section className="settings-section">
      <SettingsHeading
        description={t("settings.connections.description")}
        title={t("settings.section.connections")}
      />

      <OcGroup {...settingsTargetProps("connections.endpoint")} title={t("settings.connections.connectionGroup")} description={t("settings.connections.connectionGroupDescription")}>
        <OcCard>
          <div className="settings-endpoint-editor">
            <OcTextField
              error={endpointError || undefined}
              label={t("settings.connections.runtimeEndpoint")}
              onChange={(event) => {
                setEndpoint(event.currentTarget.value);
                setSaveState("idle");
                setEndpointError("");
              }}
              placeholder="http://127.0.0.1:9800"
              showLabel
              value={endpoint}
            />
            <div className="settings-endpoint-actions">
              {saveState === "saved" ? <OcStatus label={t("settings.connections.saved")} tone="success" /> : null}
              {saveState === "checking" ? <OcStatus label={t("settings.connections.validating")} tone="muted" /> : null}
              <OcButton
                disabled={saveState === "checking" || endpoint.trim() === savedEndpoint}
                onClick={() => void persistEndpoint()}
                variant="primary"
              >
                {t("settings.connections.saveEndpoint")}
              </OcButton>
            </div>
          </div>
        </OcCard>
      </OcGroup>

      <OcGroup {...settingsTargetProps("connections.facts")} title={t("settings.connections.factsGroup")} description={t("settings.connections.factsGroupDescription")}>
        <OcCard>
          <FactRow label={t("settings.connections.application")} value={info?.name ?? t("settings.connections.notReportedEnvironment")} />
          <FactRow label={t("settings.connections.version")} value={info ? (info.isPackaged ? info.version : t("settings.connections.versionDevelopment", { version: info.version })) : t("settings.connections.notReported")} />
          <FactRow label={t("settings.connections.platform")} value={info?.platform ?? t("settings.connections.notReported")} />
          <FactRow label={t("settings.connections.octopusHome")} mono value={defaults?.octopusHome || t("settings.connections.notResolved")} />
          <FactRow label={t("settings.connections.activeRegistry")} mono value={defaults?.registryRoot || providerState.registryRoot || t("settings.connections.notResolved")} />
          <FactRow label={t("settings.connections.runtimeState")} mono value={defaults?.stateRoot || t("settings.connections.notResolved")} />
          <FactRow label={t("settings.connections.movementLedger")} mono value={defaults?.ledgerPath || t("settings.connections.notResolved")} />
          <FactRow label={t("settings.connections.sourceCheckout")} mono value={defaults?.repoRoot || providerState.repoRoot || t("settings.connections.notResolved")} />
          <FactRow label={t("settings.connections.desktopEndpoint")} mono value={defaults?.endpoint || t("settings.connections.notReported")} />
        </OcCard>
      </OcGroup>

      <OcGroup
        {...settingsTargetProps("connections.providers")}
        title={t("settings.connections.providersGroup")}
        description={t("settings.connections.providersGroupDescription")}
      >
        <div className="settings-provider-grid">
          {providerState.providers.map((provider) => <ProviderCard key={provider.id} provider={provider} />)}
          {providerState.loading && !providerState.providers.length ? <OcLoadingRows label={t("settings.connections.readingProviders")} /> : null}
          {!providerState.loading && providerState.providers.length === 0 ? (
            <OcEmptyState
              className="min-h-0 py-6"
              detail={providerState.error ? <span title={providerState.error}>{errorText(providerState.error, t)}</span> : undefined}
              glyph={providerState.error ? "warning" : undefined}
              size="compact"
              title={providerState.error ? t("settings.connections.providersUnavailable") : t("settings.connections.noProviders")}
              tone={providerState.error ? "danger" : "neutral"}
            />
          ) : null}
        </div>
      </OcGroup>
    </section>
  );
}
