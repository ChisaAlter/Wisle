import {
  formatCustomIceServersText,
  loadCustomIceServers,
  loadSecrets,
  parseCustomIceServersText,
  saveCustomIceServers,
  savedComputerRows,
} from '../chisacode/session.js';
import { h } from '../ui/dom.js';
import { renderSettingsSharedDevicesSection } from '../cloud/cloud-shared-devices-panel.js';
import { buildUnifiedTargetItems, renderUnifiedTargetSwitcher } from '../cloud/cloud-target-switcher.js';
import { setActiveCloudSpace, switchActiveCloudOrigin } from '../cloud/cloud-store.js';
import {
  getCloudConnectionSummary,
  renderCloudAdvancedPane,
  renderCloudBillingPane,
  renderCloudSpacesPane,
  resetCloudAccountCache,
} from './cloud-connect.js?v=20261201-wisle-cloud';
import { composerOffline, connectionLabel, operationError, setToast } from './chrome.js?v=20261117-app-split';
import { options, state } from './context.js?v=20261117-app-split';
import { descNode, ghostButton, groupNode, hairRow, infoTipNode, noticeNode, primaryButton, sectionNode, valueNode } from './nodes.js?v=20261117-app-split';

export { getCloudConnectionSummary, renderCloudBillingPane, renderCloudSpacesPane };

/** @type {Record<string, Element[]>} */
const SUB_PANE_ICONS = {
  '云端空间': [h('path', { d: 'M6.5 15.5h7.8a3.2 3.2 0 0 0 .5-6.4A4.6 4.6 0 0 0 6 8.2a3.3 3.3 0 0 0 .5 7.3Z' })],
  '账号与账单': [h('rect', { x: '3', y: '5', width: '14', height: '10', rx: '2' }), h('path', { d: 'M12.5 10h4.5M14.2 10h.01' })],
  '高级网络与迁移': [h('rect', { x: '7.5', y: '3', width: '5', height: '4', rx: '1' }), h('rect', { x: '3', y: '13', width: '5', height: '4', rx: '1' }), h('rect', { x: '12', y: '13', width: '5', height: '4', rx: '1' }), h('path', { d: 'M10 7v3M5.5 13v-2a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1v2' })],
};

/** @param {string} pane */
function subPaneIcon(pane) {
  const children = SUB_PANE_ICONS[pane] || SUB_PANE_ICONS['高级网络与迁移'];
  return h('svg', { width: '18', height: '18', viewBox: '0 0 20 20', fill: 'none', 'aria-hidden': 'true' },
    h('g', { stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' },
      ...children.map((/** @type {Element} */ child) => child.cloneNode(true))));
}

/**
 * @param {string} pane
 * @param {string} desc
 * @param {() => void} onClick
 */
function drillRow(pane, desc, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'link-row';
  button.append(subPaneIcon(pane));
  const main = document.createElement('span');
  main.className = 'link-main';
  const title = document.createElement('span');
  title.className = 'link-title';
  title.textContent = pane;
  const sub = document.createElement('span');
  sub.className = 'link-desc';
  sub.textContent = desc;
  main.append(title, sub);
  const chev = document.createElement('span');
  chev.className = 'chev';
  chev.textContent = '›';
  button.append(main, chev);
  button.addEventListener('click', onClick);
  return button;
}

/**
 * @param {{
 *   onLogout: () => void,
 *   onRefresh?: () => void,
 *   onOpenSubPane?: (pane: string) => void,
 *   onLogoutCloudAccount?: () => void,
 *   onConnectCloud?: (spaceId?: string) => void | Promise<void>,
 *   onConnectSaved?: (serverId: string) => void | Promise<void>,
 *   onSwitchCloudSpace?: (spaceId: string) => void | Promise<void>,
 *   onReconnect?: () => void | Promise<void>,
 * }} handlers
 */
export function renderConnectionDetailsPane({
  onLogout,
  onRefresh,
  onOpenSubPane,
  onLogoutCloudAccount,
  onConnectCloud,
  onConnectSaved,
  onSwitchCloudSpace,
  onReconnect,
}) {
  const offline = composerOffline();
  const hostVal = valueNode(state.hostName);
  hostVal.dataset.emphasis = 'strong';
  const statusVal = valueNode(offline ? (state.connLabel || '连接已断开') : '已连接');
  if (!offline) statusVal.dataset.tone = 'ok';

  options.append(sectionNode(
    null,
    null,
    groupNode(
      hairRow(state.transport === 'cloud' ? '云端服务' : '已连接电脑', '', hostVal),
      hairRow('通道', '', valueNode(connectionLabel())),
      hairRow('状态', '', statusVal),
    ),
  ));

  const computers = savedComputerRows(loadSecrets());
  const switcherItems = buildUnifiedTargetItems({
    computers,
    storage: globalThis.localStorage,
    activeTransport: state.transport,
    activeServerId: state.chisacode?.serverId || '',
    activeCloudOrigin: state.cloud?.serverOrigin || '',
    activeSpaceId: state.cloud?.spaceId || '',
    offline,
    loading: state.connPhase === 'reconnecting',
  });
  if (switcherItems.length > 0 && (onConnectCloud || onConnectSaved || onReconnect)) {
    options.append(sectionNode(
      '切换运行环境',
      null,
      renderUnifiedTargetSwitcher({
        items: switcherItems,
        onSelect: (item) => {
          if (item.active) {
            if (item.needsReconnect) void onReconnect?.();
            return;
          }
          if (item.kind === 'local' && item.serverId) {
            void onConnectSaved?.(item.serverId);
            return;
          }
          if (item.serverOrigin && item.hasSavedSession) {
            if (state.transport === 'cloud' && state.cloud?.serverOrigin === item.serverOrigin && item.spaceId && onSwitchCloudSpace) {
              void onSwitchCloudSpace(item.spaceId);
              return;
            }
            const activated = switchActiveCloudOrigin(item.serverOrigin, globalThis.localStorage);
            if (activated) {
              resetCloudAccountCache();
              if (item.spaceId) setActiveCloudSpace(item.spaceId, globalThis.localStorage);
              void onConnectCloud?.(item.spaceId || activated.activeSpaceId);
            }
            return;
          }
          onOpenSubPane?.('高级网络与迁移');
        },
        onReconnect: () => { void onReconnect?.(); },
      }),
    ));
  }

  if (state.transport === 'cloud') {
    const { spaceLabel, balanceText, onlineSharedCount, devices } = getCloudConnectionSummary(state, onRefresh);
    const sharedHint = onlineSharedCount > 0 ? `${onlineSharedCount} 台设备在线共享` : '';
    const spaceDesc = [spaceLabel || '空间与算力', sharedHint].filter(Boolean).join(' · ');
    const billingDesc = balanceText ? `余额 ${balanceText}` : '余额 · 配额 · 兑换码';
    renderSettingsSharedDevicesSection({
      options,
      ui: { sectionNode, groupNode, hairRow, valueNode, descNode },
      devices,
    });
    options.append(sectionNode(
      '管理与设置',
      null,
      groupNode(
        drillRow('云端空间', spaceDesc, () => onOpenSubPane?.('云端空间')),
        drillRow('账号与账单', billingDesc, () => onOpenSubPane?.('账号与账单')),
        drillRow('高级网络与迁移', '会话备份 · 自建服务器', () => onOpenSubPane?.('高级网络与迁移')),
      ),
    ));

    const actions = document.createElement('div');
    actions.className = 'set-actions';
    const disconnectBtn = ghostButton('断开连接（保留登录）', () => onLogout());
    const logoutBtn = document.createElement('button');
    logoutBtn.type = 'button';
    logoutBtn.className = 'danger-btn';
    logoutBtn.textContent = '退出 Wisle 账号';
    logoutBtn.addEventListener('click', () => {
      resetCloudAccountCache();
      onLogoutCloudAccount?.();
    });
    actions.append(disconnectBtn, logoutBtn);
    options.append(sectionNode(
      null,
      null,
      actions,
      descNode('退出仅清除当前设备登录，不影响云端会话。', 'row-desc conn-actions-note'),
    ));
    return;
  }

  if (state.transport === 'chisacode') {
    options.append(sectionNode(
      '管理与设置',
      null,
      groupNode(
        drillRow('高级网络与迁移', '自定义中继', () => onOpenSubPane?.('高级网络与迁移')),
      ),
    ));
  }

  const danger = document.createElement('button');
  danger.type = 'button';
  danger.className = 'danger-btn';
  danger.textContent = '断开此电脑';
  danger.addEventListener('click', () => onLogout());
  options.append(sectionNode(null, '仅清除当前设备凭据与草稿，不影响桌面端会话。', danger));
}

/**
 * Render Settings -> 高级网络与迁移 full-screen task pane.
 * @param {{ onDisconnect?: () => void, onConnectOrigin?: (spaceId?: string) => void | Promise<void>, onRefresh?: () => void, onSessionImported?: (result: Record<string, any>) => Promise<void> | void, onConfirm?: (opts: { title: string, lead: string, label: string, run: () => void | Promise<void> }) => void }} handlers
 */
export function renderAdvancedNetworkPane({ onDisconnect, onConnectOrigin, onRefresh, onSessionImported, onConfirm }) {
  if (state.transport === 'cloud') {
    renderCloudAdvancedPane({ options, state, onDisconnect, onConnectOrigin, onRefresh, onSessionImported, onConfirm });
    return;
  }
  if (state.transport === 'chisacode') {
    renderCustomRelayServersSection(onRefresh);
    return;
  }
  options.append(noticeNode('当前连接无需额外网络配置'));
}

/**
 * @param {(() => void) | undefined} onRefresh
 */
export function renderCustomRelayServersSection(onRefresh) {
  const wrap = document.createElement('div');
  wrap.className = 'ice-servers-editor';
  wrap.style.cssText = 'padding: 12px 14px; display: flex; flex-direction: column; gap: 8px;';

  const textarea = document.createElement('textarea');
  textarea.rows = 3;
  textarea.placeholder = '每行填写一条自定义直连或中继服务器地址\n需要账号密码时用 | 分隔：地址 | 用户名 | 密码';
  textarea.value = formatCustomIceServersText(loadCustomIceServers());
  textarea.setAttribute('aria-label', '自定义网络中继服务器');
  textarea.style.cssText = 'width: 100%; box-sizing: border-box; resize: vertical; font: inherit; font-size: 13px; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border, rgba(127,127,127,0.25)); background: transparent; color: inherit;';

  const actions = document.createElement('div');
  actions.style.cssText = 'display: flex; gap: 8px; justify-content: flex-end;';

  const resetBtn = ghostButton('恢复默认', () => {
    try {
      saveCustomIceServers([]);
      textarea.value = '';
      setToast('已恢复默认网络服务器，下次连接生效', { tone: 'success' });
      onRefresh?.();
    } catch {
      operationError('无法清除自定义网络服务器配置，请重试。');
    }
  });

  const saveBtn = primaryButton('保存配置', () => {
    try {
      const parsed = parseCustomIceServersText(textarea.value);
      saveCustomIceServers(parsed);
      setToast(
        parsed.length ? `已保存 ${parsed.length} 条自定义网络服务器，下次连接生效` : '已恢复默认网络服务器，下次连接生效',
        { tone: 'success' },
      );
      onRefresh?.();
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const safeMsg = message && !/STUN|TURN|ICE|WebRTC/i.test(message) ? message : '服务器地址格式无效，请检查后重试';
      operationError(safeMsg);
    }
  });

  actions.append(resetBtn, saveBtn);
  wrap.append(textarea, actions);
  options.append(sectionNode('自定义网络中继', infoTipNode('自定义网络中继', '每行填写一条直连或中继服务器地址；需要认证时用「地址 | 用户名 | 密码」格式。保存后会与桌面端配置合并，下次连接时生效；留空则使用默认线路。'), groupNode(wrap)));
}
