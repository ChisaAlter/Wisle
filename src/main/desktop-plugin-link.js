'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { removeTreeSync } = require('../shared/fs-safe');

/** @param {string} target */
function linkInfo(target) {
  try { return fs.lstatSync(target); }
  catch (error) { if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error; return null; }
}

/** @param {string} target */
async function linkInfoAsync(target) {
  try { return await fs.promises.lstat(target); }
  catch (error) { if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error; return null; }
}

/**
 * @param {string} source
 * @param {string} target
 */
function directoryLinkMatches(source, target) {
  if (!linkInfo(target)?.isSymbolicLink()) return false;
  try {
    const actual = fs.statSync(target, { bigint: true });
    const expected = fs.statSync(source, { bigint: true });
    // Compare directory identities, not case-sensitive spellings on Windows.
    return actual.isDirectory() && expected.isDirectory()
      && ((actual.ino > 0 && actual.ino === expected.ino && actual.dev === expected.dev)
        || fs.realpathSync.native(target) === fs.realpathSync.native(source));
  } catch (error) { if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error; return false; }
}

/**
 * Async equivalent of {@link directoryLinkMatches} preserving Windows junction
 * and case-insensitive directory identity semantics off the main thread.
 * @param {string} source
 * @param {string} target
 */
async function directoryLinkMatchesAsync(source, target) {
  const info = await linkInfoAsync(target);
  if (!info?.isSymbolicLink()) return false;
  try {
    const [actual, expected] = await Promise.all([
      fs.promises.stat(target, { bigint: true }),
      fs.promises.stat(source, { bigint: true }),
    ]);
    if (!actual.isDirectory() || !expected.isDirectory()) return false;
    if (actual.ino > 0n && actual.ino === expected.ino && actual.dev === expected.dev) return true;
    const [actualReal, expectedReal] = await Promise.all([
      fs.promises.realpath(target),
      fs.promises.realpath(source),
    ]);
    return actualReal === expectedReal;
  } catch (error) { if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error; return false; }
}

/**
 * @param {string} source
 * @param {string} target
 * @returns {boolean} whether a new link was created.
 */
function ensureDirectoryLink(source, target) {
  const sourceReal = fs.realpathSync.native(source);
  if (!fs.statSync(sourceReal).isDirectory()) throw new Error(`Plugin source is not a directory: ${source}`);
  if (directoryLinkMatches(sourceReal, target)) return false;
  const info = linkInfo(target);
  if (info) {
    if (!info.isSymbolicLink()) throw new Error(`refusing to replace unknown content at ${target}`);
    // Unlink the junction itself, never traverse or remove its target tree.
    try { fs.unlinkSync(target); } catch (error) { if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error; }
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  try {
    fs.symlinkSync(sourceReal, target, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    // Another initializer may have filled the slot after our absence check.
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST' || !directoryLinkMatches(sourceReal, target)) throw error;
    return false;
  }
  return true;
}

/** @param {string} target */
function pathExists(target) {
  return Boolean(linkInfo(target));
}

/** @param {string} target */
function removeLinkOrDir(target) {
  removeTreeSync(target);
}

/**
 * Junction/symlink `profileDir/node_modules/<packagePath>` to `sourceDir`.
 * @param {string} sourceDir
 * @param {string} profileDir
 * @param {string} packagePath
 * @returns {boolean} whether a new link was created.
 */
function linkIntoProfileModules(sourceDir, profileDir, packagePath) {
  const linked = path.join(profileDir, 'node_modules', packagePath);
  return ensureDirectoryLink(sourceDir, linked);
}

/**
 * Remove a stale symlink/junction at `profileDir/node_modules/<packagePath>`
 * when it no longer matches `expectedSourceDir` (or points to a deleted legacy
 * install path). Never deletes ordinary directories or traverses targets.
 * @param {string} profileDir
 * @param {string} packagePath
 * @param {string | null | undefined} expectedSourceDir
 * @returns {boolean} whether a stale link was removed.
 */
function pruneStaleProfileJunction(profileDir, packagePath, expectedSourceDir) {
  const linked = path.join(profileDir, 'node_modules', packagePath);
  const info = linkInfo(linked);
  if (!info || !info.isSymbolicLink()) return false;
  if (expectedSourceDir && fs.existsSync(expectedSourceDir) && directoryLinkMatches(expectedSourceDir, linked)) {
    return false;
  }
  try {
    fs.unlinkSync(linked);
    return true;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return false;
    throw error;
  }
}

module.exports = {
  linkInfo,
  linkInfoAsync,
  directoryLinkMatches,
  directoryLinkMatchesAsync,
  ensureDirectoryLink,
  pathExists,
  removeLinkOrDir,
  linkIntoProfileModules,
  pruneStaleProfileJunction,
};
