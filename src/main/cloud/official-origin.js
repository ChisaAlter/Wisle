'use strict';

const { normalizeServerOrigin } = require('./crypto-envelope');

const DEFAULT_OFFICIAL_SERVER_ORIGIN = 'https://wisle.net';

/**
 * Resolve configured official Wisle Cloud server origin from explicit option or environment.
 * @param {string | undefined} rawOption
 * @returns {string}
 */
function resolveConfiguredOfficialOrigin(rawOption) {
  const rawOfficialOrigin = typeof rawOption === 'string'
    ? rawOption.trim()
    : (typeof process.env.WISLE_OFFICIAL_CLOUD_ORIGIN === 'string' && process.env.WISLE_OFFICIAL_CLOUD_ORIGIN.trim()
      ? process.env.WISLE_OFFICIAL_CLOUD_ORIGIN.trim()
      : DEFAULT_OFFICIAL_SERVER_ORIGIN);
  return rawOfficialOrigin ? normalizeServerOrigin(rawOfficialOrigin) : '';
}

/**
 * Paired devices are bound to the exact origin stored with the session.
 * @param {string} origin
 * @param {string} officialOrigin
 * @returns {'official' | 'self-hosted'}
 */
function resolveSessionServerMode(origin, officialOrigin) {
  const previousOfficial = officialOrigin === DEFAULT_OFFICIAL_SERVER_ORIGIN && origin === 'https://whaleisle.net';
  return previousOfficial || (officialOrigin && origin === officialOrigin) ? 'official' : 'self-hosted';
}

module.exports = { resolveConfiguredOfficialOrigin, resolveSessionServerMode };
