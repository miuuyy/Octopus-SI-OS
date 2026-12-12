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
import { useTranslate } from "../../i18n/I18nProvider";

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

  const t = useTranslate();  const shortcuts = useKeyboardShortcuts(accessProfile);
  const settingsShortcut = formatKeyboardShortcuts(shortcuts.open_settings ?? []);
  const settingsLabel = settingsOpen ? t("shell.rail.closeSettings") : t("shell.rail.settings");
  const inboxLabel = unreadCount > 0 ? t("shell.rail.inboxUnread", { count: unreadCount }) : t("shell.rail.inbox");
  const inboxActionLabel = inboxOpen ? t("shell.rail.closeInbox") : inboxLabel;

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
