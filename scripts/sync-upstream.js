'use strict';

const path = require('node:path');
const { assertDesktopForks } = require('../src/shared/harness-desktop-forks');
const { parseSyncArgs, syncHarness } = require('../src/shared/harness-sync');

/**
 * @typedef {Object} RunSyncUpstreamOptions
 * @property {string[]} [argv]
 * @property {string} [root]
 * @property {typeof parseSyncArgs} [parseArgs]
 * @property {typeof syncHarness} [runSync]
 * @property {typeof assertDesktopForks} [checkDesktopForks]
 * @property {(message: string) => void} [onError]
 */

/**
 * @param {RunSyncUpstreamOptions} [options]
 * @returns {number}
 */
function runSyncUpstream(options = {}) {
  const {
    argv = process.argv.slice(2),
    root = path.join(__dirname, '..'),
    parseArgs = parseSyncArgs,
    runSync = syncHarness,
    checkDesktopForks = assertDesktopForks,
    onError = (message) => console.error(message),
  } = options;

  const args = parseArgs(argv);
  const result = runSync({ root, args });
  if (result.status === 'conflict') {
    return 2;
  }
  if (result.status === 'applied') {
    if (!('pin' in result) || !result.pin) {
      onError('desktop fork check failed: sync result is missing pin metadata');
      return 1;
    }
    try {
      checkDesktopForks(path.join(root, 'vendor', 'deepseek-harness'), result.pin.npm);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      onError(`desktop fork check failed: ${message}`);
      return 1;
    }
    return 0;
  }
  if (result.status === 'aborted' || result.status === 'dry-run') {
    return 0;
  }
  return 1;
}

if (require.main === module) {
  process.exit(runSyncUpstream());
}

module.exports = {
  runSyncUpstream,
};
