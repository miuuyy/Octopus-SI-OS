import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { listWatchProfiles } from "../../clientAccess";
import { OcMenuItem, OcMenuSectionLabel } from "../../design-system/components";
import { OcDropdown } from "../../design-system/OcDropdown";
import type {
  OctopusClientAccessProfile,
  OctopusClientProfileSwitchRequest,
  OctopusWatchProfile,
} from "../../electron";
import type { RuntimeHostView } from "../../runtimeHost";
import { MessageTooltip } from "../chat/MessageTooltip";
import { useChatgptAccount } from "../../account/useChatgptAccount";
import { useChatgptUsage } from "../../account/useChatgptUsage";
import { accountPlanLabel, accountRemainingLabel, accountUsageGroups } from "../../account/chatgptUsageModel";
import { useTranslate } from "../../i18n/I18nProvider";
import { activeChatgptSession, chatgptWorkspaceLabel } from "../../account/chatgptWorkspaces";
import "../account/account.css";

export function AccountRailButton({
  accessProfile,
  watcherProfile = null,
  runtimeHost,
  onAddWatcher,
  onLogOut,
  onOpenSettings,
  onSwitchProfile,
}: {
  accessProfile: OctopusClientAccessProfile;
  watcherProfile?: OctopusWatchProfile | null;
  runtimeHost: RuntimeHostView;
  onAddWatcher?: () => void;
  onLogOut: () => void;
  onOpenSettings: (section?: string) => void;
  onSwitchProfile?: (request: OctopusClientProfileSwitchRequest) => void;
}) {
  const t = useTranslate();
  const state = useChatgptAccount(accessProfile === "live");
  const { account } = state;
  const trigger = useRef<HTMLButtonElement>(null);
  const openingSettings = useRef(false);
  const [open, setOpen] = useState(false);
  const [watchProfiles, setWatchProfiles] = useState<OctopusWatchProfile[]>([]);
  const [watchProfilesError, setWatchProfilesError] = useState("");
  const usage = useChatgptUsage(account, accessProfile === "live" && open);
  const { loadSessions, sessions, sessionsLoading, sessionsError } = state;
  const listAccounts = accessProfile === "live" && open && account?.signedIn === true;
  const listedThisOpening = useRef(false);
  useEffect(() => {
    if (!listAccounts) { listedThisOpening.current = false; return; }
    if (listedThisOpening.current || sessions || sessionsLoading) return;
    listedThisOpening.current = true;
    void loadSessions?.();
  }, [listAccounts, loadSessions, sessions, sessionsLoading]);
  useEffect(() => {
    if (!open || !window.octopusTransport?.listWatchProfiles) return;
    let active = true;
    void listWatchProfiles()
      .then((profiles) => { if (active) { setWatchProfiles(profiles); setWatchProfilesError(""); } })
      .catch((failure) => { if (active) { setWatchProfiles([]); setWatchProfilesError(failure instanceof Error ? failure.message : String(failure)); } });
    return () => { active = false; };
  }, [open]);
  const session = activeChatgptSession(sessions);
  useLayoutEffect(() => {
    if (open || !openingSettings.current) return;
    openingSettings.current = false;
    document.getElementById("settings-search")?.focus({ preventScroll: true });
  }, [open]);
  const name = accessProfile === "watch"
    ? watcherProfile?.name || t("shell.accountRailButton.watcher")
    : accessProfile === "lab"
      ? t("shell.account.test")
      : t("shell.account.administrator");
  const accountLabel = accessProfile === "watch"
    ? t("shell.accountRailButton.watchingTarget", { target: watcherProfile ? `${watcherProfile.host}:${watcherProfile.port}` : t("shell.accountRailButton.remoteStream") })
    : accessProfile !== "live"
      ? t("shell.accountRailButton.testLab")
      : state.loading && !account ? t("shell.accountRailButton.checkingChatgpt") : account?.signedIn
        ? `ChatGPT${account.planType ? ` ${accountPlanLabel(account.planType)}` : ""}${account.workspaceName ? ` · ${account.workspaceName}` : ""}`
        : account ? t("shell.accountRailButton.chatgptDisconnected") : t("shell.accountRailButton.chatgptUnavailable");
  const usageWindow = usage.value ? accountUsageGroups(usage.value, t)[0]?.windows.find((row) => row.reported && row.remaining !== null) : undefined;
  const openSettings = (section?: string) => { openingSettings.current = true; trigger.current?.focus(); onOpenSettings(section); };
  const accountBusy = state.action !== "idle" || state.loading;
  async function switchWorkspace(sessionId: string, accountId: string) {
    setOpen(false);
    const outcome = await state.switchWorkspace?.(sessionId, accountId);
    if (outcome === "browser" || outcome === "failed") onOpenSettings("account");
  }
  function addAccount() {
    openSettings("account");
    void state.signIn?.();
  }
  const storageBlocked = accessProfile === "live" && runtimeHost.storageHealth && runtimeHost.storageHealth.status !== "writable";
  const connected = runtimeHost.available && runtimeHost.ready && !storageBlocked;
  const avatar = <span className="navigation-rail-avatar" aria-hidden="true">{name.slice(0, 1).toUpperCase()}</span>;
  const canSwitchProfiles = Boolean(onSwitchProfile || onAddWatcher);

  return (
    <div className="navigation-rail-account">
      <MessageTooltip label={accessProfile === "watch" ? t("shell.accountRailButton.watchingName", { name }) : t("shell.accountRailButton.accountTooltip")} side="bottom" delayMs={300} disabled={open}>
        <button
          aria-expanded={open}
          aria-haspopup="menu"
          aria-label={t("shell.account.accountNamed", { name })}
          className="oc-octopus-icon-control top-dock-account-btn no-drag"
          data-appearance="rail"
          data-state={open ? "open" : "closed"}
          onClick={() => setOpen(!open)}
          onKeyDown={(event) => {
            if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
            event.preventDefault();
            event.stopPropagation();
            setOpen(true);
          }}
          ref={trigger}
          type="button"
        >{avatar}</button>
      </MessageTooltip>
      <MessageTooltip asChild label={storageBlocked ? runtimeHost.storageHealth!.message || t("shell.accountRailButton.homeStorageUnavailable") : connected ? (accessProfile === "watch" ? t("shell.accountRailButton.remoteStreamConnected") : t("shell.accountRailButton.runtimeConnected")) : runtimeHost.error || runtimeHost.phase} side="bottom" delayMs={300}><span
        aria-label={storageBlocked ? t("shell.accountRailButton.homeStorageUnavailable") : connected ? (accessProfile === "watch" ? t("shell.accountRailButton.remoteStreamConnected") : t("shell.accountRailButton.runtimeConnected")) : t("shell.accountRailButton.runtimeUnavailable")}
        className={`sidebar-runtime-dot navigation-rail-account-status${connected ? " is-ready" : storageBlocked || runtimeHost.phase === "degraded" ? " is-error" : ""}`}
        role="status"
      /></MessageTooltip>
      <OcDropdown align="end" anchorRef={trigger} aria-label={t("shell.accountRailButton.accountMenu")} className="account-menu" contentWidth="sidebar" open={open} onOpenChange={setOpen} onCloseAutoFocus={(event) => {
        if (openingSettings.current) event.preventDefault();
      }} side="bottom" sideOffset={6}>
        <div className="account-menu-identity">{avatar}<div><strong>{name}</strong><small>{accountLabel}</small></div></div>
        {listAccounts && sessionsLoading && !session ? <OcMenuItem disabled label={t("shell.accountRailButton.loadingAccounts")} role="menuitem" /> : null}
        {listAccounts && !sessionsLoading && sessionsError && !session ? <OcMenuItem descriptionAllowWrap disabled description={sessionsError} label={t("shell.accountRailButton.workspacesUnavailable")} role="menuitem" /> : null}
        {listAccounts && session && session.workspaces.length > 1 ? session.workspaces.map((workspace) => <OcMenuItem key={workspace.accountId}
          aria-checked={workspace.accountId === session.selectedWorkspaceId} disabled={accountBusy} label={chatgptWorkspaceLabel(workspace)} role="menuitemradio"
          selected={workspace.accountId === session.selectedWorkspaceId}
          onClick={() => { if (workspace.accountId !== session.selectedWorkspaceId) void switchWorkspace(session.sessionId, workspace.accountId); }} />) : null}
        {accessProfile === "live" && account?.signedIn ? (
          <>
            <OcMenuItem disabled={accountBusy} label={t("shell.accountRailButton.addAccount")} leadingIcon="plus" onClick={addAccount} role="menuitem" />
            <div className="account-menu-separator" role="separator" />
            <OcMenuItem label={t("shell.accountRailButton.usage")} leadingIcon="usage" onClick={() => openSettings("account")} role="menuitem"
              trailing={usageWindow ? <span className="whitespace-nowrap text-token-description-foreground">{accountRemainingLabel(usageWindow.remaining, t)}</span> : undefined} />
          </>
        ) : null}
        {canSwitchProfiles ? (
          <>
            <div className="account-menu-separator" role="separator" />
            <OcMenuSectionLabel>{t("shell.account.profiles")}</OcMenuSectionLabel>
            {watchProfilesError ? <OcMenuItem disabled label={t("shell.account.watcherUnavailable")} description={watchProfilesError} role="menuitem" /> : null}
            {accessProfile !== "live" ? (
              <OcMenuItem
                description={t("shell.account.unlockWithPassword")}
                label={t("shell.account.administrator")}
                leadingIcon="user"
                onClick={() => { setOpen(false); onLogOut(); }}
                role="menuitem"
              />
            ) : null}
            {onSwitchProfile ? (
              <OcMenuItem
                aria-checked={accessProfile === "lab"}
                description={t("shell.account.isolatedTestLab")}
                label={t("shell.account.test")}
                leadingIcon="flask"
                onClick={() => {
                  setOpen(false);
                  if (accessProfile === "watch") onLogOut();
                  else if (accessProfile !== "lab") onSwitchProfile({ profile: "lab" });
                }}
                role="menuitemradio"
                selected={accessProfile === "lab"}
              />
            ) : null}
            {onSwitchProfile ? watchProfiles.map((profile) => {
              const active = accessProfile === "watch" && watcherProfile?.id === profile.id;
              return (
                <OcMenuItem
                  aria-checked={active}
                  description={`${profile.host}:${profile.port}`}
                  key={profile.id}
                  label={profile.name}
                  leadingIcon="topology"
                  onClick={() => {
                    setOpen(false);
                    if (!active) onSwitchProfile({ profile: "watch", watcherProfileId: profile.id });
                  }}
                  role="menuitemradio"
                  selected={active}
                />
              );
            }) : null}
            {onAddWatcher ? (
              <OcMenuItem
                label={t("shell.account.addWatcher")}
                leadingIcon="plus"
                onClick={() => { setOpen(false); onAddWatcher(); }}
                role="menuitem"
              />
            ) : null}
          </>
        ) : null}
        <div className="account-menu-separator" role="separator" />
        <OcMenuItem label={accessProfile === "watch" ? t("shell.account.leaveWatcher") : t("shell.account.lock")} leadingIcon="logOut" onClick={onLogOut} role="menuitem" />
      </OcDropdown>
    </div>
  );
}
