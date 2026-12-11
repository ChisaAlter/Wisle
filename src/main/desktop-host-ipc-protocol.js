'use strict';

/**
 * Stateless IPC frame parsing, host URL validation, environment sanitization,
 * and bounded child-stream line capture helpers for DesktopHostProcess.
 */

const { INTERNAL_SECRETS_ENV } = require('../shared/secret');

const MAX_OUTPUT_LINES = 80;

const DEFAULT_SENSITIVE_ENV_KEYS = new Set([
  INTERNAL_SECRETS_ENV,
  'DSH_DESKTOP_INSTALL_TOKEN',
  'DSHD_TASK_CONTROL_TOKEN',
  'DSHD_PLATFORM_TOKEN',
]);

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @param {string} rawUrl
 * @param {string} expectedHost
 * @returns {URL | null}
 */
function parseOwnedHostUrl(rawUrl, expectedHost) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase();
  const allowed = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
  if (expectedHost && expectedHost !== '0.0.0.0' && expectedHost !== '::') {
    allowed.add(expectedHost.replace(/^\[|\]$/g, '').toLowerCase());
  }
  if (!allowed.has(host) && !allowed.has(`[${host}]`)) return null;
  if (!parsed.port) return null;
  return parsed;
}

/**
 * @param {Record<string, string | undefined> | undefined} sourceEnv
 * @param {Set<string>} [sensitiveKeys]
 * @returns {Record<string, string>}
 */
function sanitizeChildEnv(sourceEnv, sensitiveKeys = DEFAULT_SENSITIVE_ENV_KEYS) {
  /** @type {Record<string, string>} */
  const env = {};
  if (sourceEnv && typeof sourceEnv === 'object') {
    for (const [key, value] of Object.entries(sourceEnv)) {
      if (!sensitiveKeys.has(key) && typeof value === 'string') {
        env[key] = value;
      }
    }
  }
  env.ELECTRON_RUN_AS_NODE = '1';
  return env;
}

/**
 * @param {Record<string, string> | undefined} secrets
 * @returns {Record<string, string>}
 */
function sanitizeInternalSecrets(secrets) {
  /** @type {Record<string, string>} */
  const clean = {};
  if (!secrets || typeof secrets !== 'object') return clean;
  for (const [key, value] of Object.entries(secrets)) {
    if (typeof value === 'string' && value.length > 0) clean[key] = value;
  }
  return clean;
}

/**
 * Attach newline-delimited stream forwarding and capture bounded output lines.
 * @param {import('node:stream').Readable | null} stream
 * @param {'info' | 'error'} level
 * @param {string[]} lines
 * @param {(line: string, level: 'info' | 'error') => void} [onLog]
 */
function attachLineCapture(stream, level, lines, onLog) {
  if (!stream) return;
  let buffer = '';
  const pushLine = (/** @type {string} */ line) => {
    const cleaned = line.replace(/\r$/, '');
    if (!cleaned) return;
    lines.push(cleaned);
    if (lines.length > MAX_OUTPUT_LINES) lines.shift();
    if (onLog) onLog(cleaned, level);
  };
  stream.on('data', (chunk) => {
    buffer += String(chunk);
    const parts = buffer.split('\n');
    buffer = parts.pop() || '';
    for (const part of parts) pushLine(part);
  });
  stream.on('end', () => {
    if (buffer) pushLine(buffer);
    buffer = '';
  });
}

/**
 * Validates an incoming IPC control response payload.
 * @param {Record<string, unknown>} message
 * @returns {{ requestId: number, payload: Record<string, unknown> } | null}
 */
function parseControlReply(message) {
  if (typeof message.requestId !== 'number' || !Number.isSafeInteger(message.requestId)) return null;
  if (message.type === 'update-tasks') {
    if (typeof message.active !== 'boolean') return null;
    if (message.error !== undefined && typeof message.error !== 'string') return null;
    return { requestId: message.requestId, payload: message };
  }
  if (message.type === 'quit-inspection') {
    if (typeof message.activeTasks !== 'boolean'
      || typeof message.scheduledTasks !== 'boolean') return null;
    if (message.error !== undefined && typeof message.error !== 'string') return null;
    return { requestId: message.requestId, payload: message };
  }
  return null;
}

module.exports = {
  isPlainObject,
  parseOwnedHostUrl,
  sanitizeChildEnv,
  sanitizeInternalSecrets,
  attachLineCapture,
  parseControlReply,
};
