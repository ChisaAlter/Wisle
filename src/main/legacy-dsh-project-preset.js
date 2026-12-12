'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { webProfileDir } = require('./plugins');
const { safeRemoveSync } = require('../shared/fs-safe');

/** @param {string} target */
function normalizeTargetKey(target) {
  let resolved = path.resolve(target);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    // Target may already have been deleted; compare against resolved path.
  }
  const clean = resolved.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? clean.toLowerCase() : clean;
}

/** @param {string} target */
function resolvedPathKey(target) {
  const clean = path.resolve(target).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? clean.toLowerCase() : clean;
}

function defaultResourcesRoot() {
  try {
    const { app } = require('electron');
    if (app?.isPackaged && typeof process.resourcesPath === 'string' && process.resourcesPath) {
      return process.resourcesPath;
    }
  } catch {
    // Plain Node contexts without Electron runtime fall back to repo root.
  }
  return path.join(__dirname, '..', '..');
}

/**
 * Detach retired desktop-owned `dsh-project` profile mounts without touching
 * user data on disk (`$DSH_HOME/projects/` and `$DSH_HOME/project-worktrees/`
 * are strictly preserved).
 * Only removes:
 * - `<profileDir>/desktop-plugins/dsh-project/desktop-project.patch.yml`
 * - `<profileDir>/node_modules/dsh-project` when it is a symlink/junction
 *   pointing into the desktop-owned `desktop-plugins/dsh-project` tree or
 *   the legacy `vendor/dsh-project` source directory.
 *
 * @param {{ profileDir?: string, sourceDir?: string }} [options]
 * @returns {{ ok: boolean, changed: boolean, removedLink: boolean, removedOverlay: boolean }}
 */
function removeLegacyDshProjectPreset(options = {}) {
  const profileDir = options.profileDir || webProfileDir();
  const linked = path.join(profileDir, 'node_modules', 'dsh-project');
  const ownedCopy = path.resolve(profileDir, 'desktop-plugins', 'dsh-project');
  const ownedRuntime = path.join(ownedCopy, 'runtime');
  const sourceDir = options.sourceDir || path.join(defaultResourcesRoot(), 'vendor', 'dsh-project');
  const ownedTargetKeys = new Set([
    resolvedPathKey(ownedCopy),
    normalizeTargetKey(ownedCopy),
    resolvedPathKey(ownedRuntime),
    normalizeTargetKey(ownedRuntime),
    resolvedPathKey(sourceDir),
    normalizeTargetKey(sourceDir),
  ]);

  let removedLink = false;
  try {
    const stat = fs.lstatSync(linked);
    if (stat.isSymbolicLink()) {
      const linkTarget = path.resolve(path.dirname(linked), fs.readlinkSync(linked));
      if (ownedTargetKeys.has(resolvedPathKey(linkTarget)) || ownedTargetKeys.has(normalizeTargetKey(linkTarget))) {
        const result = safeRemoveSync(linked);
        if (result.ok) removedLink = true;
      }
    }
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error;
  }

  const overlay = path.join(ownedCopy, 'desktop-project.patch.yml');
  let removedOverlay = false;
  try {
    fs.lstatSync(overlay);
    const result = safeRemoveSync(overlay);
    if (result.ok) removedOverlay = true;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error;
  }

  return {
    ok: true,
    changed: removedLink || removedOverlay,
    removedLink,
    removedOverlay,
  };
}

module.exports = { removeLegacyDshProjectPreset };
