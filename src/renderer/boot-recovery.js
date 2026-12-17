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

/** @type {Array<[RegExp, string]>} */
const FAILURE_TEXT_PATTERNS = [
  [/spawn\s+\S+\s+ENOENT|\bENOENT\b/i, 'boot.failure.enoent'],
  [/EADDRINUSE|address already in use/i, 'boot.failure.eaddrinuse'],
  [/EACCES|permission denied|EPERM/i, 'boot.failure.eacces'],
  [/Desktop host exited unexpectedly/i, 'boot.failure.hostExited'],
  [/dsh 进程结束|exit(?:ed)?\s+(?:with|code)/i, 'boot.failure.exited'],
];

/** @param {unknown} raw */
function stripIpcErrorPrefix(raw) {
  return String(raw ?? '')
    .replace(/^Error invoking remote method '[^']*':\s*/i, '')
    .replace(/^Error:\s*/i, '')
    .trim();
}

/** @param {string} text @param {number} [maxLen] */
function firstMeaningfulLine(text, maxLen = 160) {
  const lines = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !/^at\s+\S/.test(line));
  const picked = (lines[0] || String(text ?? '').trim()).replace(/\s+/g, ' ').trim();
  if (!picked) return '';
  return picked.length > maxLen ? `${picked.slice(0, maxLen - 1).trimEnd()}…` : picked;
}

/** @param {string} blob */
function extractMissingModuleTarget(blob) {
  const match = /Cannot find (?:module|package)\s+['"`]([^'"`\r\n]+)['"`]/i.exec(blob);
  if (!match) return '';
  const raw = match[1].trim();
  if (!raw) return '';
  if (raw.startsWith('@') && !raw.includes('\\') && raw.split('/').length <= 2) return raw;
  const base = raw.replace(/\\/g, '/').split('/').pop() || raw;
  return base.length > 64 ? `${base.slice(0, 63)}…` : base;
}

/** @param {string} blob */
function extractFailedPluginNames(blob) {
  /** @type {string[]} */
  const names = [];
  const blockMatch = /Failed plugins\s*\(\d+\)\s*:\s*\r?\n([\s\S]*)/i.exec(blob);
  if (blockMatch) {
    for (const line of blockMatch[1].split(/\r?\n/)) {
      const m = /^ {1,2}([a-z0-9@._/-]+)(?:\s+\(required\))?\s*$/i.exec(line);
      if (m && m[1] && !names.includes(m[1])) {
        names.push(m[1]);
        if (names.length >= 3) return names;
      }
    }
  }
  const inlineMatch = /required plugins?\s+did not activate\s*\(([^)]+)\)/i.exec(blob);
  if (inlineMatch) {
    for (const token of inlineMatch[1].split(',').map((s) => s.trim()).filter(Boolean)) {
      if (!names.includes(token)) {
        names.push(token);
        if (names.length >= 3) break;
      }
    }
  }
  return names;
}

/**
 * @param {string} combined
 * @param {(key: string, vars?: Record<string, unknown>) => string} translate
 */
function classifyKnownBootFailure(combined, translate) {
  if (/ERR_MODULE_NOT_FOUND|Cannot find (?:module|package)/i.test(combined)) {
    const target = extractMissingModuleTarget(combined);
    return target
      ? translate('boot.failure.moduleNotFound', { target })
      : translate('boot.failure.moduleNotFoundGeneric');
  }
  const reqPluginsMatch = /startup failed:\s*(\d+)\s+required plugins?\s+did not activate/i.exec(combined);
  if (reqPluginsMatch) {
    const pluginNames = extractFailedPluginNames(combined);
    return pluginNames.length > 0
      ? translate('boot.failure.pluginsNotActivated', { plugins: pluginNames.join(', ') })
      : translate('boot.failure.pluginsNotActivatedCount', { count: Number(reqPluginsMatch[1]) || 1 });
  }
  for (const [pattern, key] of FAILURE_TEXT_PATTERNS) {
    if (pattern.test(combined)) {
      return key === 'boot.failure.hostExited'
        ? translate(key)
        : translate('boot.failure.detailsSuffix', { text: translate(key) });
    }
  }
  return '';
}

/**
 * @param {any} failure
 * @param {any} snapshot
 * @param {(key: string, vars?: Record<string, unknown>) => string} [translate]
 * @returns {{ summary: string, detail: string }}
 */
function describeBootFailure(failure, snapshot, translate) {
  const tr = typeof translate === 'function'
    ? translate
    : (/** @type {string} */ key, /** @type {Record<string, unknown> | undefined} */ vars) => {
      const i18n = bootRecoveryI18n || (/** @type {any} */ (globalThis)).shellI18n;
      return i18n && typeof i18n.t === 'function' ? i18n.t(key, vars) : key;
    };
  const rawMessage = stripIpcErrorPrefix(failure?.message || snapshot?.error || '');
  const rawDetail = String(failure?.detail || '').trim();
  const combined = [rawMessage, rawDetail].filter(Boolean).join('\n');
  if (!combined) return { summary: '', detail: '' };
  const fullDetail = rawDetail || rawMessage;
  const known = classifyKnownBootFailure(combined, tr);
  if (known) return { summary: known, detail: fullDetail };
  const concise = firstMeaningfulLine(rawMessage || rawDetail, 160);
  if (concise && !/^[A-Za-z][\w./:-]*$/.test(concise)) {
    const hasExtra = Boolean(rawDetail) || rawMessage !== concise || rawMessage.includes('\n') || rawMessage.length > 160;
    return { summary: concise, detail: hasExtra ? fullDetail : '' };
  }
  return { summary: tr('boot.failure.generic', undefined), detail: fullDetail };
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
  stripIpcErrorPrefix,
  firstMeaningfulLine,
  extractMissingModuleTarget,
  extractFailedPluginNames,
  describeBootFailure,
};

if (typeof module === 'object' && module.exports) {
  module.exports = api;
}
if (typeof globalThis === 'object') {
  globalThis.BootRecovery = api;
}
