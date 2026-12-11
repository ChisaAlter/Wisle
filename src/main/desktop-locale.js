'use strict';

/** Typed shell copy for all eight shipped languages owned by the Electron shell. */

const en = require('./desktop-locales/en');
const zh = require('./desktop-locales/zh');
const ja = require('./desktop-locales/ja');
const es = require('./desktop-locales/es');
const fr = require('./desktop-locales/fr');
const de = require('./desktop-locales/de');
const ru = require('./desktop-locales/ru');
const pt = require('./desktop-locales/pt');

const dictionaries = Object.freeze({ en, zh, ja, es, fr, de, ru, pt });

/** Supported canonical primary locale keys shipped by the desktop shell. */
const SUPPORTED_LOCALES = Object.freeze(/** @type {const} */ (['en', 'zh', 'ja', 'es', 'fr', 'de', 'ru', 'pt']));

/**
 * @typedef {'en' | 'zh-CN' | 'ja' | 'es' | 'fr' | 'de' | 'ru' | 'pt'} DesktopLocaleId
 * @typedef {Readonly<Record<keyof typeof en, string>>} DesktopMessages
 * @typedef {{ id: DesktopLocaleId, messages: DesktopMessages }} DesktopLocale
 */

/**
 * Extract the lowercased primary language subtag from a BCP-47 or underscore tag.
 * @param {unknown} value
 * @returns {string}
 */
function primarySubtag(value) {
  if (typeof value !== 'string') return '';
  return value.trim().toLowerCase().split(/[-_]/u)[0] || '';
}

/**
 * Resolve a locale string to one shipped Desktop dictionary.
 * Unsupported or malformed values fall back safely to English.
 * @param {unknown} locale
 * @returns {DesktopLocale}
 */
function resolveDesktopLocale(locale) {
  const primary = primarySubtag(locale);
  if (primary !== '' && Object.hasOwn(dictionaries, primary)) {
    const key = /** @type {keyof typeof dictionaries} */ (primary);
    return {
      id: key === 'zh' ? 'zh-CN' : key,
      messages: dictionaries[key],
    };
  }
  return { id: 'en', messages: en };
}

/**
 * Choose a built-in dictionary from the shared preference, then ordered OS languages.
 * @param {string | null | undefined} preference - explicit locale.preference, or null when no language was selected.
 * @param {readonly string[] | null | undefined} languages - operating-system languages in preference order.
 * @returns {DesktopLocale} the supported dictionary, falling back to English.
 */
function resolveDesktopStartupLocale(preference, languages) {
  const selected = primarySubtag(preference);
  if (selected !== '' && Object.hasOwn(dictionaries, selected)) {
    return resolveDesktopLocale(selected);
  }
  if (Array.isArray(languages)) {
    for (const language of languages) {
      const primary = primarySubtag(language);
      if (primary !== '' && Object.hasOwn(dictionaries, primary)) {
        return resolveDesktopLocale(primary);
      }
    }
  }
  return resolveDesktopLocale('en');
}

/**
 * Replace named placeholders in one locale-owned message.
 * @param {string} message
 * @param {Readonly<Record<string, string | number>>} values
 * @returns {string}
 */
function formatDesktopMessage(message, values) {
  return String(message ?? '').replace(/\{([^{}]+)\}/gu, (placeholder, key) => (
    Object.hasOwn(values, key) ? String(values[key]) : placeholder
  ));
}

module.exports = {
  SUPPORTED_LOCALES,
  resolveDesktopLocale,
  resolveDesktopStartupLocale,
  formatDesktopMessage,
};
