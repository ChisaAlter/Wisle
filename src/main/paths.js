const path = require('path');
const { app } = require('electron');
const {
  resolveDshInstallAnchor,
  resolveDshCliEntry,
  resolveOfficialDesktopHostEntry,
} = require('../shared/dsh-install-anchor');

function projectRoot() {
  if (app.isPackaged) {
    return process.resourcesPath;
  }
  return path.join(__dirname, '..', '..');
}

function harnessRoot() {
  if (app.isPackaged) {
    const { packagedHarnessRoot } = require('./harness-extract');
    return packagedHarnessRoot();
  }
  const repoHarness = path.join(projectRoot(), 'vendor', 'deepseek-harness');
  if (resolveDshInstallAnchor(repoHarness)) {
    return repoHarness;
  }
  const officialDir = path.join(projectRoot(), 'dsh');
  if (resolveDshInstallAnchor(officialDir)) {
    return officialDir;
  }
  return repoHarness;
}

/**
 * Resolve the active `dsh` installation anchor (`package.json`).
 * @param {string} [root]
 * @returns {string | null}
 */
function dshInstallAnchor(root = harnessRoot()) {
  return resolveDshInstallAnchor(root);
}

/**
 * Resolve the active `dsh` CLI entry under `harnessRoot`.
 * @param {string} [root]
 * @returns {string | null}
 */
function dshCliEntry(root = harnessRoot()) {
  return resolveDshCliEntry(root);
}

/**
 * Resolve the official Desktop Host entry (`lib/index.js`) under `harnessRoot`.
 * @param {string} [root]
 * @returns {string | null}
 */
function desktopHostEntry(root = harnessRoot()) {
  return resolveOfficialDesktopHostEntry(root);
}

/**
 * @param {string} name
 * @returns {string}
 */
function rendererFile(name) {
  return path.join(__dirname, '..', 'renderer', name);
}

/**
 * @param {string} name
 * @returns {string}
 */
function assetFile(name) {
  return path.join(__dirname, '..', '..', 'assets', name);
}

function preloadFile() {
  return path.join(__dirname, '..', 'preload', 'index.js');
}

module.exports = {
  projectRoot,
  harnessRoot,
  dshInstallAnchor,
  dshCliEntry,
  desktopHostEntry,
  rendererFile,
  assetFile,
  preloadFile,
};
