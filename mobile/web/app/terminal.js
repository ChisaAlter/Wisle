// app/terminal.js — workspace interactive PTY terminal state & DaemonClient.terminalClient wiring.
// @ts-expect-error -- browser cache-busting query string
import { sessionOwner } from '../ui/session-owner.js?v=20260906-interaction';
import { createTerminalBuffer } from '../ui/terminal-buffer.js';
// @ts-expect-error -- browser cache-busting query string
import { composerOffline, setToast } from './chrome.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { options, state, workspaceBody } from './context.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { AppEvents, emit } from './events.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { descNode, errorNode, noticeNode, primaryButton } from './nodes.js?v=20261117-app-split';

const renderWorkspace = () => emit(AppEvents.RENDER_WORKSPACE);
const UNREGISTERED_TERMINAL = 'Terminal cwd is outside registered workspace directories:';

/** @type {Promise<any> | null} */
let rendererPromise = null;
/** @type {any} */
let rendererModule = null;
let rendererError = '';
let pendingFlushFrame = 0;
/** @type {any} */
let pendingFlushPane = null;
let pendingFlushTerminalId = '';

/**
 * @param {unknown} error
 * @param {string} fallback
 */
function errorMessage(error, fallback) {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (message.startsWith(UNREGISTERED_TERMINAL)) {
    return '桌面端的远程终端尚未授权当前工作区，无法新建终端。';
  }
  if (message === 'Terminal manager not available') return '桌面端的终端服务不可用，请确认桌面端已启动后重试。';
  return message || fallback;
}

function loadTerminalRenderer() {
  if (rendererModule) return Promise.resolve(rendererModule);
  if (!rendererPromise) {
    rendererError = '';
    // @ts-expect-error -- browser cache-busting query string
    rendererPromise = import('./terminal-renderer.js?v=20261209-terminal-auto').then(
      ({ detachTerminalRenderer, renderTerminalView, updateTerminalOutputDom }) => {
        rendererModule = { detachTerminalRenderer, renderTerminalView, updateTerminalOutputDom };
        rendererError = '';
        return rendererModule;
      },
      (error) => {
        rendererPromise = null;
        rendererError = errorMessage(error, '加载终端失败，请检查网络后重试。');
        return null;
      },
    );
  }
  return rendererPromise;
}

function cancelPendingOutputFlush() {
  if (pendingFlushFrame && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(pendingFlushFrame);
  }
  pendingFlushFrame = 0;
  pendingFlushPane = null;
  pendingFlushTerminalId = '';
}

function flushTerminalOutput() {
  const pane = pendingFlushPane;
  const terminalId = pendingFlushTerminalId;
  pendingFlushFrame = 0;
  pendingFlushPane = null;
  pendingFlushTerminalId = '';
  if (!pane || state.terminalPane !== pane || !terminalTabVisible() || pane.activeId !== terminalId || !rendererModule) return;
  const buf = pane.buffers.get(terminalId);
  if (!buf) return;
  const root = workspaceBody || options;
  const updated = rendererModule.updateTerminalOutputDom(root, terminalId, buf.getText());
  if (!updated) renderWorkspace();
}

/**
 * @param {any} pane
 * @param {string} terminalId
 */
function scheduleTerminalOutputFlush(pane, terminalId) {
  pendingFlushPane = pane;
  pendingFlushTerminalId = terminalId;
  if (pendingFlushFrame) return;
  if (typeof requestAnimationFrame === 'function') {
    pendingFlushFrame = requestAnimationFrame(flushTerminalOutput);
  } else {
    flushTerminalOutput();
  }
}

export function detachTerminalView() {
  cancelPendingOutputFlush();
  rendererModule?.detachTerminalRenderer?.();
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
      registration: null,
      commands: new Map(),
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
  return Boolean(state.workspaceOpen) && state.wsTab === 'terminal';
}

function refreshTerminalView() {
  if (terminalTabVisible()) renderWorkspace();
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
  pane.subscribedIds.clear();
  if (!terminalClient?.onStreamEvent) return;
  pane.disposeStream = terminalClient.onStreamEvent((/** @type {any} */ event) => {
    if (state.terminalPane !== pane || pane.boundClient !== terminalClient) return;
    const buf = ensureBuffer(pane, event.terminalId);
    if (event.type === 'output') {
      buf.append(event.data);
    } else if (event.type === 'restore') {
      buf.replaceFromRestore(event.data);
    } else if (event.type === 'snapshot') {
      buf.replaceFromSnapshot(event.state);
    }
    if (terminalTabVisible() && pane.activeId === event.terminalId && rendererModule) {
      scheduleTerminalOutputFlush(pane, event.terminalId);
    }
  });
}

export function resetTerminalPane() {
  const pane = state.terminalPane;
  if (pane?.disposeStream) {
    pane.disposeStream();
  }
  if (pane?.boundClient && pane.boundClient === getTerminalClient() && !composerOffline()) {
    for (const id of pane.subscribedIds) pane.boundClient.unsubscribeTerminal?.(id);
  }
  detachTerminalView();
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
    if (state.terminalPane !== pane || pane.boundClient !== terminalClient) return;
    if (res?.error) throw new Error(res.error);
    if (!Number.isInteger(res?.slot) || res.slot < 0 || res.slot > 255) throw new Error('终端连接异常，请重试。');
    pane.subscribedIds.add(terminalId);
  } catch (error) {
    if (state.terminalPane !== pane || pane.boundClient !== terminalClient || pane.activeId !== terminalId) return;
    pane.error = errorMessage(error, '无法接收终端输出，请检查网络后重试。');
    refreshTerminalView();
  }
}

/**
 * @param {any} pane
 * @param {string} cwd
 */
function resetTerminalsForCwd(pane, cwd) {
  pane.commands.clear();
  pane.buffers.clear();
  pane.registration = null;
  pane.subscribedIds.clear();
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
  if (res?.error) throw new Error(errorMessage(res.error, '无法读取工作区终端列表，请刷新重试。'));
  if (!Array.isArray(res?.terminals) || !res.terminals.every((/** @type {any} */ t) => t?.id)) throw new Error('获取终端列表失败，请刷新重试');
  pane.terminals = res.terminals;
  const ids = new Set(pane.terminals.map((/** @type {any} */ t) => t.id));
  for (const key of pane.commands.keys()) if (!ids.has(key)) pane.commands.delete(key);
  for (const key of pane.buffers.keys()) if (!ids.has(key)) pane.buffers.delete(key);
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
  pane.registration = null;
  refreshTerminalView();
  try {
    const res = await terminalClient.listTerminals(cwd);
    if (state.terminalPane !== pane || pane.seq !== seq) return;
    applyLoadedTerminals(pane, res);
  } catch (error) {
    if (state.terminalPane !== pane || pane.seq !== seq) return;
    pane.error = errorMessage(error, '无法读取工作区终端列表，请刷新重试。');
  }
  pane.loading = false;
  refreshTerminalView();
}

export function openTerminalTab() {
  if (!getTerminalClient()) return;
  const pane = ensureTerminalPane();
  void loadTerminalRenderer().then(() => {
    refreshTerminalView();
  });
  if (!pane.busy && !composerOffline()) void loadWorkspaceTerminals();
}

/**
 * @param {any} client
 * @param {string} cwd
 * @param {{cwd: string, owns: () => boolean}} registration
 */
async function registerTerminalDirectory(client, cwd, registration) {
  if (registration.cwd !== cwd || !registration.owns()) throw new Error('会话目录已变更，请重新确认');
  const receipt = await client.openProject(cwd);
  if (receipt?.error) throw new Error(receipt.error);
  const workspace = receipt?.workspace;
  if (!workspace?.id || (workspace.workspaceDirectory || workspace.projectRootPath) !== cwd) {
    throw new Error('桌面端未确认授权此文件夹，未新建终端。');
  }
}

/**
 * @param {any} pane
 * @param {any} owner
 * @param {any} res
 * @param {() => boolean} current
 */
async function applyCreatedTerminal(pane, owner, res, current) {
  if (res?.error?.startsWith(UNREGISTERED_TERMINAL) && typeof owner.client?.openProject === 'function') {
    // The error message is not a source of workspace paths.
    pane.registration = { cwd: state.cwd, owns: owner.owns };
    return;
  }
  if (res?.error || !res?.terminal?.id) throw new Error(errorMessage(res?.error, '新建终端失败，请重试'));
  const term = res.terminal;
  pane.terminals = [...pane.terminals.filter((/** @type {any} */ t) => t.id !== term.id), term];
  pane.activeId = term.id;
  ensureBuffer(pane, term.id);
  await subscribeActiveTerminal(pane, term.id);
  if (current() && !pane.error) setToast(`已新建终端：${term.title || term.name || term.id.slice(0, 8)}`, { tone: 'success' });
}

/** @param {{cwd: string, owns: () => boolean} | null} [registration] */
async function createWorkspaceTerminal(registration = null) {
  const pane = ensureTerminalPane();
  const owner = sessionOwner(state);
  const terminalClient = getTerminalClient();
  const cwd = state.cwd || '';
  if (!terminalClient || !cwd || pane.busy || pane.loading || composerOffline()) return;
  if (registration && pane.registration !== registration) return;
  const current = () => state.terminalPane === pane && owner.owns() && state.cwd === cwd;
  pane.busy = true;
  pane.error = '';
  pane.confirmKillId = '';
  pane.registration = null;
  pane.renaming = false;
  refreshTerminalView();
  try {
    if (registration) {
      await registerTerminalDirectory(owner.client, cwd, registration);
      if (!current()) return;
    }
    const res = await terminalClient.createTerminal(cwd);
    if (current()) await applyCreatedTerminal(pane, owner, res, current);
  } catch (error) {
    if (current()) pane.error = errorMessage(error, '创建终端失败，请重试。');
  } finally {
    pane.busy = false;
    if (state.terminalPane === pane) refreshTerminalView();
  }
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
      pane.error = res?.error || '重命名终端失败，请重试。';
    } else {
      pane.terminals = pane.terminals.map((/** @type {any} */ t) => (t.id === terminalId ? { ...t, title } : t));
      pane.renaming = false;
      setToast('终端名称已更新', { tone: 'success' });
    }
  } catch (error) {
    if (state.terminalPane !== pane) return;
    pane.error = errorMessage(error, '重命名终端失败，请重试。');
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
    const res = await terminalClient.killTerminal(terminalId);
    if (state.terminalPane !== pane) return;
    if (!res?.success) {
      pane.error = res?.error || '关闭终端失败，请重试。';
    } else {
      pane.subscribedIds.delete(terminalId);
      pane.commands.delete(terminalId);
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
    pane.error = errorMessage(error, '关闭终端失败，请重试。');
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
    container.append(noticeNode(state.transport === 'cloud'
      ? '云端直连暂不支持远程终端，请连接已配对电脑后再试。'
      : '桌面端尚未连接终端服务。'));
    return;
  }
  const pane = ensureTerminalPane();
  if (!rendererModule) {
    if (rendererError) {
      const box = document.createElement('div');
      box.className = 'term-load-error';
      box.append(
        errorNode(rendererError, 'term-load-error-text'),
        primaryButton('重试加载', () => {
          rendererError = '';
          refreshTerminalView();
          void loadTerminalRenderer().then(() => refreshTerminalView());
        }),
      );
      container.append(box);
      return;
    }
    container.append(descNode('正在加载终端…', 'row-desc'));
    void loadTerminalRenderer().then(() => refreshTerminalView());
    return;
  }
  rendererModule.renderTerminalView(container, {
    pane,
    cwd: state.cwd || '',
    busy: pane.busy || pane.loading || composerOffline(),
    onCreate: () => void createWorkspaceTerminal(),
    onRegister: (/** @type {any} */ registration) => void createWorkspaceTerminal(registration),
    onCancelRegistration: () => {
      pane.registration = null;
      refreshTerminalView();
    },
    onSelect: (/** @type {string} */ terminalId) => {
      pane.activeId = terminalId;
      pane.error = '';
      pane.registration = null;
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
      if (composerOffline() || !pane.activeId || state.terminalPane !== pane || getTerminalClient() !== terminalClient) return false;
      try {
        terminalClient.sendInput(pane.activeId, { type: 'input', data });
        return true;
      } catch (error) {
        pane.error = errorMessage(error, '命令未发送，请检查连接');
        refreshTerminalView();
        return false;
      }
    },
    onResize: (/** @type {number} */ cols, /** @type {number} */ rows) => {
      if (!composerOffline() && pane.activeId && state.terminalPane === pane && getTerminalClient() === terminalClient) {
        ensureBuffer(pane, pane.activeId).resize(rows);
        terminalClient.sendInput(pane.activeId, { type: 'resize', rows, cols });
      }
    },
    onRefresh: () => refreshTerminalView(),
  });
  if (composerOffline()) {
    for (const button of container.querySelectorAll('.term-pane button')) button.setAttribute('disabled', '');
  }
}
