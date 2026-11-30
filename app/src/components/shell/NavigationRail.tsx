import "../icon-glyphs/navigation";
import "../icon-glyphs/settings";
import { Glyph } from "../IconGlyphs";
import { formatKeyboardShortcuts, useKeyboardShortcuts } from "../../keyboardShortcuts";
import type {
  OctopusClientAccessProfile,
  OctopusClientProfileSwitchRequest,
  OctopusWatchProfile,
} from "../../electron";
import type { RuntimeHostView } from "../../runtimeHost";
import { AccountRailButton } from "./AccountRailButton";
import { GestureRailIndicator } from "../gestures/GestureRailIndicator";
import { ShellTooltip } from "./ShellTooltip";

export function TopSystemTray({
  accessProfile,
  arrivalId,
  hasInbox = true,
  inboxOpen = false,
  runtimeHost,
  settingsOpen = false,
  unreadCount = 0,
  watcherProfile = null,
  onAddWatcher,
  onCloseSettings,
  onLogOut,
  onOpenSettings,
  onSwitchProfile,
  onToggleInbox,
}: {
  accessProfile: OctopusClientAccessProfile;
  arrivalId?: string;
  hasInbox?: boolean;
  inboxOpen?: boolean;
  runtimeHost: RuntimeHostView;
  settingsOpen?: boolean;
  unreadCount?: number;
  watcherProfile?: OctopusWatchProfile | null;
  onAddWatcher?: () => void;
  onCloseSettings?: () => void;
  onLogOut: () => void;
  onOpenSettings: (section?: string) => void;
  onSwitchProfile?: (request: OctopusClientProfileSwitchRequest) => void;
  onToggleInbox?: () => void;
}) {
  const shortcuts = useKeyboardShortcuts(accessProfile);
  const settingsShortcut = formatKeyboardShortcuts(shortcuts.open_settings ?? []);
  const settingsLabel = settingsOpen ? "Close Settings" : "Settings";
  const inboxLabel = unreadCount > 0 ? `Inbox, ${unreadCount} unread` : "Inbox";
  const inboxActionLabel = inboxOpen ? "Close Inbox" : inboxLabel;

  return (
    <div className="top-system-tray no-drag">
      <GestureRailIndicator accessProfile={accessProfile} onOpenSettings={() => onOpenSettings("gestures")} />
      <ShellTooltip asChild label={settingsLabel} shortcut={settingsShortcut}>
        <button
          aria-label={settingsLabel}
          aria-pressed={settingsOpen}
          className="app-titlebar-action no-drag"
          data-state={settingsOpen ? "open" : "closed"}
          onClick={() => (settingsOpen && onCloseSettings ? onCloseSettings() : onOpenSettings())}
          type="button"
        >
          <Glyph className="icon-xs" name="settings" size={16} />
        </button>
      </ShellTooltip>
      <AccountRailButton
        accessProfile={accessProfile}
        watcherProfile={watcherProfile}
        runtimeHost={runtimeHost}
        onAddWatcher={onAddWatcher}
        onLogOut={onLogOut}
        onOpenSettings={onOpenSettings}
        onSwitchProfile={onSwitchProfile}
      />
      {hasInbox ? (
        <div className="navigation-rail-item">
          <ShellTooltip asChild label={inboxActionLabel}>
            <button
              aria-label={inboxActionLabel}
              aria-pressed={inboxOpen}
              className="app-titlebar-action no-drag"
              data-navigation-destination="inbox"
              data-state={inboxOpen ? "open" : "closed"}
              onClick={() => onToggleInbox?.()}
              type="button"
            >
              <Glyph className="icon-xs" name={inboxOpen ? "bellFilled" : "bell"} size={16} />
            </button>
          </ShellTooltip>
          {unreadCount > 0 ? <span className="navigation-rail-unread top-tray-unread" aria-hidden="true" /> : null}
          {unreadCount > 0 && arrivalId ? <span className="navigation-rail-arrival" key={arrivalId} aria-hidden="true" /> : null}
        </div>
      ) : null}
    </div>
  );
}
