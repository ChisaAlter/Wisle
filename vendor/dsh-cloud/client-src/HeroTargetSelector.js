/**
 * `conversation.composer.dock.leading` machine & execution-target selector.
 */

import * as React from 'react';
import * as Primitives from '@deepseek-ai/dsh-client-ui-primitives';
import { SafeToast } from './SafeToast.js';
import {
  formatRelativeOfflineTime,
  partitionCloudDevices,
  readDeviceLastSeenMs,
  targetUnavailable,
} from './execution-location.js';
import { readSessionTitle } from './cloud-session-switch.js';
import { getRoutableRemoteDevices } from './cloud-store.js';

const { Menu } = Primitives;
import {
  CheckIcon,
  ChevronUpIcon,
  CloudOutlineIcon,
  LaptopIcon,
  ServerIcon,
} from './HybridIcons.js';
import {
  buildConversationMenuItems,
  createBoundBlankSession,
  extractActualSessionMeta,
  getDesktopShell,
  getWindowRef,
  matchesTargetSession,
  needsTargetSessionRebind,
  openSettingsSection,
  openWorkspacePickerFlow,
  pickExpectedSpaceId,
  readDesktopHostname,
  readSessionDirectory,
  requestSshSelection,
  resolveConversationEnvironment,
  resolveHeroEnvironment,
  useSessionSshHost,
} from './hybrid-environment.js';
import { resolveSessionBadgeKind } from './hybrid-session-controller.js';
import { remoteHostRegistry } from './remote-host-registry.js';
import muxPkg from '../../../src/shared/cloud-multiplexer/index.js';
import { decodeDevicePresence } from '../../../src/shared/cloud-multiplexer/device-status.js';

const { decodeCloudId } = muxPkg;
const h = React.createElement;
const noopSub = () => () => {};
const useNoopSession = () => undefined;

/** @param {any} snap */
function isPeerOfflineSessionSnap(snap) {
  return Boolean(
    snap
    && typeof snap === 'object'
    && (snap.openState === 'error' || snap.removed)
    && snap.openError?.code === 'peer/offline',
  );
}

/** @param {any} snap */
function readPeerOfflineErrorDetails(snap) {
  if (!isPeerOfflineSessionSnap(snap)) return null;
  return snap.openError?.details && typeof snap.openError.details === 'object' ? snap.openError.details : null;
}

/** @param {any} sessionsSvc @param {string | undefined} sessionId */
function useSessionPeerOfflineSlice(sessionsSvc, sessionId) {
  const face = sessionId
    ? (sessionsSvc?.binding?.(sessionId)?.session || sessionsSvc?.get?.(sessionId) || null)
    : null;
  const subscribeFace = React.useCallback(
    (/** @type {() => void} */ listener) => (typeof face?.subscribe === 'function' ? face.subscribe(listener) : noopSub()),
    [face],
  );
  const offline = React.useSyncExternalStore(
    subscribeFace,
    () => isPeerOfflineSessionSnap(face?.getSnapshot?.()),
    () => false,
  );
  const details = offline ? readPeerOfflineErrorDetails(face?.getSnapshot?.()) : null;
  return { offline, details };
}

/** @param {any} sessionsSvc @param {string | undefined} sessionId @param {Function | undefined} useSession @param {any} sessionMeta */
function usePeerOfflineState(sessionsSvc, sessionId, useSession, sessionMeta) {
  const sessionHook = typeof useSession === 'function' ? useSession : useNoopSession;
  const hookPeerOffline = Boolean(sessionHook(isPeerOfflineSessionSnap));
  const hookPeerDetails = sessionHook(readPeerOfflineErrorDetails);
  const svcPeerState = useSessionPeerOfflineSlice(sessionsSvc, sessionId);
  return {
    offline: hookPeerOffline || svcPeerState.offline,
    effectiveMeta: sessionMeta || hookPeerDetails || svcPeerState.details || undefined,
  };
}

/** @param {Record<string, any>} env @param {boolean} isActiveConversation @param {boolean} offline @param {Function} t */
function applyPeerOfflineEnv(env, isActiveConversation, offline, t) {
  if (!isActiveConversation || !offline) return env;
  return { ...env, triggerDotClass: 'dshc-machineDot', locationHint: t('machine.offline') };
}

function readErrorMessage(err, fallback) {
  if (err && typeof err === 'object' && typeof err.message === 'string' && err.message.trim()) {
    return err.message.trim();
  }
  return fallback;
}

function snapshotTargetContext(state) {
  const target = state?.signedIn ? (state.executionTarget || 'local') : 'local';
  const signedFlag = state?.signedIn ? '1' : '0';
  return `${signedFlag}|${state?.serverOrigin || ''}|${state?.user?.id || ''}|${state?.activeSpaceId || ''}|${target}|${String(state?.targetDeviceId || '')}`;
}

function buildOnlineCloudDeviceSubItem(dev, activeTarget, /** @type {Record<string, any>} */ state, t) {
  const devId = String(dev.deviceId || dev.id || '');
  const devLabel = String(dev.name || dev.hostname || devId);
  const reason = targetUnavailable(state, 'cloud-local-target', devId);
  const presence = decodeDevicePresence(dev);
  const metaText = reason ? t(reason) : (presence.busy ? t('account.deviceState.busy') : '');
  const isSelected = activeTarget === 'cloud-local-target' && String(state.targetDeviceId || '') === devId;
  const trailing = metaText || isSelected
    ? h(
      'span',
      { className: 'dshc-menuRowTrailing' },
      metaText ? h('span', { className: 'dshc-menuMeta' }, metaText) : null,
      isSelected ? h(CheckIcon) : null,
    )
    : null;
  return {
    id: `cloud-dev:${devId}`,
    icon: h(LaptopIcon, { size: 16 }),
    disabled: Boolean(reason),
    label: h(
      'span',
      { className: 'dshc-menuRow' },
      h('span', { className: 'dshc-menuRowTitle' }, devLabel),
      trailing,
    ),
  };
}

function buildOfflineCloudDeviceSubItem(dev, /** @type {Function} */ t) {
  const devId = String(dev.deviceId || dev.id || '');
  const devLabel = String(dev.name || dev.hostname || devId);
  const relTime = formatRelativeOfflineTime(readDeviceLastSeenMs(dev), t);
  return {
    id: `cloud-dev:${devId}`,
    icon: h(LaptopIcon, { size: 16 }),
    disabled: true,
    label: h(
      'span',
      { className: 'dshc-menuRow' },
      h('span', { className: 'dshc-menuRowTitle' }, devLabel),
      relTime ? h('span', { className: 'dshc-menuMeta' }, relTime) : null,
    ),
  };
}

function buildSshMachineSubItem(machine, remoteStatus, activeSshMachine, /** @type {Function} */ t) {
  const mId = String(machine.id);
  const mTitle = String(machine.name || machine.host || mId);
  const portPart = machine.port && Number(machine.port) !== 22 ? `:${machine.port}` : '';
  const userHost = `${machine.username ? `${machine.username}@` : ''}${machine.host || ''}${portPart}`;
  const mSub = userHost || machine.workspace || t('machine.sshFiles');
  const isConnected = Boolean(remoteStatus?.connected && String(remoteStatus.machineId || '') === mId);
  const isSelected = Boolean(activeSshMachine && String(activeSshMachine.id) === mId);
  return {
    id: `ssh:${mId}`,
    icon: h(ServerIcon, { size: 16 }),
    label: h(
      'span',
      { className: 'dshc-menuRow' },
      h('span', { className: 'dshc-menuRowTitle' }, mTitle),
      h(
        'span',
        { className: 'dshc-menuRowTrailing' },
        h('span', { className: 'dshc-menuMeta' }, mSub),
        isConnected ? h('span', { className: 'dshc-machineDot dshc-machineDotOnline', 'aria-hidden': 'true' }) : null,
        isSelected ? h(CheckIcon) : null,
      ),
    ),
  };
}

/** @param {Record<string, any>} opts */
function buildOtherDeviceSubItems({ otherCloudDevices, remoteMachines, remoteStatus, activeTarget, activeSshMachine, state, t }) {
  const { onlineDevices, offlineDevices } = partitionCloudDevices(otherCloudDevices);
  const validRemoteMachines = (Array.isArray(remoteMachines) ? remoteMachines : []).filter((m) => Boolean(m && m.id));
  const totalOtherCount = onlineDevices.length + offlineDevices.length + validRemoteMachines.length;
  /** @type {Array<Record<string, any>>} */
  const subItems = onlineDevices.map((dev) => buildOnlineCloudDeviceSubItem(dev, activeTarget, state, t));

  if (offlineDevices.length > 0) {
    if (subItems.length > 0) subItems.push({ type: 'separator', id: 'other-offline-sep' });
    subItems.push({
      id: 'other-offline',
      icon: h('span', { className: 'dshc-machineDot', 'aria-hidden': 'true' }),
      label: h(
        'span',
        { className: 'dshc-menuRow' },
        h('span', { className: 'dshc-menuRowTitle' }, t('machine.offlineGroup')),
        h('span', { className: 'dshc-menuMeta' }, String(offlineDevices.length)),
      ),
      submenu: offlineDevices.map((dev) => buildOfflineCloudDeviceSubItem(dev, t)),
    });
  }

  if (validRemoteMachines.length > 0) {
    if (subItems.length > 0) subItems.push({ type: 'separator', id: 'other-ssh-sep' });
    subItems.push({ type: 'label', id: 'other-ssh-label', text: t('machine.sshSection') });
    for (const machine of validRemoteMachines) {
      subItems.push(buildSshMachineSubItem(machine, remoteStatus, activeSshMachine, t));
    }
  }

  if (totalOtherCount === 0) {
    subItems.push({
      id: 'other-empty',
      label: h('span', { className: 'dshc-menuMeta' }, t('machine.noOtherDevices')),
      disabled: true,
    });
  }
  subItems.push({ type: 'separator', id: 'other-sep' });
  subItems.push({ id: 'manage-remote', label: t('machine.manageRemote') });
  return { subItems, totalOtherCount };
}

function buildHeroMenuItems({
  state,
  localHostname,
  otherCloudDevices,
  remoteMachines,
  remoteStatus,
  activeTarget,
  activeSshMachine,
  t,
}) {
  const sandboxReason = state.signedIn ? targetUnavailable(state, 'cloud-sandbox', '') : '';
  const { subItems: otherSubItems, totalOtherCount } = buildOtherDeviceSubItems({
    otherCloudDevices,
    remoteMachines,
    remoteStatus,
    activeTarget,
    activeSshMachine,
    state,
    t,
  });

  return [
    { type: 'label', id: 'machine-label', text: t('machine.heading') },
    {
      id: 'local',
      icon: h(LaptopIcon, { size: 16 }),
      label: h(
        'span',
        { className: 'dshc-menuRow' },
        h('span', { className: 'dshc-menuRowTitle' }, localHostname),
        h('span', { className: 'dshc-menuMeta' }, t('machine.thisPc')),
      ),
    },
    {
      id: 'cloud-sandbox',
      disabled: Boolean(sandboxReason),
      icon: h(CloudOutlineIcon, { size: 16 }),
      label: h(
        'span',
        { className: 'dshc-menuRow' },
        h('span', { className: 'dshc-menuRowTitle' }, t('badge.cloudSandboxTitle')),
        h('span', { className: 'dshc-menuMeta' }, t(state.signedIn ? sandboxReason || 'machine.cloudFiles' : 'machine.signedOut')),
      ),
    },
    { type: 'separator', id: 'machine-other-sep' },
    {
      id: 'other-devices',
      icon: h(ServerIcon, { size: 16 }),
      label: h(
        'span',
        { className: 'dshc-menuRow' },
        h('span', { className: 'dshc-menuRowTitle' }, t('machine.otherDevices')),
        totalOtherCount > 0 ? h('span', { className: 'dshc-menuMeta' }, String(totalOtherCount)) : null,
      ),
      submenu: otherSubItems,
    },
  ];
}

/** @param {string} itemId @param {{ sessionController: any, sessionId?: string, sessionCwd: string, sessionTitle: string, sessionMeta: any, sessionsSvc: any, uiWorkspaceSvc: any }} opts */
function dispatchSessionMenuItem(itemId, { sessionController, sessionId, sessionCwd, sessionTitle, sessionMeta, sessionsSvc, uiWorkspaceSvc }) {
  if (itemId === 'session:signin-to-cloud') {
    openSettingsSection('account');
    return true;
  }
  if (itemId === 'session:transfer-to-local') {
    if (typeof sessionController?.switchToLocal === 'function') {
      void sessionController.switchToLocal({ sessionId, cwd: sessionCwd, title: sessionTitle, sessionMeta, sessionsSvc, uiWorkspaceSvc });
    } else {
      sessionController?.openTransfer({ direction: 'toLocal', sessionId, cwd: sessionCwd });
    }
    return true;
  }
  if (itemId === 'session:transfer-to-cloud') {
    if (typeof sessionController?.switchToCloud === 'function') {
      void sessionController.switchToCloud({ sessionId, cwd: sessionCwd, title: sessionTitle, sessionMeta, sessionsSvc, uiWorkspaceSvc });
    } else {
      sessionController?.openTransfer({ direction: 'toCloud', sessionId, cwd: sessionCwd, title: sessionTitle });
    }
    return true;
  }
  return false;
}

async function applyRebindOutcome({
  outcome,
  nextTarget,
  nextSpaceId,
  nextDeviceId,
  prevTarget,
  prevDeviceId,
  cloudStore,
  sessionsSvc,
  uiWorkspaceSvc,
  openWithDraft,
  setSshError,
  t,
}) {
  const latestSnap = cloudStore.getSnapshot();
  const actualMeta = outcome.ok
    ? extractActualSessionMeta(outcome.sessionId, outcome.raw, latestSnap, sessionsSvc)
    : { mode: '', spaceId: '', deviceId: '', hasStoreRecord: false };
  if (!outcome.ok || !matchesTargetSession({ nextTarget, nextSpaceId, nextDeviceId, createdId: outcome.sessionId, actualMeta })) {
    cloudStore.setExecutionTarget(prevTarget, { targetDeviceId: prevDeviceId });
    setSshError(outcome.error || t('machine.switchFailed'));
    return;
  }
  setSshError(actualMeta.mode === 'cloud-unconfirmed' ? t('machine.needsReview') : '');
  if (!outcome.sessionId) return;
  if (!actualMeta.hasStoreRecord && decodeCloudId(outcome.sessionId)) {
    const receipt = actualMeta.mode || 'local';
    cloudStore.recordSessionTarget(outcome.sessionId, receipt, {
      spaceId: actualMeta.spaceId || nextSpaceId,
      deviceId: actualMeta.deviceId,
    });
  }
  if (typeof openWithDraft === 'function') openWithDraft(outcome.sessionId);
  else uiWorkspaceSvc?.openSession?.(outcome.sessionId);
}

/** @param {{ machineId: string, seq: number, selectionSeqRef: { current: number }, state: Record<string, any>, canFetch: boolean, cloudStore: any, setSshError: (msg: string) => void, registry: typeof remoteHostRegistry, onOpenWorkspacePicker?: () => void, t: Function }} opts */
async function performSshMachineSelect({
  machineId,
  seq,
  selectionSeqRef,
  state,
  canFetch,
  cloudStore,
  setSshError,
  registry,
  onOpenWorkspacePicker,
  t,
}) {
  const startCtx = snapshotTargetContext(state);
  if (canFetch) {
    const switched = await requestSshSelection(machineId, t('machine.sshSelectFailed'));
    if (seq !== selectionSeqRef.current) return;
    if (!switched.ok) {
      setSshError(switched.error);
      void registry.refreshIfStale({ force: true });
      return;
    }
    setSshError('');
    registry.applySshSelection({ machineId, connected: true });
  }
  const latestState = cloudStore.getSnapshot();
  if (seq !== selectionSeqRef.current || snapshotTargetContext(latestState) !== startCtx) return;
  const latestTarget = latestState.signedIn ? (latestState.executionTarget || 'local') : 'local';
  if (latestState.signedIn && latestTarget !== 'local') {
    cloudStore.setExecutionTarget('local');
  }
  openWorkspacePickerFlow(onOpenWorkspacePicker);
}

/**
 * Subscribe to a single `sessionId` slice from `sessionsSvc.list` without re-rendering on unrelated sessions.
 * @param {any} sessionsSvc
 * @param {string | undefined} sessionId
 */
function useSessionMetaSlice(sessionsSvc, sessionId) {
  const readRow = React.useCallback(
    () => (sessionId ? sessionsSvc?.list?.getSnapshot?.()?.byId?.[sessionId] : undefined),
    [sessionsSvc, sessionId],
  );
  const subscribeRow = React.useCallback((listener) => {
    if (!sessionId || typeof sessionsSvc?.list?.subscribe !== 'function') return noopSub();
    let prevRow = sessionsSvc?.list?.getSnapshot?.()?.byId?.[sessionId];
    return sessionsSvc.list.subscribe(() => {
      const nextRow = sessionsSvc?.list?.getSnapshot?.()?.byId?.[sessionId];
      if (nextRow !== prevRow) {
        prevRow = nextRow;
        listener();
      }
    });
  }, [sessionsSvc, sessionId]);
  return React.useSyncExternalStore(subscribeRow, readRow, () => undefined);
}

/** @param {{ isActiveConversation: boolean, sessionId?: string, activeSessionDecoded: any, sessionMeta: any, state: Record<string, any>, localHostname: string, sshHost: string, remoteMachines: readonly Record<string, any>[], remoteCurrentId: string, remoteStatus: Record<string, any> | null, t: Function }} opts */
function resolveSelectorContext({
  isActiveConversation,
  sessionId,
  activeSessionDecoded,
  sessionMeta,
  state,
  localHostname,
  sshHost,
  remoteMachines,
  remoteCurrentId,
  remoteStatus,
  t,
}) {
  const otherCloudDevices = isActiveConversation ? [] : getRoutableRemoteDevices(state);
  if (isActiveConversation) {
    const badgeKind = resolveSessionBadgeKind(sessionId || '', state, sessionMeta);
    const convEnv = resolveConversationEnvironment({
      sessionId,
      activeSessionDecoded,
      badgeKind,
      sessionMeta,
      state,
      localHostname,
      sshHost,
      t,
    });
    return {
      otherCloudDevices,
      env: convEnv,
      activeTarget: 'local',
      sshConnectedId: '',
      activeSshMachine: null,
      selectedTopId: undefined,
      envSubtitle: convEnv.envSubtitle,
    };
  }
  const heroEnv = resolveHeroEnvironment({
    state,
    localHostname,
    otherCloudDevices,
    remoteMachines,
    remoteCurrentId,
    remoteStatus,
    t,
  });
  return {
    otherCloudDevices,
    env: heroEnv,
    activeTarget: heroEnv.activeTarget,
    sshConnectedId: heroEnv.sshConnectedId,
    activeSshMachine: heroEnv.activeSshMachine,
    selectedTopId: heroEnv.selectedTopId,
    envSubtitle: '',
  };
}

/** @param {boolean} isActiveConversation @param {string | undefined} sessionId @param {Record<string, any> | null} controllerSnap */
function deriveSessionSwitchFlags(isActiveConversation, sessionId, controllerSnap) {
  const matched = isActiveConversation && Boolean(sessionId);
  return {
    isSwitchingThisSession: matched && controllerSnap?.switchingSessionId === sessionId,
    isConfirmingThisSession: matched && controllerSnap?.pendingSwitch?.sessionId === sessionId,
    switchingDirection: controllerSnap?.switchingDirection || null,
  };
}

/** @param {string} itemId @param {Record<string, any>} ctx */
async function dispatchTargetMenuItem(itemId, ctx) {
  const { cloudStore, activeTarget, state, seq, clearActiveSsh, rebindTargetSession } = ctx;
  const prevTarget = activeTarget;
  const prevDeviceId = String(state.targetDeviceId || '');
  if (itemId === 'cloud-sandbox') {
    if (!state.signedIn) { openSettingsSection('account'); return; }
    cloudStore.setExecutionTarget('cloud-sandbox');
    await rebindTargetSession({ nextTarget: 'cloud-sandbox', nextDeviceId: '', prevTarget, prevDeviceId, seq });
    return;
  }
  if (itemId === 'local') {
    if (!(await clearActiveSsh(seq))) return;
    cloudStore.setExecutionTarget('local');
    await rebindTargetSession({ nextTarget: 'local', nextDeviceId: '', prevTarget, prevDeviceId, seq });
    return;
  }
  if (itemId.startsWith('cloud-dev:')) {
    const devId = itemId.slice('cloud-dev:'.length).trim();
    if (!devId) return;
    cloudStore.setExecutionTarget('cloud-local-target', { targetDeviceId: devId });
    await rebindTargetSession({ nextTarget: 'cloud-local-target', nextDeviceId: devId, prevTarget, prevDeviceId, seq });
    return;
  }
  if (itemId.startsWith('ssh:')) {
    await performSshMachineSelect(/** @type {any} */ ({ ...ctx, machineId: itemId.slice('ssh:'.length) }));
    return;
  }
  if (itemId === 'manage-remote') openSettingsSection('remote-workspace');
}

/** @param {{ isSwitchingThisSession: boolean, isConfirmingThisSession: boolean, switchingDirection: 'toCloud' | 'toLocal' | null, env: Record<string, any>, envSubtitle: string, open: boolean, onToggleOpen: () => void, t: Function }} opts */
function renderMachineTriggerButton({ isSwitchingThisSession, isConfirmingThisSession, switchingDirection, env, envSubtitle, open, onToggleOpen, t }) {
  const StateDotComp = Primitives.StateDot;
  const isStateDot = typeof StateDotComp === 'function' || (typeof StateDotComp === 'object' && StateDotComp !== null && '$$typeof' in StateDotComp);
  const busyForSwitch = isSwitchingThisSession || isConfirmingThisSession;
  const triggerIconNode = busyForSwitch
    ? (isStateDot ? h(StateDotComp, { state: 'ongoing', size: 12 }) : h(CloudOutlineIcon, { size: 16 }))
    : env.triggerIcon;
  const triggerDisplayLabel = isConfirmingThisSession
    ? t('sessionEnv.confirmingSwitch')
    : (isSwitchingThisSession
      ? t(switchingDirection === 'toLocal' ? 'sessionEnv.switchingToLocal' : 'sessionEnv.switchingToCloud')
      : env.triggerLabel);
  return h(
    'button',
    {
      type: 'button',
      className: 'dshc-machineTrigger',
      'data-cloud-target-selector': 'true',
      'aria-haspopup': 'menu',
      'aria-expanded': open,
      'aria-busy': busyForSwitch || undefined,
      disabled: busyForSwitch,
      'aria-label': t('target.label'),
      title: [triggerDisplayLabel, env.locationHint || envSubtitle].filter(Boolean).join(' · '),
      onPointerDown: (/** @type {any} */ e) => { e?.stopPropagation?.(); },
      onClick: () => { if (!busyForSwitch) onToggleOpen(); },
    },
    triggerIconNode,
    h('span', { className: 'dshc-machineName' }, triggerDisplayLabel),
    busyForSwitch ? null : h('span', { className: env.triggerDotClass, 'aria-hidden': 'true' }),
    h(ChevronUpIcon),
  );
}

/**
 * Create `conversation.composer.dock.leading` machine & execution-target switcher.
 * @param {{
 *   cloudStore: any,
 *   useCloudState: () => Record<string, any>,
 *   sessionController?: any,
 *   remoteRegistry?: typeof remoteHostRegistry,
 *   getConnection?: () => any,
 *   getSessions?: () => any,
 *   getUiWorkspace?: () => any,
 *   getWorkspaces?: () => any,
 * }} deps
 */
export function createHeroTargetSelector({
  cloudStore,
  useCloudState,
  sessionController = null,
  remoteRegistry = remoteHostRegistry,
  getConnection,
  getSessions,
  getUiWorkspace,
  getWorkspaces,
}) {
  /** @param {{ t: Function, sessionId?: string, variant?: 'hero' | 'composer', openWithDraft?: (id: string) => void, onOpenWorkspacePicker?: () => void, useSession?: Function }} props */
  return function HeroTargetSelector({ t, sessionId, variant = 'hero', openWithDraft, onOpenWorkspacePicker, useSession }) {
    const state = useCloudState();
    const hasDesktopShell = Boolean(getDesktopShell());
    const [open, setOpen] = React.useState(false);
    const [sshError, setSshError] = React.useState('');
    const selectionSeqRef = React.useRef(0);
    const [boundSession, setBoundSession] = React.useState(sessionId);
    if (boundSession !== sessionId) {
      setBoundSession(sessionId);
      setOpen(false);
      setSshError('');
    }
    React.useEffect(() => { selectionSeqRef.current += 1; }, [sessionId]);

    const sessionsSvc = typeof getSessions === 'function' ? getSessions() : null;
    const sessionMeta = useSessionMetaSlice(sessionsSvc, sessionId);
    const peerState = usePeerOfflineState(sessionsSvc, sessionId, useSession, sessionMeta);
    const controllerSnap = React.useSyncExternalStore(
      (/** @type {() => void} */ listener) => (typeof sessionController?.subscribe === 'function' ? sessionController.subscribe(listener) : noopSub()),
      () => (typeof sessionController?.getSnapshot === 'function' ? sessionController.getSnapshot() : null),
      () => null,
    );
    const remoteSnap = React.useSyncExternalStore(
      remoteRegistry.subscribe,
      remoteRegistry.getSnapshot,
      remoteRegistry.getSnapshot,
    );

    const isActiveConversation = variant === 'composer' && Boolean(sessionId);
    const activeSessionDecoded = sessionId ? decodeCloudId(sessionId) : null;
    const sshHost = useSessionSshHost(isActiveConversation && !activeSessionDecoded ? sessionMeta?.cwd : undefined);
    const {
      isSwitchingThisSession,
      isConfirmingThisSession,
      switchingDirection,
    } = deriveSessionSwitchFlags(isActiveConversation, sessionId, controllerSnap);
    const canFetch = typeof fetch === 'function' && Boolean(getWindowRef());
    const shouldFetchRemote = canFetch && (!isActiveConversation || !activeSessionDecoded);

    React.useEffect(() => {
      if (canFetch && !readDesktopHostname()) {
        remoteRegistry.ensurePresentHostName();
      }
    }, [canFetch]);

    React.useEffect(() => {
      if (open && shouldFetchRemote) {
        void remoteRegistry.refreshIfStale();
      }
    }, [open, shouldFetchRemote]);

    if (!cloudStore.isAvailable() && !hasDesktopShell) return null;

    const { presentHostName, machines: remoteMachines, currentId: remoteCurrentId, status: remoteStatus } = remoteSnap;
    const localHostname = readDesktopHostname() || presentHostName || t('target.local');
    const selectorCtx = resolveSelectorContext({
      sshHost,
      isActiveConversation,
      sessionId,
      activeSessionDecoded,
      sessionMeta: peerState.effectiveMeta,
      state,
      localHostname,
      remoteMachines,
      remoteCurrentId,
      remoteStatus,
      t,
    });
    const {
      otherCloudDevices,
      activeTarget,
      sshConnectedId,
      activeSshMachine,
      selectedTopId,
      envSubtitle,
    } = selectorCtx;
    const env = applyPeerOfflineEnv(selectorCtx.env, isActiveConversation, peerState.offline, t);

    const clearActiveSsh = async (seq) => {
      if (!canFetch || (!sshConnectedId && !remoteCurrentId)) return true;
      const cleared = await requestSshSelection('', t('machine.sshSelectFailed'));
      if (seq !== selectionSeqRef.current) return false;
      if (!cleared.ok) {
        setSshError(cleared.error);
        void remoteRegistry.refreshIfStale({ force: true });
        return false;
      }
      setSshError('');
      remoteRegistry.applySshSelection({ machineId: '', connected: false });
      void remoteRegistry.refreshIfStale({ force: true });
      return true;
    };

    const rebindTargetSession = async ({ nextTarget, nextDeviceId, prevTarget, prevDeviceId, seq }) => {
      const expectedSnapshot = snapshotTargetContext(cloudStore.getSnapshot());
      const nextSpaceId = pickExpectedSpaceId(cloudStore.getSnapshot());
      if (!needsTargetSessionRebind({ nextTarget, nextDeviceId, nextSpaceId, prevTarget, prevDeviceId, sessionId, state })) return;
      const activeSessionsSvc = getSessions?.();
      const uiWorkspaceSvc = getUiWorkspace?.();
      const workspacesSvc = getWorkspaces?.();
      const connectionSvc = getConnection?.();
      let outcome;
      try {
        outcome = await createBoundBlankSession({
          nextTarget, sessionsSvc: activeSessionsSvc, uiWorkspaceSvc, workspacesSvc, connectionSvc,
        });
      } catch (err) {
        outcome = { attempted: true, ok: false, error: readErrorMessage(err, '') };
      }
      if (seq !== selectionSeqRef.current || !outcome.attempted || expectedSnapshot !== snapshotTargetContext(cloudStore.getSnapshot())) return;
      await applyRebindOutcome({
        outcome,
        nextTarget,
        nextSpaceId,
        nextDeviceId,
        prevTarget,
        prevDeviceId,
        cloudStore,
        sessionsSvc: activeSessionsSvc,
        uiWorkspaceSvc,
        openWithDraft,
        setSshError,
        t,
      });
    };

    const sessionCwd = readSessionDirectory(sessionsSvc, sessionId);
    const sessionTitle = readSessionTitle(sessionsSvc, sessionId);
    const menuItems = isActiveConversation
      ? buildConversationMenuItems({
        state,
        activeSessionDecoded,
        switching: isSwitchingThisSession,
        confirming: isConfirmingThisSession,
        triggerLabel: env.triggerLabel,
        envSubtitle,
        locationHint: env.locationHint,
        triggerDotClass: env.triggerDotClass,
        t,
      })
      : buildHeroMenuItems({
        state,
        localHostname,
        otherCloudDevices,
        remoteMachines,
        remoteStatus,
        activeTarget,
        activeSshMachine,
        t,
      });

    const handleSelect = async (itemId) => {
      const seq = ++selectionSeqRef.current;
      setOpen(false);
      if (typeof itemId === 'string' && itemId.startsWith('session:')) {
        dispatchSessionMenuItem(itemId, {
          sessionController,
          sessionId,
          sessionCwd,
          sessionTitle,
          sessionMeta,
          sessionsSvc,
          uiWorkspaceSvc: getUiWorkspace?.(),
        });
        return;
      }
      if (typeof itemId !== 'string') return;
      await dispatchTargetMenuItem(itemId, {
        cloudStore,
        activeTarget,
        state,
        seq,
        canFetch,
        selectionSeqRef,
        clearActiveSsh,
        rebindTargetSession,
        setSshError,
        registry: remoteRegistry,
        onOpenWorkspacePicker,
        t,
      });
    };

    const handleToggleOpen = () => {
      setOpen((/** @type {boolean} */ prev) => {
        const next = !prev;
        if (next && shouldFetchRemote) {
          void remoteRegistry.refreshIfStale();
        }
        return next;
      });
    };

    const triggerButton = renderMachineTriggerButton({
      isSwitchingThisSession,
      isConfirmingThisSession,
      switchingDirection,
      env,
      envSubtitle,
      open,
      onToggleOpen: handleToggleOpen,
      t,
    });

    return h(
      'div',
      { className: 'dshc-heroTarget' },
      sshError
        ? h(SafeToast, {
          key: `ssh-err:${sshError}`,
          text: sshError,
          tone: 'error',
          holdMs: 4000,
          onDone: () => setSshError(''),
        })
        : null,
      h(Menu, {
        open,
        side: 'top',
        align: 'start',
        portal: true,
        dense: true,
        autoFocus: true,
        listClassName: 'dshc-machineMenu',
        anchor: triggerButton,
        items: menuItems,
        selectedId: selectedTopId,
        onSelect: (id) => { void handleSelect(id); },
        onClose: () => setOpen(false),
      }),
    );
  };
}
