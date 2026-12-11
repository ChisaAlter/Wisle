'use strict';

/**
 * Single registration path for main-process IPC channels. Every listener is
 * wrapped so caller authorization (`assertIpcSender` role checks or a
 * channel-owned `authorize`, e.g. an ownership-frame check) and argument
 * shape validation run before the handler — a channel can no longer be
 * mounted with either gate forgotten.
 *
 * `authorize(event)` runs first and its return value is handed to
 * `validate(args, auth)`, so ownership helpers that double as tracking
 * (pty `track`, preview `remember`) or produce a useful result (a role, the
 * owning window/view) fold it into the normalized handler arguments instead
 * of re-running the check inside the handler.
 *
 * `kind: 'invoke'` in the contract mounts `ipcMain.handle`: authorization
 * and validation throws become `invoke` rejections, same as before.
 * `kind: 'send'` mounts `ipcMain.on`: any failure is dropped and logged —
 * a bad `send` must not turn into an uncaught main-process exception.
 */

const { IPC_CONTRACT } = require('../shared/ipc-contract');
const { ipcFailure, normalizeResultFailure } = require('../shared/ipc-validators');

/** Coded rejection shared by channel-owned sender checks. */
function unauthorizedError() {
  return Object.assign(new Error('Unauthorized IPC sender'), { code: 'ERR_DSH_IPC_SENDER' });
}

// #436: kind/roles/validate live in src/shared/ipc-contract.js, not at the
// call site. `contractEntries` is injected only by tests.
/**
 * @param {string} channel
 * @param {readonly import('../shared/ipc-contract').IpcContractRow[]} [contractEntries]
 * @returns {import('../shared/ipc-contract').IpcContractRow | undefined}
 */
function contractEntry(channel, contractEntries) {
  const entries = contractEntries || IPC_CONTRACT;
  return entries.find((candidate) => (
    candidate.channel === channel && candidate.kind !== 'event' && candidate.pending !== true
  ));
}

/**
 * Normalize `{ ok: false, ... }` payloads returned by `result`-mode handlers
 * (both sync and async) while leaving thrown errors and rejections untouched.
 * @param {unknown} output
 * @returns {unknown}
 */
function normalizeHandlerResult(output) {
  if (output && typeof output === 'object' && 'then' in output && typeof output.then === 'function') {
    return output.then(normalizeResultFailure);
  }
  return normalizeResultFailure(output);
}

/**
 * @param {{ on(channel: string, listener: (event: unknown, ...args: unknown[]) => void): unknown, handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): unknown }} ipc
 * @param {{ channel?: unknown, kind?: unknown, roles?: unknown, validate?: unknown, authorize?: unknown, senderOptions?: unknown, handler?: unknown }} spec
 * @param {readonly import('../shared/ipc-contract').IpcContractRow[]} [contractEntries]
 */
function mount(ipc, spec, contractEntries) {
  const { channel, authorize, senderOptions, handler } = spec;
  if (typeof channel !== 'string' || channel === '') {
    throw new TypeError('registerIpc requires a channel name');
  }
  if (spec.kind !== undefined || spec.roles !== undefined || spec.validate !== undefined) {
    throw new TypeError(
      `registerIpc(${channel}): kind/roles/validate are declared in src/shared/ipc-contract.js`,
    );
  }
  if (typeof handler !== 'function') {
    throw new TypeError(`registerIpc(${channel}) requires a handler function`);
  }
  const entry = contractEntry(channel, contractEntries);
  if (!entry) {
    throw new TypeError(
      `registerIpc(${channel}): channel is not declared in src/shared/ipc-contract.js`,
    );
  }
  const validate = entry.validate;
  if (typeof validate !== 'function') {
    throw new TypeError(`registerIpc(${channel}) requires validate and handler functions`);
  }
  if (entry.authorize === 'channel-owned') {
    if (typeof authorize !== 'function') {
      throw new TypeError(`registerIpc(${channel}) requires the module-owned authorize`);
    }
  } else if (authorize !== undefined) {
    throw new TypeError(
      `registerIpc(${channel}) uses role authorization; a call-site authorize is not allowed`,
    );
  }
  const kind = entry.kind === 'send' ? 'on' : 'handle';
  const normalizeResult = kind === 'handle' && entry.errorMode === 'result';
  // Resolved at call time: tests swap './ipc-authorization' in require.cache
  // before loading a module that registers channels through here.
  const check = typeof authorize === 'function'
    ? authorize
    : /** @param {import('./ipc-authorization').IpcEventLike} event */
      (event) => require('./ipc-authorization').assertIpcSender(event, entry.roles,
        /** @type {import('./ipc-authorization').IpcSenderOptions | undefined} */ (senderOptions));
  // The listener mirrors the handler's declared syncness: tests (and any
  // caller invoking the captured listener directly) see a synchronous throw
  // for sync handlers and a rejection for async ones — identical to the
  // direct ipcMain.handle registration this wrapper replaces.
  /** @type {(event: unknown, args: unknown[]) => unknown} */
  const dispatch = (event, args) => {
    const auth = check(event);
    const normalized = validate(args, auth);
    if (!Array.isArray(normalized)) {
      throw new TypeError(`registerIpc(${channel}) validate must return an argument array`);
    }
    const output = handler(event, ...normalized);
    return normalizeResult ? normalizeHandlerResult(output) : output;
  };
  const listener = handler.constructor.name === 'AsyncFunction'
    ? /** @type {(event: unknown, ...args: unknown[]) => Promise<unknown>} */ (async (event, ...args) => dispatch(event, args))
    : /** @type {(event: unknown, ...args: unknown[]) => unknown} */ ((event, ...args) => dispatch(event, args));
  if (kind === 'on') {
    ipc.on(channel, (/** @type {unknown} */ event, /** @type {unknown[]} */ ...args) => {
      try {
        const result = listener(event, ...args);
        if (result && typeof result === 'object' && 'catch' in result && typeof result.catch === 'function') {
          result.catch((/** @type {unknown} */ error) => console.warn(`dshd ipc: ${channel} handler failed`, error));
        }
      } catch (error) {
        console.warn(`dshd ipc: dropped ${channel} message`, error);
      }
    });
    return;
  }
  if (kind !== 'handle') {
    throw new TypeError(`registerIpc(${channel}): unknown kind "${kind}"`);
  }
  ipc.handle(channel, listener);
}

/**
 * Register on Electron's ipcMain (resolved at call time for test seams).
 * @param {Parameters<typeof mount>[1]} spec
 */
function registerIpc(spec) {
  mount(require('electron').ipcMain, spec);
}

/**
 * Bind registration to an injected ipcMain-compatible object.
 * @param {Parameters<typeof mount>[0]} ipc
 * @param {Parameters<typeof mount>[2]} [contractEntries]
 */
function createRegisterIpc(ipc, contractEntries) {
  return (/** @type {Parameters<typeof mount>[1]} */ spec) => mount(ipc, spec, contractEntries);
}

module.exports = {
  registerIpc,
  createRegisterIpc,
  unauthorizedError,
  ipcFailure,
};
