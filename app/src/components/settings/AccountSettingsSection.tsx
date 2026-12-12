import { useEffect, useState } from "react";
import { OcLoadingText } from "../../design-system/LoadingSkeleton";
import { chatgptAccountIdentity } from "../../account/chatgptAccountState";
import { useChatgptAccount } from "../../account/useChatgptAccount";
import { useChatgptUsage } from "../../account/useChatgptUsage";
import { accountPlanLabel } from "../../account/chatgptUsageModel";
import { activeChatgptSession, chatgptWorkspaceLabel, selectedChatgptWorkspace } from "../../account/chatgptWorkspaces";
import { OcButton, OcSettingsRow } from "../../design-system/components";
import { AccountLogoutDialog } from "../account/AccountLogoutDialog";
import { AccountSection, AccountUsageSections } from "../account/AccountUsage";
import { SettingsHeading } from "./SettingsHeading";
import { settingsTargetProps } from "./settingsCatalog";
import { useTranslate } from "../../i18n/I18nProvider";

export function AccountSettingsSection() {
  const t = useTranslate();
  const state = useChatgptAccount();
  const account = state.account;
  const usage = useChatgptUsage(account);
  const [logoutOpen, setLogoutOpen] = useState(false);
  const busy = state.action !== "idle";
  const identity = chatgptAccountIdentity(account);
  const { loadSessions, sessions, sessionsLoading, sessionsError } = state;
  useEffect(() => {
    if (identity !== null && !sessions && !sessionsLoading && !sessionsError) void loadSessions?.();
  }, [identity, loadSessions, sessions, sessionsError, sessionsLoading]);
  const session = activeChatgptSession(sessions);
  const workspace = selectedChatgptWorkspace(session);
  const status = !account ? t("settings.account.unavailable")
    : account.signedIn ? accountPlanLabel(account.planType) : t("settings.account.signedOut");
  const workspaceName = account?.workspaceName ?? (workspace ? chatgptWorkspaceLabel(workspace) : null);
  async function refresh() {
    const refreshed = await state.refresh?.();
    if (refreshed?.signedIn) await Promise.all([usage.refresh?.(), state.loadSessions?.()]);
  }
  return <section className="settings-section account-settings">
    <SettingsHeading title={t("settings.account.title")} actions={<OcButton disabled={busy || state.loading || usage.loading} onClick={() => void refresh()}>{t("settings.account.refresh")}</OcButton>} />
    {state.error ? <div className="account-inline-notice account-error" role="alert"><span>{state.error}</span>
      <OcButton disabled={busy || state.loading} onClick={() => void state.refresh?.()}>{t("settings.account.retryAccountCheck")}</OcButton>
    </div> : null}
    <AccountSection title={t("settings.account.title")} {...settingsTargetProps("account.identity")}>
      <div className="account-row-list">
        <OcSettingsRow label={t("settings.account.status")} control={<span className="account-value">{state.loading && !account ? <OcLoadingText label={t("settings.account.checkingAccount")}>{t("settings.account.accountStatus")}</OcLoadingText> : status}</span>} />
        <OcSettingsRow label={t("settings.account.email")} control={<span className="account-value">{state.loading && !account ? <OcLoadingText label={t("settings.account.loadingEmail")}>{t("settings.account.accountEmail")}</OcLoadingText> : account?.email ?? t("settings.account.unavailable")}</span>} />
        {account?.signedIn ? <OcSettingsRow label={t("settings.account.workspace")} control={<span className="account-value">{workspaceName
          ?? (sessionsLoading ? <OcLoadingText label={t("settings.account.loadingWorkspace")}>{t("settings.account.workspaceName")}</OcLoadingText> : t("settings.account.unavailable"))}</span>} /> : null}
      </div>
    </AccountSection>
    {account?.signedIn ? <AccountSection title={t("settings.account.workspaces")} description={t("settings.account.workspacesDescription")}
      actions={state.action === "switching" ? <OcLoadingText label={t("settings.account.switchingWorkspace")} /> : undefined} {...settingsTargetProps("account.workspace")}>
      {sessionsError ? <div className="account-inline-notice account-error" role="alert"><span>{t("settings.account.workspacesUnavailable", { error: sessionsError })}</span>
        <OcButton disabled={busy || sessionsLoading} onClick={() => void state.loadSessions?.()}>{t("common.retry")}</OcButton>
      </div> : null}
      {session ? <div className="account-row-list">
        {session.workspaces.map((option) => <OcSettingsRow key={option.accountId} label={chatgptWorkspaceLabel(option)}
          control={option.accountId === session.selectedWorkspaceId ? <span className="account-value">{t("settings.account.current")}</span>
            : <OcButton disabled={busy || state.loading} onClick={() => void state.switchWorkspace?.(session.sessionId, option.accountId)}>{t("settings.account.switch")}</OcButton>} />)}
      </div> : sessionsLoading ? <OcLoadingText label={t("settings.account.loadingWorkspaces")}>{t("settings.account.workspaces")}</OcLoadingText>
        : !sessionsError ? <p className="account-section-footer" role="status">{t("settings.account.noWorkspaces")}</p> : null}
    </AccountSection> : null}
    <div {...settingsTargetProps("account.usage")} className="account-usage-sections">
      <AccountUsageSections state={usage} signedIn={Boolean(account?.signedIn)} accountUnavailable={!account && !state.loading} accountLoading={state.loading && !account} />
    </div>
    <AccountSection title={t("settings.account.signIn")} {...settingsTargetProps("account.logout")}>
      {state.signInStatusError ? <div className="account-inline-notice account-error" role="alert"><span>{state.signInStatusError}</span></div> : null}
      {state.action === "waiting" || state.action === "cancelling" ? <div className="account-section-actions">
        {state.signInStatusError ? <OcButton onClick={() => void state.retrySignInStatus?.()}>{t("settings.account.retrySignInCheck")}</OcButton> : null}
        <OcButton disabled={state.action === "cancelling"} onClick={() => void state.cancel?.()}>{t("settings.account.cancelSignIn")}</OcButton>
      </div> : null}
      <div className="account-row-list">
        {account?.signedIn ? <OcSettingsRow label={t("settings.account.addAccount")} description={t("settings.account.addAccountDescription")}
          control={<OcButton disabled={busy || state.loading || !state.signIn} onClick={() => void state.signIn?.()}>{state.action === "starting" ? t("settings.account.openingBrowser") : t("settings.account.addAccount")}</OcButton>} /> : null}
        <OcSettingsRow label={account?.signedIn ? t("settings.account.logOutOfChatgpt") : t("settings.account.signInWithChatgpt")} control={account?.signedIn
          ? <OcButton disabled={busy || state.loading} onClick={() => setLogoutOpen(true)}>{state.action === "signing-out" ? t("settings.account.loggingOut") : t("settings.account.logOut")}</OcButton>
          : <OcButton disabled={busy || state.loading || !state.signIn} onClick={() => void state.signIn?.()}>{state.action === "starting" ? t("settings.account.openingBrowser") : t("settings.account.continueWithChatgpt")}</OcButton>} />
      </div>
      <p className="account-section-footer">{t("settings.account.sharedSignInNote")}</p>
    </AccountSection>
    <AccountLogoutDialog account={account} open={logoutOpen} busy={busy || state.loading} onClose={() => setLogoutOpen(false)} onConfirm={() => void state.logout?.()} />
  </section>;
}
