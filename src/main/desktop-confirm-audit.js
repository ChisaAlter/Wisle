'use strict';

const fs = require('fs');
const path = require('path');
const { tryGetDesktopDshHome } = require('../shared/dsh-home');
const { renameWithRetrySync } = require('../shared/fs-safe');
const { REDACTED_MARKER, redactValue } = require('../shared/secret-redactor');

const AUDIT_TEXT_LIMIT = 1000;
const AUDIT_REDACTED = REDACTED_MARKER;
const AUDIT_REDACTION_FAILURE = '[REDACTION_ERROR: output withheld for safety]';
const CONFIRM_AUDIT_MAX_BYTES = 2 * 1024 * 1024;

let activeAuditLogPath = '';

/** @param {string} nextPath */
function setActiveAuditLogPath(nextPath) {
  activeAuditLogPath = typeof nextPath === 'string' && nextPath.trim() ? nextPath.trim() : '';
}

/**
 * Recursively redact secrets from strings, arrays, plain objects, and built-ins
 * via canonical `secret-redactor` (`profile: 'audit'`), failing closed on error.
 * @param {unknown} value
 * @param {number} [_depth]
 * @param {number} [maxStringLength]
 * @returns {unknown}
 */
function redactAuditSecrets(value, _depth = 0, maxStringLength = AUDIT_TEXT_LIMIT) {
  if (value === null || value === undefined) return value;
  try {
    return redactValue(value, /** @type {any} */ ({
      profile: 'audit',
      marker: AUDIT_REDACTED,
      maxDepth: 6,
      maxArrayLength: 50,
      maxStringLength: Number.isFinite(maxStringLength) && maxStringLength > 0 ? maxStringLength : AUDIT_TEXT_LIMIT,
    }));
  } catch {
    return AUDIT_REDACTION_FAILURE;
  }
}

/**
 * Resolve `$DSH_HOME/logs/confirm-audit.jsonl` (or an explicit override path).
 * @param {unknown} [overridePath]
 * @returns {string}
 */
function resolveConfirmAuditPath(overridePath) {
  const explicit = typeof overridePath === 'string' && overridePath.trim()
    ? overridePath.trim()
    : activeAuditLogPath;
  if (explicit) return path.resolve(explicit);
  const home = tryGetDesktopDshHome();
  return home ? path.join(home, 'logs', 'confirm-audit.jsonl') : '';
}

/**
 * Best-effort JSONL audit append for `/desktop/confirm`, `/desktop/plugin`, and plugin capability denials.
 * @param {Record<string, unknown>} entry
 * @param {unknown} [overridePath]
 */
function appendConfirmAudit(entry, overridePath) {
  try {
    const filePath = resolveConfirmAuditPath(overridePath);
    if (!filePath) return;
    const record = /** @type {Record<string, unknown>} */ (redactAuditSecrets({ ts: new Date().toISOString(), ...entry }));
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    try { if (fs.statSync(filePath).size >= CONFIRM_AUDIT_MAX_BYTES) renameWithRetrySync(filePath, `${filePath}.1`); } catch { /* Missing log or rotation failure falls through to append. */ }
    fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, 'utf8');
  } catch (error) {
    console.warn('[desktop-install-control] confirm audit log write failed', error);
  }
}

module.exports = {
  setActiveAuditLogPath,
  redactAuditSecrets,
  resolveConfirmAuditPath,
  appendConfirmAudit,
};
