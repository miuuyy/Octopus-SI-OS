import type { OctopusClientAccessProfile } from "../../electron";

export function homeIsLoading(accessProfile: OctopusClientAccessProfile, homeRunId: string, workspace: {
  runsLoaded: boolean;
  runsError: unknown;
  activeRunId: string;
  loadingMessages: boolean;
}): boolean {
  return accessProfile === "live"
    && ((!workspace.runsLoaded && !workspace.runsError)
      || (Boolean(homeRunId) && (workspace.activeRunId !== homeRunId || workspace.loadingMessages)));
}
