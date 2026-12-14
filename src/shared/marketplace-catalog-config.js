'use strict';

// The same community publishes two different schemas. The desktop market
// accepts owner/repo rows (including Git-only packages); DSH Discover requires
// a format-1 index with exact, installable versions. Mirrors are independent.
const DEFAULT_MARKETPLACE_CATALOG_URL = 'https://awesome-dsh-plugin.com/plugins.json';
const DEFAULT_PLUGIN_MARKET_INDEX_URL = 'https://awesome-dsh-plugin.com/index.json';

/** @param {NodeJS.ProcessEnv} [env] */
function resolveMarketplaceCatalogUrl(env = process.env) {
  return env.DSHD_MARKETPLACE_REGISTRY_URL?.trim() || DEFAULT_MARKETPLACE_CATALOG_URL;
}

/** @param {NodeJS.ProcessEnv} [env] */
function resolvePluginMarketIndexUrl(env = process.env) {
  return env.DSHD_PLUGIN_MARKET_INDEX?.trim() || DEFAULT_PLUGIN_MARKET_INDEX_URL;
}

module.exports = {
  DEFAULT_MARKETPLACE_CATALOG_URL,
  DEFAULT_PLUGIN_MARKET_INDEX_URL,
  resolveMarketplaceCatalogUrl,
  resolvePluginMarketIndexUrl,
};
