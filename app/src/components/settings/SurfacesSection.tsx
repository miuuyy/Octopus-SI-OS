import { useMemo, useState } from "react";
import {
  useClientPreferences,
  useSetClientPreferences,
} from "../../clientPreferences";
import type { AdmittedClientSurfaceDocument, ClientSurfaceDocument } from "../../client-surfaces/types";
import { OcButton, OcCard, OcGroup, OcSettingsRow, OcStatus, OcSwitch } from "../../design-system/components";
import type { OctopusClientAccessProfile } from "../../electron";
import { copyText } from "../../runtimeFormat";
import { clientNavigationDestinations } from "../../shell/navigation";
import type { ClientSurfaceDescriptor } from "../../shell/surfaceTypes";
import { Glyph } from "../IconGlyphs";
import { SettingsHeading } from "./SettingsHeading";
import { useTranslate, type Translate } from "../../i18n/I18nProvider";

type CopyState = "idle" | "root" | "document" | "template" | "error";

export function SurfacesSection({
  accessProfile,
  documentRoot,
  documents,
  surfaceErrors,
  surfaces,
}: {
  accessProfile: OctopusClientAccessProfile;
  documentRoot: string;
  documents: AdmittedClientSurfaceDocument[];
  surfaceErrors: string[];
  surfaces: ClientSurfaceDescriptor[];
}) {
  const t = useTranslate();
  const preferences = useClientPreferences();
  const setClientPreferences = useSetClientPreferences();
  const [selectedDigest, setSelectedDigest] = useState("");
  const [copyState, setCopyState] = useState<CopyState>("idle");
  const navigationSurfaces = surfaces;
  const primaryDestinations = new Set(clientNavigationDestinations.map((destination) => destination.surfaceId));
  const hidden = new Set(preferences.hiddenSurfaceIds);
  const navigationSurfaceIds = new Set(navigationSurfaces.map((surface) => surface.id));
  const hiddenNavigationSurfaceIds = preferences.hiddenSurfaceIds.filter((surfaceId) => navigationSurfaceIds.has(surfaceId));
  const selected = useMemo(
    () => documents.find((document) => document.sourceDigest === selectedDigest) ?? documents[0] ?? null,
    [documents, selectedDigest],
  );

  const setSurfaceVisible = (surfaceId: string, visible: boolean) => {
    const next = new Set(preferences.hiddenSurfaceIds);
    if (visible) next.delete(surfaceId);
    else next.add(surfaceId);
    setClientPreferences({ hiddenSurfaceIds: [...next] });
  };

  async function copy(value: string, state: Exclude<CopyState, "idle" | "error">) {
    const copied = await copyText(value);
    setCopyState(copied ? state : "error");
    window.setTimeout(() => setCopyState("idle"), 1_500);
  }

  return (
    <section className="settings-section settings-surfaces-section">
      <SettingsHeading
        description={t("settings.surfaces.description")}
        title={t("settings.section.surfaces")}
      />

      <OcGroup
        actions={hiddenNavigationSurfaceIds.length > 0 ? (
          <OcButton onClick={() => setClientPreferences({ hiddenSurfaceIds: preferences.hiddenSurfaceIds.filter((surfaceId) => !navigationSurfaceIds.has(surfaceId)) })} variant="ghost">
            {t("settings.surfaces.showAll")}
          </OcButton>
        ) : null}
        description={t("settings.surfaces.navigationGroupDescription")}
        title={t("settings.surfaces.navigationGroup")}
      >
        <OcCard>
          {navigationSurfaces.map((surface) => {
            const required = primaryDestinations.has(surface.id);
            const visible = required || !hidden.has(surface.id);
            return (
              <OcSettingsRow
                control={(
                  <OcSwitch
                    checked={visible}
                    disabled={required}
                    label={t("settings.surfaces.showNamed", { name: surface.label })}
                    onCheckedChange={(checked) => setSurfaceVisible(surface.id, checked)}
                  />
                )}
                description={required ? t("settings.surfaces.requiredDestination") : surfaceDescription(surface, t)}
                key={surface.id}
                label={(
                  <span className="settings-surface-label">
                    <Glyph name={surface.glyph} size={16} />
                    <span>{surface.label}</span>
                  </span>
                )}
              />
            );
          })}
        </OcCard>
      </OcGroup>

      <OcGroup
        description={t("settings.surfaces.registryGroupDescription")}
        title={t("settings.surfaces.registryGroup")}
      >
        <OcCard>
          {documents.length ? documents.map((admitted) => {
            const document = admitted.document;
            return (
              <OcSettingsRow
                control={(
                  <div className="settings-inline-actions">
                    <OcStatus label={document.release_channel === "stable" ? t("settings.surfaces.statusStable") : t("settings.surfaces.statusTest")} tone={document.release_channel === "stable" ? "success" : "warning"} />
                    <OcButton onClick={() => setSelectedDigest(admitted.sourceDigest)} size="sm" variant="ghost">
                      {t("settings.surfaces.details")}
                    </OcButton>
                  </div>
                )}
                description={t("settings.surfaces.documentLine", {
                  target: surfaceTargetLabel(document, t),
                  revision: document.revision,
                  path: admitted.sourcePath,
                })}
                key={admitted.sourceDigest}
                label={(
                  <span className="settings-surface-label">
                    <Glyph name={document.glyph} size={16} />
                    <span>{document.title}</span>
                  </span>
                )}
              />
            );
          }) : (
            <OcSettingsRow
              control={<OcStatus label={t("settings.surfaces.empty")} tone="muted" />}
              description={accessProfile === "live"
                ? t("settings.surfaces.noDocumentsLive")
                : accessProfile === "watch"
                  ? t("settings.surfaces.noDocumentsWatch")
                  : t("settings.surfaces.noDocumentsLab")}
              label={t("settings.surfaces.noDocuments")}
            />
          )}
        </OcCard>
      </OcGroup>

      {selected ? (
        <OcGroup
          actions={(
            <OcButton onClick={() => void copy(JSON.stringify(selected.document, null, 2), "document")} size="sm" variant="ghost">
              {copyState === "document" ? t("settings.surfaces.copied") : t("settings.surfaces.copyDocument")}
            </OcButton>
          )}
          description={t("settings.surfaces.admissionGroupDescription")}
          title={selected.document.title}
        >
          <OcCard>
            <SurfaceFact label={t("settings.surfaces.factDocumentId")} mono value={selected.document.id} />
            <SurfaceFact label={t("settings.surfaces.factTarget")} value={surfaceTargetLabel(selected.document, t)} />
            <SurfaceFact label={t("settings.surfaces.factRelease")} value={selected.document.release_channel} />
            <SurfaceFact label={t("settings.surfaces.factRevision")} value={String(selected.document.revision)} />
            <SurfaceFact label={t("settings.surfaces.factSource")} mono value={selected.sourcePath} />
            <SurfaceFact label={t("settings.surfaces.factDigest")} mono value={selected.sourceDigest} />
            <SurfaceFact label={t("settings.surfaces.factRenderer")} value={selected.document.render.kind} />
            <SurfaceFact label={t("settings.surfaces.factVerifiedNodes")} value={t("settings.surfaces.verifiedNodesValue", { count: selected.verdict.details.node_count, depth: selected.verdict.details.max_depth })} />
            {selected.sourceArtifactId ? <SurfaceFact label={t("settings.surfaces.factArtifact")} mono value={selected.sourceArtifactId} /> : null}
            {selected.sourceRunId ? <SurfaceFact label={t("settings.surfaces.factRun")} mono value={selected.sourceRunId} /> : null}
            {selected.sourceInterfaceId ? <SurfaceFact label={t("settings.surfaces.factInterface")} mono value={selected.sourceInterfaceId} /> : null}
          </OcCard>
        </OcGroup>
      ) : null}

      <OcGroup
        description={accessProfile === "lab"
          ? t("settings.surfaces.transportDescriptionLab")
          : accessProfile === "watch"
            ? t("settings.surfaces.transportDescriptionWatch")
            : t("settings.surfaces.transportDescriptionLive")}
        title={t("settings.surfaces.transportGroup")}
      >
        <OcCard>
          <OcSettingsRow
            control={(
              <OcButton disabled={!documentRoot} onClick={() => void copy(documentRoot, "root")} size="sm" variant="secondary">
                {copyState === "root" ? t("settings.surfaces.copied") : t("settings.surfaces.copyPath")}
              </OcButton>
            )}
            description={documentRoot || t("settings.surfaces.documentRootMissing")}
            label={t("settings.surfaces.documentRoot")}
          />
          {accessProfile === "lab" ? (
            <OcSettingsRow
              control={(
                <OcButton onClick={() => void copy(JSON.stringify(testWidgetTemplate(), null, 2), "template")} size="sm" variant="secondary">
                  {copyState === "template" ? t("settings.surfaces.copied") : t("settings.surfaces.copyTemplate")}
                </OcButton>
              )}
              description={t("settings.surfaces.starterDocumentDescription")}
              label={t("settings.surfaces.starterDocument")}
            />
          ) : null}
          {copyState === "error" ? (
            <OcSettingsRow
              control={<OcStatus label={t("settings.surfaces.copyFailed")} tone="danger" />}
              description={t("settings.surfaces.clipboardRefused")}
              label={t("settings.surfaces.clipboard")}
            />
          ) : null}
          {surfaceErrors.slice(0, 4).map((error) => (
            <OcSettingsRow
              control={<OcStatus label={t("settings.surfaces.refused")} tone="danger" />}
              description={error}
              key={error}
              label={t("settings.surfaces.surfaceDocument")}
            />
          ))}
        </OcCard>
      </OcGroup>
    </section>
  );
}

function SurfaceFact({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <OcSettingsRow
      control={<span className={`settings-fact${mono ? " is-mono" : ""}`} title={value}>{value}</span>}
      label={label}
    />
  );
}

function surfaceTargetLabel(document: ClientSurfaceDocument, t: Translate): string {
  const target = document.target;
  if (target.kind === "voice.widget") return t("settings.surfaces.targetVoiceWidget", { slot: target.slot });
  if (target.kind === "voice.window") return t("settings.surfaces.targetVoiceWindow", { slot: target.slot });
  if (target.kind === "workspace.surface") return t("settings.surfaces.targetPlacement", { placements: target.placements.join(" + ") });
  return t("settings.surfaces.targetWorkerEnvironment", { id: target.worker_environment_id });
}

function testWidgetTemplate(): ClientSurfaceDocument {
  return {
    schema: "octopus.client_surface",
    schema_version: 1,
    release_channel: "lab",
    id: "voice.example",
    revision: 1,
    title: "Example widget",
    glyph: "descriptor",
    target: {
      kind: "voice.widget",
      slot: "right",
      order: 50,
      layout: {
        min_width: 180,
        preferred_width: 240,
        max_width: 360,
        min_height: 120,
        preferred_height: 160,
        max_height: 240,
        content_fit: "reflow",
      },
    },
    data: { status: "Ready" },
    render: {
      kind: "native",
      density: "compact",
      root: {
        type: "stack",
        gap: "sm",
        children: [
          { type: "status", label: "Document admitted", state: { path: "data.status" }, tone: "positive" },
          { type: "button", label: "Open settings", glyph: "settings", variant: "secondary", action: { event: "client.command", payload: { command: "open_settings" } } },
        ],
      },
    },
  };
}

function surfaceDescription(surface: ClientSurfaceDescriptor, t: Translate): string {
  switch (surface.rendererKind) {
    case "builtin.dashboard":
      return t("settings.surfaces.descriptionDashboard");
    case "builtin.registry":
      return t("settings.surfaces.descriptionRegistry");
    case "builtin.worker_environments":
      return t("settings.surfaces.descriptionWorkerEnvironments");
    case "builtin.event_log":
      return t("settings.surfaces.descriptionEventLog");
    case "builtin.applications":
      return t("settings.surfaces.descriptionApplications");
    case "builtin.drivers":
      return t("settings.surfaces.descriptionDrivers");
    default:
      return surface.description ?? (surface.source === "client"
        ? t("settings.surfaces.descriptionClient")
        : t("settings.surfaces.descriptionDashboardSurface"));
  }
}
