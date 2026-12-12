import { useEffect, useState } from "react";
import { OcButton, OcCard, OcDialog, OcDialogFooter, OcDialogHeader, OcGroup, OcSettingsRow, OcStatus, OcSwitch } from "../../design-system/components";
import { OcLoadingRows } from "../../design-system/LoadingSkeleton";
import { Glyph } from "../IconGlyphs";
import { useWindowsComputerUse } from "../shell/WindowsComputerUse";
import { SettingsHeading } from "./SettingsHeading";
import { SavedApplicationPermissionsSection } from "./SavedPermissionsSection";
import { settingsTargetProps } from "./settingsCatalog";

type ComputerUseStatus = { enabled: boolean; ready: boolean; permissions: Array<{ kind: "screen_capture" | "accessibility"; status: string }> };

export function ComputerUseSettingsSection() {
  return window.octopusTransport?.platform === "win32" ? <WindowsComputerUseSettings /> : <MacComputerUseSettings />;
}

function WindowsComputerUseSettings() {
  const control = useWindowsComputerUse();
  const [removingId, setRemovingId] = useState("");
  const status = control?.status;
  const removing = status?.saved.find(app => app.appId === removingId);
  const busy = Boolean(control?.busy);
  const send = control?.send;
  useEffect(() => {
    if (send) void send({ operation: "status" });
  }, [send]);
  return <section className="settings-section">
    <SettingsHeading title="Computer use" description="Let Octopus open Windows apps, see their windows and use the mouse and keyboard in the foreground." />
    <OcGroup title="Control">
      <OcCard {...settingsTargetProps("computer-use.setup")}>
        <OcSettingsRow label={<span className="flex items-center gap-3"><Glyph name="desktop" size={20} />Any App</span>}
          description="Turn this on, then ask Home or a task with Desktop Session to work in an app. Review requests to open an app or control its windows in that task."
          control={<OcSwitch label="Enable Computer use" checked={status?.enabled ?? false} disabled={busy || !status}
            onCheckedChange={enabled => void send?.({ operation: enabled ? "enable" : "disable" })} />} />
        {status?.enabled ? <OcSettingsRow label="Stop computer use"
          description="Press Esc or choose Stop to turn off computer control. Turn it back on here when you are ready. Saved permissions stay in place."
          control={<OcButton tone="danger" variant="secondary" disabled={control?.busy === "stop"}
            onClick={() => void send?.({ operation: "stop" })}>Stop</OcButton>} /> : null}
        {!control || control.error ? <OcSettingsRow label={status ? "Check computer use" : "Computer use unavailable"}
          description={<span role="alert">{control?.error || "Open Computer use in the Live window."}</span>}
          control={control ? <div className="settings-inline-actions">
            {!status ? <OcButton onClick={control.openDrivers} variant="secondary">Drivers</OcButton> : null}
            <OcButton disabled={busy} onClick={() => void control.send({ operation: "status" })} variant="ghost">Check status</OcButton>
          </div> : undefined} /> : null}
      </OcCard>
    </OcGroup>
    <OcGroup title="Always-allowed apps" description="Remove an app to ask again the next time Octopus needs access.">
      <OcCard {...settingsTargetProps("access.application-permissions")}>
        {!status ? !control || control.error ? <OcSettingsRow label="Application permissions unavailable" /> : <OcLoadingRows label="Loading apps…" />
          : status.saved.length === 0 ? <OcSettingsRow label="None yet" />
          : status.saved.map(app => <OcSettingsRow key={app.appId} label={<bdi>{app.name}</bdi>}
            description={<>{app.permissions.map(permission => permission === "launch" ? "Open app" : "View and control windows").join(" · ")}
              <bdi className="block break-all">{app.path}</bdi></>}
            control={<OcButton disabled={busy} onClick={() => setRemovingId(app.appId)} variant="ghost">Remove</OcButton>} />)}
      </OcCard>
    </OcGroup>
    <OcDialog open={Boolean(removing)} onClose={() => { if (!busy) setRemovingId(""); }} size="compact" busy={busy}>
      <OcDialogHeader title={`Remove “${removing?.name ?? ""}” from always-allowed apps?`}
        description="This removes all saved permissions for this app." />
      <OcDialogFooter>
        <OcButton disabled={busy} onClick={() => setRemovingId("")} variant="ghost">Cancel</OcButton>
        <OcButton disabled={busy || !removing} tone="danger" variant="primary" onClick={() => {
          if (!removing) return;
          setRemovingId("");
          void send?.({ operation: "revoke", appId: removing.appId });
        }}>Remove</OcButton>
      </OcDialogFooter>
    </OcDialog>
  </section>;
}

function MacComputerUseSettings() {
  const [status, setStatus] = useState<ComputerUseStatus | null>(null);
  const [error, setError] = useState<{ title: string; detail: string } | null>(null);
  const [readError, setReadError] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (busy) return;
    let latest = 0;
    const read = async () => {
      const request = ++latest;
      try {
        if (!window.octopusTransport?.desktopComputerUseSettings) throw new Error("Computer Use Settings is unavailable.");
        const value = await window.octopusTransport.desktopComputerUseSettings({ operation: "status" });
        if (latest === request) { setStatus(value); setReadError(""); }
      } catch (failure) { if (latest === request) { setStatus(null); setReadError(failure instanceof Error ? failure.message : String(failure)); } }
    };
    void read();
    const refresh = () => { void read(); };
    window.addEventListener("focus", refresh);
    return () => { ++latest; window.removeEventListener("focus", refresh); };
  }, [busy, revision]);

  async function configure(enabled?: boolean) {
    if (busy) return;
    setBusy(true); setError(null);
    let opening = enabled === undefined;
    try {
      const settings = window.octopusTransport?.desktopComputerUseSettings;
      if (!settings) throw new Error("Computer Use Settings is unavailable.");
      if (enabled !== undefined) {
        const value = await settings({ operation: "set_enabled", enabled });
        setStatus(value);
        if (!value.enabled || value.ready) return;
      }
      opening = true;
      const result = await settings({ operation: "setup" });
      if (!result?.opened) throw new Error("The permissions window did not open.");
    } catch (failure) {
      setError({
        title: opening ? "Could not open macOS permissions." : enabled ? "Could not confirm computer use is on." : "Could not confirm computer use stopped.",
        detail: failure instanceof Error ? failure.message : String(failure),
      });
    } finally { setBusy(false); setRevision(value => value + 1); }
  }

  return <section className="settings-section">
    <SettingsHeading title="Computer use" description="Manage how Octopus uses other applications on your computer." />
    <OcGroup title="Control">
      <OcCard {...settingsTargetProps("computer-use.setup")}>
        <OcSettingsRow label={<span className="flex items-center gap-3"><Glyph name="desktop" size={20} />Any App</span>}
          description="Let Octopus use apps on your computer. You choose which apps it can access."
          control={<div className="settings-inline-actions">
            <OcSwitch label="Enable Computer use" checked={status?.enabled ?? false} disabled={busy || !status} onCheckedChange={enabled => void configure(enabled)} />
          </div>} />
        {status?.enabled ? <OcSettingsRow label="macOS permissions" description={status.ready ? "Screen Recording and Accessibility are allowed. Each task checks its own access and may ask for Automation to show app previews." : "Allow Screen Recording and Accessibility before starting a task."}
          control={<OcButton disabled={busy} onClick={() => void configure()} variant="secondary">{busy ? "Opening…" : "Manage"}</OcButton>} /> : null}
        {status?.permissions.map(permission => <OcSettingsRow key={permission.kind}
          label={permission.kind === "screen_capture" ? "Screen Recording" : "Accessibility"}
          control={<OcStatus label={permission.status === "granted" ? "Allowed" : "Off"} tone={permission.status === "granted" ? "success" : "muted"} />} />)}
      </OcCard>
      {error || readError ? <div className="px-3 text-sm text-token-description-foreground" role="alert">
        <p>{error?.title ?? "Computer use is unavailable."}</p>
        <details><summary>Error details</summary>{error ? <p>{error.detail}</p> : null}{readError ? <p>{readError}</p> : null}</details>
        <OcButton disabled={busy} onClick={() => { setError(null); setRevision(value => value + 1); }} variant="ghost" size="sm">Check status</OcButton></div> : null}
    </OcGroup>
    <SavedApplicationPermissionsSection />
  </section>;
}
