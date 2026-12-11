'use strict';

const LOG_ERROR_PATTERN = /ERR_[A-Z0-9_]+|Cannot find (?:package|module)|Error \[|plugin tree failed to load|cannot get property|cannot resolve profile bundle/;

const bootRecoveryI18n = (typeof module === 'object' && module.exports)
  ? require('../shared/shell-i18n')
  : null;

/**
 * @param {string} key
 * @param {unknown} [locale]
 * @returns {string}
 */
function brText(key, locale) {
  const i18n = bootRecoveryI18n || (/** @type {any} */ (globalThis)).shellI18n;
  if (i18n && typeof i18n.t === 'function') {
    return i18n.t(key, undefined, locale);
  }
  return key;
}

/** @param {unknown} [locale] */
function skipStartingCopy(locale) {
  return {
    status: brText('boot.status.skipStarting', locale),
    hint: brText('boot.hint.skipStarting', locale),
  };
}

/** @param {unknown} [locale] */
function startupErrorLabel(locale) {
  return brText('boot.status.startupError', locale);
}

/**
 * @param {boolean} runtimeFailure
 * @param {unknown} [locale]
 */
function retryActionLabel(runtimeFailure, locale) {
  return brText(runtimeFailure ? 'boot.action.restartNow' : 'boot.action.retry', locale);
}

/** @param {unknown} [locale] */
function downloadLogLabel(locale) {
  return brText('boot.action.saveLog', locale);
}

/** @param {unknown} [locale] */
function openLauncherLabel(locale) {
  return brText('boot.action.openLauncher', locale);
}

/**
 * The boot page bridges to the launcher only on a settled startup failure:
 * plugin-level recovery (attribution, per-plugin disable, skip) lives on the
 * launcher Recovery Board and the boot page never grows its own copy. While
 * an auto-restart is scheduled or running the failure is not settled yet, so
 * the bridge stays hidden and the countdown actions keep the stage.
 */
function showLauncherBridge(state, recoveryStatus) {
  return state === 'error'
    && recoveryStatus !== 'scheduled'
    && recoveryStatus !== 'restarting';
}

function isImportantBootLog(line) {
  return LOG_ERROR_PATTERN.test(String(line ?? ''));
}

const api = {
  LOG_ERROR_PATTERN,
  skipStartingCopy,
  startupErrorLabel,
  retryActionLabel,
  downloadLogLabel,
  openLauncherLabel,
  showLauncherBridge,
  isImportantBootLog,
};

if (typeof module === 'object' && module.exports) {
  module.exports = api;
}
if (typeof globalThis === 'object') {
  globalThis.BootRecovery = api;
}
