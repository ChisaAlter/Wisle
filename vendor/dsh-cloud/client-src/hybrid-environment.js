/**
 * Environment resolution, session-target rebinding, SSH selection,
 * and local workspace creation helpers for `HeroTargetSelector`.
 */

import * as React from 'react';
export { React };
import {
  CloudOutlineIcon,
  LaptopIcon,
  ServerIcon,
} from './HybridIcons.js';
import muxPkg from '../../../src/shared/cloud-multiplexer/index.js';
import { targetUnavailable } from './execution-location.js';
import { isDeviceOnline } from '../../../src/shared/cloud-multiplexer/device-status.js';

const { decodeCloudId, parsePeerVirtualId } = muxPkg;
const h = React.createElement;

function firstTruthyString(values) {
  for (const val of values) {
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

function collectStateDevices(state) {
  return [
    ...(Array.isArray(state?.serverDevices) ? state.serverDevices : []),
    ...(Array.isArray(state?.devices) ? state.devices : []),
    ...(Array.isArray(state?.localDevices) ? state.localDevices : []),
  ];
}

/** @param {string | undefined | null} id */
function formatDeviceShortSuffix(id) {
  const clean = String(id || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
  return clean.length >= 4 ? clean.slice(-4) : clean;
}

/** @param {unknown} rawPlatform */
export function formatDevicePlatformLabel(rawPlatform) {
  const val = typeof rawPlatform === 'string' ? rawPlatform.trim() : '';
  if (!val) return '';
  const low = val.toLowerCase();
  if (low === 'darwin' || low === 'macos' || low === 'mac') return 'macOS';
  if (low === 'win32' || low === 'windows' || low === 'win') return 'Windows';
  if (low === 'linux') return 'Linux';
  if (low === 'android') return 'Android';
  if (low === 'ios') return 'iOS';
  return val;
}

/**
 * Append a 4-char ID suffix (e.g. `MacBook Pro · a3f9`) when two or more distinct devices
 * in the same account share an identical display name.
 * @param {string} rawName
 * @param {string} id
 * @param {any[]} [devices]
 * @returns {string}
 */
export function formatDisambiguatedDeviceName(rawName, id, devices = []) {
  const base = String(rawName || '').trim();
  const selfId = String(id || '').trim();
  if (!base) return selfId;
  const targetNorm = base.toLowerCase();
  const seenKeys = new Set();
  const list = Array.isArray(devices) ? devices : [];
  for (const dev of list) {
    if (!dev || typeof dev !== 'object') continue;
    const label = firstTruthyString([dev.alias, dev.name, dev.hostname]);
    if (!label || label.toLowerCase() !== targetNorm) continue;
    const key = firstTruthyString([dev.machineId, dev.deviceId, dev.id]) || label;
    seenKeys.add(key);
  }
  if (selfId) {
    const matchedSelf = list.some((dev) => dev && (
      String(dev.machineId || '').trim() === selfId
      || String(dev.deviceId || '').trim() === selfId
      || String(dev.id || '').trim() === selfId
    ));
    if (!matchedSelf) seenKeys.add(selfId);
  }
  if (seenKeys.size < 2) return base;
  const suffix = formatDeviceShortSuffix(selfId);
  return suffix ? `${base} · ${suffix}` : base;
}

/** @param {any[]} devices @param {string} originMachineId @param {string} originDeviceId */
function findPeerDeviceInList(devices, originMachineId, originDeviceId) {
  for (const dev of devices) {
    if (!dev || typeof dev !== 'object') continue;
    const devMachine = String(dev.machineId || '').trim();
    const devId = String(dev.deviceId || dev.id || '').trim();
    if (originMachineId && devMachine === originMachineId) return dev;
    if (originDeviceId && devId === originDeviceId) return dev;
  }
  return null;
}

/** @param {any} matched @param {any} meta @param {string} originMachineId @param {string} originDeviceId @param {string} fallback */
function peerDeviceFields(matched, meta, originMachineId, originDeviceId, fallback) {
  const m = matched && typeof matched === 'object' ? matched : {};
  const src = meta && typeof meta === 'object' ? meta : {};
  return {
    rawName: firstTruthyString([m.alias, m.name, m.hostname, src.originHostName, originDeviceId, originMachineId, fallback]),
    disambigId: firstTruthyString([originMachineId, m.machineId, originDeviceId, m.deviceId, m.id]),
    platform: formatDevicePlatformLabel(firstTruthyString([src.originPlatform, m.platform, m.os])),
  };
}

/**
 * Resolve live-peer display name (with duplicate-name 4-char suffix disambiguation),
 * platform label, and online presence from provenance metadata + account devices list.
 * @param {{ entityId?: string, meta?: Record<string, any> | null, state?: Record<string, any> | null, fallback?: string }} input
 */
export function resolveLivePeerDisplayInfo({ entityId = '', meta = null, state = null, fallback = '' }) {
  const parsedPeer = entityId ? parsePeerVirtualId(entityId) : null;
  const src = meta && typeof meta === 'object' ? meta : {};
  const originMachineId = firstTruthyString([src.originMachineId, parsedPeer ? parsedPeer.machineId : '']);
  const originDeviceId = firstTruthyString([src.originDeviceId, src.targetDeviceId, src.executionTarget?.deviceId]);
  const devices = collectStateDevices(state || {});
  const matched = findPeerDeviceInList(devices, originMachineId, originDeviceId);
  const { rawName, disambigId, platform } = peerDeviceFields(matched, src, originMachineId, originDeviceId, fallback);
  const displayName = formatDisambiguatedDeviceName(rawName, disambigId, devices) || fallback;
  const online = matched
    ? isDeviceOnline(matched)
    : Boolean(state?.signedIn && devices.length === 0);
  return { displayName, rawName, platform, online, originMachineId, originDeviceId, matchedDevice: matched };
}

function resolveCloudLocalConversationEnv({ sessionId, sessionMeta, state, localHostname, t }) {
  const targetDeviceId = firstTruthyString([
    sessionMeta?.targetDeviceId,
    sessionMeta?.executionTarget?.deviceId,
    state.sessionTargetMeta?.[sessionId]?.deviceId,
  ]);
  const deviceLists = collectStateDevices(state);
  const matchedDevices = targetDeviceId
    ? deviceLists.filter((dev) => dev && String(dev.deviceId || dev.id || '').trim() === targetDeviceId)
    : [];
  const currentDeviceId = String(state.deviceState?.deviceId || '').trim();
  const isCurrentPc = Boolean(
    targetDeviceId
    && ((currentDeviceId && targetDeviceId === currentDeviceId) || matchedDevices.some((dev) => dev.isCurrent || dev.current)),
  );
  if (isCurrentPc) {
    return {
      triggerIcon: h(LaptopIcon, { size: 16 }),
      triggerLabel: localHostname,
      triggerDotClass: state.tunnelConnected ? 'dshc-machineDot dshc-machineDotOnline' : 'dshc-machineDot',
      envSubtitle: t('sessionEnv.cloudLocalSubtitle'),
      locationHint: state.tunnelConnected ? '' : t('machine.offline'),
    };
  }
  const matchedOther = matchedDevices[0] || null;
  if (matchedOther) {
    const fallbackName = matchedDevices.map((d) => d.name || d.hostname).find((v) => typeof v === 'string' && v.trim());
    const resolvedName = firstTruthyString([
      matchedOther.name,
      matchedOther.hostname,
      fallbackName,
      matchedOther.deviceId,
      matchedOther.id,
      targetDeviceId,
    ]);
    const online = isDeviceOnline(matchedOther);
    return {
      triggerIcon: h(ServerIcon, { size: 16 }),
      triggerLabel: resolvedName,
      triggerDotClass: online ? 'dshc-machineDot dshc-machineDotOnline' : 'dshc-machineDot',
      envSubtitle: t('sessionEnv.deviceSubtitle'),
      locationHint: online ? '' : t('machine.offline'),
    };
  }
  return {
    triggerIcon: h(ServerIcon, { size: 16 }),
    triggerLabel: targetDeviceId || t('sessionEnv.unknownDevice'),
    triggerDotClass: 'dshc-machineDot',
    envSubtitle: t('sessionEnv.deviceSubtitle'),
    locationHint: t('machine.removed'),
  };
}

function resolveActiveSshMachine(remoteMachines, remoteCurrentId, remoteStatus) {
  if (!remoteStatus?.connected) return null;
  const sshConnectedId = String(remoteStatus.machineId || remoteCurrentId || '');
  const list = Array.isArray(remoteMachines) ? remoteMachines : [];
  const matched = list.find((m) => String(m?.id || '') === sshConnectedId);
  if (matched) return matched;
  return remoteStatus.host ? { id: sshConnectedId || 'ssh', name: remoteStatus.host, host: remoteStatus.host } : null;
}

const MIRROR_CACHE_LIMIT = 256;
const MIRROR_CACHE_TTL_MS = 60_000;
/** @type {Map<string, Promise<string>>} */
const pendingMirrors = new Map();
/** @type {Map<string, { host: string, expiresAt: number }>} */
const resolvedMirrors = new Map();

/** @param {string | undefined} cwd */
function isMirrorWorkspacePath(cwd) {
  return typeof cwd === 'string' && cwd.replaceAll('\\', '/').includes('/remote-workspaces/');
}

/** @param {string} cwd */
function readCachedMirrorHost(cwd) {
  const entry = resolvedMirrors.get(cwd);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    resolvedMirrors.delete(cwd);
    return undefined;
  }
  resolvedMirrors.delete(cwd);
  resolvedMirrors.set(cwd, entry);
  return entry.host;
}

/** @param {string} cwd @param {string} host */
function writeCachedMirrorHost(cwd, host) {
  resolvedMirrors.delete(cwd);
  resolvedMirrors.set(cwd, { host, expiresAt: Date.now() + MIRROR_CACHE_TTL_MS });
  if (resolvedMirrors.size > MIRROR_CACHE_LIMIT) {
    const oldest = resolvedMirrors.keys().next().value;
    if (oldest !== undefined) resolvedMirrors.delete(oldest);
  }
}

/**
 * The tab, sidebar and composer share one cached lookup per mirror. A session
 * with a local or missing cwd must not follow the machine selected for the next chat.
 * @param {string | undefined} cwd
 */
export function useSessionSshHost(cwd) {
  const mirrorPath = isMirrorWorkspacePath(cwd);
  const cached = mirrorPath && cwd ? readCachedMirrorHost(cwd) : undefined;
  const [resolved, setResolved] = React.useState(() => ({
    cwd: cached !== undefined && cwd ? cwd : '',
    host: cached ?? '',
  }));
  React.useEffect(() => {
    if (!mirrorPath || !cwd || typeof fetch !== 'function') return;
    const hit = readCachedMirrorHost(cwd);
    if (hit !== undefined) {
      setResolved((/** @type {{ cwd: string, host: string }} */ prev) => (prev.cwd === cwd && prev.host === hit ? prev : { cwd, host: hit }));
      return;
    }
    let active = true;
    let query = pendingMirrors.get(cwd);
    if (!query) {
      query = fetch('/api/dsh-remote/resolve-mirror?local=' + encodeURIComponent(cwd))
        .then(async (response) => {
          if (!response.ok) return '';
          const data = await response.json();
          const host = data?.mode === 'remote' && typeof data.host === 'string' ? data.host : '';
          writeCachedMirrorHost(cwd, host);
          return host;
        })
        .catch(() => '')
        .finally(() => pendingMirrors.delete(cwd));
      pendingMirrors.set(cwd, query);
    }
    void query.then((host) => { if (active) setResolved({ cwd, host }); });
    return () => { active = false; };
  }, [cwd, mirrorPath]);
  if (!mirrorPath || !cwd) return '';
  if (cached !== undefined) return cached;
  return cwd === resolved.cwd ? resolved.host : '';
}

/**
 * Derive trigger icon, label, dot status, and Capy header subtitle strictly from `sessionId`.
 * Never reads global `state.executionTarget` so active conversations show their real host.
 * @param {{ sessionId?: string, activeSessionDecoded: object | null, badgeKind: string | null, sessionMeta?: Record<string, any>, state: Record<string, any>, localHostname: string, sshHost: string, t: Function }} input
 */
export function resolveConversationEnvironment({
  sessionId,
  activeSessionDecoded,
  badgeKind,
  sessionMeta,
  state,
  localHostname,
  sshHost,
  t,
}) {
  if (!activeSessionDecoded) {
    if (sshHost) {
      return {
        triggerIcon: h(ServerIcon, { size: 16 }),
        triggerLabel: sshHost,
        triggerDotClass: 'dshc-machineDot dshc-machineDotOnline',
        envSubtitle: t('sessionEnv.sshSubtitle'),
        locationHint: '',
      };
    }
    return {
      triggerIcon: h(LaptopIcon, { size: 16 }),
      triggerLabel: localHostname,
      triggerDotClass: 'dshc-machineDot dshc-machineDotOnline',
      envSubtitle: t('sessionEnv.localSubtitle'),
      locationHint: '',
    };
  }
  if (badgeKind === 'cloud-unconfirmed') {
    return {
      triggerIcon: h(CloudOutlineIcon, { size: 16 }), triggerLabel: t('badge.unconfirmed'),
      triggerDotClass: 'dshc-machineDot', envSubtitle: t('sessionEnv.unknownDevice'),
      locationHint: t('machine.needsReview'),
    };
  }
  if (badgeKind === 'cloud-live-peer') {
    const peer = resolveLivePeerDisplayInfo({
      entityId: sessionId,
      meta: sessionMeta,
      state,
      fallback: t('cloudShare.unknownPeerDevice'),
    });
    return {
      triggerIcon: h(ServerIcon, { size: 16 }),
      triggerLabel: peer.displayName,
      triggerDotClass: peer.online ? 'dshc-machineDot dshc-machineDotOnline' : 'dshc-machineDot',
      envSubtitle: t('sessionEnv.livePeerSubtitle', { device: peer.displayName }),
      locationHint: peer.online ? '' : t('machine.offline'),
    };
  }
  if (badgeKind === 'cloud-sandbox') {
    return {
      triggerIcon: h(CloudOutlineIcon, { size: 16 }),
      triggerLabel: t('machine.cloud'),
      triggerDotClass: 'dshc-machineDot dshc-machineDotCloud',
      envSubtitle: t('sessionEnv.cloudSandboxSubtitle'),
      locationHint: '',
    };
  }
  return resolveCloudLocalConversationEnv({ sessionId, sessionMeta, state, localHostname, t });
}

function findActiveSshMachine(activeTarget, remoteMachines, sshConnectedId, remoteStatus) {
  if (activeTarget !== 'local' || !remoteStatus?.connected) return null;
  const matched = remoteMachines.find((m) => String(m?.id || '') === sshConnectedId);
  return matched || resolveActiveSshMachine(remoteMachines, sshConnectedId, remoteStatus);
}

/** @param {string} id */
function locationHintKey(id) {
  if (id === 'cloud-sandbox') return 'machine.cloudFiles';
  if (id === 'local') return 'machine.thisPc';
  return id.startsWith('ssh:') ? 'machine.sshFiles' : 'machine.pairedFiles';
}

/** @param {any[]} devices @param {string} target @param {string} deviceId */
function findPairedTarget(devices, target, deviceId) {
  if (target !== 'cloud-local-target' || !deviceId) return null;
  return devices.find(dev => String(dev.deviceId || dev.id || '') === String(deviceId));
}

/**
 * Derive trigger icon, label, dot status, and selected menu ID for Hero / blank draft target selector.
 */
export function resolveHeroEnvironment({ state, localHostname, otherCloudDevices, remoteMachines, remoteCurrentId, remoteStatus, t }) {
  const rawTarget = state.signedIn ? state.executionTarget : 'local';
  const targetDeviceId = String(state.targetDeviceId || '').trim();
  const activeTarget = rawTarget === 'cloud-local-target' && !targetDeviceId ? 'local' : rawTarget;
  const selectedCloudDev = findPairedTarget(otherCloudDevices, activeTarget, targetDeviceId);
  const sshConnectedId = remoteStatus?.connected ? String(remoteStatus.machineId || remoteCurrentId || '') : '';
  const activeSshMachine = findActiveSshMachine(activeTarget, remoteMachines, sshConnectedId, remoteStatus);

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
    const devId = selectedCloudDev.deviceId || selectedCloudDev.id;
    triggerIcon = h(ServerIcon, { size: 16 });
    triggerLabel = String(selectedCloudDev.name || selectedCloudDev.hostname || devId);
    triggerDotClass = online ? 'dshc-machineDot dshc-machineDotOnline' : 'dshc-machineDot';
    selectedTopId = `cloud-dev:${devId}`;
  } else if (activeTarget === 'cloud-local-target') {
    triggerIcon = h(ServerIcon, { size: 16 });
    triggerLabel = targetDeviceId;
    triggerDotClass = 'dshc-machineDot';
    selectedTopId = `cloud-dev:${targetDeviceId}`;
  } else if (activeSshMachine) {
    triggerIcon = h(ServerIcon, { size: 16 });
    triggerLabel = String(activeSshMachine.name || activeSshMachine.host);
    triggerDotClass = 'dshc-machineDot dshc-machineDotOnline';
    selectedTopId = `ssh:${activeSshMachine.id}`;
  }

  const reason = targetUnavailable(state, activeTarget, activeTarget === 'cloud-local-target' ? targetDeviceId : '');
  return {
    locationHint: t(reason || locationHintKey(selectedTopId)),
    activeTarget,
    sshConnectedId,
    activeSshMachine,
    triggerIcon,
    triggerLabel,
    triggerDotClass,
    selectedTopId,
  };
}

/** @param {{ state: Record<string, any>, switching: boolean, confirming?: boolean, t: Function }} opts */
function buildLocalSwitchEntry({ state, switching, confirming = false, t }) {
  if (!state.signedIn) {
    return {
      id: 'session:signin-to-cloud',
      icon: h(CloudOutlineIcon, { size: 16 }),
      label: h(
        'span',
        { className: 'dshc-menuRow' },
        h('span', { className: 'dshc-menuRowTitle' }, t('sessionEnv.signInMoveToCloud')),
        h('span', { className: 'dshc-menuMeta' }, t('machine.signedOut')),
      ),
    };
  }
  const unavailableReason = targetUnavailable(state, 'cloud-sandbox', '');
  const titleText = t(
    confirming
      ? 'sessionEnv.confirmingSwitch'
      : (switching ? 'sessionEnv.switchingToCloud' : 'sessionEnv.moveToCloudAction'),
  );
  return {
    id: 'session:transfer-to-cloud',
    disabled: Boolean(switching || confirming || unavailableReason),
    icon: h(CloudOutlineIcon, { size: 16 }),
    label: unavailableReason
      ? h(
        'span',
        { className: 'dshc-menuRow' },
        h('span', { className: 'dshc-menuRowTitle' }, titleText),
        h('span', { className: 'dshc-menuMeta' }, t(unavailableReason)),
      )
      : titleText,
  };
}

/** @param {{ switching: boolean, confirming?: boolean, t: Function }} opts */
function buildCloudToLocalSwitchEntry({ switching, confirming = false, t }) {
  const labelText = t(
    confirming
      ? 'sessionEnv.confirmingSwitch'
      : (switching ? 'sessionEnv.switchingToLocal' : 'sessionEnv.moveToLocalAction'),
  );
  return {
    id: 'session:transfer-to-local',
    disabled: Boolean(switching || confirming),
    icon: h(LaptopIcon, { size: 16 }),
    label: labelText,
  };
}

/**
 * Build Capy-style environment header + unified bidirectional switch menu items for an active conversation.
 */
export function buildConversationMenuItems({
  state,
  activeSessionDecoded,
  switching = false,
  confirming = false,
  triggerLabel,
  envSubtitle,
  locationHint = '',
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
        locationHint ? h('span', { className: 'dshc-locationHint' }, locationHint) : null,
      ),
      h('span', { className: triggerDotClass, 'aria-hidden': 'true' }),
    ),
  };
  const sepEntry = { type: 'separator', id: 'session-env-sep' };
  const transferEntry = activeSessionDecoded
    ? (state.signedIn
      ? buildCloudToLocalSwitchEntry({ switching, confirming, t })
      : buildLocalSwitchEntry({ state, switching, confirming, t }))
    : buildLocalSwitchEntry({ state, switching, confirming, t });
  return [headerEntry, sepEntry, transferEntry];
}

export function getWindowRef() {
  return globalThis?.window || (typeof globalThis?.shell !== 'undefined' ? globalThis : null);
}

export function getDesktopShell() {
  return getWindowRef()?.shell || globalThis?.shell || null;
}

export function readDesktopHostname() {
  const host = getDesktopShell()?.hostname;
  return typeof host === 'string' && host.trim() ? host.trim() : '';
}

export function readSessionDirectory(sessionsSvc, sessionId) {
  const byId = sessionsSvc?.list?.getSnapshot?.()?.byId;
  const row = sessionId ? byId?.[sessionId] : null;
  return String(row?.presentation?.workingDirectory || row?.cwd || '').trim();
}

export function openWorkspacePickerFlow(onOpenWorkspacePicker) {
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

export function openSettingsSection(sectionId) {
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

export async function requestSshSelection(machineId, fallbackError) {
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

export function pickExpectedSpaceId(state) {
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
  if (mode === 'local' || mode === 'cloud-unconfirmed') return mode;
  return '';
}

function resolveSessionMetaSource(raw, sessionsSvc, createdId) {
  const resObj = raw && typeof raw === 'object' ? (raw.value && typeof raw.value === 'object' ? raw.value : raw) : null;
  const listed = createdId ? (sessionsSvc?.list?.getSnapshot?.()?.byId?.[createdId] || null) : null;
  return { resObj, listed };
}

function firstDefined(values) {
  for (const val of values) {
    if (val !== undefined && val !== null) return val;
  }
  return undefined;
}

function collectMetaModeAndSpace(resObj, storeMeta, listed, inStoreMode, parsed) {
  const rawMode = firstDefined([
    resObj?.targetMode,
    resObj?.executionTarget?.kind,
    listed?.targetMode,
    storeMeta?.mode,
    inStoreMode,
  ]);
  const execKind = firstDefined([resObj?.executionTarget?.kind, listed?.executionTarget?.kind]);
  const mode = normalizeSessionMode(rawMode, execKind);
  const spaceId = firstTruthyString([resObj?.spaceId, storeMeta?.spaceId, listed?.spaceId, parsed?.spaceId]);
  return { mode, spaceId };
}

function collectMetaDeviceId(resObj, storeMeta, listed) {
  return firstTruthyString([
    resObj?.targetDeviceId,
    resObj?.executionTarget?.deviceId,
    resObj?.deviceId,
    listed?.targetDeviceId,
    listed?.executionTarget?.deviceId,
    storeMeta?.deviceId,
  ]);
}

export function extractActualSessionMeta(createdId, raw, cloudState, sessionsSvc) {
  const { resObj, listed } = resolveSessionMetaSource(raw, sessionsSvc, createdId);
  const storeMeta = createdId ? (cloudState?.sessionTargetMeta?.[createdId] || null) : null;
  const inStoreMode = createdId ? String(cloudState?.sessionTargets?.[createdId] || '') : '';
  const parsed = createdId ? decodeCloudId(createdId) : null;
  const { mode, spaceId } = collectMetaModeAndSpace(resObj, storeMeta, listed, inStoreMode, parsed);
  const deviceId = collectMetaDeviceId(resObj, storeMeta, listed);
  const pending = parsed && (!mode || (mode === 'cloud-local-target' && !deviceId));
  return { mode: pending ? 'cloud-unconfirmed' : mode, spaceId, deviceId, hasStoreRecord: Boolean(inStoreMode) };
}

function needsCloudSessionRebind({ nextTarget, nextDeviceId, nextSpaceId, prevDeviceId, sessionId, parsed, state }) {
  if (!sessionId || !parsed) return true;
  if (nextSpaceId && parsed.spaceId !== nextSpaceId) return true;
  if (nextTarget === 'cloud-sandbox') {
    return state?.sessionTargets?.[sessionId] !== 'cloud-sandbox' || Boolean(state?.sessionTargetMeta?.[sessionId]?.deviceId);
  }
  const knownDeviceId = state?.sessionTargetMeta?.[sessionId]?.deviceId || prevDeviceId;
  return state?.sessionTargets?.[sessionId] !== 'cloud-local-target' || nextDeviceId !== knownDeviceId;
}

export function needsTargetSessionRebind({ nextTarget, nextDeviceId, nextSpaceId, prevTarget, prevDeviceId, sessionId, state }) {
  const parsed = sessionId ? decodeCloudId(sessionId) : null;
  if (nextTarget === 'cloud-sandbox' || nextTarget === 'cloud-local-target') {
    return needsCloudSessionRebind({ nextTarget, nextDeviceId, nextSpaceId, prevDeviceId, sessionId, parsed, state });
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

function matchesCloudLocalTarget({ nextDeviceId, actualMeta }) {
  if (actualMeta.mode && actualMeta.mode !== 'cloud-local-target') return false;
  if (!actualMeta.deviceId || (nextDeviceId && actualMeta.deviceId !== nextDeviceId)) return false;
  return true;
}

export function matchesTargetSession({ nextTarget, nextSpaceId, nextDeviceId, createdId, actualMeta }) {
  if (!createdId) return nextTarget === 'local';
  const parsedCloud = decodeCloudId(createdId);
  if (nextTarget === 'local') {
    return !parsedCloud && (!actualMeta.mode || actualMeta.mode === 'local');
  }
  if (!parsedCloud) return false;
  if (nextSpaceId && (parsedCloud.spaceId !== nextSpaceId || (actualMeta.spaceId && actualMeta.spaceId !== nextSpaceId))) {
    return false;
  }
  if (actualMeta.mode === 'cloud-unconfirmed') return true;
  if (nextTarget === 'cloud-sandbox') {
    return (!actualMeta.mode || actualMeta.mode === 'cloud-sandbox') && !actualMeta.deviceId;
  }
  if (nextTarget === 'cloud-local-target') {
    return matchesCloudLocalTarget({ nextDeviceId, actualMeta });
  }
  return false;
}

export async function createBoundBlankSession({ nextTarget, sessionsSvc, uiWorkspaceSvc, workspacesSvc, connectionSvc }) {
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

export async function pickDirectoryPath(uiWorkspaceSvc) {
  const picker = typeof uiWorkspaceSvc?.selectDirectory === 'function'
    ? () => uiWorkspaceSvc.selectDirectory()
    : (typeof uiWorkspaceSvc?.pickDirectory === 'function' ? () => uiWorkspaceSvc.pickDirectory() : null);
  if (!picker) return '';
  const chosenPath = await picker();
  return typeof chosenPath === 'string' && chosenPath.trim() ? chosenPath : '';
}
