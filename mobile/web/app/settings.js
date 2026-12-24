import { UnauthorizedError } from '../shell/remote-shell.js';
import { h } from '../ui/dom.js';
// @ts-expect-error -- query-stamped import for browser ESM cache busting
import { preserveFocusAcrossRender } from '../ui/surfaces.js?v=20261025-anchored-menus';
import { settingsGroups, gitStatusLine, hostSettingsSection, syncNextPromptSetting, toggleNextPromptSetting } from '../ui/settings-hub.js?v=20261028-mobile';
import { sessionOwner } from '../ui/session-owner.js?v=20260906-interaction';
import { permissionCommand, DEFAULT_PRESETS } from '../host/permission.js';
import { buttonBusy, clearButtonBusy } from '../ui/button-busy.js?v=20261021-button-feedback';
import { hostCall } from '../host/backend.js';
import { modelChipLabel, effortsFor, isRoutable } from '../host/models.js';
import { sessionUsage, formatTokens } from '../host/projections.js?v=20261028-mobile';
import { applyAppearance, applyComposerPreferences, composerOffline, connectionLabel, operationError, setToast, showBanner, surfaceBusy } from './chrome.js?v=20261117-app-split';
import { getCloudConnectionSummary, renderAdvancedNetworkPane, renderCloudBillingPane, renderCloudSpacesPane, renderConnectionDetailsPane } from './connection-details.js?v=20261117-app-split';
import { el, logList, nativeAndroidApp, options, origin, persistPhoneStore, settings, settingsBack, settingsScroll, settingsTitle, state, store } from './context.js?v=20261117-app-split';
import { AppCommands, AppEvents, emit, invoke } from './events.js?v=20261117-app-split';
import { openFilesPane, renderFilesInto } from './files.js?v=20261117-app-split';
import { gitCapsuleNode, refreshGit } from './git.js?v=20261117-app-split';
import { navigationBusy, scheduleNavigation } from './navigation.js?v=20261117-app-split';
import { descNode, fieldInput, ghostButton, groupNode, hairRow, infoTipNode, noticeNode, primaryButton, sectionNode, tabListNode, valueNode } from './nodes.js?v=20261117-app-split';
import { clearExclusiveDialogs, currentModeState, currentRow, isCloudViewer } from './selectors.js?v=20261117-app-split';
import { loadSessionModels, refreshProjections } from './session.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { openAutomationPane, renderAutomationInto } from './automation.js?v=20261209-terminal-auto';
// @ts-expect-error -- browser cache-busting query string
import { detachTerminalView, openTerminalTab, renderTerminalInto } from './terminal.js?v=20261209-terminal-auto';
import { EXT_PANES, extToggle, loadExtensions, openChangesTab, renderDiffInto, renderExtensionsPane } from './work-panes.js?v=20261117-app-split';

const renderComposer = (/** @type {any} */ opts = undefined) => emit(AppEvents.RENDER_COMPOSER, opts);
const forceLogout = (/** @type {any} */ msg = undefined, /** @type {any} */ opts = undefined) => emit(AppEvents.CONNECT_FORCE_LOGOUT, { msg, opts });
const logoutCloudAccount = (/** @type {any} */ opts = undefined) => invoke(AppCommands.CONNECT_LOGOUT_CLOUD, opts);
const onCloudBundleImported = (/** @type {any} */ res = undefined) => invoke(AppCommands.CONNECT_CLOUD_BUNDLE_IMPORTED, res);
const shell = (/** @type {any} */ name = undefined, /** @type {any} */ payload = undefined) => invoke(AppCommands.CONNECT_SHELL, name, payload);
const switchCloudSpace = (/** @type {any} */ spaceId = undefined) => invoke(AppCommands.CONNECT_SWITCH_CLOUD_SPACE, spaceId);
const renderDialog = () => emit(AppEvents.RENDER_DIALOG);
const renderHeader = () => emit(AppEvents.RENDER_HEADER);
const renderLog = (/** @type {any} */ opts = undefined) => emit(AppEvents.RENDER_LOG, opts);
const openPicker = (/** @type {any} */ sheet = undefined) => emit(AppEvents.PICKER_OPEN, sheet);
const renderSheet = () => emit(AppEvents.RENDER_SHEET);
const renderScreen = () => emit(AppEvents.RENDER_SCREEN);
const setDrawerOpen = (/** @type {any} */ open = undefined) => emit(AppEvents.DRAWER_SET_OPEN, open);
const runHostCommand = (/** @type {any} */ cmd = undefined) => invoke(AppCommands.SESSION_RUN_HOST_COMMAND, cmd);

async function requestHost(name, payload = {}) {
  if (state.transport === 'chisacode' || state.transport === 'cloud') {
    showBanner(state.transport === 'cloud' ? '云端工作区不支持控制电脑窗口，请直接在当前设备设置中操作。' : '远程连接暂不支持控制电脑窗口，请在桌面端操作。');
    return;
  }
  try {
    await shell(name, payload);
    setToast(name === 'openGallery'
      ? '已请求桌面端打开外观设置，请在桌面端点击「浏览图库」。'
      : name === 'openSettings' ? '已请求在桌面端打开设置' : '已发送到桌面端', { tone: 'info' });
  } catch (error) {
    if (!(error instanceof UnauthorizedError)) {
      showBanner(error.message || '桌面端无响应，请确认运行正常后重试。');
    }
  }
}

async function logoutDevice() {
  if (state.transport === 'chisacode' || state.transport === 'cloud') {
    forceLogout('', { forget: state.transport === 'chisacode' });
    return;
  }
  try {
    await fetch(`${origin}/__remote__/logout`, { credentials: 'include', redirect: 'manual' });
  } catch { /* 网络失败也照样清态回连接页 */ }
  forceLogout('');
}

// —— 设置 overlay（M4 Hub 钻取 + M5 工作区/文件 pane）—— //

export function openSettings(pane = '') {
  if (navigationBusy()) return;
  state.pickerSheet = '';
  state.pickerPage = '';
  state.attachOpen = false;
  state.newSession = null;
  state.history = null;
  state.sessionMenu = '';
  state.workspaceMenu = '';
  state.subagentSheet = false;
  state.gitDialog = '';
  clearExclusiveDialogs();
  renderSheet(); renderDialog();
  state.settingsOpen = true;
  state.settingsPane = pane;
  state.settingsParentPane = '';
  state.sessionsOpen = false;
  if (pane === '模型') state.modelPane = null;
  setDrawerOpen(false);
  renderSettings();
  renderScreen();
}

export function closeSettings() {
  detachTerminalView();
  state.settingsOpen = false;
  state.settingsPane = '';
  state.settingsParentPane = '';
  renderScreen();
}

/** @type {Record<string, Element[]>} */
const SETTINGS_ROW_ICON_CHILDREN = {
  '云端空间': [h('path', { d: 'M6.5 15.5h7.8a3.2 3.2 0 0 0 .5-6.4A4.6 4.6 0 0 0 6 8.2a3.3 3.3 0 0 0 .5 7.3Z' })],
  '账号与账单': [h('rect', { x: '3', y: '5', width: '14', height: '10', rx: '2' }), h('path', { d: 'M12.5 10h4.5M14.2 10h.01' })],
  '高级网络与迁移': [h('rect', { x: '7.5', y: '3', width: '5', height: '4', rx: '1' }), h('rect', { x: '3', y: '13', width: '5', height: '4', rx: '1' }), h('rect', { x: '12', y: '13', width: '5', height: '4', rx: '1' }), h('path', { d: 'M10 7v3M5.5 13v-2a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1v2' })],
  '阅读与输入': [h('path', { d: 'M4 14.5 3 17l3.2-1.1A7 7 0 1 0 4 14.5Z' })],
  '会话用量': [h('path', { d: 'M4 16.5V11M8.5 16.5V7M13 16.5V9.5M17 16.5V4' })],
  '权限': [h('path', { d: 'M10 2.5 4 5v4.5c0 3.6 2.6 6.6 6 8 3.4-1.4 6-4.4 6-8V5l-6-2.5Z' })],
  '模型': [h('path', { d: 'M10 2.5v4M10 13.5v4M2.5 10h4M13.5 10h4M4.7 4.7l2.8 2.8M12.5 12.5l2.8 2.8M15.3 4.7l-2.8 2.8M7.5 12.5l-2.8 2.8' })],
  '文件': [h('path', { d: 'M5 2.5h6.5L15 6v11.5H5v-15Z' }), h('path', { d: 'M11 2.5V6.5h4' })],
  '外观': [h('path', { d: 'M16 12.5A6.5 6.5 0 0 1 7.5 4a6.5 6.5 0 1 0 8.5 8.5Z' })],
  '电脑外观': [h('rect', { x: '2.5', y: '3.5', width: '15', height: '10', rx: '1.5' }), h('path', { d: 'M7 16.5h6M10 13.5v3' })],
  '界面设置': [h('path', { d: 'M4 6.5h12M4 13.5h12' }), h('circle', { cx: '8', cy: '6.5', r: '2' }), h('circle', { cx: '13', cy: '13.5', r: '2' })],
  'MCP': [h('path', { d: 'M7 3v4M13 3v4M5 7h10v3a5 5 0 0 1-10 0V7ZM10 15v2.5' })],
  '技能': [h('path', { d: 'M4 3.5h9.5A2.5 2.5 0 0 1 16 6v10.5H6.5A2.5 2.5 0 0 1 4 14V3.5Z' }), h('path', { d: 'M4 14a2.5 2.5 0 0 1 2.5-2.5H16' })],
  '插件': [h('path', { d: 'M8 3.5v3M8 13.5v3M3.5 8h3M13.5 8h3' }), h('path', { d: 'M5.5 5.5h9v9h-9z' })],
  '市场': [h('path', { d: 'M4 7h12l-1 9.5H5L4 7Z' }), h('path', { d: 'M7.5 9.5a2.5 2.5 0 0 0 5 0' })],
  '关于': [h('circle', { cx: '10', cy: '10', r: '7' }), h('path', { d: 'M10 9v4.5M10 6.5v.01' })],
};

function settingsRowIcon(pane) {
  const children = SETTINGS_ROW_ICON_CHILDREN[pane] || SETTINGS_ROW_ICON_CHILDREN['关于'];
  return h('svg', { width: '18', height: '18', viewBox: '0 0 20 20', fill: 'none', 'aria-hidden': 'true' },
    h('g', { stroke: 'currentColor', 'stroke-width': '1.4', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' },
      ...children.map((child) => child.cloneNode(true))));
}

export function openWorkspaceTab(/** @type {string} */ tab) {
  state.wsTab = tab;
  if (!state.settingsOpen) openSettings('工作区');
  refreshGit();
  if (state.wsTab === 'files') openFilesPane();
  else if (state.wsTab === 'terminal') openTerminalTab();
  else if (state.wsTab === 'automation') openAutomationPane();
  else openChangesTab();
}

function openSettingsRow(pane, parentPane = '') {
  if (pane === '模型' || pane === '权限') {
    state.settingsOpen = false;
    state.settingsPane = '';
    state.settingsParentPane = '';
    renderScreen();
    openPicker(pane === '模型' ? 'model' : 'mode');
    return;
  }
  state.settingsPane = pane;
  state.settingsParentPane = parentPane;
  if (pane === '工作区') openWorkspaceTab(state.wsTab);
  if (pane === '文件') openFilesPane();
  if (pane === '自动化') openAutomationPane();
  if (pane === '模型') state.modelPane = null;
  if (pane === '会话用量') void refreshProjections();
  for (const [kind, name] of Object.entries(EXT_PANES)) {
    // Re-entering a management page always shows fresh Host state.
    if (pane === name && (state.transport === 'chisacode' || state.transport === 'cloud')) void loadExtensions(kind, { force: true });
  }
  renderSettings();
}

/** @param {{ desc?: string }} item */ const linkRowDesc = (item) => item.desc || '';

function renderSettingsHub() {
  // Computer card: this phone's connected host + a 「已连接」tag.
  const computer = document.createElement('button');
  computer.type = 'button';
  computer.className = 'group acct';
  computer.dataset.focusKey = 'settings:hub:connection';
  const host = document.createElement('b');
  host.textContent = state.hostName;
  const tag = document.createElement('span');
  tag.className = 'acct-tag';
  tag.textContent = composerOffline() ? '连接已断开' : state.transport === 'cloud' ? '云端在线' : '已连接';
  computer.append(host, tag);
  computer.addEventListener('click', () => openSettingsRow('连接详情'));
  options.append(computer);

  // Current workspace card (only when a workspace/title is known).
  const row = currentRow();
  const wsTitle = row?.workspaceTitle || state.cwd;
  if (wsTitle) {
    const card = document.createElement('div');
    card.className = 'group promo';
    const h = document.createElement('h3');
    h.textContent = wsTitle;
    const p = document.createElement('p');
    p.textContent = state.gitAuthError || gitStatusLine(state.gitStatus);
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'primary-btn promo-btn';
    open.dataset.focusKey = 'settings:hub:workspace';
    open.textContent = '打开工作区';
    open.addEventListener('click', () => openSettingsRow('工作区'));
    card.append(h, p, open);
    options.append(card);
  }

  // One card per settings group, no group labels; rows already represented
  // elsewhere (连接详情 / 工作区 / logout) are skipped.
  const cloudSummary = state.transport === 'cloud' ? getCloudConnectionSummary(state, renderSettings) : null;
  const groups = settingsGroups({
    channel: connectionLabel(),
    accessMode: currentModeState().currentLabel,
    gitLine: state.gitAuthError || gitStatusLine(state.gitStatus),
    scheme: store.scheme,
    usage: usageSummary(),
    transport: state.transport,
    spaceName: cloudSummary?.spaceLabel || '', onlineSharedCount: cloudSummary?.onlineSharedCount || 0,
    billingHint: cloudSummary?.balanceText ? `余额 ${cloudSummary.balanceText}` : '',
  });
  for (const group of groups) {
    const rows = group.rows.filter((item) => (
      !item.danger && item.action !== 'logout' && item.pane !== '连接详情' && item.pane !== '工作区'
    ));
    if (!rows.length) continue;
    const body = document.createElement('div');
    body.className = 'group';
    for (const item of rows) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'link-row';
      button.dataset.focusKey = `settings:hub:${item.pane}`;
      button.append(settingsRowIcon(item.pane));
      const main = document.createElement('span');
      main.className = 'link-main';
      const title = document.createElement('span');
      title.className = 'link-title';
      title.textContent = item.pane;
      const desc = document.createElement('span');
      desc.className = 'link-desc';
      desc.textContent = linkRowDesc(item);
      main.append(title, desc);
      const chev = document.createElement('span');
      chev.className = 'chev';
      chev.textContent = '›';
      button.append(main, chev);
      button.addEventListener('click', () => openSettingsRow(item.pane));
      body.append(button);
    }
    options.append(body);
  }

  // Danger card at the bottom, then the notice as a bare caption.
  const danger = document.createElement('div');
  danger.className = 'group';
  const dangerRow = document.createElement('button');
  dangerRow.type = 'button';
  dangerRow.className = 'link-row danger';
  dangerRow.dataset.focusKey = 'settings:hub:logout';
  dangerRow.append(h('svg', { width: '18', height: '18', viewBox: '0 0 20 20', fill: 'none', 'aria-hidden': 'true' },
    h('path', { d: 'M8 3.5H4.5v13H8M12 6.5 15.5 10 12 13.5M15.5 10H7.5', stroke: 'currentColor', 'stroke-width': '1.4', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })));
  const dangerMain = document.createElement('span');
  dangerMain.className = 'link-main';
  const dangerTitle = document.createElement('span');
  dangerTitle.className = 'link-title';
  dangerTitle.textContent = state.transport === 'cloud' ? '断开云端连接' : '断开此电脑';
  dangerMain.append(dangerTitle);
  dangerRow.append(dangerMain);
  dangerRow.addEventListener('click', () => logoutDevice());
  danger.append(dangerRow);
  options.append(danger);

  options.append(descNode(state.transport === 'cloud'
    ? '界面偏好仅存本地；云端设置不影响已配对电脑。'
    : '界面偏好仅存本地；插件修改将同步至桌面端。', 'row-desc settings-note'));
}

function renderPhoneAppearance() {
  options.append(noticeNode('仅作用于当前设备'));

  const tiles = document.createElement('div');
  tiles.className = 'tiles';
  for (const [id, label] of [['light', '浅色'], ['dark', '深色'], ['system', '跟随系统']]) {
    const tile = document.createElement('button');
    tile.type = 'button';
    tile.className = 'tile';
    tile.dataset.focusKey = `settings:scheme:${id}`;
    tile.textContent = label;
    tile.setAttribute('aria-pressed', String(store.scheme === id));
    tile.addEventListener('click', () => {
      store.scheme = id;
      persistPhoneStore('scheme', id);
      applyAppearance();
      renderSettings();
    });
    tiles.append(tile);
  }
  options.append(sectionNode('外观主题', null, tiles));

  const sliderRow = document.createElement('div');
  sliderRow.className = 'slider-row';
  const sliderValue = document.createElement('span');
  sliderValue.className = 'slider-value';
  sliderValue.textContent = `${store.glass}%`;
  const slider = document.createElement('input');
  slider.className = 'slider';
  slider.dataset.focusKey = 'settings:glass';
  slider.type = 'range';
  slider.min = '0';
  slider.max = '100';
  slider.value = String(store.glass);
  slider.setAttribute('aria-label', '玻璃透明度');
  slider.style.setProperty('--fill', `${store.glass}%`);
  slider.addEventListener('input', () => {
    store.glass = Number(slider.value);
    slider.style.setProperty('--fill', `${store.glass}%`);
    sliderValue.textContent = `${store.glass}%`;
    persistPhoneStore('glass', store.glass);
    applyAppearance();
  });
  sliderRow.append(slider, sliderValue);
  options.append(sectionNode('玻璃透明度', infoTipNode('玻璃透明度', '调节界面玻璃背景的透明程度（0%–100%），数值越低越通透；仅作用于当前设备。'), groupNode(sliderRow)));

  const fontInput = fieldInput(store.uiFont, '系统默认', (value) => {
    store.uiFont = value;
    persistPhoneStore('uiFont', value);
    applyAppearance();
  }, { label: '界面字体' });
  fontInput.dataset.focusKey = 'settings:ui-font';
  options.append(sectionNode(
    '字体',
    null,
    groupNode(hairRow('界面字体', '', fontInput)),
  ));
}

export async function changeAgentMode(modeId) {
  if (!state.sessionId || state.modeBusy) return;
  const owner = sessionOwner(state);
  state.pickerError = '';
  const before = state.permission.current;
  if (before === modeId) return;
  state.modeBusy = true;
  state.permission = { ...state.permission, current: modeId, planOn: modeId === 'plan' };
  renderComposer();
  renderSettings();
  if (state.pickerSheet) renderSheet();
  try {
    await runHostCommand(permissionCommand(modeId));
    if (!owner.owns()) return;
    showBanner('');
  } catch (error) {
    if (!owner.owns()) return;
    state.permission = { ...state.permission, current: before, planOn: before === 'plan' };
    state.pickerError = error?.message || '无法切换权限，请重试。';
    const noResp = state.transport === 'cloud' ? '云端服务无响应' : '桌面端无响应';
    console.warn('[mobile/web/app/settings.js] permission mode switch failed', error?.message || noResp); showBanner('无法切换权限模式，请重试。'); operationError('无法切换权限模式，请重试。', () => changeAgentMode(modeId));
  } finally {
    if (owner.owns()) {
      state.modeBusy = false;
      renderComposer();
      renderSettings();
      if (state.pickerSheet === 'mode') renderSheet();
    }
  }
}

function renderModePane() {
  if (!state.sessionId) {
    options.append(descNode('打开会话后可调整权限预设。'));
    return;
  }
  const group = document.createElement('div');
  group.className = 'group';
  for (const mode of DEFAULT_PRESETS) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'sheet-item mode-row';
    button.dataset.focusKey = `settings:mode:${mode.id}`;
    button.disabled = state.modeBusy;
    button.setAttribute('aria-pressed', String(mode.id === state.permission.current));
    const main = document.createElement('span');
    main.className = 'sheet-item-main';
    const title = document.createElement('span');
    title.textContent = mode.label;
    main.append(title);
    button.append(main);
    if (mode.id === state.permission.current) {
      const mark = document.createElement('span');
      mark.className = 'mode-current';
      mark.textContent = '当前';
      button.append(mark);
    }
    buttonBusy(button, state.modeBusy && mode.id === state.permission.current, { label: '切换中…' });
    button.addEventListener('click', () => changeAgentMode(mode.id));
    group.append(button);
  }
  options.append(sectionNode('权限预设', infoTipNode('权限预设', '切换当前会话的权限模式，仅对本会话生效，不影响其他会话或新会话的默认权限。'), group));
}

export async function changeAgentModel(provider, model, reasoningEffort) {
  if (!state.sessionId || state.modelBusy) return;
  const owner = sessionOwner(state);
  state.pickerError = '';
  const before = state.modelCatalog.current;
  state.modelBusy = true;
  state.modelCatalog = {
    ...state.modelCatalog,
    current: { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) },
  };
  renderComposer();
  renderSettings();
  if (state.pickerSheet === 'model') renderSheet();
  try {
    const selected = await hostCall(owner.client, 'session.selectModel', {
      sessionId: owner.sessionId,
      provider,
      model,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    });
    if (!owner.owns()) return;
    state.modelCatalog = {
      ...state.modelCatalog,
      current: selected?.selected || { provider, model, reasoningEffort },
    };
    showBanner('');
  } catch (error) {
    if (!owner.owns()) return;
    state.modelCatalog = { ...state.modelCatalog, current: before };
    state.pickerError = error?.message || '无法切换模型，请重试。';
    const noResp = state.transport === 'cloud' ? '云端服务无响应' : '桌面端无响应';
    console.warn('[mobile/web/app/settings.js] model switch failed', error?.message || noResp); showBanner('无法切换模型，请重试。');
    operationError('无法切换模型，请重试。', () => changeAgentModel(provider, model, reasoningEffort));
  } finally {
    if (owner.owns()) {
      state.modelBusy = false;
      renderComposer();
      renderSettings();
      if (state.pickerSheet === 'model') renderSheet();
    }
  }
}

export function loadModelPane() {
  return loadSessionModels();
}

function renderModelPane() {
  if (!state.sessionId) {
    options.append(descNode('打开会话后可切换模型。'));
    return;
  }
  if (!state.modelPane) loadModelPane();
  const pane = state.modelPane;
  const { current, rows } = state.modelCatalog;
  options.append(sectionNode(
    null,
    null,
    groupNode(hairRow('当前模型', modelChipLabel(current, rows))),
  ));
  if (pane?.loading) {
    surfaceBusy(options, true);
    return;
  }
  surfaceBusy(options, false);
  if (pane?.error) {
    options.append(noticeNode(pane.error), ghostButton('重新加载模型', () => { void loadModelPane(); renderSettings(); }));
    if (!rows.length) return;
  }
  const group = document.createElement('div');
  group.className = 'group';
  for (const row of rows) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'sheet-item mode-row';
    button.dataset.focusKey = `settings:model:${row.provider}:${row.id}`;
    const routable = isRoutable(row);
    button.disabled = state.modelBusy || !routable;
    const selected = current?.provider === row.provider && current?.model === row.id;
    button.setAttribute('aria-pressed', String(selected));
    const main = document.createElement('span');
    main.className = 'sheet-item-main';
    const title = document.createElement('span');
    title.textContent = row.name;
    main.append(title);
    const hint = document.createElement('span');
    hint.className = 'sheet-hint';
    hint.textContent = [
      row.providerName,
      !routable ? '未配置密钥' : (row.reasoning ? '支持思考' : ''),
    ].filter(Boolean).join(' · ');
    main.append(hint);
    button.append(main);
    buttonBusy(button, state.modelBusy && selected, { label: '切换中…' });
    if (routable) button.addEventListener('click', () => changeAgentModel(row.provider, row.id));
    group.append(button);
  }
  options.append(sectionNode('可选模型', null, group));
  const efforts = effortsFor(current, rows);
  if (efforts.length) {
    const effortGroup = document.createElement('div');
    effortGroup.className = 'group';
    for (const effort of efforts) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'sheet-item mode-row';
      button.dataset.focusKey = `settings:effort:${effort.id}`;
      const selected = current?.reasoningEffort === effort.id;
      button.setAttribute('aria-pressed', String(selected));
      button.disabled = state.modelBusy;
      const main = document.createElement('span');
      main.className = 'sheet-item-main';
      main.textContent = effort.name || effort.id;
      button.append(main);
      if (selected) {
        const mark = document.createElement('span');
        mark.className = 'mode-current';
        mark.textContent = '当前';
        button.append(mark);
      }
      buttonBusy(button, state.modelBusy && selected, { label: '切换中…' });
      button.addEventListener('click', () => {
        if (current) changeAgentModel(current.provider, current.model, effort.id);
      });
      effortGroup.append(button);
    }
    options.append(sectionNode('推理等级', null, effortGroup));
  }
}

function renderWorkspacePane() {
  if (state.sessionId && state.cwd) {
    const gitBlock = document.createElement('div');
    gitBlock.className = 'git-block';
    if (!state.gitAuthError && !isCloudViewer()) gitBlock.append(gitCapsuleNode());
    gitBlock.append(descNode(state.gitAuthError || gitStatusLine(state.gitStatus), 'row-desc git-status-line'));
    options.append(gitBlock);
  }
  const tabs = tabListNode({
    tabs: [
      { id: 'changes', label: '更改', idAttr: 'ws-tab-changes', controls: 'ws-tabpanel', focusKey: 'settings:ws-tab:changes' },
      { id: 'files', label: '文件', idAttr: 'ws-tab-files', controls: 'ws-tabpanel', focusKey: 'settings:ws-tab:files' },
      { id: 'terminal', label: '终端', idAttr: 'ws-tab-terminal', controls: 'ws-tabpanel', focusKey: 'settings:ws-tab:terminal' },
      { id: 'automation', label: '自动化', idAttr: 'ws-tab-automation', controls: 'ws-tabpanel', focusKey: 'settings:ws-tab:automation' },
    ],
    activeId: state.wsTab,
    label: '工作区视图',
    className: 'ws-tabs',
    tabClassName: 'ws-tab',
    onSelect: (/** @type {string} */ id) => {
      state.wsTab = id;
      if (id === 'files') openFilesPane();
      if (id === 'changes') openChangesTab();
      if (id === 'terminal') openTerminalTab();
      if (id === 'automation') openAutomationPane();
      renderSettings();
    },
  });
  options.append(tabs);
  const panel = document.createElement('div');
  panel.id = 'ws-tabpanel';
  panel.setAttribute('role', 'tabpanel');
  const activeWsTabId = state.wsTab === 'files' || state.wsTab === 'terminal' || state.wsTab === 'automation'
    ? `ws-tab-${state.wsTab}`
    : 'ws-tab-changes';
  panel.setAttribute('aria-labelledby', activeWsTabId);
  panel.style.display = 'flex';
  panel.style.flexDirection = 'column';
  panel.style.gap = state.wsTab === 'changes' ? '12px' : '24px';
  if (state.wsTab === 'files') {
    renderFilesInto(panel);
  } else if (state.wsTab === 'terminal') {
    renderTerminalInto(panel);
  } else if (state.wsTab === 'automation') {
    renderAutomationInto(panel);
  } else if (state.transport === 'chisacode' || state.transport === 'cloud') {
    renderDiffInto(panel);
  } else {
    panel.append(descNode(state.gitStatus.hasWorkingTreeChanges
      ? '有未提交更改'
      : '暂无未提交更改'));
  }
  options.append(panel);
}

function renderHostRequestPane(pane) {
  if (state.transport === 'chisacode' || state.transport === 'cloud') {
    options.append(noticeNode(`「${pane}」暂不支持在当前设备配置。`));
    return;
  }
  const section = hostSettingsSection(pane);
  if (section) {
    options.append(sectionNode(
      null,
      '在桌面端打开对应设置页',
      primaryButton(`在桌面端打开${pane}`, () => requestHost('openSettings', { sectionId: section })),
    ));
    return;
  }
  options.append(sectionNode(
    null,
    '窗口行为请在桌面端修改',
    ghostButton('在桌面端打开设置', () => requestHost('openSettings')),
  ));
}

/** Phone-only boolean preference row; the consumer re-renders what it affects. */
function preferenceSwitch(key, label, after) {
  const sw = extToggle(store[key], label, () => {
    store[key] = !store[key];
    persistPhoneStore(key, store[key]);
    after?.();
    renderSettings();
  }, false);
  sw.dataset.focusKey = `settings:pref:${key}`;
  return sw;
}

function choiceTiles(choices, current, label, onChoose, keyPrefix = '') {
  const tiles = document.createElement('div');
  tiles.className = 'tiles';
  tiles.setAttribute('role', 'group');
  tiles.setAttribute('aria-label', label);
  for (const [value, text] of choices) {
    const tile = document.createElement('button');
    tile.type = 'button';
    tile.className = 'tile';
    if (keyPrefix) tile.dataset.focusKey = `${keyPrefix}:${value}`;
    tile.textContent = text;
    tile.setAttribute('aria-pressed', String(current === value));
    tile.addEventListener('click', () => onChoose(value));
    tiles.append(tile);
  }
  return tiles;
}

function repaintLogForPreferences() {
  logList.reset();
  renderLog({ anchor: 'hold' });
}

function renderReadingPane() {
  options.append(sectionNode('消息字号', null, choiceTiles(
    [[0.875, '小'], [1, '标准'], [1.125, '大'], [1.25, '特大']], store.messageScale, '消息字号', (value) => {
      store.messageScale = value;
      persistPhoneStore('messageScale', value);
      applyAppearance();
      renderSettings();
    }, 'settings:scale',
  )));
  options.append(sectionNode('会话显示', null, groupNode(
    hairRow('显示思考过程', null, preferenceSwitch('showReasoning', '显示思考过程', repaintLogForPreferences)),
    hairRow('默认展开工具详情', infoTipNode('默认展开工具详情', '开启后，消息中的工具调用卡片默认展开，直接显示输入参数与执行结果；关闭后默认折叠，点击卡片可查看。'), preferenceSwitch('expandTools', '默认展开工具详情', repaintLogForPreferences)),
    hairRow('标题栏 Git 分支', infoTipNode('标题栏 Git 分支', '开启后，在会话顶部标题栏显示当前 Git 分支快捷入口，点击可查看工作区变更与分支状态；关闭后隐藏该入口。'), preferenceSwitch('gitTitle', '标题栏 Git 分支', renderHeader)),
  )));
  const nextPromptClient = state.transport === 'cloud' ? state.cloud?.client : state.chisacode?.client;
  if (nextPromptClient && !state.nextPromptSetting.loaded && !state.nextPromptSetting.loading && !composerOffline()) {
    void syncNextPromptSetting({ hostCall, client: nextPromptClient, setting: state.nextPromptSetting, onUpdated: () => { renderSettings(); renderComposer(); } });
  }
  const nextPromptSwitch = extToggle(state.nextPromptSetting.enabled !== false, '下一句提示', () => {
    void toggleNextPromptSetting({
      hostCall, client: nextPromptClient, setting: state.nextPromptSetting, readOnly: isCloudViewer() || composerOffline(),
      onUpdated: () => { renderSettings(); renderComposer(); }, onError: (/** @type {string} */ msg) => showBanner(msg),
    });
  }, state.nextPromptSetting.busy || !nextPromptClient || isCloudViewer() || composerOffline() || state.nextPromptSetting.writable === false);
  nextPromptSwitch.dataset.focusKey = 'settings:host:next-prompt';
  options.append(sectionNode('输入', null, groupNode(
    hairRow('回车键发送', infoTipNode('回车键发送', '使用外接物理键盘时，按 Enter 键直接发送消息，按 Shift+Enter 换行；关闭后按 Enter 换行。'), preferenceSwitch('enterSend', '回车键发送', applyComposerPreferences)),
    hairRow('下一句提示', infoTipNode('下一句提示', '智能体回答结束后，在输入框上方提供快捷追问建议，点击即可发送。此设置同步保存到已连接的桌面端或云端。'), nextPromptSwitch),
  )));
  options.append(sectionNode('回复进行中发送', null, choiceTiles(
    [['queue', '排到下一轮'], ['steer', '转入当前回复']], store.runningSend, '回复进行中发送', (value) => {
      store.runningSend = value;
      persistPhoneStore('runningSend', value);
      renderComposer();
      renderSettings();
    }, 'settings:running-send',
  )));
  options.append(descNode('偏好仅保存在当前设备。', 'row-desc settings-note'));
}

function usageSummary() {
  const usage = sessionUsage(state.sessionValues);
  return usage ? `输入 ${formatTokens(usage.input)} · 输出 ${formatTokens(usage.output)}` : '当前会话';
}

function renderUsagePane() {
  if (!state.sessionId) {
    options.append(noticeNode('打开会话后可查看用量。'));
    return;
  }
  const usage = sessionUsage(state.sessionValues);
  const refresh = ghostButton('刷新', async () => {
    buttonBusy(refresh, true, { label: '刷新中…' });
    await refreshProjections();
    renderSettings();
  });
  refresh.dataset.focusKey = 'settings:usage:refresh';
  if (!usage) {
    options.append(sectionNode(null, '暂无用量数据', refresh));
    return;
  }
  const headline = document.createElement('div');
  headline.className = 'usage-headline';
  const total = document.createElement('b');
  total.textContent = formatTokens(usage.input + usage.output);
  const caption = document.createElement('span');
  caption.textContent = '输入 + 输出 Token';
  headline.append(total, caption);
  options.append(headline);
  const exact = (count) => valueNode(count.toLocaleString('zh-CN'));
  options.append(sectionNode(null, null, groupNode(
    hairRow('输入', '', exact(usage.input)),
    hairRow('输出', '', exact(usage.output)),
    hairRow('缓存读取', '', exact(usage.cacheRead)),
    hairRow('缓存写入', '', exact(usage.cacheWrite)),
  ), refresh));
  options.append(descNode('仅统计当前会话 Token，不含账单费用。', 'row-desc settings-note'));
}

function renderAboutPane() {
  const isCloud = state.transport === 'cloud';
  options.append(sectionNode(null, null, groupNode(
    hairRow('应用', '', valueNode('Wisle（鲸屿） · 移动端')),
    hairRow('客户端', '', valueNode(nativeAndroidApp ? 'Android 客户端' : '浏览器')),
    hairRow('连接', '', valueNode(connectionLabel())),
    hairRow(isCloud ? '云端工作区' : '桌面端', '', valueNode(state.hostName)),
  )));
  options.append(descNode(
    isCloud
      ? '直连云端服务器 · 界面偏好仅存本地'
      : '端到端加密传输 · 界面偏好仅存本地',
    'row-desc settings-note',
  ));
}

const TASK_PANES = new Set(['工作区', '文件', '自动化', 'MCP', '技能', '插件', '云端空间', '账号与账单', '高级网络与迁移']);

/** @type {Record<string, () => void>} */
const PANE_RENDERERS = {
  '': renderSettingsHub,
  '外观': renderPhoneAppearance,
  '阅读与输入': renderReadingPane,
  '工作区': renderWorkspacePane,
  '文件': () => renderFilesInto(options),
  '自动化': () => renderAutomationInto(options),
  '连接详情': () => renderConnectionDetailsPane({
    onLogout: logoutDevice,
    onRefresh: renderSettings,
    onOpenSubPane: (/** @type {string} */ subPane) => openSettingsRow(subPane, '连接详情'),
    onLogoutCloudAccount: logoutCloudAccount,
  }),
  '云端空间': () => renderCloudSpacesPane({
    options,
    state,
    onSwitchSpace: switchCloudSpace,
    onRefresh: renderSettings,
  }),
  '账号与账单': () => renderCloudBillingPane({
    options,
    state,
    onRefresh: renderSettings,
  }),
  '高级网络与迁移': () => renderAdvancedNetworkPane({
    onDisconnect: logoutDevice,
    onRefresh: renderSettings,
    onSessionImported: onCloudBundleImported,
    onConfirm: (/** @type {any} */ opts) => emit(AppEvents.DIALOG_CONFIRM_ACTION, opts),
  }),
  '权限': renderModePane,
  '模型': renderModelPane,
  '会话用量': renderUsagePane,
  '关于': renderAboutPane,
};

export function renderSettings() {
  scheduleNavigation();
  const savedScroll = settingsScroll.get(state.settingsPane) || 0;
  queueMicrotask(() => { options.scrollTop = savedScroll; });
  if (!state.settingsOpen) return;
  const pane = state.settingsPane;
  settings.toggleAttribute('data-task', TASK_PANES.has(pane));
  settingsTitle.textContent = pane || '设置';
  settingsBack.classList.toggle('hidden', !pane);
  el('close-settings').classList.remove('hidden');
  preserveFocusAcrossRender(options, () => {
    detachTerminalView();
    clearButtonBusy(options);
    options.replaceChildren();
    surfaceBusy(options, false);
    const renderPane = Object.hasOwn(PANE_RENDERERS, pane) ? PANE_RENDERERS[pane] : null;
    if (renderPane) { renderPane(); return; }
    const extKind = Object.keys(EXT_PANES).find((kind) => EXT_PANES[kind] === pane);
    if (extKind && (state.transport === 'chisacode' || state.transport === 'cloud')) {
      renderExtensionsPane(extKind);
      return;
    }
    renderHostRequestPane(pane);
  }, { scrollTarget: options, fallbackElement: () => settingsTitle });
}

/** Session-scoped panes follow live projection frames; long task panes keep their input. */
export function renderSettingsForSession() {
  if (state.settingsOpen && ['', '权限', '模型', '会话用量'].includes(state.settingsPane)) renderSettings();
}

options.addEventListener('scroll', () => { settingsScroll.set(state.settingsPane, options.scrollTop); });
