'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DESKTOP_PACKAGES } = require('../shared/harness-desktop-forks');
const { resolveDshInstallAnchor } = require('../shared/dsh-install-anchor');
const { missingDeclaredEntries } = require('./plugin-runtime-files');
const { createPackageDirFinder } = require('./desktop-plugin-runtime');

/** @param {string} root */
function resolveForkProbeState(root) {
  const primaryAnchor = resolveDshInstallAnchor(root);
  if (!primaryAnchor) return null;
  const findPackageDir = createPackageDirFinder();
  const anchors = [primaryAnchor];
  for (const bundle of ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']) {
    const dir = findPackageDir(primaryAnchor, bundle);
    if (dir) anchors.push(path.join(dir, 'package.json'));
  }
  return { findPackageDir, anchors };
}

/** @param {{ name: string }} pkg @param {string} dir @param {string} raw */
function collectForkMissing(pkg, dir, raw) {
  if (!dir) return [pkg.name];
  let manifest = null;
  try { manifest = JSON.parse(raw); } catch { /* reported below */ }
  return manifest ? missingDeclaredEntries(dir, manifest).map((rel) => `${pkg.name}/${rel}`) : [`${pkg.name}/package.json`];
}

/** @param {string} root */
function missingDesktopForkPackages(root) {
  const state = resolveForkProbeState(root);
  if (!state) return [];
  return DESKTOP_PACKAGES.flatMap((pkg) => {
    const dir = state.anchors.map((a) => state.findPackageDir(a, pkg.name)).find(Boolean) || '';
    let raw = '';
    try { if (dir) raw = fs.readFileSync(path.join(dir, 'package.json'), 'utf8'); } catch { /* reported below */ }
    return collectForkMissing(pkg, dir, raw);
  });
}

/** @param {string} root */
async function missingDesktopForkPackagesAsync(root) {
  if (!resolveDshInstallAnchor(root)) return [];
  const state = resolveForkProbeState(root);
  if (!state) return [];
  const missing = [];
  for (const pkg of DESKTOP_PACKAGES) {
    const dir = state.anchors.map((a) => state.findPackageDir(a, pkg.name)).find(Boolean) || '';
    let raw = '';
    try { if (dir) raw = await fs.promises.readFile(path.join(dir, 'package.json'), 'utf8'); } catch { /* reported below */ }
    missing.push(...collectForkMissing(pkg, dir, raw));
  }
  return missing;
}

module.exports = {
  missingDesktopForkPackages,
  missingDesktopForkPackagesAsync,
};
