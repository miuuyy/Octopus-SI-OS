import type { MessageKey } from "./i18n/catalog";
import type { Translate } from "./i18n/I18nProvider";

/** Built-in driver packages carry descriptor copy in English; these keys replace
 *  the name and description for the twelve drivers shipped with the client.
 *  Unknown or third-party packages keep their descriptor text. */
export const DRIVER_COPY: Record<string, { name: MessageKey; description: MessageKey }> = {
  audio_device_session: { name: "drivers.builtin.audioDeviceSession.name", description: "drivers.builtin.audioDeviceSession.description" },
  browser_session: { name: "drivers.builtin.browserSession.name", description: "drivers.builtin.browserSession.description" },
  code_mode: { name: "drivers.builtin.codeMode.name", description: "drivers.builtin.codeMode.description" },
  container_session: { name: "drivers.builtin.containerSession.name", description: "drivers.builtin.containerSession.description" },
  desktop_session: { name: "drivers.builtin.desktopSession.name", description: "drivers.builtin.desktopSession.description" },
  filesystem_workspace: { name: "drivers.builtin.filesystemWorkspace.name", description: "drivers.builtin.filesystemWorkspace.description" },
  git_worktree: { name: "drivers.builtin.gitWorktree.name", description: "drivers.builtin.gitWorktree.description" },
  mcp_stdio_session: { name: "drivers.builtin.mcpStdioSession.name", description: "drivers.builtin.mcpStdioSession.description" },
  process_session: { name: "drivers.builtin.processSession.name", description: "drivers.builtin.processSession.description" },
  remote_exec_server: { name: "drivers.builtin.remoteExecServer.name", description: "drivers.builtin.remoteExecServer.description" },
  system_room: { name: "drivers.builtin.systemRoom.name", description: "drivers.builtin.systemRoom.description" },
  web_search: { name: "drivers.builtin.webSearch.name", description: "drivers.builtin.webSearch.description" },
};

export function driverCopy(token: string | undefined | null) {
  const raw = String(token ?? "").replace(/^driver\./, "").toLowerCase();
  return DRIVER_COPY[raw] ?? DRIVER_COPY[raw.replace(/[^a-z0-9]+/g, "_")];
}

function readableName(name: string): string {
  const text = name.replace(/[_-]+/g, " ").trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Localized driver name, falling back to the descriptor-style readable name. */
export function driverLabel(token: string, t: Translate): string {
  const copy = driverCopy(token);
  return copy ? t(copy.name) : readableName(token);
}
