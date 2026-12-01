export type SetupModelChoice = {
  provider: string;
  id: string;
  reasoning_effort?: string;
  service_tier?: string;
};

export type SetupSchedule =
  | { once_after_seconds: number }
  | { interval_seconds: number }
  | { cron: string };

export type SetupAdditions = {
  files?: Array<{ path: string; text: string }>;
  skills?: Array<{ id: string; title: string; description: string; applicability: string; text: string; project_keys: string[] }>;
  artifacts?: Array<{ id: string; description: string; text: string }>;
  agents?: Array<{ id: string; project_key: string; name: string; icon: string; model: SetupModelChoice; artifact_ids: string[] }>;
  triggers?: Array<{
    id: string;
    project_key: string | null;
    schedule: SetupSchedule;
    text: string;
    model?: SetupModelChoice;
    folder?: string;
    artifact_ids: string[];
  }>;
};

export type SetupProjectFolders = { key: string; folders?: string[] };

export const SETUP_ADDITIONS_LIMITS: Readonly<Record<"bytes" | "files" | "folders" | "skills" | "artifacts" | "agents" | "triggers", number>>;
export const SETUP_AGENT_ICONS: readonly string[];
export function parseSetupFolder(value: unknown, label: string): string;
export function parseSetupFolders(value: unknown, label: string): string[];
export function setupTriggerInterfaceId(id: string): string;
export function setupArtifactId(id: string): string;
export function setupFolders(additions: SetupAdditions | undefined, projects: readonly SetupProjectFolders[]): string[];
export function parseSetupAdditions(value: unknown, projects: readonly SetupProjectFolders[]): SetupAdditions;
