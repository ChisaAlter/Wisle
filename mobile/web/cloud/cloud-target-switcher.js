/**
 * Unified Target & Multi-Origin Server Switcher for Mobile Web.
 * Combines Paired Computers, Official Cloud Spaces, and Linked / Self-Hosted Servers
 * with live status indicators, multi-origin credential preservation, and inline reconnect.
 */

import { originIconNode } from '../app/nodes.js';
import {
  OFFICIAL_CLOUD_URL,
  loadAllCloudSessions,
  normalizeServerUrl,
} from './cloud-store.js';
import { loadCachedLinkedServers } from './cloud-linked-servers.js';

/**
 * @typedef {'local' | 'primary-cloud' | 'other-cloud'} TargetVisualKind
 * @typedef {'online' | 'cloud' | 'external' | 'warn' | 'error' | 'idle'} TargetDotStatus
 * @typedef {{
 *   id: string,
 *   kind: TargetVisualKind,
 *   label: string,
 *   group: string,
 *   subtitle: string,
 *   active: boolean,
 *   status: TargetDotStatus,
 *   needsReconnect: boolean,
 *   hasSavedSession: boolean,
 *   serverId?: string,
 *   serverOrigin?: string,
 *   spaceId?: string,
 *   oidcProviderId?: string,
 * }} UnifiedTargetItem
 */

/** @param {string} rawOrigin */
function safeOrigin(rawOrigin) {
  try {
    return normalizeServerUrl(rawOrigin);
  } catch {
    return String(rawOrigin || '').trim();
  }
}

/** @param {string} origin */
function hostLabel(origin) {
  return String(origin || '').replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
}

/**
 * @param {TargetVisualKind} kind
 * @param {boolean} active
 * @param {boolean} offline
 * @param {boolean} loading
 * @param {boolean} hasSavedSession
 * @returns {TargetDotStatus}
 */
function resolveDotStatus(kind, active, offline, loading, hasSavedSession) {
  if (active && offline) return 'error';
  if (active && loading) return 'warn';
  if (active) return kind === 'local' ? 'online' : (kind === 'primary-cloud' ? 'cloud' : 'external');
  if (!hasSavedSession) return 'idle';
  return kind === 'local' ? 'online' : (kind === 'primary-cloud' ? 'cloud' : 'external');
}

/**
 * @param {Array<{ serverId: string, computerName: string, relayEndpoint?: string }>} computers
 * @param {{ activeTransport: string, activeServerId: string, offline: boolean, loading: boolean }} ctx
 * @returns {UnifiedTargetItem[]}
 */
function buildComputerTargetItems(computers, { activeTransport, activeServerId, offline, loading }) {
  /** @type {UnifiedTargetItem[]} */
  const out = [];
  for (const pc of computers) {
    if (!pc?.serverId) continue;
    const isActive = activeTransport === 'chisacode' && activeServerId === pc.serverId;
    const subtitle = isActive && offline
      ? '已断开'
      : (pc.relayEndpoint ? `已配对电脑 · ${pc.relayEndpoint}` : '已配对电脑');
    out.push({
      id: `pc:${pc.serverId}`,
      kind: 'local',
      label: pc.computerName || '已配对电脑',
      group: '已配对电脑',
      subtitle,
      active: isActive,
      status: resolveDotStatus('local', isActive, offline, loading, true),
      needsReconnect: isActive && offline,
      hasSavedSession: true,
      serverId: pc.serverId,
    });
  }
  return out;
}

/**
 * @param {import('./cloud-store.js').CloudSessionState | null} officialSession
 * @param {{ activeTransport: string, activeOriginNorm: string, activeSpaceId: string, offline: boolean, loading: boolean }} ctx
 * @returns {UnifiedTargetItem[]}
 */
function buildOfficialCloudTargetItems(officialSession, { activeTransport, activeOriginNorm, activeSpaceId, offline, loading }) {
  if (!officialSession) return [];
  const spaces = officialSession.spaces.length
    ? officialSession.spaces
    : [{ id: officialSession.activeSpaceId || 'default', name: officialSession.serverDisplayName || 'Wisle 云端' }];
  const sessionOrigin = safeOrigin(officialSession.serverOrigin);
  return spaces.map((sp) => {
    const spaceMatch = activeSpaceId ? activeSpaceId === sp.id : officialSession.activeSpaceId === sp.id;
    const isActive = activeTransport === 'cloud' && activeOriginNorm === sessionOrigin && spaceMatch;
    return {
      id: `cloud:${officialSession.serverOrigin}:${sp.id}`,
      kind: 'primary-cloud',
      label: sp.name || sp.id,
      group: 'Wisle 云端',
      subtitle: isActive && offline ? 'Wisle 云端 · 已断开' : 'Wisle 云端',
      active: isActive,
      status: resolveDotStatus('primary-cloud', isActive, offline, loading, true),
      needsReconnect: isActive && offline,
      hasSavedSession: true,
      serverOrigin: officialSession.serverOrigin,
      spaceId: sp.id,
    };
  });
}

/**
 * @param {import('./cloud-store.js').CloudSessionState} sess
 * @param {string} normOrigin
 * @param {import('./cloud-linked-servers.js').CloudLinkedServer | undefined} meta
 * @param {{ activeTransport: string, activeOriginNorm: string, offline: boolean, loading: boolean }} ctx
 * @returns {UnifiedTargetItem}
 */
function buildSavedExternalItem(sess, normOrigin, meta, { activeTransport, activeOriginNorm, offline, loading }) {
  const isActive = activeTransport === 'cloud' && activeOriginNorm === normOrigin;
  const host = hostLabel(normOrigin);
  return {
    id: `ext:${normOrigin}`,
    kind: 'other-cloud',
    label: meta?.name || sess.serverDisplayName || host,
    group: '关联自建服务器',
    subtitle: isActive && offline ? `${host} · 已断开` : `${host} · 已登录`,
    active: isActive,
    status: resolveDotStatus('other-cloud', isActive, offline, loading, true),
    needsReconnect: isActive && offline,
    hasSavedSession: true,
    serverOrigin: normOrigin,
    spaceId: sess.activeSpaceId || '',
    oidcProviderId: meta?.oidcProviderId || 'wisle',
  };
}

/**
 * @param {import('./cloud-store.js').CloudSessionState[]} savedSessions
 * @param {import('./cloud-linked-servers.js').CloudLinkedServer[]} linkedServers
 * @param {{ activeTransport: string, activeOriginNorm: string, offline: boolean, loading: boolean }} ctx
 * @returns {UnifiedTargetItem[]}
 */
function buildExternalServerTargetItems(savedSessions, linkedServers, ctx) {
  /** @type {UnifiedTargetItem[]} */
  const out = [];
  const seenOrigins = new Set();
  const linkedMetaByOrigin = new Map(linkedServers.map((srv) => [safeOrigin(srv.serverOrigin), srv]));

  for (const sess of savedSessions) {
    const normOrigin = safeOrigin(sess.serverOrigin);
    if (!normOrigin || normOrigin === OFFICIAL_CLOUD_URL || sess.serverMode === 'official' || seenOrigins.has(normOrigin)) continue;
    seenOrigins.add(normOrigin);
    out.push(buildSavedExternalItem(sess, normOrigin, linkedMetaByOrigin.get(normOrigin), ctx));
  }

  for (const srv of linkedServers) {
    const normOrigin = safeOrigin(srv.serverOrigin);
    if (!normOrigin || seenOrigins.has(normOrigin)) continue;
    seenOrigins.add(normOrigin);
    out.push({
      id: `ext:${normOrigin}`,
      kind: 'other-cloud',
      label: srv.name || hostLabel(normOrigin),
      group: '关联自建服务器',
      subtitle: `${hostLabel(normOrigin)} · 未登录`,
      active: false,
      status: 'idle',
      needsReconnect: false,
      hasSavedSession: false,
      serverOrigin: normOrigin,
      oidcProviderId: srv.oidcProviderId || 'wisle',
    });
  }

  return out;
}

/**
 * Build the unified Target/Server switcher list from paired computers,
 * saved multi-origin cloud sessions, and cached linked self-hosted servers.
 * @param {{
 *   computers?: Array<{ serverId: string, computerName: string, relayEndpoint?: string }>,
 *   storage?: Storage | null,
 *   activeTransport?: string,
 *   activeServerId?: string,
 *   activeCloudOrigin?: string,
 *   activeSpaceId?: string,
 *   offline?: boolean,
 *   loading?: boolean,
 * }} params
 * @returns {UnifiedTargetItem[]}
 */
export function buildUnifiedTargetItems({
  computers = [],
  storage = globalThis.localStorage,
  activeTransport = '',
  activeServerId = '',
  activeCloudOrigin = '',
  activeSpaceId = '',
  offline = false,
  loading = false,
} = {}) {
  const savedSessions = loadAllCloudSessions(storage, { bootstrapWebSession: false });
  const savedByOrigin = new Map(savedSessions.map((s) => [safeOrigin(s.serverOrigin), s]));
  const activeOriginNorm = safeOrigin(activeCloudOrigin);
  const officialSession = savedByOrigin.get(OFFICIAL_CLOUD_URL)
    || savedSessions.find((s) => s.serverMode === 'official')
    || null;
  const cachedLinked = loadCachedLinkedServers(storage);

  return [
    ...buildComputerTargetItems(computers, { activeTransport, activeServerId, offline, loading }),
    ...buildOfficialCloudTargetItems(officialSession, { activeTransport, activeOriginNorm, activeSpaceId, offline, loading }),
    ...buildExternalServerTargetItems(savedSessions, cachedLinked.servers, { activeTransport, activeOriginNorm, offline, loading }),
  ];
}

/** @param {TargetVisualKind} kind */
function glyphForKind(kind) {
  if (kind === 'primary-cloud') return 'cloud';
  if (kind === 'other-cloud') return 'globe';
  return 'laptop';
}

/**
 * Render the unified Target/Server Switcher list (Paired Computers + Official Cloud Spaces + Linked Servers)
 * with live status dot, >= 44px touch rows, and inline reconnect action.
 * @param {{
 *   items: UnifiedTargetItem[],
 *   busy?: boolean,
 *   onSelect: (item: UnifiedTargetItem) => void,
 *   onReconnect?: (item: UnifiedTargetItem) => void,
 * }} params
 * @returns {HTMLElement}
 */
export function renderUnifiedTargetSwitcher({ items, busy = false, onSelect, onReconnect }) {
  const list = document.createElement('div');
  list.className = 'target-switcher-list';
  list.setAttribute('role', 'list');
  list.setAttribute('data-unified-target-switcher', 'true');

  for (const item of items) {
    const rowWrap = document.createElement('div');
    rowWrap.className = `target-switcher-item${item.active ? ' is-active' : ''}`;
    rowWrap.setAttribute('role', 'listitem');
    rowWrap.dataset.targetKind = item.kind;
    rowWrap.dataset.targetId = item.id;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'target-switcher-row';
    btn.disabled = busy;
    btn.setAttribute('aria-current', item.active ? 'true' : 'false');

    const iconWrap = document.createElement('span');
    iconWrap.className = `target-switcher-icon target-switcher-icon--${item.kind}`;
    iconWrap.setAttribute('aria-hidden', 'true');
    iconWrap.append(originIconNode(glyphForKind(item.kind), 16));

    const body = document.createElement('span');
    body.className = 'target-switcher-body';
    const title = document.createElement('span');
    title.className = 'target-switcher-title';
    title.textContent = item.label;
    const sub = document.createElement('span');
    sub.className = 'target-switcher-sub';
    sub.textContent = item.subtitle;
    body.append(title, sub);

    const trailing = document.createElement('span');
    trailing.className = 'target-switcher-trailing';
    const dot = document.createElement('span');
    dot.className = `status-dot status-dot--${item.status}`;
    dot.setAttribute('aria-hidden', 'true');
    trailing.append(dot);

    btn.append(iconWrap, body, trailing);
    btn.addEventListener('click', () => onSelect(item));
    rowWrap.append(btn);

    if (item.needsReconnect && typeof onReconnect === 'function') {
      const reconnectBtn = document.createElement('button');
      reconnectBtn.type = 'button';
      reconnectBtn.className = 'target-switcher-reconnect';
      reconnectBtn.disabled = busy;
      reconnectBtn.textContent = '重连';
      reconnectBtn.setAttribute('aria-label', `重连 ${item.label}`);
      reconnectBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        onReconnect(item);
      });
      rowWrap.append(reconnectBtn);
    }

    list.append(rowWrap);
  }

  return list;
}

/**
 * Append a multi-origin saved-server switcher block into the connect dock card
 * when 2+ origins have saved sessions, switching origins without overwriting credentials.
 * @param {{
 *   card: HTMLElement,
 *   activeOrigin: string,
 *   activeSpaceId: string,
 *   busy?: boolean,
 *   storage?: Storage | null,
 *   onActivateOrigin: (item: UnifiedTargetItem) => void,
 * }} params
 */
export function appendSavedOriginsSwitcher({
  card,
  activeOrigin,
  activeSpaceId,
  busy = false,
  storage = globalThis.localStorage,
  onActivateOrigin,
}) {
  const allSaved = loadAllCloudSessions(storage, { bootstrapWebSession: false });
  if (allSaved.length <= 1) return;
  const heading = document.createElement('div');
  heading.className = 'cloud-meta';
  heading.textContent = '已登录的服务器（不覆盖凭据）';
  const items = buildUnifiedTargetItems({
    storage,
    activeTransport: 'cloud',
    activeCloudOrigin: activeOrigin,
    activeSpaceId,
  });
  card.append(heading, renderUnifiedTargetSwitcher({ items, busy, onSelect: onActivateOrigin }));
}
