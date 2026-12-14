import { useCallback, useEffect, useRef, useState } from "react";
import { canRequestCapture, mediaPermission, mediaPermissionError, type CaptureDevice, type MediaSettingsPage } from "./clientMediaAccess";
import type { OctopusMediaAccess } from "./electron";
import { appToast, type AppToastAction } from "./toasts";

export function systemSettingsAction(page?: MediaSettingsPage): AppToastAction | undefined {
  const open = window.octopusTransport?.openSystemSettings;
  if (!page || !open) return;
  return {
    label: page === "notifications" ? "Open notification settings" : `Open ${page} settings`,
    onSelect: () => { void open(page).catch(() => appToast.danger("Couldn't open system settings. Open them manually and try again.")); },
  };
}

export function useMediaPermission(device: CaptureDevice, enabled = true) {
  const [permission, setPermission] = useState<OctopusMediaAccess | null>(null);
  const [requesting, setRequesting] = useState(false);
  const generation = useRef(0);
  const pending = useRef(false);
  const check = useCallback(async (request: boolean) => {
    if (!enabled || pending.current) return;
    const current = ++generation.current;
    if (request) {
      pending.current = true;
      setRequesting(true);
    }
    try {
      const result = await mediaPermission(device, request);
      if (current === generation.current) setPermission(result);
    } catch {
      if (current === generation.current) {
        setPermission(null);
        appToast.danger(`Couldn't check ${device} access. Try again.`);
      }
    } finally {
      if (request && current === generation.current) {
        pending.current = false;
        setRequesting(false);
      }
    }
  }, [device, enabled]);

  useEffect(() => {
    setPermission(null);
    setRequesting(false);
    if (!enabled) return;
    const refresh = () => { void check(false); };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      generation.current++;
      pending.current = false;
      window.removeEventListener("focus", refresh);
    };
  }, [check, enabled]);

  const status = permission?.status;
  const granted = enabled && permission?.granted === true;
  const canCapture = enabled && permission !== null && canRequestCapture(permission);
  const canPrompt = status === "not-determined" && window.octopusTransport?.platform === "darwin";
  const issue = enabled && permission && !canCapture && !canPrompt ? mediaPermissionError(device, permission.status) : null;
  const label = status === "browser-managed" ? "Browser managed" : granted ? "Allowed"
    : status === "restricted" ? "Restricted" : status === "denied" ? "Denied"
    : canPrompt ? "Not requested" : "Not reported";
  const action = canPrompt ? { label: requesting ? "Requesting…" : `Allow ${device} access`, onSelect: () => { void check(true); } }
    : systemSettingsAction(issue?.settings);
  return { permission, granted, canCapture, label, issue, requesting, action };
}

export function useMediaDevices(mode: "off" | "outputs" | "all") {
  const [devices, setDevices] = useState<MediaDeviceInfo[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    setDevices(null);
    setError("");
    if (mode === "off") return;
    const media = navigator.mediaDevices;
    if (!media?.enumerateDevices) {
      setError("Media devices are unavailable in this client.");
      return;
    }
    let generation = 0;
    const refresh = () => {
      const current = ++generation;
      void media.enumerateDevices().then((result) => {
        if (current !== generation) return;
        setDevices(mode === "outputs" ? result.filter((item) => item.kind === "audiooutput") : result);
        setError("");
      }, () => {
        if (current !== generation) return;
        setDevices(null);
        setError("Octopus couldn't list media devices.");
      });
    };
    refresh();
    window.addEventListener("focus", refresh);
    media.addEventListener("devicechange", refresh);
    return () => {
      generation++;
      window.removeEventListener("focus", refresh);
      media.removeEventListener("devicechange", refresh);
    };
  }, [mode]);
  return { devices, error };
}
