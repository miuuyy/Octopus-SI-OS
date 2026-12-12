import type { HTMLAttributes, ReactNode } from "react";
import type { ChatgptUsageState } from "../../account/chatgptUsageState";
import { accountIndividualUsage, accountRemainingLabel, accountResetTime, accountUsageGroups } from "../../account/chatgptUsageModel";
import { OcButton, OcSettingsRow } from "../../design-system/components";
import { OcLoadingRows, OcLoadingText } from "../../design-system/LoadingSkeleton";
import { useTranslate } from "../../i18n/I18nProvider";
import "./account.css";

type UsageViewState = ChatgptUsageState & { refresh?: () => Promise<unknown> };

export function AccountSection({ title, description, actions, children, className = "", ...props }:
  Omit<HTMLAttributes<HTMLElement>, "title"> & { title: ReactNode; description?: ReactNode; actions?: ReactNode }) {
  return <section {...props} className={`account-section ${className}`}>
    <header className={`account-section-header${description ? " has-description" : ""}`}>
      <div className="account-section-heading"><h2>{title}</h2>{description ? <p>{description}</p> : null}</div>
      {actions ? <div className="account-section-actions">{actions}</div> : null}
    </header>
    <div className="account-section-content">{children}</div>
  </section>;
}

export function AccountRemainingProgress({ remaining, label, description, suffix = "left" }: { remaining: number | null; label: string; description?: ReactNode; suffix?: string }) {
  const t = useTranslate();
  return <div className="account-usage-progress" data-low={remaining !== null && remaining <= 10 || undefined}>
    <div className="account-usage-progress-meta"><span>{description}</span><span>{accountRemainingLabel(remaining, t, suffix)}</span></div>
    {remaining !== null ? <progress max={100} value={remaining} aria-label={label} /> : null}
  </div>;
}

function UsageNotice({ state }: { state: UsageViewState }) {
  const t = useTranslate();
  return state.error ? <div className="account-inline-notice account-error" role="alert">
    <span>{t("account.usage.unavailable", { error: state.error })}</span>
    <OcButton onClick={() => void state.refresh?.()}>{t("common.retry")}</OcButton>
  </div> : <OcLoadingRows label={t("account.usage.loading")} rows={2} />;
}

export function AccountUsageSections({ state, signedIn, accountUnavailable = false, accountLoading = false }:
  { state: UsageViewState; signedIn: boolean; accountUnavailable?: boolean; accountLoading?: boolean }) {
  const t = useTranslate();
  if (!signedIn || !state.value) return <AccountSection title={t("account.usage.generalLimits")}>
    {accountLoading ? <OcLoadingRows label={t("settings.account.checkingAccount")} rows={2} /> : signedIn && (state.loading || state.error) ? <UsageNotice state={state} /> : <p className="account-section-footer" role="status">
      {accountUnavailable ? t("account.usage.unavailableUntilChecked")
        : signedIn ? t("account.usage.noLimits") : t("account.usage.signInToView")}
    </p>}
  </AccountSection>;
  const groups = accountUsageGroups(state.value, t);
  if (!groups.length) return <AccountSection title={t("account.usage.generalLimits")}><p className="account-section-footer">{t("account.usage.noLimits")}</p></AccountSection>;
  return <>{groups.map((group) => <AccountSection key={group.key}
    title={group.limit.limitName ? t("account.usage.groupTitle", { name: group.label }) : t("account.usage.generalLimits")}
    actions={group.limit.rateLimitReachedType || group.limit.spendControlReached ? <span className="account-limit-reached">{t("account.usage.limitReached")}</span> : undefined}>
    <div className="account-row-list account-usage-rows">
      {group.windows.filter((row) => row.reported).map((row) => <OcSettingsRow key={row.key} className="account-usage-row" label={row.label}
        control={<AccountRemainingProgress remaining={row.remaining} label={t("account.usage.windowRemaining", { name: group.label, window: row.label })}
          description={accountResetTime(row.resetsAt, row.durationMins, t)} />} />)}
      {group.limit.individualLimit ? <OcSettingsRow className="account-usage-row" label={t("account.usage.monthly")}
        control={group.limit.individualLimit.limit === "unlimited"
          ? <span className="account-value">{t("account.usage.unlimited")} · {accountIndividualUsage(group.limit.individualLimit, t)}</span>
          : <AccountRemainingProgress remaining={group.limit.individualLimit.remainingPercent} label={t("account.usage.monthlyRemaining", { name: group.label })} suffix="remaining"
            description={<>{accountResetTime(group.limit.individualLimit.resetsAt, 43_200, t)} · {accountIndividualUsage(group.limit.individualLimit, t)}</>} />} /> : null}
      {group.limit.credits ? <OcSettingsRow label={t("account.usage.creditBalance")} control={<span className="account-value">
        {group.limit.credits.unlimited ? t("account.usage.unlimited") : group.limit.credits.balance ?? (group.limit.credits.hasCredits ? t("settings.account.unavailable") : t("account.usage.none"))}
      </span>} /> : null}
      {!group.windows.some((row) => row.reported) && !group.limit.individualLimit && !group.limit.credits
        ? <p className="account-inline-notice">{t("account.usage.noLimits")}</p> : null}
    </div>
    <p className="account-section-footer">{t("account.usage.shared")}
      {state.loading ? <> <OcLoadingText label={t("account.usage.refreshing")} /></> : <span> {t("account.usage.updated", { time: new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format(new Date(state.value!.observedAtMs)) })}</span>}
    </p>
  </AccountSection>)}</>;
}
