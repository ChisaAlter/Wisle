'use strict';

// Dual-layout CJS loader for canonical `vendor/dsh-shared/lib/git-snapshot-core.cjs`:
// - Dev / tests: `<repo>/vendor/dsh-shared/lib/git-snapshot-core.cjs`
// - Packaged Electron (`app.asar` + `extraResources`): `<resourcesPath>/vendor/dsh-shared/lib/git-snapshot-core.cjs`
const fs = require('node:fs');
const path = require('node:path');

/** @type {any} */
let cachedCore = null;

/**
 * Load the cloud-free hardened Git snapshot core across both source and packaged Electron layouts.
 * @returns {any}
 */
function loadGitSnapshotCore() {
  if (cachedCore) return cachedCore;
  const candidates = [
    path.join(__dirname, '..', '..', 'vendor', 'dsh-shared', 'lib', 'git-snapshot-core.cjs'),
    ...(typeof process.resourcesPath === 'string' && process.resourcesPath
      ? [path.join(process.resourcesPath, 'vendor', 'dsh-shared', 'lib', 'git-snapshot-core.cjs')]
      : []),
  ];
  const target = candidates.find((candidate) => fs.existsSync(candidate));
  if (!target) {
    throw new Error(
      `git-snapshot-core: unable to locate vendor/dsh-shared/lib/git-snapshot-core.cjs; checked:\n  ${candidates.join('\n  ')}`,
    );
  }
  cachedCore = require(target);
  return cachedCore;
}

module.exports = {
  loadGitSnapshotCore,
};
