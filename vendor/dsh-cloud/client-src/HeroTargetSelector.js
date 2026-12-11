/**
 * `conversation.composer.dock.leading` machine & execution-target selector.
 */

import * as React from 'react';
import { Menu } from '@deepseek-ai/dsh-client-ui-primitives';
import { SafeToast } from './SafeToast.js';
import { getRoutableRemoteDevices } from './cloud-store.js';
import {
  CheckIcon,
  ChevronUpIcon,
  CloudOutlineIcon,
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

function buildCloudDeviceSubItem(dev, activeTarget, targetDeviceId) {
  const devId = String(dev.deviceId || dev.id || '');
  const devLabel = String(dev.name || dev.hostname || devId);
  const devSub = dev.model || [dev.platform, dev.arch].filter(Boolean).join(' · ') || 'Wisle Cloud';
  const presence = decodeDevicePresence(dev);
  const online = presence.online;
  const isSelected = activeTarget === 'cloud-local-target' && String(targetDeviceId || '') === devId;
  return {
    id: `cloud-dev:${devId}`,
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

function buildSshMachineSubItem(machine, remoteStatus, activeSshMachine, t) {
  const mId = String(machine.id);
  const mTitle = String(machine.name || machine.host || mId);
  const portPart = machine.port && Number(machine.port) !== 22 ? `:${machine.port}` : '';
  const userHost = `${machine.username ? `${machine.username}@` : ''}${machine.host || ''}${portPart}`;
  const mSub = [userHost, machine.workspace].filter(Boolean).join(' · ') || t('machine.sshLabel');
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
  onOpenFolder,
  t,
}) {
  const otherSubItems = otherCloudDevices.map((dev) => buildCloudDeviceSubItem(dev, activeTarget, state.targetDeviceId));
  for (const machine of remoteMachines) {
    if (machine && machine.id) {
      otherSubItems.push(buildSshMachineSubItem(machine, remoteStatus, activeSshMachine, t));
    }
  }
  const totalOtherCount = otherCloudDevices.length + remoteMachines.length;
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
      icon: h(CloudOutlineIcon, { size: 16 }),
      label: h(
        'span',
        { className: 'dshc-menuRow' },
        h('span', { className: 'dshc-menuRowTitle' }, t('machine.cloud')),
        !state.signedIn ? h('span', { className: 'dshc-menuMeta' }, t('machine.signedOut')) : null,
      ),
    },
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
          h('span', { className: 'dshc-menuMeta' }, t('machine.thisPc')),
        ),
        h(
          'span',
          {
            role: 'button',
            tabIndex: 0,
            className: 'dshc-menuInlineAction',
            'data-cloud-open-folder': 'true',
            onPointerDown: (e) => { e?.stopPropagation?.(); },
            onClick: (e) => { void onOpenFolder(e); },
            onKeyDown: (e) => {
              if (e?.key === 'Enter' || e?.key === ' ') void onOpenFolder(e);
            },
          },
          t('machine.openFolder'),
        ),
      ),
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

async function dispatchSessionMenuItem(itemId, { sessionController, sessionId, sessionCwd }) {
  if (itemId === 'session:signin-to-cloud') {
    openSettingsSection('account');
    return true;
  }
  if (itemId === 'session:handoff-to-local') {
    sessionController?.openHandoff({ mode: 'toLocal', sessionId, cwd: sessionCwd });
    return true;
  }
  if (itemId === 'session:handoff-to-cloud') {
    sessionController?.openHandoff({ mode: 'toCloud', sessionId, cwd: sessionCwd });
    return true;
  }
  if (itemId === 'session:bundle-export') {
    await sessionController?.runExportBundle({ sessionId, cwd: sessionCwd });
    return true;
  }
  if (itemId === 'session:bundle-import') {
    await sessionController?.runImportBundle({ sessionId, cwd: sessionCwd });
    return true;
  }
  if (itemId === 'session:bundle-panel') {
    sessionController?.openBundlePanel({ sessionId, cwd: sessionCwd });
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
  setSshError('');
  if (!outcome.sessionId) return;
  if (!actualMeta.hasStoreRecord) {
    cloudStore.recordSessionTarget(outcome.sessionId, nextTarget, {
      spaceId: actualMeta.spaceId || nextSpaceId,
      deviceId: actualMeta.deviceId || (nextTarget === 'cloud-local-target' ? nextDeviceId : ''),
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

function useRemoteHostDiscovery({ canFetch, isActiveConversation, open }) {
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
    if (canFetch && !isActiveConversation) {
      void refreshRemoteMachines();
    }
  }, [canFetch, isActiveConversation, open, refreshRemoteMachines]);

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
  sessionsSnap,
  state,
  localHostname,
  remoteMachines,
  remoteCurrentId,
  remoteStatus,
  t,
}) {
  const activeSessionDecoded = sessionId ? decodeCloudId(sessionId) : null;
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
      t,
    });
    return {
      activeSessionDecoded,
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
    activeSessionDecoded,
    otherCloudDevices,
    env: heroEnv,
    activeTarget: heroEnv.activeTarget,
    sshConnectedId: heroEnv.sshConnectedId,
    activeSshMachine: heroEnv.activeSshMachine,
    selectedTopId: heroEnv.selectedTopId,
    envSubtitle: '',
  };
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

    const isActiveConversation = variant === 'composer' && Boolean(sessionId);
    const canFetch = typeof fetch === 'function' && Boolean(getWindowRef());
    const {
      presentHostName,
      remoteMachines,
      remoteCurrentId,
      setRemoteCurrentId,
      remoteStatus,
      setRemoteStatus,
      refreshRemoteMachines,
    } = useRemoteHostDiscovery({ canFetch, isActiveConversation, open });

    if (!cloudStore.isAvailable() && !hasDesktopShell) return null;

    const localHostname = readDesktopHostname() || presentHostName || t('target.local');
    const {
      activeSessionDecoded,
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
      if (seq !== selectionSeqRef.current || !outcome.attempted) return;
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

    const activeSessionSpaceId = activeSessionDecoded?.spaceId || state.activeSpaceId || '';
    const sessionCwd = readSessionDirectory(sessionsSvc, sessionId);
    const menuItems = isActiveConversation
      ? buildConversationMenuItems({
        state,
        activeSessionDecoded,
        activeSessionSpaceId,
        triggerLabel: env.triggerLabel,
        envSubtitle,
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
        onOpenFolder: handleOpenFolder,
        t,
      });

    const handleSelect = async (itemId) => {
      const seq = ++selectionSeqRef.current;
      const prevTarget = activeTarget;
      const prevDeviceId = String(state.targetDeviceId || '');
      setOpen(false);
      if (typeof itemId === 'string' && itemId.startsWith('session:')) {
        await dispatchSessionMenuItem(itemId, { sessionController, sessionId, sessionCwd });
        return;
      }
      if (itemId === 'cloud-sandbox') {
        if (!state.signedIn) {
          openSettingsSection('account');
          return;
        }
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
      if (typeof itemId === 'string' && itemId.startsWith('cloud-dev:')) {
        const devId = itemId.slice('cloud-dev:'.length);
        cloudStore.setExecutionTarget('cloud-local-target', { targetDeviceId: devId });
        await rebindTargetSession({ nextTarget: 'cloud-local-target', nextDeviceId: devId, prevTarget, prevDeviceId, seq });
        return;
      }
      if (typeof itemId === 'string' && itemId.startsWith('ssh:')) {
        await performSshMachineSelect({
          machineId: itemId.slice('ssh:'.length),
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
        });
        return;
      }
      if (itemId === 'manage-remote') {
        openSettingsSection('remote-workspace');
      }
    };

    const triggerButton = h(
      'button',
      {
        type: 'button',
        className: 'dshc-machineTrigger',
        'data-cloud-target-selector': 'true',
        'aria-haspopup': 'menu',
        'aria-expanded': open,
        'aria-label': t('target.label'),
        title: env.triggerLabel,
        onPointerDown: (e) => { e?.stopPropagation?.(); },
        onClick: () => setOpen((prev) => !prev),
      },
      env.triggerIcon,
      h('span', { className: 'dshc-machineName' }, env.triggerLabel),
      h('span', { className: env.triggerDotClass, 'aria-hidden': 'true' }),
      h(ChevronUpIcon),
    );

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
