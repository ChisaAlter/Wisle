'use strict';

const path = require('node:path');

/**
 * @typedef {object} SingleInstanceAppLike
 * @property {() => boolean} requestSingleInstanceLock
 * @property {() => void} quit
 * @property {() => boolean} [isReady]
 * @property {() => Promise<unknown>} [whenReady]
 * @property {(protocol: string, execPath?: string, args?: string[]) => boolean} [setAsDefaultProtocolClient]
 * @property {Function} [on]
 */

/**
 * @typedef {object} DeepLinksLike
 * @property {(rawUrl: unknown) => boolean} [enqueueUrl]
 * @property {(argv: unknown) => number} [enqueueArgv]
 */

/**
 * @typedef {object} RegisterEventsPayload
 * @property {SingleInstanceAppLike} app
 * @property {() => boolean} showForeground
 * @property {(rawUrl: string) => boolean} onDeepLinkUrl
 * @property {(argv: string[]) => void} onSecondInstanceArgv
 * @property {(message: string) => void} log
 */

/**
 * @typedef {object} SingleInstanceBootstrapOptions
 * @property {SingleInstanceAppLike} app
 * @property {{ argv?: string[], execPath?: string, defaultApp?: boolean }} [processObj]
 * @property {() => boolean} [isLauncherPackage]
 * @property {DeepLinksLike | null} [deepLinks]
 * @property {(payload: RegisterEventsPayload) => void} [registerEvents]
 * @property {() => unknown | Promise<unknown>} [showForeground]
 * @property {(message: string) => void} [log]
 * @property {string} [duplicateMessage]
 * @property {string} [protocolScheme]
 */

/**
 * Format an unknown error into a concise log message.
 * @param {unknown} error
 * @returns {string}
 */
function formatError(error) {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

/**
 * Create a readiness-gated foreground invoker that defers pre-ready calls
 * until `app.whenReady()` settles and logs sync/async errors via `logFn`.
 *
 * @param {SingleInstanceAppLike} app
 * @param {(() => unknown | Promise<unknown>) | undefined} showForeground
 * @param {(message: string) => void} logFn
 */
function createForegroundGate(app, showForeground, logFn) {
  let pendingForeground = false;
  let readySettled = typeof app.isReady === 'function' ? Boolean(app.isReady()) : false;

  /** @param {unknown} error */
  function logForegroundError(error) {
    logFn(`foreground presentation failed: ${formatError(error)}`);
  }

  function invokeShowForeground() {
    if (typeof showForeground !== 'function') return;
    try {
      const result = showForeground();
      if (result && typeof (/** @type {PromiseLike<unknown>} */ (result)).then === 'function') {
        void Promise.resolve(result).catch(logForegroundError);
      }
    } catch (error) {
      logForegroundError(error);
    }
  }

  function isAppReady() {
    if (readySettled) return true;
    return typeof app.isReady === 'function' ? Boolean(app.isReady()) : true;
  }

  /**
   * Present foreground immediately when Electron is ready, or defer once
   * until `app.whenReady()` resolves.
   * @returns {boolean} true if presented immediately, false if deferred
   */
  function requestForeground() {
    if (!isAppReady()) {
      pendingForeground = true;
      return false;
    }
    pendingForeground = false;
    invokeShowForeground();
    return true;
  }

  /**
   * Mark readiness settled and flush any deferred foreground request once.
   * @returns {boolean} true if a pending foreground request was flushed
   */
  function flushPendingForeground() {
    readySettled = true;
    if (!pendingForeground) return false;
    pendingForeground = false;
    invokeShowForeground();
    return true;
  }

  return {
    requestForeground,
    flushPendingForeground,
    hasPendingForeground: () => pendingForeground,
  };
}

/**
 * Register the custom protocol client and enqueue cold-start argv for
 * non-launcher packages.
 *
 * @param {SingleInstanceAppLike} app
 * @param {{ argv?: string[], execPath?: string, defaultApp?: boolean }} processObj
 * @param {DeepLinksLike | null} deepLinks
 * @param {string} protocolScheme
 */
function registerProtocolAndStartupArgv(app, processObj, deepLinks, protocolScheme) {
  const argv = Array.isArray(processObj?.argv) ? processObj.argv : [];
  if (typeof app.setAsDefaultProtocolClient === 'function') {
    if (processObj?.defaultApp && argv.length >= 2) {
      app.setAsDefaultProtocolClient(protocolScheme, processObj.execPath, [path.resolve(argv[1])]);
    } else {
      app.setAsDefaultProtocolClient(protocolScheme);
    }
  }
  if (deepLinks && typeof deepLinks.enqueueArgv === 'function') {
    deepLinks.enqueueArgv(argv);
  }
}

/**
 * Acquire the single-instance lock, optionally register the custom protocol
 * and enqueue startup argv for main-package builds, and gate foreground
 * presentation until `app.isReady()` / `app.whenReady()` settles.
 *
 * Kept free of top-level `electron` imports so `node --test` can execute
 * every lock, protocol, deep-link, and relaunch path directly.
 *
 * @param {SingleInstanceBootstrapOptions} options
 */
function bootstrapSingleInstance({
  app,
  processObj = process,
  isLauncherPackage = () => false,
  deepLinks = null,
  registerEvents,
  showForeground,
  log = () => {},
  duplicateMessage = '',
  protocolScheme = 'wisle',
}) {
  const logFn = typeof log === 'function' ? log : () => {};
  const gate = createForegroundGate(app, showForeground, logFn);

  const gotLock = Boolean(app.requestSingleInstanceLock());
  if (!gotLock) {
    if (duplicateMessage) logFn(duplicateMessage);
    app.quit();
    return { gotLock: false, ...gate };
  }

  const launcherPkg = typeof isLauncherPackage === 'function' ? Boolean(isLauncherPackage()) : false;
  if (!launcherPkg) {
    registerProtocolAndStartupArgv(app, processObj, deepLinks, protocolScheme);
  }

  /**
   * @param {string} rawUrl
   * @returns {boolean}
   */
  const onDeepLinkUrl = (rawUrl) => {
    if (!launcherPkg && deepLinks && typeof deepLinks.enqueueUrl === 'function') {
      return Boolean(deepLinks.enqueueUrl(rawUrl));
    }
    return false;
  };

  /** @param {string[]} commandLine */
  const onSecondInstanceArgv = (commandLine) => {
    if (!launcherPkg && deepLinks && typeof deepLinks.enqueueArgv === 'function') {
      deepLinks.enqueueArgv(commandLine);
    }
  };

  if (typeof app.whenReady === 'function') {
    void Promise.resolve(app.whenReady()).then(() => {
      gate.flushPendingForeground();
    }, () => {});
  }

  if (typeof registerEvents === 'function') {
    registerEvents({
      app,
      showForeground: gate.requestForeground,
      onDeepLinkUrl,
      onSecondInstanceArgv,
      log: logFn,
    });
  } else if (typeof app.on === 'function') {
    app.on('second-instance', (/** @type {unknown} */ _event, /** @type {unknown} */ commandLine) => {
      const nextArgv = Array.isArray(commandLine) ? commandLine : [];
      onSecondInstanceArgv(nextArgv);
      if (nextArgv.includes('--background')) return;
      gate.requestForeground();
    });
  }

  return { gotLock: true, ...gate };
}

module.exports = { bootstrapSingleInstance };
