'use strict';

/**
 * Authoritative active desktop shell locale state and userData cache persistence
 * (ported from upstream apps/desktop/src/locale-cache.ts).
 */

const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteFileSync } = require('../shared/fs-safe');
const { resolveDesktopLocale, resolveDesktopStartupLocale } = require('./desktop-locale');

/** @type {import('./desktop-locale').DesktopLocale} */
let activeLocale = resolveDesktopLocale('en');

/**
 * Read the last confirmed language without requiring Host settings.
 * @param {string} userData - Electron userData directory.
 * @returns {import('./desktop-locale').DesktopLocaleId | undefined}
 */
function readDesktopLocaleCache(userData) {
  if (typeof userData !== 'string' || userData.trim() === '') return undefined;
  try {
    const value = fs.readFileSync(path.join(userData, 'desktop', 'locale-cache'), 'utf8').trim();
    const locale = resolveDesktopLocale(value);
    if (locale.id === value) return locale.id;
    throw new Error('expected a canonical Desktop locale id');
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== 'ENOENT') {
      console.warn('desktop locale cache: using system language because the cache could not be read', error);
    }
    return undefined;
  }
}

/**
 * Remember a confirmed language; write failure leaves the active language unchanged.
 * @param {string} userData - Electron userData directory.
 * @param {import('./desktop-locale').DesktopLocaleId} localeId
 */
function writeDesktopLocaleCache(userData, localeId) {
  if (typeof userData !== 'string' || userData.trim() === '') return;
  try {
    const directory = path.join(userData, 'desktop');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    atomicWriteFileSync(path.join(directory, 'locale-cache'), `${localeId}\n`, { mode: 0o600 });
  } catch (error) {
    console.warn('desktop locale cache: language could not be saved for the next startup', error);
  }
}

/**
 * Read ordered operating-system languages from Electron's app object.
 * @param {{ getPreferredSystemLanguages?: () => string[], getLocale?: () => string } | null | undefined} appLike
 * @returns {string[]}
 */
function readSystemLanguages(appLike) {
  /** @type {string[]} */
  const languages = [];
  try {
    const preferred = appLike?.getPreferredSystemLanguages?.();
    if (Array.isArray(preferred)) {
      for (const item of preferred) {
        if (typeof item === 'string' && item.trim() !== '') languages.push(item.trim());
      }
    }
  } catch { /* pre-ready */ }
  if (languages.length === 0) {
    try {
      const single = appLike?.getLocale?.();
      if (typeof single === 'string' && single.trim() !== '') languages.push(single.trim());
    } catch { /* pre-ready */ }
  }
  return languages;
}

/**
 * Return the authoritative active desktop shell locale.
 * @returns {import('./desktop-locale').DesktopLocale}
 */
function getActiveDesktopLocale() {
  return activeLocale;
}

/**
 * Initialize the active desktop locale from saved preference, persisted userData
 * cache, and ordered operating-system languages.
 * @param {{ userData?: string, preference?: string | null, languages?: readonly string[] }} [options]
 * @returns {import('./desktop-locale').DesktopLocale}
 */
function initActiveDesktopLocale({ userData, preference = null, languages = [] } = {}) {
  const cached = userData ? readDesktopLocaleCache(userData) : undefined;
  activeLocale = resolveDesktopStartupLocale(preference || cached || null, languages);
  return activeLocale;
}

/**
 * Update the active desktop locale from an explicit locale string (e.g. Web UI
 * onChange). Unsupported or malformed values fall back safely to English.
 * @param {unknown} nextLocale
 * @param {{ userData?: string, persist?: boolean }} [options]
 * @returns {{ locale: import('./desktop-locale').DesktopLocale, changed: boolean }}
 */
function setActiveDesktopLocale(nextLocale, { userData, persist = true } = {}) {
  const resolved = resolveDesktopLocale(nextLocale);
  if (persist && userData) {
    writeDesktopLocaleCache(userData, resolved.id);
  }
  const changed = resolved.id !== activeLocale.id;
  activeLocale = resolved;
  return { locale: resolved, changed };
}

module.exports = {
  readDesktopLocaleCache,
  writeDesktopLocaleCache,
  readSystemLanguages,
  getActiveDesktopLocale,
  initActiveDesktopLocale,
  setActiveDesktopLocale,
};
