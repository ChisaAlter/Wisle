'use strict';

const { getSshBridge } = require('./ssh-bridge');

/**
 * Default remote workspace resolver for PTY controller.
 * @param {string} cwd
 */
function defaultResolveRemote(cwd) {
  return getSshBridge().resolveWorkspace(cwd);
}

/**
 * Default remote PTY spawner for PTY controller.
 * @param {any} binding
 * @param {any} opts
 */
function defaultSpawnRemote(binding, opts) {
  return getSshBridge().spawnShell(binding, opts);
}

/**
 * Format the `ptyCreate` response payload, attaching remote identity when applicable.
 * @param {string} id
 * @param {any} remoteBinding
 */
function formatPtyCreateResult(id, remoteBinding) {
  if (!remoteBinding) return { id };
  return {
    id,
    remote: {
      host: remoteBinding.machine.host,
      port: remoteBinding.machine.port,
      username: remoteBinding.machine.username,
      remotePath: remoteBinding.remoteCwd || remoteBinding.remotePath,
    },
  };
}

/**
 * Resolve and spawn either a remote SSH PTY or the local PTY backend.
 * @param {{
 *   cwd: string,
 *   dimensions: { cols: number, rows: number },
 *   shellIntegration?: boolean,
 *   remoteBinding: any,
 *   backend: Function | null,
 *   spawnRemote: (binding: any, opts: any) => Promise<any>,
 *   callbacks: { onData: (data: string) => void, onExit: (code: number) => void },
 * }} params
 */
async function spawnPtySession({ cwd, dimensions, shellIntegration, remoteBinding, backend, spawnRemote, callbacks }) {
  if (remoteBinding) {
    return spawnRemote(remoteBinding, { cols: dimensions.cols, rows: dimensions.rows, ...callbacks });
  }
  if (!backend) {
    throw new Error('terminal backend unavailable');
  }
  return backend({ cwd, cols: dimensions.cols, rows: dimensions.rows, shellIntegration, ...callbacks });
}

module.exports = {
  defaultResolveRemote,
  defaultSpawnRemote,
  formatPtyCreateResult,
  spawnPtySession,
};
