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
 * Prepare `dsh-engineering-policy` as an optional built-in during `HarnessController.performStartOnce`.
 * @param {any} controller
 * @param {() => void} checkCurrent
 * @param {string[]} patchFiles
 */
async function prepareEngineeringPolicyForStart(controller, checkCurrent, patchFiles) {
  const result = await controller.prepareOptionalBuiltin(
    '桌面工程规范（dsh-engineering-policy）',
    () => controller.ensureEngineeringPolicyPlugin(),
    checkCurrent,
  );
  if (result?.overlayFile) patchFiles.push(result.overlayFile);
  if (result && result.ok && result.overlayFile) {
    controller.dsh.log(result.added ? '已接入桌面工程规范' : '桌面工程规范已就绪', 'app');
  }
  return result;
}

module.exports = {
  ENGINEERING_POLICY_PACKAGE,
  ENGINEERING_POLICY_INSERT_ID,
  ensureDesktopEngineeringPolicy,
  prepareEngineeringPolicyForStart,
};
