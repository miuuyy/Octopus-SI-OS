import type { MessageKey } from "./i18n/catalog";

export type ClientCommandId =
  | "new_chat"
  | "open_voice"
  | "open_settings"
  | "open_command_menu"
  | "focus_search"
  | "focus_composer"
  | "composer.queue"
  | "composer.steer"
  | "scroll_to_latest"
  | "navigate_back"
  | "navigate_forward"
  | "previous_surface"
  | "next_surface"
  | "toggle_sidebar"
  | "toggle_split"
  | "toggle_task_summary"
  | "open_terminal"
  | "open_browser"
  | "new_workspace_tab"
  | "focus_browser_address"
  | "open_changes"
  | "review_changes"
  | "start_dictation"
  | "attach_files"
  | "attach_projected_file"
  | "copy_task_markdown"
  | "copy_run_id"
  | "copy_working_directory"
  | "toggle_pin_task"
  | "open_model_picker"
  | "open_side_task"
  | "previous_operator_message"
  | "next_operator_message"
  | "voice_primary"
  | "voice_end"
  | "toggle_gesture_control";

export type ClientCommandSource = "keyboard" | "gesture" | "surface";

export type ClientCommand = {
  id: ClientCommandId;
  /** English copy kept for logs and fallbacks; surfaces render the keys. */
  label: string;
  detail: string;
  labelKey: MessageKey;
  detailKey: MessageKey;
};

export const clientCommands: readonly ClientCommand[] = [
  { id: "new_chat", label: "New task", detail: "Start a new run in the selected Octopus OS scope", labelKey: "command.new_chat.label", detailKey: "command.new_chat.detail" },
  { id: "open_voice", label: "Open Home", detail: "Open the persistent Home surface of the current Octopus OS", labelKey: "command.open_voice.label", detailKey: "command.open_voice.detail" },
  { id: "open_settings", label: "Open settings", detail: "Open application settings", labelKey: "command.open_settings.label", detailKey: "command.open_settings.detail" },
  { id: "open_command_menu", label: "Open command menu", detail: "Search commands, surfaces, and recent tasks", labelKey: "command.open_command_menu.label", detailKey: "command.open_command_menu.detail" },
  { id: "focus_search", label: "Focus search", detail: "Focus search on the current surface", labelKey: "command.focus_search.label", detailKey: "command.focus_search.detail" },
  { id: "focus_composer", label: "Focus composer", detail: "Move input focus to the active task composer", labelKey: "command.focus_composer.label", detailKey: "command.focus_composer.detail" },
  { id: "composer.queue", label: "Queue message", detail: "Queue the active composer's message until the current reply finishes", labelKey: "command.composer.queue.label", detailKey: "command.composer.queue.detail" },
  { id: "composer.steer", label: "Steer current reply", detail: "Send the active composer's message immediately without interrupting the current reply", labelKey: "command.composer.steer.label", detailKey: "command.composer.steer.detail" },
  { id: "scroll_to_latest", label: "Scroll to latest", detail: "Return to the newest projected task activity", labelKey: "command.scroll_to_latest.label", detailKey: "command.scroll_to_latest.detail" },
  { id: "navigate_back", label: "Back", detail: "Go back in surface history", labelKey: "command.navigate_back.label", detailKey: "command.navigate_back.detail" },
  { id: "navigate_forward", label: "Forward", detail: "Go forward in surface history", labelKey: "command.navigate_forward.label", detailKey: "command.navigate_forward.detail" },
  { id: "previous_surface", label: "Previous surface", detail: "Move to the previous surface", labelKey: "command.previous_surface.label", detailKey: "command.previous_surface.detail" },
  { id: "next_surface", label: "Next surface", detail: "Move to the next surface", labelKey: "command.next_surface.label", detailKey: "command.next_surface.detail" },
  { id: "toggle_sidebar", label: "Toggle sidebar", detail: "Show or hide the sidebar", labelKey: "command.toggle_sidebar.label", detailKey: "command.toggle_sidebar.detail" },
  { id: "toggle_split", label: "Toggle split view", detail: "Open or close the secondary workspace", labelKey: "command.toggle_split.label", detailKey: "command.toggle_split.detail" },
  { id: "toggle_task_summary", label: "Toggle task summary", detail: "Open or close the projected task summary panel", labelKey: "command.toggle_task_summary.label", detailKey: "command.toggle_task_summary.detail" },
  { id: "open_terminal", label: "Open terminal", detail: "Open a new user terminal in the secondary workspace", labelKey: "command.open_terminal.label", detailKey: "command.open_terminal.detail" },
  { id: "open_browser", label: "Open Worker Environment browser", detail: "Open the first browser projected by the active Worker Environment", labelKey: "command.open_browser.label", detailKey: "command.open_browser.detail" },
  { id: "new_workspace_tab", label: "New tab", detail: "Open a new tab in the secondary workspace", labelKey: "command.new_workspace_tab.label", detailKey: "command.new_workspace_tab.detail" },
  { id: "focus_browser_address", label: "Focus browser address", detail: "Focus the address field in the in-app browser", labelKey: "command.focus_browser_address.label", detailKey: "command.focus_browser_address.detail" },
  { id: "open_changes", label: "Open review tab", detail: "Open the first projected Worker Environment changes surface", labelKey: "command.open_changes.label", detailKey: "command.open_changes.detail" },
  { id: "review_changes", label: "Review changes in a new task", detail: "Open a read-only reviewer run with the active projected changes attached", labelKey: "command.review_changes.label", detailKey: "command.review_changes.detail" },
  { id: "start_dictation", label: "Start dictation", detail: "Start or stop dictation in the active composer", labelKey: "command.start_dictation.label", detailKey: "command.start_dictation.detail" },
  { id: "attach_files", label: "Attach files", detail: "Choose files for the active composer", labelKey: "command.attach_files.label", detailKey: "command.attach_files.detail" },
  { id: "attach_projected_file", label: "Attach projected file", detail: "Choose exact bytes from a readable filesystem projected by the active run", labelKey: "command.attach_projected_file.label", detailKey: "command.attach_projected_file.detail" },
  { id: "copy_task_markdown", label: "Copy task as Markdown", detail: "Copy the projected task transcript with provenance", labelKey: "command.copy_task_markdown.label", detailKey: "command.copy_task_markdown.detail" },
  { id: "copy_run_id", label: "Copy run ID", detail: "Copy the active projected run identifier", labelKey: "command.copy_run_id.label", detailKey: "command.copy_run_id.detail" },
  { id: "copy_working_directory", label: "Copy working directories", detail: "Copy every exact filesystem root projected by the active run or selected room", labelKey: "command.copy_working_directory.label", detailKey: "command.copy_working_directory.detail" },
  { id: "toggle_pin_task", label: "Pin or unpin task", detail: "Toggle the active task in profile-local pinned organization", labelKey: "command.toggle_pin_task.label", detailKey: "command.toggle_pin_task.detail" },
  { id: "open_model_picker", label: "Open model picker", detail: "Choose a declared provider interface, model, and reasoning effort", labelKey: "command.open_model_picker.label", detailKey: "command.open_model_picker.detail" },
  { id: "open_side_task", label: "Open side task", detail: "Open the active projected run in the existing split workspace", labelKey: "command.open_side_task.label", detailKey: "command.open_side_task.detail" },
  { id: "previous_operator_message", label: "Previous operator message", detail: "Jump to the previous operator turn in the active task", labelKey: "command.previous_operator_message.label", detailKey: "command.previous_operator_message.detail" },
  { id: "next_operator_message", label: "Next operator message", detail: "Jump to the next operator turn in the active task", labelKey: "command.next_operator_message.label", detailKey: "command.next_operator_message.detail" },
  { id: "voice_primary", label: "Start or mute Home voice", detail: "Start, mute, or unmute voice on the open Home surface", labelKey: "command.voice_primary.label", detailKey: "command.voice_primary.detail" },
  { id: "voice_end", label: "End Home voice", detail: "End the active voice connection while Home is open", labelKey: "command.voice_end.label", detailKey: "command.voice_end.detail" },
  { id: "toggle_gesture_control", label: "Turn gesture control on or off", detail: "Start or stop camera hand tracking in this client", labelKey: "command.toggle_gesture_control.label", detailKey: "command.toggle_gesture_control.detail" },
];

export const CLIENT_COMMAND_EVENT = "octopus:client-command";

export type ClientSettingsDestination = { sectionId?: string; dictationRecordingId?: string };

export function dispatchClientCommand(id: ClientCommandId, source: ClientCommandSource, settingsDestination?: ClientSettingsDestination): void {
  window.dispatchEvent(new CustomEvent(CLIENT_COMMAND_EVENT, { detail: { id, source, settingsDestination } }));
}

export function subscribeClientCommands(listener: (id: ClientCommandId, source: ClientCommandSource, settingsDestination?: ClientSettingsDestination) => void): () => void {
  const handle = (event: Event) => {
    if (!(event instanceof CustomEvent)) return;
    const id = event.detail?.id;
    const source = event.detail?.source;
    if (!clientCommands.some((command) => command.id === id)) return;
    if (source !== "keyboard" && source !== "gesture" && source !== "surface") return;
    listener(id, source, id === "open_settings" ? event.detail?.settingsDestination : undefined);
  };
  window.addEventListener(CLIENT_COMMAND_EVENT, handle);
  return () => window.removeEventListener(CLIENT_COMMAND_EVENT, handle);
}
