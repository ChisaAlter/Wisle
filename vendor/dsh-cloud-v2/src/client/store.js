import { useSyncExternalStore } from 'react';
import { createEnvironmentRegistry } from '../../../../src/shared/env-client/environment-registry.js';

import {
  AUTH_STATES,
  LINK_STATES,
  RUNTIME_STATES,
  deriveTargetUxState,
} from '../../../../src/shared/env-contract/target-state.js';
import { createDesktopRelay } from '../../../../src/shared/env-client/desktop-relay.js';
import { CATALOG_TIMEOUT_MS, createTargetRouter } from './target-router.js';
import { clientKey, isRemoteKey } from './target-addresses.js';
import {
  closedTargetMenu,
  isTargetRetained,
  projectTransfer,
  reconcileBindings,
  resolveTarget,
  resolveTargetAxes,
} from './transfer-records.js';
import { creditScope, emptyCredits, matchesCreditAccount, normalizeCreditsUpdate } from './credits.js';
import { extractErrorCode, switchFailureText } from './switch-feedback.js';

export function getTargetDisplayName(target, otherClouds = []) {
  if (!target) return '本机';
  if (typeof target === 'object') {
    if (target.kind === 'local') return '本机';
    if (target.kind === 'primary-cloud') {
      const space = target.spaces?.find((item) => item.id === target.spaceId);
      return space && target.spaces.length > 1 ? 'Wisle 云端 · ' + space.name : 'Wisle 云端';
    }
    if (typeof target.displayName === 'string' && target.displayName.trim()) {
      return target.displayName.trim();
    }
    const kind = target.kind || 'local';
    if (kind === 'other-cloud') {
      const hit = otherClouds.find((c) => c.connectionId === target.connectionId || c.id === target.connectionId);
      if (hit?.name || hit?.displayName) return hit.name || hit.displayName;
      return '外部云端';
    }
    return getTargetDisplayName(kind, otherClouds);
  }
  if (target === 'primary-cloud') return 'Wisle 云端';
  if (target === 'other-cloud') {
    const first = otherClouds[0];
    return first?.name || first?.displayName || '外部云端';
  }
  if (target === 'peer-device') return '其他设备';
  return '本机';
}

export function getTargetSubtitle(kind) {
  if (kind === 'primary-cloud') return '云端沙箱';
  if (kind === 'other-cloud') return '外部云端';
  if (kind === 'peer-device') return '其他设备';
  return '工作树';
}

function getPreloadBridge() {
  if (typeof window === 'undefined') return null;
  return window?.shell?.cloudV2 ?? null;
}

function createInitialState() {
  return {
    loaded: false,
    signedIn: false,
    user: null,
    primaryOrigin: null,
    primaryConnectionId: null,
    connections: [],
    targets: [],
    devices: [],
    otherClouds: [],
    modelSyncGrants: [],
    modelVaultEnabled: false,
    credits: emptyCredits(),
    creditScope: '', creditError: null, ledgerCursor: null, ledgerEntries: [],
    offlineTargets: {},
    targetStates: {},
    ledgerExpanded: false,
    activeTransfers: [],
    entityTargets: {},
    entityLifecycles: {},
    forkLinks: {},
    heroTarget: { kind: 'local', connectionId: 'local', targetKey: 'local', displayName: '本机' },
    selectedOtherCloudId: null,
    ...closedTargetMenu(),
    // Active modal state
    activeModal: null, // null | { kind: 'external-confirm' | 'force-takeover', ... }
    issues: {},
    accountError: null,
    launcherBusy: false,
    launcherFailure: null,
    pendingOAuth: null,
    oauthError: null,
  };
}

function mergeTopLevelTransferEvents(baseTransfers, snapshot) {
  const list = Array.isArray(baseTransfers) ? baseTransfers.map((tr) => ({ ...tr })) : [];
  const topEvent = snapshot?.transferEvent && typeof snapshot.transferEvent === 'object'
    ? snapshot.transferEvent
    : null;
  const topPrompt = snapshot?.pendingPrompt && typeof snapshot.pendingPrompt === 'object'
    ? snapshot.pendingPrompt
    : (topEvent?.pendingPrompt && typeof topEvent.pendingPrompt === 'object' ? topEvent.pendingPrompt : null);

  const upsertByOpId = (opId, patch) => {
    if (!opId) return;
    const idx = list.findIndex((item) => item && item.opId === opId);
    if (idx >= 0) {
      list[idx] = { ...list[idx], ...patch };
    } else {
      list.push({ opId, ...patch });
    }
  };

  if (topEvent && typeof topEvent.opId === 'string') {
    upsertByOpId(topEvent.opId, { ...topEvent, liveEvent: true });
  }

  if (topPrompt && typeof topPrompt.opId === 'string') {
    upsertByOpId(topPrompt.opId, { pendingPrompt: topPrompt });
  }

  return list;
}

export function isCreditsExhausted(credits, signedIn) {
  if (!signedIn || !credits || credits.loaded !== true) return false;
  if (credits.frozen === true) return true;
  return typeof credits.remaining === 'number' && credits.remaining <= 0;
}

export function createCloudV2Store(options = {}) {
  const bridge = options.bridge ?? getPreloadBridge();
  const registry = options.registry ?? createEnvironmentRegistry({
    fetchImpl: options.fetchImpl,
    sessionKey: clientKey,
    createWebSocket: options.createWebSocket,
  });

  let state = createInitialState();
  const listeners = new Set();
  let unsubBridge = null;
  const events = options.window ?? globalThis.window;
  let activeSessionIdResolver = options.getActiveSessionId ?? (() => null);
  const router = createTargetRouter({
    registry, bridge, getState, host: options.host, onCatalog: emit,
    onOffline(client, offline) {
      const offlineTargets = { ...state.offlineTargets };
      const targetStates = { ...state.targetStates };
      if (offline) {
        offlineTargets[client.targetKey] = client.generationId;
        targetStates[client.targetKey] = 'Sleeping';
      } else {
        delete offlineTargets[client.targetKey];
        if (targetStates[client.targetKey] === 'Sleeping') targetStates[client.targetKey] = 'Connected';
      }
      setState({ offlineTargets, targetStates });
    },
    onTargetStateChange(client, nextState) {
      const targetStates = { ...state.targetStates };
      if (nextState) targetStates[client.targetKey] = nextState;
      else delete targetStates[client.targetKey];
      setState({ targetStates });
    },
  });
  const registrations = new Map();
  const suspendedKeys = new Set();
  let lastSeq = -1;
  let refreshVersion = 0;
  let creditsVersion = 0;
  let creditRevision = -1;
  let stopped = false;
  let consentGeneration = 0;
  let blankVersion = 0;
  let reconnectingAll = false;

  function emit() {
    for (const fn of [...listeners]) {
      try {
        fn();
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  function setState(updater) {
    const patch = typeof updater === 'function' ? updater(state) : updater;
    if (!patch || patch === state) return;
    state = { ...state, ...patch };
    emit();
  }

  function getState() {
    return state;
  }

  function subscribe(listener) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  async function resolveSavedSession(id, navigation) {
    if (!bridge || !isRemoteKey(id)) return;
    const pending = () => !stopped && (!state.loaded || router.awaitingSession(id));
    if (!pending() || navigation.aborted) return;
    const signal = AbortSignal.any([navigation, AbortSignal.timeout(CATALOG_TIMEOUT_MS)]);
    await new Promise(resolve => {
      function check() {
        if (!signal.aborted && pending()) return;
        signal.removeEventListener('abort', check);
        unsubscribe();
        resolve();
      }
      const unsubscribe = subscribe(check);
      signal.addEventListener('abort', check, { once: true });
    });
  }

  function cleanupSuspendedTarget(key) {
    const sessionsById = options.host?.sessions?.list?.getSnapshot?.()?.byId ?? {};
    const removedIds = new Set(Object.keys(sessionsById).filter((id) => (
      registry.resolveSessionTarget(id) === key || sessionsById[id]?.target?.targetKey === key
    )));
    options.host?.modelDirectories?.disconnectTarget?.(key);
    options.host?.uiWorkspace?.clearMatchingSessions?.((id) => (
      registry.resolveSessionTarget(id) === key || removedIds.has(id)
    ));
    for (const id of removedIds) options.host?.sessions?.handleSessionRemoved?.(id);
    const wsItems = options.host?.workspaces?.list?.getSnapshot?.()?.items ?? [];
    for (const ws of wsItems) {
      if (ws?.workspaceId && ws?.target?.targetKey === key) options.host?.workspaces?.list?.removeView?.(ws.workspaceId);
    }
  }
  function legacyTargetStateFromAxes(axes, rawTarget) {
    if (axes.linkState === LINK_STATES.OFFLINE) return 'Disconnected';
    if (axes.linkState === LINK_STATES.RECONNECTING) return 'Reconnecting';
    if (axes.runtimeState === RUNTIME_STATES.SLEEPING) return 'Sleeping';
    if (axes.runtimeState === RUNTIME_STATES.WARMING) return 'Warming';
    if (axes.authState === AUTH_STATES.RESTORING) return 'Idle';
    if (axes.runtimeState === RUNTIME_STATES.ACTIVE || axes.runtimeState === RUNTIME_STATES.ONLINE) return 'Connected';
    const reported = rawTarget?.connectionState || rawTarget?.state;
    return typeof reported === 'string' && reported ? reported : null;
  }

  function syncRegistryFromSnapshot(snapshot) {
    const gatewayOrigin = typeof snapshot?.gatewayOrigin === 'string' && snapshot.gatewayOrigin
      ? snapshot.gatewayOrigin
      : (typeof snapshot?.gateway?.origin === 'string' ? snapshot.gateway.origin : null);
    const gatewayToken = typeof snapshot?.gatewayToken === 'string'
      ? snapshot.gatewayToken
      : (typeof snapshot?.gateway?.token === 'string' ? snapshot.gateway.token : '');

    if (!Array.isArray(snapshot.targets)) return;
    const conns = Array.isArray(snapshot.connections) ? snapshot.connections : state.connections;
    const connById = new Map(conns.filter((c) => c?.connectionId).map((c) => [c.connectionId, c]));
    const liveKeys = new Set();
    for (const t of snapshot.targets) {
      if (!t?.targetKey || t.kind === 'local') continue;
      if (t.kind === 'peer-device' && t.transport === 'desktop-ipc' && !t.generationId) continue;
      const conn = t.connectionId ? connById.get(t.connectionId) : null;
      if (!isTargetRetained(t, conn)) continue;
      liveKeys.add(t.targetKey);
      const axes = resolveTargetAxes({ target: t, connection: conn });
      const origin = t.gatewayOrigin || gatewayOrigin;
      const relayed = t.transport === 'desktop-ipc' && typeof bridge?.dataRequest === 'function';
      const existing = registry.get(t.targetKey);
      const generationId = t.generationId ?? existing?.generationId ?? 1;
      const token = t.gatewayToken || gatewayToken;
      const prior = registrations.get(t.targetKey);
      const nextState = t.state || legacyTargetStateFromAxes(axes, t) || 'Connected';
      const status = { state: nextState, ...axes };
      if (existing && generationId === 0 && axes.accessGates.canControl === false) {
        suspendedKeys.add(t.targetKey);
        router.detach(t.targetKey, false);
        registrations.delete(t.targetKey);
        registry.suspend(t.targetKey, { generationId: existing.generationId, ...status });
        continue;
      }
      if (existing && existing.generationId > generationId) continue;
      if (existing && existing.generationId === generationId && ((!origin && !relayed) || (prior?.origin === origin && prior?.token === token))) {
        const prevLink = existing.linkState;
        const prevRuntime = existing.runtimeState;
        existing.updateTargetRef({ targetRef: t, ...status, capabilities: t.capabilities ?? undefined });
        if (axes.linkState === LINK_STATES.RECONNECTING && prevLink !== LINK_STATES.RECONNECTING) {
          registry.markReconnecting(t.targetKey, { generationId });
        } else if (axes.runtimeState === RUNTIME_STATES.SLEEPING && prevRuntime !== RUNTIME_STATES.SLEEPING) {
          router.suspend(t.targetKey, { emitState: false });
          registry.suspend(t.targetKey, { generationId, state: nextState });
        }
        continue;
      }
      if (!(generationId > 0) || t.accessGates?.canControl === false || (!origin && !relayed)) continue;
      const client = registry.register({
        targetKey: t.targetKey, targetRef: t, generationId,
        gatewayOrigin: origin || 'https://desktop.invalid', gatewayToken: token,
        relay: relayed ? createDesktopRelay(bridge, t) : undefined,
        capabilities: t.capabilities,
        ...status,
      });
      registrations.set(t.targetKey, { origin, token });
      suspendedKeys.delete(t.targetKey);
      router.attach(client);
    }
    for (const client of registry.list()) {
      if (client.targetRef.kind === 'local' || liveKeys.has(client.targetKey)) continue;
      router.detach(client.targetKey);
      if (suspendedKeys.delete(client.targetKey)) cleanupSuspendedTarget(client.targetKey);
      registry.unregister(client.targetKey, client.generationId);
      registrations.delete(client.targetKey);
    }
  }

  function applySnapshot(snapshot, { syncCredits = true } = {}) {
    if (stopped || !snapshot || typeof snapshot !== 'object') return;
    if (Number.isInteger(snapshot.stateSeq)) {
      if (snapshot.stateSeq <= lastSeq) return;
      lastSeq = snapshot.stateSeq;
    }
    router.reconcileRetired(snapshot);
    syncRegistryFromSnapshot(snapshot);

    const connections = Array.isArray(snapshot.connections) ? snapshot.connections : state.connections;
    const targets = Array.isArray(snapshot.targets) ? snapshot.targets : state.targets;
    const selected = snapshot.primaryConnectionId ?? state.primaryConnectionId;
    const connById = new Map(connections.filter((c) => c?.connectionId).map((c) => [c.connectionId, c]));
    const authorized = connections.filter((c) => {
      if (c.kind !== 'primary-cloud') return false;
      if (typeof c.authState === 'string' && c.authState.trim()) return c.authState === AUTH_STATES.AUTHENTICATED;
      return c.authenticated !== false;
    });
    const primaryConn = authorized.find((c) => c.connectionId === selected) ?? authorized[0] ?? null;
    const signedIn = snapshot.signedIn ?? (snapshot.connections ? Boolean(primaryConn) : state.signedIn);
    const scope = signedIn ? creditScope(primaryConn) : '';
    const changed = scope !== state.creditScope || !signedIn;
    const revision = snapshot.creditRevision;
    const newerBalance = Number.isSafeInteger(revision) && revision > creditRevision;
    if (newerBalance) creditRevision = revision;
    if (changed) creditsVersion += 1;
    const otherClouds = connections
      .filter((c) => c.kind === 'other-cloud')
      .map((c) => ({
        ...c,
        id: c.connectionId,
        connectionId: c.connectionId,
        name: c.displayName || c.origin,
        displayName: c.displayName || c.origin,
        origin: c.origin,
        spaceId: c.spaceId || 'default',
        targetKey: c.targetKey || null,
        trust: '外部云端',
      }));

    const rawDevices = Array.isArray(snapshot.devices) ? snapshot.devices : (changed ? [] : state.devices);
    const devices = rawDevices.map((d) => {
      const online = d.online === true || d.status === 'online';
      const current = Boolean(d.current || d.isCurrent);
      const cloudShareEnabled = d.cloudShareEnabled === true;
      const cloudSharing = d.cloudSharing === true;
      const defaultNote = current ? '当前设备' : (!online ? '当前离线' : (cloudSharing ? '共享中' : (cloudShareEnabled ? '可查看协作' : '在线')));
      return {
        id: d.deviceId || d.id || '', deviceId: d.deviceId || d.id || '',
        machineId: typeof d.machineId === 'string' && d.machineId.trim() ? d.machineId.trim() : null,
        name: d.alias || d.name || d.displayName || d.deviceId || '设备',
        icon: d.platform === 'desktop' || /mini|studio|workstation/i.test(String(d.name || '')) ? 'desktop' : 'local',
        status: online ? 'online' : 'offline', online, current,
        capabilities: Array.isArray(d.capabilities) ? [...d.capabilities] : [],
        cloudShareEnabled, cloudSharing,
        shareCapabilities: Array.isArray(d.shareCapabilities) ? [...d.shareCapabilities] : [],
        note: d.note || defaultNote,
      };
    });

    const baseTransfers = Array.isArray(snapshot.activeTransfers)
      ? snapshot.activeTransfers
      : (Array.isArray(snapshot.transfers) ? snapshot.transfers : state.activeTransfers);
    const activeTransfers = mergeTopLevelTransferEvents(baseTransfers, snapshot);

    const nextLifecycles = { ...state.entityLifecycles };
    for (const tr of activeTransfers) {
      if (!tr || typeof tr.entityId !== 'string') continue;
      const info = projectTransfer(tr, nextLifecycles[tr.entityId]);
      if (info) nextLifecycles[tr.entityId] = info;
    }

    const { nextCredits, nextLedger: ledgerEntries } = normalizeCreditsUpdate(
      signedIn ? snapshot : {}, changed ? emptyCredits() : state.credits, changed ? [] : state.ledgerEntries,
    );
    const heroTarget = state.heroTarget.kind === 'local'
      ? state.heroTarget
      : Array.isArray(snapshot.targets)
        ? (targets.find((t) => {
            if (t.targetKey !== state.heroTarget.targetKey) return false;
            const conn = t.connectionId ? connById.get(t.connectionId) : null;
            return isTargetRetained(t, conn);
          }) ?? { kind: 'local', connectionId: 'local', targetKey: 'local', displayName: '本机' })
        : state.heroTarget;

    const selectedOtherCloudId = state.selectedOtherCloudId && otherClouds.some((c) => c.id === state.selectedOtherCloudId)
      ? state.selectedOtherCloudId
      : (otherClouds[0]?.id ?? null);

    const prevTargetByKey = new Map(state.targets.filter((t) => t?.targetKey).map((t) => [t.targetKey, t]));
    const prevConnById = new Map(state.connections.filter((c) => c?.connectionId).map((c) => [c.connectionId, c]));
    const nextTargetStates = Array.isArray(snapshot.targets) ? {} : { ...state.targetStates };
    const nextOfflineTargets = Array.isArray(snapshot.targets) ? {} : { ...state.offlineTargets };
    for (const t of targets) {
      if (!t?.targetKey || t.kind === 'local') continue;
      const conn = t.connectionId ? connById.get(t.connectionId) : null;
      const axes = resolveTargetAxes({ target: t, connection: conn });
      const derived = legacyTargetStateFromAxes(axes, t);
      const prevTarget = prevTargetByKey.get(t.targetKey);
      const prevAxes = prevTarget
        ? resolveTargetAxes({ target: prevTarget, connection: prevTarget.connectionId ? prevConnById.get(prevTarget.connectionId) : null })
        : null;
      const prevRendererState = state.targetStates?.[t.targetKey];
      const mainLinkChanged = !prevTarget
        || prevAxes.linkState !== axes.linkState
        || prevTarget.connectionState !== t.connectionState
        || prevTarget.state !== t.state;
      // Preserve live renderer-observed Reconnecting/Degraded across unrelated pushes
      // when main has not reported a link transition.
      if (!mainLinkChanged && ['Reconnecting', 'Degraded'].includes(prevRendererState) && axes.linkState === LINK_STATES.ONLINE) {
        nextTargetStates[t.targetKey] = prevRendererState;
      } else if (derived) {
        nextTargetStates[t.targetKey] = derived;
      } else {
        delete nextTargetStates[t.targetKey];
      }
      if (state.offlineTargets?.[t.targetKey] != null
        && axes.runtimeState !== RUNTIME_STATES.ACTIVE
        && axes.runtimeState !== RUNTIME_STATES.ONLINE) {
        nextOfflineTargets[t.targetKey] = state.offlineTargets[t.targetKey];
      }
    }

    setState({
      ...reconcileBindings(state, snapshot),
      loaded: true,
      available: snapshot.available ?? state.available,
      connectionError: snapshot.available === false ? '云端数据未能加载，已保留原始文件' : null,
      signedIn,
      user: snapshot.user ?? (primaryConn ? { id: primaryConn.userId, email: primaryConn.displayName || primaryConn.userId } : null),
      primaryOrigin: snapshot.primaryOrigin ?? primaryConn?.origin ?? state.primaryOrigin,
      ...(changed ? { ledgerExpanded: false } : {}),
      primaryConnectionId: signedIn ? primaryConn?.connectionId ?? null : null,
      creditScope: scope,
      creditError: changed ? null : state.creditError,
      creditsLoading: changed ? false : state.creditsLoading,
      ledgerCursor: changed ? null : state.ledgerCursor,
      heroTarget,
      cloudShare: signedIn ? snapshot.cloudShare ?? null : null,
      modelVaultEnabled: signedIn && snapshot.modelVaultEnabled === true,
      selfMachineId: snapshot.selfMachineId ?? state.selfMachineId,
      deviceError: snapshot.deviceError ?? null,
      connections,
      targets,
      offlineTargets: nextOfflineTargets,
      targetStates: nextTargetStates,
      devices: signedIn ? devices : [],
      otherClouds,
      modelSyncGrants: Array.isArray(snapshot.modelSyncGrants) ? snapshot.modelSyncGrants : state.modelSyncGrants,
      credits: nextCredits,
      ledgerEntries,
      activeTransfers,
      entityLifecycles: nextLifecycles,
      selectedOtherCloudId,
      pendingOAuth: snapshot.pendingOAuth !== undefined ? snapshot.pendingOAuth : state.pendingOAuth,
      oauthError: snapshot.oauthError !== undefined ? snapshot.oauthError : state.oauthError,
    });
    if (syncCredits && signedIn && (changed || newerBalance)) void refreshCredits();
  }

  async function refreshCredits(cursor) {
    const account = state.connections.find((conn) => conn.connectionId === state.primaryConnectionId);
    if (!account || !state.signedIn || !bridge?.getCredits) return;
    const accountSubject = creditScope(account);
    const targetKey = account.targetKey ?? null;
    const generationId = account.generationId ?? (targetKey ? registry.get(targetKey)?.generationId ?? null : null);
    const version = ++creditsVersion;
    setState({ creditsLoading: true });
    const current = () => {
      if (stopped || creditsVersion !== version) return false;
      const liveAccount = state.connections.find((conn) => conn.connectionId === state.primaryConnectionId);
      if (!liveAccount || !state.signedIn) return false;
      if (creditScope(liveAccount) !== accountSubject || state.creditScope !== accountSubject) return false;
      if (targetKey && liveAccount.targetKey && liveAccount.targetKey !== targetKey) return false;
      if (targetKey && generationId != null) {
        const liveGen = registry.get(targetKey)?.generationId ?? liveAccount.generationId ?? null;
        if (liveGen !== generationId) return false;
      }
      return true;
    };
    try {
      const result = await bridge.getCredits({
        connectionId: account.connectionId, includeLedger: true,
        limit: cursor ? 30 : Math.min(100, Math.max(30, state.ledgerEntries.length)),
        ...(cursor ? { cursor } : {}),
      });
      if (!current()) return;
      if (!matchesCreditAccount(result, account)) throw new Error('CREDITS_UNAVAILABLE');
      const { nextCredits, nextLedger } = normalizeCreditsUpdate({ creditsResponse: result }, state.credits, []);
      const combined = cursor ? [...state.ledgerEntries, ...nextLedger] : nextLedger;
      setState({
        credits: nextCredits, ledgerEntries: [...new Map(combined.map((item) => [item.id, item])).values()],
        ledgerCursor: result.ledger?.nextCursor ?? null, creditError: null,
      });
    } catch {
      if (current()) setState({ creditError: '点数暂时无法更新，请重试' });
    } finally {
      if (current()) setState({ creditsLoading: false });
    }
  }

  async function refresh() {
    if (!bridge) return null;
    const version = ++refreshVersion;
    try {
      const raw = await bridge.getState?.();
      const targets = raw?.targets ?? await bridge.listTargets?.();
      if (version !== refreshVersion || stopped) return null;
      const merged = { ...raw, targets: Array.isArray(targets) ? targets : targets?.targets };
      applySnapshot(merged, { syncCredits: false });
      await refreshCredits();
      return merged;
    } catch {
      if (version === refreshVersion && !stopped) setState({ loaded: true, connectionError: '无法更新连接状态' });
      return null;
    }
  }

  async function reconnectAll() {
    if (stopped) return null;
    router.wakeReconnecting();
    router.refreshOffline({ force: true });
    if (reconnectingAll || (!bridge?.authAction && !bridge?.reconnectAll)) return null;
    reconnectingAll = true;
    try {
      const res = typeof bridge.reconnectAll === 'function'
        ? await bridge.reconnectAll()
        : await bridge.authAction({ action: 'reconnectAll' });
      if (!stopped && res?.ok === true) await refresh();
      return res;
    } catch {
      return null;
    } finally {
      reconnectingAll = false;
    }
  }

  // Usage or connectivity may change while the window is offline or in the background.
  function syncAccount() {
    if (stopped) return;
    router.wakeReconnecting();
    router.refreshOffline();

    // Offline boot: initial snapshot may have failed or returned empty state before connectivity recovered.
    const emptyInitialState = state.connections.length === 0
      && !state.targets.some((t) => t && t.kind !== 'local');
    if (emptyInitialState && (!state.loaded || state.available === false || state.connectionError)) {
      void refresh();
      return;
    }

    const connById = new Map(state.connections.filter((c) => c?.connectionId).map((c) => [c.connectionId, c]));
    const needsReconnectFor = (target, conn) => {
      const axes = resolveTargetAxes({
        target,
        connection: conn,
        targetStates: state.targetStates,
        offlineTargets: state.offlineTargets,
      });
      // Do not spam reconnectAll() on every window focus for confirmed expired or restoring accounts.
      if (axes.authState === AUTH_STATES.AUTH_EXPIRED || axes.authState === AUTH_STATES.RESTORING) {
        return false;
      }
      const key = target?.targetKey || conn?.targetKey;
      const rendererState = key ? state.targetStates?.[key] : null;
      const linkNeedsReconnect = axes.linkState === LINK_STATES.RECONNECTING || axes.linkState === LINK_STATES.OFFLINE;
      const rendererNeedsReconnect = ['Degraded', 'Reconnecting', 'Disconnected'].includes(rendererState);
      return linkNeedsReconnect || rendererNeedsReconnect;
    };

    const needsReconnect = state.connections.some((conn) => conn && conn.kind !== 'local' && needsReconnectFor(null, conn))
      || state.targets.some((t) => t && t.kind !== 'local' && needsReconnectFor(t, t.connectionId ? connById.get(t.connectionId) : null));
    if (needsReconnect) void reconnectAll();
    if (state.signedIn && !state.creditsLoading) void refreshCredits();
  }

  function start() {
    stopped = false;
    lastSeq = -1;
    events?.addEventListener?.('focus', syncAccount);
    events?.addEventListener?.('online', syncAccount);
    router.install();
    if (bridge?.onStateChanged && !unsubBridge) {
      unsubBridge = bridge.onStateChanged(next => applySnapshot(next));
    }
    void refresh();
  }

  function stop() {
    stopped = true;
    consentGeneration++;
    if (state.activeModal?.kind === 'model-sync-confirm') closeModal();
    lastSeq = -1;
    emit();
    events?.removeEventListener?.('focus', syncAccount);
    events?.removeEventListener?.('online', syncAccount);
    blankVersion += 1;
    refreshVersion++;
    creditsVersion++;
    if (unsubBridge) {
      try {
        unsubBridge();
      } catch {
        // Ignore cleanup errors.
      }
      unsubBridge = null;
    }
    router.uninstall();
    registrations.clear();
    suspendedKeys.clear();
  }

  // ---- UI state actions ----

  // Failure state belongs to its origin, never to the foreground tab.
  function setIssue(entityId, text, retry, meta) {
    if (!entityId || stopped) return;
    const issues = { ...state.issues };
    if (text) issues[entityId] = { text, retry, ...(meta ? { meta } : {}) };
    else if (issues[entityId]) delete issues[entityId];
    else return;
    setState({ issues });
  }

  function openTargetMenu(opts) {
    const isSameOpen = state.targetMenuOpen && state.targetMenuTriggerId === opts.triggerId;
    if (isSameOpen) {
      closeTargetMenu();
      return false;
    }
    setState({
      targetMenuOpen: true,
      targetMenuTriggerId: opts.triggerId || null,
      targetMenuEntityId: opts.entityId || null,
      targetMenuEntityKind: opts.entityKind || 'session',
      targetMenuBotAutomation: opts.botAutomationState ?? null,
      targetMenuMode: opts.mode || 'active',
      targetMenuDisplayName: opts.displayName || '',
      targetMenuCurrentTarget: opts.currentTarget || null,
      targetMenuAnchorRect: opts.anchorRect || null,
      activeSubmenu: opts.initialSubmenu || null,
    });
    return true;
  }

  function closeTargetMenu() {
    if (!state.targetMenuOpen && !state.activeSubmenu) return;
    setState(closedTargetMenu());
  }

  function setActiveSubmenu(kind) {
    if (state.activeSubmenu === kind) return;
    setState({ activeSubmenu: kind });
  }

  async function ensureModelSyncConsent(target) {
    const generation = consentGeneration;
    const cancelled = { proceed: false, cancelled: true, decision: 'cancel' };
    if (stopped) return cancelled;
    if (!target || target.kind === 'local' || typeof bridge?.modelSyncPrepare !== 'function') {
      return { proceed: true, decision: 'skip' };
    }
    const selector = target.kind === 'peer-device'
      ? {
          deviceId: target.deviceId || target.connectionId,
          ...(target.spaceId ? { spaceId: target.spaceId } : {}),
        }
      : {
          connectionId: target.connectionId,
          ...(target.spaceId ? { spaceId: target.spaceId } : {}),
        };
    let prep;
    try {
      prep = await bridge.modelSyncPrepare(selector);
    } catch {
      prep = null;
    }
    if (generation !== consentGeneration) return cancelled;
    if (!prep || prep.ok !== true) return { proceed: true, decision: 'skip' };
    const skippedLocalOnly = prep.reason === 'NO_PORTABLE_MODELS'
      && Array.isArray(prep.summary?.skippedProviders)
      && prep.summary.skippedProviders.some((item) => item?.reason === 'LOCAL_ENDPOINT');
    const teamSpaceBlocked = prep.decision === 'blocked' && prep.reason === 'TEAM_SPACE_BLOCKED';
    if (prep.decision !== 'prompt') {
      return { proceed: true, decision: prep.decision, reason: prep.reason, skippedLocalOnly, teamSpaceBlocked };
    }
    if (state.activeModal) return { proceed: false, cancelled: true, decision: 'busy' };
    return await new Promise((resolve) => {
      let settled = false;
      const done = (outcome) => {
        if (settled) return;
        settled = true;
        if (state.activeModal === modal) setState({ activeModal: null });
        resolve(outcome);
      };
      const modal = {
        kind: 'model-sync-confirm',
        grantKey: prep.grantKey,
        allowRemember: prep.allowRemember !== false,
        target: prep.target,
        summary: prep.summary,
        onApproveAndRemember: async () => {
          if (settled || state.activeModal !== modal) return { ok: false };
          if (typeof bridge?.modelSyncGrant !== 'function') {
            done({ proceed: true, granted: false, decision: 'skip-once' });
            return { ok: true };
          }
          try {
            const res = await bridge.modelSyncGrant({ ...selector, grantKey: prep.grantKey });
            if (!res || res.ok !== true) {
              return { ok: false, message: res?.message || '保存模型同步授权失败，请稍后重试' };
            }
            done({ proceed: true, granted: true, decision: 'allow' });
            return { ok: true };
          } catch {
            return { ok: false, message: '保存模型同步授权失败，请稍后重试' };
          }
        },
        onSkipOnce: () => done({ proceed: true, granted: false, decision: 'skip-once' }),
        onCancel: () => done(cancelled),
      };
      openModal(modal);
    });
  }

  async function chooseHeroTarget(selector, previousId) {
    const target = resolveTarget(state, selector);
    const entityId = previousId ?? 'hero_new';
    setIssue(entityId);
    if (!target) return setIssue(entityId, '所选环境暂不可用，请检查连接');
    const consent = await ensureModelSyncConsent(target);
    if (!consent.proceed) return;
    const targetKey = target.targetKey ?? null;
    const generationId = target.generationId ?? (targetKey ? registry.get(targetKey)?.generationId ?? null : null);
    const conn = target.connectionId
      ? state.connections.find((c) => c.connectionId === target.connectionId) ?? null
      : null;
    const accountSubject = target.kind === 'local' ? 'local' : creditScope(conn || target);
    const version = ++blankVersion;
    const initial = activeSessionIdResolver();
    const isCurrent = () => {
      if (stopped || blankVersion !== version || initial !== activeSessionIdResolver()) return false;
      if (target.kind === 'local') return true;
      const liveClient = targetKey ? registry.get(targetKey) : null;
      if (targetKey && generationId != null && liveClient?.generationId !== generationId) return false;
      const liveConn = target.connectionId
        ? state.connections.find((c) => c.connectionId === target.connectionId) ?? null
        : null;
      if (conn && (!liveConn || creditScope(liveConn) !== accountSubject)) return false;
      return true;
    };
    setState({ creatingBlank: true });
    try {
      const sessionId = await router.createBlank(target);
      if (!isCurrent()) return;
      options.host.uiWorkspace.openSession(sessionId);
      setEntityTarget(sessionId, target);
      if (previousId && previousId !== sessionId && options.host.sessions?.list.getSnapshot().byId[previousId]?.blank) {
        options.host.uiWorkspace.clearMatchingSessions((id) => id === previousId);
      }
    } catch (err) {
      if (isCurrent()) {
        const code = extractErrorCode(err);
        let reason = switchFailureText(err, '');
        if ((code === 'MODEL_CATALOG_EMPTY' || code === 'TARGET_MODEL_UNAVAILABLE') && consent?.skippedLocalOnly) {
          reason = '目标云端暂无可用模型；本机配置的模型为本地地址，无法直接同步到云端';
        } else if ((code === 'MODEL_CATALOG_EMPTY' || code === 'TARGET_MODEL_UNAVAILABLE') && consent?.teamSpaceBlocked) {
          reason = '目标团队空间暂无可用模型，团队共享空间不支持自动同步个人本机密钥';
        }
        const text = reason ? `新会话创建失败，${reason}` : '新会话创建失败，请确认所选环境可用';
        const meta = {
          ...(code ? { code } : {}),
          ...(target.displayName || target.origin ? { target: target.displayName || target.origin } : {}),
        };
        setIssue(entityId, text, () => chooseHeroTarget(selector, previousId), Object.keys(meta).length ? meta : undefined);
      }
    } finally {
      if (!stopped && blankVersion === version) setState({ creatingBlank: false });
    }
  }

  function setSelectedOtherCloudId(id) {
    setState({ selectedOtherCloudId: id });
  }

  function setEntityTarget(entityId, target) {
    if (!entityId) return;
    setState({
      entityTargets: { ...state.entityTargets, [entityId]: target },
    });
  }

  function setEntityLifecycle(entityId, lifecycleInfo) {
    if (!entityId) return;
    setState({
      entityLifecycles: { ...state.entityLifecycles, [entityId]: lifecycleInfo },
    });
  }

  function registerForkLink(sourceEntityId, forkedEntityId) {
    if (!sourceEntityId || !forkedEntityId) return;
    setState({
      forkLinks: { ...state.forkLinks, [sourceEntityId]: forkedEntityId },
    });
  }

  function openModal(modal) {
    if (modal) closeTargetMenu();
    const previous = state.activeModal;
    setState({ activeModal: modal });
    if (previous !== modal && previous?.kind === 'model-sync-confirm') previous.onCancel?.();
  }

  function closeModal() {
    openModal(null);
  }

  function toggleLedgerExpanded() {
    setState({ ledgerExpanded: !state.ledgerExpanded });
  }

  function setActiveSessionIdResolver(fn) {
    if (typeof fn === 'function') {
      activeSessionIdResolver = fn;
    }
  }

  // ---- Auth & settings IPC helpers ----

  async function authenticate(input) {
    if (!bridge?.authAction) return { ok: false, code: 'BRIDGE_UNAVAILABLE', message: '云端服务不可用' };
    try {
      const result = await bridge.authAction(input);
      if (result?.ok === true && !['reopenOAuth', 'openAccountCenter'].includes(input?.action)) await refresh();
      return result ?? { ok: false, code: 'AUTH_UNCONFIRMED' };
    } catch {
      return { ok: false, code: 'CLOUD_OFFLINE', message: '无法连接云端，请检查网络' };
    }
  }

  function startOAuth(input = {}) {
    return authenticate({ action: 'startOAuth', ...input });
  }

  function reopenOAuth(flowId) {
    return authenticate({ action: 'reopenOAuth', ...(flowId ? { flowId } : {}) });
  }

  function cancelOAuth(flowId) {
    return authenticate({ action: 'cancelOAuth', ...(flowId ? { flowId } : {}) });
  }

  function openAccountCenter(connectionId) {
    return authenticate({ action: 'openAccountCenter', ...(connectionId ? { connectionId } : {}) });
  }

  function redeemCredits(code) {
    return authenticate({ action: 'redeemCredits', code: String(code || '').trim(), connectionId: state.primaryConnectionId });
  }

  function addOtherCloud(input) {
    return authenticate({ ...input, action: 'addOtherCloud' });
  }

  function revokeDevice(deviceId) {
    return authenticate({ action: 'revokeDevice', deviceId, connectionId: state.primaryConnectionId });
  }

  async function revokeModelSync(grantKey) {
    if (!bridge?.modelSyncRevoke) {
      return { ok: false, code: 'BRIDGE_UNAVAILABLE', message: '当前环境不支持撤销模型同步授权' };
    }
    try {
      const res = await bridge.modelSyncRevoke({ grantKey: String(grantKey || '') });
      if (res?.ok === true) {
        setState({ modelSyncGrants: state.modelSyncGrants.filter((g) => g.grantKey !== grantKey) });
      }
      return res ?? { ok: false, code: 'MODEL_SYNC_REVOKE_FAILED', message: '撤销授权失败，请重试' };
    } catch {
      return { ok: false, code: 'MODEL_SYNC_REVOKE_FAILED', message: '撤销授权失败，请重试' };
    }
  }

  async function createPeerSession(input) {
    if (!bridge?.createPeerSession) {
      return { ok: false, code: 'BRIDGE_UNAVAILABLE', message: '当前环境不支持在此设备新建会话' };
    }
    const peerTarget = {
      kind: 'peer-device',
      connectionId: input.deviceId,
      deviceId: input.deviceId,
      ...(input.spaceId ? { spaceId: input.spaceId } : {}),
    };
    const consent = await ensureModelSyncConsent(peerTarget);
    if (!consent.proceed) return { ok: false, code: 'TRANSFER_CANCELLED', cancelled: true };
    try {
      const result = await bridge.createPeerSession({
        deviceId: input.deviceId,
        ...(input.spaceId ? { spaceId: input.spaceId } : {}),
        ...(input.title ? { title: input.title } : {}),
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        ...(input.cwd ? { cwd: input.cwd } : {}),
      });
      return result ?? { ok: false, code: 'PEER_SESSION_CREATE_FAILED', message: '远端新建会话失败' };
    } catch {
      return { ok: false, code: 'CLOUD_OFFLINE', message: '无法连接目标设备，请检查网络' };
    }
  }

  return {
    registry, router, authenticate, reconnectAll, refreshCredits, resolveSavedSession,
    createPeerSession,
    bridge,
    getState,
    subscribe,
    setState,
    applySnapshot,
    refresh,
    start,
    stop,
    setIssue,
    openTargetMenu,
    closeTargetMenu,
    setActiveSubmenu,
    chooseHeroTarget,
    setSelectedOtherCloudId,
    setEntityTarget,
    setEntityLifecycle,
    registerForkLink,
    openModal,
    closeModal,
    toggleLedgerExpanded,
    setActiveSessionIdResolver,
    getActiveSessionId: () => activeSessionIdResolver(),
    redeemCredits,
    addOtherCloud,
    revokeDevice,
    ensureModelSyncConsent,
    revokeModelSync,
    startOAuth,
    reopenOAuth,
    cancelOAuth,
    openAccountCenter,
  };
}

export function useCloudV2State(store, selector = (s) => s) {
  return useSyncExternalStore(
    store.subscribe,
    () => selector(store.getState()),
    () => selector(store.getState()),
  );
}
