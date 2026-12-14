import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fail, read } from './gate.mjs';

const localRequire = createRequire(import.meta.url);

/**
 * @typedef {{ desktopPackages: number, compositionRows: number, forkMarkers: number, npmVersion: string }} ForkVerificationStats
 */

/**
 * Determine whether `root` is the official desktop repository or a fork-guarded fixture
 * where missing vendor pin/tree/assertion artifacts must fail closed instead of skipping.
 * @param {string} root
 * @returns {boolean}
 */
function isForkGuardRequired(root) {
  if (
    existsSync(join(root, 'src/shared/harness-desktop-forks.js'))
    || existsSync(join(root, 'vendor/harness-upstream.json'))
    || existsSync(join(root, 'vendor/deepseek-harness/package.json'))
  ) {
    return true;
  }
  const pkgPath = join(root, 'package.json');
  if (!existsSync(pkgPath)) return false;
  try {
    const pkg = JSON.parse(read(pkgPath));
    return pkg?.name === 'deepseek-harness-desktop';
  } catch {
    return false;
  }
}

/**
 * Load canonical pin reader from `src/shared/harness-upstream.js`.
 * @param {string} root
 * @returns {{ readPin: (rootDir: string) => { repo: string, ref: string, sha: string, npm: string } }}
 */
function loadUpstreamPinModule(root) {
  const rootModule = join(root, 'src/shared/harness-upstream.js');
  if (existsSync(rootModule)) {
    return localRequire(rootModule);
  }
  return localRequire('../../src/shared/harness-upstream.js');
}

/**
 * @param {string} root
 * @param {any} mod
 * @param {string[]} violations
 * @returns {ForkVerificationStats | null}
 */
function verifyVendorForks(root, mod, violations) {
  const vendorRoot = join(root, 'vendor/deepseek-harness');
  const vendorPkgPath = join(vendorRoot, 'package.json');
  const upstreamMetaPath = join(root, 'vendor/harness-upstream.json');
  let missingPrerequisite = false;
  if (!existsSync(vendorPkgPath)) {
    fail(violations, 'vendor/deepseek-harness/package.json', 'missing pinned vendor harness package.json; cannot skip fork verification');
    missingPrerequisite = true;
  }
  if (!existsSync(upstreamMetaPath)) {
    fail(violations, 'vendor/harness-upstream.json', 'missing vendor/harness-upstream.json pin; cannot skip fork verification');
    missingPrerequisite = true;
  }
  if (typeof mod.assertDesktopForks !== 'function') {
    fail(violations, 'src/shared/harness-desktop-forks.js', 'assertDesktopForks must be exported as a function');
    missingPrerequisite = true;
  }
  if (missingPrerequisite) return null;

  try {
    const { readPin } = loadUpstreamPinModule(root);
    const pin = readPin(root);
    const npmVersion = pin.npm.trim();
    const result = mod.assertDesktopForks(vendorRoot, npmVersion);
    if (typeof mod.assertUpstreamDiffCoverage === 'function') {
      mod.assertUpstreamDiffCoverage(root);
    }
    return {
      desktopPackages: typeof result?.desktopPackages === 'number' ? result.desktopPackages : mod.DESKTOP_PACKAGES.length,
      compositionRows: typeof result?.compositionRows === 'number' ? result.compositionRows : mod.COMPOSITION_ROWS.length,
      forkMarkers: typeof result?.forkMarkers === 'number' ? result.forkMarkers : mod.FORK_FILE_MARKERS.length,
      npmVersion,
    };
  } catch (error) {
    fail(violations, 'src/shared/harness-desktop-forks.js', error instanceof Error ? error.message : String(error));
    return null;
  }
}

/**
 * @param {any[]} markers
 * @param {string[]} violations
 */
function validateForkMarkerEntries(markers, violations) {
  for (const entry of markers) {
    if (!entry?.file || typeof entry.file !== 'string') {
      fail(violations, 'src/shared/harness-desktop-forks.js', 'fork marker entry is missing a valid file path');
      continue;
    }
    const lists = [
      ['includes', entry.includes],
      ['excludes', entry.excludes],
      ['exports', entry.exports],
      ['ownerOnly', entry.ownerOnly],
    ];
    let invalidList = false;
    let tokenCount = 0;
    for (const [field, value] of lists) {
      if (value === undefined) continue;
      if (!Array.isArray(value)) {
        fail(violations, 'src/shared/harness-desktop-forks.js', `fork marker entry for "${entry.file}" ${field} must be an array`);
        invalidList = true;
        continue;
      }
      tokenCount += value.length;
      for (const token of value) {
        if (typeof token !== 'string' || token.length === 0) {
          fail(violations, 'src/shared/harness-desktop-forks.js', `fork marker entry for "${entry.file}" contains an empty assertion string`);
        }
      }
    }
    const slots = Object.keys(entry.slots ?? {}).length;
    if (!invalidList && !entry.inventory && !slots && tokenCount === 0) {
      fail(violations, 'src/shared/harness-desktop-forks.js', `fork marker entry for "${entry.file}" must identify an inventory path or a shared contract`);
    }
  }
}

/**
 * @param {any} nonBehavioralDiffs
 * @param {string[]} violations
 */
function checkNonBehavioralDiffs(nonBehavioralDiffs, violations) {
  if (nonBehavioralDiffs === undefined) return;
  if (!Array.isArray(nonBehavioralDiffs)) {
    fail(violations, 'src/shared/harness-desktop-forks.js', 'NON_BEHAVIORAL_UPSTREAM_DIFFS must be an array');
    return;
  }
  for (const entry of nonBehavioralDiffs) {
    const hasFile = typeof entry?.file === 'string' && entry.file.trim().length > 0;
    const hasPattern = entry?.pattern instanceof RegExp;
    if (!hasFile && !hasPattern) {
      fail(violations, 'src/shared/harness-desktop-forks.js', 'NON_BEHAVIORAL_UPSTREAM_DIFFS entry must specify a file path or RegExp pattern');
    }
    if (typeof entry?.reason !== 'string' || entry.reason.trim().length === 0) {
      fail(violations, 'src/shared/harness-desktop-forks.js', `NON_BEHAVIORAL_UPSTREAM_DIFFS entry for "${entry?.file || entry?.pattern}" must include a non-empty reason`);
    }
  }
}

/**
 * @param {string} root
 * @param {string[]} violations
 * @returns {ForkVerificationStats | null}
 */
export function checkForkMarkers(root, violations) {
  const forksFile = join(root, 'src/shared/harness-desktop-forks.js');
  if (!existsSync(forksFile)) {
    if (isForkGuardRequired(root)) {
      fail(violations, 'src/shared/harness-desktop-forks.js', 'missing harness-desktop-forks.js in fork-guarded repository');
    }
    return null;
  }
  let mod;
  try {
    mod = localRequire(forksFile);
  } catch (error) {
    fail(
      violations,
      'src/shared/harness-desktop-forks.js',
      `failed to load harness-desktop-forks.js: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
  if (!mod || typeof mod !== 'object') {
    fail(violations, 'src/shared/harness-desktop-forks.js', 'harness-desktop-forks.js must export an object');
    return null;
  }
  let hasInvalidExport = false;
  if (!Array.isArray(mod.DESKTOP_PACKAGES) || mod.DESKTOP_PACKAGES.length === 0) {
    fail(violations, 'src/shared/harness-desktop-forks.js', 'DESKTOP_PACKAGES must not be empty');
    hasInvalidExport = true;
  }
  if (!Array.isArray(mod.COMPOSITION_ROWS) || mod.COMPOSITION_ROWS.length === 0) {
    fail(violations, 'src/shared/harness-desktop-forks.js', 'COMPOSITION_ROWS must not be empty');
    hasInvalidExport = true;
  }
  if (!Array.isArray(mod.FORK_FILE_MARKERS) || mod.FORK_FILE_MARKERS.length === 0) {
    fail(violations, 'src/shared/harness-desktop-forks.js', 'FORK_FILE_MARKERS must not be empty');
    hasInvalidExport = true;
  }
  if (hasInvalidExport) return null;
  validateForkMarkerEntries(mod.FORK_FILE_MARKERS, violations);
  checkNonBehavioralDiffs(mod.NON_BEHAVIORAL_UPSTREAM_DIFFS, violations);
  return verifyVendorForks(root, mod, violations);
}
