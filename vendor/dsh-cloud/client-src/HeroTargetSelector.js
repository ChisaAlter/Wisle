/**
 * `conversation.composer.dock.leading` machine & execution-target selector.
 */

import * as React from 'react';
import * as Primitives from '@deepseek-ai/dsh-client-ui-primitives';
import { SafeToast } from './SafeToast.js';
import { targetUnavailable } from './execution-location.js';
import { readSessionTitle } from './cloud-session-switch.js';
import { getRoutableRemoteDevices } from './cloud-store.js';

const { Menu } = Primitives;
import {
  CheckIcon,
  ChevronUpIcon,
  CloudOutlineIcon,
  FolderIcon,
  LaptopIcon,
  ServerIcon,
} from './HybridIcons.js';
import {
  buildConversationMenuItems,
  createAndOpenLocalWorkspace,
  createBoundBlankSession,
  extractActualSessionMeta,
  getDesktopShell,
  getWindowRef,
  matchesTargetSession,
  needsTargetSessionRebind,
  openSettingsSection,
  openWorkspacePickerFlow,
  pickDirectoryPath,
  pickExpectedSpaceId,
  readDesktopHostname,
  readSessionDirectory,
  requestSshSelection,
  resolveConversationEnvironment,
  resolveHeroEnvironment,
} from './hybrid-environment.js';
import { resolveSessionBadgeKind } from './hybrid-session-controller.js';
import muxPkg from '../../../src/shared/cloud-multiplexer/index.js';
import { decodeDevicePresence } from '../../../src/shared/cloud-multiplexer/device-status.js';

const { decodeCloudId } = muxPkg;
const h = React.createElement;
const noopSub = () => () => {};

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

function buildCloudDeviceSubItem(dev, activeTarget, /** @type {Record<string, any>} */ state, t) {
  const devId = String(dev.deviceId || dev.id || '');
  const devLabel = String(dev.name || dev.hostname || devId);
  const reason = targetUnavailable(state, 'cloud-local-target', devId);
  const devSub = reason ? t(reason) : [dev.model || dev.platform, t('machine.pairedFiles')].filter(Boolean).join(' · ');
  const presence = decodeDevicePresence(dev);
  const online = presence.online;
  const isSelected = activeTarget === 'cloud-local-target' && String(state.targetDeviceId || '') === devId;
  return {
    id: `cloud-dev:${devId}`,
    disabled: Boolean(reason),
    label: h(
      'span',
      { className: 'dshc-menuSubItem' },
      h(
        'span',
        { className: 'dshc-menuSubText' },
        h('span', { className: 'dshc-menuRowTitle' }, devLabel),
        h('span', { className: 'dshc-menuMeta' }, devSub),
      ),
      h(
        'span',
        { className: 'dshc-menuRowMain' },
        h('span', { className: online ? 'dshc-machineDot dshc-machineDotOnline' : 'dshc-machineDot' }),
        isSelected ? h(CheckIcon) : null,
      ),
    ),
  };
}

function buildSshMachineSubItem(machine, remoteStatus, activeSshMachine, /** @type {Function} */ t) {
  const mId = String(machine.id);
  const mTitle = String(machine.name || machine.host || mId);
  const portPart = machine.port && Number(machine.port) !== 22 ? `:${machine.port}` : '';
  const userHost = `${machine.username ? `${machine.username}@` : ''}${machine.host || ''}${portPart}`;
  const mSub = [userHost, machine.workspace].filter(Boolean).join(' · ') || t('machine.sshFiles');
  const isConnected = Boolean(remoteStatus?.connected && String(remoteStatus.machineId || '') === mId);
  const isSelected = Boolean(activeSshMachine && String(activeSshMachine.id) === mId);
  return {
    id: `ssh:${mId}`,
    label: h(
      'span',
      { className: 'dshc-menuSubItem' },
      h(
        'span',
        { className: 'dshc-menuSubText' },
        h('span', { className: 'dshc-menuRowTitle' }, mTitle),
        h('span', { className: 'dshc-menuMeta' }, mSub),
      ),
      h(
        'span',
        { className: 'dshc-menuRowMain' },
        h('span', { className: isConnected ? 'dshc-machineDot dshc-machineDotOnline' : 'dshc-machineDot' }),
        isSelected ? h(CheckIcon) : null,
      ),
    ),
  };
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
  const otherSubItems = otherCloudDevices.map((dev) => buildCloudDeviceSubItem(dev, activeTarget, state, t));
  const localReason = targetUnavailable(state, 'cloud-local-target', '');
  for (const machine of remoteMachines) {
    if (machine && machine.id) {
      otherSubItems.push(buildSshMachineSubItem(machine, remoteStatus, activeSshMachine, t));
    }
  }
  const totalOtherCount = otherSubItems.length;
  if (totalOtherCount === 0) {
    otherSubItems.push({
      id: 'other-empty',
      label: h('span', { className: 'dshc-menuMeta' }, t('machine.noOtherDevices')),
      disabled: true,
    });
  }
  otherSubItems.push({ type: 'separator', id: 'other-sep' });
  otherSubItems.push({ id: 'manage-remote', label: t('machine.manageRemote') });

  return [
    { type: 'label', id: 'machine-label', text: t('machine.heading') },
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
    ...(state.signedIn && state.deviceState?.deviceId ? [{
      id: 'cloud-this-pc',
      icon: h(LaptopIcon, { size: 16 }),
      disabled: Boolean(localReason),
      label: h('span', { className: 'dshc-menuRow' },
        h('span', { className: 'dshc-menuRowTitle' }, t('badge.cloudLocal')),
        h('span', { className: 'dshc-menuMeta' }, t(localReason || 'machine.cloudLocalFiles'))),
    }] : []),
    {
      id: 'local',
      icon: h(LaptopIcon, { size: 16 }),
      label: h(
        'span',
        { className: 'dshc-menuRow' },
        h(
          'span',
          { className: 'dshc-menuRowMain' },
          h('span', { className: 'dshc-menuRowTitle' }, localHostname),
          h('span', { className: 'dshc-menuMeta' }, t('machine.localFiles')),
        ),
      ),
    },
    {
      id: 'local:open-folder',
      icon: h(FolderIcon, { size: 16 }),
      label: t('machine.openFolder'),
    },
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
  if (!actualMeta.hasStoreRecord) {
    const receipt = actualMeta.mode || 'local';
    cloudStore.recordSessionTarget(outcome.sessionId, receipt, {
      spaceId: actualMeta.spaceId || nextSpaceId,
      deviceId: actualMeta.deviceId,
    });
  }
  if (typeof openWithDraft === 'function') openWithDraft(outcome.sessionId);
  else uiWorkspaceSvc?.openSession?.(outcome.sessionId);
}

async function performSshMachineSelect({
  machineId,
  seq,
  selectionSeqRef,
  state,
  canFetch,
  cloudStore,
  setSshError,
  setRemoteCurrentId,
  setRemoteStatus,
  refreshRemoteMachines,
  onOpenWorkspacePicker,
  t,
}) {
  const startCtx = snapshotTargetContext(state);
  if (canFetch) {
    const switched = await requestSshSelection(machineId, t('machine.sshSelectFailed'));
    if (seq !== selectionSeqRef.current) return;
    if (!switched.ok) {
      setSshError(switched.error);
      void refreshRemoteMachines();
      return;
    }
    setSshError('');
    setRemoteCurrentId(machineId);
    setRemoteStatus((prev) => ({ ...(prev || {}), connected: true, machineId }));
  }
  const latestState = cloudStore.getSnapshot();
  if (seq !== selectionSeqRef.current || snapshotTargetContext(latestState) !== startCtx) return;
  const latestTarget = latestState.signedIn ? (latestState.executionTarget || 'local') : 'local';
  if (latestState.signedIn && latestTarget !== 'local') {
    cloudStore.setExecutionTarget('local');
  }
  openWorkspacePickerFlow(onOpenWorkspacePicker);
}

function useRemoteHostDiscovery({ canFetch, shouldFetchRemote, open }) {
  const [presentHostName, setPresentHostName] = React.useState('');
  const [remoteMachines, setRemoteMachines] = React.useState(/** @type {Array<Record<string, any>>} */ ([]));
  const [remoteCurrentId, setRemoteCurrentId] = React.useState('');
  const [remoteStatus, setRemoteStatus] = React.useState(/** @type {Record<string, any> | null} */ (null));
  const hostProbeStarted = React.useRef(false);

  React.useEffect(() => {
    if (!canFetch || readDesktopHostname() || hostProbeStarted.current) return;
    hostProbeStarted.current = true;
    void fetch('/api/present.host')
      .then((res) => (res && res.ok ? res.json() : null))
      .then((data) => {
        if (data && typeof data.name === 'string' && data.name.trim()) {
          setPresentHostName(data.name.trim());
        }
      })
      .catch(() => { /* ignore optional host name probe */ });
  }, [canFetch]);

  const refreshRemoteMachines = React.useCallback(async () => {
    if (!canFetch) return;
    const [machinesRes, statusRes] = await Promise.allSettled([
      fetch('/api/dsh-remote/machines').then((r) => (r && r.ok ? r.json() : null)),
      fetch('/api/dsh-remote/status').then((r) => (r && r.ok ? r.json() : null)),
    ]);
    if (machinesRes.status === 'fulfilled' && Array.isArray(machinesRes.value?.machines)) {
      setRemoteMachines(machinesRes.value.machines);
      setRemoteCurrentId(String(machinesRes.value.currentId || ''));
    }
    if (statusRes.status === 'fulfilled' && statusRes.value && typeof statusRes.value === 'object') {
      setRemoteStatus(statusRes.value);
    }
  }, [canFetch]);

  React.useEffect(() => {
    if (shouldFetchRemote) {
      void refreshRemoteMachines();
    }
  }, [shouldFetchRemote, open, refreshRemoteMachines]);

  return {
    presentHostName,
    remoteMachines,
    remoteCurrentId,
    setRemoteCurrentId,
    remoteStatus,
    setRemoteStatus,
    refreshRemoteMachines,
  };
}

function canDirectPickDirectory(uiWorkspaceSvc, workspacesSvc) {
  const hasPicker = typeof uiWorkspaceSvc?.selectDirectory === 'function'
    || typeof uiWorkspaceSvc?.pickDirectory === 'function';
  return hasPicker && typeof workspacesSvc?.create === 'function';
}

async function performOpenFolder({
  seq,
  selectionSeqRef,
  cloudStore,
  uiWorkspaceSvc,
  workspacesSvc,
  onOpenWorkspacePicker,
  setSshError,
  clearActiveSsh,
  t,
}) {
  if (!canDirectPickDirectory(uiWorkspaceSvc, workspacesSvc)) {
    openWorkspacePickerFlow(onOpenWorkspacePicker);
    return;
  }
  let opened;
  try {
    const chosenPath = await pickDirectoryPath(uiWorkspaceSvc);
    if (!chosenPath || seq !== selectionSeqRef.current) return;
    opened = await createAndOpenLocalWorkspace({ chosenPath, cloudStore, uiWorkspaceSvc, workspacesSvc });
  } catch (err) {
    if (seq === selectionSeqRef.current) setSshError(readErrorMessage(err, t('machine.switchFailed')));
    return;
  }
  if (seq !== selectionSeqRef.current || !opened?.committed) return;
  const latestState = cloudStore.getSnapshot();
  if (latestState.signedIn && (latestState.executionTarget || 'local') !== 'local') {
    cloudStore.setExecutionTarget('local');
  }
  await clearActiveSsh(seq);
}

function resolveSelectorContext({
  isActiveConversation,
  sessionId,
  activeSessionDecoded,
  sessionsSnap,
  state,
  localHostname,
  remoteMachines,
  remoteCurrentId,
  remoteStatus,
  t,
}) {
  const sessionMeta = sessionId ? sessionsSnap?.byId?.[sessionId] : undefined;
  const otherCloudDevices = isActiveConversation ? [] : getRoutableRemoteDevices(state);
  if (isActiveConversation) {
    const badgeKind = resolveSessionBadgeKind(sessionId, state, sessionMeta);
    const convEnv = resolveConversationEnvironment({
      sessionId,
      activeSessionDecoded,
      badgeKind,
      sessionMeta,
      state,
      localHostname,
      remoteMachines,
      remoteCurrentId,
      remoteStatus,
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
  if (itemId === 'cloud-this-pc' || itemId.startsWith('cloud-dev:')) {
    const devId = itemId === 'cloud-this-pc' ? '' : itemId.slice('cloud-dev:'.length);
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

/** @param {{ isSwitchingThisSession: boolean, isConfirmingThisSession: boolean, switchingDirection: 'toCloud' | 'toLocal' | null, env: Record<string, any>, envSubtitle: string, open: boolean, setOpen: Function, t: Function }} opts */
function renderMachineTriggerButton({ isSwitchingThisSession, isConfirmingThisSession, switchingDirection, env, envSubtitle, open, setOpen, t }) {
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
      onClick: () => { if (!busyForSwitch) setOpen((/** @type {boolean} */ prev) => !prev); },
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
  getConnection,
  getSessions,
  getUiWorkspace,
  getWorkspaces,
}) {
  /** @param {{ t: Function, sessionId?: string, variant?: 'hero' | 'composer', openWithDraft?: (id: string) => void, onOpenWorkspacePicker?: () => void }} props */
  return function HeroTargetSelector({ t, sessionId, variant = 'hero', openWithDraft, onOpenWorkspacePicker }) {
    const state = useCloudState();
    const hasDesktopShell = Boolean(getDesktopShell());
    const [open, setOpen] = React.useState(false);
    const [sshError, setSshError] = React.useState('');
    const selectionSeqRef = React.useRef(0);

    const sessionsSvc = typeof getSessions === 'function' ? getSessions() : null;
    const sessionsSnap = React.useSyncExternalStore(
      (listener) => (sessionsSvc?.list?.subscribe ? sessionsSvc.list.subscribe(listener) : noopSub()),
      () => sessionsSvc?.list?.getSnapshot?.() || null,
      () => null,
    );
    const controllerSnap = React.useSyncExternalStore(
      (/** @type {() => void} */ listener) => (typeof sessionController?.subscribe === 'function' ? sessionController.subscribe(listener) : noopSub()),
      () => (typeof sessionController?.getSnapshot === 'function' ? sessionController.getSnapshot() : null),
      () => null,
    );

    const isActiveConversation = variant === 'composer' && Boolean(sessionId);
    const activeSessionDecoded = sessionId ? decodeCloudId(sessionId) : null;
    const {
      isSwitchingThisSession,
      isConfirmingThisSession,
      switchingDirection,
    } = deriveSessionSwitchFlags(isActiveConversation, sessionId, controllerSnap);
    const sessionMeta = sessionId ? sessionsSnap?.byId?.[sessionId] : undefined;
    const canFetch = typeof fetch === 'function' && Boolean(getWindowRef());
    const shouldFetchRemote = canFetch && (!isActiveConversation || !activeSessionDecoded);
    const {
      presentHostName,
      remoteMachines,
      remoteCurrentId,
      setRemoteCurrentId,
      remoteStatus,
      setRemoteStatus,
      refreshRemoteMachines,
    } = useRemoteHostDiscovery({ canFetch, shouldFetchRemote, open });

    if (!cloudStore.isAvailable() && !hasDesktopShell) return null;

    const localHostname = readDesktopHostname() || presentHostName || t('target.local');
    const {
      otherCloudDevices,
      env,
      activeTarget,
      sshConnectedId,
      activeSshMachine,
      selectedTopId,
      envSubtitle,
    } = resolveSelectorContext({
      isActiveConversation,
      sessionId,
      activeSessionDecoded,
      sessionsSnap,
      state,
      localHostname,
      remoteMachines,
      remoteCurrentId,
      remoteStatus,
      t,
    });

    const clearActiveSsh = async (seq) => {
      if (!canFetch || (!sshConnectedId && !remoteCurrentId)) return true;
      const cleared = await requestSshSelection('', t('machine.sshSelectFailed'));
      if (seq !== selectionSeqRef.current) return false;
      if (!cleared.ok) {
        setSshError(cleared.error);
        void refreshRemoteMachines();
        return false;
      }
      setSshError('');
      setRemoteCurrentId('');
      setRemoteStatus((prev) => (prev ? { ...prev, connected: false, machineId: '' } : prev));
      void refreshRemoteMachines();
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

    const handleOpenFolder = async (event) => {
      event?.preventDefault?.();
      event?.stopPropagation?.();
      const seq = ++selectionSeqRef.current;
      setOpen(false);
      await performOpenFolder({
        seq,
        selectionSeqRef,
        cloudStore,
        uiWorkspaceSvc: getUiWorkspace?.(),
        workspacesSvc: getWorkspaces?.(),
        onOpenWorkspacePicker,
        setSshError,
        clearActiveSsh,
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
      if (itemId === 'local:open-folder') {
        await handleOpenFolder();
        return;
      }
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
        setRemoteCurrentId,
        setRemoteStatus,
        refreshRemoteMachines,
        onOpenWorkspacePicker,
        t,
      });
    };

    const triggerButton = renderMachineTriggerButton({
      isSwitchingThisSession,
      isConfirmingThisSession,
      switchingDirection,
      env,
      envSubtitle,
      open,
      setOpen,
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
