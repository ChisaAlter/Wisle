import { sessionTitle } from '../conversation/title.js';
import { conversationTurns, readHistoricalTurn } from '../conversation/turn-outline.js';
import { groupTurns } from '../conversation/fold.js';
import { directSubagentRows, isSubagentRow } from '../chisacode/directory.js';
import { hostCall } from '../host/backend.js';
import { sessionUsage, formatTokens } from '../host/projections.js';
import { h } from '../ui/dom.js';
import { notificationSupported, requestNotificationPermission } from '../ui/notifications.js';
import { sessionOwner } from '../ui/session-owner.js';
import { createSurface } from '../ui/surfaces.js';
// @ts-expect-error -- browser cache-busting query string
import { composerOffline } from './chrome.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { el, logEl, sheetRoot, state, store } from './context.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { openApprovalInbox, openSubagentSheet } from './drawer.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { AppEvents, emit, on } from './events.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { jumpToMessage, renderLog } from './log.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { logRowNode } from './log-rows.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { navigation, navigationBusy } from './navigation.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { drillChevron, groupNode, statusNode } from './nodes.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { currentModeState, currentModelState, currentReadOnlyReason, currentRow, historyRequest, isCloudViewer } from './selectors.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { openSettings } from './settings.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { sessionModeDetailRow } from './preset-mode.js?v=20270101-preset-mode';
// @ts-expect-error -- browser cache-busting query string
import { openWorkspaceTab } from './workspace-panel.js?v=20261226-scheme-a';

/** @param {string} page */
function show(page) {
  state.sessionPanel = page;
  if (page !== 'history') state.historicalTurn = null;
  emit(AppEvents.RENDER_SHEET);
}

function openPanel() {
  if (!state.sessionId || state.drawerOpen || state.sessionPanel || navigationBusy()) return;
  show('summary');
}

/**
 * @param {HTMLElement} node
 * @param {boolean} open
 */
function installSwipe(node, open) {
  /** @type {Touch | null} */
  let start = null;
  node.addEventListener('touchstart', (event) => {
    start = null;
    if (event.touches.length !== 1 || !(event.target instanceof Element)) return;
    const point = event.touches[0];
    if (open && point.clientX < node.getBoundingClientRect().right - 56) return;
    if (event.target.closest('pre, table, code, button, input, textarea, a, iframe, [contenteditable]')) return;
    for (let parent = /** @type {Element | null} */ (event.target); parent && parent !== node; parent = parent.parentElement) {
      if (parent.scrollWidth > parent.clientWidth && /auto|scroll/.test(getComputedStyle(parent).overflowX)) return;
    }
    start = point;
  }, { passive: true });
  node.addEventListener('touchcancel', () => { start = null; });
  node.addEventListener('touchend', (event) => {
    const point = event.changedTouches[0];
    if (!start || point?.identifier !== start.identifier) return;
    const distance = (point.clientX - start.clientX) * (open ? -1 : 1);
    const vertical = Math.abs(point.clientY - start.clientY);
    start = null;
    if (distance < 48 || vertical > distance * 0.65 || window.getSelection()?.toString()) return;
    if (open) openPanel();
    else navigation.back();
  }, { passive: true });
}

export function installSessionPanel() {
  el('session-details').addEventListener('click', openPanel);
  installSwipe(logEl, true);
  // Streaming tokens leave the panel and scroll position alone. Refresh facts on status updates.
  const refresh = () => { if (state.sessionPanel === 'summary') emit(AppEvents.RENDER_SHEET); };
  on(AppEvents.RENDER_HEADER, refresh);
  on(AppEvents.RENDER_APPROVAL, refresh);
  on(AppEvents.RENDER_SETTINGS_FOR_SESSION, refresh);
}

/**
 * @param {string} title
 * @param {string} value
 * @param {() => void} action
 * @param {boolean} [enabled]
 */
function link(title, value, action, enabled = true) {
  const button = h('button', { type: 'button', class: 'overview-link', disabled: !enabled, dataset: { focusKey: title } },
    h('span', {}, title), value && h('span', { class: 'overview-value' }, value), enabled && drillChevron());
  button.addEventListener('click', action);
  return button;
}

/**
 * Read-only row without chevron or disabled dimming.
 * @param {string} title @param {string} value
 */
function staticLink(title, value) {
  return h('div', { class: 'overview-link overview-static' },
    h('span', {}, title), value && h('span', { class: 'overview-value' }, value));
}

/** @param {() => void} action */
function leave(action) {
  show('');
  action();
}

/** @param {HTMLElement} content */
function renderSummary(content) {
  const row = currentRow();
  if (!row) return;
  const offline = composerOffline();
  const canEdit = !offline && !currentReadOnlyReason();
  renderProgress(content, row, offline);
  renderSessionLinks(content, row, offline);
  if (state.cwd) renderWorkspaceLinks(content, offline);
  if (!isSubagentRow(row)) {
    const modeInfo = sessionModeDetailRow();
    const items = [];
    if (modeInfo.visible) {
      items.push(modeInfo.interactive && !offline
        ? link('会话模式', modeInfo.name, () => leave(() => emit(AppEvents.PICKER_OPEN, 'agentPreset')), true)
        : staticLink('会话模式', modeInfo.name));
    }
    items.push(
      link('模型', currentModelState().label, () => leave(() => emit(AppEvents.PICKER_OPEN, 'model')), canEdit),
      link('权限', currentModeState().currentLabel, () => leave(() => emit(AppEvents.PICKER_OPEN, 'mode')), canEdit),
    );
    content.append(groupNode(...items));
  }
  if (notificationSupported(window) && window.Notification.permission === 'default') {
    content.append(link('开启任务通知', '', () => { void requestNotificationPermission().then(() => {
      if (state.sessionPanel === 'summary') show('summary');
    }); }));
  }
}

/** @param {HTMLElement} content @param {any} row @param {boolean} offline */
function renderProgress(content, row, offline) {
  const values = state.sessionValues;
  const session = state.sessionId;
  const approval = state.pendingApprovals.some((/** @type {any} */ item) => item.sessionId === session);
  const question = state.pendingQuestions.some((/** @type {any} */ item) => item.sessionId === session);
  const status = offline ? '已离线' : approval ? '等待审批' : question ? '等待回答' : row.running ? '运行中' : '空闲';
  content.append(h('div', { class: 'overview-heading' },
    h('strong', {}, sessionTitle(row)),
    h('span', {}, [status, state.hostName, row.workspaceTitle].filter(Boolean).join(' · '))));
  const tasks = Array.isArray(values.todos) ? values.todos.filter((/** @type {any} */ task) =>
    typeof task?.content === 'string' && task.content.trim()) : [];
  if (tasks.length) {
    const done = tasks.filter((/** @type {any} */ task) => task.status === 'completed').length;
    const progress = h('section', { class: 'overview-progress' },
      h('span', {}, `任务进度  ${done} / ${tasks.length}`),
      h('progress', { value: done, max: tasks.length, 'aria-label': '任务进度' }));
    for (const task of tasks) {
      const completed = task.status === 'completed';
      const working = task.status === 'in_progress';
      progress.append(h('div', { class: ['overview-task', completed && 'done', working && 'working'] },
        h('span', { 'aria-hidden': 'true' }, completed ? '✓' : working ? '◉' : '○'),
        h('span', { class: 'sr-only' }, completed ? '已完成' : working ? '进行中' : '待开始'), task.content));
    }
    content.append(progress);
  }
}

/** @param {HTMLElement} content @param {any} row @param {boolean} offline */
function renderSessionLinks(content, row, offline) {
  const values = state.sessionValues;
  const session = state.sessionId;
  const turns = conversationTurns(state.events, values.turnOutline);
  const links = groupNode(link('会话轨迹', `${turns.length} 轮`, () => show('outline'), turns.length > 0));
  const pending = state.pendingApprovals.length + state.pendingQuestions.length;
  if (pending) links.append(link('待处理请求', String(pending), () => leave(openApprovalInbox)));
  const children = state.subagentCatalog?.sessionId === session ? state.subagentCatalog.entries.length
    : directSubagentRows(state.sessions, session).length;
  links.append(link(isSubagentRow(row) ? '返回上级会话' : '子智能体', children ? String(children) : '',
    () => leave(openSubagentSheet), !offline));
  const pressure = values.contextPressure;
  const used = pressure?.projectedTokens ?? pressure?.pressureTokens;
  const capacity = pressure?.contextWindow;
  const usage = sessionUsage(values);
  const percent = Number.isFinite(used) && used >= 0 && Number.isFinite(capacity) && capacity > 0
    ? `上下文占用约 ${Math.round(used * 100 / capacity)}%` : '';
  if (percent || usage) {
    links.append(link(percent || '会话用量', usage ? `${formatTokens(usage.input + usage.output)} tokens` : '',
      () => leave(() => openSettings('会话用量'))));
  }
  content.append(links);
}

/** @param {HTMLElement} content @param {boolean} offline */
function renderWorkspaceLinks(content, offline) {
  const work = groupNode(link('文件改动', '', () => leave(() => openWorkspaceTab('changes')), !offline));
  if (!isCloudViewer()) work.append(link('Git', state.gitStatus.refName || '', () => leave(() => {
    state.gitDialog = 'menu';
    emit(AppEvents.RENDER_SHEET);
  }), !offline && !state.gitAuthError));
  work.append(link('文件', '', () => leave(() => openWorkspaceTab('files')), !offline));
  if (sessionOwner(state).client?.terminalClient) {
    work.append(link('终端', '', () => leave(() => openWorkspaceTab('terminal')), !offline));
  }
  content.append(work);
}

function latest() {
  leave(() => renderLog({ anchor: 'bottom' }));
}

/** @param {any} target */
async function openHistoricalTurn(target) {
  const owner = sessionOwner(state);
  const reading = { target, rows: /** @type {any[]} */ ([]), error: '' };
  state.historicalTurn = reading;
  show('history');
  const current = () => owner.owns() && state.historicalTurn === reading;
  try {
    const rows = await readHistoricalTurn(target, async (before) => {
      if (!current()) throw new Error('会话已切换');
      const page = await hostCall(owner.client, 'session.history', historyRequest(owner.sessionId,
        before == null ? {} : { beforeSeq: before }));
      return { events: page.events || [], hasMore: page.hasMore === true };
    });
    if (!current()) return;
    reading.rows = groupTurns(rows.filter((/** @type {any} */ row) => store.showReasoning || row.role !== 'reasoning'), { running: false });
  } catch (error) {
    reading.error = error instanceof Error ? error.message : '无法读取该轮内容，请重试。';
  }
  if (current()) show('history');
}

/** @param {HTMLElement} content */
function renderOutline(content) {
  const turns = conversationTurns(state.events, state.sessionValues.turnOutline);
  content.append(link('回到最新', '', latest));
  for (const turn of turns.reverse()) {
    const title = turn.prompt || '附件消息';
    const button = h('button', { type: 'button', class: 'overview-turn', disabled: !turn.key && composerOffline() },
      h('span', {}, title), turn.response && h('span', {}, turn.response));
    button.addEventListener('click', () => {
      if (turn.key && jumpToMessage(turn.key)) show('');
      else if ('seq' in turn) void openHistoricalTurn(turn);
    });
    content.append(button);
  }
}

export function renderSessionPanel() {
  const page = state.sessionPanel;
  const title = page === 'summary' ? '会话详情' : page === 'outline' ? '会话轨迹' : '历史轮次';
  const { layer, panel, content } = createSurface(document, {
    title, variant: 'modal', onClose: () => show(''), onBack: page === 'summary' ? null : () => navigation.back(),
  });
  layer.classList.add('overview-layer');
  installSwipe(panel, false);
  if (page === 'summary') renderSummary(content);
  else if (page === 'outline') renderOutline(content);
  else {
    const reading = state.historicalTurn;
    content.classList.add('overview-history');
    if (reading.error) content.append(statusNode(reading.error), link('重试', '', () => { void openHistoricalTurn(reading.target); }));
    else if (!reading.rows.length) content.append(statusNode('正在读取该轮内容…'));
    else for (const row of reading.rows) content.append(logRowNode(row, { historical: true }));
    content.append(link('回到最新', '', latest));
  }
  sheetRoot.append(layer);
}
