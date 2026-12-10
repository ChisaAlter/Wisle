'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ensureDirectoryLink } = require('./desktop-plugin-link');
const { missingDeclaredEntries, missingRuntimeFiles } = require('./plugin-runtime-files');
const { webProfileDir } = require('./plugins');
const { atomicWriteFileIfChangedSync } = require('../shared/fs-safe');

const ENGINEERING_POLICY_PACKAGE = 'dsh-engineering-policy';
const ENGINEERING_POLICY_INSERT_ID = 'dsh-engineering-policy';
const ENGINEERING_POLICY_OVERLAY_FILENAME = 'desktop-engineering-policy.patch.yml';

function defaultSourceDir() {
  try {
    const { projectRoot } = require('./paths');
    return path.join(projectRoot(), 'vendor', 'dsh-engineering-policy');
  } catch {
    return path.join(__dirname, '..', '..', 'vendor', 'dsh-engineering-policy');
  }
}

/**
 * @param {string} sourceDir
 * @param {string} profileDir
 */
function linkIntoProfileModules(sourceDir, profileDir) {
  const linked = path.join(profileDir, 'node_modules', ENGINEERING_POLICY_PACKAGE);
  ensureDirectoryLink(sourceDir, linked);
}

/**
 * Wire the desktop-owned zero-fork `dsh-engineering-policy` plugin via `--patch` overlay
 * (`desktop-plugins/dsh-engineering-policy/desktop-engineering-policy.patch.yml`) on EVERY
 * start (both full and `--skip-user-plugins` recovery starts).
 *
 * @param {{ sourceDir?: string, profileDir?: string }} [options]
 * @returns {{ ok: boolean, added: boolean, sourceDir: string | null, overlayFile?: string, error?: string }}
 */
function ensureDesktopEngineeringPolicy(options = {}) {
  const sourceDir = options.sourceDir || defaultSourceDir();
  const profileDir = options.profileDir || webProfileDir();
  const pkgFile = path.join(sourceDir, 'package.json');
  if (!fs.existsSync(pkgFile)) {
    return { ok: false, added: false, sourceDir: null, error: 'missing-source:package.json' };
  }

  let manifest = null;
  try {
    manifest = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
  } catch {
    // Unreadable manifest reported below.
  }
  const missingEntries = manifest ? missingDeclaredEntries(sourceDir, manifest) : ['package.json'];
  const missingDeps = missingRuntimeFiles(sourceDir);
  if (missingEntries.length || missingDeps.length) {
    return {
      ok: false,
      added: false,
      sourceDir,
      error: `missing-source:${[...missingEntries, ...missingDeps].join(',')}`,
    };
  }

  const destDir = path.join(profileDir, 'desktop-plugins', 'dsh-engineering-policy');
  const overlayFile = path.join(destDir, ENGINEERING_POLICY_OVERLAY_FILENAME);
  const existed = fs.existsSync(overlayFile);

  linkIntoProfileModules(sourceDir, profileDir);

  fs.mkdirSync(destDir, { recursive: true });
  const overlayContents = [
    '# Desktop-managed overlay passed to EVERY start (full and skip) via',
    '# --patch: mounts zero-fork Wisle engineering policy into coding sessions.',
    '# Regenerated on every start; do not edit.',
    '- insert:',
    `    - id: ${ENGINEERING_POLICY_INSERT_ID}`,
    `      name: ${JSON.stringify(ENGINEERING_POLICY_PACKAGE)}`,
    '',
  ].join('\n');
  atomicWriteFileIfChangedSync(overlayFile, overlayContents, { encoding: 'utf8' });
  return {
    ok: true,
    added: !existed,
    sourceDir,
    overlayFile,
  };
}

/**
 * Wrap `dsh.start` once so every Harness start (full and `--skip-user-plugins`)
 * attaches the zero-fork `dsh-engineering-policy` overlay without duplicates.
 *
 * @param {any} dsh
 * @param {() => { ok?: boolean, overlayFile?: string, error?: string }} [ensureOverlay]
 * @returns {any}
 */
function attachDesktopEngineeringPolicyOverlay(dsh, ensureOverlay = ensureDesktopEngineeringPolicy) {
  if (!dsh || typeof dsh.start !== 'function') return dsh;
  if (dsh.start._wisleEngineeringPolicyAttached === true) return dsh;
  const origStart = dsh.start.bind(dsh);
  /** @param {any} [startOptions] */
  const wrappedStart = async (startOptions = {}) => {
    const basePatches = Array.isArray(startOptions?.patchFiles) ? startOptions.patchFiles : [];
    const patchFiles = [...basePatches];
    try {
      const result = ensureOverlay();
      if (result?.ok && result.overlayFile && !patchFiles.includes(result.overlayFile)) {
        patchFiles.push(result.overlayFile);
      } else if (result && result.ok === false) {
        dsh.log?.(`桌面工程规范插件未接入：${result.error || 'unknown'}`, 'app');
      }
    } catch (error) {
      dsh.log?.(`桌面工程规范插件准备失败：${error instanceof Error ? error.message : String(error)}`, 'app');
    }
    return origStart({ ...startOptions, patchFiles });
  };
  wrappedStart._wisleEngineeringPolicyAttached = true;
  dsh.start = wrappedStart;
  return dsh;
}

module.exports = {
  ENGINEERING_POLICY_PACKAGE,
  ENGINEERING_POLICY_INSERT_ID,
  ensureDesktopEngineeringPolicy,
  attachDesktopEngineeringPolicyOverlay,
};
