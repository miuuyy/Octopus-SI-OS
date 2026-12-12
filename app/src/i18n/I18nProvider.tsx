import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useMemo,
  type ReactNode,
} from "react";
import {
  formatMessage,
  type MessageKey,
  type ResolvedLocale,
} from "./catalog";
import { applyDocumentLanguage, resolveInterfaceLocale, useInterfaceLanguage } from "./language";

export type Translate = (
  key: MessageKey,
  params?: Readonly<Record<string, string | number>>,
) => string;

type I18nValue = Readonly<{
  locale: ResolvedLocale;
  t: Translate;
}>;

const I18nContext = createContext<I18nValue | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const language = useInterfaceLanguage();
  const locale = useMemo<ResolvedLocale>(() => resolveInterfaceLocale(), [language]);
  const value = useMemo<I18nValue>(() => ({
    locale,
    t: (key, params) => formatMessage(locale, key, params),
  }), [locale]);
  useEffect(() => {
    applyDocumentLanguage();
  }, [locale]);
  return createElement(I18nContext.Provider, { value }, children);
}

export function useI18n(): I18nValue {
  const value = useContext(I18nContext);
  if (!value) throw new Error("I18nProvider is required for localized client surfaces.");
  return value;
}

/**
 * Components may render outside the provider (isolated harnesses, a surface
 * mounted before boot). Those fall back to the English catalog instead of
 * failing closed, while `useI18n()` still throws for code that needs the
 * resolved locale.
 */
export function useTranslate(): Translate {
  const value = useContext(I18nContext);
  return value ? value.t : (key, params) => formatMessage("en", key, params);
}
