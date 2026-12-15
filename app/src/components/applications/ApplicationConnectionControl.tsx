import { useRef, useState } from "react";
import { OcButton, OcMenuItem, cx } from "../../design-system/components";
import { OcDropdown } from "../../design-system/OcDropdown";
import { Glyph } from "../IconGlyphs";
import { OctopusSpinner } from "../navigation/OctopusSpinner";
import { useTranslate } from "../../i18n/I18nProvider";
import type { ApplicationConnectMode } from "./ApplicationConnectDialog";
import type { ApplicationConnectionSummary } from "./applicationModel";

export function ApplicationConnectionControl({
  connectAvailable,
  disconnecting,
  name,
  onCheck,
  onConnect,
  onDisconnect,
  placement,
  summary,
}: {
  connectAvailable: boolean;
  disconnecting: boolean;
  name: string;
  onCheck: () => void;
  onConnect: (mode: ApplicationConnectMode) => void;
  onDisconnect: () => void;
  placement: "card" | "detail";
  summary: ApplicationConnectionSummary;
}) {
  const t = useTranslate();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const unavailableTitle = connectAvailable ? undefined : t("applications.connectionControl.desktopOnly");
  if (summary.status === "none") return null;
  if (summary.status === "checking") {
    return (
      <OcButton aria-label={t("applications.connectionControl.checkingConnection", { name })} className="shrink-0 justify-center" disabled size="sm" variant="outline">
        <OctopusSpinner className="icon-xxs" />
      </OcButton>
    );
  }
  if (summary.status === "not_connected" && !disconnecting) {
    return (
      <OcButton
        aria-label={t("applications.connectionControl.connectName", { name })}
        className="shrink-0"
        disabled={!connectAvailable}
        onClick={(event) => {
          event.stopPropagation();
          onConnect("connect");
        }}
        size="sm"
        title={unavailableTitle}
        variant={placement === "detail" ? "primary" : "outline"}
      >
        {t("applications.connectionControl.connect")}
      </OcButton>
    );
  }
  const manage = summary.manage;
  const disconnectable = summary.moduleInterfaces.length > 0
    || summary.fields.some((field) => field.private_saved && summary.fieldInterfaces.includes(field.interface_id));
  const label = disconnecting
    ? t("applications.connectionControl.disconnecting")
    : summary.status === "connected"
      ? t("applications.connectionControl.connected")
      : summary.status === "expired"
        ? t("applications.connectionControl.reconnectRequired")
        : t("applications.connectionControl.connectionIssue");
  return (
    <>
      <OcButton
        aria-busy={disconnecting || undefined}
        aria-label={t("applications.connectionControl.statusAria", { name, label })}
        buttonRef={triggerRef}
        className="shrink-0 gap-1.5 text-sm"
        disabled={disconnecting}
        onClick={(event) => {
          event.stopPropagation();
          setMenuOpen(true);
        }}
        size="sm"
        title={summary.status === "error" ? summary.message : undefined}
        variant="outline"
      >
        <span className="flex items-center gap-1.5">
          {disconnecting ? <OctopusSpinner className="icon-xxs" /> : (
            <span aria-hidden="true" className={cx(
              "size-1.5 shrink-0 rounded-full",
              summary.status === "connected" ? "bg-token-charts-green" : summary.status === "expired" ? "bg-token-charts-orange" : "bg-token-charts-red",
            )} />
          )}
          {label}
          {disconnecting ? null : <Glyph className="icon-2xs shrink-0 text-token-description-foreground" name="chevronDown" size={12} />}
        </span>
      </OcButton>
      <OcDropdown align="end" anchorRef={triggerRef} contentWidth="menu" onOpenChange={setMenuOpen} open={menuOpen}>
        {summary.status === "error" ? (
          <OcMenuItem label={t("applications.connectionControl.checkAgain")} leadingIcon="retry" onClick={() => { setMenuOpen(false); onCheck(); }} role="menuitem" />
        ) : null}
        {manage ? (
          <OcMenuItem
            label={manage.label}
            leadingIcon="openExternal"
            onClick={() => { setMenuOpen(false); window.open(manage.url, "_blank", "noopener,noreferrer"); }}
            role="menuitem"
          />
        ) : null}
        <OcMenuItem
          disabled={!connectAvailable}
          label={t("applications.connectionControl.reconnect")}
          leadingIcon="refresh"
          onClick={() => { setMenuOpen(false); onConnect("reconnect"); }}
          role="menuitem"
        />
        <OcMenuItem
          disabled={!connectAvailable || !disconnectable}
          label={t("applications.connectionControl.disconnect")}
          leadingIcon="logOut"
          onClick={() => { setMenuOpen(false); onDisconnect(); }}
          role="menuitem"
          tone="danger"
        />
      </OcDropdown>
    </>
  );
}
