export type DesktopPermissionRequest = { workerEnvironmentId: string; surfaceId: string; runId: string };

export type DesktopApplicationViewRequest = DesktopPermissionRequest & { viewId: string } & (
  { operation: "detach" | "hide" } | { operation: "attach"; appInstanceId: string; sourceWindowId: string; rect: { x: number; y: number; width: number; height: number } }
);
export type DesktopApplicationPresentation = {
  source_id: string; worker_environment_id: string; run_id: string; app_instance_id: string; source_window_id: string;
  display_name: string; window_title: string | null; phase: string; completion_status: string | null; error: string | null;
};
export function desktopApplicationPresentations(data: Record<string, unknown>): DesktopApplicationPresentation[] {
  if (data.native_presentations === undefined) return [];
  if (!Array.isArray(data.native_presentations)) throw new Error("Application preview inventory is malformed");
  return data.native_presentations.map(value => {
    if (!value || typeof value !== "object" || !["source_id","worker_environment_id","run_id","app_instance_id","source_window_id","display_name","phase"].every(key => typeof value[key] === "string" && value[key].length > 0)
      || !["window_title","completion_status","error"].every(key => value[key] === null || typeof value[key] === "string")) throw new Error("Application preview has no exact source identity");
    return value as DesktopApplicationPresentation;
  });
}

export type DesktopSurfaceRequest = {
  workerEnvironmentId: string;
  surfaceId: string;
  runId: string;
  viewId: string;
  operation: "pause_view" | "view" | "take_control" | "release_control" | "stop";
  screenId?: string;
  controlGeneration?: number;
};

export type DesktopScreen = {
  id: string; x: number; y: number; width: number; height: number;
  pixel_width: number; pixel_height: number;
};

export type DesktopEvidence = {
  view_image_ref?: { sha256: string };
  status: "ready" | "permission_required" | "disabled" | "unavailable" | "stopped";
  permissions: { screen_capture: boolean; accessibility: boolean };
  control: { mode: "idle" | "model" | "human" | "stopped"; owner: string | null; generation: number };
  screens: DesktopScreen[];
  observation: null | {
    id: string; screen: DesktopScreen; input_revision: string; captured_at_unix_ms: number;
    focus: null | { app_id: string; process_id: number; window_id: number };
    image: null | { media_type: "image/png" | "image/jpeg"; data_base64: string; sha256: string; byte_length: number; width: number; height: number };
  };
};

export type DesktopSurfaceResponse = {
  workerEnvironmentId: string; surfaceId: string; runId: string;
} & ({ evidence: DesktopEvidence } | { paused: true });

type DesktopViewNotice = { title: string; detail: string; action?: "settings" | "permissions" };

export function desktopViewNotice(evidence: DesktopEvidence | null, application?: DesktopApplicationPresentation): DesktopViewNotice | null {
  if (!evidence) return { title: "Checking computer use", detail: "Waiting for the desktop session to report its status." };
  if (evidence.status === "unavailable") return {
    title: "Computer use unavailable", detail: "Check that the Desktop Session driver is installed and configured for this Home.", action: "settings",
  };
  if (evidence.status === "disabled") return {
    title: "Computer use is off", detail: "Enable computer use in Settings to let this task use apps you approve.", action: "settings",
  };
  if (evidence.control.mode === "stopped" || evidence.status === "stopped") return {
    title: "Computer use stopped", detail: "Release control when you want this task to resume.",
  };
  if (evidence.status === "permission_required" || !evidence.permissions.screen_capture || !evidence.permissions.accessibility) {
    const missing = [!evidence.permissions.screen_capture && "Screen Recording", !evidence.permissions.accessibility && "Accessibility"].filter(Boolean);
    return { title: "Set up computer use", detail: `Allow ${missing.join(" and ") || "macOS access"} for this task’s desktop session.`, action: "permissions" };
  }
  if (application?.phase === "permission_required") return {
    title: "Allow app preview", detail: "Octopus needs macOS Automation permission to connect to this task’s Computer Use helper.", action: "permissions",
  };
  if (application?.phase === "published") return null;
  return { title: "Waiting for an app", detail: "The app this task uses will appear here." };
}

export function resolveDesktopViewEvidence(previous: DesktopEvidence | null, incoming: DesktopEvidence): DesktopEvidence {
  const { view_image_ref: reference, ...evidence } = incoming;
  if (!reference) return evidence;
  const old = previous?.observation;
  if (!old?.image || !evidence.observation || old.image.sha256 !== reference.sha256 || JSON.stringify(old.screen) !== JSON.stringify(evidence.observation.screen)) {
    throw new Error("Desktop image reference has no matching frame in this viewer attachment");
  }
  return { ...evidence, observation: { ...evidence.observation, image: old.image } };
}

export function desktopEvidenceRevision(evidence: DesktopEvidence): string {
  const observation = evidence.observation;
  const image = observation?.image;
  return JSON.stringify({ ...evidence, observation: observation ? { ...observation, image: image ? { ...image, data_base64: undefined } : null } : null });
}
