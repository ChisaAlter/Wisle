'use strict';

/**
 * Unified plugin catalog configuration shared between desktop Settings Market
 * (`src/main/marketplace-catalog.js`) and the spawned Harness web process
 * (`src/shared/child-spawn-env.js`).
 */
const DEFAULT_MARKETPLACE_CATALOG_URL = 'https://awesome-dsh-plugin.com/plugins.json';

/**
 * Resolve the active plugin catalog URL from environment overrides or the
 * shared default. Both `DSHD_MARKETPLACE_REGISTRY_URL` (desktop) and
 * `DSHD_PLUGIN_MARKET_INDEX` (web harness) are honored in precedence order so
 * desktop Settings Market and web Plugins Discover always point to one catalog.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
function resolveMarketplaceCatalogUrl(env = process.env) {
  const candidates = [
    env?.DSHD_MARKETPLACE_REGISTRY_URL,
    env?.DSHD_PLUGIN_MARKET_INDEX,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return DEFAULT_MARKETPLACE_CATALOG_URL;
}

module.exports = {
  DEFAULT_MARKETPLACE_CATALOG_URL,
  resolveMarketplaceCatalogUrl,
};
