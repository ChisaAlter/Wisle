'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { linkIntoProfileModules } = require('./desktop-plugin-link');
const { createOverlayInstaller, resolveProjectSourceDir } = require('./desktop-plugin-installer');

const DSH_PAD_PACKAGE = 'dsh-pad';
const DSH_PAD_RUNTIME_ALIAS = 'whaleisle-desktop-pad';
const DSH_PAD_OVERLAY_FILENAME = 'desktop-dsh-pad.patch.yml';

/**
 * Check whether the user explicitly disabled `dsh-pad` or installed their own bundle.
 * @param {Record<string, any>} ctx
 */
function checkPadProfileOwnership({ profileDir, options }) {
  const profileFile = path.join(profileDir, 'package.json');
  const profile = fs.existsSync(profileFile) ? JSON.parse(fs.readFileSync(profileFile, 'utf8')) : {};
  const bundles = profile.dsh?.profile?.bundles || [];
  const userBundle = bundles.includes(DSH_PAD_PACKAGE);
  const userDependency = Object.hasOwn(profile.dependencies || {}, DSH_PAD_PACKAGE);
  if ((options.disabledPlugins || []).includes(DSH_PAD_PACKAGE) || (userDependency && !userBundle)) {
    return { ok: true, disabled: true };
  }
  if (userBundle && !options.skipUserPlugins) {
    return { ok: true, userProvided: true };
  }
  return null;
}

const dshPadInstaller = createOverlayInstaller({
  packageName: DSH_PAD_PACKAGE,
  overlayFilename: DSH_PAD_OVERLAY_FILENAME,
  resolveSourceDir: () => resolveProjectSourceDir('vendor', DSH_PAD_PACKAGE),
  beforeValidate: checkPadProfileOwnership,
  validation: {
    requiredFiles: ['cordis.patch.yml'],
    expectedName: DSH_PAD_PACKAGE,
    includeParseErrorDetail: true,
  },
  includeAddedOnError: false,
  // The separate alias leaves both physical user installs and development links intact.
  // Harness's linked-root resolver supplies this runtime's peers from the active installation.
  linkProfile: (sourceDir, profileDir) => linkIntoProfileModules(sourceDir, profileDir, DSH_PAD_RUNTIME_ALIAS),
  renderOverlay: ({ sourceDir }) => [
    '# Desktop-owned pad, loaded by default and on recovery starts.',
    '# Plugin updates are supplied by desktop releases.',
    '- insert:',
    `    - id: ${DSH_PAD_PACKAGE}`,
    `      name: ${JSON.stringify(pathToFileURL(path.join(sourceDir, 'lib', 'index.js')).href)}`,
    '      config:',
    '        updateCheck: false',
    '',
  ].join('\n'),
});

/**
 * Load the shipped pad by default without replacing a user's pad installation.
 * The returned patch supplies defaults before profile/home configuration.
 * Full starts retain an existing pad bundle; recovery starts use the shipped
 * runtime through a separate package link and omit user configuration.
 * Desktop releases own the shipped copy's updates. Panel data remains under DSH_HOME.
 * @param {{ sourceDir?: string, profileDir?: string, skipUserPlugins?: boolean, disabledPlugins?: string[] }} [options]
 */
function ensureDesktopDshPad(options = {}) {
  return dshPadInstaller.ensure(options);
}

module.exports = { DSH_PAD_RUNTIME_ALIAS, ensureDesktopDshPad };
