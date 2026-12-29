import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { zh, type I18nKey } from './zh';
import { en } from './en';

export type Locale = 'zh' | 'en';

const CATALOGS: Record<Locale, Record<I18nKey, string>> = { zh, en };

function normalizeLocale(raw: unknown): Locale {
  return String(raw ?? '').trim().toLowerCase().startsWith('en') ? 'en' : 'zh';
}

function resolveInitialLocale(): Locale {
  if (typeof window !== 'undefined') {
    try {
      const params = new URLSearchParams(window.location.search);
      const q = params.get('locale');
      if (q) return normalizeLocale(q);
    } catch {
      // Ignore malformed query strings.
    }
    const shellI18n = (window as unknown as { shellI18n?: { getLocale?: () => string } }).shellI18n;
    if (shellI18n?.getLocale) {
      return normalizeLocale(shellI18n.getLocale());
    }
    const htmlLang = document.documentElement.lang;
    if (htmlLang) return normalizeLocale(htmlLang);
  }
  return 'zh';
}

export function interpolate(template: string, vars?: Record<string, unknown>): string {
  if (!vars) return template;
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name) => (
    Object.prototype.hasOwnProperty.call(vars, name) && vars[name] !== undefined && vars[name] !== null
      ? String(vars[name])
      : match
  ));
}

export type TFunction = (key: I18nKey, vars?: Record<string, unknown>) => string;

interface I18nContextValue {
  locale: Locale;
  setLocale: (next: Locale) => void;
  t: TFunction;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(resolveInitialLocale);

  const applyDomLocale = useCallback((loc: Locale) => {
    document.documentElement.lang = loc === 'en' ? 'en' : 'zh-CN';
    document.documentElement.dataset.locale = loc;
    const shellI18n = (window as unknown as { shellI18n?: { setLocale?: (l: Locale) => void } }).shellI18n;
    if (shellI18n?.setLocale) {
      try {
        shellI18n.setLocale(loc);
      } catch {
        // Ignore bridge errors.
      }
    }
  }, []);

  const setLocale = useCallback((next: Locale) => {
    const normalized = normalizeLocale(next);
    setLocaleState(normalized);
    applyDomLocale(normalized);
  }, [applyDomLocale]);

  useEffect(() => {
    applyDomLocale(locale);
  }, [locale, applyDomLocale]);

  useEffect(() => {
    const shell = (window as unknown as { shell?: { onLocale?: (cb: (l: string) => void) => (() => void) | void } }).shell;
    if (typeof shell?.onLocale !== 'function') return;
    const unsub = shell.onLocale((incoming) => {
      setLocale(normalizeLocale(incoming));
    });
    return () => {
      if (typeof unsub === 'function') unsub();
    };
  }, [setLocale]);

  const t = useCallback<TFunction>((key, vars) => {
    const catalog = CATALOGS[locale] ?? zh;
    const template = catalog[key] ?? zh[key] ?? key;
    return interpolate(template, vars);
  }, [locale]);

  const value = useMemo<I18nContextValue>(() => ({ locale, setLocale, t }), [locale, setLocale, t]);
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    throw new Error('useI18n must be used inside I18nProvider');
  }
  return ctx;
}

export type { I18nKey };
