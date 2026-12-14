'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { webProfileDir } = require('./plugins');
const { linkInfo } = require('./desktop-plugin-link');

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

/** @param {string} linked @param {string[]} targets */
function detachMount(linked, targets) {
  if (!linkInfo(path.dirname(linked))?.isDirectory() || !linkInfo(linked)?.isSymbolicLink()) return false;
  const linkTarget = path.resolve(path.dirname(linked), fs.readlinkSync(linked));
  const owned = new Set(targets.flatMap(dir => [resolvedPathKey(dir), normalizeTargetKey(dir)]));
  if (!owned.has(resolvedPathKey(linkTarget)) && !owned.has(normalizeTargetKey(linkTarget))) return false;
  // A retired mount is never a tree to remove. Electron on Windows can
  // follow the junction and its Harness peer links during recursive rmSync.
  fs.unlinkSync(linked);
  return true;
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
  const localCopy = linkInfo(path.dirname(ownedCopy))?.isDirectory() && linkInfo(ownedCopy)?.isDirectory();
  const targets = [sourceDir];
  if (localCopy) {
    targets.push(ownedCopy);
    if (!linkInfo(ownedRuntime)?.isSymbolicLink()) targets.push(ownedRuntime);
  }
  let removedLink = false;
  try {
    removedLink = detachMount(linked, targets);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error;
  }

  const overlay = path.join(ownedCopy, 'desktop-project.patch.yml');
  let removedOverlay = false;
  try {
    if (localCopy && linkInfo(overlay)?.isFile()) {
      fs.unlinkSync(overlay);
      removedOverlay = true;
    }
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
