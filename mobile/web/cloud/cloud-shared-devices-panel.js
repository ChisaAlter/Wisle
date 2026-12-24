/**
 * Same-account online shared devices discovery & rendering helpers for Mobile Web.
 * Consumes both `/api/v1/devices` (connect screen before WS open) and live
 * `devices.updated` WS push frames (while connected), presenting online shared PCs
 * (`cloudShareEnabled && online`) without requiring QR pairing.
 */

import { fetchCloudDevices, fetchWithCloudAuth } from './cloud-client.js';
import { sharedDevicesCacheKey } from './cloud-session-state.js';
import { infoTipNode } from '../ui/info-tip.js';
import {
  extractOnlineSharedDevices,
  resolveAccountHubSpaceId,
} from '../host/peer-provenance.js';

/**
 * @typedef {import('./cloud-store.js').CloudSessionState} CloudSessionState
 * @typedef {import('../host/peer-provenance.js').CloudSharedDevice} CloudSharedDevice
 * @typedef {{
 *   key: string,
 *   seq: number,
 *   loading: boolean,
 *   loaded: boolean,
 *   devices: any[],
 *   error: string,
 * }} SharedDevicesUiState
 */

/** @returns {SharedDevicesUiState} */
export function createSharedDevicesUiState() {
  return { key: '', seq: 0, loading: false, loaded: false, devices: [], error: '' };
}

/** @param {any} data */
function extractRawDevicesList(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.devices)) return data.devices;
  if (Array.isArray(data?.items)) return data.items;
  return [];
}

/** @param {SharedDevicesUiState} uiState @param {string} key @param {boolean} force */
function prepareSharedDevicesFetch(uiState, key, force) {
  if (!force && uiState.key === key && (uiState.loaded || uiState.loading)) return 0;
  if (uiState.key !== key) Object.assign(uiState, { devices: [], loaded: false, error: '' });
  const seq = (Number(uiState.seq) || 0) + 1;
  Object.assign(uiState, { seq, key, loading: true, error: '' });
  return seq;
}

/** @param {unknown} error */
function sharedDevicesErrorText(error) {
  const status = error && typeof error === 'object' ? Number(/** @type {any} */ (error).status || 0) : 0;
  return status === 404 || status === 501 ? '' : '在线设备列表暂不可用，请稍后重试。';
}

/**
 * Fetch same-account devices via REST (`GET /api/v1/devices`) for the Connect dock.
 * @param {{
 *   uiState: SharedDevicesUiState,
 *   session: CloudSessionState,
 *   force?: boolean,
 *   storage?: Storage | null,
 *   fetchImpl?: typeof fetch,
 *   getLiveSession?: () => CloudSessionState | null,
 *   onDone?: () => void,
 * }} params
 */
export async function loadCloudSharedDevicesState({
  uiState,
  session,
  force = false,
  storage = globalThis.localStorage,
  fetchImpl,
  getLiveSession,
  onDone,
}) {
  if (!uiState || !session?.accessToken) return;
  const key = sharedDevicesCacheKey(session);
  const seq = prepareSharedDevicesFetch(uiState, key, force);
  if (!seq) return;
  const isCurrent = () => uiState.seq === seq && uiState.key === key;
  const hubSpaceId = resolveAccountHubSpaceId(session);
  try {
    const data = await fetchWithCloudAuth({
      session, storage, fetchImpl, getLiveSession,
      run: (token) => fetchCloudDevices(session.serverOrigin, token, {
        spaceId: hubSpaceId, scope: 'all', includeRevoked: false, fetchImpl,
      }),
    });
    if (!isCurrent()) return;
    uiState.devices = extractRawDevicesList(data);
    uiState.loaded = true;
  } catch (error) {
    if (!isCurrent()) return;
    uiState.loaded = true;
    uiState.error = sharedDevicesErrorText(error);
  } finally {
    if (isCurrent()) {
      uiState.loading = false;
      onDone?.();
    }
  }
}

/**
 * Render one online shared PC button row inside the Connect screen Cloud card.
 * @param {CloudSharedDevice} device
 * @param {{ busy: boolean, onConnect: () => void }} opts
 */
function buildSharedDeviceRow(device, { busy, onConnect }) {
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'cloud-shared-device-row';
  row.disabled = busy;
  row.dataset.sharedMachineId = device.machineId || device.deviceId;

  const dot = document.createElement('span');
  dot.className = 'cloud-shared-dot';
  dot.setAttribute('aria-hidden', 'true');

  const main = document.createElement('span');
  main.className = 'cloud-shared-main';
  const name = document.createElement('b');
  name.className = 'cloud-shared-name';
  name.textContent = device.displayName;
  const meta = document.createElement('span');
  meta.className = 'cloud-shared-meta';
  meta.textContent = [device.platformLabel, '在线共享中'].filter(Boolean).join(' · ');
  main.append(name, meta);

  const tag = document.createElement('span');
  tag.className = 'source-badge';
  tag.textContent = '免扫码进入';

  row.setAttribute('aria-label', `${device.displayName} · ${meta.textContent} · 进入账号云端空间`);
  row.append(dot, main, tag);
  row.addEventListener('click', onConnect);
  return row;
}

/**
 * Render the «同账号在线共享设备» block under the signed-in Wisle Cloud card.
 * @param {{
 *   devices: any[],
 *   loading?: boolean,
 *   error?: string,
 *   busy?: boolean,
 *   onConnectHub: () => void,
 * }} params
 * @returns {HTMLElement}
 */
export function renderOnlineSharedDevicesBlock({
  devices,
  loading = false,
  error = '',
  busy = false,
  onConnectHub,
}) {
  const online = extractOnlineSharedDevices(devices);
  const block = document.createElement('div');
  block.className = 'cloud-shared-devices';
  block.dataset.cloudSharedDevices = 'true';

  const head = document.createElement('div');
  head.className = 'cloud-shared-head';
  const title = document.createElement('span');
  title.className = 'cloud-shared-title';
  title.textContent = '同账号在线共享设备';
  const count = document.createElement('span');
  count.className = 'cloud-shared-count';
  count.textContent = loading && !online.length ? '同步中…' : `${online.length} 台在线`;
  head.append(title, count);
  block.append(head);

  if (online.length > 0) {
    const list = document.createElement('div');
    list.className = 'cloud-shared-list';
    for (const dev of online) {
      list.append(buildSharedDeviceRow(dev, { busy, onConnect: onConnectHub }));
    }
    block.append(list);
    return block;
  }

  const hint = document.createElement('p');
  hint.className = 'cloud-info';
  hint.textContent = error
    || (loading
      ? '正在查询同账号在线共享电脑…'
      : '暂无在线电脑。在桌面端「设置 → 账号」开启云端共享即可访问。');
  block.append(hint);
  return block;
}

/**
 * Render «同账号在线共享设备» inside Settings -> 连接详情 / 云端空间.
 * @param {{
 *   options: HTMLElement,
 *   ui: {
 *     sectionNode: (title: string | null, desc: string | Node | null, ...children: Node[]) => HTMLElement,
 *     groupNode: (...rows: Node[]) => HTMLElement,
 *     hairRow: (label: string, hint: string, control: Node) => HTMLElement,
 *     valueNode: (text: string) => HTMLElement,
 *     descNode: (text: string, cls?: string) => HTMLElement,
 *   },
 *   devices: any[],
 * }} params
 */
export function renderSettingsSharedDevicesSection({ options, ui, devices }) {
  const online = extractOnlineSharedDevices(devices);
  const { sectionNode, groupNode, hairRow, valueNode, descNode } = ui;
  if (!online.length) {
    options.append(sectionNode(
      '同账号在线共享设备',
      null,
      descNode('暂无在线的共享电脑。请在桌面端开启「云端共享」。', 'row-desc'),
    ));
    return;
  }
  const rows = online.map((dev) => {
    const status = valueNode('在线共享中');
    status.dataset.tone = 'ok';
    return hairRow(dev.displayName, dev.platformLabel || '桌面端', status);
  });
  options.append(sectionNode(
    `同账号在线共享设备（${online.length} 台在线）`,
    infoTipNode('在线共享设备', '已通过当前 Wisle 账号自动互通。\n• 桌面端开启「云端共享」并保持在线时，可免扫码直接访问对应电脑的会话、文件夹与大肥鱼。\n• 电脑离线后会自动从此列表隐藏。'),
    groupNode(...rows),
  ));
}
