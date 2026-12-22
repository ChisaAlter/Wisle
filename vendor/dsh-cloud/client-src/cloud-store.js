/**
 * External store bridging the frozen `window.shell.cloud` desktop contract
 * and real `src/main/cloud/cloud-runtime.js` + `credential-broker.js` shapes
 * cleanly into `dsh-cloud` components and tests.
 */

import {
  TRUST_MODES,
  authContextOf,
  buildRoutingPolicy,
  createEmptyCloudState,
  deviceStateNameOf,
  extractAuthProviders,
  getRoutableRemoteDevices,
  isDeviceBlocked,
  normalizeBillingSummary,
  normalizeCloudShareState,
  normalizeDeviceState,
  normalizeExecutionTarget,
  normalizeLinkedServerEntry,
  normalizeSpaceEntry,
  normalizeSubscriptionSummary,
  normalizeTrustMode,
  pickRawCloudShare,
  resolveCloudBridge,
  routingPresetOf,
  sameAuthContext,
} from './cloud-store-normalize.js';
import { getActiveCloudLocale, translateCloud } from './locales.js';
import { createCloudOAuthController } from './cloud-store-oauth.js';
import { createCloudSyncController } from './cloud-store-sync.js';

export {
  TRUST_MODES,
  buildRoutingPolicy,
  deviceStateNameOf,
  extractAuthProviders,
  getRoutableRemoteDevices,
  isDeviceBlocked,
  normalizeBillingSummary,
  normalizeDeviceState,
  resolveCloudBridge,
  routingPresetOf,
};

const DEFAULT_PROFILE_SYNC_COOLDOWN_MS = 10_000;

function openExternalUrlSafe(rawUrl) {
  if (typeof rawUrl !== 'string') return;
  const target = rawUrl.trim();
  if (!/^https?:\/\//i.test(target)) return;
  const win = typeof globalThis !== 'undefined' ? /** @type {any} */ (globalThis).window || globalThis : null;
  const openExternalFn = typeof win?.shell?.openExternal === 'function'
    ? win.shell.openExternal.bind(win.shell)
    : null;
  if (openExternalFn) {
    void Promise.resolve(openExternalFn(target)).catch(() => {
      /* Best-effort external browser open; preload already validates http/https. */
    });
    return;
  }
  win?.open?.(target, '_blank', 'noopener,noreferrer');
}

function applyRedeemedSubscription(prev, normalized, sub) {
  const activeSpaceId = typeof prev.activeSpaceId === 'string' ? prev.activeSpaceId.trim() : '';
  const currentUserId = String(prev?.user?.id || prev?.user?.userId || '').trim();
  const activeSpace = (prev.spaces || []).find((sp) => (sp?.spaceId || sp?.id) === activeSpaceId) || null;
  const ownerUserId = typeof activeSpace?.ownerUserId === 'string' ? activeSpace.ownerUserId.trim() : '';
  const appliesToActiveSpace = !activeSpaceId
    || (normalized.spaceId && normalized.spaceId === activeSpaceId)
    || Boolean(ownerUserId && currentUserId && ownerUserId === currentUserId);
  if (!appliesToActiveSpace) return prev;
  return {
    ...prev,
    billingSummary: prev.billingSummary
      ? { ...prev.billingSummary, subscription: sub }
      : {
        loaded: true,
        balanceCents: null,
        currency: 'USD',
        quotaLimitCents: undefined,
        usedThisPeriodCents: null,
        status: '',
        subscription: sub,
        ledger: [],
      },
  };
}

/**
 * Create a subscribable client store around `window.shell.cloud`.
 * Safe in signed-out desktop and pure local `dsh web` environments.
 * @param {{
 *   cloudApi?: any,
 *   windowObj?: any,
 *   documentObj?: any,
 *   now?: () => number,
 *   profileSyncCooldownMs?: number,
 * }} [options]
 */
export function createCloudStore(options = {}) {
  const bridge = resolveCloudBridge(options.cloudApi);
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const profileSyncCooldownMs = Number.isFinite(options.profileSyncCooldownMs) && Number(options.profileSyncCooldownMs) >= 0
    ? Number(options.profileSyncCooldownMs)
    : DEFAULT_PROFILE_SYNC_COOLDOWN_MS;
  const winObj = options.windowObj !== undefined
    ? options.windowObj
    : (typeof globalThis !== 'undefined' ? /** @type {any} */ (globalThis).window || null : null);
  const docObj = options.documentObj !== undefined
    ? options.documentObj
    : (typeof globalThis !== 'undefined' ? /** @type {any} */ (globalThis).document || null : null);
  /** @type {Record<string, any>} */
  let state = {
    ...createEmptyCloudState(),
    available: Boolean(bridge),
  };
  /** @type {Set<() => void>} */
  const listeners = new Set();
  /** @type {(() => void) | null} */
  let offStateChanged = null;
  /** @type {(() => void) | null} */
  let offFocus = null;
  /** @type {(() => void) | null} */
  let offVisibility = null;
  let started = false;
  let disposed = false;
  const epochs = {
    refreshGen: 0,
    billingGen: 0,
    redeemGen: 0,
    sandboxConfigGen: 0,
    linkedServersGen: 0,
    linkedServersActionGen: 0,
    authOpGen: 0,
    pendingBridgeCalls: 0,
  };
  /** @type {'idle' | 'starting' | 'waiting' | 'cancelling'} */
  let oauthPhase = 'idle';
  /** @type {Array<{ target: Record<string, any> }>} */
  const createTargetOverrides = [];

  const computeBusy = () => epochs.pendingBridgeCalls > 0 || oauthPhase === 'starting' || oauthPhase === 'cancelling';
  const getSnapshot = () => state;
  const isDisposed = () => disposed;
  const getOAuthPhase = () => oauthPhase;
  const setOAuthPhase = (nextPhase) => { oauthPhase = nextPhase; };

  const emit = () => {
    for (const listener of [...listeners]) {
      listener();
    }
  };

  /** @param {(prev: Record<string, any>) => Record<string, any>} updater */
  const setState = (updater) => {
    if (disposed) return;
    const next = updater(state);
    if (next === state) return;
    state = next;
    emit();
  };

  /** @param {() => void} listener */
  const subscribe = (listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };

  const bumpScopedEpochs = () => {
    epochs.billingGen += 1;
    epochs.redeemGen += 1;
    epochs.sandboxConfigGen += 1;
    epochs.linkedServersGen += 1;
    epochs.linkedServersActionGen += 1;
  };

  const syncCtrl = createCloudSyncController({
    bridge,
    now,
    profileSyncCooldownMs,
    isDisposed,
    getState: getSnapshot,
    setState,
    epochs,
    getOAuthPhase,
    setOAuthPhase,
    computeBusy,
    bumpScopedEpochs,
  });

  const oauthCtrl = createCloudOAuthController({
    bridge,
    isDisposed,
    getState: getSnapshot,
    setState,
    epochs,
    getOAuthPhase,
    setOAuthPhase,
    computeBusy,
    refreshDetails: syncCtrl.refreshDetails,
  });

  const {
    syncExternalSnapshot,
    refreshDetails: baseRefreshDetails,
    runBridgeCall,
    listLinkedServers,
    applyLinkedSecretReceipt,
    getBillingSummary,
    syncProfile,
    resetSyncState,
  } = syncCtrl;

  /**
   * Apply a normalized `cloudShareGet` / `cloudShareSet` / `cloudShareStatus` / `cloudShareSetExclusion` result.
   * @param {any} raw
   */
  const applyCloudSharePayload = (raw) => {
    if (!raw || typeof raw !== 'object') return;
    const data = pickRawCloudShare(raw) || raw;
    setState((prev) => {
      const nextShare = normalizeCloudShareState(data, prev.cloudShare);
      const nextMachineId = nextShare.machineId || prev.machineId || '';
      return {
        ...prev,
        cloudShare: nextShare,
        ...(nextMachineId && nextMachineId !== prev.machineId ? { machineId: nextMachineId } : {}),
      };
    });
  };

  /**
   * Invoke an optional preload bridge method with graceful `{ ok: false, unavailable: true }` fallback.
   * @param {string} method
   * @param {any[]} args
   * @param {'cloudShare' | 'profileSync'} field
   * @param {(res: any) => void} onSuccess
   */
  const callOptionalStoreBridge = async (method, args, field, onSuccess) => {
    if (disposed || !bridge || typeof bridge[method] !== 'function') {
      return { ok: false, unavailable: true, [field]: state[field] ?? null };
    }
    try {
      const res = await bridge[method](...args);
      if (disposed) return { ok: false, error: 'store disposed' };
      if (res && typeof res === 'object' && res.ok !== false) {
        onSuccess(res);
        return { ok: true, result: res, [field]: state[field] };
      }
      return { ok: false, error: res?.error || translateCloud(getActiveCloudLocale(), 'error.operationFailed'), raw: res };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  /** Optional preload IPC `window.shell.cloud.cloudShareGet()` with safe fallback when absent. */
  const cloudShareGet = () => callOptionalStoreBridge('cloudShareGet', [], 'cloudShare', applyCloudSharePayload);

  /** Optional preload IPC `window.shell.cloud.cloudShareStatus()` with safe fallback when absent. */
  const cloudShareStatus = () => callOptionalStoreBridge('cloudShareStatus', [], 'cloudShare', applyCloudSharePayload);

  /** Optional preload IPC `window.shell.cloud.cloudShareSet(payload)` with safe fallback when absent. */
  const cloudShareSet = async (/** @type {Record<string, any>} */ payload) => {
    if (disposed || !bridge || typeof bridge.cloudShareSet !== 'function') {
      return { ok: false, unavailable: true, error: translateCloud(getActiveCloudLocale(), 'error.operationUnavailable') };
    }
    return runBridgeCall('cloudShareSet', [payload], applyCloudSharePayload, undefined, { requireSameSession: true, requireSameSpace: false });
  };

  /** Optional preload IPC `window.shell.cloud.cloudShareSetExclusion(payload)` with safe fallback when absent. */
  const cloudShareSetExclusion = async (/** @type {Record<string, any>} */ payload) => {
    if (disposed || !bridge || typeof bridge.cloudShareSetExclusion !== 'function') {
      return { ok: false, unavailable: true, error: translateCloud(getActiveCloudLocale(), 'error.operationUnavailable') };
    }
    return callOptionalStoreBridge('cloudShareSetExclusion', [payload], 'cloudShare', applyCloudSharePayload);
  };

  const applyProfileSyncPayload = (/** @type {any} */ raw) => {
    if (!raw || typeof raw !== 'object') return;
    const data = raw.profileSync && typeof raw.profileSync === 'object' ? raw.profileSync : raw;
    setState((prev) => ({
      ...prev,
      profileSync: {
        ...(prev.profileSync || {}),
        enabled: typeof data.enabled === 'boolean' ? data.enabled : Boolean(prev.profileSync?.enabled),
        syncing: typeof data.syncing === 'boolean' ? data.syncing : Boolean(prev.profileSync?.syncing),
        accountHubReady: typeof data.accountHubReady === 'boolean' ? data.accountHubReady : Boolean(prev.profileSync?.accountHubReady),
        lastSyncAtMs: Number.isFinite(data.lastSyncAtMs) ? Number(data.lastSyncAtMs) : (prev.profileSync?.lastSyncAtMs || 0),
        lastSyncStatus: typeof data.lastSyncStatus === 'string' ? data.lastSyncStatus : (prev.profileSync?.lastSyncStatus || 'idle'),
        lastError: typeof data.lastError === 'string' ? data.lastError : '',
      },
    }));
  };

  const cloudProfileSyncGet = () => callOptionalStoreBridge('cloudProfileSyncGet', [], 'profileSync', applyProfileSyncPayload);

  const cloudProfileSyncSet = async (/** @type {Record<string, any>} */ payload) => {
    if (disposed || !bridge || typeof bridge.cloudProfileSyncSet !== 'function') {
      return { ok: false, unavailable: true, error: translateCloud(getActiveCloudLocale(), 'error.operationUnavailable') };
    }
    return runBridgeCall('cloudProfileSyncSet', [payload], applyProfileSyncPayload, undefined, { requireSameSession: true, requireSameSpace: false });
  };

  const cloudProfileSyncNow = async (/** @type {Record<string, any> | undefined} */ opts) => {
    if (disposed || !bridge || typeof bridge.cloudProfileSyncNow !== 'function') {
      return { ok: false, unavailable: true, error: translateCloud(getActiveCloudLocale(), 'error.operationUnavailable') };
    }
    return runBridgeCall('cloudProfileSyncNow', opts ? [opts] : [], applyProfileSyncPayload, undefined, { requireSameSession: true, requireSameSpace: false });
  };

  const refreshDetails = async () => {
    const next = await baseRefreshDetails();
    if (!disposed && next?.signedIn) {
      if (typeof bridge?.cloudShareGet === 'function') await cloudShareGet();
      else if (typeof bridge?.cloudShareStatus === 'function') await cloudShareStatus();
      if (typeof bridge?.cloudProfileSyncGet === 'function') await cloudProfileSyncGet();
    }
    return getSnapshot();
  };

  const { runOAuthSignIn, cancelSignIn, listAuthProviders } = oauthCtrl;

  const start = async () => {
    if (started || disposed || !bridge) return state;
    started = true;
    if (typeof bridge.onStateChanged === 'function') {
      const unsub = bridge.onStateChanged((nextRaw) => {
        if (disposed) return;
        const prevCtx = authContextOf(state);
        const prevSubVer = Number.isFinite(state.subscriptionSyncVersion) ? state.subscriptionSyncVersion : 0;
        const synced = syncExternalSnapshot(nextRaw);
        if (nextRaw && typeof nextRaw === 'object' && nextRaw.profileSync) applyProfileSyncPayload(nextRaw.profileSync);
        else if (!/** @type {Record<string, any>} */ (synced).signedIn && state.profileSync) setState((prev) => ({ ...prev, profileSync: null }));
        const nextCtx = authContextOf(synced);
        if (!sameAuthContext(prevCtx, nextCtx)) {
          void refreshDetails();
        } else if (
          synced.signedIn
          && typeof nextRaw?.subscriptionSyncVersion === 'number'
          && nextRaw.subscriptionSyncVersion > prevSubVer
        ) {
          void getBillingSummary();
        }
      });
      offStateChanged = typeof unsub === 'function' ? unsub : null;
    }
    if (winObj && typeof winObj.addEventListener === 'function' && typeof winObj.removeEventListener === 'function') {
      const onFocus = () => {
        if (disposed || !state.signedIn) return;
        void syncProfile({ includeBilling: true });
      };
      winObj.addEventListener('focus', onFocus);
      offFocus = () => winObj.removeEventListener('focus', onFocus);
    }
    if (docObj && typeof docObj.addEventListener === 'function' && typeof docObj.removeEventListener === 'function') {
      const onVisibilityChange = () => {
        if (disposed || !state.signedIn) return;
        if (docObj.visibilityState === 'visible') {
          void syncProfile({ includeBilling: true });
        }
      };
      docObj.addEventListener('visibilitychange', onVisibilityChange);
      offVisibility = () => docObj.removeEventListener('visibilitychange', onVisibilityChange);
    }
    return refreshDetails();
  };

  const dispose = () => {
    disposed = true;
    epochs.refreshGen += 1;
    bumpScopedEpochs();
    epochs.authOpGen += 1;
    oauthPhase = 'idle';
    epochs.pendingBridgeCalls = 0;
    resetSyncState();
    started = false;
    if (offStateChanged) {
      offStateChanged();
      offStateChanged = null;
    }
    if (offFocus) {
      offFocus();
      offFocus = null;
    }
    if (offVisibility) {
      offVisibility();
      offVisibility = null;
    }
    listeners.clear();
  };

  /**
   * @param {'local' | 'cloud-sandbox' | 'cloud-local-target'} target
   * @param {{ targetDeviceId?: string }} [opts]
   */
  const setExecutionTarget = (target, opts) => {
    const normalized = normalizeExecutionTarget(target);
    setState((prev) => {
      const hasDevice = opts && Object.prototype.hasOwnProperty.call(opts, 'targetDeviceId');
      const nextDeviceId = hasDevice
        ? String(opts.targetDeviceId || '').trim()
        : (normalized === 'cloud-local-target' ? (prev.targetDeviceId || '') : '');
      return {
        ...prev,
        executionTarget: normalized,
        targetDeviceId: normalized === 'cloud-local-target' ? nextDeviceId : '',
      };
    });
  };

  /** @param {string} sessionId @param {'cloud-local-target' | 'cloud-sandbox' | 'cloud-unconfirmed' | 'local'} mode @param {{ spaceId?: string, deviceId?: string }} [meta] */
  const recordSessionTarget = (sessionId, mode, meta = {}) => {
    if (!sessionId) return;
    const spaceId = String(meta?.spaceId || '').trim();
    const deviceId = String(meta?.deviceId || '').trim();
    setState((prev) => {
      const prevMeta = prev.sessionTargetMeta?.[sessionId];
      if (
        prev.sessionTargets?.[sessionId] === mode
        && prevMeta?.mode === mode
        && prevMeta?.spaceId === spaceId
        && prevMeta?.deviceId === deviceId
      ) {
        return prev;
      }
      return {
        ...prev,
        sessionTargets: { ...prev.sessionTargets, [sessionId]: mode },
        sessionTargetMeta: {
          ...(prev.sessionTargetMeta || {}),
          [sessionId]: { mode, spaceId, deviceId },
        },
      };
    });
  };

  /** @param {Array<{ sessionId: string, mode: 'cloud-local-target' | 'cloud-sandbox' | 'cloud-unconfirmed' | 'local', spaceId?: string, deviceId?: string }>} entries */
  const syncSessionTargets = (entries) => {
    if (!Array.isArray(entries) || entries.length === 0) return;
    setState((prev) => {
      let nextTargets = prev.sessionTargets;
      let nextMeta = prev.sessionTargetMeta || {};
      let changed = false;
      for (const item of entries) {
        if (!item?.sessionId || !item.mode) continue;
        const spaceId = String(item.spaceId || '').trim();
        const deviceId = String(item.deviceId || '').trim();
        const prevMeta = nextMeta[item.sessionId];
        if (
          nextTargets?.[item.sessionId] === item.mode
          && prevMeta?.mode === item.mode
          && prevMeta?.spaceId === spaceId
          && prevMeta?.deviceId === deviceId
        ) continue;
        if (!changed) {
          nextTargets = { ...(prev.sessionTargets || {}) };
          nextMeta = { ...(prev.sessionTargetMeta || {}) };
          changed = true;
        }
        nextTargets[item.sessionId] = item.mode;
        nextMeta[item.sessionId] = { mode: item.mode, spaceId, deviceId };
      }
      return changed ? { ...prev, sessionTargets: nextTargets, sessionTargetMeta: nextMeta } : prev;
    });
  };

  /**
   * Scope an explicit create-call target override across `fn()` without mutating global `executionTarget`.
   * @template T
   * @param {Record<string, any>} target
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  const runWithCreateTarget = async (target, fn) => {
    const entry = { target };
    createTargetOverrides.push(entry);
    try {
      return await fn();
    } finally {
      const idx = createTargetOverrides.lastIndexOf(entry);
      if (idx >= 0) createTargetOverrides.splice(idx, 1);
    }
  };

  /** @param {{ endpoint?: string, args?: Record<string, any> }} [ctx] */
  const matchCreateTargetOverride = (ctx) => {
    for (let i = createTargetOverrides.length - 1; i >= 0; i -= 1) {
      const candidate = createTargetOverrides[i]?.target;
      if (!candidate) continue;
      if (candidate.endpoint && candidate.endpoint !== ctx?.endpoint) continue;
      if (candidate.path !== undefined && candidate.path !== ctx?.args?.path) continue;
      return candidate;
    }
    return null;
  };

  const clearFeedback = () => setState((prev) => ({ ...prev, error: '', notice: '' }));

  const linkedActionOpts = (reqId) => ({
    requireSameSession: true,
    requireSameSpace: false,
    isCurrentEpoch: () => reqId === epochs.linkedServersActionGen,
  });

  /**
   * Reconnect the Wisle Cloud tunnel / profile bridge, falling back to `syncProfile()` on legacy bridges.
   * @param {Record<string, any>} [payload]
   */
  const reconnect = async (payload) => {
    if (disposed || !bridge) {
      return { ok: false, error: translateCloud(getActiveCloudLocale(), 'error.operationUnavailable') };
    }
    if (typeof bridge.reconnect === 'function') {
      const args = payload !== undefined ? [payload] : [];
      return runBridgeCall('reconnect', args, (res) => {
        const nextSnapshot = res && typeof res === 'object' && res.state && typeof res.state === 'object'
          ? res.state
          : (res && typeof res === 'object' && 'signedIn' in res ? res : null);
        if (nextSnapshot) {
          syncExternalSnapshot(nextSnapshot);
        }
      });
    }
    if (state.signedIn) {
      return syncProfile({ force: true, includeBilling: false });
    }
    await refreshDetails();
    return { ok: true };
  };

  return {
    isAvailable: () => Boolean(bridge),
    getSnapshot,
    subscribe,
    start,
    dispose,
    refreshDetails,
    syncProfile,
    switchSpace: (/** @type {string} */ spaceId) => runBridgeCall('syncProfile', [{ spaceId }], (res) => {
      if (res?.state?.activeSpaceId !== spaceId) throw new Error('SPACE_NOT_FOUND');
      if (state.activeSpaceId !== spaceId) syncExternalSnapshot(res.state);
    }, undefined, { requireSameSession: true }),
    reconnect,
    cloudShareGet,
    cloudShareSet,
    cloudShareStatus,
    cloudShareSetExclusion,
    cloudProfileSyncGet,
    cloudProfileSyncSet,
    cloudProfileSyncNow,
    clearFeedback,
    setExecutionTarget,
    recordSessionTarget,
    syncSessionTargets,
    runWithCreateTarget,
    matchCreateTargetOverride,
    setServer: (payload) => runBridgeCall('setServer', [payload], (res) => {
      if (res && typeof res === 'object') syncExternalSnapshot(res);
    }),
    listAuthProviders,
    signInOAuth: (opts) => runOAuthSignIn('signInOAuth', opts ? [opts] : []),
    cancelSignIn,
    openExternalUrl: openExternalUrlSafe,
    signInExternalOAuth: (payload) => runOAuthSignIn('signInExternalOAuth', [payload]),
    signInPassword: (payload) => runBridgeCall('signInPassword', [payload]),
    signOut: () => runBridgeCall('signOut', [], () => {
      syncExternalSnapshot({
        signedIn: false,
        user: null,
        activeSpaceId: '',
        spaces: [],
        deviceState: normalizeDeviceState('signed-out'),
        proxyBaseUrl: null,
      });
    }),
    confirmForeignDevice: (payload) => runBridgeCall('confirmForeignDevice', [payload]),
    repairDevice: (payload) => runBridgeCall('repairDevice', [payload]),
    listDevices: (opts) => runBridgeCall('listDevices', opts ? [opts] : []),
    revokeDevice: (payload) => runBridgeCall('revokeDevice', [{
      deviceId: payload.deviceId,
      reason: payload.reason === 'second-factor' ? 'second-factor' : 'revoked',
    }]),
    setTrustMode: (payload) => runBridgeCall('setTrustMode', [payload], (res) => {
      if (res?.trustMode) setState((prev) => ({ ...prev, trustMode: normalizeTrustMode(res.trustMode, prev.trustMode) }));
    }),
    grantStanding: (payload) => runBridgeCall('grantStanding', [payload]),
    revokeStanding: (payload) => runBridgeCall('revokeStanding', [payload]),
    listSyncedCredentials: (opts) => runBridgeCall('listSyncedCredentials', opts ? [opts] : []),
    setCredentialSync: (payload) => runBridgeCall('setCredentialSync', [{ ...payload, revokeUpstream: false }], undefined, undefined, { requireSameSession: true, requireSameSpace: true }),
    setModelRouting: (payload) => runBridgeCall('setModelRouting', [payload], (res) => {
      const nextPolicy = res?.tierOrder ? res : payload?.policy;
      if (nextPolicy) setState((prev) => ({ ...prev, routingPolicy: nextPolicy }));
    }, undefined, { requireSameSession: true, requireSameSpace: true }),
    getBillingSummary,
    listLinkedServers,
    createLinkedServer: (payload) => {
      const reqId = ++epochs.linkedServersActionGen;
      return runBridgeCall('createLinkedServer', [payload], applyLinkedSecretReceipt, undefined, linkedActionOpts(reqId));
    },
    updateLinkedServer: (payload) => {
      const reqId = ++epochs.linkedServersActionGen;
      return runBridgeCall('updateLinkedServer', [payload], (res) => {
        const server = normalizeLinkedServerEntry(res?.server);
        if (!server) return;
        epochs.linkedServersGen += 1;
        setState((prev) => ({
          ...prev,
          linkedServers: (prev.linkedServers || []).map((s) => (s.id === server.id ? server : s)),
        }));
      }, undefined, linkedActionOpts(reqId));
    },
    rotateLinkedServerSecret: (payload) => {
      const reqId = ++epochs.linkedServersActionGen;
      return runBridgeCall('rotateLinkedServerSecret', [payload], applyLinkedSecretReceipt, undefined, linkedActionOpts(reqId));
    },
    deleteLinkedServer: (payload) => {
      const reqId = ++epochs.linkedServersActionGen;
      return runBridgeCall('deleteLinkedServer', [payload], () => {
        const deletedId = String(payload?.id || '');
        epochs.linkedServersGen += 1;
        setState((prev) => {
          const receiptServerId = prev.lastLinkedServerSecret?.server?.id;
          return {
            ...prev,
            linkedServers: (prev.linkedServers || []).filter((s) => s.id !== deletedId),
            lastLinkedServerSecret: receiptServerId === deletedId ? null : prev.lastLinkedServerSecret,
          };
        });
      }, undefined, linkedActionOpts(reqId));
    },
    switchLinkedServer: (payload) => {
      setState((prev) => (prev.lastLinkedServerSecret ? { ...prev, lastLinkedServerSecret: null } : prev));
      return runOAuthSignIn('switchLinkedServer', [payload]);
    },
    dismissLinkedServerSecret: () => setState((prev) => ({ ...prev, lastLinkedServerSecret: null })),
    redeemSubscriptionCode: (payload) => {
      const reqId = ++epochs.redeemGen;
      const normalized = typeof payload === 'string'
        ? { code: payload.trim().toUpperCase() }
        : {
          code: String(payload?.code || '').trim().toUpperCase(),
          ...(typeof payload?.spaceId === 'string' && payload.spaceId.trim() ? { spaceId: payload.spaceId.trim() } : {}),
        };
      return runBridgeCall('redeemSubscriptionCode', [normalized], (res) => {
        const sub = normalizeSubscriptionSummary(res?.subscription);
        if (!sub) return;
        epochs.billingGen += 1;
        setState((prev) => applyRedeemedSubscription(prev, normalized, sub));
      }, undefined, {
        requireSameSession: true,
        requireSameSpace: Boolean(normalized.spaceId),
        isCurrentEpoch: () => reqId === epochs.redeemGen,
      });
    },
    setSpaceSandboxConfig: (payload) => {
      const reqId = ++epochs.sandboxConfigGen;
      return runBridgeCall('setSpaceSandboxConfig', [payload], (res) => {
        const nextSpace = res?.space && typeof res.space === 'object' ? normalizeSpaceEntry(res.space) : null;
        const targetId = res?.spaceId || nextSpace?.id || nextSpace?.spaceId || payload?.spaceId;
        const nextSize = res?.sandboxMachineSize || nextSpace?.sandboxMachineSize || payload?.machineSize;
        if (targetId && (nextSize === 's_1c2g' || nextSize === 's_2c2g' || nextSize === 'm_2c4g')) {
          setState((prev) => ({
            ...prev,
            spaces: (prev.spaces || []).map((sp) => {
              const id = sp?.spaceId || sp?.id;
              return id === targetId ? normalizeSpaceEntry({ ...sp, ...(nextSpace || {}), sandboxMachineSize: nextSize }) : sp;
            }),
          }));
        }
      }, undefined, {
        requireSameSession: true,
        requireSameSpace: true,
        isCurrentEpoch: () => reqId === epochs.sandboxConfigGen,
      });
    },
    handoffToLocal: (payload) => runBridgeCall('handoffToLocal', [payload], (res) => {
      if (res?.applied !== true) return;
      setState((prev) => ({ ...prev, notice: 'handoff-local-ok' }));
    }, undefined, { requireSameSession: true, requireSameSpace: true }),
    handoffToCloud: (payload) => runBridgeCall('handoffToCloud', [payload], (res) => {
      if (!res?.handoffId) return;
      setState((prev) => ({ ...prev, notice: 'handoff-cloud-ok' }));
    }, undefined, { requireSameSession: true, requireSameSpace: true }),
    exportSessionToCloud: (payload) => runBridgeCall('exportSessionToCloud', [payload], (res) => {
      if (!(res?.cloudSessionId || res?.sessionId || res?.bundleId)) return;
      setState((prev) => ({
        ...prev,
        notice: 'bundle-export-ok',
        lastBundleMigration: { direction: 'export', ok: true, ...(res && typeof res === 'object' ? res : {}) },
      }));
    }, (error) => {
      setState((prev) => ({
        ...prev,
        lastBundleMigration: { direction: 'export', ok: false, error },
      }));
    }, { requireSameSession: true, requireSameSpace: true }),
    importSessionFromCloud: (payload) => runBridgeCall('importSessionFromCloud', [payload], (res) => {
      if (!(res?.localSessionId || res?.sessionId)) return;
      setState((prev) => ({
        ...prev,
        notice: 'bundle-import-ok',
        lastBundleMigration: { direction: 'import', ok: true, ...(res && typeof res === 'object' ? res : {}) },
      }));
    }, (error) => {
      setState((prev) => ({
        ...prev,
        lastBundleMigration: { direction: 'import', ok: false, error },
      }));
    }, { requireSameSession: true, requireSameSpace: true }),
    startCloudSwitch: async (/** @type {Record<string, any>} */ payload) => {
      if (disposed || !bridge || typeof bridge.startCloudSwitch !== 'function') {
        return { ok: false, unavailable: true, errorCode: 'SWITCH_BRIDGE_UNAVAILABLE' };
      }
      try {
        return await bridge.startCloudSwitch(payload);
      } catch (err) {
        return {
          ok: false,
          state: 'ABORTED',
          errorCode: err && typeof err === 'object' && typeof /** @type {any} */ (err).code === 'string'
            ? /** @type {any} */ (err).code
            : 'SWITCH_FAILED',
          errorMessage: err instanceof Error ? err.message : String(err),
        };
      }
    },
    getCloudSwitch: async (/** @type {Record<string, any>} */ payload) => {
      if (disposed || !bridge || typeof bridge.getCloudSwitch !== 'function') {
        return { ok: false, unavailable: true, errorCode: 'SWITCH_BRIDGE_UNAVAILABLE' };
      }
      try {
        return await bridge.getCloudSwitch(payload);
      } catch (err) {
        return {
          ok: false,
          state: 'UNKNOWN_PENDING_CONFIRMATION',
          confirmationPending: true,
          errorCode: err && typeof err === 'object' && typeof /** @type {any} */ (err).code === 'string'
            ? /** @type {any} */ (err).code
            : 'SWITCH_QUERY_FAILED',
          errorMessage: err instanceof Error ? err.message : String(err),
        };
      }
    },
    listPendingCloudSwitches: async (/** @type {Record<string, any> | undefined} */ opts) => {
      if (disposed || !bridge || typeof bridge.listPendingCloudSwitches !== 'function') {
        return { ok: false, unavailable: true, switches: [] };
      }
      try {
        return await bridge.listPendingCloudSwitches(opts);
      } catch (err) {
        return {
          ok: false,
          switches: [],
          errorMessage: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}
