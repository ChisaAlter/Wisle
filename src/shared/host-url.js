'use strict';

/**
 * Host URL normalization shared by DshManager, DesktopHostProcess, and
 * wisle-desktop-host.mjs. Wildcard bind hosts (`0.0.0.0`, `::`, `::0`, `*`)
 * accept connections on loopback but are not connectable targets on every OS.
 */

/**
 * Normalize a bind host to a connectable hostname (without IPv6 brackets).
 * @param {string | undefined | null} host
 * @returns {string}
 */
function connectHost(host) {
  const value = String(host || '').trim().replace(/^\[|\]$/g, '');
  if (!value || value === '0.0.0.0' || value === '::' || value === '::0' || value === '*') {
    return '127.0.0.1';
  }
  return value;
}

/**
 * Format a bind host for inclusion in a URL authority (wrapping IPv6 literals in brackets).
 * @param {string | undefined | null} host
 * @returns {string}
 */
function formatConnectHost(host) {
  const normalized = connectHost(host);
  return normalized.includes(':') && !normalized.startsWith('[') ? `[${normalized}]` : normalized;
}

/**
 * Validate that `rawUrl` is an HTTP(S) URL with an explicit port pointing to
 * loopback or the expected owned bind host.
 * @param {string} rawUrl
 * @param {string} [expectedHost]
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
  const normalizedExpected = String(expectedHost || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (normalizedExpected && normalizedExpected !== '0.0.0.0' && normalizedExpected !== '::' && normalizedExpected !== '::0' && normalizedExpected !== '*') {
    allowed.add(normalizedExpected);
  }
  if (!allowed.has(host) && !allowed.has(`[${host}]`)) return null;
  if (!parsed.port) return null;
  return parsed;
}

module.exports = {
  connectHost,
  formatConnectHost,
  parseOwnedHostUrl,
};
