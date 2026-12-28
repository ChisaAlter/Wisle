import { useSyncExternalStore } from 'react';
import { createEnvironmentRegistry } from '../../../../src/shared/env-client/environment-registry.js';

import { createDesktopRelay } from '../../../../src/shared/env-client/desktop-relay.js';
import { CATALOG_TIMEOUT_MS, createTargetRouter } from './target-router.js';
import { clientKey, isRemoteKey } from './target-addresses.js';
import { closedTargetMenu, projectTransfer, reconcileBindings, resolveTarget } from './transfer-records.js';
import { creditScope, emptyCredits, matchesCreditAccount, normalizeCreditsUpdate } from './credits.js';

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
    credits: emptyCredits(),
    creditScope: '', creditError: null, ledgerCursor: null, ledgerEntries: [],
    offlineTargets: {},
    targetStates: {},
    ledgerExpanded: true,
    activeTransfers: [],
    entityTargets: {},
    entityLifecycles: {},
    forkLinks: {},
    heroTarget: { kind: 'local', connectionId: 'local', targetKey: 'local', displayName: '本机' },
    selectedOtherCloudId: null,
    ...closedTargetMenu(),
    // Active modal state
    activeModal: null, // null | { kind: 'external-confirm' | 'force-takeover' | 'legacy-recover', ... }
    issues: {},
    accountError: null,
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
  let lastSeq = -1;
  let refreshVersion = 0;
  let creditsVersion = 0;
  let creditRevision = -1;
  let stopped = false;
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

  function syncRegistryFromSnapshot(snapshot) {
    const gatewayOrigin = typeof snapshot?.gatewayOrigin === 'string' && snapshot.gatewayOrigin
      ? snapshot.gatewayOrigin
      : (typeof snapshot?.gateway?.origin === 'string' ? snapshot.gateway.origin : null);
    const gatewayToken = typeof snapshot?.gatewayToken === 'string'
      ? snapshot.gatewayToken
      : (typeof snapshot?.gateway?.token === 'string' ? snapshot.gateway.token : '');

    if (!Array.isArray(snapshot.targets)) return;
    const liveKeys = new Set();
    for (const t of snapshot.targets) {
      if (!t?.targetKey || t.kind === 'local' || t.available === false) continue;
      const origin = t.gatewayOrigin || gatewayOrigin;
      const relayed = t.transport === 'desktop-ipc' && typeof bridge?.dataRequest === 'function';
      if (!origin && !relayed) continue;
      liveKeys.add(t.targetKey);
      const existing = registry.get(t.targetKey);
      const generationId = t.generationId ?? 1;
      const token = t.gatewayToken || gatewayToken;
      const prior = registrations.get(t.targetKey);
      if (existing && existing.generationId > generationId) continue;
      if (existing && existing.generationId === generationId && prior?.origin === origin && prior?.token === token) {
        if (t.capabilities) existing.updateCapabilities(t.capabilities);
        if (t.state) existing.setState(t.state);
        continue;
      }
      const client = registry.register({
        targetKey: t.targetKey, targetRef: t, generationId,
        gatewayOrigin: origin || 'https://desktop.invalid', gatewayToken: token,
        relay: relayed ? createDesktopRelay(bridge, t) : undefined,
        capabilities: t.capabilities, state: t.state || 'Connected',
      });
      registrations.set(t.targetKey, { origin, token });
      router.attach(client);
    }
    for (const client of registry.list()) {
      if (client.targetRef.kind === 'local' || liveKeys.has(client.targetKey)) continue;
      router.detach(client.targetKey);
      registry.unregister(client.targetKey, client.generationId);
      registrations.delete(client.targetKey);
    }
  }

  function applySnapshot(snapshot, { syncCredits = true } = {}) {
    if (stopped || !snapshot || typeof snapshot !== 'object') return;
    if (Number.isInteger(snapshot.stateSeq)) {
      if (snapshot.stateSeq < lastSeq) return;
      lastSeq = snapshot.stateSeq;
    }
    router.reconcileRetired(snapshot);
    syncRegistryFromSnapshot(snapshot);

    const connections = Array.isArray(snapshot.connections) ? snapshot.connections : state.connections;
    const targets = Array.isArray(snapshot.targets) ? snapshot.targets : state.targets;
    const selected = snapshot.primaryConnectionId ?? state.primaryConnectionId;
    const authorized = connections.filter((c) => c.kind === 'primary-cloud' && c.authenticated !== false);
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
    const devices = rawDevices.map((d) => ({
      id: d.deviceId || d.id || '',
      deviceId: d.deviceId || d.id || '',
      name: d.alias || d.name || d.displayName || d.deviceId || '设备',
      icon: d.platform === 'desktop' || /mini|studio|workstation/i.test(String(d.name || '')) ? 'desktop' : 'local',
      status: d.online === true || d.status === 'online' ? 'online' : 'offline',
      online: d.online === true || d.status === 'online',
      current: Boolean(d.current || d.isCurrent),
      supportsMigration: d.supportsMigration === true,
      note: d.note || (d.current || d.isCurrent ? '当前设备' : (d.online || d.status === 'online' ? '需升级客户端以支持迁移' : '当前离线')),
    }));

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
      ? state.heroTarget : targets.find((t) => t.targetKey === state.heroTarget.targetKey && t.available !== false) ?? state.heroTarget;

    const selectedOtherCloudId = state.selectedOtherCloudId && otherClouds.some((c) => c.id === state.selectedOtherCloudId)
      ? state.selectedOtherCloudId
      : (otherClouds[0]?.id ?? null);

    const nextTargetStates = { ...state.targetStates };
    for (const t of targets) {
      if (!t?.targetKey || t.kind === 'local') continue;
      const reported = t.connectionState || t.state;
      if (typeof reported === 'string' && reported) {
        nextTargetStates[t.targetKey] = reported;
      } else if (t.available === false) {
        nextTargetStates[t.targetKey] = 'Disconnected';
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
      primaryConnectionId: signedIn ? primaryConn?.connectionId ?? null : null,
      creditScope: scope,
      creditError: changed ? null : state.creditError,
      creditsLoading: changed ? false : state.creditsLoading,
      ledgerCursor: changed ? null : state.ledgerCursor,
      heroTarget,
      deviceError: snapshot.deviceError ?? null,
      connections,
      targets,
      targetStates: nextTargetStates,
      devices: signedIn ? devices : [],
      otherClouds,
      credits: nextCredits,
      ledgerEntries,
      activeTransfers,
      entityLifecycles: nextLifecycles,
      selectedOtherCloudId,
    });
    if (syncCredits && signedIn && (changed || newerBalance)) void refreshCredits();
  }

  async function refreshCredits(cursor) {
    const account = state.connections.find((conn) => conn.connectionId === state.primaryConnectionId);
    if (!account || !state.signedIn || !bridge?.getCredits) return;
    const version = ++creditsVersion;
    setState({ creditsLoading: true });
    const current = () => !stopped && creditsVersion === version && creditScope(account) === state.creditScope;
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
    router.wakeReconnecting?.();
    router.refreshOffline();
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
    router.wakeReconnecting?.();
    router.refreshOffline();
    const hasSavedCloudConnection = state.connections.length > 0
      || state.targets.some((t) => t && t.kind !== 'local');
    const hasPrimaryConnection = state.connections.some((c) => c.kind === 'primary-cloud');
    const needsReconnect = hasSavedCloudConnection && (
      (!state.signedIn && hasPrimaryConnection) ||
      state.connections.some((conn) =>
        conn.authenticated === false ||
        conn.available === false ||
        ['Degraded', 'Reconnecting', 'Disconnected'].includes(conn.connectionState) ||
        (conn.targetKey && ['Degraded', 'Reconnecting', 'Disconnected'].includes(state.targetStates?.[conn.targetKey])),
      ) ||
      state.targets.some((t) => t && t.kind !== 'local' && (
        t.available === false ||
        ['Degraded', 'Reconnecting', 'Disconnected'].includes(t.connectionState || t.state || state.targetStates?.[t.targetKey])
      ))
    );
    if (needsReconnect) void reconnectAll();
    if (state.signedIn && !state.creditsLoading) void refreshCredits();
  }

  function start() {
    stopped = false;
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

  async function chooseHeroTarget(selector, previousId) {
    const target = resolveTarget(state, selector);
    const entityId = previousId ?? 'hero_new';
    setIssue(entityId);
    if (!target) return setIssue(entityId, '所选环境暂不可用，请检查连接');
    const version = ++blankVersion;
    const initial = activeSessionIdResolver();
    setState({ creatingBlank: true });
    try {
      const sessionId = await router.createBlank(target);
      if (stopped || blankVersion !== version || initial !== activeSessionIdResolver()) return;
      options.host.uiWorkspace.openSession(sessionId);
      setEntityTarget(sessionId, target);
      if (previousId && previousId !== sessionId && options.host.sessions?.list.getSnapshot().byId[previousId]?.blank) {
        options.host.uiWorkspace.clearMatchingSessions((id) => id === previousId);
      }
    } catch {
      if (!stopped && blankVersion === version) setIssue(entityId, '新会话创建失败，请确认所选环境可用');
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
    closeTargetMenu();
    setState({ activeModal: modal });
  }

  function closeModal() {
    setState({ activeModal: null });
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
      if (result?.ok === true) await refresh();
      return result ?? { ok: false, code: 'AUTH_UNCONFIRMED' };
    } catch {
      return { ok: false, code: 'CLOUD_OFFLINE', message: '无法连接云端，请检查网络' };
    }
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

  return {
    registry, router, authenticate, reconnectAll, refreshCredits, resolveSavedSession,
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
    redeemCredits,
    addOtherCloud,
    revokeDevice,
  };
}

export function useCloudV2State(store, selector = (s) => s) {
  return useSyncExternalStore(
    store.subscribe,
    () => selector(store.getState()),
    () => selector(store.getState()),
  );
}
