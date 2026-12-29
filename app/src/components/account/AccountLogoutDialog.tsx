import { useId, useRef } from "react";
import type { OctopusChatgptAccount } from "../../electron";
import { OcButton, OcDialog, OcIconButton } from "../../design-system/components";
import "./account.css";
import { useTranslate } from "../../i18n/I18nProvider";

export function AccountLogoutDialog({ account, open, busy, onClose, onConfirm }:
  { account: OctopusChatgptAccount | null; open: boolean; busy: boolean; onClose: () => void; onConfirm: () => void }) {
  const t = useTranslate();
  const titleId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  return <OcDialog open={open} onClose={onClose} busy={busy} size="narrow" ariaLabelledBy={titleId} initialFocusRef={cancelRef}>
    <form className="account-logout-form" onSubmit={(event) => {
      event.preventDefault();
      if (busy || !account?.signedIn) return;
      onClose();
      onConfirm();
    }}>
      <header className="account-logout-header">
        <h2 id={titleId}>{t("account.logoutDialog.title")}</h2>
        {account?.email ? <p title={account.email}>{t("account.logoutDialog.signedInAs", { email: account.email })}</p> : null}
        <OcIconButton className="account-logout-close" glyph="close" label={t("account.logoutDialog.closeDialog")} onClick={onClose} disabled={busy} variant="ghost" />
      </header>
      <div className="account-logout-description">
        <p>{t("account.logoutDialog.needSignIn")}</p>
        <p>{t("account.logoutDialog.sharedCredential", { path: account?.credentialHome ?? t("account.logoutDialog.nativeCredentialLocation") })}</p>
        <p>{t("account.logoutDialog.homeKept")}</p>
      </div>
      <footer className="account-logout-actions">
        <OcButton buttonRef={cancelRef} variant="ghost" onClick={onClose} disabled={busy}>{t("account.logoutDialog.cancel")}</OcButton>
        <OcButton type="submit" tone="danger" disabled={busy || !account?.signedIn}>{t("account.logoutDialog.logOut")}</OcButton>
      </footer>
    </form>
  </OcDialog>;
}
