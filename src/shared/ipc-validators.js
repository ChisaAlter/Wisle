'use strict';

/**
 * Pure IPC argument validators shared between `src/shared/ipc-contract.js`
 * and tests. Kept under `src/shared/` so the contract table stays independent
 * of `src/main/`.
 */

/**
 * Validator for channels that take no arguments. The call is normalized to
 * zero handler arguments: renderer-supplied payloads are dropped before the
 * handler runs (the old handlers ignored their argument list the same way,
 * so an "evil" extra arg can never reach them).
 */
function noArgs() {
  return /** @type {unknown[]} */ ([]);
}

/** Generous ceiling for renderer-supplied strings; real payloads are small. */
const MAX_IPC_STRING = 128 * 1024;

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Single required plain-object argument.
 * @param {unknown[]} args
 * @returns {Record<string, unknown>[]}
 */
function requiredObject(args) {
  const [value] = args;
  if (!isPlainObject(value)) throw new Error('expected a plain object argument');
  return [value];
}

/**
 * Optional plain-object argument (undefined stays undefined).
 * @param {unknown[]} args
 * @returns {Array<Record<string, unknown> | undefined>}
 */
function optionalObject(args) {
  const [value] = args;
  if (value !== undefined && !isPlainObject(value)) throw new Error('expected a plain object argument');
  return [value];
}

/**
 * Single required string argument.
 * @param {unknown[]} args
 * @returns {string[]}
 */
function requiredString(args) {
  const [value] = args;
  if (typeof value !== 'string' || value.length > MAX_IPC_STRING) throw new Error('expected a string argument');
  return [value];
}

/**
 * Optional string argument (undefined stays undefined).
 * @param {unknown[]} args
 * @returns {Array<string | undefined>}
 */
function optionalString(args) {
  const [value] = args;
  if (value !== undefined && (typeof value !== 'string' || value.length > MAX_IPC_STRING)) throw new Error('expected a string argument');
  return [value];
}

/**
 * Single required boolean argument.
 * @param {unknown[]} args
 * @returns {boolean[]}
 */
function requiredBoolean(args) {
  const [value] = args;
  if (typeof value !== 'boolean') throw new TypeError('expected a boolean argument');
  return [value];
}

const VALID_THEME_SOURCES = new Set(['light', 'dark', 'system']);

/**
 * Single required native-theme source (`light` | `dark` | `system`).
 * @param {unknown[]} args
 * @returns {string[]}
 */
function requiredThemeSource(args) {
  const [value] = args;
  if (typeof value !== 'string' || !VALID_THEME_SOURCES.has(value)) {
    throw new TypeError('expected a valid theme source');
  }
  return [value];
}

/**
 * Single required non-empty workspace identifier string (<= 4096 chars).
 * @param {unknown[]} args
 * @returns {string[]}
 */
function requiredWorkspaceId(args) {
  const [value] = args;
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) {
    throw new TypeError('expected a workspace string argument');
  }
  return [value];
}

/**
 * Required plain-object followed by a required string.
 * @param {unknown[]} args
 * @returns {[Record<string, unknown>, string]}
 */
function requiredObjectAndString(args) {
  const [obj, str] = args;
  if (!isPlainObject(obj)) throw new TypeError('expected a plain object argument');
  if (typeof str !== 'string' || str.length > MAX_IPC_STRING) throw new TypeError('expected a string argument');
  return [obj, str];
}

/**
 * Required string followed by a required plain object.
 * @param {unknown[]} args
 * @returns {[string, Record<string, unknown>]}
 */
function requiredStringAndObject(args) {
  const [str, obj] = args;
  if (typeof str !== 'string' || str.length > MAX_IPC_STRING) throw new TypeError('expected a string argument');
  if (!isPlainObject(obj)) throw new TypeError('expected a plain object argument');
  return [str, obj];
}

/**
 * Update-center command arguments: (action: string, arg?: string | boolean | Record<string, unknown>).
 * @param {unknown[]} args
 * @returns {[string, string | boolean | Record<string, unknown> | undefined]}
 */
function updateCenterCommandArgs(args) {
  const [action, arg] = args;
  if (typeof action !== 'string' || action.length === 0 || action.length > MAX_IPC_STRING) {
    throw new TypeError('expected an update-center command string');
  }
  if (arg !== undefined
    && typeof arg !== 'boolean'
    && !isPlainObject(arg)
    && (typeof arg !== 'string' || arg.length > MAX_IPC_STRING)) {
    throw new TypeError('expected a string, boolean, or plain object update-center command argument');
  }
  return [action, arg];
}

/**
 * Update-dialog response arguments: (revision: integer, index: integer, downloadMode?: string).
 * @param {unknown[]} args
 * @returns {[number, number, string | undefined]}
 */
function updateDialogRespondArgs(args) {
  const [revision, index, downloadMode] = args;
  if (typeof revision !== 'number' || !Number.isInteger(revision)) {
    throw new TypeError('expected an integer dialog revision');
  }
  if (typeof index !== 'number' || !Number.isInteger(index)) {
    throw new TypeError('expected an integer dialog response index');
  }
  if (downloadMode !== undefined
    && (typeof downloadMode !== 'string' || downloadMode.length > MAX_IPC_STRING)) {
    throw new TypeError('expected an optional string download mode');
  }
  return [revision, index, downloadMode];
}

/**
 * Build a canonical failure payload for `errorMode: 'result'` IPC channels.
 * Preserves optional domain-specific fields (such as `snapshot`, `owner`, or
 * backward-compatible `.error`/`.reason` mirrors) while guaranteeing
 * `{ ok: false, code, message }`.
 * @param {string} code
 * @param {string} [message]
 * @param {Record<string, unknown>} [extra]
 * @returns {{ ok: false, code: string, message: string } & Record<string, unknown>}
 */
function ipcFailure(code, message, extra) {
  const normalizedCode = typeof code === 'string' && code.trim() ? code.trim() : 'IPC_ERROR';
  const normalizedMessage = typeof message === 'string' && message.trim() ? message.trim() : normalizedCode;
  return {
    ...(extra && isPlainObject(extra) ? extra : {}),
    ok: false,
    code: normalizedCode,
    message: normalizedMessage,
  };
}

/**
 * Extract the first non-empty trimmed string from candidate fields.
 * @param {unknown[]} candidates
 * @param {string} fallback
 * @returns {string}
 */
function firstNonEmptyString(candidates, fallback) {
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return fallback;
}

/**
 * Normalize a `{ ok: false, ... }` payload returned by a `result`-mode IPC
 * handler so it always carries canonical `code` and `message` strings while
 * keeping domain-specific fields (such as `snapshot`).
 * @template T
 * @param {T} value
 * @returns {T}
 */
function normalizeResultFailure(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const record = /** @type {Record<string, unknown>} */ (value);
  if (record.ok !== false) return value;
  const code = firstNonEmptyString([record.code, record.reason, record.error], 'IPC_ERROR');
  const message = firstNonEmptyString([record.message, record.error, record.reason], code);
  if (record.code === code && record.message === message) return value;
  return /** @type {T} */ ({
    ...record,
    ok: false,
    code,
    message,
  });
}

module.exports = {
  noArgs,
  isPlainObject,
  requiredObject,
  optionalObject,
  requiredString,
  optionalString,
  requiredBoolean,
  requiredThemeSource,
  requiredWorkspaceId,
  requiredObjectAndString,
  requiredStringAndObject,
  updateCenterCommandArgs,
  updateDialogRespondArgs,
  ipcFailure,
  normalizeResultFailure,
};
