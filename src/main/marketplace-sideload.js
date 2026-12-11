'use strict';

const fs = require('fs');
const path = require('path');
const { validateLocalSideloadPath } = require('./marketplace-spec');
const { isDroppedPluginName } = require('./plugins');
const { validateDesktopManifest } = require('../shared/desktop-capabilities');
const { firstPartyToolNames } = require('../shared/model-tool-effects');

/**
 * Validate a local `link:` directory and its `package.json` + `dsh.desktop` manifest
 * before running `dsh plugin add link:<dir>`.
 * @param {string} specOrPath
 * @param {{ developerMode?: boolean }} [options]
 * @returns {{ ok: true, dir: string, spec: string, packageName: string } | { ok: false, error: string }}
 */
function prepareLocalSideload(specOrPath, options = {}) {
  if (options.developerMode !== true) {
    return { ok: false, error: 'Developer mode must be enabled to sideload local link: plugin folders' };
  }
  const checked = validateLocalSideloadPath(specOrPath);
  if (!checked.ok) {
    return { ok: false, error: checked.error };
  }
  let pkg = null;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(checked.dir, 'package.json'), 'utf8'));
  } catch {
    pkg = null;
  }
  if (!pkg || typeof pkg.name !== 'string' || !pkg.name.trim()) {
    return { ok: false, error: '本地插件 package.json 缺少有效的 name 字段' };
  }
  if (isDroppedPluginName(pkg.name)) {
    return { ok: false, error: '该插件已退役，不再提供安装' };
  }
  const manifestCheck = validateDesktopManifest(pkg, { reservedToolNames: firstPartyToolNames() });
  if (!manifestCheck.ok) {
    return { ok: false, error: `插件 ${pkg.name} 的 dsh.desktop 清单无效：${manifestCheck.error}` };
  }
  return { ok: true, dir: checked.dir, spec: checked.spec, packageName: pkg.name.trim() };
}

/**
 * Validate the optional `dsh.desktop` manifest block in an installed package's `package.json`.
 * @param {string} packageDir
 * @returns {{ ok: true } | { ok: false, error: string }}
 */
function validateInstalledDesktopManifest(packageDir) {
  let pkg = null;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
  } catch {
    pkg = null;
  }
  if (!pkg || typeof pkg !== 'object') {
    return { ok: true };
  }
  const result = validateDesktopManifest(pkg, { reservedToolNames: firstPartyToolNames() });
  return result.ok ? { ok: true } : { ok: false, error: result.error };
}

/**
 * Return the first invalid `dsh.desktop` manifest error among newly installed packages.
 * @param {string[]} names
 * @param {(name: string) => string} resolvePackageDir
 * @returns {string | null}
 */
function findInvalidDesktopManifest(names, resolvePackageDir) {
  for (const name of names) {
    const manifestCheck = validateInstalledDesktopManifest(resolvePackageDir(name));
    if (!manifestCheck.ok) {
      return `插件 ${name} 的 dsh.desktop 清单无效：${manifestCheck.error}`;
    }
  }
  return null;
}

module.exports = { prepareLocalSideload, findInvalidDesktopManifest };
