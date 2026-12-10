'use strict';

/**
 * Shared dual-anchor resolution for DeepSeek Harness runtime trees.
 * Supports both the official flattened `node_modules/@deepseek-ai/dsh` layout
 * and the vendored monorepo `apps/cli` layout with deterministic priority.
 */

const fs = require('node:fs');
const path = require('node:path');

const OFFICIAL_DSH_PACKAGE = '@deepseek-ai/dsh';
const OFFICIAL_DESKTOP_HOST_PACKAGE = '@deepseek-ai/dsh-desktop-host';
const OFFICIAL_WEB_FRONTEND_PACKAGE = '@deepseek-ai/dsh-web-frontend';

/**
 * Normalize a candidate root directory.
 * @param {unknown} root
 * @returns {string | null}
 */
function normalizeRoot(root) {
  if (typeof root !== 'string' || !root.trim()) return null;
  return root;
}

/**
 * Return the first candidate path that exists on disk.
 * @param {string[]} candidates
 * @returns {string | null}
 */
function firstExisting(candidates) {
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Ordered candidate `package.json` anchor paths inside a Harness root
 * (`node_modules/@deepseek-ai/dsh/package.json` before `apps/cli/package.json`).
 * @param {string | null | undefined} root
 * @param {{ includeRootPackage?: boolean }} [options]
 * @returns {string[]}
 */
function dshInstallAnchorCandidates(root, options = {}) {
  const dir = normalizeRoot(root);
  if (!dir) return [];
  const candidates = [
    path.join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
    path.join(dir, 'apps', 'cli', 'package.json'),
  ];
  if (options.includeRootPackage === true) {
    candidates.push(path.join(dir, 'package.json'));
  }
  return candidates;
}

/**
 * Return all existing `package.json` anchors inside a Harness root in priority order.
 * @param {string | null | undefined} root
 * @param {{ includeRootPackage?: boolean }} [options]
 * @returns {string[]}
 */
function resolveDshInstallAnchors(root, options = {}) {
  return dshInstallAnchorCandidates(root, options).filter((candidate) => fs.existsSync(candidate));
}

/**
 * Resolve the primary `dsh` installation `package.json` anchor under `root`.
 * Prefers official `node_modules/@deepseek-ai/dsh/package.json`, falling back
 * to source `apps/cli/package.json`. Returns `null` when neither exists.
 * @param {string | null | undefined} root
 * @returns {string | null}
 */
function resolveDshInstallAnchor(root) {
  return firstExisting(dshInstallAnchorCandidates(root));
}

/**
 * Resolve the official Desktop Host runtime entry (`lib/index.js`) under `root`.
 * @param {string | null | undefined} root
 * @returns {string | null}
 */
function resolveOfficialDesktopHostEntry(root) {
  const dir = normalizeRoot(root);
  if (!dir) return null;
  return firstExisting([
    path.join(dir, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'index.js'),
    path.join(dir, 'apps', 'desktop-host', 'lib', 'index.js'),
  ]);
}

/**
 * Resolve the official Desktop Host CLI entry (`lib/cli.js`) under `root`.
 * Note: `desktop-host/lib/cli.js` exports `runDesktopCli(supportDir)` rather
 * than `runCli`, and expects `supportDir/primary-runtime/dependencies/pnpm`.
 * Callers driving `dsh-cli-runner.mjs` (`runCli`) should use {@link resolveDshBinEntry}.
 * @param {string | null | undefined} root
 * @returns {string | null}
 */
function resolveOfficialDesktopHostCliEntry(root) {
  const dir = normalizeRoot(root);
  if (!dir) return null;
  return firstExisting([
    path.join(dir, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js'),
    path.join(dir, 'apps', 'desktop-host', 'lib', 'cli.js'),
  ]);
}

/**
 * Resolve the built `@deepseek-ai/dsh` CLI binary entry (`lib/bin.js`, exporting `runCli`).
 * @param {string | null | undefined} root
 * @returns {string | null}
 */
function resolveDshBinEntry(root) {
  const dir = normalizeRoot(root);
  if (!dir) return null;
  return firstExisting([
    path.join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    path.join(dir, 'apps', 'cli', 'lib', 'bin.js'),
  ]);
}

/**
 * Resolve any CLI entry under `root` in official-first priority order:
 * 1. `node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js`
 * 2. `node_modules/@deepseek-ai/dsh/lib/bin.js`
 * 3. `apps/desktop-host/lib/cli.js`
 * 4. `apps/cli/lib/bin.js`
 * 5. `apps/cli/src/bin.ts`
 * @param {string | null | undefined} root
 * @returns {string | null}
 */
function resolveDshCliEntry(root) {
  const dir = normalizeRoot(root);
  if (!dir) return null;
  return firstExisting([
    path.join(dir, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js'),
    path.join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    path.join(dir, 'apps', 'desktop-host', 'lib', 'cli.js'),
    path.join(dir, 'apps', 'cli', 'lib', 'bin.js'),
    path.join(dir, 'apps', 'cli', 'src', 'bin.ts'),
  ]);
}

/**
 * Resolve the built web frontend `index.html` under `root`.
 * @param {string | null | undefined} root
 * @returns {string | null}
 */
function resolveDshWebDistIndex(root) {
  const dir = normalizeRoot(root);
  if (!dir) return null;
  return firstExisting([
    path.join(dir, 'node_modules', '@deepseek-ai', 'dsh-web-frontend', 'dist', 'index.html'),
    path.join(dir, 'apps', 'web', 'dist', 'index.html'),
  ]);
}

module.exports = {
  OFFICIAL_DSH_PACKAGE,
  OFFICIAL_DESKTOP_HOST_PACKAGE,
  OFFICIAL_WEB_FRONTEND_PACKAGE,
  dshInstallAnchorCandidates,
  resolveDshInstallAnchors,
  resolveDshInstallAnchor,
  resolveOfficialDesktopHostEntry,
  resolveOfficialDesktopHostCliEntry,
  resolveDshBinEntry,
  resolveDshCliEntry,
  resolveDshWebDistIndex,
};
