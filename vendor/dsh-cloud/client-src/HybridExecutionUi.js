/**
 * Hybrid execution UI slots:
 * - `sidebar.session.row.badge`: quiet tag on cloud sessions only ("云端" / "云端·本机")
 * - `conversation.composer.dock.leading`: compact bottom-left runtime anchor (本机 · 工作区 / 云端 / SSH / 迁移)
 * - `conversation.session.header.actions`: compact Menu trigger on cloud sessions only (null for local)
 * - `shell.overlay`: root-level modal & SafeToast host for handoff/bundle migration
 * - `contextMenus` (`session` & `sessionHeader`): unified "云端协同" submenu
 */

import * as React from 'react';
import * as Primitives from '@deepseek-ai/dsh-client-ui-primitives';
import { Button, Input, Menu, Modal } from '@deepseek-ai/dsh-client-ui-primitives';
import { SafeToast } from './SafeToast.js';
import { getRoutableRemoteDevices } from './cloud-store.js';
import muxPkg from '../../../src/shared/cloud-multiplexer/index.js';
import { decodeDevicePresence, isDeviceOnline } from '../../../src/shared/cloud-multiplexer/device-status.js';

const { decodeCloudId } = muxPkg;
const h = React.createElement;

/**
 * Determine execution badge classification for a sidebar session row.
 * Local sessions stay clean without a pill.
 * @param {string} sessionId
 * @param {Record<string, any>} state
 * @param {any} [sessionMeta]
 * @returns {'cloud-local' | 'cloud-sandbox' | null}
 */
function resolveSessionBadgeKind(sessionId, state, sessionMeta) {
  const decoded = decodeCloudId(sessionId);
  if (!decoded) return null;
  const tracked = state.sessionTargets?.[sessionId];
  if (
    tracked === 'cloud-local-target'
    || sessionMeta?.targetMode === 'local-target'
    || sessionMeta?.executionTarget?.kind === 'local-daemon'
  ) {
    return 'cloud-local';
  }
  return 'cloud-sandbox';
}

/**
 * Create `sidebar.session.row.badge` component.
 * @param {{ useCloudState: () => Record<string, any> }} deps
 */
export function createSessionRowBadge({ useCloudState }) {
  /** @param {{ sessionId: string, useSessions?: Function, t: Function }} props */
  return function CloudSessionRowBadge({ sessionId, useSessions, t }) {
    const state = useCloudState();
    const sessionMeta = typeof useSessions === 'function'
      ? useSessions((s) => s?.byId?.[sessionId])
      : undefined;
    const kind = resolveSessionBadgeKind(sessionId, state, sessionMeta);
    if (!kind) return null;
    const className = kind === 'cloud-local' ? 'dshc-badge dshc-badgeHybrid' : 'dshc-badge dshc-badgeCloud';
    const labelKey = kind === 'cloud-local' ? 'badge.cloudLocal' : 'badge.cloudSandbox';
    const titleKey = kind === 'cloud-local' ? 'badge.cloudLocalTitle' : 'badge.cloudSandboxTitle';
    return h('span', { className, title: t(titleKey), 'data-cloud-badge': kind }, t(labelKey));
  };
}

const isComponentType = (comp) => typeof comp === 'function' || (typeof comp === 'object' && comp !== null && '$$typeof' in comp);

export function CloudOutlineIcon({ size = 16 } = {}) {
  return h(
    'svg',
    { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
    h('path', {
      d: 'M4.75 12.25h6.5a2.75 2.75 0 0 0 .44-5.46A4 4 0 0 0 4.08 5.6 2.75 2.75 0 0 0 4.75 12.25Z',
      stroke: 'currentColor',
      strokeWidth: 1.25,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }),
  );
}

function LaptopIcon({ size = 16 } = {}) {
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.4,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    h('rect', { x: 2.25, y: 3, width: 11.5, height: 7.75, rx: 1.4 }),
    h('path', { d: 'M1 12.75h14' }),
  );
}

function ServerIcon({ size = 16 }) {
  const Icon = Primitives.IconServerOutline16;
  if (isComponentType(Icon)) return h(Icon, { size });
  return h(
    'svg',
    { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
    h('rect', { x: 2.25, y: 2.5, width: 11.5, height: 4.5, rx: 1.25, stroke: 'currentColor', strokeWidth: 1.25 }),
    h('rect', { x: 2.25, y: 9, width: 11.5, height: 4.5, rx: 1.25, stroke: 'currentColor', strokeWidth: 1.25 }),
    h('circle', { cx: 4.5, cy: 4.75, r: 0.75, fill: 'currentColor' }),
    h('circle', { cx: 4.5, cy: 11.25, r: 0.75, fill: 'currentColor' }),
  );
}

function UploadIcon({ size = 16 } = {}) {
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.4,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    h('path', { d: 'M8 10.25V2.5' }),
    h('path', { d: 'M5 5.25 8 2.25l3 3' }),
    h('path', { d: 'M2.75 10.5v2a1 1 0 0 0 1 1h8.5a1 1 0 0 0 1-1v-2' }),
  );
}

function DownloadIcon({ size = 16 } = {}) {
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.4,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    h('path', { d: 'M8 2.25V10' }),
    h('path', { d: 'M5 7.25 8 10.25l3-3' }),
    h('path', { d: 'M2.75 10.5v2a1 1 0 0 0 1 1h8.5a1 1 0 0 0 1-1v-2' }),
  );
}

function TransferIcon({ size = 16 } = {}) {
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.4,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    h('path', { d: 'M3 5.25h10' }),
    h('path', { d: 'M10.5 2.75 13 5.25l-2.5 2.5' }),
    h('path', { d: 'M13 10.75H3' }),
    h('path', { d: 'M5.5 8.25 3 10.75l2.5 2.5' }),
  );
}

function ChevronDownIcon() {
  const Icon = Primitives.IconChevronDownOutlineRegular;
  if (isComponentType(Icon)) return h(Icon, { size: 12, className: 'dshc-machineChevron' });
  return h(
    'svg',
    { width: 12, height: 12, viewBox: '0 0 12 12', fill: 'none', className: 'dshc-machineChevron', 'aria-hidden': 'true' },
    h('path', { d: 'M3 4.5 6 7.5 9 4.5', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round' }),
  );
}

function ChevronUpIcon() {
  const Icon = Primitives.IconChevronUpOutlineRegular;
  if (isComponentType(Icon)) return h(Icon, { size: 12, className: 'dshc-machineChevron' });
  return h(
    'svg',
    { width: 12, height: 12, viewBox: '0 0 12 12', fill: 'none', className: 'dshc-machineChevron', 'aria-hidden': 'true' },
    h('path', { d: 'M3 7.5 6 4.5 9 7.5', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round' }),
  );
}

const noopSub = () => () => {};

/**
 * Derive trigger icon, label, dot status, and Capy header subtitle strictly from `sessionId`.
 * Never reads global `state.executionTarget` so active conversations show their real host.
 */
function resolveConversationEnvironment({ sessionId, activeSessionDecoded, sessionMeta, state, localHostname, t }) {
  if (!activeSessionDecoded) {
    return {
      triggerIcon: h(LaptopIcon, { size: 16 }),
      triggerLabel: localHostname,
      triggerDotClass: 'dshc-machineDot dshc-machineDotOnline',
      envSubtitle: t('sessionEnv.localSubtitle'),
    };
  }
  const badgeKind = resolveSessionBadgeKind(sessionId, state, sessionMeta);
  if (badgeKind !== 'cloud-local') {
    return {
      triggerIcon: h(CloudOutlineIcon, { size: 16 }),
      triggerLabel: t('machine.cloud'),
      triggerDotClass: 'dshc-machineDot dshc-machineDotCloud',
      envSubtitle: t('sessionEnv.cloudSandboxSubtitle'),
    };
  }
  const targetDeviceId = String(
    state.sessionTargetMeta?.[sessionId]?.deviceId
    || sessionMeta?.targetDeviceId
    || sessionMeta?.executionTarget?.deviceId
    || '',
  ).trim();
  const deviceLists = [
    ...(Array.isArray(state.serverDevices) ? state.serverDevices : []),
    ...(Array.isArray(state.devices) ? state.devices : []),
    ...(Array.isArray(state.localDevices) ? state.localDevices : []),
  ];
  const matchedDevices = targetDeviceId
    ? deviceLists.filter((dev) => dev && String(dev.deviceId || dev.id || '').trim() === targetDeviceId)
    : [];
  const currentDeviceId = String(state.deviceState?.deviceId || '').trim();
  const isCurrentPc = Boolean(
    targetDeviceId
    && (
      (currentDeviceId && targetDeviceId === currentDeviceId)
      || matchedDevices.some((dev) => dev.isCurrent || dev.current)
    ),
  );
  if (isCurrentPc) {
    return {
      triggerIcon: h(LaptopIcon, { size: 16 }),
      triggerLabel: localHostname,
      triggerDotClass: 'dshc-machineDot dshc-machineDotOnline',
      envSubtitle: t('sessionEnv.cloudLocalSubtitle'),
    };
  }
  const matchedOther = matchedDevices[0] || null;
  if (matchedOther) {
    const resolvedName = matchedOther.name
      || matchedOther.hostname
      || matchedDevices.map((d) => d.name || d.hostname).find((v) => typeof v === 'string' && v.trim())
      || matchedOther.deviceId
      || matchedOther.id
      || targetDeviceId;
    const online = isDeviceOnline(matchedOther);
    return {
      triggerIcon: h(ServerIcon, { size: 16 }),
      triggerLabel: String(resolvedName),
      triggerDotClass: online ? 'dshc-machineDot dshc-machineDotOnline' : 'dshc-machineDot',
      envSubtitle: t('sessionEnv.cloudLocalSubtitle'),
    };
  }
  return {
    triggerIcon: h(ServerIcon, { size: 16 }),
    triggerLabel: t('badge.cloudLocal'),
    triggerDotClass: 'dshc-machineDot dshc-machineDotOnline',
    envSubtitle: t('sessionEnv.cloudLocalSubtitle'),
  };
}

/**
 * Derive trigger icon, label, dot status, and selected menu ID for Hero / blank draft target selector.
 */
function resolveHeroEnvironment({ state, localHostname, otherCloudDevices, remoteMachines, remoteCurrentId, remoteStatus, t }) {
  const activeTarget = state.signedIn ? (state.executionTarget || 'local') : 'local';
  const selectedCloudDev = activeTarget === 'cloud-local-target' && state.targetDeviceId
    ? otherCloudDevices.find((dev) => String(dev.deviceId || dev.id || '') === String(state.targetDeviceId))
    : null;
  const sshConnectedId = remoteStatus?.connected ? String(remoteStatus.machineId || remoteCurrentId || '') : '';
  const activeSshMachine = activeTarget === 'local' && remoteStatus?.connected
    ? (remoteMachines.find((m) => String(m?.id || '') === sshConnectedId)
      || (remoteStatus.host ? { id: sshConnectedId || 'ssh', name: remoteStatus.host, host: remoteStatus.host } : null))
    : null;

  let triggerIcon = h(LaptopIcon, { size: 16 });
  let triggerLabel = localHostname;
  let triggerDotClass = 'dshc-machineDot dshc-machineDotOnline';
  let selectedTopId = 'local';

  if (activeTarget === 'cloud-sandbox') {
    triggerIcon = h(CloudOutlineIcon, { size: 16 });
    triggerLabel = t('machine.cloud');
    triggerDotClass = 'dshc-machineDot dshc-machineDotCloud';
    selectedTopId = 'cloud-sandbox';
  } else if (selectedCloudDev) {
    const online = isDeviceOnline(selectedCloudDev);
    triggerIcon = h(ServerIcon, { size: 16 });
    triggerLabel = String(selectedCloudDev.name || selectedCloudDev.hostname || selectedCloudDev.deviceId || selectedCloudDev.id);
    triggerDotClass = online ? 'dshc-machineDot dshc-machineDotOnline' : 'dshc-machineDot';
    selectedTopId = `cloud-dev:${selectedCloudDev.deviceId || selectedCloudDev.id}`;
  } else if (activeSshMachine) {
    triggerIcon = h(ServerIcon, { size: 16 });
    triggerLabel = String(activeSshMachine.name || activeSshMachine.host);
    triggerDotClass = 'dshc-machineDot dshc-machineDotOnline';
    selectedTopId = `ssh:${activeSshMachine.id}`;
  }

  return {
    activeTarget,
    sshConnectedId,
    activeSshMachine,
    triggerIcon,
    triggerLabel,
    triggerDotClass,
    selectedTopId,
  };
}

/**
 * Build Capy-style environment header + session migration menu items for an active conversation.
 */
function buildConversationMenuItems({
  state,
  activeSessionDecoded,
  activeSessionSpaceId,
  triggerLabel,
  envSubtitle,
  triggerDotClass,
  t,
}) {
  const headerEntry = {
    type: 'label',
    id: 'session-env-header',
    text: h(
      'div',
      { className: 'dshc-sessionEnvHeader', 'data-session-env-header': 'true' },
      h(
        'div',
        { className: 'dshc-sessionEnvInfo' },
        h('span', { className: 'dshc-sessionEnvTitle' }, triggerLabel),
        h('span', { className: 'dshc-sessionEnvSub' }, envSubtitle),
      ),
      h('span', { className: triggerDotClass, 'aria-hidden': 'true' }),
    ),
  };
  const sepEntry = { type: 'separator', id: 'session-env-sep' };
  if (!state.signedIn) {
    return [
      headerEntry,
      sepEntry,
      {
        id: 'session:signin-to-cloud',
        icon: h(CloudOutlineIcon, { size: 16 }),
        label: h(
          'span',
          { className: 'dshc-menuRow' },
          h('span', { className: 'dshc-menuRowTitle' }, t('sessionEnv.moveToCloud')),
          h('span', { className: 'dshc-menuMeta' }, t('machine.signedOut')),
        ),
      },
    ];
  }
  const actionEntries = activeSessionDecoded
    ? [
      {
        id: 'session:handoff-to-local',
        icon: h(LaptopIcon, { size: 16 }),
        label: t('sessionEnv.moveToLocal'),
      },
      {
        id: 'session:bundle-import',
        icon: h(DownloadIcon, { size: 16 }),
        label: t('bundle.import'),
        disabled: !activeSessionSpaceId,
      },
      { type: 'separator', id: 'session-panel-sep' },
      {
        id: 'session:bundle-panel',
        icon: h(TransferIcon, { size: 16 }),
        label: t('bundle.panelAction'),
      },
    ]
    : [
      {
        id: 'session:handoff-to-cloud',
        icon: h(CloudOutlineIcon, { size: 16 }),
        label: t('sessionEnv.moveToCloud'),
        disabled: !activeSessionSpaceId,
      },
      {
        id: 'session:bundle-export',
        icon: h(UploadIcon, { size: 16 }),
        label: t('bundle.export'),
        disabled: !activeSessionSpaceId,
      },
      { type: 'separator', id: 'session-panel-sep' },
      {
        id: 'session:bundle-panel',
        icon: h(TransferIcon, { size: 16 }),
        label: t('bundle.panelAction'),
      },
    ];
  return [headerEntry, sepEntry, ...actionEntries];
}

function CheckIcon() {
  const Icon = Primitives.IconCheckOutlineRegular;
  if (isComponentType(Icon)) return h(Icon, { size: 14 });
  return h(
    'svg',
    { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
    h('path', { d: 'M3.5 8.5 6.5 11.5 12.5 5', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
  );
}

function getWindowRef() {
  return globalThis?.window || (typeof globalThis?.shell !== 'undefined' ? globalThis : null);
}

function getDesktopShell() {
  return getWindowRef()?.shell || globalThis?.shell || null;
}

function readDesktopHostname() {
  const host = getDesktopShell()?.hostname;
  return typeof host === 'string' && host.trim() ? host.trim() : '';
}

function openWorkspacePickerFlow(onOpenWorkspacePicker) {
  if (typeof onOpenWorkspacePicker === 'function') {
    onOpenWorkspacePicker();
    return;
  }
  const doc = globalThis?.document;
  if (doc && typeof doc.querySelector === 'function') {
    const chip = doc.querySelector('[data-composer-flow] [aria-haspopup="menu"]:not([data-cloud-target-selector])');
    if (chip && typeof chip.click === 'function') {
      chip.click();
      return;
    }
  }
  const nativePick = getDesktopShell()?.pickWorkspaceDirectory;
  if (typeof nativePick === 'function') {
    void nativePick();
  }
}

function openSettingsSection(sectionId) {
  const shellOpen = getDesktopShell()?.openSettings;
  if (typeof shellOpen === 'function') {
    void shellOpen(sectionId);
    return;
  }
  const doc = globalThis?.document;
  if (!doc || typeof doc.querySelector !== 'function') return;
  const sectionBtn = doc.querySelector(`[data-dsh-settings-section="${sectionId}"]`);
  if (sectionBtn && typeof sectionBtn.click === 'function') {
    sectionBtn.click();
    return;
  }
  const trigger = doc.querySelector('[data-dsh-settings-trigger]');
  if (trigger && typeof trigger.click === 'function') {
    trigger.click();
    setTimeout(() => {
      const delayedBtn = doc.querySelector(`[data-dsh-settings-section="${sectionId}"]`);
      if (delayedBtn && typeof delayedBtn.click === 'function') delayedBtn.click();
    }, 30);
  }
}

async function requestSshSelection(machineId, fallbackError) {
  let errMsg = '';
  try {
    const res = await fetch('/api/dsh-remote/current', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: machineId }),
    });
    let body = null;
    try {
      body = res && typeof res.json === 'function' ? await res.json() : null;
    } catch {
      body = null;
    }
    if (!res || !res.ok || (body && body.ok === false)) {
      errMsg = typeof body?.error === 'string' && body.error.trim()
        ? body.error.trim()
        : fallbackError;
    }
  } catch (err) {
    errMsg = err && typeof err === 'object' && typeof err.message === 'string' && err.message.trim()
      ? err.message.trim()
      : fallbackError;
  }
  return errMsg ? { ok: false, error: errMsg } : { ok: true, error: '' };
}

function resolveLocalWorkspaceId(workspacesSvc) {
  const snap = workspacesSvc?.list?.getSnapshot?.();
  const items = Array.isArray(snap?.items) ? snap.items : [];
  const localItem = items.find((item) => item && typeof item.workspaceId === 'string' && !decodeCloudId(item.workspaceId));
  return localItem ? localItem.workspaceId : '';
}

function pickExpectedSpaceId(state) {
  if (typeof state?.activeSpaceId === 'string' && state.activeSpaceId.trim()) {
    return state.activeSpaceId.trim();
  }
  const first = Array.isArray(state?.spaces) ? state.spaces[0] : null;
  return String(first?.spaceId || first?.id || '').trim();
}

function normalizeSessionMode(rawMode, execKind) {
  const mode = typeof rawMode === 'string' ? rawMode.trim() : '';
  if (mode === 'local-target' || mode === 'cloud-local-target' || execKind === 'local-daemon') {
    return 'cloud-local-target';
  }
  if (mode === 'sandbox' || mode === 'cloud-sandbox') return 'cloud-sandbox';
  if (mode === 'local') return 'local';
  return '';
}

function resolveSessionMetaSource(raw, sessionsSvc, createdId) {
  const resObj = raw && typeof raw === 'object' ? (raw.value && typeof raw.value === 'object' ? raw.value : raw) : null;
  const listed = createdId ? (sessionsSvc?.list?.getSnapshot?.()?.byId?.[createdId] || null) : null;
  return { resObj, listed };
}

function extractActualSessionMeta(createdId, raw, cloudState, sessionsSvc) {
  const { resObj, listed } = resolveSessionMetaSource(raw, sessionsSvc, createdId);
  const storeMeta = createdId ? (cloudState?.sessionTargetMeta?.[createdId] || null) : null;
  const inStoreMode = createdId ? String(cloudState?.sessionTargets?.[createdId] || '') : '';
  const mode = normalizeSessionMode(
    resObj?.targetMode ?? resObj?.executionTarget?.kind ?? storeMeta?.mode ?? inStoreMode ?? listed?.targetMode,
    resObj?.executionTarget?.kind ?? listed?.executionTarget?.kind,
  );
  const parsed = createdId ? decodeCloudId(createdId) : null;
  const spaceId = String(
    resObj?.spaceId || storeMeta?.spaceId || listed?.spaceId || parsed?.spaceId || '',
  ).trim();
  const deviceId = String(
    resObj?.targetDeviceId || resObj?.executionTarget?.deviceId || resObj?.deviceId
    || storeMeta?.deviceId || listed?.targetDeviceId || listed?.executionTarget?.deviceId || '',
  ).trim();
  return {
    mode,
    spaceId,
    deviceId,
    hasStoreRecord: Boolean(inStoreMode),
  };
}

function needsTargetSessionRebind({ nextTarget, nextDeviceId, nextSpaceId, prevTarget, prevDeviceId, sessionId, state }) {
  const parsed = sessionId ? decodeCloudId(sessionId) : null;
  if (nextTarget === 'cloud-sandbox') {
    if (!sessionId || !parsed) return true;
    if (nextSpaceId && parsed.spaceId !== nextSpaceId) return true;
    return state?.sessionTargets?.[sessionId] !== 'cloud-sandbox' || Boolean(state?.sessionTargetMeta?.[sessionId]?.deviceId);
  }
  if (nextTarget === 'cloud-local-target') {
    if (!sessionId || !parsed) return true;
    if (nextSpaceId && parsed.spaceId !== nextSpaceId) return true;
    const knownDeviceId = state?.sessionTargetMeta?.[sessionId]?.deviceId || prevDeviceId;
    return state?.sessionTargets?.[sessionId] !== 'cloud-local-target' || nextDeviceId !== knownDeviceId;
  }
  return Boolean(parsed) || (prevTarget !== 'local' && Boolean(sessionId));
}

function extractCreatedSessionId(res) {
  if (typeof res === 'string') return res.trim();
  if (res && typeof res === 'object') {
    if (res.ok === false) return '';
    if (typeof res.value?.sessionId === 'string') return res.value.sessionId.trim();
    if (typeof res.sessionId === 'string') return res.sessionId.trim();
  }
  return '';
}

function extractCreateError(res) {
  return res && typeof res === 'object' && res.ok === false ? (res.error?.message || '') : '';
}

function matchesTargetSession({ nextTarget, nextSpaceId, nextDeviceId, createdId, actualMeta }) {
  if (!createdId) return nextTarget === 'local';
  const parsedCloud = decodeCloudId(createdId);
  if (nextTarget === 'local') {
    return !parsedCloud && (!actualMeta.mode || actualMeta.mode === 'local');
  }
  if (!parsedCloud) return false;
  if (nextSpaceId && ((parsedCloud.spaceId !== nextSpaceId) || (actualMeta.spaceId && actualMeta.spaceId !== nextSpaceId))) {
    return false;
  }
  if (nextTarget === 'cloud-sandbox') {
    return (!actualMeta.mode || actualMeta.mode === 'cloud-sandbox') && !actualMeta.deviceId;
  }
  if (nextTarget === 'cloud-local-target') {
    if (actualMeta.mode && actualMeta.mode !== 'cloud-local-target') return false;
    if (nextDeviceId && actualMeta.deviceId && actualMeta.deviceId !== nextDeviceId) return false;
    if (nextDeviceId && actualMeta.hasStoreRecord && !actualMeta.deviceId) return false;
    return true;
  }
  return false;
}

async function createBoundBlankSession({ nextTarget, sessionsSvc, uiWorkspaceSvc, workspacesSvc, connectionSvc }) {
  if (nextTarget === 'local') {
    const localWsId = resolveLocalWorkspaceId(workspacesSvc);
    if (localWsId && typeof sessionsSvc?.create === 'function') {
      const res = await sessionsSvc.create({ workspaceId: localWsId });
      const createdId = extractCreatedSessionId(res);
      return createdId
        ? { attempted: true, ok: true, sessionId: createdId, raw: res }
        : { attempted: true, ok: false, error: extractCreateError(res) };
    }
    if (typeof uiWorkspaceSvc?.openNoDirectory === 'function') {
      await uiWorkspaceSvc.openNoDirectory();
      return { attempted: true, ok: true, sessionId: '', raw: null };
    }
    return { attempted: false, ok: true, sessionId: '', raw: null };
  }
  if (typeof sessionsSvc?.create === 'function') {
    const res = await sessionsSvc.create({});
    const createdId = extractCreatedSessionId(res);
    return createdId
      ? { attempted: true, ok: true, sessionId: createdId, raw: res }
      : { attempted: true, ok: false, error: extractCreateError(res) };
  }
  if (typeof connectionSvc?.rpc?.call === 'function') {
    const res = await connectionSvc.rpc.call('/api', 'session/create', { args: {} });
    const createdId = extractCreatedSessionId(res);
    return createdId
      ? { attempted: true, ok: true, sessionId: createdId, raw: res }
      : { attempted: true, ok: false, error: extractCreateError(res) };
  }
  return { attempted: false, ok: true, sessionId: '', raw: null };
}

async function pickDirectoryPath(uiWorkspaceSvc) {
  const picker = typeof uiWorkspaceSvc?.selectDirectory === 'function'
    ? () => uiWorkspaceSvc.selectDirectory()
    : (typeof uiWorkspaceSvc?.pickDirectory === 'function' ? () => uiWorkspaceSvc.pickDirectory() : null);
  if (!picker) return '';
  const chosenPath = await picker();
  return typeof chosenPath === 'string' && chosenPath.trim() ? chosenPath : '';
}

async function createAndOpenLocalWorkspace({ chosenPath, cloudStore, uiWorkspaceSvc, workspacesSvc }) {
  const invokeCreate = () => workspacesSvc.create({ path: chosenPath });
  const created = typeof cloudStore?.runWithCreateTarget === 'function'
    ? await cloudStore.runWithCreateTarget({ backend: 'local', mode: 'local', endpoint: 'workspace/create', path: chosenPath }, invokeCreate)
    : await invokeCreate();
  if (!created?.workspaceId || decodeCloudId(created.workspaceId)) {
    throw new Error('Failed to create local workspace');
  }
  if (typeof uiWorkspaceSvc?.openWorkspace === 'function') {
    let committed = false;
    await uiWorkspaceSvc.openWorkspace(created.workspaceId, (openedSessionId) => {
      if (openedSessionId) committed = true;
    });
    return { workspaceId: created.workspaceId, committed };
  }
  return { workspaceId: created.workspaceId, committed: true };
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
    const [presentHostName, setPresentHostName] = React.useState('');
    const [remoteMachines, setRemoteMachines] = React.useState(/** @type {Array<Record<string, any>>} */ ([]));
    const [remoteCurrentId, setRemoteCurrentId] = React.useState('');
    const [remoteStatus, setRemoteStatus] = React.useState(/** @type {Record<string, any> | null} */ (null));
    const [sshError, setSshError] = React.useState('');
    const hostProbeStarted = React.useRef(false);
    const selectionSeqRef = React.useRef(0);

    const sessionsSvc = typeof getSessions === 'function' ? getSessions() : null;
    const sessionsSnap = React.useSyncExternalStore(
      (listener) => (sessionsSvc?.list?.subscribe ? sessionsSvc.list.subscribe(listener) : noopSub()),
      () => sessionsSvc?.list?.getSnapshot?.() || null,
      () => null,
    );

    const isActiveConversation = variant === 'composer' && Boolean(sessionId);
    const canFetch = typeof fetch === 'function' && Boolean(getWindowRef());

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
      if (machinesRes.status === 'fulfilled' && machinesRes.value && Array.isArray(machinesRes.value.machines)) {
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

    if (!cloudStore.isAvailable() && !hasDesktopShell) return null;

    const localHostname = readDesktopHostname() || presentHostName || t('target.local');
    const activeSessionDecoded = sessionId ? decodeCloudId(sessionId) : null;
    const sessionMeta = sessionId ? sessionsSnap?.byId?.[sessionId] : undefined;
    const otherCloudDevices = isActiveConversation ? [] : getRoutableRemoteDevices(state);

    const heroEnv = isActiveConversation
      ? null
      : resolveHeroEnvironment({
        state,
        localHostname,
        otherCloudDevices,
        remoteMachines,
        remoteCurrentId,
        remoteStatus,
        t,
      });
    const convEnv = isActiveConversation
      ? resolveConversationEnvironment({
        sessionId,
        activeSessionDecoded,
        sessionMeta,
        state,
        localHostname,
        t,
      })
      : null;

    const activeTarget = heroEnv ? heroEnv.activeTarget : 'local';
    const sshConnectedId = heroEnv ? heroEnv.sshConnectedId : '';
    const activeSshMachine = heroEnv ? heroEnv.activeSshMachine : null;
    const selectedTopId = heroEnv ? heroEnv.selectedTopId : undefined;
    const triggerIcon = convEnv ? convEnv.triggerIcon : heroEnv.triggerIcon;
    const triggerLabel = convEnv ? convEnv.triggerLabel : heroEnv.triggerLabel;
    const triggerDotClass = convEnv ? convEnv.triggerDotClass : heroEnv.triggerDotClass;
    const envSubtitle = convEnv ? convEnv.envSubtitle : '';
    const displayTriggerLabel = triggerLabel;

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
      const sessionsSvc = getSessions?.();
      const uiWorkspaceSvc = getUiWorkspace?.();
      const workspacesSvc = getWorkspaces?.();
      const connectionSvc = getConnection?.();
      let outcome;
      try {
        outcome = await createBoundBlankSession({
          nextTarget, sessionsSvc, uiWorkspaceSvc, workspacesSvc, connectionSvc,
        });
      } catch (err) {
        outcome = {
          attempted: true,
          ok: false,
          error: err && typeof err === 'object' && typeof err.message === 'string' ? err.message : '',
        };
      }
      if (seq !== selectionSeqRef.current) return;
      if (!outcome.attempted) return;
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
      if (outcome.sessionId) {
        if (!actualMeta.hasStoreRecord) {
          cloudStore.recordSessionTarget(outcome.sessionId, nextTarget, {
            spaceId: actualMeta.spaceId || nextSpaceId,
            deviceId: actualMeta.deviceId || (nextTarget === 'cloud-local-target' ? nextDeviceId : ''),
          });
        }
        if (typeof openWithDraft === 'function') openWithDraft(outcome.sessionId);
        else uiWorkspaceSvc?.openSession?.(outcome.sessionId);
      }
    };

    const handleOpenFolder = async (event) => {
      event?.preventDefault?.();
      event?.stopPropagation?.();
      const seq = ++selectionSeqRef.current;
      setOpen(false);
      const uiWorkspaceSvc = getUiWorkspace?.();
      const workspacesSvc = getWorkspaces?.();
      const canDirectPick = Boolean(
        (typeof uiWorkspaceSvc?.selectDirectory === 'function' || typeof uiWorkspaceSvc?.pickDirectory === 'function')
        && typeof workspacesSvc?.create === 'function',
      );
      if (!canDirectPick) {
        openWorkspacePickerFlow(onOpenWorkspacePicker);
        return;
      }
      let chosenPath = '';
      try {
        chosenPath = await pickDirectoryPath(uiWorkspaceSvc);
      } catch (err) {
        if (seq === selectionSeqRef.current) {
          setSshError(err && typeof err === 'object' && typeof err.message === 'string' && err.message.trim()
            ? err.message.trim()
            : t('machine.switchFailed'));
        }
        return;
      }
      if (!chosenPath || seq !== selectionSeqRef.current) return;
      let opened;
      try {
        opened = await createAndOpenLocalWorkspace({ chosenPath, cloudStore, uiWorkspaceSvc, workspacesSvc });
      } catch (err) {
        if (seq === selectionSeqRef.current) {
          setSshError(err && typeof err === 'object' && typeof err.message === 'string' && err.message.trim()
            ? err.message.trim()
            : t('machine.switchFailed'));
        }
        return;
      }
      if (seq !== selectionSeqRef.current || !opened?.committed) return;
      const latestState = cloudStore.getSnapshot();
      if (latestState.signedIn && (latestState.executionTarget || 'local') !== 'local') {
        cloudStore.setExecutionTarget('local');
      }
      await clearActiveSsh(seq);
    };

    const activeSessionSpaceId = activeSessionDecoded?.spaceId || state.activeSpaceId || '';
    const sessionCwd = readSessionDirectory(sessionsSvc, sessionId);

    const buildHeroMenuItems = () => {
      const otherSubItems = [];
      for (const dev of otherCloudDevices) {
        const devId = String(dev.deviceId || dev.id || '');
        const devLabel = String(dev.name || dev.hostname || devId);
        const devSub = dev.model || [dev.platform, dev.arch].filter(Boolean).join(' · ') || 'Wisle Cloud';
        const presence = decodeDevicePresence(dev);
        const online = presence.online;
        const isSelected = activeTarget === 'cloud-local-target' && String(state.targetDeviceId || '') === devId;
        otherSubItems.push({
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
        });
      }

      for (const machine of remoteMachines) {
        if (!machine || !machine.id) continue;
        const mId = String(machine.id);
        const mTitle = String(machine.name || machine.host || mId);
        const portPart = machine.port && Number(machine.port) !== 22 ? `:${machine.port}` : '';
        const userHost = `${machine.username ? `${machine.username}@` : ''}${machine.host || ''}${portPart}`;
        const mSub = [userHost, machine.workspace].filter(Boolean).join(' · ') || t('machine.sshLabel');
        const isConnected = Boolean(remoteStatus?.connected && String(remoteStatus.machineId || '') === mId);
        const isSelected = Boolean(activeSshMachine && String(activeSshMachine.id) === mId);
        otherSubItems.push({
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
        });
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
      otherSubItems.push({
        id: 'manage-remote',
        label: t('machine.manageRemote'),
      });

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
                onClick: (e) => { void handleOpenFolder(e); },
                onKeyDown: (e) => {
                  if (e?.key === 'Enter' || e?.key === ' ') void handleOpenFolder(e);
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
    };

    const menuItems = isActiveConversation
      ? buildConversationMenuItems({
        state,
        activeSessionDecoded,
        activeSessionSpaceId,
        triggerLabel,
        envSubtitle,
        triggerDotClass,
        t,
      })
      : buildHeroMenuItems();

    const handleSelect = async (itemId) => {
      const seq = ++selectionSeqRef.current;
      const prevTarget = activeTarget;
      const prevDeviceId = String(state.targetDeviceId || '');
      setOpen(false);
      if (itemId === 'session:signin-to-cloud') {
        openSettingsSection('account');
        return;
      }
      if (itemId === 'session:handoff-to-local') {
        sessionController?.openHandoff({ mode: 'toLocal', sessionId, cwd: sessionCwd });
        return;
      }
      if (itemId === 'session:handoff-to-cloud') {
        sessionController?.openHandoff({ mode: 'toCloud', sessionId, cwd: sessionCwd });
        return;
      }
      if (itemId === 'session:bundle-export') {
        await sessionController?.runExportBundle({ sessionId, cwd: sessionCwd });
        return;
      }
      if (itemId === 'session:bundle-import') {
        await sessionController?.runImportBundle({ sessionId, cwd: sessionCwd });
        return;
      }
      if (itemId === 'session:bundle-panel') {
        sessionController?.openBundlePanel({ sessionId, cwd: sessionCwd });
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
        const machineId = itemId.slice('ssh:'.length);
        const snapshotCtx = (s) => {
          const target = s?.signedIn ? (s.executionTarget || 'local') : 'local';
          return `${s?.signedIn ? '1' : '0'}|${s?.serverOrigin || ''}|${s?.user?.id || ''}|${s?.activeSpaceId || ''}|${target}|${String(s?.targetDeviceId || '')}`;
        };
        const startCtx = snapshotCtx(state);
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
        if (seq !== selectionSeqRef.current || snapshotCtx(latestState) !== startCtx) return;
        const latestTarget = latestState.signedIn ? (latestState.executionTarget || 'local') : 'local';
        if (latestState.signedIn && latestTarget !== 'local') {
          cloudStore.setExecutionTarget('local');
        }
        openWorkspacePickerFlow(onOpenWorkspacePicker);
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
        title: displayTriggerLabel,
        onPointerDown: (e) => { e?.stopPropagation?.(); },
        onClick: () => setOpen((prev) => !prev),
      },
      triggerIcon,
      h('span', { className: 'dshc-machineName' }, displayTriggerLabel),
      h('span', { className: triggerDotClass, 'aria-hidden': 'true' }),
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

/**
 * Invoke `exportSessionToCloud` / `importSessionFromCloud` via `cloudStore` or direct desktop bridge.
 * @param {any} cloudStore
 * @param {'exportSessionToCloud' | 'importSessionFromCloud'} method
 * @param {Record<string, any>} payload
 */
async function invokeBundleBridge(cloudStore, method, payload) {
  try {
    if (typeof cloudStore?.[method] === 'function') {
      const res = await cloudStore[method](payload);
      if (res && typeof res === 'object') return res;
    }
    const bridgeFn = globalThis?.window?.shell?.cloud?.[method];
    if (typeof bridgeFn === 'function') {
      const raw = await bridgeFn(payload);
      return raw && typeof raw === 'object' ? raw : { ok: true };
    }
    return { ok: false, error: `${method} unavailable` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function buildImportPayload({ decoded, activeSpaceId, cloudSessionInput, bundleIdInput, workspaceInput, cwd }) {
  const trimmedSession = cloudSessionInput.trim();
  const explicitDecoded = trimmedSession ? decodeCloudId(trimmedSession) : null;
  const targetSpaceId = explicitDecoded?.spaceId || decoded?.spaceId || activeSpaceId;
  const targetCloudId = explicitDecoded?.rawId || trimmedSession || (decoded ? decoded.rawId : '');
  const trimmedBundleId = bundleIdInput.trim();
  if (!targetSpaceId || (!targetCloudId && !trimmedBundleId)) return null;
  const targetWorkspace = workspaceInput.trim() || (typeof cwd === 'string' ? cwd : '');
  return {
    targetCloudId,
    trimmedBundleId,
    payload: {
      spaceId: targetSpaceId,
      ...(targetCloudId ? { sessionId: targetCloudId, cloudSessionId: targetCloudId } : {}),
      ...(trimmedBundleId ? { bundleId: trimmedBundleId } : {}),
      ...(targetWorkspace ? { targetWorkspacePath: targetWorkspace } : {}),
    },
  };
}

/**
 * Derive human-readable bundle migration feedback from local action result or store state.
 * @param {{ localFeedback: { kind: 'ok' | 'error', text: string } | null, state: Record<string, any>, t: Function }} opts
 */
function resolveBundleFeedback({ localFeedback, state, t }) {
  if (localFeedback) return localFeedback;
  const last = state?.lastBundleMigration;
  if (!last || typeof last !== 'object') return null;
  if (last.ok === false) {
    return { kind: 'error', text: t('bundle.failed', { error: last.error || state.error || 'failed' }) };
  }
  if (last.direction === 'export') {
    const id = last.cloudSessionId || last.sessionId || last.bundleId || '-';
    return { kind: 'ok', text: t('bundle.exportSuccess', { id }) };
  }
  if (last.direction === 'import') {
    const id = last.localSessionId || last.sessionId || '-';
    return { kind: 'ok', text: t('bundle.importSuccess', { id }) };
  }
  return null;
}

/** @param {Record<string, any>} props */
function HandoffModal({
  modalMode,
  repoPath,
  setRepoPath,
  snapshotId,
  setSnapshotId,
  buildCmd,
  setBuildCmd,
  busy,
  onClose,
  onConfirm,
  t,
}) {
  return h(
    Modal,
    {
      open: modalMode !== null,
      onClose: () => { if (!busy) onClose(); },
      title: modalMode === 'toLocal' ? t('handoff.modalLocalTitle') : t('handoff.modalCloudTitle'),
      closeLabel: t('common.close'),
      footer: h(
        React.Fragment,
        null,
        h(
          Button,
          { variant: 'ghost', size: 'sm', disabled: busy, onClick: onClose },
          t('handoff.cancel'),
        ),
        h(
          Button,
          {
            variant: 'primary',
            size: 'sm',
            disabled: busy || !repoPath.trim(),
            loading: busy,
            onClick: () => onConfirm(),
          },
          t('handoff.confirm'),
        ),
      ),
    },
    h(
      'div',
      { className: 'dshc-form' },
      h(
        'div',
        { className: 'dshc-field' },
        h('div', { className: 'dshc-fieldLabel' }, t('handoff.targetRepo')),
        h(Input, {
          variant: 'form',
          value: repoPath,
          onChange: (e) => setRepoPath(e?.target ? e.target.value : String(e || '')),
          placeholder: t('handoff.targetRepoPlaceholder'),
          'aria-label': t('handoff.targetRepo'),
        }),
      ),
      modalMode === 'toLocal'
        ? h(
          'div',
          { className: 'dshc-field' },
          h('div', { className: 'dshc-fieldLabel' }, t('handoff.snapshotId')),
          h(Input, {
            variant: 'form',
            value: snapshotId,
            onChange: (e) => setSnapshotId(e?.target ? e.target.value : String(e || '')),
            placeholder: t('handoff.snapshotPlaceholder'),
            'aria-label': t('handoff.snapshotId'),
          }),
        )
        : null,
      modalMode === 'toLocal'
        ? h(
          'div',
          { className: 'dshc-field' },
          h('div', { className: 'dshc-fieldLabel' }, t('handoff.buildCommand')),
          h(Input, {
            variant: 'form',
            value: buildCmd,
            onChange: (e) => setBuildCmd(e?.target ? e.target.value : String(e || '')),
            placeholder: t('handoff.buildCommandPlaceholder'),
            'aria-label': t('handoff.buildCommand'),
          }),
        )
        : null,
    ),
  );
}

/** @param {Record<string, any>} props */
function BundleMigrationModal({
  open,
  busy,
  isCloudSession,
  activeSpaceId,
  cloudSessionInput,
  setCloudSessionInput,
  bundleIdInput,
  setBundleIdInput,
  workspaceInput,
  setWorkspaceInput,
  onClose,
  onExport,
  onImport,
  t,
}) {
  return h(
    Modal,
    {
      open,
      onClose: () => { if (!busy) onClose(); },
      title: t('bundle.modalTitle'),
      closeLabel: t('common.close'),
      footer: h(
        React.Fragment,
        null,
        h(
          Button,
          { variant: 'ghost', size: 'sm', disabled: busy, onClick: onClose },
          t('handoff.cancel'),
        ),
        !isCloudSession
          ? h(
            Button,
            {
              variant: 'primary',
              size: 'sm',
              'data-cloud-bundle-submit': 'export',
              disabled: busy || !activeSpaceId,
              loading: busy,
              onClick: () => onExport(),
            },
            t('bundle.confirmExport'),
          )
          : null,
        h(
          Button,
          {
            variant: isCloudSession ? 'primary' : 'ghost',
            size: 'sm',
            'data-cloud-bundle-submit': 'import',
            disabled: busy || !activeSpaceId || (!isCloudSession && !cloudSessionInput.trim() && !bundleIdInput.trim()),
            loading: busy,
            onClick: () => onImport(),
          },
          t('bundle.confirmImport'),
        ),
      ),
    },
    h(
      'div',
      { className: 'dshc-form', 'data-cloud-bundle-panel': 'true' },
      h('div', { className: 'dshc-caption' }, isCloudSession ? t('bundle.modalImportDesc') : t('bundle.modalExportDesc')),
      h(
        'div',
        { className: 'dshc-field' },
        h('div', { className: 'dshc-fieldLabel' }, t('bundle.cloudSessionId')),
        h(Input, {
          variant: 'form',
          value: cloudSessionInput,
          onChange: (e) => setCloudSessionInput(e?.target ? e.target.value : String(e || '')),
          placeholder: t('bundle.cloudSessionPlaceholder'),
          'aria-label': t('bundle.cloudSessionId'),
        }),
      ),
      h(
        'div',
        { className: 'dshc-field' },
        h('div', { className: 'dshc-fieldLabel' }, t('bundle.bundleId')),
        h(Input, {
          variant: 'form',
          value: bundleIdInput,
          onChange: (e) => setBundleIdInput(e?.target ? e.target.value : String(e || '')),
          placeholder: t('bundle.bundleIdPlaceholder'),
          'aria-label': t('bundle.bundleId'),
        }),
      ),
      h(
        'div',
        { className: 'dshc-field' },
        h('div', { className: 'dshc-fieldLabel' }, t('bundle.targetWorkspace')),
        h(Input, {
          variant: 'form',
          value: workspaceInput,
          onChange: (e) => setWorkspaceInput(e?.target ? e.target.value : String(e || '')),
          placeholder: t('bundle.targetWorkspacePlaceholder'),
          'aria-label': t('bundle.targetWorkspace'),
        }),
      ),
    ),
  );
}

/**
 * Shared controller coordinating `HandoffModal`, `BundleMigrationModal`, and `SafeToast`
 * between `session`/`sessionHeader` context menus and cloud session header menu.
 * @param {{ cloudStore: any, translate?: (key: string, vars?: Record<string, any>) => string }} deps
 */
export function createCloudSessionController({ cloudStore, translate }) {
  const tFn = typeof translate === 'function' ? translate : (k) => k;
  let seq = 0;
  let snapshot = {
    handoff: /** @type {{ mode: 'toLocal' | 'toCloud', sessionId: string, decoded: any, spaceId: string, repoPath: string, snapshotId: string, buildCmd: string } | null} */ (null),
    bundle: /** @type {{ sessionId: string, decoded: any, spaceId: string, cloudSessionInput: string, bundleIdInput: string, workspaceInput: string } | null} */ (null),
    busy: false,
    toast: /** @type {{ id: number, kind: 'ok' | 'error', text: string, source: 'bundle' | 'handoff' } | null} */ (null),
  };
  const listeners = new Set();

  const emit = () => {
    for (const listener of [...listeners]) {
      try { listener(); } catch { /* Listener isolation. */ }
    }
  };
  const setSnapshot = (patch) => {
    snapshot = typeof patch === 'function' ? patch(snapshot) : { ...snapshot, ...patch };
    emit();
  };

  const resolveSpaceId = (decoded) => decoded?.spaceId || cloudStore.getSnapshot()?.activeSpaceId || '';

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    openHandoff({ mode, sessionId, cwd }) {
      const decoded = decodeCloudId(sessionId);
      setSnapshot({
        handoff: {
          mode,
          sessionId,
          decoded,
          spaceId: resolveSpaceId(decoded),
          repoPath: typeof cwd === 'string' ? cwd : '',
          snapshotId: 'latest',
          buildCmd: '',
        },
        bundle: null,
      });
    },
    patchHandoff(patch) {
      setSnapshot((prev) => (prev.handoff ? { ...prev, handoff: { ...prev.handoff, ...patch } } : prev));
    },
    closeHandoff() {
      setSnapshot({ handoff: null });
    },
    openBundlePanel({ sessionId, cwd }) {
      const decoded = decodeCloudId(sessionId);
      setSnapshot({
        handoff: null,
        bundle: {
          sessionId,
          decoded,
          spaceId: resolveSpaceId(decoded),
          cloudSessionInput: decoded ? decoded.rawId : '',
          bundleIdInput: '',
          workspaceInput: typeof cwd === 'string' ? cwd : '',
        },
      });
    },
    patchBundle(patch) {
      setSnapshot((prev) => (prev.bundle ? { ...prev, bundle: { ...prev.bundle, ...patch } } : prev));
    },
    closeBundlePanel() {
      setSnapshot({ bundle: null });
    },
    dismissToast() {
      setSnapshot({ toast: null });
    },
    async submitHandoff() {
      const modal = snapshot.handoff;
      if (!modal) return;
      const trimmedPath = modal.repoPath.trim();
      const activeSpaceId = modal.spaceId || resolveSpaceId(modal.decoded);
      if (!trimmedPath || !activeSpaceId) return;
      setSnapshot({ busy: true });
      try {
        const res = modal.mode === 'toLocal'
          ? await cloudStore.handoffToLocal({
            spaceId: activeSpaceId,
            sessionId: modal.decoded ? modal.decoded.rawId : modal.sessionId,
            snapshotId: modal.snapshotId.trim() || 'latest',
            targetRepoPath: trimmedPath,
            ...(modal.buildCmd.trim() ? { runBuildCommand: modal.buildCmd.trim() } : {}),
          })
          : await cloudStore.handoffToCloud({
            spaceId: activeSpaceId,
            sessionId: modal.decoded ? modal.decoded.rawId : modal.sessionId,
            sourceRepoPath: trimmedPath,
          });
        if (res && res.ok === false) {
          setSnapshot({
            busy: false,
            toast: { id: ++seq, kind: 'error', text: res.error || tFn('handoff.success'), source: 'handoff' },
          });
          return;
        }
        setSnapshot({
          busy: false,
          handoff: null,
          toast: { id: ++seq, kind: 'ok', text: tFn('handoff.success'), source: 'handoff' },
        });
      } catch (err) {
        setSnapshot({
          busy: false,
          toast: { id: ++seq, kind: 'error', text: err instanceof Error ? err.message : String(err), source: 'handoff' },
        });
      }
    },
    async runExportBundle(opts = {}) {
      const modal = opts.sessionId ? null : snapshot.bundle;
      const sessionId = opts.sessionId ?? modal?.sessionId ?? '';
      const decoded = sessionId ? decodeCloudId(sessionId) : modal?.decoded;
      const activeSpaceId = resolveSpaceId(decoded) || modal?.spaceId || '';
      if (!activeSpaceId || !sessionId) return;
      const cwd = opts.cwd;
      const workspacePath = String(opts.workspacePath ?? modal?.workspaceInput ?? (typeof cwd === 'string' ? cwd : '')).trim();
      setSnapshot({ busy: true, toast: null });
      const res = await invokeBundleBridge(cloudStore, 'exportSessionToCloud', {
        localSessionId: sessionId,
        sessionId,
        spaceId: activeSpaceId,
        ...(workspacePath ? { workspacePath } : {}),
      });
      if (res.ok === false) {
        setSnapshot({
          busy: false,
          toast: { id: ++seq, kind: 'error', text: tFn('bundle.failed', { error: res.error || 'export failed' }), source: 'bundle' },
        });
        return;
      }
      const data = res.result && typeof res.result === 'object' ? res.result : res;
      const exportedId = data.cloudSessionId || data.sessionId || data.bundleId || activeSpaceId;
      setSnapshot({
        busy: false,
        bundle: null,
        toast: { id: ++seq, kind: 'ok', text: tFn('bundle.exportSuccess', { id: exportedId }), source: 'bundle' },
      });
    },
    async runImportBundle(opts = {}) {
      const modal = opts.sessionId ? null : snapshot.bundle;
      const sessionId = opts.sessionId ?? modal?.sessionId ?? '';
      const decoded = sessionId ? decodeCloudId(sessionId) : modal?.decoded;
      const activeSpaceId = resolveSpaceId(decoded) || modal?.spaceId || '';
      const cloudSessionInput = String(opts.cloudSessionInput ?? modal?.cloudSessionInput ?? (decoded ? decoded.rawId : ''));
      const bundleIdInput = String(opts.bundleIdInput ?? modal?.bundleIdInput ?? '');
      const workspaceInput = String(opts.workspaceInput ?? modal?.workspaceInput ?? '');
      const cwd = opts.cwd;
      const built = buildImportPayload({ decoded, activeSpaceId, cloudSessionInput, bundleIdInput, workspaceInput, cwd });
      if (!built) return;
      setSnapshot({ busy: true, toast: null });
      const res = await invokeBundleBridge(cloudStore, 'importSessionFromCloud', built.payload);
      if (res.ok === false) {
        setSnapshot({
          busy: false,
          toast: { id: ++seq, kind: 'error', text: tFn('bundle.failed', { error: res.error || 'import failed' }), source: 'bundle' },
        });
        return;
      }
      const data = res.result && typeof res.result === 'object' ? res.result : res;
      const localId = data.localSessionId || data.sessionId || built.targetCloudId || built.trimmedBundleId;
      setSnapshot({
        busy: false,
        bundle: null,
        toast: { id: ++seq, kind: 'ok', text: tFn('bundle.importSuccess', { id: localId }), source: 'bundle' },
      });
    },
  };
}

/**
 * Create `shell.overlay` host rendering cloud handoff modals and non-layout-shifting `SafeToast`.
 * @param {{ cloudStore: any, useCloudState: () => Record<string, any>, sessionController: ReturnType<typeof createCloudSessionController> }} deps
 */
export function createCloudSessionOverlayHost({ useCloudState, sessionController }) {
  /** @param {{ t: Function }} props */
  return function CloudSessionOverlayHost({ t }) {
    const cloudState = useCloudState();
    const ui = React.useSyncExternalStore(sessionController.subscribe, sessionController.getSnapshot, sessionController.getSnapshot);
    const translate = typeof t === 'function' ? t : (k) => k;
    const isBusy = Boolean(cloudState.busy || ui.busy);
    const activeSpaceId = ui.bundle?.spaceId || cloudState.activeSpaceId || '';
    const isCloudSession = Boolean(ui.bundle?.decoded);

    return h(
      React.Fragment,
      null,
      ui.toast
        ? h(SafeToast, {
          key: `cloud-session-toast:${ui.toast.id}`,
          text: ui.toast.text,
          tone: ui.toast.kind === 'error' ? 'error' : 'success',
          holdMs: ui.toast.kind === 'error' ? 5500 : 4000,
          onDone: () => sessionController.dismissToast(),
        })
        : null,
      h(HandoffModal, {
        modalMode: ui.handoff?.mode ?? null,
        repoPath: ui.handoff?.repoPath ?? '',
        setRepoPath: (v) => sessionController.patchHandoff({ repoPath: v }),
        snapshotId: ui.handoff?.snapshotId ?? 'latest',
        setSnapshotId: (v) => sessionController.patchHandoff({ snapshotId: v }),
        buildCmd: ui.handoff?.buildCmd ?? '',
        setBuildCmd: (v) => sessionController.patchHandoff({ buildCmd: v }),
        busy: isBusy,
        onClose: () => sessionController.closeHandoff(),
        onConfirm: () => sessionController.submitHandoff(),
        t: translate,
      }),
      h(BundleMigrationModal, {
        open: Boolean(ui.bundle),
        busy: isBusy,
        isCloudSession,
        activeSpaceId,
        cloudSessionInput: ui.bundle?.cloudSessionInput ?? '',
        setCloudSessionInput: (v) => sessionController.patchBundle({ cloudSessionInput: v }),
        bundleIdInput: ui.bundle?.bundleIdInput ?? '',
        setBundleIdInput: (v) => sessionController.patchBundle({ bundleIdInput: v }),
        workspaceInput: ui.bundle?.workspaceInput ?? '',
        setWorkspaceInput: (v) => sessionController.patchBundle({ workspaceInput: v }),
        onClose: () => sessionController.closeBundlePanel(),
        onExport: () => sessionController.runExportBundle(),
        onImport: () => sessionController.runImportBundle(),
        t: translate,
      }),
    );
  };
}

function readSessionDirectory(sessionsSvc, sessionId) {
  const byId = sessionsSvc?.list?.getSnapshot?.()?.byId;
  const row = sessionId ? byId?.[sessionId] : null;
  return String(row?.presentation?.workingDirectory || row?.cwd || '').trim();
}

/**
 * Build a `ctx.contextMenus.register(...)` entry for `session` / `sessionHeader`.
 * @param {{ target: 'session' | 'sessionHeader', cloudStore: any, controller: ReturnType<typeof createCloudSessionController>, getSessions?: () => any, observeLocale?: any, t: Function }} opts
 */
export function createCloudSessionMenuContribution({ target, cloudStore, controller, getSessions, observeLocale, t }) {
  return {
    id: 'dsh-cloud.session-actions',
    target,
    order: 520,
    observe: () => [
      cloudStore,
      ...(observeLocale && typeof observeLocale.subscribe === 'function' ? [observeLocale] : []),
    ],
    resolve: ({ sessionId }) => {
      const state = cloudStore.getSnapshot();
      if (!cloudStore.isAvailable() || !state.signedIn || !sessionId) return [];
      const decoded = decodeCloudId(sessionId);
      const activeSpaceId = decoded?.spaceId || state.activeSpaceId || '';
      const cwd = readSessionDirectory(typeof getSessions === 'function' ? getSessions() : null, sessionId);
      const children = decoded
        ? [
          {
            id: 'handoff-to-local',
            label: t('handoff.toLocalShort'),
            run: () => controller.openHandoff({ mode: 'toLocal', sessionId, cwd }),
          },
          {
            id: 'bundle-import',
            label: t('bundle.import'),
            disabled: !activeSpaceId,
            run: () => controller.runImportBundle({ sessionId, cwd }),
          },
          {
            id: 'bundle-panel',
            label: t('bundle.panelAction'),
            run: () => controller.openBundlePanel({ sessionId, cwd }),
          },
        ]
        : [
          {
            id: 'handoff-to-cloud',
            label: t('handoff.toCloud'),
            disabled: !activeSpaceId,
            run: () => controller.openHandoff({ mode: 'toCloud', sessionId, cwd }),
          },
          {
            id: 'bundle-export',
            label: t('bundle.export'),
            disabled: !activeSpaceId,
            run: () => controller.runExportBundle({ sessionId, cwd }),
          },
          {
            id: 'bundle-panel',
            label: t('bundle.panelAction'),
            run: () => controller.openBundlePanel({ sessionId, cwd }),
          },
        ];
      return [
        {
          id: 'cloud-group',
          label: t('contextMenu.cloudGroup'),
          icon: { key: 'dsh-cloud.cloud' },
          ...(target === 'sessionHeader' ? { separatorBefore: true } : {}),
          children,
        },
      ];
    },
  };
}

/**
 * Create `conversation.session.header.actions` cloud control:
 * - Local sessions return `null` (zero header chrome clutter; actions live in context menus).
 * - Cloud sessions render a single 28px ghost `Menu` trigger with handoff/migration actions.
 * @param {{ cloudStore: any, useCloudState: () => Record<string, any>, sessionController?: ReturnType<typeof createCloudSessionController> }} deps
 */
export function createSessionHandoffActions({ cloudStore, useCloudState, sessionController }) {
  /** @param {{ sessionId?: string, useSessions?: Function, t: Function }} props */
  return function CloudSessionHeaderActions({ sessionId, useSessions, t }) {
    const state = useCloudState();
    const sessionMeta = typeof useSessions === 'function'
      ? useSessions((s) => (sessionId ? s?.byId?.[sessionId] : undefined))
      : undefined;
    const cwd = sessionMeta?.presentation?.workingDirectory || sessionMeta?.cwd;
    const localHostRef = React.useRef(null);
    if (!sessionController && !localHostRef.current) {
      const localController = createCloudSessionController({ cloudStore, translate: t });
      localHostRef.current = {
        controller: localController,
        OverlayHost: createCloudSessionOverlayHost({ useCloudState, sessionController: localController }),
      };
    }
    const controller = sessionController || localHostRef.current.controller;
    const LocalOverlayHost = sessionController ? null : localHostRef.current.OverlayHost;
    const uiSnap = React.useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
    const [menuOpen, setMenuOpen] = React.useState(false);

    if (!cloudStore.isAvailable() || !state.signedIn || !sessionId) return null;

    const decoded = decodeCloudId(sessionId);
    if (!decoded) return null;

    const activeSpaceId = decoded.spaceId || state.activeSpaceId || '';
    const isBusy = Boolean(state.busy || uiSnap?.busy);
    const kind = resolveSessionBadgeKind(sessionId, state, sessionMeta);
    const isLocalRunner = kind === 'cloud-local';
    const triggerLabel = isLocalRunner ? t('badge.cloudLocalTitle') : t('badge.cloudSandboxTitle');
    const ariaLabel = isLocalRunner ? t('handoff.menuAriaLocal') : t('handoff.menuAriaSandbox');

    const menuItems = [
      { id: 'handoff-to-local', label: t('handoff.toLocalShort'), disabled: isBusy },
      { id: 'bundle-import', label: t('bundle.import'), disabled: isBusy || !activeSpaceId },
      { type: 'separator', id: 'cloud-header-sep' },
      { id: 'bundle-panel', label: t('bundle.panelAction'), disabled: isBusy },
    ];

    const handleSelect = (itemId) => {
      setMenuOpen(false);
      if (itemId === 'handoff-to-local') {
        controller.openHandoff({ mode: 'toLocal', sessionId, cwd });
        return undefined;
      }
      if (itemId === 'bundle-import') {
        return controller.runImportBundle({ sessionId, cwd });
      }
      if (itemId === 'bundle-panel') {
        controller.openBundlePanel({ sessionId, cwd });
      }
      return undefined;
    };

    const trigger = h(
      'button',
      {
        type: 'button',
        className: 'dshc-headerMenuTrigger',
        'data-cloud-header-menu': 'true',
        'aria-haspopup': 'menu',
        'aria-expanded': menuOpen,
        'aria-label': ariaLabel,
        title: triggerLabel,
        disabled: isBusy,
        onPointerDown: (e) => { e?.stopPropagation?.(); },
        onClick: () => setMenuOpen((prev) => !prev),
      },
      h(CloudOutlineIcon, { size: 14 }),
      h('span', { className: 'dshc-headerMenuLabel' }, triggerLabel),
      h(ChevronDownIcon),
    );

    return h(
      'div',
      { className: 'dshc-headerActions' },
      h(Menu, {
        open: menuOpen,
        side: 'bottom',
        align: 'start',
        portal: true,
        autoFocus: true,
        anchor: trigger,
        items: menuItems,
        onSelect: handleSelect,
        onClose: () => setMenuOpen(false),
      }),
      LocalOverlayHost ? h(LocalOverlayHost, { t }) : null,
    );
  };
}
