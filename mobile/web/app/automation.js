// app/automation.js — Schedules & Autonomous Loops pane backed by DaemonClient.automationCommands.
// @ts-expect-error -- browser cache-busting query string
import { sessionOwner } from '../ui/session-owner.js?v=20260906-interaction';
import {
  automationStatusBadge,
  formatAutomationTime,
  formatCadence,
  formatLoopLogEntry,
  formatScheduleRun,
  parseCadenceInput,
} from '../ui/automation-model.js';
import { h } from '../ui/dom.js';
// @ts-expect-error -- browser cache-busting query string
import { setToast } from './chrome.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { state } from './context.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { AppEvents, emit } from './events.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { descNode, ghostButton, noticeNode, primaryButton } from './nodes.js?v=20261117-app-split';

const renderSettings = () => emit(AppEvents.RENDER_SETTINGS);

/**
 * @param {Element} el
 * @param {string} event
 * @param {EventListener} fn
 */
function listen(el, event, fn) {
  el.addEventListener(event, fn);
  return el;
}

/**
 * @param {unknown} error
 * @param {string} fallback
 */
function errorMessage(error, fallback) {
  return error instanceof Error && error.message ? error.message : fallback;
}

function getAutomationClient() {
  const { client } = sessionOwner(state);
  return client?.automationCommands || null;
}

function ensureAutomationPane() {
  if (!state.automationPane) {
    state.automationPane = {
      segment: 'schedules', // 'schedules' | 'loops'
      loading: false,
      loaded: false,
      busyId: '',
      error: '',
      schedules: [],
      loops: [],
      selectedScheduleId: '',
      scheduleDetail: null,
      scheduleRuns: [],
      selectedLoopId: '',
      loopDetail: null,
      loopLogs: [],
      confirmAction: null, // { kind: 'delete-schedule' | 'stop-loop', id: string, label: string }
      showCreateForm: false,
      seq: 0,
    };
  }
  return state.automationPane;
}

function automationPaneVisible() {
  return state.settingsOpen && (
    state.settingsPane === '自动化' ||
    (state.settingsPane === '工作区' && state.wsTab === 'automation')
  );
}

function refreshAutomationView() {
  if (automationPaneVisible()) renderSettings();
}

export function resetAutomationPane() {
  state.automationPane = null;
}

/**
 * @param {any} pane
 * @param {any} schedRes
 * @param {any} loopRes
 */
function applyAutomationLists(pane, schedRes, loopRes) {
  pane.error = schedRes?.error || loopRes?.error || '';
  pane.schedules = Array.isArray(schedRes?.schedules) ? schedRes.schedules : [];
  pane.loops = Array.isArray(loopRes?.loops) ? loopRes.loops : [];
  pane.loaded = true;
}

async function loadAutomation({ force = false } = {}) {
  const pane = ensureAutomationPane();
  const api = getAutomationClient();
  if (!api) {
    refreshAutomationView();
    return;
  }
  if (pane.loading && !force) return;
  const seq = ++pane.seq;
  pane.loading = true;
  pane.error = '';
  refreshAutomationView();
  try {
    const [schedRes, loopRes] = await Promise.all([api.scheduleList(), api.loopList()]);
    if (state.automationPane !== pane || pane.seq !== seq) return;
    applyAutomationLists(pane, schedRes, loopRes);
  } catch (error) {
    if (state.automationPane !== pane || pane.seq !== seq) return;
    pane.error = errorMessage(error, '读取自动化任务失败');
  }
  pane.loading = false;
  refreshAutomationView();
}

export function openAutomationPane() {
  const pane = ensureAutomationPane();
  if (!pane.loaded && !pane.loading) void loadAutomation();
}

/** @param {string} scheduleId */
async function inspectSchedule(scheduleId) {
  const pane = ensureAutomationPane();
  const api = getAutomationClient();
  if (!api || !scheduleId) return;
  if (pane.selectedScheduleId === scheduleId) {
    pane.selectedScheduleId = '';
    pane.scheduleDetail = null;
    pane.scheduleRuns = [];
    refreshAutomationView();
    return;
  }
  pane.selectedScheduleId = scheduleId;
  pane.busyId = `inspect:${scheduleId}`;
  pane.error = '';
  refreshAutomationView();
  try {
    const [detailRes, logsRes] = await Promise.all([
      api.scheduleInspect({ id: scheduleId }),
      api.scheduleLogs({ id: scheduleId }),
    ]);
    if (state.automationPane !== pane) return;
    pane.scheduleDetail = detailRes?.schedule || null;
    pane.scheduleRuns = Array.isArray(logsRes?.runs) ? logsRes.runs : [];
    if (detailRes?.error) pane.error = detailRes.error;
  } catch (error) {
    if (state.automationPane !== pane) return;
    pane.error = errorMessage(error, '读取定时任务日志失败');
  }
  pane.busyId = '';
  refreshAutomationView();
}

/** @param {string} loopId */
async function inspectLoop(loopId) {
  const pane = ensureAutomationPane();
  const api = getAutomationClient();
  if (!api || !loopId) return;
  if (pane.selectedLoopId === loopId) {
    pane.selectedLoopId = '';
    pane.loopDetail = null;
    pane.loopLogs = [];
    refreshAutomationView();
    return;
  }
  pane.selectedLoopId = loopId;
  pane.busyId = `inspect:${loopId}`;
  pane.error = '';
  refreshAutomationView();
  try {
    const [detailRes, logsRes] = await Promise.all([
      api.loopInspect({ id: loopId }),
      api.loopLogs({ id: loopId }),
    ]);
    if (state.automationPane !== pane) return;
    pane.loopDetail = detailRes?.loop || null;
    pane.loopLogs = Array.isArray(logsRes?.entries) ? logsRes.entries : [];
    if (detailRes?.error) pane.error = detailRes.error;
  } catch (error) {
    if (state.automationPane !== pane) return;
    pane.error = errorMessage(error, '读取自主循环日志失败');
  }
  pane.busyId = '';
  refreshAutomationView();
}

/**
 * @param {string} busyId
 * @param {() => Promise<any>} work
 * @param {string} successText
 */
async function runAutomationAction(busyId, work, successText) {
  const pane = ensureAutomationPane();
  if (pane.busyId) return;
  pane.busyId = busyId;
  pane.error = '';
  pane.confirmAction = null;
  refreshAutomationView();
  try {
    const res = await work();
    if (state.automationPane !== pane) return;
    if (res?.error) {
      pane.error = res.error;
    } else {
      setToast(successText, { tone: 'success' });
      await loadAutomation({ force: true });
    }
  } catch (error) {
    if (state.automationPane !== pane) return;
    pane.error = errorMessage(error, '操作失败');
  }
  pane.busyId = '';
  refreshAutomationView();
}

/** @param {string} status */
function renderStatusPill(status) {
  const badge = automationStatusBadge(status);
  return h('span', { class: `auto-badge tone-${badge.tone}` }, badge.label);
}

/**
 * @param {any} pane
 * @param {any} api
 */
function renderConfirmBanner(pane, api) {
  const confirm = pane.confirmAction;
  if (!confirm) return null;
  const text = confirm.kind === 'delete-schedule'
    ? `确认删除定时任务「${confirm.label}」？此操作不可撤销。`
    : `确认立即停止自主循环「${confirm.label}」？`;
  return h('div', { class: 'term-confirm-bar', role: 'alert' },
    h('span', { class: 'term-confirm-text' }, text),
    h('div', { class: 'term-confirm-actions' },
      listen(h('button', {
        type: 'button',
        class: 'term-inline-cancel',
      }, '取消'), 'click', () => {
        pane.confirmAction = null;
        refreshAutomationView();
      }),
      listen(h('button', {
        type: 'button',
        class: 'term-inline-danger',
      }, confirm.kind === 'delete-schedule' ? '确认删除' : '确认停止'), 'click', () => {
        if (confirm.kind === 'delete-schedule') {
          void runAutomationAction(`del:${confirm.id}`, () => api.scheduleDelete({ id: confirm.id }), '已删除定时任务');
        } else {
          void runAutomationAction(`stop:${confirm.id}`, () => api.loopStop({ id: confirm.id }), '已发送停止指令');
        }
      }),
    ),
  );
}

/**
 * @param {any} pane
 * @param {any} api
 */
function renderCreateForm(pane, api) {
  const isSchedule = pane.segment === 'schedules';
  const nameInput = /** @type {HTMLInputElement} */ (h('input', { type: 'text', class: 'auto-input', placeholder: isSchedule ? '任务名称（可选）' : '循环名称（可选）' }));
  const cadenceInput = isSchedule
    ? /** @type {HTMLInputElement} */ (h('input', { type: 'text', class: 'auto-input', value: '15m', placeholder: '频率，如 15m / 1h / 0 9 * * *' }))
    : null;
  const promptInput = /** @type {HTMLTextAreaElement} */ (h('textarea', { class: 'auto-textarea', rows: '3', placeholder: isSchedule ? '定时执行的提示词…' : '自主循环目标提示词…' }));

  return listen(h('form', {
    class: 'auto-form',
  },
  h('div', { class: 'auto-form-title' }, isSchedule ? '新建定时任务' : '启动自主循环'),
  nameInput,
  ...(cadenceInput ? [cadenceInput] : []),
  promptInput,
  h('div', { class: 'auto-actions' },
    ghostButton('取消', () => {
      pane.showCreateForm = false;
      refreshAutomationView();
    }),
    primaryButton(isSchedule ? '创建定时任务' : '启动循环', null, { type: 'submit' }),
  )), 'submit', (/** @type {Event} */ event) => {
    event.preventDefault();
    const prompt = promptInput.value.trim();
    const name = nameInput.value.trim();
    if (!prompt) {
      pane.error = '请输入提示词';
      refreshAutomationView();
      return;
    }
    if (!state.cwd) {
      pane.error = '当前会话没有工作目录，无法创建任务';
      refreshAutomationView();
      return;
    }
    if (isSchedule) {
      const cadence = parseCadenceInput(cadenceInput?.value || '');
      if (!cadence) {
        pane.error = '频率格式无效（示例：15m、1h 或 5 段 Cron 表达式）';
        refreshAutomationView();
        return;
      }
      pane.showCreateForm = false;
      void runAutomationAction('create-schedule', () => api.scheduleCreate({
        ...(name ? { name } : {}),
        prompt,
        cadence,
        target: { type: 'new-agent', config: { provider: 'claude', cwd: state.cwd } },
      }), '已创建定时任务');
    } else {
      pane.showCreateForm = false;
      void runAutomationAction('run-loop', () => api.loopRun({
        ...(name ? { name } : {}),
        prompt,
        cwd: state.cwd,
      }), '已启动自主循环');
    }
  });
}

/**
 * @param {any} pane
 * @param {any} api
 */
function renderSchedulesList(pane, api) {
  if (!pane.schedules.length) {
    return descNode('暂无定时任务。点击上方「+ 新建」可在当前工作区创建。', 'row-desc');
  }
  const list = h('div', { class: 'auto-list' });
  for (const item of pane.schedules) {
    const title = item.name || item.prompt?.slice(0, 42) || item.id;
    const isPaused = item.status === 'paused';
    const selected = pane.selectedScheduleId === item.id;
    const card = h('div', { class: 'auto-card' },
      h('div', { class: 'auto-card-head' },
        h('div', { class: 'auto-card-title' }, title),
        renderStatusPill(item.status),
      ),
      h('div', { class: 'auto-card-meta' }, `${formatCadence(item.cadence)} · 下次：${formatAutomationTime(item.nextRunAt)}`),
      h('div', { class: 'auto-actions' },
        ghostButton(isPaused ? '恢复' : '暂停', () => {
          void runAutomationAction(
            `${isPaused ? 'resume' : 'pause'}:${item.id}`,
            () => (isPaused ? api.scheduleResume({ id: item.id }) : api.schedulePause({ id: item.id })),
            isPaused ? '已恢复定时任务' : '已暂停定时任务',
          );
        }, { disabled: Boolean(pane.busyId) }),
        ghostButton('立即运行', () => {
          void runAutomationAction(`run:${item.id}`, () => api.scheduleRunOnce({ id: item.id }), '已触发单次运行');
        }, { disabled: Boolean(pane.busyId) }),
        ghostButton(selected ? '收起日志' : '日志', () => void inspectSchedule(item.id), { disabled: Boolean(pane.busyId) }),
        listen(h('button', {
          type: 'button',
          class: 'auto-danger-btn',
          disabled: Boolean(pane.busyId),
        }, '删除'), 'click', () => {
          pane.confirmAction = { kind: 'delete-schedule', id: item.id, label: title };
          refreshAutomationView();
        }),
      ),
    );
    if (selected) {
      const logBox = h('div', { class: 'auto-log-box' });
      if (pane.scheduleDetail?.prompt) {
        logBox.append(h('div', { class: 'auto-log-prompt' }, `提示词：${pane.scheduleDetail.prompt}`));
      }
      if (!pane.scheduleRuns.length) {
        logBox.append(h('div', { class: 'auto-log-empty' }, '暂无运行记录'));
      } else {
        for (const rawRun of pane.scheduleRuns.slice(0, 12)) {
          const run = formatScheduleRun(rawRun);
          logBox.append(h('div', { class: 'auto-log-row' },
            h('div', { class: 'auto-log-meta' }, `${run.startedAt} · ${run.status.label}`),
            h('pre', { class: 'auto-log-text' }, run.error || run.output || '（无输出）'),
          ));
        }
      }
      card.append(logBox);
    }
    list.append(card);
  }
  return list;
}

/**
 * @param {any} pane
 * @param {any} _api
 */
function renderLoopsList(pane, _api) {
  if (!pane.loops.length) {
    return descNode('暂无自主循环。点击上方「+ 新建」可在当前工作区启动。', 'row-desc');
  }
  const list = h('div', { class: 'auto-list' });
  for (const item of pane.loops) {
    const title = item.name || item.id;
    const isRunning = item.status === 'running';
    const selected = pane.selectedLoopId === item.id;
    const iterText = item.activeIteration != null ? `第 ${item.activeIteration} 轮` : '未开始';
    const card = h('div', { class: 'auto-card' },
      h('div', { class: 'auto-card-head' },
        h('div', { class: 'auto-card-title' }, title),
        renderStatusPill(item.status),
      ),
      h('div', { class: 'auto-card-meta' }, `${iterText} · 更新：${formatAutomationTime(item.updatedAt)}`),
      h('div', { class: 'auto-actions' },
        ghostButton(selected ? '收起日志' : '详情与日志', () => void inspectLoop(item.id), { disabled: Boolean(pane.busyId) }),
        ...(isRunning ? [listen(h('button', {
          type: 'button',
          class: 'auto-danger-btn',
          disabled: Boolean(pane.busyId),
        }, '停止'), 'click', () => {
          pane.confirmAction = { kind: 'stop-loop', id: item.id, label: title };
          refreshAutomationView();
        })] : []),
      ),
    );
    if (selected) {
      const logBox = h('div', { class: 'auto-log-box' });
      if (pane.loopDetail?.prompt) {
        logBox.append(h('div', { class: 'auto-log-prompt' }, `目标：${pane.loopDetail.prompt}`));
      }
      if (!pane.loopLogs.length) {
        logBox.append(h('div', { class: 'auto-log-empty' }, '暂无日志条目'));
      } else {
        for (const rawEntry of pane.loopLogs.slice(-30)) {
          const entry = formatLoopLogEntry(rawEntry);
          logBox.append(h('div', { class: `auto-log-row level-${entry.level}` },
            h('div', { class: 'auto-log-meta' }, entry.meta),
            h('pre', { class: 'auto-log-text' }, entry.text),
          ));
        }
      }
      card.append(logBox);
    }
    list.append(card);
  }
  return list;
}

/** @param {HTMLElement} container */
export function renderAutomationInto(container) {
  if (state.transport !== 'chisacode' && state.transport !== 'cloud') {
    container.append(noticeNode('当前连接模式不支持自动化任务控制。'));
    return;
  }
  const api = getAutomationClient();
  if (!api) {
    container.append(noticeNode('电脑端尚未连接自动化服务。'));
    return;
  }
  const pane = ensureAutomationPane();
  const root = h('div', { class: 'auto-pane' });

  const toolbar = h('div', { class: 'auto-toolbar' });
  const segs = h('div', { class: 'auto-segments', role: 'tablist' });
  for (const [id, label] of [['schedules', `定时任务 (${pane.schedules.length})`], ['loops', `自主循环 (${pane.loops.length})`]]) {
    segs.append(listen(h('button', {
      type: 'button',
      class: pane.segment === id ? 'auto-seg is-active' : 'auto-seg',
      role: 'tab',
      'aria-selected': String(pane.segment === id),
    }, label), 'click', () => {
      pane.segment = id;
      pane.confirmAction = null;
      pane.showCreateForm = false;
      refreshAutomationView();
    }));
  }
  toolbar.append(
    segs,
    h('div', { class: 'auto-toolbar-btns' },
      ghostButton(pane.loading ? '刷新中…' : '刷新', () => void loadAutomation({ force: true }), { disabled: pane.loading }),
      ghostButton('+ 新建', () => {
        pane.showCreateForm = !pane.showCreateForm;
        pane.confirmAction = null;
        refreshAutomationView();
      }),
    ),
  );
  root.append(toolbar);

  const confirmNode = renderConfirmBanner(pane, api);
  if (confirmNode) root.append(confirmNode);
  if (pane.error) root.append(h('div', { class: 'term-error', role: 'alert' }, pane.error));
  if (pane.showCreateForm) root.append(renderCreateForm(pane, api));

  if (pane.loading && !pane.loaded) {
    root.append(descNode('正在读取定时任务与自主循环…', 'row-desc'));
  } else {
    root.append(pane.segment === 'schedules' ? renderSchedulesList(pane, api) : renderLoopsList(pane, api));
  }

  container.append(root);
}
