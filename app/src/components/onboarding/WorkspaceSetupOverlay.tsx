import { useEffect, useState } from "react";
import "../account/account.css";
import "../catalog/application-artwork.css";
import { providerSelectedServiceTier, providerServiceTiers, providerServiceTierAvailable } from "../chat/chatWorkspaceCapabilities";
import type {
  OctopusPreviousHomeRecord,
  OctopusProviderInterface,
  OctopusSetupStorageEstimate,
} from "../../electron";
import { formatStorageBytes } from "../updates/AppUpdateHost";
import {
  compileWorkspaceSetupDraft,
  createWorkspaceSetupDraft,
  replaceWorkspaceSetupPreset,
  windowsSetupHasFullAccess,
  type WorkspaceSetupCapability,
  type WorkspaceSetupCapabilityKind,
  type WorkspaceSetupDraft,
  type WorkspaceSetupAgentPreset,
  type WorkspaceSetupHomeRecipe,
  type WorkspaceSetupPreset,
  type WorkspaceSetupProject,
  type WorkspaceSetupStep,
} from "../../onboarding/workspaceSetup";
import { setupFolders, type SetupAdditions, type SetupSchedule } from "../../../electron/setupAdditions.mjs";
import { OcCheckbox, OcTextField } from "../../design-system/components";
import { Glyph, type GlyphName } from "../IconGlyphs";
import { OctopusLoadingLogo } from "../OctopusLoadingLogo";
import {
  draftFromSetupFile,
  parseSetupFile,
  serializeSetupFile,
  setupFileFromDraft,
  setupFileName,
} from "../../onboarding/setupFile";

export type WorkspaceSetupCatalogCapability = {
  id: string;
  homeProviderId?: string;
  kind: WorkspaceSetupCapabilityKind;
  name: string;
  description: string;
  included: boolean;
  recommended: boolean;
  installed: boolean;
  configured: boolean;
  setupDetail?: string;
  projectSelectable: boolean;
  permissions: string[];
  components: Array<{
    id: string;
    name: string;
    description: string;
    selection: "included" | "recommended";
    installed: boolean;
    configured: boolean;
  }>;
};

export type WorkspaceSetupSignInProvider = {
  id: string;
  label: string;
  acceptsApiKey?: boolean;
  logoDataUrl?: string;
  logoDarkDataUrl?: string;
};

export type WorkspaceSetupApplyState = {
  state: "idle" | "running" | "awaiting_sign_in" | "failed";
  label: string;
  detail: string;
  signInButtonLabel?: string;
  connectingButtonLabel?: string;
  cancelSignIn?: () => void;
  signInProvider?: WorkspaceSetupSignInProvider;
  percent: number | null;
  error: string;
};

type SignIn = (credential?: { providerId: string; key: string }) => Promise<void>;

type Props = {
  provider: OctopusProviderInterface | null;
  providers?: readonly OctopusProviderInterface[];
  voiceProvider?: OctopusProviderInterface | null;
  homeRecipe?: WorkspaceSetupHomeRecipe | null;
  agentPresets: WorkspaceSetupAgentPreset[];
  draft: WorkspaceSetupDraft;
  catalog: WorkspaceSetupCatalogCapability[];
  catalogError: string;
  catalogLoading: boolean;
  applyState: WorkspaceSetupApplyState;
  onApply: (draft: WorkspaceSetupDraft) => Promise<void>;
  onReviewChoices?: () => Promise<void>;
  onSignIn: SignIn;
  onChange: (draft: WorkspaceSetupDraft) => void;
  onRetryCatalog: () => void;
  setupFiles: WorkspaceSetupFiles;
  storageEstimate?: OctopusSetupStorageEstimate | null;
  previousHome?: OctopusPreviousHomeRecord | null;
  onRevealPreviousHome?: () => void;
};

export type WorkspaceSetupFiles = {
  open: () => Promise<{ opened: false } | { opened: true; name: string; text: string }>;
  save: (request: { text: string; suggestedName: string }) => Promise<{ saved: false } | { saved: true; name: string }>;
};

const STEPS: Array<{ id: Exclude<WorkspaceSetupStep, "applying">; tag: string; title: string; body: string }> = [
  { id: "space", tag: "Your space", title: "How will you use Octopus?", body: "This only prepares a starting structure. You can change every project later." },
  { id: "projects", tag: "Projects", title: "Name the areas you care about", body: "Projects keep related tasks together. Nest one only when it really belongs inside another." },
  { id: "capabilities", tag: "Capabilities", title: "Choose what Octopus can use", body: "Included components form the working experience. Recommended additions stay optional." },
  { id: "review", tag: "Review", title: "Ready to set up", body: "Octopus installs the selected components, creates Home and these projects, then verifies the result." },
];

const PRESETS: Array<{
  id: WorkspaceSetupPreset;
  label: string;
  description: string;
  glyph: GlyphName;
}> = [
  { id: "life", label: "Life", description: "Personal plans, study and travel.", glyph: "globe" },
  { id: "work", label: "Work", description: "A focused home for your active work.", glyph: "briefcase" },
  { id: "founder", label: "Founder", description: "Life and work, with products nested under Work.", glyph: "rocket" },
  { id: "custom", label: "Custom", description: "Start with a small tree and shape it yourself.", glyph: "folder" },
];

const KIND_LABELS: Record<WorkspaceSetupCapabilityKind, string> = {
  application: "Application",
  driver: "Driver",
  artifact: "Context",
  extension: "Extension",
  pack: "Application Pack",
};

export function WorkspaceSetupOverlay({
  provider,
  providers,
  voiceProvider = null,
  homeRecipe = null,
  agentPresets,
  draft,
  catalog,
  catalogError,
  catalogLoading,
  applyState,
  onApply,
  onReviewChoices,
  onSignIn,
  onChange,
  onRetryCatalog,
  setupFiles,
  storageEstimate = null,
  previousHome = null,
  onRevealPreviousHome,
}: Props) {
  const activeStep = draft.step === "applying" ? "review" : draft.step;
  const activeIndex = Math.max(0, STEPS.findIndex((step) => step.id === activeStep));
  const step = STEPS[activeIndex];
  const applying = draft.step === "applying";
  const availableProviders = providers?.length ? providers : (provider ? [provider] : []);
  const defaultProvider = availableProviders.find((entry) => entry.id === homeRecipe?.provider_interface_id)
    ?? provider
    ?? availableProviders[0]
    ?? null;
  const activeProvider = (draft.providerInterfaceId
    ? availableProviders.find((entry) => entry.id === draft.providerInterfaceId)
    : draft.providerModel
      ? availableProviders.find((entry) => entry.models.some((candidate) => candidate.model === draft.providerModel && candidate.showInPicker))
      : undefined)
    ?? defaultProvider;
  const model = activeProvider?.models.find((candidate) => candidate.model === draft.providerModel && candidate.showInPicker);
  const separateVoiceChoice = Boolean(
    activeProvider && requiresSeparateVoiceSelection(activeProvider.id, homeRecipe, voiceProvider),
  );
  const voiceModelValid = !separateVoiceChoice || Boolean(
    voiceProvider?.models.some((candidate) => candidate.model === draft.voiceProviderModel && candidate.showInPicker),
  );
  const canContinue = stepIsComplete(draft, activeStep, catalogLoading, catalog.length)
    && (!["capabilities", "review"].includes(activeStep) || Boolean(
      model && activeProvider && providerServiceTierAvailable(activeProvider, model.model, draft.serviceTier ?? "default") && voiceModelValid,
    ));
  const diskEstimate = computeSetupDiskEstimate(
    draft,
    catalog,
    activeProvider,
    availableProviders,
    storageEstimate,
  );
  const [fileNotice, setFileNotice] = useState<SetupFileNotice | null>(null);

  async function importSetup() {
    setFileNotice(null);
    try {
      const picked = await setupFiles.open();
      if (!picked.opened) return;
      onChange(draftFromSetupFile(parseSetupFile(picked.text), draft, catalog, availableProviders, undefined, undefined, voiceProvider));
      setFileNotice({ tone: "info", text: `Imported ${picked.name}. Check each step before setting up.` });
    } catch (error) {
      setFileNotice({ tone: "error", text: setupFileMessage(error) });
    }
  }

  async function exportSetup() {
    setFileNotice(null);
    try {
      const file = setupFileFromDraft(draft);
      const saved = await setupFiles.save({ text: serializeSetupFile(file), suggestedName: setupFileName(file) });
      if (saved.saved) setFileNotice({ tone: "info", text: `Saved ${saved.name}.` });
    } catch (error) {
      setFileNotice({ tone: "error", text: setupFileMessage(error) });
    }
  }

  useEffect(() => {
    if (draft.step === "applying" || !defaultProvider) return;
    if (draft.providerModel === undefined) {
      const defaults = defaultDraftSelectionForProvider(defaultProvider, homeRecipe, voiceProvider);
      if (defaults) onChange(applyProviderDraftDefaults(draft, defaults));
      return;
    }
    if (!activeProvider) return;
    const needsVoice = requiresSeparateVoiceSelection(activeProvider.id, homeRecipe, voiceProvider);
    const defaultVoiceModel = needsVoice ? defaultVoiceModelId(voiceProvider) : undefined;
    const missingProviderId = draft.providerInterfaceId !== activeProvider.id;
    const missingVoiceModel = needsVoice && !draft.voiceProviderModel && Boolean(defaultVoiceModel);
    const staleVoiceModel = !needsVoice && draft.voiceProviderModel !== undefined;
    if (missingProviderId || missingVoiceModel || staleVoiceModel) {
      const next: WorkspaceSetupDraft = {
        ...draft,
        providerInterfaceId: activeProvider.id,
        ...(needsVoice && (draft.voiceProviderModel || defaultVoiceModel)
          ? { voiceProviderModel: draft.voiceProviderModel || defaultVoiceModel }
          : {}),
      };
      if (!needsVoice) delete next.voiceProviderModel;
      onChange(next);
    }
  }, [activeProvider, defaultProvider, draft, homeRecipe, onChange, voiceProvider]);

  useEffect(() => {
    if (!catalog.length || draft.step === "applying") return;
    const reconciled = reconcileCapabilities(draft, catalog);
    if (capabilitySignature(reconciled.capabilities) !== capabilitySignature(draft.capabilities)) onChange(reconciled);
  }, [catalog, draft, onChange]);

  function move(next: WorkspaceSetupStep) {
    setFileNotice(null);
    onChange({ ...draft, step: next, updatedAt: new Date().toISOString() });
  }

  function continueForward() {
    if (!canContinue || applying) return;
    const next = STEPS[activeIndex + 1]?.id;
    if (next) {
      move(next);
      return;
    }
    const applyingDraft = { ...draft, step: "applying" as const, updatedAt: new Date().toISOString() };
    onChange(applyingDraft);
    void onApply(applyingDraft);
  }

  function goBack() {
    if (applying) {
      if (applyState.state === "running") return;
      if (onReviewChoices) {
        void onReviewChoices();
        return;
      }
      move("review");
      return;
    }
    const previous = STEPS[activeIndex - 1]?.id;
    if (previous) move(previous);
  }

  const backVisible = applying ? applyState.state === "failed" && Boolean(onReviewChoices) : activeIndex > 0;

  if (applying && isProviderSignInView(applyState)) {
    return (
      <ProviderSignInScreen
        applyState={applyState}
        fallbackProvider={activeProvider}
        onBack={applyState.state !== "running" && onReviewChoices ? goBack : undefined}
        onSignIn={onSignIn}
      />
    );
  }

  return (
    <main className="welcome" aria-labelledby="welcome-title">
      <SetupHeader />

      <div className="welcome-stage setup-stage" data-applying={applying || undefined} key={applying ? "applying" : activeStep}>
        {applying ? (
          <ApplyingStep applyState={applyState} />
        ) : (
          <section className="setup-step">
            <span className="welcome-tag">{step.tag}</span>
            <h1 id="welcome-title" className="welcome-title">{step.title}</h1>
            <p className="welcome-body welcome-body-wide">{step.body}</p>
            {activeStep === "space" ? (
              <>
                {previousHome ? (
                  <PreviousHomeSetupNotice onReveal={onRevealPreviousHome} record={previousHome} />
                ) : null}
                <SpaceStep draft={draft} onChange={onChange} />
                <SetupFileAction
                  disabled={catalogLoading || !catalog.length}
                  glyph="file"
                  label="Import setup…"
                  notice={fileNotice}
                  onClick={() => void importSetup()}
                />
              </>
            ) : activeStep === "projects" ? (
              <ProjectsStep draft={draft} onChange={onChange} />
            ) : activeStep === "capabilities" ? (
              <CapabilitiesStep
                catalog={catalog}
                diskEstimate={diskEstimate}
                draft={draft}
                error={catalogError}
                homeRecipe={homeRecipe}
                loading={catalogLoading}
                onChange={onChange}
                onRetry={onRetryCatalog}
                provider={activeProvider}
                providers={availableProviders}
                storageEstimate={storageEstimate}
                voiceProvider={voiceProvider}
              />
            ) : (
              <>
                <ReviewStep
                  agentPresets={agentPresets}
                  catalog={catalog}
                  diskEstimate={diskEstimate}
                  draft={draft}
                  homeRecipe={homeRecipe}
                  onRevealPreviousHome={onRevealPreviousHome}
                  previousHome={previousHome}
                  provider={activeProvider}
                  providers={availableProviders}
                  voiceProvider={voiceProvider}
                />
                <SetupFileAction
                  disabled={false}
                  glyph="download"
                  label="Export setup…"
                  notice={fileNotice}
                  onClick={() => void exportSetup()}
                />
              </>
            )}
          </section>
        )}
      </div>

      <footer className="welcome-footer" data-hidden="false">
        <div className="welcome-footer-side welcome-footer-left">
          {backVisible ? (
            <button className="welcome-back" type="button" onClick={goBack}>
              {applying ? "Review choices" : "Back"}
            </button>
          ) : null}
        </div>
        <div className="welcome-step-count" aria-hidden="true">
          {applying ? null : (
            <>
              <span className="welcome-step-now">{String(activeIndex + 1).padStart(2, "0")}</span>
              <span className="welcome-step-sep">/</span>
              <span className="welcome-step-total">{String(STEPS.length).padStart(2, "0")}</span>
            </>
          )}
        </div>
        <div className="welcome-footer-side welcome-footer-right">
          {!applying ? (
            <button className="welcome-next" type="button" disabled={!canContinue} onClick={continueForward}>
              {activeStep === "review" ? "Set up Octopus" : "Continue"}
            </button>
          ) : applyState.state === "failed" ? (
            <button className="welcome-next" type="button" onClick={() => void onApply(draft)}>Try again</button>
          ) : (
            <button className="welcome-next" type="button" disabled>Working…</button>
          )}
        </div>
      </footer>
    </main>
  );
}

type SetupFileNotice = { tone: "info" | "error"; text: string };

function SetupFileAction({
  disabled,
  glyph,
  label,
  notice,
  onClick,
}: {
  disabled: boolean;
  glyph: GlyphName;
  label: string;
  notice: SetupFileNotice | null;
  onClick: () => void;
}) {
  return (
    <div className="setup-file-actions">
      <button className="welcome-pill" disabled={disabled} onClick={onClick} type="button">
        <Glyph name={glyph} size={14} />
        {label}
      </button>
      {notice ? (
        <span className="setup-file-note" data-tone={notice.tone} role={notice.tone === "error" ? "alert" : "status"}>
          {notice.text}
        </span>
      ) : null}
    </div>
  );
}

function setupFileMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "") || "Octopus could not read or write the setup file.";
}

function SpaceStep({ draft, onChange }: { draft: WorkspaceSetupDraft; onChange: (draft: WorkspaceSetupDraft) => void }) {
  return (
    <>
      <div className="setup-presets">
        {PRESETS.map((preset, index) => (
          <button
            aria-pressed={draft.preset === preset.id}
            className="welcome-card setup-card"
            key={preset.id}
            onClick={() => onChange(replaceWorkspaceSetupPreset(draft, preset.id))}
            style={{ "--i": index } as React.CSSProperties}
            type="button"
          >
            <Glyph name={preset.glyph} size={20} className="welcome-card-glyph" />
            <span className="welcome-card-title">{preset.label}</span>
            <span className="welcome-card-copy">{preset.description}</span>
          </button>
        ))}
      </div>
      <div className="setup-fields">
        <SetupField
          label="Space name"
          maxLength={80}
          onCommit={(spaceName) => onChange({ ...draft, spaceName, updatedAt: new Date().toISOString() })}
          value={draft.spaceName}
        />
        <SetupField
          label="What is it for?"
          maxLength={240}
          onCommit={(spaceGoal) => onChange({ ...draft, spaceGoal, updatedAt: new Date().toISOString() })}
          value={draft.spaceGoal}
        />
      </div>
    </>
  );
}

function ProjectsStep({ draft, onChange }: { draft: WorkspaceSetupDraft; onChange: (draft: WorkspaceSetupDraft) => void }) {
  return (
    <div className="setup-list">
      <div className="setup-row setup-row-static">
        <Glyph name="home" size={16} className="setup-row-glyph" />
        <span className="setup-row-name">{draft.spaceName}</span>
        <span className="setup-row-note">Home lives here</span>
      </div>
      {orderedProjects(draft.projects).map(({ project, depth }) => (
        <ProjectRow depth={depth} draft={draft} key={project.key} onChange={onChange} project={project} />
      ))}
      <button className="welcome-pill setup-add" type="button" onClick={() => onChange(addProject(draft))}>
        <Glyph name="plus" size={14} />
        Add project
      </button>
    </div>
  );
}

function ProjectRow({
  depth,
  draft,
  project,
  onChange,
}: {
  depth: number;
  draft: WorkspaceSetupDraft;
  project: WorkspaceSetupProject;
  onChange: (draft: WorkspaceSetupDraft) => void;
}) {
  const descendants = descendantKeys(draft.projects, project.key);
  const parents = draft.projects.filter((candidate) => candidate.key !== project.key && !descendants.has(candidate.key));
  return (
    <div className="setup-row" style={{ marginLeft: 22 * (depth + 1) }}>
      <Glyph name={project.icon as GlyphName} size={16} className="setup-row-glyph" />
      <SetupInlineInput
        label="Project name"
        maxLength={80}
        onCommit={(name) => onChange(updateProject(draft, project.key, { name, goal: name }))}
        value={project.name}
      />
      <select
        aria-label={`Parent for ${project.name}`}
        className="setup-select"
        onChange={(event) => onChange(updateProject(draft, project.key, { parentKey: event.target.value === "root" ? null : event.target.value }))}
        value={project.parentKey ?? "root"}
      >
        <option value="root">In {draft.spaceName}</option>
        {parents.map((candidate) => <option key={candidate.key} value={candidate.key}>In {candidate.name}</option>)}
      </select>
      <button aria-label={`Remove ${project.name}`} className="setup-remove" onClick={() => onChange(removeProject(draft, project.key))} type="button">
        <Glyph name="trash" size={14} />
      </button>
    </div>
  );
}

function CapabilitiesStep({
  catalog,
  diskEstimate,
  draft,
  error,
  homeRecipe,
  loading,
  onChange,
  onRetry,
  provider,
  providers,
  storageEstimate,
  voiceProvider,
}: {
  catalog: WorkspaceSetupCatalogCapability[];
  diskEstimate: SetupDiskEstimate | null;
  draft: WorkspaceSetupDraft;
  error: string;
  homeRecipe: WorkspaceSetupHomeRecipe | null;
  loading: boolean;
  onChange: (draft: WorkspaceSetupDraft) => void;
  onRetry: () => void;
  provider: OctopusProviderInterface | null;
  providers: readonly OctopusProviderInterface[];
  storageEstimate: OctopusSetupStorageEstimate | null;
  voiceProvider: OctopusProviderInterface | null;
}) {
  if (loading) return <p className="setup-note">Loading available capabilities…</p>;
  if (!catalog.length) {
    return (
      <div className="setup-list">
        <InlineError detail={error || "The local package library contains no setup recommendations."} title="Capabilities could not be loaded" />
        <button className="welcome-pill setup-add" type="button" onClick={onRetry}>Try again</button>
      </div>
    );
  }
  const models = (provider?.models ?? []).filter((entry) => entry.showInPicker);
  const model = models.find((entry) => entry.model === draft.providerModel);
  const serviceTiers = provider && model ? providerServiceTiers(provider, model.model) : [];
  const showSpeedPicker = Boolean(
    provider && model && (serviceTiers.length > 1 || !providerServiceTierAvailable(provider, model.model, draft.serviceTier ?? "default")),
  );
  const showVoiceChoice = Boolean(
    provider && requiresSeparateVoiceSelection(provider.id, homeRecipe, voiceProvider),
  );
  const voiceModels = (voiceProvider?.models ?? []).filter((entry) => entry.showInPicker);
  const voiceAuthProviderLabel = voiceAuthLabel(providers, homeRecipe, voiceProvider);
  const selections = new Map(draft.capabilities.map((capability) => [`${capability.kind}:${capability.id}`, capability]));
  return (
    <div className="setup-list">
      <div className="setup-row setup-row-static">
        <span className="setup-row-name">Model for Home</span>
        <div className="setup-row-controls">
          {providers.length > 1 ? (
            <select
              aria-label="Provider for Home"
              className="setup-select"
              onChange={(event) => {
                const nextProvider = providers.find((entry) => entry.id === event.target.value);
                if (!nextProvider) return;
                const defaults = defaultDraftSelectionForProvider(nextProvider, homeRecipe, voiceProvider);
                if (defaults) {
                  onChange(applyProviderDraftDefaults(draft, defaults));
                } else {
                  const next: WorkspaceSetupDraft = { ...draft, providerInterfaceId: nextProvider.id, providerModel: undefined, reasoningEffort: "" };
                  delete next.providerModel;
                  onChange(next);
                }
              }}
              value={provider?.id ?? ""}
            >
              {providers.map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}
            </select>
          ) : null}
          <select
            aria-label="Model for Home"
            className="setup-select"
            onChange={(event) => {
              const chosen = models.find((entry) => entry.model === event.target.value);
              const nextEffort = provider?.id === homeRecipe?.provider_interface_id
                && chosen?.model === homeRecipe?.default_model
                && homeRecipe?.default_reasoning_effort
                && chosen?.supportedReasoningEfforts.includes(homeRecipe.default_reasoning_effort)
                ? homeRecipe.default_reasoning_effort
                : chosen?.defaultReasoningEffort ?? "";
              onChange({
                ...draft,
                providerInterfaceId: provider?.id,
                providerModel: event.target.value,
                reasoningEffort: nextEffort,
                serviceTier: chosen?.defaultServiceTier || "default",
              });
            }}
            value={draft.providerModel ?? ""}
          >
            {draft.providerModel ? null : <option value="">Choose a model</option>}
            {models.map((entry) => <option key={entry.model} value={entry.model}>{entry.displayName}</option>)}
          </select>
          {model?.supportedReasoningEfforts.length ? (
            <select
              aria-label="Reasoning"
              className="setup-select"
              onChange={(event) => onChange({ ...draft, reasoningEffort: event.target.value })}
              value={draft.reasoningEffort ?? ""}
            >
              {model.supportedReasoningEfforts.map((effort) => <option key={effort} value={effort}>{effort}</option>)}
            </select>
          ) : null}
          {showSpeedPicker && provider && model ? (
            <select
              aria-label="Speed for Home"
              className="setup-select"
              value={draft.serviceTier || "default"}
              onChange={(event) => onChange({ ...draft, serviceTier: event.target.value })}
            >
              {providerServiceTierAvailable(provider, model.model, draft.serviceTier ?? "default") ? null : <option value={draft.serviceTier} disabled>{draft.serviceTier} · unavailable</option>}
              {serviceTiers.map((tier) => <option key={tier.id} value={tier.id}>{tier.name}</option>)}
            </select>
          ) : null}
        </div>
      </div>
      {showVoiceChoice ? (
        <div className="setup-row setup-row-static">
          <span className="setup-row-name">Voice for Home</span>
          <span className="setup-row-note">Uses {voiceAuthProviderLabel}</span>
          <div className="setup-row-controls">
            <select
              aria-label="Voice model for Home"
              className="setup-select"
              onChange={(event) => onChange({ ...draft, voiceProviderModel: event.target.value })}
              value={draft.voiceProviderModel ?? ""}
            >
              {draft.voiceProviderModel ? null : <option value="">Choose a voice model</option>}
              {voiceModels.map((entry) => <option key={entry.model} value={entry.model}>{entry.displayName}</option>)}
            </select>
          </div>
        </div>
      ) : null}
      {error ? <InlineError detail={error} title="Some local packages could not be read" /> : null}
      {catalog.map((capability) => {
        if (capability.homeProviderId && capability.homeProviderId !== provider?.id) return null;
        const selection = selections.get(`${capability.kind}:${capability.id}`);
        const externalDownload = storageEstimate?.providerDownloadById?.[capability.id];
        const providerNote = externalDownload
          ? provider?.id === capability.id
            ? `Downloads its server (~${formatStorageBytes(externalDownload.downloadBytes)} download, ~${formatStorageBytes(externalDownload.installedBytes)} installed) when connecting for Home.`
            : `Only its lightweight descriptor is installed. Its server (~${formatStorageBytes(externalDownload.installedBytes)}) downloads only if you choose it for Home or connect it later in Applications.`
          : undefined;
        return (
          <CapabilityRow
            capability={providerNote ? { ...capability, setupDetail: providerNote } : capability}
            checked={capability.included || selection?.selected === true}
            draft={draft}
            key={`${capability.kind}:${capability.id}`}
            onChange={onChange}
            selection={selection}
          />
        );
      })}
      {diskEstimate ? <SetupStorageBanner estimate={diskEstimate} /> : null}
    </div>
  );
}

function CapabilityRow({
  capability,
  checked,
  draft,
  selection,
  onChange,
}: {
  capability: WorkspaceSetupCatalogCapability;
  checked: boolean;
  draft: WorkspaceSetupDraft;
  selection: WorkspaceSetupCapability | undefined;
  onChange: (draft: WorkspaceSetupDraft) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const projectChoice = checked && capability.projectSelectable && draft.projects.length > 0;
  return (
    <div className="setup-capability" data-expanded={expanded ? "true" : "false"}>
      <div className="setup-row setup-row-static">
        <button className="setup-capability-main" onClick={() => setExpanded((value) => !value)} type="button">
          <span className="setup-row-name">{capability.name}</span>
          <span className="setup-row-note">{capability.description}</span>
        </button>
        {capability.included || capability.homeProviderId ? (
          <span className="setup-badge">Included</span>
        ) : (
          <span className="setup-check">
            {capability.recommended ? "Recommended" : "Add"}
            <OcCheckbox
              checked={checked}
              label={`${checked ? "Remove" : "Add"} ${capability.name}`}
              onCheckedChange={(selected) => onChange(updateCapability(draft, capability, selected === true))}
            />
          </span>
        )}
      </div>
      {expanded ? (
        <div className="setup-capability-detail">
          {capability.components.map((component) => (
            <div className="setup-detail-line" key={component.id}>
              <span className="setup-detail-name">{component.name}</span>
              <span className="setup-detail-copy">{component.description}</span>
            </div>
          ))}
          {!capability.components.length ? (
            <p className="setup-detail-copy">
              {capability.setupDetail || (capability.installed ? (capability.configured ? "Already installed and configured." : "Installed; setup is still required.") : "Available on this device.")}
            </p>
          ) : capability.setupDetail ? <p className="setup-detail-copy">{capability.setupDetail}</p> : null}
          {projectChoice ? (
            <div className="setup-detail-projects">
              <span className="setup-detail-name">Available in projects</span>
              {draft.projects.map((project) => (
                <OcCheckbox
                  checked={selection?.projectKeys.includes(project.key) === true}
                  key={project.key}
                  label={project.name}
                  onCheckedChange={(available) => onChange(updateCapabilityProject(draft, capability, project.key, available === true))}
                  showLabel
                />
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function ReviewStep({
  catalog,
  diskEstimate,
  draft,
  agentPresets,
  onRevealPreviousHome,
  previousHome,
  provider,
  providers,
  homeRecipe,
  voiceProvider,
}: {
  catalog: WorkspaceSetupCatalogCapability[];
  diskEstimate: SetupDiskEstimate | null;
  draft: WorkspaceSetupDraft;
  agentPresets: WorkspaceSetupAgentPreset[];
  onRevealPreviousHome?: () => void;
  previousHome?: OctopusPreviousHomeRecord | null;
  provider: OctopusProviderInterface | null;
  providers: readonly OctopusProviderInterface[];
  homeRecipe: WorkspaceSetupHomeRecipe | null;
  voiceProvider: OctopusProviderInterface | null;
}) {
  const intent = compileWorkspaceSetupDraft(draft);
  const fullAccess = windowsSetupHasFullAccess(homeRecipe);
  const names = new Map(catalog.map((capability) => [`${capability.kind}:${capability.id}`, capability.name]));
  const selectedModel = provider?.models.find((entry) => entry.model === draft.providerModel);
  const modelSummary = `${provider?.label ? `${provider.label} · ` : ""}${selectedModel?.displayName || draft.providerModel || ""}${draft.reasoningEffort ? ` (${draft.reasoningEffort})` : ""}`;
  const showVoiceLine = Boolean(
    provider && draft.voiceProviderModel && requiresSeparateVoiceSelection(provider.id, homeRecipe, voiceProvider),
  );
  const voiceModelLabel = voiceProvider?.models.find((entry) => entry.model === draft.voiceProviderModel)?.displayName || draft.voiceProviderModel || "";
  const voiceAuthProviderLabel = voiceAuthLabel(providers, homeRecipe, voiceProvider);
  return (
    <div className="setup-review">
      {fullAccess ? (
        <section className="welcome-card setup-review-card setup-access-review" style={{ "--i": 0 } as React.CSSProperties}>
          <span className="welcome-card-title">Full access to this PC</span>
          <p className="welcome-card-copy">
            Home and new tasks use Full access by default. They can run commands and change files across local drives
            within your Windows permissions. Choosing a project folder sets the working directory without limiting access.
            To limit a task, select Project access before starting it.
          </p>
        </section>
      ) : null}
      <section className="welcome-card setup-review-card" style={{ "--i": 0 } as React.CSSProperties}>
        <span className="welcome-card-title">{intent.root.name}</span>
        <div className="setup-review-line">
          <Glyph name="home" size={14} className="setup-row-glyph" />
          Home · {modelSummary}
        </div>
        {showVoiceLine ? (
          <div className="setup-review-line">
            <Glyph name="microphone" size={14} className="setup-row-glyph" />
            Voice · {voiceAuthProviderLabel} · {voiceModelLabel}
          </div>
        ) : null}
        {orderedProjects(draft.projects).map(({ project, depth }) => (
          <div className="setup-review-line" key={project.key} style={{ paddingLeft: 18 * (depth + 1) }}>
            <Glyph name={project.icon as GlyphName} size={14} className="setup-row-glyph" />
            {project.name}
          </div>
        ))}
      </section>
      <section className="welcome-card setup-review-card" style={{ "--i": 1 } as React.CSSProperties}>
        <span className="welcome-card-title">Capabilities</span>
        {intent.capabilities.map((selection) => (
          <div className="setup-review-line" key={`${selection.kind}:${selection.id}`}>
            <span className="setup-review-name">{names.get(`${selection.kind}:${selection.id}`) ?? selection.id}</span>
            <span className="setup-row-note">
              {KIND_LABELS[selection.kind]}{selection.projectKeys.length ? ` · ${selection.projectKeys.length} projects` : ""}
            </span>
          </div>
        ))}
        {agentPresets.map((preset) => {
          const selected = draft.capabilities.find((entry) => entry.id === preset.component_package_id && entry.selected);
          const projects = draft.projects.filter((project) => selected?.projectKeys.includes(project.key)).map((project) => project.name);
          return projects.length ? (
            <div className="setup-review-line" key={preset.id}>
              <span className="setup-review-name">{preset.name} Agent</span>
              <span className="setup-row-note">{projects.join(", ")}</span>
            </div>
          ) : null;
        })}
      </section>
      <AdditionsReview draft={draft} />
      {diskEstimate ? <StorageReviewCard estimate={diskEstimate} /> : null}
      {previousHome ? <PreviousHomeSetupNotice onReveal={onRevealPreviousHome} record={previousHome} /> : null}
    </div>
  );
}

type SetupDiskEstimate = {
  totalBytes: number;
  localBytes: number;
  externalInstalledBytes: number;
  externalDownloadBytes: number;
  externalProviderLabel: string;
  skippedDownloadProviders: string[];
  availableBytes: number | null;
  lowSpace: boolean;
};

function computeSetupDiskEstimate(
  draft: WorkspaceSetupDraft,
  catalog: readonly WorkspaceSetupCatalogCapability[],
  activeProvider: OctopusProviderInterface | null,
  availableProviders: readonly OctopusProviderInterface[],
  estimate: OctopusSetupStorageEstimate | null,
): SetupDiskEstimate | null {
  if (!estimate) return null;
  const pack = catalog.find((entry) => entry.kind === "pack");
  const selectedIds = new Set<string>();
  const selectionMap = new Map(draft.capabilities.map((entry) => [entry.id, entry.selected]));
  if (pack) {
    for (const component of pack.components) {
      if (component.selection === "included" || selectionMap.get(component.id) === true) {
        selectedIds.add(component.id);
      }
    }
  }
  for (const capability of draft.capabilities) {
    if (capability.selected || capability.included) selectedIds.add(capability.id);
  }
  let localBytes = estimate.baselineBytes || 0;
  for (const id of selectedIds) {
    const bytes = estimate.packageBytesById[id];
    if (typeof bytes === "number" && Number.isFinite(bytes) && bytes > 0) localBytes += bytes;
  }
  const activeDownload = activeProvider ? estimate.providerDownloadById[activeProvider.id] : undefined;
  const externalInstalledBytes = activeDownload?.installedBytes ?? 0;
  const externalDownloadBytes = activeDownload?.downloadBytes ?? 0;
  const skippedDownloadProviders = availableProviders
    .filter((entry) => entry.id !== activeProvider?.id && Boolean(estimate.providerDownloadById[entry.id]))
    .map((entry) => entry.label);
  const totalBytes = localBytes + externalInstalledBytes;
  if (totalBytes <= 0) return null;
  const headroomBytes = 256 * 1024 * 1024;
  const lowSpace = estimate.availableBytes !== null && estimate.availableBytes < totalBytes + headroomBytes;
  return {
    totalBytes,
    localBytes,
    externalInstalledBytes,
    externalDownloadBytes,
    externalProviderLabel: activeDownload && activeProvider ? activeProvider.label : "",
    skippedDownloadProviders,
    availableBytes: estimate.availableBytes,
    lowSpace,
  };
}

function SetupStorageBanner({ estimate }: { estimate: SetupDiskEstimate }) {
  const details = [`Local Home ~${formatStorageBytes(estimate.localBytes)}`];
  if (estimate.externalInstalledBytes > 0) {
    details.push(
      `${estimate.externalProviderLabel} server ~${formatStorageBytes(estimate.externalInstalledBytes)} (~${formatStorageBytes(estimate.externalDownloadBytes)} download)`,
    );
  } else if (estimate.skippedDownloadProviders.length > 0) {
    details.push(`No ${estimate.skippedDownloadProviders.join(" / ")} server download`);
  }
  if (estimate.availableBytes !== null) {
    details.push(`${formatStorageBytes(estimate.availableBytes)} available`);
  }
  return (
    <div className="setup-row setup-row-static setup-storage-summary" data-low-space={estimate.lowSpace || undefined}>
      <span className="setup-row-name">Estimated disk space</span>
      <span className="setup-row-note">{details.join(" · ")}</span>
      <span className="setup-badge">{`~${formatStorageBytes(estimate.totalBytes)}`}</span>
    </div>
  );
}

function StorageReviewCard({ estimate }: { estimate: SetupDiskEstimate }) {
  return (
    <section
      className="welcome-card setup-review-card setup-storage-review"
      data-low-space={estimate.lowSpace || undefined}
      style={{ "--i": 3 } as React.CSSProperties}
    >
      <span className="welcome-card-title">Disk space</span>
      <div className="setup-review-line">
        <span className="setup-review-name">Approximate setup size</span>
        <span className="setup-row-note">~{formatStorageBytes(estimate.totalBytes)}</span>
      </div>
      <div className="setup-review-line">
        <span className="setup-review-name">Local Home &amp; components</span>
        <span className="setup-row-note">~{formatStorageBytes(estimate.localBytes)}</span>
      </div>
      {estimate.externalInstalledBytes > 0 ? (
        <div className="setup-review-line">
          <span className="setup-review-name">{estimate.externalProviderLabel} server</span>
          <span className="setup-row-note">
            ~{formatStorageBytes(estimate.externalInstalledBytes)} installed (~{formatStorageBytes(estimate.externalDownloadBytes)} download)
          </span>
        </div>
      ) : estimate.skippedDownloadProviders.length > 0 ? (
        <div className="setup-review-line">
          <span className="setup-review-name">{estimate.skippedDownloadProviders.join(" / ")} server</span>
          <span className="setup-row-note">Not downloaded unless selected</span>
        </div>
      ) : null}
      {estimate.availableBytes !== null ? (
        <div className="setup-review-line">
          <span className="setup-review-name">Available on volume</span>
          <span className="setup-row-note" data-tone={estimate.lowSpace ? "danger" : undefined}>
            {formatStorageBytes(estimate.availableBytes)}{estimate.lowSpace ? " · space is low" : ""}
          </span>
        </div>
      ) : null}
    </section>
  );
}

function PreviousHomeSetupNotice({
  onReveal,
  record,
}: {
  onReveal?: () => void;
  record: OctopusPreviousHomeRecord;
}) {
  return (
    <section className="welcome-card setup-review-card setup-previous-home-card" role="status">
      <span className="welcome-card-title">Previous Home preserved</span>
      <div className="setup-review-line">
        <code className="app-update-path-code">{record.previousHome}</code>
        {onReveal ? (
          <button className="welcome-pill" onClick={onReveal} type="button">
            Open folder
          </button>
        ) : null}
      </div>
      <p className="setup-detail-copy">
        After fresh setup finishes, paste this path into Home and ask Octopus to help migrate your projects, notes, or custom files.
      </p>
    </section>
  );
}

function AdditionsReview({ draft }: { draft: WorkspaceSetupDraft }) {
  const additions = draft.additions ?? {};
  const projects = new Map(draft.projects.map((project) => [project.key, project.name]));
  const place = (key: string | null) => key === null ? draft.spaceName : projects.get(key) ?? "";
  const folders = setupFolders(additions, draft.projects);
  const rows = [
    ...(additions.triggers ?? []).map((trigger) => ({ key: `trigger:${trigger.id}`, name: trigger.id, note: `Trigger · ${scheduleLabel(trigger.schedule)} · ${place(trigger.project_key)}` })),
    ...(additions.agents ?? []).map((agent) => ({ key: `agent:${agent.id}`, name: agent.name, note: `Agent · ${place(agent.project_key)}` })),
    ...(additions.skills ?? []).map((skill) => ({ key: `skill:${skill.id}`, name: skill.title, note: "Skill" })),
    ...(additions.artifacts ?? []).map((artifact) => ({ key: `artifact:${artifact.id}`, name: artifact.id, note: "Attached artifact" })),
    ...folders.map((folder) => {
      const files = (additions.files ?? []).filter((file) => closestFolder(folders, file.path) === folder).length;
      return { key: `folder:${folder}`, name: folder, note: files ? `Folder · ${files} files` : "Folder" };
    }),
  ];
  if (!rows.length) return null;
  return (
    <section className="welcome-card setup-review-card" style={{ "--i": 2 } as React.CSSProperties}>
      <span className="welcome-card-title">This setup also creates</span>
      {rows.map((row) => (
        <div className="setup-review-line" key={row.key}>
          <span className="setup-review-name">{row.name}</span>
          <span className="setup-row-note">{row.note}</span>
        </div>
      ))}
    </section>
  );
}

function closestFolder(folders: readonly string[], file: string): string {
  return folders.filter((folder) => file.startsWith(`${folder}/`)).sort((left, right) => right.length - left.length)[0] ?? "";
}

function scheduleLabel(schedule: SetupSchedule): string {
  if ("cron" in schedule) return schedule.cron;
  const seconds = "interval_seconds" in schedule ? schedule.interval_seconds : schedule.once_after_seconds;
  const length = seconds % 3600 === 0 ? `${seconds / 3600} h` : `${Math.round(seconds / 60)} min`;
  return "interval_seconds" in schedule ? `every ${length}` : `once, ${length} after setup`;
}

export function WorkspaceSetupProgress({
  applyState,
  onBack,
  onSignIn,
}: {
  applyState: WorkspaceSetupApplyState;
  onBack?: () => void;
  onSignIn?: SignIn;
}) {
  if (isProviderSignInView(applyState)) {
    return <ProviderSignInScreen applyState={applyState} onBack={onBack} onSignIn={onSignIn} />;
  }
  return <main className="welcome" aria-labelledby="welcome-title">
    <SetupHeader />
    <div className="welcome-stage setup-stage" data-applying><ApplyingStep applyState={applyState} /></div>
    <footer className="welcome-footer">
      <div className="welcome-footer-side welcome-footer-left" />
      <div className="welcome-footer-side welcome-footer-right">
        <button className="welcome-next" type="button" disabled>Working…</button>
      </div>
    </footer>
  </main>;
}

function isProviderSignInView(applyState: WorkspaceSetupApplyState): boolean {
  return applyState.state === "awaiting_sign_in" || Boolean(applyState.signInProvider);
}

function ProviderSignInScreen({
  applyState,
  fallbackProvider = null,
  onBack,
  onSignIn,
}: {
  applyState: WorkspaceSetupApplyState;
  fallbackProvider?: OctopusProviderInterface | null;
  onBack?: () => void;
  onSignIn?: SignIn;
}) {
  const running = applyState.state === "running";
  const failed = applyState.state === "failed";
  const provider = applyState.signInProvider ?? (fallbackProvider ? {
    id: fallbackProvider.id,
    label: fallbackProvider.label,
    logoDataUrl: fallbackProvider.logoDataUrl,
    logoDarkDataUrl: fallbackProvider.logoDarkDataUrl,
  } : null);
  const lightArtwork = provider?.logoDataUrl?.trim() || "";
  const darkArtwork = provider?.logoDarkDataUrl?.trim() || "";
  const artwork = lightArtwork || darkArtwork;
  const hasThemeArtwork = Boolean(lightArtwork && darkArtwork && lightArtwork !== darkArtwork);
  const [waitingLong, setWaitingLong] = useState(false);
  const [keyProvider, setKeyProvider] = useState("");
  const enteringKey = applyState.signInProvider?.acceptsApiKey && keyProvider === provider?.id;
  useEffect(() => {
    setWaitingLong(false);
    if (!running) return;
    const timer = window.setTimeout(() => setWaitingLong(true), 45_000);
    return () => window.clearTimeout(timer);
  }, [running, applyState.label, applyState.detail]);

  return (
    <main
      className="chatgpt-signin"
      data-state={running ? "waiting" : failed ? "failed" : "idle"}
      aria-labelledby="welcome-title"
    >
      <header className="welcome-top chatgpt-signin-brand">
        <div className="welcome-brand">
          <img className="welcome-brand-mark" src="./octopus-logo.png" alt="" />
          <span className="welcome-brand-name">Octopus&nbsp;OS</span>
        </div>
      </header>
      <section className="chatgpt-signin-panel">
        <div className="chatgpt-signin-heading">
          {artwork ? (
            <span className="chatgpt-signin-logo" aria-hidden="true">
              <img
                alt=""
                className={hasThemeArtwork ? "application-artwork-light" : undefined}
                draggable={false}
                src={artwork}
              />
              {hasThemeArtwork ? (
                <img
                  alt=""
                  className="application-artwork-dark"
                  draggable={false}
                  src={darkArtwork}
                />
              ) : null}
            </span>
          ) : null}
          <h1 id="welcome-title" className="chatgpt-signin-title">
            {applyState.label || (provider?.label ? `Sign in to ${provider.label}` : "Sign in to continue")}
          </h1>
          {!failed && !running && enteringKey ? (
            <p className="chatgpt-signin-body">Octopus will verify the key with {provider?.label} and save it privately in this Home.</p>
          ) : !failed && applyState.detail ? (
            <p className="chatgpt-signin-body">{applyState.detail}</p>
          ) : null}
        </div>
        {failed && applyState.error ? (
          <p className="chatgpt-signin-body account-error" role="alert">{applyState.error}</p>
        ) : null}
        <div className="chatgpt-signin-actions">
          {running ? (
            <>
              <button className="chatgpt-signin-button" type="button" disabled>
                {applyState.connectingButtonLabel || "Connecting…"}
              </button>
              {applyState.cancelSignIn ? (
                <button className="chatgpt-signin-button is-secondary" type="button" onClick={applyState.cancelSignIn}>Cancel sign-in</button>
              ) : null}
            </>
          ) : (
            <>
              {enteringKey && provider ? (
                <form className="flex w-full flex-col gap-4" onSubmit={(event) => {
                  event.preventDefault();
                  const key = String(new FormData(event.currentTarget).get("apiKey") ?? "").trim();
                  if (!key) return;
                  event.currentTarget.reset();
                  void onSignIn?.({ providerId: provider.id, key });
                }}>
                  <OcTextField autoComplete="off" autoFocus label={`${provider.label} API key`} name="apiKey"
                    placeholder="API key" required spellCheck={false} type="password" />
                  <button className="chatgpt-signin-button" disabled={!onSignIn} type="submit">Verify and continue</button>
                </form>
              ) : (
                <button
                  className="chatgpt-signin-button"
                  type="button"
                  disabled={!onSignIn}
                  onClick={() => void onSignIn?.()}
                >
                  {failed ? "Try again" : applyState.signInButtonLabel || "Sign in with ChatGPT"}
                </button>
              )}
              {applyState.signInProvider?.acceptsApiKey && provider ? (
                <button className="chatgpt-signin-button is-secondary" type="button" onClick={() => setKeyProvider(enteringKey ? "" : provider.id)}>
                  {enteringKey ? "Use browser sign-in" : "Use an API key instead"}
                </button>
              ) : null}
              {onBack ? (
                <button className="chatgpt-signin-button is-secondary" type="button" onClick={onBack}>
                  Review choices
                </button>
              ) : null}
            </>
          )}
        </div>
        {waitingLong && running ? (
          <p className="chatgpt-signin-body">Still waiting for this step. You can collect diagnostics from Help → Report a Problem.</p>
        ) : null}
      </section>
    </main>
  );
}

function SetupHeader() {
  return <header className="welcome-top">
    <div className="welcome-brand">
      <img className="welcome-brand-mark" src="./octopus-logo.png" alt="" />
      <span className="welcome-brand-name">Octopus&nbsp;OS</span>
    </div>
  </header>;
}

function ApplyingStep({ applyState }: { applyState: WorkspaceSetupApplyState }) {
  const failed = applyState.state === "failed";
  const running = applyState.state === "running";
  const shown = useShownPercent(running, applyState.percent);
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    setWaiting(false);
    if (!running) return;
    const timer = window.setTimeout(() => setWaiting(true), 45_000);
    return () => window.clearTimeout(timer);
  }, [running, applyState.label, applyState.percent]);
  return (
    <section className="welcome-centered">
      {running ? (
        <span className="setup-loading-logo"><OctopusLoadingLogo /></span>
      ) : (
        <span className="welcome-tag">{failed ? "Needs attention" : "Account"}</span>
      )}
      <h1 id="welcome-title" className="welcome-title">
        {failed ? "Setup needs attention" : applyState.label || "Preparing your space"}
      </h1>
      <p className="welcome-body" data-tone={failed ? "danger" : undefined}>
        {failed ? applyState.error : applyState.detail || "Your choices are being verified and applied. You can safely reopen Octopus if this window closes."}
      </p>
      {running ? (
        <div aria-label={applyState.label || "Applying setup"} className="setup-progress" role="status">
          <span className="setup-progress-track"><span className="setup-progress-fill" style={{ width: `${shown}%` }} /></span>
          <span className="setup-progress-value">{Math.round(shown)}%</span>
        </div>
      ) : null}
      {waiting && running ? <p className="mt-4 text-sm text-token-description-foreground">Still waiting for this step. You can collect diagnostics from Help → Report a Problem.</p> : null}
    </section>
  );
}

function useShownPercent(running: boolean, reported: number | null): number {
  const [shown, setShown] = useState(reported ?? 0);
  useEffect(() => {
    if (!running) return;
    const target = reported ?? 0;
    setShown((current) => Math.max(current, target));
    const ceiling = Math.min(99, target + 22);
    const timer = window.setInterval(() => {
      setShown((current) => current >= ceiling ? current : current + Math.max(0.05, (ceiling - current) * 0.012));
    }, 200);
    return () => window.clearInterval(timer);
  }, [reported, running]);
  return reported === 100 ? 100 : shown;
}

function SetupField({ label, maxLength, onCommit, value }: { label: string; maxLength: number; onCommit: (value: string) => void; value: string }) {
  return (
    <label className="setup-field">
      <span className="setup-field-label">{label}</span>
      <span className="welcome-lock-row">
        <SetupInlineInput className="welcome-lock-input" label={label} maxLength={maxLength} onCommit={onCommit} value={value} />
      </span>
    </label>
  );
}

function SetupInlineInput({
  className = "setup-inline-input",
  label,
  maxLength,
  onCommit,
  value,
}: {
  className?: string;
  label: string;
  maxLength: number;
  onCommit: (value: string) => void;
  value: string;
}) {
  const [draftValue, setDraftValue] = useState(value);
  useEffect(() => setDraftValue(value), [value]);
  function commit() {
    const normalized = draftValue.trim();
    if (!normalized) {
      setDraftValue(value);
      return;
    }
    if (normalized !== value) onCommit(normalized);
  }
  return (
    <input
      aria-label={label}
      className={className}
      maxLength={maxLength}
      onBlur={commit}
      onChange={(event) => setDraftValue(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          event.currentTarget.blur();
        }
      }}
      spellCheck={false}
      value={draftValue}
    />
  );
}

function InlineError({ title, detail }: { title: string; detail: string }) {
  return (
    <div className="setup-error" role="alert">
      <strong>{title}</strong>
      <span>{detail}</span>
    </div>
  );
}

function orderedProjects(projects: readonly WorkspaceSetupProject[]): Array<{ project: WorkspaceSetupProject; depth: number }> {
  const ordered: Array<{ project: WorkspaceSetupProject; depth: number }> = [];
  const visit = (parentKey: string | null, depth: number) => {
    for (const project of projects) {
      if ((project.parentKey ?? null) !== parentKey) continue;
      ordered.push({ project, depth });
      visit(project.key, depth + 1);
    }
  };
  visit(null, 0);
  return ordered;
}

function addProject(draft: WorkspaceSetupDraft): WorkspaceSetupDraft {
  const key = `project-${crypto.randomUUID()}`;
  const number = draft.projects.length + 1;
  return {
    ...draft,
    projects: [...draft.projects, {
      key,
      parentKey: null,
      name: `Project ${number}`,
      goal: `Project ${number}`,
      icon: "folder",
      color: "violet",
    }],
    updatedAt: new Date().toISOString(),
  };
}

function updateProject(
  draft: WorkspaceSetupDraft,
  key: string,
  update: Partial<WorkspaceSetupProject>,
): WorkspaceSetupDraft {
  return {
    ...draft,
    projects: draft.projects.map((project) => project.key === key ? { ...project, ...update } : project),
    updatedAt: new Date().toISOString(),
  };
}

function removeProject(draft: WorkspaceSetupDraft, key: string): WorkspaceSetupDraft {
  const project = draft.projects.find((candidate) => candidate.key === key);
  if (!project) return draft;
  return {
    ...draft,
    projects: draft.projects
      .filter((candidate) => candidate.key !== key)
      .map((candidate) => candidate.parentKey === key ? { ...candidate, parentKey: project.parentKey } : candidate),
    capabilities: draft.capabilities.map((capability) => ({
      ...capability,
      projectKeys: capability.projectKeys.filter((projectKey) => projectKey !== key),
    })),
    ...(draft.additions ? { additions: additionsWithoutProject(draft.additions, project, draft.projects.filter((candidate) => candidate.key !== key)) } : {}),
    updatedAt: new Date().toISOString(),
  };
}

function additionsWithoutProject(additions: SetupAdditions, project: WorkspaceSetupProject, projects: readonly WorkspaceSetupProject[]): SetupAdditions {
  const triggers = additions.triggers?.filter((trigger) => trigger.project_key !== project.key);
  const folders = setupFolders({ triggers }, projects);
  return {
    ...additions,
    files: additions.files?.filter((file) => folders.some((folder) => file.path.startsWith(`${folder}/`))),
    agents: additions.agents?.filter((agent) => agent.project_key !== project.key),
    triggers,
    skills: additions.skills?.flatMap((skill) => {
      if (!skill.project_keys.includes(project.key)) return [skill];
      const projectKeys = skill.project_keys.filter((projectKey) => projectKey !== project.key);
      return projectKeys.length ? [{ ...skill, project_keys: projectKeys }] : [];
    }),
  };
}

function updateCapability(
  draft: WorkspaceSetupDraft,
  item: WorkspaceSetupCatalogCapability,
  selected: boolean,
): WorkspaceSetupDraft {
  const identity = `${item.kind}:${item.id}`;
  const existing = draft.capabilities.find((capability) => `${capability.kind}:${capability.id}` === identity);
  const next: WorkspaceSetupCapability = {
    id: item.id,
    kind: item.kind,
    selected: item.included || selected,
    included: item.included,
    projectKeys: existing?.projectKeys ?? (item.projectSelectable && (item.included || selected) ? draft.projects.map((project) => project.key) : []),
  };
  return {
    ...draft,
    capabilities: existing
      ? draft.capabilities.map((capability) => `${capability.kind}:${capability.id}` === identity ? next : capability)
      : [...draft.capabilities, next],
    updatedAt: new Date().toISOString(),
  };
}

function updateCapabilityProject(
  draft: WorkspaceSetupDraft,
  item: WorkspaceSetupCatalogCapability,
  projectKey: string,
  available: boolean,
): WorkspaceSetupDraft {
  const identity = `${item.kind}:${item.id}`;
  return {
    ...draft,
    capabilities: draft.capabilities.map((capability) => {
      if (`${capability.kind}:${capability.id}` !== identity) return capability;
      const projectKeys = available
        ? [...new Set([...capability.projectKeys, projectKey])]
        : capability.projectKeys.filter((candidate) => candidate !== projectKey);
      return { ...capability, projectKeys };
    }),
    updatedAt: new Date().toISOString(),
  };
}

function reconcileCapabilities(
  draft: WorkspaceSetupDraft,
  catalog: readonly WorkspaceSetupCatalogCapability[],
): WorkspaceSetupDraft {
  const existing = new Map(draft.capabilities.map((capability) => [`${capability.kind}:${capability.id}`, capability]));
  const projectKeys = new Set(draft.projects.map((project) => project.key));
  const capabilities = catalog.map((item): WorkspaceSetupCapability => {
    const current = existing.get(`${item.kind}:${item.id}`);
    const selected = item.homeProviderId
      ? item.homeProviderId === draft.providerInterfaceId
      : item.included || current?.selected === true || (!current && item.recommended);
    return {
      id: item.id,
      kind: item.kind,
      included: item.included,
      selected,
      projectKeys: item.projectSelectable && selected
        ? current && (!item.homeProviderId || current.selected)
          ? current.projectKeys.filter((key) => projectKeys.has(key))
          : draft.projects.map((project) => project.key)
        : [],
    };
  });
  return { ...draft, capabilities, updatedAt: new Date().toISOString() };
}

function capabilitySignature(capabilities: readonly WorkspaceSetupCapability[]): string {
  return capabilities.map((capability) => (
    `${capability.kind}:${capability.id}:${capability.included}:${capability.selected}:${[...capability.projectKeys].sort().join(",")}`
  )).join("|");
}

function descendantKeys(projects: readonly WorkspaceSetupProject[], key: string): Set<string> {
  const descendants = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const project of projects) {
      if (project.parentKey !== key && (!project.parentKey || !descendants.has(project.parentKey))) continue;
      if (!descendants.has(project.key)) {
        descendants.add(project.key);
        changed = true;
      }
    }
  }
  return descendants;
}

function stepIsComplete(
  draft: WorkspaceSetupDraft,
  step: Exclude<WorkspaceSetupStep, "applying">,
  catalogLoading: boolean,
  catalogSize: number,
): boolean {
  if (step === "space") return Boolean(draft.spaceName.trim() && draft.spaceGoal.trim());
  if (step === "projects") {
    try {
      compileWorkspaceSetupDraft(draft);
      return true;
    } catch {
      return false;
    }
  }
  if (step === "capabilities") return !catalogLoading && catalogSize > 0;
  try {
    compileWorkspaceSetupDraft(draft);
    return true;
  } catch {
    return false;
  }
}

type ProviderDraftDefaults = {
  providerInterfaceId: string;
  providerModel: string;
  reasoningEffort: string;
  serviceTier: string;
  voiceProviderModel?: string;
};

function requiresSeparateVoiceSelection(
  providerInterfaceId: string,
  homeRecipe: WorkspaceSetupHomeRecipe | null,
  voiceProvider: OctopusProviderInterface | null,
): boolean {
  if (!voiceProvider || !homeRecipe?.voice?.provider_interface_id) return false;
  if (!voiceProvider.models.some((entry) => entry.showInPicker)) return false;
  return homeRecipe.voice.shared_auth_provider_interface_id
    ? providerInterfaceId !== homeRecipe.voice.shared_auth_provider_interface_id
    : providerInterfaceId !== homeRecipe.voice.provider_interface_id;
}

function defaultVoiceModelId(voiceProvider: OctopusProviderInterface | null): string | undefined {
  if (!voiceProvider) return undefined;
  return voiceProvider.models.find((candidate) => candidate.model === voiceProvider.model && candidate.showInPicker)?.model
    ?? voiceProvider.models.find((candidate) => candidate.showInPicker)?.model;
}

function voiceAuthLabel(
  providers: readonly OctopusProviderInterface[],
  homeRecipe: WorkspaceSetupHomeRecipe | null,
  voiceProvider: OctopusProviderInterface | null,
): string {
  const sharedId = homeRecipe?.voice?.shared_auth_provider_interface_id;
  if (sharedId) {
    const shared = providers.find((entry) => entry.id === sharedId);
    if (shared?.label) return shared.label;
  }
  return voiceProvider?.label || "Codex";
}

function defaultDraftSelectionForProvider(
  provider: OctopusProviderInterface,
  homeRecipe: WorkspaceSetupHomeRecipe | null,
  voiceProvider: OctopusProviderInterface | null,
): ProviderDraftDefaults | null {
  const models = provider.models.filter((candidate) => candidate.showInPicker);
  const preferRecipeDefault = provider.id === homeRecipe?.provider_interface_id;
  const selected = (preferRecipeDefault && homeRecipe?.default_model
    ? models.find((candidate) => candidate.model === homeRecipe.default_model)
    : undefined)
    ?? models.find((candidate) => candidate.model === provider.model)
    ?? models[0];
  if (!selected) return null;
  const reasoningEffort = preferRecipeDefault
    && homeRecipe?.default_model === selected.model
    && homeRecipe?.default_reasoning_effort
    && selected.supportedReasoningEfforts.includes(homeRecipe.default_reasoning_effort)
    ? homeRecipe.default_reasoning_effort
    : selected.defaultReasoningEffort || (selected.model === provider.model ? provider.reasoningEffort ?? "" : "");
  const serviceTier = providerSelectedServiceTier(provider, selected.model);
  const voiceProviderModel = requiresSeparateVoiceSelection(provider.id, homeRecipe, voiceProvider)
    ? defaultVoiceModelId(voiceProvider)
    : undefined;
  return {
    providerInterfaceId: provider.id,
    providerModel: selected.model,
    reasoningEffort,
    serviceTier,
    ...(voiceProviderModel !== undefined ? { voiceProviderModel } : {}),
  };
}

function applyProviderDraftDefaults(
  draft: WorkspaceSetupDraft,
  defaults: ProviderDraftDefaults,
): WorkspaceSetupDraft {
  const next: WorkspaceSetupDraft = {
    ...draft,
    providerInterfaceId: defaults.providerInterfaceId,
    providerModel: defaults.providerModel,
    reasoningEffort: defaults.reasoningEffort,
    serviceTier: defaults.serviceTier,
    ...(defaults.voiceProviderModel !== undefined ? { voiceProviderModel: defaults.voiceProviderModel } : {}),
  };
  if (defaults.voiceProviderModel === undefined) delete next.voiceProviderModel;
  return next;
}

export function createDefaultWorkspaceSetupDraft(): WorkspaceSetupDraft {
  return createWorkspaceSetupDraft("founder");
}
