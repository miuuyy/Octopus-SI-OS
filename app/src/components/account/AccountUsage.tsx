import type { HTMLAttributes, ReactNode } from "react";
import type { ChatgptUsageState } from "../../account/chatgptUsageState";
import { accountIndividualUsage, accountRemainingLabel, accountResetTime, accountUsageGroups } from "../../account/chatgptUsageModel";
import { OcButton, OcSettingsRow } from "../../design-system/components";
import { OcLoadingRows, OcLoadingText } from "../../design-system/LoadingSkeleton";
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
  return <div className="account-usage-progress" data-low={remaining !== null && remaining <= 10 || undefined}>
    <div className="account-usage-progress-meta"><span>{description}</span><span>{accountRemainingLabel(remaining, suffix)}</span></div>
    {remaining !== null ? <progress max={100} value={remaining} aria-label={label} /> : null}
  </div>;
}

function UsageNotice({ state }: { state: UsageViewState }) {
  return state.error ? <div className="account-inline-notice account-error" role="alert">
    <span>Usage is unavailable. {state.error}</span>
    <OcButton onClick={() => void state.refresh?.()}>Retry</OcButton>
  </div> : <OcLoadingRows label="Loading usage…" rows={2} />;
}

export function AccountUsageSections({ state, signedIn, accountUnavailable = false, accountLoading = false }:
  { state: UsageViewState; signedIn: boolean; accountUnavailable?: boolean; accountLoading?: boolean }) {
  if (!signedIn || !state.value) return <AccountSection title="General usage limits">
    {accountLoading ? <OcLoadingRows label="Checking account…" rows={2} /> : signedIn && (state.loading || state.error) ? <UsageNotice state={state} /> : <p className="account-section-footer" role="status">
      {accountUnavailable ? "Usage is unavailable until your account can be checked."
        : signedIn ? "No usage limits were reported for this account." : "Sign in with ChatGPT to view usage."}
    </p>}
  </AccountSection>;
  const groups = accountUsageGroups(state.value);
  if (!groups.length) return <AccountSection title="General usage limits"><p className="account-section-footer">No usage limits were reported for this account.</p></AccountSection>;
  return <>{groups.map((group) => <AccountSection key={group.key}
    title={group.limit.limitName ? `${group.label} usage limits` : "General usage limits"}
    actions={group.limit.rateLimitReachedType || group.limit.spendControlReached ? <span className="account-limit-reached">Limit reached</span> : undefined}>
    <div className="account-row-list account-usage-rows">
      {group.windows.filter((row) => row.reported).map((row) => <OcSettingsRow key={row.key} className="account-usage-row" label={row.label}
        control={<AccountRemainingProgress remaining={row.remaining} label={`${group.label}: ${row.label} remaining`}
          description={accountResetTime(row.resetsAt, row.durationMins)} />} />)}
      {group.limit.individualLimit ? <OcSettingsRow className="account-usage-row" label="Monthly usage limit"
        control={group.limit.individualLimit.limit === "unlimited"
          ? <span className="account-value">Unlimited · {accountIndividualUsage(group.limit.individualLimit)}</span>
          : <AccountRemainingProgress remaining={group.limit.individualLimit.remainingPercent} label={`${group.label}: monthly usage remaining`} suffix="remaining"
            description={<>{accountResetTime(group.limit.individualLimit.resetsAt, 43_200)} · {accountIndividualUsage(group.limit.individualLimit)}</>} />} /> : null}
      {group.limit.credits ? <OcSettingsRow label="Credit balance" control={<span className="account-value">
        {group.limit.credits.unlimited ? "Unlimited" : group.limit.credits.balance ?? (group.limit.credits.hasCredits ? "Unavailable" : "None")}
      </span>} /> : null}
      {!group.windows.some((row) => row.reported) && !group.limit.individualLimit && !group.limit.credits
        ? <p className="account-inline-notice">No usage limits were reported for this account.</p> : null}
    </div>
    <p className="account-section-footer">Shared by applications and Homes using this ChatGPT account.
      {state.loading ? <> <OcLoadingText label="Refreshing usage…" /></> : <span> Updated {new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format(new Date(state.value!.observedAtMs))}</span>}
    </p>
  </AccountSection>)}</>;
}
