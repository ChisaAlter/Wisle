'use strict';

/**
 * Last confirmed shell language cache and `__DSH_LOCALE__` IPC bridge.
 * Ported from upstream `vendor/deepseek-harness/apps/desktop/src/locale-cache.ts`
 * and `main.ts` (`localeBootstrap` / `localeChanged`).
 */

const fs = require('node:fs');
const path = require('node:path');
const { createRegisterIpc } = require('./ipc-register');
const { createHarnessOwnerAssert } = require('./file-drag-name');

const LOCALE_BOOTSTRAP_CHANNEL = 'shell:locale-bootstrap';
const LOCALE_CHANGED_CHANNEL = 'shell:locale-changed';

const SUPPORTED_CLIENT_LOCALES = Object.freeze(/** @type {Record<string, string>} */ ({
  en: 'en',
  zh: 'zh-CN',
  ja: 'ja',
  es: 'es',
  fr: 'fr',
  de: 'de',
  ru: 'ru',
  pt: 'pt',
}));

/**
 * Normalize a locale tag to one of the canonical upstream Desktop locale ids.
 * @param {string} locale
 * @returns {string}
 */
function canonicalDesktopLocaleId(locale) {
  const primary = String(locale || '').toLowerCase().split(/[-_]/)[0];
  if (primary && Object.hasOwn(SUPPORTED_CLIENT_LOCALES, primary)) {
    return SUPPORTED_CLIENT_LOCALES[primary];
  }
  return 'en';
}

/**
 * Read the last confirmed language without requiring Host settings.
 * @param {string} userData - Electron userData directory.
 * @returns {string | undefined} Cached canonical locale id, or undefined when missing/invalid.
 */
function readDesktopLocaleCache(userData) {
  try {
    const value = fs.readFileSync(path.join(userData, 'desktop', 'locale-cache'), 'utf8').trim();
    const canonical = canonicalDesktopLocaleId(value);
    if (canonical === value) return canonical;
    throw new Error('expected a canonical Desktop locale id');
  } catch (error) {
    if ((/** @type {{ code?: string } | null} */ (error))?.code !== 'ENOENT') {
      console.warn('desktop locale cache: using system language because the cache could not be read', error);
    }
    return undefined;
  }
}

/**
 * Remember a confirmed language; write failure leaves the active language unchanged.
 * @param {string} userData - Electron userData directory.
 * @param {string} locale - Language confirmed by Host settings or the owned renderer.
 */
function writeDesktopLocaleCache(userData, locale) {
  try {
    const canonical = canonicalDesktopLocaleId(locale);
    const directory = path.join(userData, 'desktop');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(directory, 'locale-cache'), `${canonical}\n`, { mode: 0o600 });
  } catch (error) {
    console.warn('desktop locale cache: language could not be saved for the next startup', error);
  }
}

/**
 * Read preferred OS languages from Electron's `app`.
 * @param {{ getPreferredSystemLanguages?: () => string[], getLocale?: () => string }} electronApp
 * @returns {string[]}
 */
function readSystemLanguages(electronApp) {
  try {
    if (typeof electronApp?.getPreferredSystemLanguages === 'function') {
      const list = electronApp.getPreferredSystemLanguages();
      if (Array.isArray(list) && list.length > 0) return list.filter((item) => typeof item === 'string' && item.trim() !== '');
    }
  } catch { /* pre-ready or unsupported */ }
  try {
    if (typeof electronApp?.getLocale === 'function') {
      const single = electronApp.getLocale();
      if (typeof single === 'string' && single.trim() !== '') return [single];
    }
  } catch { /* pre-ready */ }
  return ['en'];
}

/**
 * Register `shell:locale-bootstrap` and `shell:locale-changed` for the harness main frame.
 * @param {{
 *   ipcMain: any,
 *   app: { getPath: (name: 'userData') => string, getPreferredSystemLanguages?: () => string[], getLocale?: () => string },
 *   getView: () => any,
 *   getOrigin: () => string | undefined,
 *   readPreference?: () => Promise<string | null | undefined> | string | null | undefined,
 *   onLocaleChanged?: (localeId: string) => void,
 * }} options
 */
function installLocaleBridgeIpc({
  ipcMain,
  app,
  getView,
  getOrigin,
  readPreference,
  onLocaleChanged,
}) {
  const assertOwner = createHarnessOwnerAssert({ getView, getOrigin, label: 'dshd locale' });
  const register = createRegisterIpc(ipcMain);

  register({
    channel: LOCALE_BOOTSTRAP_CHANNEL,
    authorize: assertOwner,
    handler: async () => {
      const languages = readSystemLanguages(app);
      /** @type {string | null} */
      let preference = null;
      if (typeof readPreference === 'function') {
        try {
          const resolved = await readPreference();
          if (typeof resolved === 'string' && resolved.trim() !== '') {
            preference = resolved.trim();
          }
        } catch {
          // Fall back to the persisted cache if Host settings are not yet ready.
        }
      }
      if (preference === null) {
        const cached = readDesktopLocaleCache(app.getPath('userData'));
        if (cached !== undefined) preference = cached;
      }
      return { languages, preference };
    },
  });

  register({
    channel: LOCALE_CHANGED_CHANNEL,
    authorize: assertOwner,
    handler: (/** @type {any} */ _event, /** @type {unknown} */ next) => {
      const canonical = canonicalDesktopLocaleId(String(next));
      writeDesktopLocaleCache(app.getPath('userData'), canonical);
      onLocaleChanged?.(canonical);
    },
  });
}

module.exports = {
  canonicalDesktopLocaleId,
  readDesktopLocaleCache,
  writeDesktopLocaleCache,
  installLocaleBridgeIpc,
};
