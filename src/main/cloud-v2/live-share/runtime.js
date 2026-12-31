'use strict';

const { WebSocket } = require('ws');
const { createCloudError, isPlainObject } = require('../../crypto-envelope');
const { createCachedWorkspaceAuthority } = require('../../workspace-authority');
const { createCloudShareBridge } = require('./cloud-share-bridge');
const { createCloudShareDispatchHandlers, isCloudShareRpcMethod } = require('./cloud-share-dispatch');
const { wrapWorkspaceAuthorityWithExclusions } = require('./cloud-share-exclusions');
const { buildCloudShareFrame } = require('./tunnel-protocol');

/** @param {any} authority @param {unknown} root @param {unknown} relative */
function resolveAuthorizedTarget(authority, root, relative) {
  const cwd = authority.resolveAuthorizedCwd(root);
  if (!cwd) throw createCloudError('WORKSPACE_UNAUTHORIZED', 'Unauthorized workspace');
  if (relative == null || relative === '') return { cwd, targetPath: null };
  const targetPath = typeof relative === 'string' && authority.resolveInside(cwd, relative);
  if (!targetPath) throw createCloudError('WORKSPACE_UNAUTHORIZED', 'Unauthorized file');
  return { cwd, targetPath };
}

/**
 * One bridge per authenticated socket. No catalog, approvals or request cache
 * may survive replacement of the signed-in account or its device tunnel.
 * @param {{ userDataDir: string, machineId: string, primaryOrigin: string, workspaceAuthority?: any,
 * getHarnessOrigin: () => string | null, getHarnessCookie?: () => string,
 * log?: (message: string) => void }} options
 */
function createLiveShare(options) {
  const listeners = new Set();
  const notify = () => { for (const listener of listeners) listener(); };
  const authority = options.workspaceAuthority ? { get: () => options.workspaceAuthority } : createCachedWorkspaceAuthority();
  let generation = 0;
  /** @type {ReturnType<typeof createCloudShareBridge> | null} */
  let bridge = null;
  /** @type {ReturnType<typeof createCloudShareDispatchHandlers> | null} */
  let dispatch = null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let retry;

  function disconnect() {
    generation++;
    clearTimeout(retry);
    dispatch = null;
    if (!bridge) return;
    bridge.dispose();
    bridge = null;
    notify();
  }

  /**
   * @param {import('../device-tunnel/device-tunnel-client').DeviceTunnelTarget} target
   * @param {string} deviceId
   * @param {(frame: Record<string, any>) => boolean} send
   * @param {() => number} buffered
   */
  async function connect(target, deviceId, send, buffered) {
    disconnect();
    if (target.origin !== options.primaryOrigin) return;
    const epoch = generation;
    try {
      const auth = await target.provider.getAuthStatus(await target.getRequestContext());
      if (epoch !== generation || auth.userId !== target.userId ||
          !auth.accountHubSpaceId || auth.accountHubSpaceId !== target.spaceId) return;
      const current = createCloudShareBridge({
        ...options, WebSocketImpl: WebSocket,
        getSession: () => epoch === generation ? { serverOrigin: target.origin, userId: target.userId } : null,
        getAccountHubSpaceId: () => target.spaceId,
        getDeviceId: () => deviceId,
        isHubTunnelConnected: () => generation === epoch && !!options.getHarnessOrigin(),
        sendHubFrame: frame => generation === epoch && send(frame),
        getHubBufferedAmount: buffered,
        publishHubCloudShare: cfg => generation === epoch && !!cfg && send(buildCloudShareFrame({
          ...cfg, enabled: cfg.enabled && !!options.getHarnessOrigin(),
        })),
        onStateChanged: notify,
      });
      bridge = current;
      dispatch = createCloudShareDispatchHandlers({
        getCloudShareContext: () => ({
          cloudShareEnabled: current.isOnline() && !!options.getHarnessOrigin(), ownerUserId: target.userId,
          accountHubSpaceId: target.spaceId, machineId: current.machineId,
          exclusionsStore: current.exclusionsStore,
          resolveWorkspaceById: current.resolveWorkspaceById,
          resolveSessionContext: current.resolveSessionContext,
          resolveParentSession: current.resolveParentSession,
          resolveApprovalSessionId: current.resolveApprovalSessionId,
          forwardRemoteApprovalDecision: current.forwardRemoteApprovalDecision,
          getHarnessOrigin: options.getHarnessOrigin, getHarnessCookie: options.getHarnessCookie,
        }),
        getAuthority: () => wrapWorkspaceAuthorityWithExclusions(authority.get(), current.exclusionsStore),
        resolveAuthorizedTarget,
      });
      await current.startVerifiedShare();
    } catch {
      if (epoch !== generation) return;
      options.log?.('云端共享暂不可用，将自动重试。');
      disconnect();
      retry = setTimeout(() => void connect(target, deviceId, send, buffered), 15_000);
      retry.unref?.();
    }
  }

  /** @param {string} method @param {unknown} params @returns {import('../device-tunnel/device-tunnel-client').DeviceRpcHandler | undefined} */
  function handlerFor(method, params) {
    if (!isCloudShareRpcMethod(method) || method !== method.trim()) return;
    // Native V2 peer creation uses a flat request. Gateway calls wrap Harness args.
    if (method === 'host.session.create' && isPlainObject(params) && !params.args && !params.request) return;
    return async request => {
      if (!dispatch || !isPlainObject(request.params)) throw createCloudError('CLOUD_SHARE_DISABLED', 'Sharing unavailable');
      return dispatch.handlers[method](request.params, request);
    };
  }

  return {
    connect, disconnect, handlerFor,
    stream(/** @type {Record<string, unknown>} */ frame) { bridge?.handleIncomingStreamFrame(frame); },
    harnessChanged() {
      if (!bridge) return;
      if (!options.getHarnessOrigin()) {
        bridge.handleHubDisconnected('harness-offline');
        return;
      }
      void bridge.handleHubConnected().catch(() => options.log?.('无法刷新云端共享目录。'));
    },
    subscribe(/** @type {() => void} */ listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    snapshot() {
      return bridge ? { enabled: bridge.isEnabled(), online: bridge.isOnline() && !!options.getHarnessOrigin() } : null;
    },
    async setEnabled(/** @type {boolean} */ enabled) {
      if (!bridge) throw createCloudError('ACCOUNT_HUB_UNAVAILABLE', 'Personal space unavailable');
      await bridge.setConfig({ enabled });
    },
  };
}

module.exports = { createLiveShare };
