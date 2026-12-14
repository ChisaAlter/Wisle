// app/automation.js — Schedules & Autonomous Loops pane backed by DaemonClient.automationCommands.
// @ts-expect-error -- browser cache-busting query string
import { sessionOwner } from '../ui/session-owner.js?v=20260906-interaction';
import {
  automationReceipt,
  automationRows,
  automationStatusBadge,
  formatAutomationTime,
  formatCadence,
  formatLoopLogEntry,
  formatScheduleRun,
  parseCadenceInput,
} from '../ui/automation-model.js';
import { h } from '../ui/dom.js';
// @ts-expect-error -- browser cache-busting query string
import { composerOffline, setToast } from './chrome.js?v=20261117-app-split';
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
      drafts: {},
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
  const schedules = automationRows(schedRes, 'schedules');
  const loops = automationRows(loopRes, 'loops');
  Object.assign(pane, { schedules, loops, loaded: true });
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
    pane.loaded = false;
    pane.error = errorMessage(error, '读取自动化任务失败');
  }
  pane.loading = false;
  refreshAutomationView();
}

export function openAutomationPane() {
  const pane = ensureAutomationPane();
  if (!pane.busyId && !composerOffline()) void loadAutomation();
}

/** @param {string} scheduleId */
async function inspectSchedule(scheduleId) {
  const pane = ensureAutomationPane();
  const api = getAutomationClient();
  if (!api || !scheduleId || pane.busyId) return;
  if (pane.selectedScheduleId === scheduleId) {
    pane.selectedScheduleId = '';
    pane.scheduleDetail = null;
    pane.scheduleRuns = [];
    refreshAutomationView();
    return;
  }
  pane.selectedScheduleId = '';
  pane.scheduleDetail = null;
  pane.scheduleRuns = [];
  pane.busyId = `inspect:${scheduleId}`;
  pane.error = '';
  refreshAutomationView();
  try {
    const [detailRes, logsRes] = await Promise.all([
      api.scheduleInspect({ id: scheduleId }),
      api.scheduleLogs({ id: scheduleId }),
    ]);
    if (state.automationPane !== pane) return;
    pane.scheduleDetail = automationReceipt(detailRes, 'schedule', scheduleId);
    pane.scheduleRuns = automationRows(logsRes, 'runs');
    pane.selectedScheduleId = scheduleId;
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
  if (!api || !loopId || pane.busyId) return;
  if (pane.selectedLoopId === loopId) {
    pane.selectedLoopId = '';
    pane.loopDetail = null;
    pane.loopLogs = [];
    refreshAutomationView();
    return;
  }
  pane.selectedLoopId = '';
  pane.loopDetail = null;
  pane.loopLogs = [];
  pane.busyId = `inspect:${loopId}`;
  pane.error = '';
  refreshAutomationView();
  try {
    const [detailRes, logsRes] = await Promise.all([
      api.loopInspect({ id: loopId }),
      api.loopLogs({ id: loopId }),
    ]);
    if (state.automationPane !== pane) return;
    pane.loopDetail = automationReceipt(detailRes, 'loop', loopId);
    pane.loopLogs = automationRows(logsRes, 'entries');
    pane.selectedLoopId = loopId;
  } catch (error) {
    if (state.automationPane !== pane) return;
    pane.error = errorMessage(error, '读取自主循环日志失败');
  }
  pane.busyId = '';
  refreshAutomationView();
}

/**
 * @param {'schedule'|'loop'|'deleted'} kind
 * @param {() => Promise<any>} work
 * @param {string} successText
 * @param {string} [id] Omitted when creating a task.
 */
async function runAutomationAction(kind, work, successText, id) {
  const pane = ensureAutomationPane();
  if (pane.busyId || pane.loading || composerOffline()) return;
  pane.busyId = id || kind;
  pane.error = '';
  pane.confirmAction = null;
  refreshAutomationView();
  try {
    const res = await work();
    if (state.automationPane !== pane) return;
    const task = automationReceipt(res, kind, id);
    const key = kind === 'loop' ? 'loops' : 'schedules';
    const list = pane[key];
    if (kind === 'deleted') {
      pane.schedules = list.filter((/** @type {any} */ row) => row.id !== id);
    } else {
      const index = list.findIndex((/** @type {any} */ row) => row.id === task.id);
      if (index === -1) list.unshift(task);
      else list[index] = task;
      if (!id) {
        delete pane.drafts[key];
        pane.showCreateForm = false;
      }
    }
    setToast(successText, { tone: 'success' });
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
          void runAutomationAction('deleted', () => api.scheduleDelete({ id: confirm.id }), '已删除定时任务', confirm.id);
        } else {
          void runAutomationAction('loop', () => api.loopStop({ id: confirm.id }), '已发送停止指令', confirm.id);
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
  const owner = sessionOwner(state);
  const cwd = state.cwd;
  const busy = Boolean(pane.busyId);
  const draft = pane.drafts[pane.segment] ??= { name: '', prompt: '', cadence: '15m', runNow: false };
  const nameInput = /** @type {HTMLInputElement} */ (h('input', { type: 'text', class: 'auto-input', value: draft.name, readonly: busy, placeholder: isSchedule ? '任务名称（可选）' : '循环名称（可选）' }));
  const cadenceInput = isSchedule
    ? /** @type {HTMLInputElement} */ (h('input', { type: 'text', class: 'auto-input', value: draft.cadence, readonly: busy, placeholder: '频率，如 15m / 1h / 0 9 * * *' }))
    : null;
  const promptInput = /** @type {HTMLTextAreaElement} */ (h('textarea', { class: 'auto-textarea', rows: '3', readonly: busy, placeholder: isSchedule ? '定时执行的提示词…' : '自主循环目标提示词…' }));
  promptInput.value = draft.prompt;
  const runNow = /** @type {HTMLInputElement} */ (h('input', { type: 'checkbox', checked: draft.runNow, disabled: busy }));
  const submit = primaryButton(isSchedule ? (draft.runNow ? '创建并立即运行' : '创建定时任务') : '启动循环', null, { type: 'submit', disabled: busy });
  nameInput.addEventListener('input', () => { draft.name = nameInput.value; });
  cadenceInput?.addEventListener('input', () => { draft.cadence = cadenceInput.value; });
  promptInput.addEventListener('input', () => { draft.prompt = promptInput.value; });
  runNow.addEventListener('change', () => {
    draft.runNow = runNow.checked;
    submit.textContent = draft.runNow ? '创建并立即运行' : '创建定时任务';
  });

  return listen(h('form', {
    class: 'auto-form',
  },
  h('div', { class: 'auto-form-title' }, isSchedule ? '新建定时任务' : '启动自主循环'),
  descNode(isSchedule ? '在电脑上新建 Claude 任务。Cron 按 UTC 计时。' : '将在电脑上立即启动，使用远程服务的默认执行器。'),
  nameInput,
  ...(cadenceInput ? [cadenceInput, h('label', { class: 'auto-run-now' }, runNow, '创建后立即运行一次')] : []),
  promptInput,
  h('div', { class: 'auto-actions' },
    ghostButton('取消', () => {
      pane.showCreateForm = false;
      pane.error = '';
      refreshAutomationView();
    }, { disabled: busy }),
    submit,
  )), 'submit', (/** @type {Event} */ event) => {
    event.preventDefault();
    if (state.automationPane !== pane || pane.busyId || pane.loading || composerOffline()) return;
    if (!owner.owns() || cwd !== state.cwd) {
      pane.error = '会话目录已变更，请核对后重新提交';
      refreshAutomationView();
      return;
    }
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
      void runAutomationAction('schedule', () => api.scheduleCreate({
        ...(name ? { name } : {}),
        prompt,
        cadence,
        runOnCreate: runNow.checked,
        target: { type: 'new-agent', config: { provider: 'claude', cwd } },
      }), '已创建定时任务');
    } else {
      void runAutomationAction('loop', () => api.loopRun({
        ...(name ? { name } : {}),
        prompt,
        cwd,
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
            'schedule',
            () => (isPaused ? api.scheduleResume({ id: item.id }) : api.schedulePause({ id: item.id })),
            isPaused ? '已恢复定时任务' : '已暂停定时任务',
            item.id,
          );
        }, { disabled: Boolean(pane.busyId) || item.status === 'completed' }),
        ghostButton('立即运行', () => {
          void runAutomationAction('schedule', () => api.scheduleRunOnce({ id: item.id }), '已触发单次运行', item.id);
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
 * @param {any} api
 */
function renderLoopsList(pane, api) {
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
    container.append(noticeNode(state.transport === 'cloud'
      ? '定时任务和自主循环在电脑上运行。连接已配对的电脑后，可以在这里管理任务。'
      : '电脑端尚未连接自动化服务。'));
    return;
  }
  const pane = ensureAutomationPane();
  const root = h('div', { class: 'auto-pane' }, automationToolbar(pane));
  const confirmNode = renderConfirmBanner(pane, api);
  if (confirmNode) root.append(confirmNode);
  if (pane.error) root.append(h('div', { class: 'term-error', role: 'alert' }, pane.error));
  if (pane.showCreateForm) root.append(renderCreateForm(pane, api));

  if (pane.loading && !pane.loaded) {
    root.append(descNode('正在读取定时任务与自主循环…', 'row-desc'));
  } else if (pane.loaded && (!pane.showCreateForm || (pane.segment === 'schedules' ? pane.schedules : pane.loops).length)) {
    root.append(pane.segment === 'schedules' ? renderSchedulesList(pane, api) : renderLoopsList(pane, api));
  }
  if (composerOffline() || pane.loading) {
    for (const button of root.querySelectorAll('button')) button.disabled = true;
  }
  container.append(root);
}

/** @param {any} pane */
function automationToolbar(pane) {
  const toolbar = h('div', { class: 'auto-toolbar' });
  const segs = h('div', { class: 'auto-segments', role: 'tablist' });
  const segments = pane.loaded
    ? [['schedules', '定时任务 (' + pane.schedules.length + ')'], ['loops', '自主循环 (' + pane.loops.length + ')']]
    : [['schedules', '定时任务'], ['loops', '自主循环']];
  for (const [id, label] of segments) {
    segs.append(listen(h('button', {
      type: 'button',
      class: pane.segment === id ? 'auto-seg is-active' : 'auto-seg',
      role: 'tab',
      'aria-selected': String(pane.segment === id),
      disabled: Boolean(pane.busyId),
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
      ghostButton(pane.loading ? '刷新中…' : '刷新', () => void loadAutomation({ force: true }), { disabled: pane.loading || Boolean(pane.busyId) }),
      ghostButton(pane.showCreateForm ? '收起' : '+ 新建', () => {
        pane.showCreateForm = !pane.showCreateForm;
        pane.confirmAction = null;
        refreshAutomationView();
      }, { disabled: !pane.loaded || pane.loading || Boolean(pane.busyId) }),
    ),
  );
  return toolbar;
}
