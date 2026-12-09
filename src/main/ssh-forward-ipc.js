'use strict';

const { createCachedWorkspaceAuthority } = require('./workspace-authority');
const { createRegisterIpc } = require('./ipc-register');
const { getSshBridge } = require('./ssh-bridge');

function createDynamicWorkspaceAuthority() {
  const cached = createCachedWorkspaceAuthority({ allowScratchCwd: true });
  return {
    resolveAuthorizedCwd: (/** @type {unknown} */ cwd) => cached.get().resolveAuthorizedCwd(cwd),
  };
}

/**
 * Register ephemeral SSH port-forward IPC channels for remote preview URLs.
 * Every tunnel opened through these channels is memory-only (never persisted
 * to forwards.json) and owned by the requesting renderer WebContents so it is
 * automatically reaped on navigation, reload, crash, or window teardown.
 *
 * @param {import('electron').IpcMain} ipcMain
 * @param {ReturnType<typeof getSshBridge> | null} [bridge]
 * @param {{
 *   authorize?: (event: any) => void,
 *   workspaceAuthority?: { resolveAuthorizedCwd: (cwd: unknown) => string | null },
 * }} [options]
 */
function registerSshForwardIpc(ipcMain, bridge = null, options = {}) {
  const authorize = typeof options.authorize === 'function' ? options.authorize : () => {};
  const workspaceAuthority = options.workspaceAuthority ?? createDynamicWorkspaceAuthority();
  const resolveBridge = () => bridge || getSshBridge();

  /** @type {Map<string, any>} */
  const owners = new Map();
  /** @type {Map<any, Set<string>>} */
  const senderForwards = new Map();
  /** @type {Set<any>} */
  const watchedSenders = new Set();

  /** @param {any} event */
  function requireSender(event) {
    authorize(event);
    const sender = event && event.sender ? event.sender : null;
    if (!sender || (typeof sender.isDestroyed === 'function' && sender.isDestroyed())) {
      const error = new Error('Unauthorized IPC sender');
      /** @type {any} */ (error).code = 'ERR_DSH_IPC_SENDER';
      throw error;
    }
    return sender;
  }

  /** @param {string} id */
  function untrackForward(id) {
    const owner = owners.get(id);
    if (!owner) return;
    owners.delete(id);
    const ids = senderForwards.get(owner);
    if (ids) {
      ids.delete(id);
      if (ids.size === 0) senderForwards.delete(owner);
    }
  }

  /** @param {any} sender */
  function reapSender(sender) {
    watchedSenders.delete(sender);
    const ids = senderForwards.get(sender);
    if (!ids) return;
    senderForwards.delete(sender);
    const activeBridge = resolveBridge();
    for (const id of [...ids]) {
      owners.delete(id);
      try {
        activeBridge.stopEphemeralForward(id);
      } catch {
        // Best-effort cleanup on sender teardown.
      }
    }
  }

  /** @param {any} sender */
  function watchSender(sender) {
    if (watchedSenders.has(sender)) return;
    watchedSenders.add(sender);
    const reap = () => reapSender(sender);
    if (typeof sender.once === 'function') {
      sender.once('did-navigate', reap);
      sender.once('render-process-gone', reap);
      sender.once('destroyed', reap);
    }
  }

  /**
   * @param {any} sender
   * @param {string} id
   */
  function trackForward(sender, id) {
    owners.set(id, sender);
    let ids = senderForwards.get(sender);
    if (!ids) {
      ids = new Set();
      senderForwards.set(sender, ids);
    }
    ids.add(id);
    watchSender(sender);
  }

  const register = createRegisterIpc(ipcMain);

  register({
    channel: 'shell:ssh-forward-open',
    authorize: requireSender,
    handler: async (/** @type {any} */ _event, /** @type {any} */ sender, /** @type {any} */ input) => {
      const body = input && typeof input === 'object' ? input : {};
      const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
      const rawCwd = typeof body.cwd === 'string' ? body.cwd : '';
      if (!rawUrl) {
        return { ok: false, forwarded: false, message: 'URL is required.' };
      }
      const authorizedCwd = workspaceAuthority.resolveAuthorizedCwd(rawCwd);
      if (!authorizedCwd) {
        return { ok: false, forwarded: false, message: 'Workspace is not authorized.' };
      }
      const activeBridge = resolveBridge();
      const binding = await activeBridge.resolveWorkspace(authorizedCwd);
      if (!binding) {
        return { ok: true, forwarded: false, localUrl: rawUrl };
      }
      const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim()
        ? body.sessionId.trim()
        : null;
      const result = await activeBridge.openEphemeralForward(binding, { url: rawUrl, sessionId });
      if (!result || !result.ok) {
        return result || { ok: false, forwarded: false, message: 'Failed to open SSH port forward.' };
      }
      if (typeof sender.isDestroyed === 'function' && sender.isDestroyed()) {
        if (!result.reused && result.id) {
          try { activeBridge.stopEphemeralForward(result.id); } catch { /* ignore */ }
        }
        const error = new Error('Unauthorized IPC sender');
        /** @type {any} */ (error).code = 'ERR_DSH_IPC_SENDER';
        throw error;
      }
      if (result.id) {
        trackForward(sender, result.id);
      }
      return result;
    },
  });

  register({
    channel: 'shell:ssh-forward-stop',
    authorize: requireSender,
    handler: (/** @type {any} */ _event, /** @type {any} */ sender, /** @type {unknown} */ id) => {
      if (!id || typeof id !== 'string') {
        return { ok: false };
      }
      const owner = owners.get(id);
      if (owner && owner !== sender) {
        return { ok: false, message: 'Unauthorized forward id.' };
      }
      untrackForward(id);
      const stopped = Boolean(resolveBridge().stopEphemeralForward(id));
      return { ok: stopped };
    },
  });

  register({
    channel: 'shell:ssh-forward-list',
    authorize: requireSender,
    handler: (/** @type {any} */ _event, /** @type {any} */ sender, /** @type {unknown} */ sessionId) => {
      const ownedIds = senderForwards.get(sender);
      if (!ownedIds || ownedIds.size === 0) return [];
      const active = resolveBridge().listEphemeralForwards(
        typeof sessionId === 'string' && sessionId ? sessionId : undefined,
      );
      return active.filter((/** @type {{ id: string }} */ item) => ownedIds.has(item.id));
    },
  });

  function stopAll() {
    const activeBridge = resolveBridge();
    for (const id of [...owners.keys()]) {
      try {
        activeBridge.stopEphemeralForward(id);
      } catch {
        // Best-effort cleanup.
      }
    }
    owners.clear();
    senderForwards.clear();
    watchedSenders.clear();
  }

  return { stopAll };
}

module.exports = {
  registerSshForwardIpc,
};
