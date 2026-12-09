'use strict';

const fs = require('fs');
const path = require('path');
const { tryGetDesktopDshHome } = require('../shared/dsh-home');

const AUDIT_TEXT_LIMIT = 1000;
const AUDIT_REDACTED = '[REDACTED]';
const CONFIRM_AUDIT_MAX_BYTES = 2 * 1024 * 1024;

const AUDIT_SECRET_KEY_RE = /(?:secret|token|password|passwd|apikey|api_key|authorization|cookie|private_?key|credential)/i;
const AUDIT_SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|webhook[_-]?secret|secret|token|password|passwd|cookie)\b\s*[:=]\s*['"]?)([^\s'",;]{6,})(['"]?)/gi,
];

let activeAuditLogPath = '';

/** @param {string} nextPath */
function setActiveAuditLogPath(nextPath) {
  activeAuditLogPath = typeof nextPath === 'string' && nextPath.trim() ? nextPath.trim() : '';
}

/**
 * Redact credential-like strings before persisting confirmation audit records.
 * @param {string} raw
 * @returns {string}
 */
function redactAuditString(raw) {
  let out = raw;
  for (const pattern of AUDIT_SECRET_PATTERNS) {
    out = out.replace(pattern, (...args) => {
      if (args.length >= 6 && typeof args[1] === 'string' && typeof args[3] === 'string') {
        return `${args[1]}${AUDIT_REDACTED}${args[3]}`;
      }
      return AUDIT_REDACTED;
    });
  }
  return out;
}

/**
 * Recursively redact secrets from strings, arrays and plain objects.
 * @param {unknown} value
 * @param {number} [depth]
 * @returns {unknown}
 */
function redactAuditSecrets(value, depth = 0) {
  if (depth > 6 || value === null || value === undefined) return value;
  if (typeof value === 'string') return redactAuditString(value).slice(0, AUDIT_TEXT_LIMIT);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => redactAuditSecrets(item, depth + 1));
  }
  if (typeof value === 'object') {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = AUDIT_SECRET_KEY_RE.test(key)
        ? AUDIT_REDACTED
        : redactAuditSecrets(entry, depth + 1);
    }
    return out;
  }
  return redactAuditString(String(value)).slice(0, AUDIT_TEXT_LIMIT);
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
    try { if (fs.statSync(filePath).size >= CONFIRM_AUDIT_MAX_BYTES) fs.renameSync(filePath, `${filePath}.1`); } catch { /* Missing log or rotation failure falls through to append. */ }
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
