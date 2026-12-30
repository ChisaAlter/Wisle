'use strict';

const { assertLoopbackBaseUrl, callLocalHarnessRpc } = require('../device-tunnel/device-rpc-handler');
const { createVaultApi } = require('./api');
const { createCatalog } = require('./catalog');
const { digest, isLocalOnlyProvider } = require('./profiles');

/** @param {string | null} value */
function assertLoopbackOrNull(value) {
  try { assertLoopbackBaseUrl(value); return true; } catch { return false; }
}

/** @param {any} options */
function createModelVaultSync(options) {
  const { accounts, primaryOrigin, getDaemonBaseUrl, getDaemonCookie } = options;
  const catalog = options.catalog ?? createCatalog({
    ...options,
    rpc: options.rpc ?? ((/** @type {string} */ method, /** @type {Record<string, unknown>} */ args) =>
      callLocalHarnessRpc({ baseUrl: assertLoopbackBaseUrl(getDaemonBaseUrl?.()), cookie: getDaemonCookie?.() || '', method, args })),
  });
  const listeners = new Set();
  let enabled = false;
  let disposed = false;
  let version = 0;
  let controller = new AbortController();
  let queue = Promise.resolve();
  /** @type {any} */
  let active = null;
  let needsCleanup = true;

  function current() {
    const session = accounts.current();
    const conn = session?.conn;
    return conn?.kind === 'primary-cloud' && conn.origin === primaryOrigin && conn.userId && conn.spaceId ? session : null;
  }

  function localReady() {
    return Boolean(options.rpc || (getDaemonBaseUrl && assertLoopbackOrNull(getDaemonBaseUrl())));
  }

  /** @param {boolean} value */
  function update(value) {
    enabled = value;
    for (const listener of listeners) listener();
  }

  /** @param {any} session */
  function resetForScope(session) {
    active = session;
    needsCleanup = true;
    version = 0;
    update(false);
  }

  /** @param {boolean} [desired] */
  function refresh(desired) {
    if (disposed) return Promise.resolve();
    const session = current();
    if (session !== active || desired !== undefined) {
      controller.abort();
      controller = new AbortController();
      if (session !== active || desired === false) resetForScope(session);
    }
    const { signal } = controller;
    const task = queue.then(async () => {
      signal.throwIfAborted();
      if (!localReady()) return;
      if (!session) {
        if (needsCleanup) {
          await catalog.clear();
          needsCleanup = false;
        }
        return;
      }
      const scope = digest([primaryOrigin, session.conn.userId, session.conn.spaceId]);
      if (desired === false) {
        const api = createVaultApi(accounts, session, signal, options.transport);
        try {
          await api.settings(false);
        } finally {
          await catalog.clear();
          needsCleanup = false;
        }
        return;
      }
      if (needsCleanup) {
        await catalog.clear();
        signal.throwIfAborted();
        needsCleanup = false;
      }
      const api = createVaultApi(accounts, session, signal, options.transport);
      const setting = await api.settings(desired === true ? true : undefined);
      signal.throwIfAborted();
      if (!setting.enabled) {
        await catalog.clear();
        signal.throwIfAborted();
        version = 0;
        needsCleanup = false;
        if (enabled) update(false);
        return;
      }
      const next = await catalog.sync(api, scope, version, signal);
      signal.throwIfAborted();
      version = next;
      if (!enabled) update(true);
    });
    queue = task.catch(() => {
      if (!signal.aborted) version = 0;
    });
    return task;
  }

  const poll = () => {
    if (!localReady()) return;
    void refresh().catch(() => {
      // Background reconciliation retries on the next interval or session event.
    });
  };
  const unsubscribe = accounts.subscribe(() => { if (active !== current()) poll(); });
  const timer = setInterval(poll, options.pollIntervalMs ?? 30000);
  timer.unref();
  const initialTimer = setTimeout(poll, options.initialDelayMs ?? 1000);
  initialTimer.unref();

  return {
    isLocalOnlyProvider,
    isEnabled: () => enabled && active === current(),
    /** @param {boolean} value */
    async setEnabled(value) {
      if (!current() || disposed) throw new Error('Model vault unavailable');
      await refresh(value);
    },
    /** @param {() => void} listener */
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    refresh,
    dispose() {
      disposed = true;
      controller.abort();
      clearInterval(timer);
      clearTimeout(initialTimer);
      unsubscribe();
      listeners.clear();
    },
  };
}

module.exports = { createModelVaultSync, isLocalOnlyProvider };
