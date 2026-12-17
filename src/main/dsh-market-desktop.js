'use strict';

const fs = require('fs');
const path = require('path');
const { createAliasFilter, createOverlayInstaller } = require('./desktop-plugin-installer');
const { pruneStaleProfileJunction } = require('./desktop-plugin-link');

/** npm package name (the desktop fork package under the vendored harness). */
const DSH_MARKET_PACKAGE = '@deepseek-ai/dsh-client-ui-settings-market';
/** Scoped path under profile node_modules. */
const DSH_MARKET_DIR = path.join('@deepseek-ai', 'dsh-client-ui-settings-market');
/** Forensics / market / DROPPED aliases (market is desktop built-in: the
 * aliases are stripped from the disable list, never honored). */
const DSH_MARKET_ALIASES = ['dshmarket'];
/** Loader insert id used by the desktop overlay. */
const DSH_MARKET_INSERT_ID = 'ui-settings-market';
const DSH_MARKET_OVERLAY_FILENAME = 'desktop-dsh-market.patch.yml';

/** @param {string} root */
function resolveMarketSourceDir(root) {
  const candidates = [
    path.join(root, 'packages', 'client', 'ui-settings-market'),
    path.join(root, 'node_modules', DSH_MARKET_DIR),
  ];
  return candidates.find((dir) => fs.existsSync(path.join(dir, 'package.json')))
    || null;
}

const dshMarketInstaller = createOverlayInstaller({
  packageName: DSH_MARKET_PACKAGE,
  overlayDirName: 'dsh-market',
  overlayFilename: DSH_MARKET_OVERLAY_FILENAME,
  allowEmptySourceDir: true,
  resolveSourceDir: () => {
    try {
      const { harnessRoot } = require('./paths');
      return resolveMarketSourceDir(harnessRoot());
    } catch {
      return null;
    }
  },
  validateSource: (sourceDir) => {
    if (sourceDir && !fs.existsSync(path.join(sourceDir, 'package.json'))) {
      return { ok: false, sourceDir: null, error: 'missing-source:package.json' };
    }
    return { ok: true };
  },
  beforeLink: ({ profileDir, sourceDir }) => {
    pruneStaleProfileJunction(profileDir, DSH_MARKET_DIR, sourceDir);
  },
  renderOverlay: () => [
    '# Desktop-managed overlay passed to EVERY start (full and skip) via',
    '# --patch: Settings > Market stays available during recovery.',
    '# Regenerated; do not edit.',
    '- insert:',
    `    - id: ${DSH_MARKET_INSERT_ID}`,
    `      name: ${JSON.stringify(DSH_MARKET_PACKAGE)}`,
    '',
  ].join('\n'),
});

/**
 * Mount the desktop Settings market on full and recovery starts through a
 * desktop-owned overlay. Catalog, installation and saved UI state use the
 * existing desktop APIs.
 *
 * @param {{ sourceDir?: string, profileDir?: string }} [options]
 * @returns {{
 *   ok: boolean,
 *   added?: boolean,
 *   sourceDir?: string|null,
 *   overlayFile?: string,
 *   error?: string,
 * }}
 */
function ensureDesktopMarket(options = {}) {
  return /** @type {any} */ (dshMarketInstaller.ensure(options));
}

const withoutMarketAliases = createAliasFilter(DSH_MARKET_ALIASES);

module.exports = {
  DSH_MARKET_PACKAGE,
  DSH_MARKET_ALIASES,
  DSH_MARKET_INSERT_ID,
  DSH_MARKET_OVERLAY_FILENAME,
  resolveMarketSourceDir,
  withoutMarketAliases,
  ensureDesktopMarket,
};
