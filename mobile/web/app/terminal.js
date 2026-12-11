// app/terminal.js — workspace interactive PTY terminal state & DaemonClient.terminalClient wiring.
// @ts-expect-error -- browser cache-busting query string
import { sessionOwner } from '../ui/session-owner.js?v=20260906-interaction';
import { createTerminalBuffer } from '../ui/terminal-buffer.js';
// @ts-expect-error -- browser cache-busting query string
import { setToast } from './chrome.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { options, state } from './context.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { AppEvents, emit } from './events.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { descNode, noticeNode } from './nodes.js?v=20261117-app-split';

const renderSettings = () => emit(AppEvents.RENDER_SETTINGS);

/** @type {Promise<any> | null} */
let rendererPromise = null;
/** @type {any} */
let rendererModule = null;

/**
 * @param {unknown} error
 * @param {string} fallback
 */
function errorMessage(error, fallback) {
  return error instanceof Error && error.message ? error.message : fallback;
}

function loadTerminalRenderer() {
  if (!rendererPromise) {
    // @ts-expect-error -- browser cache-busting query string
    rendererPromise = import('./terminal-renderer.js?v=20261209-terminal-auto').then(
      ({ detachTerminalRenderer, renderTerminalView, updateTerminalOutputDom }) => {
        rendererModule = { detachTerminalRenderer, renderTerminalView, updateTerminalOutputDom };
        return rendererModule;
      },
    );
  }
  return rendererPromise;
}

function getTerminalClient() {
  const { client } = sessionOwner(state);
  return client?.terminalClient || null;
}

function ensureTerminalPane() {
  if (!state.terminalPane) {
    state.terminalPane = {
      cwd: '',
      terminals: [],
      activeId: '',
      loading: false,
      loaded: false,
      busy: false,
      error: '',
      renaming: false,
      confirmKillId: '',
      buffers: new Map(),
      subscribedIds: new Set(),
      disposeStream: null,
      boundClient: null,
      seq: 0,
    };
  }
  return state.terminalPane;
}

function terminalTabVisible() {
  return state.settingsOpen && state.settingsPane === '工作区' && state.wsTab === 'terminal';
}

function refreshTerminalView() {
  if (terminalTabVisible()) renderSettings();
}

/**
 * @param {any} pane
 * @param {string} terminalId
 */
function ensureBuffer(pane, terminalId) {
  let buf = pane.buffers.get(terminalId);
  if (!buf) {
    buf = createTerminalBuffer();
    pane.buffers.set(terminalId, buf);
  }
  return buf;
}

/**
 * @param {any} pane
 * @param {any} terminalClient
 */
function bindStreamListener(pane, terminalClient) {
  if (pane.boundClient === terminalClient && pane.disposeStream) return;
  if (pane.disposeStream) {
    pane.disposeStream();
    pane.disposeStream = null;
  }
  pane.boundClient = terminalClient;
  if (!terminalClient?.onStreamEvent) return;
  pane.disposeStream = terminalClient.onStreamEvent((/** @type {any} */ event) => {
    if (state.terminalPane !== pane) return;
    const buf = ensureBuffer(pane, event.terminalId);
    if (event.type === 'output') {
      buf.append(event.data);
    } else if (event.type === 'restore') {
      buf.replaceFromRestore(event.data);
    } else if (event.type === 'snapshot') {
      buf.replaceFromSnapshot(event.state);
    }
    if (terminalTabVisible() && pane.activeId === event.terminalId && rendererModule) {
      const updated = rendererModule.updateTerminalOutputDom(options, event.terminalId, buf.getText());
      if (!updated) renderSettings();
    }
  });
}

export function resetTerminalPane() {
  const pane = state.terminalPane;
  if (pane?.disposeStream) {
    pane.disposeStream();
  }
  rendererModule?.detachTerminalRenderer?.();
  state.terminalPane = null;
}

/**
 * @param {any} pane
 * @param {string} terminalId
 */
async function subscribeActiveTerminal(pane, terminalId) {
  const terminalClient = getTerminalClient();
  if (!terminalClient || !terminalId) return;
  bindStreamListener(pane, terminalClient);
  ensureBuffer(pane, terminalId);
  if (pane.subscribedIds.has(terminalId)) return;
  try {
    const res = await terminalClient.subscribeTerminal(terminalId, {
      restore: { mode: 'visible-snapshot', scrollbackLines: 200 },
    });
    if (state.terminalPane !== pane) return;
    if (res?.error) {
      pane.error = res.error;
      refreshTerminalView();
      return;
    }
    pane.subscribedIds.add(terminalId);
  } catch (error) {
    if (state.terminalPane !== pane) return;
    pane.error = errorMessage(error, '订阅终端输出流失败');
    refreshTerminalView();
  }
}

/**
 * @param {any} pane
 * @param {string} cwd
 */
function resetTerminalsForCwd(pane, cwd) {
  pane.cwd = cwd;
  pane.terminals = [];
  pane.activeId = '';
  pane.confirmKillId = '';
  pane.renaming = false;
}

/**
 * @param {any} pane
 * @param {any} res
 */
function applyLoadedTerminals(pane, res) {
  pane.terminals = Array.isArray(res?.terminals) ? res.terminals : [];
  pane.loaded = true;
  const stillExists = pane.activeId && pane.terminals.some((/** @type {any} */ t) => t.id === pane.activeId);
  if (!stillExists) pane.activeId = pane.terminals[0]?.id || '';
  if (pane.activeId) void subscribeActiveTerminal(pane, pane.activeId);
}

async function loadWorkspaceTerminals({ force = false } = {}) {
  const pane = ensureTerminalPane();
  const terminalClient = getTerminalClient();
  const cwd = state.cwd || '';
  if (!terminalClient || !cwd) {
    resetTerminalsForCwd(pane, cwd);
    refreshTerminalView();
    return;
  }
  if (pane.loading && !force) return;
  if (pane.cwd && pane.cwd !== cwd) resetTerminalsForCwd(pane, cwd);
  pane.cwd = cwd;
  bindStreamListener(pane, terminalClient);
  const seq = ++pane.seq;
  pane.loading = true;
  pane.error = '';
  refreshTerminalView();
  try {
    const res = await terminalClient.listTerminals(cwd);
    if (state.terminalPane !== pane || pane.seq !== seq) return;
    applyLoadedTerminals(pane, res);
  } catch (error) {
    if (state.terminalPane !== pane || pane.seq !== seq) return;
    pane.error = errorMessage(error, '无法读取工作区终端列表');
  }
  pane.loading = false;
  refreshTerminalView();
}

export function openTerminalTab() {
  const pane = ensureTerminalPane();
  void loadTerminalRenderer().then(() => {
    refreshTerminalView();
  });
  if (!pane.loaded || pane.cwd !== (state.cwd || '')) {
    void loadWorkspaceTerminals({ force: true });
  } else if (pane.activeId) {
    void subscribeActiveTerminal(pane, pane.activeId);
  }
}

async function createWorkspaceTerminal() {
  const pane = ensureTerminalPane();
  const terminalClient = getTerminalClient();
  const cwd = state.cwd || '';
  if (!terminalClient || !cwd || pane.busy) return;
  pane.busy = true;
  pane.error = '';
  pane.confirmKillId = '';
  refreshTerminalView();
  try {
    const res = await terminalClient.createTerminal(cwd);
    if (state.terminalPane !== pane) return;
    if (res?.error || !res?.terminal) {
      pane.error = res?.error || '创建终端失败';
    } else {
      const term = res.terminal;
      pane.terminals = [...pane.terminals.filter((/** @type {any} */ t) => t.id !== term.id), term];
      pane.activeId = term.id;
      ensureBuffer(pane, term.id);
      await subscribeActiveTerminal(pane, term.id);
      setToast(`已新建终端：${term.title || term.name}`, { tone: 'success' });
    }
  } catch (error) {
    if (state.terminalPane !== pane) return;
    pane.error = errorMessage(error, '创建终端失败');
  }
  pane.busy = false;
  refreshTerminalView();
}

/**
 * @param {string} terminalId
 * @param {string} title
 */
async function renameWorkspaceTerminal(terminalId, title) {
  const pane = ensureTerminalPane();
  const terminalClient = getTerminalClient();
  if (!terminalClient || !terminalId || pane.busy) return;
  pane.busy = true;
  pane.error = '';
  refreshTerminalView();
  try {
    const res = await terminalClient.renameTerminal({ terminalId, title });
    if (state.terminalPane !== pane) return;
    if (!res?.success) {
      pane.error = res?.error || '重命名终端失败';
    } else {
      pane.terminals = pane.terminals.map((/** @type {any} */ t) => (t.id === terminalId ? { ...t, title } : t));
      pane.renaming = false;
      setToast('终端名称已更新', { tone: 'success' });
    }
  } catch (error) {
    if (state.terminalPane !== pane) return;
    pane.error = errorMessage(error, '重命名终端失败');
  }
  pane.busy = false;
  refreshTerminalView();
}

/**
 * @param {string} terminalId
 */
async function killWorkspaceTerminal(terminalId) {
  const pane = ensureTerminalPane();
  const terminalClient = getTerminalClient();
  if (!terminalClient || !terminalId || pane.busy) return;
  pane.busy = true;
  pane.error = '';
  refreshTerminalView();
  try {
    terminalClient.unsubscribeTerminal?.(terminalId);
    pane.subscribedIds.delete(terminalId);
    const res = await terminalClient.killTerminal(terminalId);
    if (state.terminalPane !== pane) return;
    if (res?.success === false) {
      pane.error = '关闭终端失败';
    } else {
      pane.terminals = pane.terminals.filter((/** @type {any} */ t) => t.id !== terminalId);
      pane.buffers.delete(terminalId);
      pane.confirmKillId = '';
      pane.renaming = false;
      pane.activeId = pane.terminals[0]?.id || '';
      if (pane.activeId) void subscribeActiveTerminal(pane, pane.activeId);
      setToast('终端已关闭', { tone: 'success' });
    }
  } catch (error) {
    if (state.terminalPane !== pane) return;
    pane.error = errorMessage(error, '关闭终端失败');
  }
  pane.busy = false;
  refreshTerminalView();
}

/**
 * @param {HTMLElement} container
 */
export function renderTerminalInto(container) {
  if (state.transport !== 'chisacode' && state.transport !== 'cloud') {
    container.append(noticeNode('当前连接模式不支持交互式远程终端。'));
    return;
  }
  const terminalClient = getTerminalClient();
  if (!terminalClient) {
    container.append(noticeNode('电脑端尚未连接终端服务。'));
    return;
  }
  const pane = ensureTerminalPane();
  if (!rendererModule) {
    container.append(descNode('正在加载终端模块…', 'row-desc'));
    void loadTerminalRenderer().then(() => refreshTerminalView());
    return;
  }
  rendererModule.renderTerminalView(container, {
    pane,
    cwd: state.cwd || '',
    busy: pane.busy,
    onCreate: () => void createWorkspaceTerminal(),
    onSelect: (/** @type {string} */ terminalId) => {
      pane.activeId = terminalId;
      pane.confirmKillId = '';
      pane.renaming = false;
      void subscribeActiveTerminal(pane, terminalId);
      refreshTerminalView();
    },
    onRename: (/** @type {string} */ terminalId, /** @type {string} */ title) => void renameWorkspaceTerminal(terminalId, title),
    onRequestKill: (/** @type {string} */ terminalId) => {
      pane.confirmKillId = terminalId;
      pane.renaming = false;
      refreshTerminalView();
    },
    onCancelKill: () => {
      pane.confirmKillId = '';
      refreshTerminalView();
    },
    onConfirmKill: (/** @type {string} */ terminalId) => void killWorkspaceTerminal(terminalId),
    onSendText: (/** @type {string} */ data) => {
      if (pane.activeId) terminalClient.sendInput(pane.activeId, { type: 'input', data });
    },
    onSendRaw: (/** @type {string} */ data) => {
      if (pane.activeId) terminalClient.sendInput(pane.activeId, { type: 'input', data });
    },
    onResize: (/** @type {number} */ cols, /** @type {number} */ rows) => {
      if (pane.activeId) terminalClient.sendInput(pane.activeId, { type: 'resize', rows, cols });
    },
    onRefresh: () => refreshTerminalView(),
  });
}
