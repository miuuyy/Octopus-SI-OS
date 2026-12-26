import "./icon-glyphs/chat";
import "./catalog/application-artwork.css";
import {
  Fragment,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import type {
  OctopusApplicationConnectionState,
  OctopusApplicationLifecycleProgress,
  OctopusClientAccessProfile,
  OctopusClientSetupState,
} from "../electron";
import type { ClientExtensionActionStatus, ClientExtensionRecord } from "../extensions/types";
import {
  clientExtensionIncidentSnapshot,
  subscribeClientExtensionIncidents,
} from "../extensions/incidents";
import { useClientExtensions } from "../extensions/useClientExtensions";
import {
  canConnectApplications,
  disconnectApplicationInterface,
  formatProjectionError,
  hasProjectionBridge,
  mutateApplicationPrivateConfiguration,
  mutateOctopusOsWorkspace,
  onApplicationLifecycleProgress,
  probeApplicationConnection,
  readCurrentClientSetup,
  readProjection,
} from "../projectionClient";
import { useProjectionStructureGeneration } from "../projectionLive";
import {
  OcAnimatedActionSlot,
  OcButton,
  OcCard,
  OcEmptyState,
  OcFieldRow,
  OcIconButton,
  OcInlineProgress,
  OcMenuItem,
  OcSearchField,
  OcSegmented,
  OcStatus,
  OcSwitch,
  cx,
} from "../design-system/components";
import { OcDropdown } from "../design-system/OcDropdown";
import { ApplicationAvailabilityList, type ApplicationAvailabilityChange } from "./applications/ApplicationAvailability";
import { ApplicationConnectDialog, type ApplicationConnectMode } from "./applications/ApplicationConnectDialog";
import { ApplicationConnectionControl } from "./applications/ApplicationConnectionControl";
import { ApplicationLogo } from "./applications/ApplicationLogo";
import { ApplicationTaskUse, type ApplicationTaskRun } from "./applications/ApplicationTaskUse";
import {
  applicationConnectionSummary,
  configurationFieldKey,
  type ApplicationCategory,
  type ApplicationConfigurationField,
  type ApplicationConnectionProbeState,
  type ApplicationConnectionSummary,
  type ApplicationProject,
  type ApplicationProjectState,
  type ApplicationRecord,
  type ApplicationTaskTargets,
} from "./applications/applicationModel";
import {
  CatalogInstalledRail,
  CatalogSection,
  CatalogSectionFilter,
  CatalogToolbarBreadcrumb,
} from "./catalog";
import { Glyph, type GlyphName } from "./IconGlyphs";
import { OctopusLoadingState } from "./OctopusLoadingLogo";
import { PackageInstallReviewDialog } from "./applications/PackageInstallReviewDialog";
import { SetupDialogShell } from "./SetupDialogShell";
import { appToast, useAppErrorToast } from "../toasts";
import { useTranslate, type Translate } from "../i18n/I18nProvider";
import type { MessageKey } from "../i18n/catalog";

type ApplicationsProjection = {
  status?: string;
  root_ee_id?: string;
  applications?: ApplicationRecord[];
  projects?: ApplicationProject[];
  errors?: unknown[];
};

type ApplicationPackComponent = {
  package_id: string;
  selection: "included" | "recommended";
  reason: string;
  product_kind: "application" | "driver" | "artifact";
  product_id: string;
  name: string;
  available: boolean;
  installed: boolean;
  materialized: boolean;
  partially_materialized: boolean;
  receipt_state: string;
  source_digest: string;
  error: string;
};

type ApplicationPackExtension = {
  extension_id: string;
  selection: "recommended";
  reason: string;
};

type ApplicationPackRecord = {
  id: string;
  manifest_digest: string;
  name: string;
  description: string;
  version: string;
  components: ApplicationPackComponent[];
  extensions: ApplicationPackExtension[];
  required_components_materialized: boolean;
  workspace_setup?: {
    selection: "included";
    home: {
      provider_interface_id: string;
      worker_interface_id: string;
      context_artifact_bindings: Array<{ id: string }>;
      selected_worker_environment_kinds: string[];
    };
    project_defaults: Array<{
      package_id: string;
      default_for_new_tasks: boolean;
    }>;
  };
};

type LocalPackagesProjection = {
  packs?: ApplicationPackRecord[];
  errors?: unknown[];
};

type ApplicationLifecycleOperation = {
  operationId: string;
  operation: "install" | "remove" | "repair";
  phase: OctopusApplicationLifecycleProgress["phase"] | "failed";
  percent: number;
  error: string;
  settlesAfterRead: number | null;
  presentation: ApplicationRecord;
};

type ApplicationPackLifecycleOperation = Omit<ApplicationLifecycleOperation, "operation" | "settlesAfterRead" | "presentation"> & {
  operation: "install";
  packageIds: string[];
  settlesAfterRead: { applications: number; packs: number } | null;
  presentation: { pack: ApplicationPackRecord; applications: ApplicationRecord[] };
};

type ApplicationCatalogView = "browse" | "manage";
export type ApplicationCatalogTarget = { view: ApplicationCatalogView } | { applicationId: string };
type ApplicationCatalogCategory = ApplicationCategory | "channel";

const CATEGORY_ORDER: ApplicationCatalogCategory[] = ["channel", "plugin", "provider", "connector", "artifact"];
const PACKS_SECTION_ID = "packs";
const PAGE_LAYOUT_TRANSITION = { type: "spring", duration: 0.5, bounce: 0.1 } as const;
const INSTALLED_SECTIONS_TRANSITION = { duration: 0.24, ease: [0.2, 0, 0, 1] } as const;
const SHA256_DIGEST = /^[a-f0-9]{64}$/;
const CATEGORY_COPY: Record<ApplicationCatalogCategory, { titleKey: MessageKey }> = {
  channel: { titleKey: "applications.catalog.categoryChannels" },
  provider: { titleKey: "applications.catalog.categoryProviders" },
  connector: { titleKey: "applications.catalog.categoryConnectors" },
  plugin: { titleKey: "applications.catalog.categoryPlugins" },
  artifact: { titleKey: "applications.catalog.categoryContext" },
};

function categoryTitle(t: Translate, category: ApplicationCatalogCategory): string {
  return t(CATEGORY_COPY[category].titleKey);
}

export function ApplicationsView({
  accessProfile,
  active = true,
  focusApplication,
  onCatalogFocusApplied,
  onOpenRun,
  onUseApplication,
  runs = [],
  searchFocusTick,
  taskTargets,
}: {
  accessProfile: OctopusClientAccessProfile;
  active?: boolean;
  focusApplication?: ApplicationCatalogTarget;
  onCatalogFocusApplied?: () => void;
  onOpenRun?: (runId: string, role: "home" | "task") => void;
  onUseApplication?: (applicationId: string, agentId: string) => void;
  runs?: readonly ApplicationTaskRun[];
  searchFocusTick: number;
  taskTargets?: (applicationId: string) => ApplicationTaskTargets;
}) {
  const t = useTranslate();
  const generation = useProjectionStructureGeneration(active);
  const reducedMotion = useReducedMotion();
  const extensionRegistry = useClientExtensions(accessProfile);
  const extensionIncidents = useSyncExternalStore(
    subscribeClientExtensionIncidents,
    clientExtensionIncidentSnapshot,
  );
  const browseSearchRef = useRef<HTMLInputElement>(null);
  const browseManageButtonRef = useRef<HTMLButtonElement>(null);
  const manageSearchRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollOffsetRef = useRef(0);
  const browseCardRefs = useRef(new Map<string, HTMLElement>());
  const browsePackRefs = useRef(new Map<string, HTMLElement>());
  const manageCardRefs = useRef(new Map<string, HTMLElement>());
  const detailOriginRef = useRef<HTMLElement | null>(null);
  const lastFocusRequest = useRef<typeof focusApplication>(undefined);
  const [projectedApplications, setApplications] = useState<ApplicationRecord[]>([]);
  const [projectedPacks, setApplicationPacks] = useState<ApplicationPackRecord[]>([]);
  const [projects, setProjects] = useState<ApplicationProject[]>([]);
  const [rootEeId, setRootEeId] = useState("");
  const [loadedProfile, setLoadedProfile] = useState<OctopusClientAccessProfile | null>(null);
  const [packsLoadedProfile, setPacksLoadedProfile] = useState<OctopusClientAccessProfile | null>(null);
  const [error, setError] = useState("");
  const [packError, setPackError] = useState("");
  const [clientSetup, setClientSetup] = useState<OctopusClientSetupState | null>(null);
  const [clientSetupError, setClientSetupError] = useState("");
  const [browseQuery, setBrowseQuery] = useState("");
  const [browseSection, setBrowseSection] = useState<string | null>(null);
  const [manageQuery, setManageQuery] = useState("");
  const [catalogView, setCatalogView] = useState<ApplicationCatalogView>("browse");
  const [detailReturnView, setDetailReturnView] = useState<ApplicationCatalogView>("browse");
  const [manageCategory, setManageCategory] = useState<ApplicationCatalogCategory>("channel");
  const [selectedId, setSelectedId] = useState("");
  const [selectedPackId, setSelectedPackId] = useState("");
  const [highlightedId, setHighlightedId] = useState("");
  const [packRecommendedSelections, setPackRecommendedSelections] = useState<Record<string, string[]>>({});
  const [connectTarget, setConnectTarget] = useState<{ applicationId: string; mode: ApplicationConnectMode; session: number } | null>(null);
  const [connectionProbes, setConnectionProbes] = useState<Record<string, ApplicationConnectionProbeState>>({});
  const [disconnectingId, setDisconnectingId] = useState("");
  const [availabilitySaving, setAvailabilitySaving] = useState<{ applicationId: string; eeId: string } | null>(null);
  const [configurationSaving, setConfigurationSaving] = useState("");
  const [reloadTick, setReloadTick] = useState(0);
  const probeRequests = useRef(new Map<string, number>());
  const connectAvailable = canConnectApplications();
  const [removeId, setRemoveId] = useState("");
  const [installReviewId, setInstallReviewId] = useState("");
  const [lifecycleOperations, setLifecycleOperations] = useState<Record<string, ApplicationLifecycleOperation>>({});
  const [packLifecycleOperations, setPackLifecycleOperations] = useState<Record<string, ApplicationPackLifecycleOperation>>({});
  const applications = useMemo(
    () => presentApplications(projectedApplications, lifecycleOperations, packLifecycleOperations),
    [lifecycleOperations, packLifecycleOperations, projectedApplications],
  );
  const applicationPacks = useMemo(() => projectedPacks.map((pack) => {
    const operation = packLifecycleOperations[pack.id];
    return operation && lifecycleBusy(operation) ? operation.presentation.pack : pack;
  }), [packLifecycleOperations, projectedPacks]);
  const installLocked = Object.values(lifecycleOperations).some((operation) => operation.operation !== "remove" && lifecycleBusy(operation))
    || Object.values(packLifecycleOperations).some(lifecycleBusy);
  const operationActive = installLocked || Object.values(lifecycleOperations).some(lifecycleBusy);
  const [heldErrors, setHeldErrors] = useState({ application: "", pack: "" });
  const shownError = operationActive ? heldErrors.application : error;
  const shownPackError = operationActive ? heldErrors.pack : packError;
  useAppErrorToast(active ? shownError || shownPackError || clientSetupError : "");
  const applicationsReadSequence = useRef(0);
  const applicationsReadLanded = useRef(0);
  const packsReadSequence = useRef(0);
  const packsReadLanded = useRef(0);
  const loaded = loadedProfile === accessProfile;
  const packsLoaded = packsLoadedProfile === accessProfile;

  useEffect(() => {
    if (!active) return;
    if (!hasProjectionBridge()) {
      setLoadedProfile(accessProfile);
      return;
    }
    let cancelled = false;
    const sequence = ++applicationsReadSequence.current;
    readProjection<ApplicationsProjection>("projection.operator.os.applications")
      .then((response) => {
        if (cancelled) return;
        setApplications(arrayRecords(response.applications));
        setProjects(arrayRecords(response.projects));
        setRootEeId(typeof response.root_ee_id === "string" ? response.root_ee_id : "");
        setError(arrayStrings(response.errors).join("\n"));
        setLoadedProfile(accessProfile);
        applicationsReadLanded.current = sequence;
        setLifecycleOperations((current) => withoutSettledOperations(current, (operation) => (
          operation.settlesAfterRead !== null && operation.settlesAfterRead < sequence
        )));
        settlePackOperations();
      })
      .catch((failure) => {
        if (cancelled) return;
        if (loadedProfile !== accessProfile) {
          setApplications([]);
          setProjects([]);
          setRootEeId("");
        }
        setError(formatProjectionError(failure));
        setLoadedProfile(accessProfile);
      });
    return () => { cancelled = true; };
  }, [accessProfile, active, generation, reloadTick]);

  useEffect(() => {
    if (!active) return;
    if (accessProfile !== "live" || !window.octopusTransport?.clientSetupReadCurrent) {
      setClientSetup(null);
      setClientSetupError("");
      return;
    }
    let cancelled = false;
    readCurrentClientSetup()
      .then((setup) => {
        if (cancelled) return;
        setClientSetup(setup);
        setClientSetupError("");
      })
      .catch(() => {
        if (cancelled) return;
        setClientSetup(null);
        setClientSetupError(t("applications.shared.packSetupUnverified"));
      });
    return () => { cancelled = true; };
  }, [accessProfile, active, generation, reloadTick]);

  useEffect(() => {
    if (!active) return;
    if (!hasProjectionBridge()) {
      setPacksLoadedProfile(accessProfile);
      return;
    }
    let cancelled = false;
    const sequence = ++packsReadSequence.current;
    readProjection<LocalPackagesProjection>("projection.operator.os.local_packages")
      .then((response) => {
        if (cancelled) return;
        setApplicationPacks(arrayRecords(response.packs));
        setPackError(arrayStrings(response.errors).length ? t("applications.shared.packsNotVerified") : "");
        setPacksLoadedProfile(accessProfile);
        packsReadLanded.current = sequence;
        settlePackOperations();
      })
      .catch(() => {
        if (cancelled) return;
        if (packsLoadedProfile !== accessProfile) setApplicationPacks([]);
        setPackError(t("applications.shared.packLoadFailed"));
        setPacksLoadedProfile(accessProfile);
      });
    return () => { cancelled = true; };
  }, [accessProfile, active, generation, reloadTick]);

  useEffect(() => onApplicationLifecycleProgress((progress) => {
    const applicationId = applications.find((application) => application.package_id === progress.packageId)?.id
      ?? progress.applicationId;
    setLifecycleOperations((current) => {
      const active = current[applicationId];
      if (!active || active.operationId !== progress.operationId || active.operation !== progress.operation) return current;
      return {
        ...current,
        [applicationId]: {
          ...active,
          phase: progress.phase,
          percent: progress.percent,
          error: "",
        },
      };
    });
    setPackLifecycleOperations((current) => {
      const matching = Object.entries(current).find(([, operation]) => operation.operationId === progress.operationId);
      if (!matching || progress.operation !== "install") return current;
      const [packId, operation] = matching;
      return {
        ...current,
        [packId]: {
          ...operation,
          phase: progress.phase,
          percent: progress.percent,
          error: "",
        },
      };
    });
  }), [applications]);

  useEffect(() => {
    if (searchFocusTick <= 0) return;
    setSelectedId("");
    setSelectedPackId("");
    setCatalogView("browse");
    window.requestAnimationFrame(() => browseSearchRef.current?.focus());
  }, [searchFocusTick]);

  const visible = useMemo(() => {
    const needle = browseQuery.trim().toLowerCase();
    return applications.filter((application) => !needle || applicationSearchText(t, application).includes(needle));
  }, [applications, browseQuery, t]);
  const visiblePacks = useMemo(() => {
    const needle = browseQuery.trim().toLowerCase();
    return applicationPacks.filter((pack) => !needle || applicationPackSearchText(pack).includes(needle));
  }, [applicationPacks, browseQuery]);
  const selected = applications.find((application) => application.id === selectedId) ?? null;
  const selectedPack = applicationPacks.find((pack) => pack.id === selectedPackId) ?? null;
  const connectApplication = active && connectTarget ? applications.find((application) => application.id === connectTarget.applicationId) ?? null : null;
  const removeApplication = active ? applications.find((application) => application.id === removeId) ?? null : null;
  const installReview = applications.find((application) => application.id === installReviewId && !application.installed) ?? null;
  const connectionSummaries = useMemo(() => new Map(applications.map((application) => [
    application.id,
    applicationConnectionSummary(application, connectionProbes[application.id]),
  ])), [applications, connectionProbes]);
  const summaryOf = (application: ApplicationRecord) => connectionSummaries.get(application.id) ?? applicationConnectionSummary(application, undefined);
  const probeKey = active && loaded
    ? applications
        .filter((application) => application.installed && (application.connection_interfaces?.length ?? 0) > 0)
        .map((application) => `${application.id}:${(application.connection_interfaces ?? []).join(",")}:${application.installed_digest}`)
        .join("|")
    : "";

  useEffect(() => {
    probeRequests.current.clear();
    setConnectionProbes({});
  }, [accessProfile]);

  useEffect(() => {
    if (installReviewId && !installReview) setInstallReviewId("");
  }, [installReview, installReviewId]);

  useEffect(() => {
    if (!probeKey) return;
    for (const application of applications) {
      if (application.installed && (application.connection_interfaces?.length ?? 0) > 0) refreshConnection(application);
    }
  }, [probeKey]);
  const groups = CATEGORY_ORDER.flatMap((category) => {
    const rows = visible.filter((application) => catalogApplicationCategory(application) === category);
    return rows.length ? [{ category, rows }] : [];
  });
  const browseSections = [
    ...(visiblePacks.length ? [{ id: PACKS_SECTION_ID, title: t("applications.catalog.packsTitle") }] : []),
    ...groups.map(({ category }) => ({ id: category, title: categoryTitle(t, category) })),
  ];
  const shownBrowseSection = browseSection && browseSections.some((section) => section.id === browseSection) ? browseSection : null;
  const manageCategories = CATEGORY_ORDER
    .map((category) => ({ category, count: applications.filter((application) => catalogApplicationCategory(application) === category).length }))
    .filter(({ count }) => count > 0);
  const shownManageCategory = manageCategories.some(({ category }) => category === manageCategory)
    ? manageCategory
    : manageCategories[0]?.category ?? manageCategory;
  const manageNeedle = manageQuery.trim().toLowerCase();
  const manageApplications = applications.filter((application) => (
    catalogApplicationCategory(application) === shownManageCategory
    && (!manageNeedle || applicationSearchText(t, application).includes(manageNeedle))
  ));
  const setupStatusByInterface = useMemo(() => {
    const statuses = new Map(extensionRegistry.actionStatuses.map((status) => [status.interfaceId, status]));
    for (const incident of extensionIncidents) {
      if (incident.operation.status === "succeeded") continue;
      const status = statuses.get(incident.interfaceId);
      if (!status) continue;
      statuses.set(incident.interfaceId, {
        ...status,
        state: "sign_in_required",
        code: incident.code,
        message: incident.message,
      });
    }
    return statuses;
  }, [extensionIncidents, extensionRegistry.actionStatuses]);
  const extensionById = useMemo(() => new Map(
    extensionRegistry.extensions.map((extension) => [extension.manifest.id, extension]),
  ), [extensionRegistry.extensions]);
  function onSearchKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    const keyboardIds = catalogView === "manage"
      ? manageApplications.map((application) => application.id).filter((id) => manageCardRefs.current.has(id))
      : [
          ...visiblePacks.map((pack) => applicationPackKey(pack.id)).filter((id) => browsePackRefs.current.has(id)),
          ...groups.flatMap((group) => group.rows).map((application) => application.id).filter((id) => browseCardRefs.current.has(id)),
        ];
    if (!keyboardIds.length || !["ArrowDown", "ArrowUp", "Enter"].includes(event.key)) return;
    event.preventDefault();
    const current = Math.max(0, keyboardIds.indexOf(highlightedId));
    const nextIndex = event.key === "ArrowDown"
      ? (current + (highlightedId ? 1 : 0)) % keyboardIds.length
      : event.key === "ArrowUp"
        ? (current - 1 + keyboardIds.length) % keyboardIds.length
        : current;
    const nextId = highlightedId && event.key === "Enter" ? highlightedId : keyboardIds[nextIndex];
    if (event.key === "Enter") {
      if (catalogView === "browse" && nextId.startsWith("pack:")) openApplicationPack(nextId.slice(5));
      else openApplication(nextId, catalogView);
      return;
    }
    setHighlightedId(nextId);
    (catalogView === "manage"
      ? manageCardRefs.current.get(nextId)
      : nextId.startsWith("pack:")
        ? browsePackRefs.current.get(nextId)
        : browseCardRefs.current.get(nextId)
    )?.scrollIntoView({ block: "nearest" });
  }

  function settlePackOperations() {
    const applicationsLanded = applicationsReadLanded.current;
    const packsLanded = packsReadLanded.current;
    setPackLifecycleOperations((current) => withoutSettledOperations(current, (operation) => (
      operation.settlesAfterRead !== null
      && operation.settlesAfterRead.applications < applicationsLanded
      && operation.settlesAfterRead.packs < packsLanded
    )));
  }

  function lifecycleOf(application: ApplicationRecord): ApplicationLifecycleOperation | undefined {
    const own = lifecycleOperations[application.id];
    if (lifecycleBusy(own) || application.installed) return own;
    const pack = Object.values(packLifecycleOperations).find((operation) => (
      lifecycleBusy(operation) && operation.packageIds.includes(application.package_id)
    ));
    return pack
      ? { operationId: pack.operationId, operation: pack.operation, phase: pack.phase, percent: pack.percent, error: "", settlesAfterRead: null, presentation: application }
      : own;
  }

  function refreshConnection(application: ApplicationRecord) {
    const interfaces = application.connection_interfaces ?? [];
    if (!interfaces.length) return;
    const request = (probeRequests.current.get(application.id) ?? 0) + 1;
    probeRequests.current.set(application.id, request);
    const settle = (states: Record<string, OctopusApplicationConnectionState>) => {
      if (probeRequests.current.get(application.id) !== request) return;
      setConnectionProbes((current) => ({ ...current, [application.id]: { checking: false, interfaces: states } }));
    };
    setConnectionProbes((current) => ({ ...current, [application.id]: { checking: true, interfaces: current[application.id]?.interfaces ?? {} } }));
    if (!connectAvailable) {
      settle(Object.fromEntries(interfaces.map((interfaceId) => [interfaceId, { state: "error", message: t("applications.catalog.connectionUnavailable") }])));
      return;
    }
    probeApplicationConnection(application.id).then(
      (result) => settle(Object.fromEntries(result.interfaces.map((entry) => [entry.interfaceId, entry.state]))),
      (failure) => {
        const message = formatProjectionError(failure);
        settle(Object.fromEntries(interfaces.map((interfaceId) => [interfaceId, { state: "error", message }])));
      },
    );
  }

  function openConnect(application: ApplicationRecord, mode: ApplicationConnectMode) {
    if (!application.installed || !application.valid) return;
    setConnectTarget((current) => ({ applicationId: application.id, mode, session: (current?.session ?? 0) + 1 }));
  }

  function connectionChanged(applicationId: string) {
    setReloadTick((current) => current + 1);
    const application = applications.find((candidate) => candidate.id === applicationId);
    if (application) refreshConnection(application);
  }

  function connectionActions(application: ApplicationRecord): ApplicationConnectionActions {
    return {
      summary: summaryOf(application),
      connectAvailable,
      disconnecting: disconnectingId === application.id,
      onConnect: (mode) => openConnect(application, mode),
      onDisconnect: () => void disconnectApplication(application),
      onCheck: () => connectionChanged(application.id),
    };
  }

  function openApplication(id: string, returnView: ApplicationCatalogView = catalogView) {
    scrollOffsetRef.current = scrollRef.current?.scrollTop ?? 0;
    const origin = document.activeElement;
    detailOriginRef.current = origin instanceof HTMLElement && scrollRef.current?.contains(origin) ? origin : null;
    setDetailReturnView(returnView);
    setSelectedPackId("");
    setSelectedId(id);
    const application = applications.find((candidate) => candidate.id === id);
    if (application?.installed && connectionProbes[id] && !connectionProbes[id].checking) refreshConnection(application);
  }

  useEffect(() => {
    if (!active || !loaded || !focusApplication || lastFocusRequest.current === focusApplication) return;
    lastFocusRequest.current = focusApplication;
    if ("applicationId" in focusApplication) {
      const application = applications.find((entry) => entry.id === focusApplication.applicationId);
      setCatalogView("manage");
      if (application) setManageCategory(catalogApplicationCategory(application));
      openApplication(focusApplication.applicationId, "manage");
    } else {
      setSelectedId("");
      setSelectedPackId("");
      if (focusApplication.view === "manage") openManage();
      else {
        setHighlightedId("");
        setCatalogView("browse");
      }
    }
    onCatalogFocusApplied?.();
  }, [active, applications, focusApplication, loaded, onCatalogFocusApplied]);

  function openApplicationPack(id: string) {
    scrollOffsetRef.current = scrollRef.current?.scrollTop ?? 0;
    detailOriginRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setDetailReturnView("browse");
    setSelectedId("");
    setSelectedPackId(id);
  }

  function closeApplication() {
    setSelectedId("");
    window.requestAnimationFrame(() => {
      if (scrollRef.current) scrollRef.current.scrollTop = scrollOffsetRef.current;
      if (detailOriginRef.current?.isConnected) {
        detailOriginRef.current.focus();
        return;
      }
      const refs = detailReturnView === "manage" ? manageCardRefs : browseCardRefs;
      const card = refs.current.get(selectedId);
      if (card) {
        card.querySelector<HTMLButtonElement>("[data-application-open]")?.focus();
        return;
      }
      (detailReturnView === "manage" ? manageSearchRef : browseSearchRef).current?.focus();
    });
  }

  function closeApplicationPack() {
    const closingPackId = selectedPackId;
    setSelectedPackId("");
    window.requestAnimationFrame(() => {
      if (scrollRef.current) scrollRef.current.scrollTop = scrollOffsetRef.current;
      if (detailOriginRef.current?.isConnected) {
        detailOriginRef.current.focus();
        return;
      }
      browsePackRefs.current.get(applicationPackKey(closingPackId))
        ?.querySelector<HTMLButtonElement>("[data-application-pack-open]")
        ?.focus();
    });
  }

  function openManage() {
    setHighlightedId("");
    setCatalogView("manage");
    window.requestAnimationFrame(() => manageSearchRef.current?.focus());
  }

  function closeManage() {
    setHighlightedId("");
    setCatalogView("browse");
    window.requestAnimationFrame(() => browseManageButtonRef.current?.focus());
  }

  async function saveConfiguration(application: ApplicationRecord, interfaceId: string, updates: Record<string, string>, clears: string[]) {
    const document = application.configuration?.documents.find((candidate) => candidate.interface_id === interfaceId);
    if (!document || (Object.keys(updates).length === 0 && clears.length === 0)) return;
    setConfigurationSaving(application.id);
    try {
      await mutateApplicationPrivateConfiguration({
        applicationId: application.id,
        interfaceId,
        expectedDigest: document.status === "valid" && document.digest ? document.digest : null,
        updates,
        clears,
      });
    } catch (failure) {
      setError(formatProjectionError(failure));
    } finally {
      setConfigurationSaving("");
      setReloadTick((current) => current + 1);
    }
  }

  async function disconnectApplication(application: ApplicationRecord) {
    const summary = summaryOf(application);
    const results: Record<string, OctopusApplicationConnectionState> = {};
    setDisconnectingId(application.id);
    try {
      for (const interfaceId of summary.moduleInterfaces) {
        results[interfaceId] = await disconnectApplicationInterface(application.id, interfaceId);
      }
      for (const interfaceId of summary.fieldInterfaces) {
        const saved = summary.fields.filter((field) => field.interface_id === interfaceId && field.private_saved).map((field) => field.name);
        const document = application.configuration?.documents.find((candidate) => candidate.interface_id === interfaceId);
        if (!saved.length || !document) continue;
        await mutateApplicationPrivateConfiguration({
          applicationId: application.id,
          interfaceId,
          expectedDigest: document.status === "valid" && document.digest ? document.digest : null,
          updates: {},
          clears: saved,
        });
      }
    } catch (failure) {
      setError(formatProjectionError(failure));
    } finally {
      if (Object.keys(results).length) {
        setConnectionProbes((current) => ({
          ...current,
          [application.id]: { checking: false, interfaces: { ...current[application.id]?.interfaces, ...results } },
        }));
      }
      for (const state of Object.values(results)) announceDisconnectResult(t, application.name, state);
      setDisconnectingId("");
      connectionChanged(application.id);
    }
  }

  async function changeAvailability(application: ApplicationRecord, state: ApplicationProjectState, next: ApplicationAvailabilityChange) {
    if (accessProfile === "watch" || (next.available === state.policy_allowed && next.selected === state.selected_by_default)) return;
    if (accessProfile === "lab") {
      setApplications((current) => current.map((candidate) => candidate.id !== application.id
        ? candidate
        : {
            ...candidate,
            project_states: candidate.project_states.map((projectState) => projectState.ee_id !== state.ee_id
              ? projectState
              : { ...projectState, policy_allowed: next.available, selected_by_default: next.available && next.selected }),
            message_routes: state.policy_allowed === next.available ? candidate.message_routes : candidate.message_routes.map((route) => (
              route.ee_id === state.ee_id && route.status !== "archived"
                ? { ...route, status: next.available ? "configured" : "project_blocked" }
                : route
            )),
          }));
      return;
    }
    setAvailabilitySaving({ applicationId: application.id, eeId: state.ee_id });
    try {
      await mutateOctopusOsWorkspace({
        action: "configure_application",
        applicationId: application.id,
        projects: [{
          eeId: state.ee_id,
          available: next.available,
          selectedByDefault: next.available && next.selected,
          expectedDigest: state.record_digest,
        }],
      });
    } catch (failure) {
      setError(formatProjectionError(failure));
    } finally {
      setAvailabilitySaving(null);
      setReloadTick((current) => current + 1);
    }
  }

  async function installApplication(application: ApplicationRecord) {
    if (accessProfile !== "live" || installLocked || application.installed || !application.source_digest || application.install_block_reason || lifecycleBusy(lifecycleOf(application))) return;
    const operationId = crypto.randomUUID();
    if (!operationActive) setHeldErrors({ application: error, pack: packError });
    setLifecycleOperations((current) => ({
      ...current,
      [application.id]: { operationId, operation: "install", phase: "preflight", percent: 0, error: "", settlesAfterRead: null, presentation: application },
    }));
    try {
      await mutateOctopusOsWorkspace({
        action: "install_package",
        packageIds: application.install_packages.map((entry) => entry.id),
        expectedSourceDigests: Object.fromEntries(application.install_packages.map((entry) => [entry.id, entry.source_digest])),
        operationId,
      });
      setLifecycleOperations((current) => ({
        ...current,
        [application.id]: { operationId, operation: "install", phase: "complete", percent: 100, error: "", settlesAfterRead: applicationsReadSequence.current, presentation: application },
      }));
      setReloadTick((current) => current + 1);
    } catch (failure) {
      setLifecycleOperations((current) => ({
        ...current,
        [application.id]: {
          operationId,
          operation: "install",
          phase: "failed",
          percent: current[application.id]?.percent ?? 0,
          error: formatProjectionError(failure),
          settlesAfterRead: null,
          presentation: application,
        },
      }));
    }
  }

  async function repairApplication(application: ApplicationRecord) {
    const expectation = applicationRepairExpectation(application);
    if (accessProfile !== "live" || installLocked || !expectation || lifecycleBusy(lifecycleOf(application))) return;
    const operationId = crypto.randomUUID();
    if (!operationActive) setHeldErrors({ application: error, pack: packError });
    setLifecycleOperations((current) => ({
      ...current,
      [application.id]: { operationId, operation: "repair", phase: "preflight", percent: 0, error: "", settlesAfterRead: null, presentation: application },
    }));
    try {
      await mutateOctopusOsWorkspace({
        action: "repair_package",
        packageIds: [application.package_id],
        expectedRepairs: { [application.package_id]: expectation },
        operationId,
      });
      setLifecycleOperations((current) => ({
        ...current,
        [application.id]: { operationId, operation: "repair", phase: "complete", percent: 100, error: "", settlesAfterRead: applicationsReadSequence.current, presentation: application },
      }));
      setReloadTick((current) => current + 1);
    } catch (failure) {
      setLifecycleOperations((current) => ({
        ...current,
        [application.id]: {
          operationId,
          operation: "repair",
          phase: "failed",
          percent: current[application.id]?.percent ?? 0,
          error: formatProjectionError(failure),
          settlesAfterRead: null,
          presentation: application,
        },
      }));
    }
  }

  function installOrRepairApplication(application: ApplicationRecord) {
    if (lifecycleBusy(lifecycleOf(application))) return;
    if (applicationRepairExpectation(application)) return repairApplication(application);
    if (application.install_packages.length > 1) setInstallReviewId(application.id);
    else return installApplication(application);
  }

  async function removeInstalledApplication(application: ApplicationRecord) {
    if (accessProfile !== "live" || !application.installed || !application.installed_digest || !application.removal_allowed || lifecycleBusy(lifecycleOf(application))) return;
    const operationId = crypto.randomUUID();
    if (!operationActive) setHeldErrors({ application: error, pack: packError });
    setRemoveId("");
    setLifecycleOperations((current) => ({
      ...current,
      [application.id]: { operationId, operation: "remove", phase: "preflight", percent: 0, error: "", settlesAfterRead: null, presentation: application },
    }));
    try {
      await mutateOctopusOsWorkspace({
        action: "remove_application",
        applicationId: application.id,
        expectedInstalledDigest: application.installed_digest,
        operationId,
      });
      setLifecycleOperations((current) => ({
        ...current,
        [application.id]: { operationId, operation: "remove", phase: "complete", percent: 100, error: "", settlesAfterRead: applicationsReadSequence.current, presentation: application },
      }));
      if (selectedId === application.id) closeApplication();
      setReloadTick((current) => current + 1);
    } catch (failure) {
      setLifecycleOperations((current) => ({
        ...current,
        [application.id]: {
          operationId,
          operation: "remove",
          phase: "failed",
          percent: current[application.id]?.percent ?? 0,
          error: formatProjectionError(failure),
          settlesAfterRead: null,
          presentation: application,
        },
      }));
    }
  }

  async function applyApplicationPack(pack: ApplicationPackRecord) {
    const selectedRecommended = selectedPackRecommendations(pack, packRecommendedSelections[pack.id]);
    if (accessProfile !== "live" || installLocked || applicationPackInstallBlockReason(t, pack, selectedRecommended) || lifecycleBusy(packLifecycleOperations[pack.id])) return;
    const operationId = crypto.randomUUID();
    if (!operationActive) setHeldErrors({ application: error, pack: packError });
    const packageIds = pack.components.flatMap((component) => (
      component.selection === "included" || selectedRecommended.includes(component.package_id)
        ? [component.package_id]
        : []
    ));
    const expectedSourceDigests = Object.fromEntries(packageIds.map((packageId) => {
      const component = pack.components.find((candidate) => candidate.package_id === packageId);
      if (!component?.source_digest) throw new Error(`${pack.name} has an unavailable component.`);
      return [packageId, component.source_digest];
    }));
    const presentation = { pack, applications: applications.filter((application) => packageIds.includes(application.package_id)) };
    setPackLifecycleOperations((current) => ({
      ...current,
      [pack.id]: { operationId, operation: "install", phase: "preflight", percent: 0, error: "", packageIds, settlesAfterRead: null, presentation },
    }));
    try {
      await mutateOctopusOsWorkspace({
        action: "apply_application_pack",
        packId: pack.id,
        selectedRecommended,
        expectedSourceDigests,
        operationId,
      });
      setPackLifecycleOperations((current) => ({
        ...current,
        [pack.id]: {
          operationId,
          operation: "install",
          phase: "complete",
          percent: 100,
          error: "",
          packageIds,
          settlesAfterRead: { applications: applicationsReadSequence.current, packs: packsReadSequence.current },
          presentation,
        },
      }));
      setReloadTick((current) => current + 1);
    } catch (failure) {
      setPackLifecycleOperations((current) => ({
        ...current,
        [pack.id]: {
          operationId,
          operation: "install",
          phase: "failed",
          percent: current[pack.id]?.percent ?? 0,
          error: formatProjectionError(failure),
          packageIds,
          settlesAfterRead: null,
          presentation,
        },
      }));
    }
  }

  if (!hasProjectionBridge()) return <SurfaceState title={t("applications.catalog.unavailableTitle")} detail={t("applications.catalog.unavailableDetail")} />;
  const detailOpen = Boolean(selectedId || selectedPack);
  return (
    <>
      <div className="relative h-full min-h-0">
        <div aria-hidden={detailOpen || undefined} className={cx("h-full min-h-0", detailOpen && "pointer-events-none invisible absolute inset-0")}>
          <div className="h-full min-h-0" key={`applications-${catalogView}`}>
            {!loaded || catalogView === "browse" && !packsLoaded ? (
              <OctopusLoadingState className="surface-content-loading-state" label={t("applications.catalog.loading")} />
            ) : <section className="flex h-full min-h-0 flex-col text-base select-none">
              <header className="surface-titlebar-spacer draggable flex h-toolbar shrink-0 items-center justify-between gap-2 px-panel">
                {catalogView === "manage" ? (
                  <CatalogToolbarBreadcrumb ancestors={[{ id: "applications", label: t("applications.catalog.title"), onClick: closeManage }]} current={t("applications.manage.breadcrumb")} />
                ) : (
                  <CatalogToolbarBreadcrumb current={t("applications.catalog.title")} />
                )}
                {catalogView === "browse" ? (
                  <div className="no-drag flex min-w-0 items-center justify-end gap-2">
                    <OcIconButton buttonRef={browseManageButtonRef} glyph="settings" label={t("applications.catalog.manage")} onClick={openManage} size="sm" variant="ghost" />
                  </div>
                ) : null}
              </header>
              <div className="plugins-surface-scroll relative h-full min-h-0 flex-1 overflow-x-hidden overflow-y-auto [scrollbar-gutter:stable]" ref={scrollRef}>
                <div className="flex min-h-full w-full flex-col">
                  {catalogView === "browse" ? (
                    <>
                      <AnimatePresence initial={false} mode="popLayout">
                        <motion.div
                          animate={{ opacity: 1, transform: "translateY(0)" }}
                          exit={{ opacity: 0, transform: "translateY(-4px)" }}
                          initial={{ opacity: 0, transform: "translateY(-4px)" }}
                          key="page-heading"
                          transition={reducedMotion ? { duration: 0 } : PAGE_LAYOUT_TRANSITION}
                        >
                          <div className="mx-auto w-full max-w-[var(--thread-content-max-width)] px-panel pt-panel">
                            <div className="flex items-start justify-between gap-4 px-2">
                              <div className="flex min-w-0 flex-col gap-2">
                                <h1 className="heading-xl font-normal text-default">{t("applications.catalog.title")}</h1>
                                <p className="text-base leading-6 text-secondary">{t("applications.catalog.description")}</p>
                              </div>
                            </div>
                          </div>
                        </motion.div>
                      </AnimatePresence>
                      <div className="sticky top-0 z-30 bg-surface after:pointer-events-none after:absolute after:top-full after:right-0 after:left-0 after:h-8 after:bg-linear-to-b after:from-surface after:to-transparent after:content-['']">
                        <div className="mx-auto flex w-full max-w-[var(--thread-content-max-width)] items-center gap-2 px-panel pt-panel pb-2">
                          <OcSearchField autoFocus className="min-w-0 flex-1" id="applications-page-search" inputRef={browseSearchRef} label={t("applications.catalog.search")} onChange={(value) => {
                            setBrowseQuery(value);
                            setHighlightedId("");
                          }} onKeyDown={onSearchKeyDown} placeholder={t("applications.catalog.search")} value={browseQuery} />
                        </div>
                      </div>
                    </>
                  ) : null}
                  <motion.div className={cx("mx-auto flex min-h-0 w-full max-w-[var(--thread-content-max-width)] flex-1 flex-col px-panel pb-panel", catalogView === "manage" ? "gap-3 pt-panel" : "gap-8 pt-5")} layout="position" transition={reducedMotion ? { duration: 0 } : PAGE_LAYOUT_TRANSITION}>
                    {catalogView === "manage" ? (
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <OcSegmented label={t("applications.catalog.manage")} onChange={(category) => {
                          setManageCategory(category);
                          setHighlightedId("");
                        }} options={manageCategories.map(({ category, count }) => ({
                          value: category,
                          label: <>{categoryTitle(t, category)}<span className="ms-0.5 text-tertiary">{count}</span></>,
                        }))} size="sm" value={shownManageCategory} />
                        <div className="w-56 min-w-0 max-w-full">
                          <OcSearchField className="shadow-none" id="applications-page-manage-search" inputRef={manageSearchRef} label={t("applications.catalog.search")} onChange={(value) => {
                            setManageQuery(value);
                            setHighlightedId("");
                          }} onKeyDown={onSearchKeyDown} placeholder={t("applications.manage.search")} value={manageQuery} />
                        </div>
                      </div>
                    ) : null}
                    {loaded && shownError && applications.length ? <ApplicationProjectionIssue detail={shownError} /> : null}
                    {packsLoaded && shownPackError && applicationPacks.length ? <ApplicationProjectionIssue detail={shownPackError} /> : null}
                    {shownError && applications.length === 0 && (catalogView === "manage" || applicationPacks.length === 0) ? (
                      <SurfaceState compact title={t("applications.catalog.loadFailed")} detail={[shownError, shownPackError].filter(Boolean).join("\n")} actionLabel={t("applications.catalog.retry")} onAction={() => setReloadTick((current) => current + 1)} />
                    ) : applications.length === 0 && (catalogView === "manage" || applicationPacks.length === 0) ? (
                      <SurfaceState compact title={t("applications.catalog.emptyTitle")} detail={t("applications.catalog.emptyDetail")} actionLabel={t("applications.catalog.refresh")} onAction={() => setReloadTick((current) => current + 1)} />
                    ) : (catalogView === "browse" && visible.length === 0 && visiblePacks.length === 0) || (catalogView === "manage" && manageApplications.length === 0 && manageNeedle) ? (
                      <SurfaceState compact title={t("applications.catalog.noResults")} />
                    ) : catalogView === "manage" ? (
                      <>
                        {manageApplications.length ? (
                          <ManageApplicationsList accessProfile={accessProfile} applicationRefs={manageCardRefs} applications={manageApplications} connectionFor={connectionActions} highlightedId={highlightedId} installLocked={installLocked} lifecycleFor={lifecycleOf} onInstall={(application) => void installOrRepairApplication(application)} onOpen={(id) => openApplication(id, "manage")} onRemove={(application) => setRemoveId(application.id)} setupStatusByInterface={setupStatusByInterface} />
                        ) : <SurfaceState compact title={t("applications.manage.noCategoryFound", { category: categoryTitle(t, shownManageCategory).toLowerCase() })} />}
                      </>
                    ) : (
                      <>
                        <CatalogInstalledRail
                          getItemKey={(application) => application.id}
                          getItemLabel={(application) => application.name}
                          items={applications.filter((application) => application.installed)}
                          manageLabel={t("applications.catalog.manage")}
                          onManage={openManage}
                          title={t("applications.shared.installed")}
                          onOpen={(application) => openApplication(application.id, "browse")}
                          renderIcon={(application, size) => <ApplicationLogo application={application} className="size-full" logoSize={size === "mini" ? 8 : 18} />}
                        />
                        <div className="flex min-w-0 items-center justify-between gap-2 px-2">
                          <span />
                          <CatalogSectionFilter onSelect={setBrowseSection} sections={browseSections} selectedId={shownBrowseSection} />
                        </div>
                        {visiblePacks.length && (!shownBrowseSection || shownBrowseSection === PACKS_SECTION_ID) ? (
                          <CatalogSection
                            getItemKey={(pack) => pack.id}
                            getItemLabel={(pack) => pack.name}
                            items={visiblePacks}
                            renderCard={(pack) => (
                              <ApplicationPackCard
                                accessProfile={accessProfile}
                                clientSetup={clientSetup}
                                clientSetupError={clientSetupError}
                                highlighted={highlightedId === applicationPackKey(pack.id)}
                                installLocked={installLocked}
                                lifecycle={packLifecycleOperations[pack.id]}
                                onApply={() => void applyApplicationPack(pack)}
                                onOpen={() => openApplicationPack(pack.id)}
                                pack={pack}
                                setRef={(node) => {
                                  const key = applicationPackKey(pack.id);
                                  if (node) browsePackRefs.current.set(key, node);
                                  else browsePackRefs.current.delete(key);
                                }}
                                setupStatus={applicationPackSetupStatus(pack, setupStatusByInterface)}
                              />
                            )}
                            renderItemPreview={() => <Glyph className="text-secondary" name="layers" size={14} />}
                            resetKey={`packs:${browseQuery}:${shownBrowseSection}`}
                            showCount={Boolean(browseQuery.trim())}
                            title={t("applications.catalog.packsTitle")}
                            visibleItemLimit={shownBrowseSection ? visiblePacks.length : 6}
                          />
                        ) : null}
                        {groups.filter(({ category }) => !shownBrowseSection || shownBrowseSection === category).map(({ category, rows }) => (
                          <CatalogSection
                            getItemKey={(application) => application.id}
                            getItemLabel={(application) => application.name}
                            items={rows}
                            key={category}
                            renderCard={(application) => (
                              <ApplicationCard accessProfile={accessProfile} application={application} connection={connectionActions(application)} highlighted={highlightedId === application.id} installLocked={installLocked} lifecycle={lifecycleOf(application)} onInstall={() => void installOrRepairApplication(application)} onOpen={(id) => openApplication(id, "browse")} onRemove={() => setRemoveId(application.id)} setRef={(node) => {
                                if (node) browseCardRefs.current.set(application.id, node);
                                else browseCardRefs.current.delete(application.id);
                              }} setupStatus={applicationSetupStatus(application, setupStatusByInterface)} />
                            )}
                            renderItemPreview={(application) => <ApplicationLogo application={application} className="size-full" logoSize={14} />}
                            resetKey={`${category}:${browseQuery}:${shownBrowseSection}`}
                            showCount={Boolean(browseQuery.trim())}
                            title={categoryTitle(t, category)}
                            visibleItemLimit={shownBrowseSection ? rows.length : 6}
                          />
                        ))}
                      </>
                    )}
                  </motion.div>
                </div>
              </div>
            </section>}
          </div>
        </div>
        <div aria-hidden={!detailOpen || undefined} className={cx("h-full min-h-0", !detailOpen && "pointer-events-none invisible absolute inset-0")}>
          <div className="h-full min-h-0" key={selectedPack ? `application-pack-detail:${selectedPack.id}` : `application-detail:${selectedId}`}>
            {selectedPack ? (
              <ApplicationPackDetail
                accessProfile={accessProfile}
                extensionById={extensionById}
                clientSetup={clientSetup}
                clientSetupError={clientSetupError}
                installLocked={installLocked}
                lifecycle={packLifecycleOperations[selectedPack.id]}
                onApply={() => void applyApplicationPack(selectedPack)}
                onBack={closeApplicationPack}
                onRecommendedChange={(packageId, checked) => setPackRecommendedSelections((current) => ({
                  ...current,
                  [selectedPack.id]: togglePackRecommendation(selectedPack, current[selectedPack.id], packageId, checked),
                }))}
                pack={selectedPack}
                selectedRecommended={selectedPackRecommendations(selectedPack, packRecommendedSelections[selectedPack.id])}
                setupStatus={applicationPackSetupStatus(selectedPack, setupStatusByInterface)}
              />
            ) : selected ? (
              <ApplicationDetail
                accessProfile={accessProfile}
                application={selected}
                availabilitySavingEeId={availabilitySaving?.applicationId === selected.id ? availabilitySaving.eeId : ""}
                configurationSaving={configurationSaving === selected.id}
                connection={connectionActions(selected)}
                installLocked={installLocked}
                lifecycle={lifecycleOf(selected)}
                onAvailabilityChange={(state, next) => void changeAvailability(selected, state, next)}
                onBack={closeApplication}
                onInstall={() => void installOrRepairApplication(selected)}
                onOpenRun={onOpenRun}
                onRemove={() => setRemoveId(selected.id)}
                onSaveConfiguration={(interfaceId, updates, clears) => void saveConfiguration(selected, interfaceId, updates, clears)}
                onUseApplication={onUseApplication}
                projects={projects}
                rootEeId={rootEeId}
                runs={runs}
                setupStatus={applicationSetupStatus(selected, setupStatusByInterface)}
                taskTargets={taskTargets?.(selected.id)}
              />
            ) : selectedId ? (
              <section className="flex h-full min-h-0 flex-col text-base select-none">
                <header className="surface-titlebar-spacer draggable flex h-toolbar shrink-0 items-center gap-2 px-panel">
                  <CatalogToolbarBreadcrumb ancestors={[{ id: "applications", label: t("applications.catalog.title"), onClick: closeApplication }]} current={selectedId} />
                </header>
                <div className="min-h-0 flex-1" role="status">
                  <SurfaceState
                    title={t("applications.detail.unavailableTitle")}
                    detail={shownError ? t("applications.detail.unverifiedDetail", { id: selectedId }) : t("applications.detail.missingDetail", { id: selectedId })}
                  />
                </div>
              </section>
            ) : <div className="h-full min-h-0" />}
          </div>
        </div>
      </div>
      <ApplicationConnectDialog
        application={connectApplication}
        availabilitySavingEeId={connectApplication && availabilitySaving?.applicationId === connectApplication.id ? availabilitySaving.eeId : ""}
        mode={connectTarget?.mode ?? "connect"}
        moduleStates={connectApplication ? connectionProbes[connectApplication.id]?.interfaces ?? {} : {}}
        onAvailabilityChange={(application, state, next) => void changeAvailability(application, state, next)}
        onChanged={connectionChanged}
        onClose={() => setConnectTarget(null)}
        onShowApplication={(id) => { if (selectedId !== id) openApplication(id); }}
        projects={projects}
        readOnlyAvailability={accessProfile === "watch"}
        rootEeId={rootEeId}
        sessionKey={connectTarget?.session ?? 0}
        summary={connectApplication ? summaryOf(connectApplication) : null}
      />
      <ApplicationRemovalDialog application={removeApplication} lifecycle={removeApplication ? lifecycleOf(removeApplication) : undefined} onCancel={() => setRemoveId("")} onConfirm={() => removeApplication && void removeInstalledApplication(removeApplication)} />
      <PackageInstallReviewDialog
        onCancel={() => setInstallReviewId("")}
        onConfirm={() => {
          const application = installReview;
          setInstallReviewId("");
          if (application) void installApplication(application);
        }}
        review={active && installReview ? {
          developer: installReview.developer,
          logo: <ApplicationLogo application={installReview} className="size-14 overflow-hidden rounded-xl border border-default shadow-sm" logoSize={26} />,
          name: installReview.name,
          note: t("applications.catalog.installReviewNote"),
          packages: installReview.install_packages,
        } : null}
      />
    </>
  );
}

function ApplicationPackCard({ accessProfile, clientSetup, clientSetupError, highlighted, installLocked, lifecycle, onApply, onOpen, pack, setRef, setupStatus }: {
  accessProfile: OctopusClientAccessProfile;
  clientSetup: OctopusClientSetupState | null;
  clientSetupError: string;
  highlighted: boolean;
  installLocked: boolean;
  lifecycle?: ApplicationPackLifecycleOperation;
  onApply: () => void;
  onOpen: () => void;
  pack: ApplicationPackRecord;
  setRef: (node: HTMLDivElement | null) => void;
  setupStatus?: ClientExtensionActionStatus;
}) {
  const t = useTranslate();
  const inventory = applicationPackInventory(pack);
  const needsApply = applicationPackNeedsApply(pack);
  const busy = lifecycle && lifecycle.phase !== "failed";
  const blockReason = applicationPackInstallBlockReason(t, pack);
  const actionLabel = lifecycle?.phase === "failed"
    ? t("applications.pack.actionRetry")
    : inventory.state === "partial"
      ? t("applications.pack.actionFinishInstall")
      : inventory.ready
        ? t("applications.pack.actionAddRecommended")
        : t("applications.pack.actionApply");
  const facts = applicationPackFacts(t, pack, setupStatus, clientSetup, clientSetupError);
  return (
    <div
      className={cx(
        "group flex cursor-interaction! flex-col justify-center gap-2.5 rounded-2xl border border-none border-border/40 p-2 outline-none select-none hover:bg-text/5 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-0",
        highlighted && "bg-text/5",
      )}
      data-application-pack-open
      data-search-result-active={highlighted || undefined}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
        event.preventDefault();
        onOpen();
      }}
      ref={setRef}
      role="button"
      tabIndex={0}
    >
      <div className="flex items-center gap-3">
        <span className="shrink-0"><ApplicationPackLogo /></span>
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <div className="flex min-w-0 flex-1 flex-col justify-center gap-0.5">
            <div className="flex min-w-0 items-center gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <div className="truncate font-medium text-default">
                  <span className="inline-flex max-w-full flex-wrap items-center gap-2"><span className="truncate">{pack.name}</span></span>
                </div>
                {facts.length ? (
                  <div className="flex shrink-0 items-center gap-1">
                    {facts.map((fact) => <span className="text-text-description" key={fact.label}>{fact.label}</span>)}
                  </div>
                ) : null}
              </div>
            </div>
            <div className="flex flex-col gap-0.5 text-sm leading-relaxed text-text-description">
              <div className="line-clamp-1">{pack.description}</div>
            </div>
          </div>
          <div className="flex shrink-0 items-center" onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()} role="presentation">
            {busy && lifecycle ? <ApplicationLifecycleButton operation={lifecycle} variant="ghost" /> : needsApply ? (
              <OcButton
                disabled={accessProfile !== "live" || installLocked || Boolean(blockReason)}
                onClick={onApply}
                size="sm"
                title={accessProfile !== "live" ? t("applications.pack.applyProfile") : blockReason || (installLocked ? t("applications.shared.installLocked") : lifecycle?.phase === "failed" ? lifecycle.error : t("applications.pack.applyNamed", { name: pack.name }))}
                variant="outline"
              >
                {actionLabel}
              </OcButton>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

function ApplicationPackDetail({ accessProfile, clientSetup, clientSetupError, extensionById, installLocked, lifecycle, onApply, onBack, onRecommendedChange, pack, selectedRecommended, setupStatus }: {
  accessProfile: OctopusClientAccessProfile;
  clientSetup: OctopusClientSetupState | null;
  clientSetupError: string;
  extensionById: Map<string, ClientExtensionRecord>;
  installLocked: boolean;
  lifecycle?: ApplicationPackLifecycleOperation;
  onApply: () => void;
  onBack: () => void;
  onRecommendedChange: (packageId: string, checked: boolean) => void;
  pack: ApplicationPackRecord;
  selectedRecommended: string[];
  setupStatus?: ClientExtensionActionStatus;
}) {
  const t = useTranslate();
  const included = pack.components.filter((component) => component.selection === "included");
  const recommendedComponents = pack.components.filter((component) => component.selection === "recommended");
  const recommendedExtensions = pack.extensions.filter((extension) => extension.selection === "recommended");
  const inventory = applicationPackInventory(pack);
  const needsApply = applicationPackNeedsApply(pack, selectedRecommended);
  const busy = lifecycle && lifecycle.phase !== "failed";
  const blockReason = applicationPackInstallBlockReason(t, pack, selectedRecommended);
  const actionLabel = lifecycle?.phase === "failed"
    ? t("applications.pack.actionRetry")
    : inventory.state === "partial"
      ? t("applications.pack.actionFinishInstall")
      : inventory.ready
        ? t("applications.pack.actionAddRecommended")
        : t("applications.pack.actionApply");
  const projectDefaults = pack.workspace_setup?.project_defaults.flatMap((entry) => {
    if (!entry.default_for_new_tasks) return [];
    const component = pack.components.find((candidate) => candidate.package_id === entry.package_id);
    return component ? [component.name] : [];
  }) ?? [];
  const homeProviderName = pack.components.find((component) => (
    component.product_id === pack.workspace_setup?.home.provider_interface_id
  ))?.name;
  return (
    <section className="flex h-full min-h-0 flex-col text-base select-none">
      <header className="surface-titlebar-spacer draggable flex h-toolbar shrink-0 items-center justify-between gap-2 px-panel">
        <CatalogToolbarBreadcrumb ancestors={[{ id: "applications", label: t("applications.catalog.title"), onClick: onBack }]} current={pack.name} />
      </header>
      <div className="plugins-surface-scroll vertical-scroll-fade-mask relative min-h-0 w-full flex-1 overflow-x-hidden overflow-y-auto [--edge-fade-distance:1rem] [scrollbar-gutter:stable]">
        <div className="mx-auto flex min-h-full w-full max-w-[var(--thread-content-max-width)] flex-col px-toolbar pt-panel pb-panel">
          <div className="@container mx-auto flex w-full max-w-[var(--thread-content-max-width)] flex-col gap-[var(--detail-page-section-gap)] [--detail-page-inline-inset:var(--padding-row-x)] [--detail-page-section-gap:calc(var(--spacing)*6)]">
            <header className="flex flex-col gap-4 px-[var(--detail-page-inline-inset,0px)]">
              <ApplicationPackLogo large />
              <div className="flex min-w-0 flex-wrap items-start justify-between gap-4">
                <div className="flex min-w-0 flex-1 basis-64 flex-col gap-1.5">
                  <div className="flex min-w-0 items-center gap-2">
                    <h1 className="heading-base min-w-0 break-words text-token-foreground electron:heading-lg">{pack.name}</h1>
                    <OcStatus label={t("applications.pack.badge")} tone="neutral" />
                  </div>
                  <div className="text-base text-token-text-secondary">{pack.description}</div>
                </div>
                <div className="flex max-w-full shrink-0 items-center gap-2">
                  <ApplicationPackFactBadges clientSetup={clientSetup} clientSetupError={clientSetupError} pack={pack} setupStatus={setupStatus} />
                  <OcAnimatedActionSlot>
                    {busy && lifecycle ? <ApplicationLifecycleButton operation={lifecycle} variant="primary" /> : needsApply ? (
                      <OcButton
                        disabled={accessProfile !== "live" || installLocked || Boolean(blockReason)}
                        leadingIcon="download"
                        onClick={onApply}
                        size="sm"
                        title={accessProfile !== "live" ? t("applications.pack.applyProfile") : blockReason || (installLocked ? t("applications.shared.installLocked") : t("applications.pack.applyNamed", { name: pack.name }))}
                        variant="primary"
                      >
                        {actionLabel}
                      </OcButton>
                    ) : null}
                  </OcAnimatedActionSlot>
                </div>
              </div>
            </header>
            {lifecycle?.phase === "failed" ? (
              <div className="mx-[var(--detail-page-inline-inset,0px)] rounded-xl border border-token-error-foreground/25 bg-token-error-background px-4 py-3 text-sm text-token-error-foreground" role="alert">
                <div className="font-medium">{t("applications.pack.installFailed")}</div>
                <div className="mt-1 text-xs opacity-90">{t("applications.pack.installFailedDetail")}</div>
              </div>
            ) : null}
            <DetailSection title={t("applications.shared.setup")}>
              <dl>
                <DetailRow label={t("applications.shared.installed")} value={t("applications.pack.installedValue", { installed: inventory.installedCount, included: inventory.includedCount })} />
                {applicationPackSetupVerified(pack, clientSetup) ? <DetailRow label={t("applications.pack.workspaceSetup")} value={t("applications.pack.workspaceSetupValue")} /> : null}
                {setupStatus && inventory.ready ? <DetailRow label={t("applications.shared.providerSetup")} value={setupStatus.message} /> : null}
                {homeProviderName ? <DetailRow label={t("applications.pack.home")} value={t("applications.pack.homeValue", { provider: homeProviderName })} /> : null}
                <DetailRow label={t("applications.pack.welcomeDefaults")} value={projectDefaults.length ? t("applications.pack.welcomeDefaultsValue", { defaults: projectDefaults.join(", ") }) : t("applications.pack.welcomeDefaultsNone")} />
                {recommendedExtensions.length ? <DetailRow label={t("applications.pack.optionalAdditions")} value={t("applications.pack.optionalAdditionsValue")} /> : null}
              </dl>
            </DetailSection>
            <DetailSection title={t("applications.pack.whatsIncluded")}>
              <div className="flex flex-col gap-2">
                <ApplicationPackDisclosure count={included.length} label={t("applications.shared.included")} open>
                  {included.map((component) => <ApplicationPackComponentRow component={component} key={component.package_id} />)}
                </ApplicationPackDisclosure>
                {recommendedComponents.length || recommendedExtensions.length ? (
                  <ApplicationPackDisclosure count={recommendedComponents.length + recommendedExtensions.length} label={t("applications.pack.recommended")}>
                    {recommendedComponents.map((component) => (
                      <ApplicationPackComponentRow
                        component={component}
                        key={component.package_id}
                        selection={<OcSwitch checked={selectedRecommended.includes(component.package_id)} disabled={Boolean(busy) || !component.available} label={t("applications.pack.include", { name: component.name })} onCheckedChange={(checked) => onRecommendedChange(component.package_id, checked)} />}
                      />
                    ))}
                    {recommendedExtensions.map((extension) => <ApplicationPackExtensionRow extension={extension} extensionRecord={extensionById.get(extension.extension_id)} key={extension.extension_id} />)}
                  </ApplicationPackDisclosure>
                ) : null}
              </div>
            </DetailSection>
            <DetailSection title={t("applications.pack.permissions")}>
              <dl>
                {included.map((component) => (
                  <DetailRow key={component.package_id} label={applicationPackPermissionLabel(t, component)} value={applicationPackPermissionDetail(t, component)} />
                ))}
                <DetailRow label={t("applications.pack.projectAccess")} value={t("applications.pack.projectAccessValue")} />
              </dl>
            </DetailSection>
            <DetailSection title={t("applications.pack.information")}>
              <dl>
                <DetailRow label={t("applications.shared.version")} value={pack.version} />
                <DetailRow label={t("applications.pack.source")} value={t("applications.pack.sourceValue")} />
              </dl>
            </DetailSection>
          </div>
        </div>
      </div>
    </section>
  );
}

function ApplicationPackDisclosure({ children, count, label, open = false }: { children: ReactNode; count: number; label: string; open?: boolean }) {
  return (
    <details className="group/section flex flex-col gap-4 [--sectioned-page-leading-inset:var(--detail-page-inline-inset,0px)]" open={open}>
      <summary className="flex cursor-interaction list-none items-center justify-between gap-3 border-b border-subtle pe-0.5 pb-2 text-default [padding-inline-start:var(--sectioned-page-leading-inset,0.5rem)] marker:hidden [&::-webkit-details-marker]:hidden">
        <span className="flex min-h-7 items-center gap-1.5 text-lg leading-6 font-medium">
          {label}
          <Glyph className="icon-2xs -rotate-90 transition-transform group-open/section:rotate-0 motion-reduce:transition-none" name="chevronDown" size={12} />
          <span className="text-tertiary">{count}</span>
        </span>
      </summary>
      <div className="flex flex-col gap-1 px-[var(--detail-page-inline-inset,0px)]">{children}</div>
    </details>
  );
}

function ApplicationPackComponentRow({ component, selection }: { component: ApplicationPackComponent; selection?: ReactNode }) {
  const t = useTranslate();
  const status = applicationPackComponentStatus(t, component);
  return (
    <div className="flex min-h-14 items-center gap-3 rounded-xl px-2 py-2 hover:bg-token-foreground/3">
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-token-foreground/5 text-token-text-secondary"><Glyph name={applicationPackComponentGlyph(component)} size={17} /></span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium text-token-foreground">{component.name}</span>
        <span className="block text-xs leading-4 text-token-description-foreground">{applicationPackComponentDescription(t, component)}</span>
      </span>
      {selection ?? <OcStatus label={status.label} tone={status.tone} />}
    </div>
  );
}

function ApplicationPackExtensionRow({ extension, extensionRecord }: { extension: ApplicationPackExtension; extensionRecord?: ClientExtensionRecord }) {
  const t = useTranslate();
  const installed = extensionRecord?.installed === true;
  const configured = extensionRecord?.configured === true;
  return (
    <div className="flex min-h-14 items-center gap-3 rounded-xl px-2 py-2 hover:bg-token-foreground/3">
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-token-foreground/5 text-token-text-secondary"><Glyph name={extensionRecord?.manifest.glyph ?? "plugins"} size={17} /></span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium text-token-foreground">{extensionRecord?.manifest.name ?? t("applications.pack.clientExtension")}</span>
        <span className="block text-xs leading-4 text-token-description-foreground">{extension.reason}</span>
      </span>
      <span className="flex shrink-0 flex-wrap justify-end gap-1">
        <OcStatus label={installed ? t("applications.shared.installed") : t("applications.pack.availableInExtensions")} tone={installed ? "success" : "neutral"} />
        {installed && !configured ? <OcStatus label={t("applications.shared.needsSetup")} tone="warning" /> : null}
      </span>
    </div>
  );
}

function ApplicationPackLogo({ large = false }: { large?: boolean }) {
  return (
    <span className={cx(
      "flex shrink-0 items-center justify-center overflow-hidden border border-default text-secondary",
      large ? "size-[60px] rounded-2xl bg-transparent" : "size-10 rounded-lg bg-transparent",
    )}>
      <Glyph name="layers" size={large ? 28 : 24} />
    </span>
  );
}

function ApplicationPackFactBadges({ clientSetup, clientSetupError, compact = false, pack, setupStatus }: { clientSetup: OctopusClientSetupState | null; clientSetupError: string; compact?: boolean; pack: ApplicationPackRecord; setupStatus?: ClientExtensionActionStatus }) {
  const t = useTranslate();
  return (
    <span className={cx("flex min-w-0 flex-wrap items-center gap-1", compact && "mt-1")}>
      {applicationPackFacts(t, pack, setupStatus, clientSetup, clientSetupError).map((fact) => <OcStatus key={fact.label} label={fact.label} tone={fact.tone} />)}
    </span>
  );
}

type ApplicationConnectionActions = {
  summary: ApplicationConnectionSummary;
  connectAvailable: boolean;
  disconnecting: boolean;
  onConnect: (mode: ApplicationConnectMode) => void;
  onDisconnect: () => void;
  onCheck: () => void;
};

function ManageApplicationsList({ accessProfile, applicationRefs, applications, connectionFor, highlightedId, installLocked, lifecycleFor, onInstall, onOpen, onRemove, setupStatusByInterface }: {
  accessProfile: OctopusClientAccessProfile;
  applicationRefs: RefObject<Map<string, HTMLElement>>;
  applications: ApplicationRecord[];
  connectionFor: (application: ApplicationRecord) => ApplicationConnectionActions;
  highlightedId: string;
  installLocked: boolean;
  lifecycleFor: (application: ApplicationRecord) => ApplicationLifecycleOperation | undefined;
  onInstall: (application: ApplicationRecord) => void;
  onOpen: (id: string) => void;
  onRemove: (application: ApplicationRecord) => void;
  setupStatusByInterface: Map<string, ClientExtensionActionStatus>;
}) {
  return (
    <div className="flex flex-col overflow-hidden rounded-lg border border-default">
      {applications.map((application, index) => (
        <Fragment key={application.id}>
          <ApplicationCard
            accessProfile={accessProfile}
            application={application}
            connection={connectionFor(application)}
            highlighted={highlightedId === application.id}
            installLocked={installLocked}
            lifecycle={lifecycleFor(application)}
            onInstall={() => onInstall(application)}
            onOpen={onOpen}
            onRemove={() => onRemove(application)}
            setupStatus={applicationSetupStatus(application, setupStatusByInterface)}
            view="manage"
            setRef={(node) => {
              if (node) applicationRefs.current?.set(application.id, node);
              else applicationRefs.current?.delete(application.id);
            }}
          />
          {index < applications.length - 1 ? <div className="mx-2.5 h-px bg-border" /> : null}
        </Fragment>
      ))}
    </div>
  );
}

function ApplicationCard({
  accessProfile,
  application,
  connection,
  highlighted,
  installLocked,
  lifecycle,
  onInstall,
  onOpen,
  onRemove,
  setupStatus,
  setRef,
  view = "browse",
}: {
  accessProfile: OctopusClientAccessProfile;
  application: ApplicationRecord;
  connection: ApplicationConnectionActions;
  highlighted: boolean;
  installLocked: boolean;
  lifecycle?: ApplicationLifecycleOperation;
  onInstall: () => void;
  onOpen: (id: string) => void;
  onRemove: () => void;
  setupStatus?: ClientExtensionActionStatus;
  setRef?: (node: HTMLDivElement | null) => void;
  view?: ApplicationCatalogView;
}) {
  const t = useTranslate();
  const descriptionId = useId();
  const attention = applicationAttention(t, application, connection.summary, setupStatus);
  const status = attention?.label || (application.installed && connection.summary.status === "none"
    ? application.requires_connection ? t("applications.shared.connectionRequired") : t("applications.shared.installed")
    : "");
  return (
    <div
      className={cx(
        "group flex min-w-0 flex-wrap items-center gap-1 rounded-2xl p-1 select-none hover:bg-text/5",
        view === "manage" && "rounded-none px-2",
        highlighted && "bg-text/5",
      )}
      data-search-result-active={highlighted || undefined}
      ref={setRef}
    >
      <button
        aria-describedby={descriptionId}
        aria-label={application.name}
        className="flex min-w-0 flex-1 cursor-interaction items-center gap-3 rounded-xl p-2 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-application-open
        onClick={() => onOpen(application.id)}
        type="button"
      >
        <span aria-hidden="true" className="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-default bg-transparent">
          <ApplicationLogo application={application} className="size-full" logoSize={24} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate font-medium text-default">{application.name}</span>
          <span className="flex min-w-0 flex-col gap-0.5" id={descriptionId}>
            <span className="line-clamp-1 text-sm leading-5 text-text-description">{application.description}</span>
            {status ? <span className={cx("text-xs", attention?.tone === "danger" ? "text-danger" : "text-secondary")}>{status}</span> : null}
          </span>
        </span>
      </button>
      <div className="flex max-w-full flex-wrap items-center gap-1 pe-1">
        <ApplicationCardActions accessProfile={accessProfile} application={application} connection={connection} installLocked={installLocked} lifecycle={lifecycle} onInstall={onInstall} onOpen={() => onOpen(application.id)} onRemove={onRemove} />
      </div>
    </div>
  );
}

function ApplicationCardActions({ accessProfile, application, connection, installLocked, lifecycle, onInstall, onOpen, onRemove }: {
  accessProfile: OctopusClientAccessProfile;
  application: ApplicationRecord;
  connection: ApplicationConnectionActions;
  installLocked: boolean;
  lifecycle?: ApplicationLifecycleOperation;
  onInstall: () => void;
  onOpen: () => void;
  onRemove: () => void;
}) {
  const t = useTranslate();
  const repairable = Boolean(applicationRepairExpectation(application));
  if (lifecycle && lifecycleBusy(lifecycle)) return <ApplicationLifecycleButton operation={lifecycle} variant="ghost" />;
  if (!application.installed) return (
    <OcButton
      aria-label={t(repairable ? "applications.shared.repairNamed" : "applications.shared.installNamed", { name: application.name })}
      disabled={accessProfile !== "live" || installLocked || !repairable && Boolean(application.install_block_reason)}
      onClick={onInstall}
      size="sm"
      title={accessProfile !== "live"
        ? t(repairable ? "applications.detail.repairHelper" : "applications.detail.installHelper")
        : installLocked
          ? t("applications.shared.installLocked")
          : lifecycle?.phase === "failed"
            ? lifecycle.error
            : repairable ? t("applications.detail.repairPackageTitle") : application.install_block_reason || t("applications.detail.install")}
      variant="outline"
    >
      {lifecycle?.phase === "failed" ? t(repairable ? "applications.shared.retryRepair" : "applications.shared.retryInstall") : repairable ? t("applications.shared.repair") : t("applications.shared.install")}
    </OcButton>
  );
  return (
    <>
      {application.valid ? <ApplicationConnectionControl {...connection} name={application.name} placement="card" /> : null}
      <ApplicationMoreActions accessProfile={accessProfile} application={application} onManage={onOpen} onRemove={onRemove} />
    </>
  );
}

function ApplicationMoreActions({ accessProfile, application, onManage, onRemove }: {
  accessProfile: OctopusClientAccessProfile;
  application: ApplicationRecord;
  onManage?: () => void;
  onRemove: () => void;
}) {
  const t = useTranslate();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const blocked = accessProfile !== "live" ? t("applications.shared.removeProfile") : application.removal_block_reason;
  return (
    <>
      <OcIconButton
        buttonRef={triggerRef}
        glyph="more"
        label={t("applications.shared.moreActions", { name: application.name })}
        onClick={(event) => {
          event.stopPropagation();
          setOpen(true);
        }}
        size="sm"
        variant="ghost"
      />
      <OcDropdown align="end" anchorRef={triggerRef} contentWidth="menu" onOpenChange={setOpen} open={open}>
        {onManage ? (
          <>
            <OcMenuItem
              label={t("applications.shared.manage")}
              leadingIcon="settings"
              onClick={() => {
                setOpen(false);
                onManage();
              }}
              role="menuitem"
            />
            <div aria-orientation="horizontal" className="mx-1 my-1 h-px bg-token-border" role="separator" />
          </>
        ) : null}
        <OcMenuItem
          description={blocked || undefined}
          descriptionAllowWrap
          disabled={Boolean(blocked) || !application.removal_allowed}
          label={t("applications.shared.removeNamed", { name: application.name })}
          leadingIcon="trash"
          onClick={() => {
            setOpen(false);
            onRemove();
          }}
          role="menuitem"
          tone="danger"
        />
      </OcDropdown>
    </>
  );
}

function ApplicationDetail({
  accessProfile,
  application,
  availabilitySavingEeId,
  configurationSaving,
  connection,
  installLocked,
  lifecycle,
  onAvailabilityChange,
  onBack,
  onInstall,
  onOpenRun,
  onRemove,
  onSaveConfiguration,
  onUseApplication,
  projects,
  rootEeId,
  runs,
  setupStatus,
  taskTargets,
}: {
  accessProfile: OctopusClientAccessProfile;
  application: ApplicationRecord;
  availabilitySavingEeId: string;
  configurationSaving: boolean;
  connection: ApplicationConnectionActions;
  installLocked: boolean;
  lifecycle?: ApplicationLifecycleOperation;
  onAvailabilityChange: (state: ApplicationProjectState, next: ApplicationAvailabilityChange) => void;
  onBack: () => void;
  onInstall: () => void;
  onOpenRun?: (runId: string, role: "home" | "task") => void;
  onRemove: () => void;
  onSaveConfiguration: (interfaceId: string, updates: Record<string, string>, clears: string[]) => void;
  onUseApplication?: (applicationId: string, agentId: string) => void;
  projects: ApplicationProject[];
  rootEeId: string;
  runs: readonly ApplicationTaskRun[];
  setupStatus?: ClientExtensionActionStatus;
  taskTargets?: ApplicationTaskTargets;
}) {
  const t = useTranslate();
  const summary = connection.summary;
  const partiallyConnectedRunCount = application.partially_connected_run_ids?.length ?? 0;
  const busy = lifecycle && lifecycle.phase !== "failed";
  const repairable = Boolean(applicationRepairExpectation(application));
  const usable = application.installed && application.valid;
  const environmentFields = (application.configuration?.fields ?? []).filter((field) => field.authored === false);
  const help = application.connection?.help ?? null;
  const reducedMotion = useReducedMotion();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const hasTaskUse = application.receives_events || application.has_task_tools || application.category === "artifact";
  const useUnavailableReason = !usable
    ? application.installed
      ? t("applications.detail.unavailableReasonRepair")
      : application.requires_connection ? t("applications.detail.unavailableReasonInstallConnect") : t("applications.detail.unavailableReasonInstall")
    : summary.status === "checking"
      ? t("applications.detail.checkingConnection")
      : summary.status === "connected" || (summary.status === "none" && !application.requires_connection)
        ? ""
        : t("applications.detail.unavailableReasonConnect");
  useEffect(() => { headingRef.current?.focus({ preventScroll: true }); }, []);
  return (
    <section className="flex h-full min-h-0 flex-col text-base select-none">
      <header className="surface-titlebar-spacer draggable flex h-toolbar shrink-0 items-center justify-between gap-2 px-panel">
        <CatalogToolbarBreadcrumb ancestors={[{ id: "applications", label: t("applications.catalog.title"), onClick: onBack }]} current={application.name} />
      </header>
      <div className="plugins-surface-scroll vertical-scroll-fade-mask relative min-h-0 w-full flex-1 overflow-x-hidden overflow-y-auto [--edge-fade-distance:1rem] [scrollbar-gutter:stable]">
        <div className="mx-auto flex min-h-full w-full max-w-[var(--thread-content-max-width)] flex-col px-toolbar pt-panel pb-panel">
          <div className="@container mx-auto flex w-full max-w-[var(--thread-content-max-width)] flex-col gap-[var(--detail-page-section-gap)] [--detail-page-inline-inset:var(--padding-row-x)] [--detail-page-section-gap:calc(var(--spacing)*6)]">
            <header className="flex flex-col gap-4 px-[var(--detail-page-inline-inset,0px)]">
              <ApplicationLogo application={application} className="size-[60px] overflow-hidden rounded-2xl border border-default bg-transparent" logoSize={28} />
              <div className="flex min-w-0 flex-wrap items-start justify-between gap-4">
                <div className="flex min-w-0 flex-1 basis-64 flex-col gap-1.5">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <h1 className="heading-base min-w-0 break-words text-default outline-none electron:heading-lg" ref={headingRef} tabIndex={-1}>{application.name}</h1>
                    <ApplicationFactBadges application={application} setupStatus={setupStatus} summary={summary} />
                  </div>
                  <p className="text-base text-secondary">{application.description}</p>
                </div>
                <div className="flex max-w-full shrink-0 items-center gap-2">
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    {application.installed && !busy ? <ApplicationMoreActions accessProfile={accessProfile} application={application} onRemove={onRemove} /> : null}
                    <OcAnimatedActionSlot>
                      {busy && lifecycle ? <ApplicationLifecycleButton operation={lifecycle} variant="primary" /> : application.installed ? usable ? (
                        <ApplicationConnectionControl
                          connectAvailable={connection.connectAvailable}
                          disconnecting={connection.disconnecting}
                          name={application.name}
                          onCheck={connection.onCheck}
                          onConnect={connection.onConnect}
                          onDisconnect={connection.onDisconnect}
                          placement="detail"
                          summary={summary}
                        />
                      ) : null : (
                        <OcButton
                          disabled={accessProfile !== "live" || installLocked || !repairable && Boolean(application.install_block_reason)}
                          leadingIcon={repairable ? "refresh" : "plus"}
                          onClick={onInstall}
                          size="sm"
                          title={accessProfile !== "live"
                            ? t(repairable ? "applications.detail.repairHelper" : "applications.detail.installHelper")
                            : installLocked ? t("applications.shared.installLocked") : repairable ? t("applications.detail.repairPackageTitle") : application.install_block_reason || t("applications.detail.install")}
                          variant="primary"
                        >
                          {lifecycle?.phase === "failed" ? t(repairable ? "applications.shared.retryRepair" : "applications.shared.retryInstall") : repairable ? t("applications.detail.repair") : t("applications.detail.install")}
                        </OcButton>
                      )}
                    </OcAnimatedActionSlot>
                  </div>
                </div>
              </div>
            </header>
            {lifecycle?.phase === "failed" ? (
              <div className="mx-[var(--detail-page-inline-inset,0px)] rounded-xl border border-token-error-foreground/25 bg-token-error-background px-4 py-3 text-sm text-token-error-foreground" role="alert">
                <div className="font-medium">{lifecycle.operation === "install" ? t("applications.detail.installFailed") : lifecycle.operation === "repair" ? t("applications.detail.repairFailed") : t("applications.detail.removalFailed")}</div>
                <div className="mt-1 whitespace-pre-wrap text-xs opacity-90">{lifecycle.error}</div>
              </div>
            ) : null}
            {usable && summary.status !== "none" ? (
              <DetailSection title={t("applications.detail.accountSection")}>
                <OcCard>
                  <OcFieldRow
                    className="flex-wrap gap-2"
                    control={<ConnectionStatusValue summary={summary} />}
                    description={summary.account?.detail}
                    label={summary.account?.label ?? t("applications.detail.account")}
                    leading={<ApplicationLogo application={application} className="size-8 overflow-hidden rounded-lg border border-default bg-transparent" logoSize={16} />}
                  />
                  {summary.message && summary.status !== "connected" ? (
                    <p className="px-4 py-2 text-sm text-secondary">{summary.message}</p>
                  ) : null}
                  {summary.fields.length ? (
                    <details>
                      <summary className="cursor-interaction px-4 py-3 text-sm font-medium text-default">{t("applications.detail.connectionSettings")}</summary>
                      <div className="divide-y divide-token-border border-t border-default">
                        {summary.fields.map((field) => (
                          <OcFieldRow
                            control={field.private_saved && (summary.fieldInterfaces.includes(field.interface_id)
                              || (application.connection?.browser_sign_in && field.kind !== "secret")) ? (
                              <OcButton disabled={configurationSaving || connection.disconnecting} onClick={() => onSaveConfiguration(field.interface_id, {}, [field.name])} size="sm" variant="ghost">{t("applications.shared.clear")}</OcButton>
                            ) : null}
                            description={[configurationFieldStatus(t, field), field.help].filter(Boolean).join(" · ")}
                            key={configurationFieldKey(field)}
                            label={field.label}
                          />
                        ))}
                      </div>
                    </details>
                  ) : null}
                </OcCard>
              </DetailSection>
            ) : null}
            {hasTaskUse ? (
              <DetailSection title={application.receives_events ? t("applications.detail.messagesAndTasks") : t("applications.detail.useInTasks")}>
                <ApplicationTaskUse application={application} onOpenRun={onOpenRun} onUseApplication={onUseApplication} projects={projects} rootEeId={rootEeId} runs={runs} targets={taskTargets} unavailableReason={useUnavailableReason} />
              </DetailSection>
            ) : null}
            <AnimatePresence initial={false}>
              {usable ? (
                <motion.div
                  animate={{ height: "auto", opacity: 1, transitionEnd: { overflow: "visible" } }}
                  className="-mt-[var(--detail-page-section-gap)]"
                  exit={{ height: 0, opacity: 0, overflow: "hidden" }}
                  initial={{ height: 0, opacity: 0, overflow: "hidden" }}
                  key="installed-sections"
                  transition={reducedMotion ? { duration: 0 } : INSTALLED_SECTIONS_TRANSITION}
                >
                  <div className="flex flex-col gap-[var(--detail-page-section-gap)] pt-[var(--detail-page-section-gap)]">
                    <DetailSection title={t("applications.detail.projectAvailability")}>
                      <ApplicationAvailabilityList
                        application={application}
                        onChange={onAvailabilityChange}
                        projects={projects}
                        readOnly={accessProfile === "watch"}
                        rootEeId={rootEeId}
                        savingEeId={availabilitySavingEeId}
                      />
                    </DetailSection>
                    {environmentFields.length ? (
                      <DetailSection title={t("applications.detail.environment")}>
                        <OcCard>
                          {environmentFields.map((field) => (
                            <EnvironmentFieldRow
                              field={field}
                              key={configurationFieldKey(field)}
                              onSave={(updates, clears) => onSaveConfiguration(field.interface_id, updates, clears)}
                              saving={configurationSaving}
                            />
                          ))}
                        </OcCard>
                        <p className="px-2 pt-2 text-xs leading-4 text-secondary">{t("applications.detail.environmentDetail")}</p>
                      </DetailSection>
                    ) : null}
                  </div>
                </motion.div>
              ) : null}
            </AnimatePresence>
            {application.connection?.disclosure.length || help ? (
              <DetailSection title={t("applications.detail.accessSection")}>
                <div className="flex flex-col gap-2 text-sm leading-5 text-secondary select-text">
                  {(application.connection?.disclosure ?? []).map((paragraph) => <p key={paragraph}>{paragraph}</p>)}
                  {help ? <p><a className="cursor-interaction underline underline-offset-2 hover:text-default" href={help.url} rel="noreferrer" target="_blank">{help.label}</a></p> : null}
                </div>
              </DetailSection>
            ) : null}
            <details className="mx-[var(--detail-page-inline-inset)] rounded-xl border border-default px-3 text-sm" open={application.valid ? undefined : true}>
              <summary className="cursor-interaction py-3 font-medium text-default">{t("applications.detail.packageDetails")}</summary>
              <div className="flex flex-col gap-4 pb-3">
                <dl>
                  {application.developer ? <DetailRow label={t("applications.detail.developer")} value={application.developer} /> : null}
                  <DetailRow label={t("applications.detail.category")} value={categoryTitle(t, catalogApplicationCategory(application))} />
                  {application.version ? <DetailRow label={t("applications.shared.version")} value={application.version} /> : null}
                  {application.installed && !hasTaskUse ? (
                    <DetailRow label={t("applications.detail.tasks")} value={partiallyConnectedRunCount
                      ? t(partiallyConnectedRunCount === 1 ? "applications.detail.tasksIncomplete_one" : "applications.detail.tasksIncomplete_other", { count: partiallyConnectedRunCount })
                      : application.connected_run_ids.length
                        ? t(application.connected_run_ids.length === 1 ? "applications.detail.tasksUsed_one" : "applications.detail.tasksUsed_other", { count: application.connected_run_ids.length })
                        : t("applications.detail.tasksNone")} />
                  ) : null}
                  {setupStatus && application.installed ? <DetailRow label={t("applications.shared.providerSetup")} value={setupStatus.message} /> : null}
                  {!application.valid && (application.installed || application.materialized || application.partially_materialized) ? (
                    <DetailRow label={t("applications.detail.installation")} value={application.missing_interface_ids.length
                      ? t("applications.detail.missingInterfaces", { interfaces: application.missing_interface_ids.join(", ") })
                      : application.receipt_state && application.receipt_state !== "valid"
                        ? t("applications.detail.receiptMismatch")
                        : t("applications.detail.manifestRejected")} />
                  ) : null}
                  {application.installed && application.removal_block_reason ? <DetailRow label={t("applications.detail.removal")} value={application.removal_block_reason} /> : null}
                  {application.source_kind === "local" ? null : <DetailRow label={t("applications.detail.package")} value={t("applications.detail.packageUnavailable")} />}
                </dl>
                <div className="border-t border-default pt-2">
                  {application.interfaces.map((interfaceId) => (
                    <IncludedItem description={t("applications.detail.interfaceDescription")} glyph="interfaces" key={interfaceId} title={interfaceId} />
                  ))}
                  {application.artifact_bindings.map((binding) => (
                    <IncludedItem description={t("applications.detail.artifactDescription")} glyph="artifact" key={binding.artifact_id} title={binding.label?.trim() || binding.artifact_id} />
                  ))}
                </div>
              </div>
            </details>
          </div>
        </div>
      </div>
    </section>
  );
}

function ConnectionStatusValue({ summary }: { summary: ApplicationConnectionSummary }) {
  const t = useTranslate();
  const label = summary.status === "checking"
    ? t("applications.shared.connectionChecking")
    : summary.status === "connected"
      ? t("applications.shared.connectionConnected")
      : summary.status === "expired"
        ? t("applications.shared.connectionReconnect")
        : summary.status === "error"
          ? t("applications.shared.connectionIssue")
          : t("applications.shared.connectionNotConnected");
  return (
    <OcStatus
      label={label}
      tone={summary.status === "connected" ? "success" : summary.status === "expired" ? "warning" : summary.status === "error" ? "danger" : "neutral"}
    />
  );
}

function EnvironmentFieldRow({ field, onSave, saving }: {
  field: ApplicationConfigurationField;
  onSave: (updates: Record<string, string>, clears: string[]) => void;
  saving: boolean;
}) {
  const t = useTranslate();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  function close() {
    setEditing(false);
    setValue("");
  }
  const status = configurationFieldStatus(t, field);
  return (
    <OcFieldRow
      control={editing ? (
        <form className="flex min-w-0 items-center gap-1" onSubmit={(event) => {
          event.preventDefault();
          if (!value) return;
          onSave({ [field.name]: value }, []);
          close();
        }}>
          <input
            aria-label={field.label}
            autoComplete="off"
            autoFocus
            className="h-7 w-48 min-w-0 rounded-md border border-primary-outline bg-primary-soft px-2 text-sm text-default outline-none placeholder:text-tertiary focus:border-ring"
            onChange={(event) => setValue(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.stopPropagation();
                close();
              }
            }}
            placeholder={field.private_saved ? t("applications.shared.newValue") : t("applications.shared.value")}
            spellCheck={false}
            type={field.kind === "secret" ? "password" : field.kind === "url" ? "url" : "text"}
            value={value}
          />
          <OcButton disabled={!value || saving} size="sm" type="submit" variant="secondary">{t("applications.shared.save")}</OcButton>
          <OcButton onClick={close} size="sm" variant="ghost">{t("applications.shared.cancel")}</OcButton>
        </form>
      ) : (
        <>
          {field.private_saved ? <OcButton disabled={saving} onClick={() => onSave({}, [field.name])} size="sm" variant="ghost">{t("applications.shared.clear")}</OcButton> : null}
          {field.source === "conflict" ? null : <OcButton disabled={saving} onClick={() => setEditing(true)} size="sm" variant="ghost">{field.private_saved ? t("applications.shared.change") : t("applications.shared.set")}</OcButton>}
        </>
      )}
      description={field.label === field.name ? status : `${field.name} · ${status}`}
      label={field.label}
    />
  );
}

function ApplicationRemovalDialog({ application, lifecycle, onCancel, onConfirm }: {
  application: ApplicationRecord | null;
  lifecycle?: ApplicationLifecycleOperation;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = useTranslate();
  const busy = lifecycle && lifecycle.phase !== "failed";
  return (
    <SetupDialogShell ariaLabel={application ? t("applications.shared.removeNamed", { name: application.name }) : t("applications.remove.aria")} busy={Boolean(busy)} onClose={onCancel} open={Boolean(application)} panelClassName="max-w-md">
      {application ? (
        <>
          <div className="px-6 pt-8 pb-6">
            <h2 className="heading-base text-token-foreground electron:heading-lg">{t("applications.remove.title", { name: application.name })}</h2>
            <p className="mt-2 text-sm leading-5 text-token-text-secondary">{t("applications.remove.description")}</p>
            {application.removal_block_reason ? <div className="mt-4 rounded-xl border border-token-charts-orange/25 bg-token-charts-orange/10 px-3 py-2 text-sm text-token-charts-orange">{application.removal_block_reason}</div> : null}
          </div>
          <footer className="flex min-h-[76px] shrink-0 items-center justify-end gap-2 border-t border-token-border/40 px-6 py-4">
            <OcButton disabled={Boolean(busy)} onClick={onCancel} variant="ghost">{t("applications.shared.cancel")}</OcButton>
            <OcButton busy={Boolean(busy)} disabled={!application.removal_allowed} onClick={onConfirm} tone="danger" variant="secondary">{busy ? t("applications.shared.lifecycleRemoving") : t("applications.shared.remove")}</OcButton>
          </footer>
        </>
      ) : null}
    </SetupDialogShell>
  );
}

function ApplicationLifecycleButton({ operation, variant }: {
  operation: Pick<ApplicationLifecycleOperation, "operation" | "percent" | "phase">;
  variant: "ghost" | "primary";
}) {
  const t = useTranslate();
  const label = operation.operation === "remove" ? t("applications.shared.lifecycleRemoving") : operation.phase === "complete" ? t("applications.shared.lifecycleLoading") : operation.operation === "install" ? t("applications.shared.lifecycleInstalling") : t("applications.shared.lifecycleRepairing");
  const progress = Math.max(0, Math.min(100, operation.percent));
  return (
    <OcButton busy className="shrink-0" size="sm" variant={variant}>
      {operation.operation === "remove" ? label : <OcInlineProgress label={label} progressLabel={t("applications.shared.lifecycleProgress", { label, percent: Math.round(progress) })} value={progress} />}
    </OcButton>
  );
}

function lifecycleBusy(operation: { phase: ApplicationLifecycleOperation["phase"] } | undefined): boolean {
  return Boolean(operation && operation.phase !== "failed");
}

function presentApplications(
  applications: ApplicationRecord[],
  operations: Record<string, ApplicationLifecycleOperation>,
  packOperations: Record<string, ApplicationPackLifecycleOperation>,
): ApplicationRecord[] {
  const presented = new Map<string, ApplicationRecord>();
  for (const operation of Object.values(packOperations)) {
    if (!lifecycleBusy(operation)) continue;
    for (const application of operation.presentation.applications) presented.set(application.id, application);
  }
  for (const [applicationId, operation] of Object.entries(operations)) {
    if (lifecycleBusy(operation)) presented.set(applicationId, operation.presentation);
  }
  return presented.size ? applications.map((application) => presented.get(application.id) ?? application) : applications;
}

function withoutSettledOperations<T extends { phase: ApplicationLifecycleOperation["phase"] }>(
  operations: Record<string, T>,
  settled: (operation: T) => boolean,
): Record<string, T> {
  const remaining = Object.entries(operations).filter(([, operation]) => operation.phase !== "complete" || !settled(operation));
  return remaining.length === Object.keys(operations).length ? operations : Object.fromEntries(remaining);
}

function announceDisconnectResult(t: Translate, name: string, state: OctopusApplicationConnectionState) {
  const manage = state.manage;
  const options = manage ? { action: { label: manage.label, onSelect: () => { window.open(manage.url, "_blank", "noopener,noreferrer"); } } } : undefined;
  const duration = manage ? 10 : undefined;
  if (state.state === "error") appToast.danger(state.message || t("applications.shared.disconnectCouldNot", { name }), duration, options);
  else if (state.state === "expired") appToast.info(state.message || t("applications.shared.disconnectNeedsReconnect", { name }), duration, options);
  else if (state.state === "connected") appToast.info(state.message || t("applications.shared.disconnectStillConnected", { name }), duration, options);
  else if (manage) appToast.info(state.message || t("applications.shared.disconnectDone", { name }), duration, options);
  else appToast.success(state.message || t("applications.shared.disconnectDone", { name }));
}

function applicationRepairExpectation(application: ApplicationRecord): {
  sourceDigest: string;
  installedDigest: string;
  receiptState: "missing" | "stale";
  receiptDigest: string | null;
} | null {
  if (
    application.installed
    || !application.source_available
    || !application.materialized
    || application.partially_materialized
    || !application.package_id
    || !SHA256_DIGEST.test(application.source_digest)
    || !SHA256_DIGEST.test(application.installed_digest)
    || !["missing", "stale"].includes(application.receipt_state)
  ) return null;
  if (application.receipt_state === "missing") {
    if (application.receipt_digest) return null;
    return {
      sourceDigest: application.source_digest,
      installedDigest: application.installed_digest,
      receiptState: "missing",
      receiptDigest: null,
    };
  }
  if (!SHA256_DIGEST.test(application.receipt_digest)) return null;
  return {
    sourceDigest: application.source_digest,
    installedDigest: application.installed_digest,
    receiptState: "stale",
    receiptDigest: application.receipt_digest,
  };
}

function DetailSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="group/section flex flex-col gap-4 [--sectioned-page-leading-inset:var(--detail-page-inline-inset,0px)]">
      <div className="flex items-center justify-between gap-3 border-b border-subtle pe-0.5 pb-2 text-default [padding-inline-start:var(--sectioned-page-leading-inset,0.5rem)]">
        <h2 className="flex min-h-7 items-center gap-1.5 text-lg leading-6 font-medium">{title}</h2>
      </div>
      <div className="flex flex-col gap-1 px-[var(--detail-page-inline-inset,0px)]">{children}</div>
    </section>
  );
}

function DetailRow({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="grid min-h-[var(--height-token-row)] grid-cols-1 items-start gap-x-3 gap-y-0.5 py-row-y text-base leading-5 [@container_(min-width:24rem)]:grid-cols-[var(--detail-property-label-width,120px)_minmax(0,1fr)] [@container_(min-width:24rem)]:items-center">
      <dt className="flex min-w-0 items-center gap-2 text-text-description [overflow-wrap:anywhere]">{label}</dt>
      <dd className="m-0 flex min-w-0 items-center text-default select-text [overflow-wrap:anywhere]">{value}</dd>
    </div>
  );
}

function IncludedItem({ description, glyph, title }: { description: string; glyph: GlyphName; title: string }) {
  return (
    <div className="flex min-h-[var(--height-token-row)] w-full min-w-0 flex-col justify-center gap-2.5 rounded-[var(--radius-token-row)] px-[var(--padding-row-x)] py-[var(--padding-row-y)]">
      <div className="flex items-center gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-surface-secondary text-secondary">
          <Glyph name={glyph} size={16} />
        </span>
        <div className="flex min-w-0 flex-1 flex-col justify-center gap-0.5">
          <div className="truncate text-default">{title}</div>
          <div className="line-clamp-3 text-sm leading-relaxed text-secondary">{description}</div>
        </div>
      </div>
    </div>
  );
}

function ApplicationFactBadges({ application, setupStatus, summary }: { application: ApplicationRecord; setupStatus?: ClientExtensionActionStatus; summary: ApplicationConnectionSummary }) {
  const t = useTranslate();
  const attention = applicationAttention(t, application, summary, setupStatus);
  return attention ? <OcStatus label={attention.label} tone={attention.tone} /> : null;
}

function applicationAttention(
  t: Translate,
  application: ApplicationRecord,
  summary: ApplicationConnectionSummary,
  setupStatus?: ClientExtensionActionStatus,
): { label: string; tone: "neutral" | "warning" | "danger" } | null {
  const materializationIncomplete = !application.installed && (
    application.materialized
    || application.partially_materialized
    || application.receipt_state === "stale"
  );
  if (materializationIncomplete || (application.installed && !application.valid)) return { label: t("applications.shared.needsRepair"), tone: "danger" };
  if (!application.installed) return application.source_available ? null : { label: t("applications.shared.unavailable"), tone: "danger" };
  if (application.partially_connected_run_ids?.length) return { label: t("applications.shared.connectionIncomplete"), tone: "danger" };
  if (setupStatus?.state === "unavailable") return { label: t("applications.shared.setupUnavailable"), tone: "danger" };
  if (setupStatus?.state === "repair_available" || setupStatus?.state === "sign_in_required") return { label: t("applications.shared.signInRequired"), tone: "warning" };
  if (setupStatus?.state === "waiting_for_interface") return { label: t("applications.shared.finishingSetup"), tone: "neutral" };
  if (summary.status === "none" && application.configuration?.status === "issue") return { label: t("applications.shared.checkSettings"), tone: "danger" };
  if (summary.status === "none" && application.configuration?.status === "required") return { label: t("applications.shared.needsSetup"), tone: "warning" };
  if (summary.status !== "not_connected" && !application.project_states.some((state) => state.policy_allowed)) return { label: t("applications.shared.notEnabled"), tone: "neutral" };
  return null;
}

function configurationFieldStatus(t: Translate, field: ApplicationConfigurationField): string {
  if (field.source === "conflict") return t("applications.shared.savedConflict");
  if (field.private_saved) return t("applications.shared.saved");
  if (field.source === "environment") return t("applications.shared.setInEnvironment");
  if (field.source === "unknown") return t("applications.shared.notChecked");
  return field.required ? t("applications.shared.notSet") : t("applications.shared.optional");
}

function applicationSetupStatus(
  application: ApplicationRecord,
  byInterface: Map<string, ClientExtensionActionStatus>,
): ClientExtensionActionStatus | undefined {
  for (const interfaceId of application.interfaces) {
    const status = byInterface.get(interfaceId);
    if (status) return status;
  }
  return byInterface.get(application.id);
}

function SurfaceState({ title, detail = "", compact = false, actionLabel = "", onAction }: { title: string; detail?: string; compact?: boolean; actionLabel?: string; onAction?: () => void }) {
  return (
    <OcEmptyState
      action={actionLabel && onAction ? <OcButton onClick={onAction} size="xs" variant="secondary">{actionLabel}</OcButton> : undefined}
      className={compact ? "flex-1" : "h-full min-h-0"}
      detail={detail || undefined}
      size={compact ? "compact" : "default"}
      title={title}
    />
  );
}

function ApplicationProjectionIssue({ detail }: { detail: string }) {
  const t = useTranslate();
  return (
    <div className="rounded-xl border border-token-error-foreground/25 bg-token-error-background px-4 py-3 text-sm text-token-error-foreground" role="alert">
      <div className="font-medium">{t("applications.shared.noticeTitle")}</div>
      <div className="mt-1 whitespace-pre-wrap text-xs opacity-90">{detail}</div>
    </div>
  );
}

function applicationSearchText(t: Translate, application: ApplicationRecord): string {
  return [
    application.id,
    application.name,
    application.description,
    application.category,
    categoryTitle(t, catalogApplicationCategory(application)),
    application.receives_events ? t("applications.catalog.incomingMessages") : "",
    application.developer,
    ...application.interfaces,
  ].join(" ").toLowerCase();
}

function catalogApplicationCategory(application: ApplicationRecord): ApplicationCatalogCategory {
  return application.receives_events ? "channel" : application.category;
}

function applicationPackKey(packId: string): string {
  return `pack:${packId}`;
}

function applicationPackSearchText(pack: ApplicationPackRecord): string {
  return [
    pack.id,
    pack.name,
    pack.description,
    ...pack.components.flatMap((component) => [component.name, component.reason]),
  ].join(" ").toLowerCase();
}

function applicationPackInventory(pack: ApplicationPackRecord): {
  ready: boolean;
  state: "available" | "partial" | "installed";
  includedCount: number;
  installedCount: number;
} {
  const included = pack.components.filter((component) => component.selection === "included");
  const installedCount = included.filter((component) => component.installed && component.receipt_state === "valid").length;
  const ready = included.length > 0
    && pack.required_components_materialized
    && installedCount === included.length;
  const partial = !ready && (
    installedCount > 0
    || included.some((component) => (
      component.materialized
      || component.partially_materialized
      || component.receipt_state === "stale"
      || Boolean(component.error)
    ))
  );
  return {
    ready,
    state: ready ? "installed" : partial ? "partial" : "available",
    includedCount: included.length,
    installedCount,
  };
}

function selectedPackRecommendations(pack: ApplicationPackRecord, selected: string[] | undefined): string[] {
  const recommended = pack.components.filter((component) => component.selection === "recommended");
  const allowed = new Set(recommended.map((component) => component.package_id));
  const source = selected ?? recommended.filter((component) => component.available).map((component) => component.package_id);
  return [...new Set(source.filter((packageId) => allowed.has(packageId)))].sort();
}

function togglePackRecommendation(
  pack: ApplicationPackRecord,
  current: string[] | undefined,
  packageId: string,
  checked: boolean,
): string[] {
  const selected = new Set(selectedPackRecommendations(pack, current));
  if (checked) selected.add(packageId);
  else selected.delete(packageId);
  return selectedPackRecommendations(pack, [...selected]);
}

function applicationPackInstallBlockReason(t: Translate, pack: ApplicationPackRecord, selectedRecommended?: string[]): string {
  const selected = new Set(selectedRecommended ?? selectedPackRecommendations(pack, undefined));
  const components = pack.components.filter((component) => (
    component.selection === "included" || selected.has(component.package_id)
  ));
  if (!components.length) return t("applications.shared.packInstallBlockedEmpty");
  if (components.some((component) => !component.available || !component.source_digest)) {
    return t("applications.shared.packInstallBlockedUnavailable");
  }
  if (components.some((component) => (
    !component.installed
    && (
      component.materialized
      || component.partially_materialized
      || component.receipt_state === "stale"
      || Boolean(component.error)
    )
  ))) {
    return t("applications.shared.packInstallBlockedAttention");
  }
  return "";
}

function applicationPackNeedsApply(pack: ApplicationPackRecord, selectedRecommended?: string[]): boolean {
  const selected = new Set(selectedRecommended ?? selectedPackRecommendations(pack, undefined));
  return pack.components.some((component) => (
    (component.selection === "included" || selected.has(component.package_id))
    && (!component.installed || component.receipt_state !== "valid")
  ));
}

function applicationPackSetupStatus(
  pack: ApplicationPackRecord,
  byInterface: Map<string, ClientExtensionActionStatus>,
): ClientExtensionActionStatus | undefined {
  const home = pack.workspace_setup?.home as { provider_interface_id?: string; provider_interface_ids?: string[] } | undefined;
  const ids = home?.provider_interface_ids?.length ? home.provider_interface_ids : (home?.provider_interface_id ? [home.provider_interface_id] : []);
  for (const id of ids) {
    const status = byInterface.get(id);
    if (status) return status;
  }
  return undefined;
}

function applicationPackFacts(
  t: Translate,
  pack: ApplicationPackRecord,
  setupStatus?: ClientExtensionActionStatus,
  clientSetup?: OctopusClientSetupState | null,
  clientSetupError = "",
): Array<{ label: string; tone: "neutral" | "success" | "warning" | "danger" }> {
  const inventory = applicationPackInventory(pack);
  const setupVerified = applicationPackSetupVerified(pack, clientSetup);
  const currentSetupFailure = setupStatus && setupStatus.state !== "configured";
  const facts: Array<{ label: string; tone: "neutral" | "success" | "warning" | "danger" }> = [
    inventory.state === "installed"
      ? { label: t("applications.shared.installed"), tone: "success" }
      : inventory.state === "partial"
        ? { label: t("applications.shared.partiallyInstalled"), tone: "warning" }
        : { label: t("applications.shared.notInstalled"), tone: "neutral" },
  ];
  if (inventory.ready && clientSetupError) facts.push({ label: t("applications.shared.setupUnknown"), tone: "danger" });
  else if (inventory.ready && setupStatus?.state === "unavailable") facts.push({ label: t("applications.shared.setupUnavailable"), tone: "danger" });
  else if (inventory.ready && (currentSetupFailure || !setupVerified)) facts.push({ label: t("applications.shared.needsSetup"), tone: "warning" });
  else if (inventory.ready) facts.push({ label: t("applications.shared.ready"), tone: "success" });
  return facts;
}

function applicationPackSetupVerified(
  pack: ApplicationPackRecord,
  setup: OctopusClientSetupState | null | undefined,
): boolean {
  return setup?.status === "complete"
    && Boolean(setup.receiptDigest)
    && setup.plan.pack.id === pack.id
    && setup.plan.pack.manifest_digest === pack.manifest_digest
    && setup.plan.provider.required_state === "account_readable";
}

function applicationPackComponentStatus(t: Translate, component: ApplicationPackComponent): { label: string; tone: "neutral" | "success" | "warning" | "danger" } {
  if (component.installed && component.receipt_state === "valid") return { label: t("applications.shared.installed"), tone: "success" };
  if (
    component.installed
    || component.materialized
    || component.partially_materialized
    || component.receipt_state === "stale"
    || component.error
  ) return { label: t("applications.shared.needsRepair"), tone: "danger" };
  if (component.available) return { label: component.selection === "included" ? t("applications.shared.included") : t("applications.shared.optional"), tone: "neutral" };
  return { label: t("applications.shared.unavailable"), tone: "danger" };
}

function applicationPackComponentGlyph(component: ApplicationPackComponent): GlyphName {
  if (component.product_kind === "driver") return "environment";
  if (component.product_kind === "artifact") return "book";
  return "interfaces";
}

function applicationPackComponentDescription(t: Translate, component: ApplicationPackComponent): string {
  if (component.product_kind === "driver") return t("applications.shared.localCapabilityDescription");
  if (component.product_kind === "artifact") return t("applications.shared.referenceContextDescription");
  return t("applications.shared.communicationDescription");
}

function applicationPackPermissionLabel(t: Translate, component: ApplicationPackComponent): string {
  if (component.product_kind === "driver") return t("applications.shared.useCapability", { name: component.name });
  if (component.product_kind === "artifact") return t("applications.shared.readCapability", { name: component.name });
  return t("applications.shared.connectThrough", { name: component.name });
}

function applicationPackPermissionDetail(t: Translate, component: ApplicationPackComponent): string {
  if (component.product_kind === "driver") return t("applications.shared.localCapabilityDetail");
  if (component.product_kind === "artifact") return t("applications.shared.referenceContextDetail");
  return t("applications.shared.communicationDetail");
}

function arrayRecords<T>(value: T[] | undefined): T[] {
  return Array.isArray(value) ? value : [];
}

function arrayStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => typeof item === "string" ? item : "").filter(Boolean) : [];
}
