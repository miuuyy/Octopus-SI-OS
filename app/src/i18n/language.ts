import { useSyncExternalStore } from "react";
import {
  isInterfaceLanguage,
  resolveLocale,
  type InterfaceLanguage,
  type ResolvedLocale,
} from "./catalog";

const STORAGE_KEY = "octopus.interface-language.v1";

const listeners = new Set<() => void>();

function readStored(): InterfaceLanguage {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return isInterfaceLanguage(raw) ? raw : "system";
  } catch {
    return "system";
  }
}

let current: InterfaceLanguage = readStored();

function syncInterfaceLanguageToMain(language: InterfaceLanguage): void {
  if (typeof window === "undefined") return;
  try {
    const request = window.octopusTransport?.setInterfaceLanguage?.(language);
    if (request && typeof request.catch === "function") void request.catch(() => undefined);
  } catch {
    void 0;
  }
}

syncInterfaceLanguageToMain(current);

function systemLanguage(): string | undefined {
  return typeof navigator === "undefined" ? undefined : navigator.language;
}

export function getInterfaceLanguage(): InterfaceLanguage {
  return current;
}

export function resolveInterfaceLocale(): ResolvedLocale {
  return resolveLocale(current, systemLanguage());
}

export function setInterfaceLanguage(next: InterfaceLanguage): InterfaceLanguage {
  if (!isInterfaceLanguage(next)) return current;
  current = next;
  try {
    window.localStorage.setItem(STORAGE_KEY, current);
  } catch {
    void 0;
  }
  applyDocumentLanguage();
  syncInterfaceLanguageToMain(current);
  for (const listener of [...listeners]) listener();
  return current;
}

export function applyDocumentLanguage(): void {
  if (typeof document === "undefined") return;
  document.documentElement.lang = resolveInterfaceLocale();
}

export function useInterfaceLanguage(): InterfaceLanguage {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getInterfaceLanguage,
    () => "system" as InterfaceLanguage,
  );
}
