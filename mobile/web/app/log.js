// app/log.js — split from app.js (#442).
import { createEventFolder } from '../conversation/fold.js?v=20261028-mobile';
import { queuedMessages } from '../host/projections.js?v=20261028-mobile';
import { resolveLogAnchor } from '../chisacode/timeline.js';
import { clearButtonBusy, buttonBusy } from '../ui/button-busy.js?v=20261021-button-feedback';
import { announce } from '../ui/live-announcer.js';
import { reconcileChildren } from '../ui/keyed-list.js?v=20261028-mobile';
import { createVirtualList } from '../ui/virtual-list.js';
import { hostCall } from '../host/backend.js';
import { hostHistoryPage, mergeOlderHistory } from '../host/history.js?v=20261028-mobile';
import { responseForAction, genericResponse } from '../chisacode/approvals.js';
import { operationError, setToast, showBanner, updateDocumentTitle } from './chrome.js?v=20261117-app-split';
import { approval, approvalActions, approvalCommand, approvalTitle, blankEl, composer, el, jumpBottom, logEl, logList, readonlyNote, state, store } from './context.js?v=20261117-app-split';
import { AppCommands, AppEvents, emit, invoke } from './events.js?v=20261117-app-split';
import { logRowNode, outboxNode, patchLogRowNode, queuePanelNode, reconcileWhaleUiResults } from './log-rows.js?v=20261117-app-split';
import { scheduleNativeSnapshot } from './native.js?v=20261117-app-split';
import { currentReadOnlyReason, historyRequest } from './selectors.js?v=20261117-app-split';

const renderSlashPop = () => emit(AppEvents.RENDER_SLASH_POP);
const openSession = (/** @type {any} */ sessionId = undefined, /** @type {any} */ opts = undefined) => invoke(AppCommands.SESSION_OPEN, sessionId, opts);
const renderDrawer = () => emit(AppEvents.RENDER_DRAWER);
const renderSheet = () => emit(AppEvents.RENDER_SHEET);
const renderBlankHero = (/** @type {any} */ opts = undefined) => emit(AppEvents.RENDER_BLANK_HERO, opts);
const syncApprovalInboxButton = () => emit(AppEvents.HEADER_SYNC_APPROVAL_INBOX);
const answerLegacyApproval = (/** @type {any} */ outcome = undefined, /** @type {any} */ expected = undefined) => invoke(AppCommands.SESSION_ANSWER_LEGACY_APPROVAL, outcome, expected);
const respondToPendingApproval = (/** @type {any} */ pending = undefined, /** @type {any} */ reply = undefined) => invoke(AppCommands.SESSION_RESPOND_APPROVAL, pending, reply);

const eventFolder = createEventFolder();
const virtualList = createVirtualList();
/** @param {any} row */
const rowKey = (row) => `${row.role}:${row.id}`;
const nodeToKey = new WeakMap();
const observedNodes = new Set();

let folderSessionId = '';
/** @type {any[]} */
let lastRenderedRows = [];
/** @type {{ start: number, end: number, topHeight: number, bottomHeight: number, totalHeight: number, virtualized: boolean } | null} */
let lastWindow = null;

/** @type {HTMLDivElement | null} */
let topSpacer = null;
/** @type {HTMLDivElement | null} */
let bottomSpacer = null;

/** @param {'top' | 'bottom'} which */
function ensureSpacer(which) {
  if (which === 'top') {
    if (!topSpacer) {
      topSpacer = document.createElement('div');
      topSpacer.className = 'log-spacer';
      topSpacer.setAttribute('aria-hidden', 'true');
    }
    return topSpacer;
  }
  if (!bottomSpacer) {
    bottomSpacer = document.createElement('div');
    bottomSpacer.className = 'log-spacer';
    bottomSpacer.setAttribute('aria-hidden', 'true');
  }
  return bottomSpacer;
}

const rowResizeObserver = typeof ResizeObserver === 'function'
  ? new ResizeObserver((entries) => {
    if (logEl.classList.contains('hidden')) return;
    const wasAtBottom = (logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight) <= 48;
    let aboveDelta = 0;
    let anyChanged = false;
    for (const entry of entries) {
      const target = /** @type {HTMLElement} */ (entry.target);
      const key = nodeToKey.get(target);
      if (!key) continue;
      const measured = entry.borderBoxSize?.[0]?.blockSize || entry.contentRect?.height || target.offsetHeight;
      const res = virtualList.measure(key, measured);
      if (res.changed) {
        anyChanged = true;
        if (!wasAtBottom && res.delta !== 0 && target.isConnected && target.offsetTop + target.offsetHeight <= logEl.scrollTop + 4) {
          aboveDelta += res.delta;
        }
      }
    }
    if (!anyChanged) return;
    if (wasAtBottom) {
      logEl.scrollTop = logEl.scrollHeight;
    } else if (aboveDelta !== 0) {
      logEl.scrollTop += aboveDelta;
    }
    syncJumpBottom();
  })
  : null;

/**
 * @param {any[]} rowNodes
 * @param {any[]} sliceRows
 */
function observeMountedRows(rowNodes, sliceRows) {
  const active = new Set();
  for (let i = 0; i < rowNodes.length; i += 1) {
    const node = rowNodes[i];
    const key = rowKey(sliceRows[i]);
    nodeToKey.set(node, key);
    active.add(node);
    if (rowResizeObserver && !observedNodes.has(node)) {
      rowResizeObserver.observe(node);
      observedNodes.add(node);
    }
  }
  if (rowResizeObserver && observedNodes.size > active.size) {
    for (const node of observedNodes) {
      if (!active.has(node)) {
        rowResizeObserver.unobserve(node);
        observedNodes.delete(node);
      }
    }
  }
}

/** @param {number} scrollTop */
function capturePreserveAnchor(scrollTop) {
  for (const child of logEl.children) {
    const elChild = /** @type {HTMLElement} */ (child);
    const key = nodeToKey.get(elChild);
    if (!key) continue;
    const bottom = elChild.offsetTop + elChild.offsetHeight;
    if (bottom > scrollTop) {
      return { key, viewportOffset: elChild.offsetTop - scrollTop };
    }
  }
  return null;
}

/** @param {string} targetKey */
function findMountedNodeByKey(targetKey) {
  for (const child of logEl.children) {
    if (nodeToKey.get(child) === targetKey) return /** @type {HTMLElement} */ (child);
  }
  return null;
}

function hideReasoningRows(rows) {
  return rows
    .filter((row) => row.role !== 'reasoning')
    .map((row) => (row.role === 'turn-process' ? { ...row, rows: row.rows.filter((child) => child.role !== 'reasoning') } : row))
    .filter((row) => row.role !== 'turn-process' || row.rows.length);
}

function visibleLogRows() {
  if (folderSessionId !== state.sessionId) {
    folderSessionId = state.sessionId;
    eventFolder.reset();
    virtualList.reset();
    if (rowResizeObserver) rowResizeObserver.disconnect();
    observedNodes.clear();
    lastRenderedRows = [];
    lastWindow = null;
  }
  const grouped = eventFolder.foldAndGroup(state.events, { running: state.running === true ? true : null });
  const rows = reconcileWhaleUiResults(state.sessionId, grouped);
  return store.showReasoning ? rows : hideReasoningRows(rows);
}

let logTail = '';

let logUnseen = false;

/** @type {HTMLButtonElement | null} */
let olderBtn = null;
function ensureOlderBtn() {
  if (!olderBtn) {
    olderBtn = document.createElement('button');
    olderBtn.type = 'button';
    olderBtn.className = 'load-older';
    olderBtn.textContent = '加载更早消息';
    olderBtn.addEventListener('click', () => loadOlderMessages());
  }
  return olderBtn;
}

function syncJumpBottom() {
  const distance = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight;
  const away = !logEl.classList.contains('hidden') && distance > 160;
  if (!away) logUnseen = false;
  jumpBottom.classList.toggle('hidden', !away);
  jumpBottom.toggleAttribute('data-unseen', away && logUnseen);
  jumpBottom.setAttribute('aria-label', away && logUnseen ? '有新消息，回到最新' : '回到最新消息');
}

/** In-log placeholder when the open session's timeline fetch failed. */
function timelineErrorNode() {
  const node = document.createElement('div');
  node.className = 'timeline-error';
  const text = document.createElement('p');
  text.className = 'log-error';
  text.textContent = `载入会话失败：${state.timelineError}`;
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'ghost-btn';
  retry.textContent = '重试';
  retry.addEventListener('click', () => {
    if (state.toastTone === 'error') setToast('');
    showBanner('');
    const subagent = state.subagentRow
      ? {
        parentSessionId: state.subagentRow.parentSessionId,
        mode: state.subagentRow.subagentMode,
        label: state.subagentRow.projections?.values?.title || '',
      }
      : null;
    openSession(state.sessionId, subagent ? { subagent } : {}).catch((/** @type {any} */ error) => showBanner(error?.message || '电脑没有响应'));
  });
  node.append(text, retry);
  return node;
}

/**
 * @param {any[]} rows
 * @param {string} resolved
 * @param {number} prevTop
 * @param {{ key: string, viewportOffset: number } | null} preserveAnchor
 */
function resolveTargetScrollTop(rows, resolved, prevTop, preserveAnchor) {
  if (resolved !== 'preserve' || !preserveAnchor) return prevTop;
  const anchorIdx = rows.findIndex((/** @type {any} */ row) => rowKey(row) === preserveAnchor.key);
  if (anchorIdx < 0) return prevTop;
  return Math.max(0, virtualList.estimateOffset(rows, anchorIdx, rowKey) - preserveAnchor.viewportOffset);
}

/**
 * @param {any[]} rows
 * @param {string} resolved
 * @param {number} targetScrollTop
 */
function computeVirtualWindow(rows, resolved, targetScrollTop) {
  const viewportHeight = logEl.clientHeight || (typeof window !== 'undefined' ? window.innerHeight : 0) || 0;
  return virtualList.computeWindow(rows, {
    key: rowKey,
    scrollTop: targetScrollTop,
    clientHeight: viewportHeight,
    anchor: resolved === 'bottom' ? 'bottom' : 'hold',
  });
}

/**
 * @param {any[]} rowNodes
 * @param {any[]} queue
 * @param {{ topHeight: number, bottomHeight: number }} win
 */
function assembleLogNodes(rowNodes, queue, win) {
  /** @type {any[]} */
  const nodes = [];
  if (['chisacode', 'cloud'].includes(state.transport) && state.timelinePage.hasOlder) {
    const older = ensureOlderBtn();
    older.disabled = state.timelineLoadingOlder;
    buttonBusy(older, state.timelineLoadingOlder, { label: '加载中…' });
    nodes.push(older);
  }
  if (win.topHeight > 0) {
    const spacer = ensureSpacer('top');
    spacer.style.height = `${win.topHeight}px`;
    nodes.push(spacer);
  }
  nodes.push(...rowNodes);
  if (win.bottomHeight > 0) {
    const spacer = ensureSpacer('bottom');
    spacer.style.height = `${win.bottomHeight}px`;
    nodes.push(spacer);
  }
  nodes.push(...state.outbox.map(outboxNode));
  if (queue.length) nodes.push(queuePanelNode(queue));
  return nodes;
}

/**
 * @param {string} resolved
 * @param {{ key: string, viewportOffset: number } | null} preserveAnchor
 * @param {number} prevTop
 * @param {number} prevHeight
 */
function applyLogScrollAnchor(resolved, preserveAnchor, prevTop, prevHeight) {
  if (resolved === 'preserve') {
    const anchorNode = preserveAnchor ? findMountedNodeByKey(preserveAnchor.key) : null;
    logEl.scrollTop = anchorNode && preserveAnchor
      ? Math.max(0, anchorNode.offsetTop - preserveAnchor.viewportOffset)
      : prevTop + (logEl.scrollHeight - prevHeight);
    return;
  }
  logEl.scrollTop = resolved === 'hold' ? prevTop : logEl.scrollHeight;
}

/**
 * @param {{ anchor?: 'auto' | 'bottom' | 'preserve' | 'hold' }} options
 * 'preserve' keeps the visual scroll position across a prepend (load-older),
 * 'bottom' follows the newest message, 'hold' keeps scrollTop as-is across an
 * append, and 'auto' (default) resolves to 'bottom' only when the viewport
 * was already at the bottom — stream events must not pull a user reading
 * history back down.
 */
export function renderLog({ anchor = 'auto' } = {}) {
  // The session row's live `running` beats the event log while a turn is
  // streaming (mux status frames land before the closing history pull).
  const rows = visibleLogRows();
  const queue = queuedMessages(state.sessionValues);
  const content = rows.length + state.outbox.length + queue.length;
  const placeholder = Boolean(state.timelineError) || state.timelineLoading;
  blankEl.classList.toggle('hidden', content > 0 || placeholder);
  logEl.classList.toggle('hidden', content === 0 && !placeholder);
  const prevHeight = logEl.scrollHeight;
  const prevTop = logEl.scrollTop;
  const resolved = resolveLogAnchor({
    anchor,
    scrollTop: prevTop,
    scrollHeight: prevHeight,
    clientHeight: logEl.clientHeight,
  });
  /** @type {{ key: string, viewportOffset: number } | null} */
  let preserveAnchor = null;
  clearButtonBusy(logEl);
  logEl.classList.toggle('surface-busy', state.timelineLoading && !rows.length);
  logEl.setAttribute('aria-busy', String(state.timelineLoading));
  /** @type {any[]} */
  let nodes;
  if (state.timelineError) {
    nodes = [timelineErrorNode()];
  } else {
    if (resolved === 'preserve') preserveAnchor = capturePreserveAnchor(prevTop);
    const targetScrollTop = resolveTargetScrollTop(rows, resolved, prevTop, preserveAnchor);
    const win = computeVirtualWindow(rows, resolved, targetScrollTop);
    // Unchanged rows keep their nodes; active .assistant rows patch in place.
    const rowNodes = logList.nodes(rows.slice(win.start, win.end), {
      key: rowKey,
      build: (/** @type {any} */ row) => logRowNode(row),
      patch: (/** @type {any} */ node, /** @type {any} */ row) => patchLogRowNode(node, row),
    });
    observeMountedRows(rowNodes, rows.slice(win.start, win.end));
    nodes = assembleLogNodes(rowNodes, queue, win);
    lastRenderedRows = rows;
    lastWindow = win;
  }
  reconcileChildren(logEl, nodes);
  renderBlankHero({ empty: rows.length === 0 });
  scheduleNativeSnapshot();
  const tail = `${rows.length}:${rows.at(-1)?.id || ''}:${rows.at(-1)?.text?.length || 0}:${state.outbox.length}:${queue.length}`;
  if (tail !== logTail && resolved === 'hold' && logTail) logUnseen = true;
  logTail = tail;
  if (content) applyLogScrollAnchor(resolved, preserveAnchor, prevTop, prevHeight);
  syncJumpBottom();
  updateDocumentTitle();
}

export async function loadOlderMessages() {
  const paired = state.chisacode || state.cloud;
  const sessionId = state.sessionId;
  const page = state.timelinePage;
  if (!paired || !sessionId || !page.hasOlder || state.timelineLoadingOlder) return;
  state.timelineLoadingOlder = true;
  renderLog({ anchor: 'preserve' });
  try {
    const payload = await hostCall(paired.client, 'session.history', historyRequest(sessionId, {
      beforeSeq: page.beforeSeq,
    }));
    if ((state.chisacode || state.cloud) !== paired || state.sessionId !== sessionId) return;
    const older = hostHistoryPage(payload);
    state.events = mergeOlderHistory(older.events, state.events);
    state.timelinePage = { hasOlder: older.hasOlder, beforeSeq: older.beforeSeq };
    state.timelineLoadingOlder = false;
    renderLog({ anchor: 'preserve' });
  } catch (error) {
    if ((state.chisacode || state.cloud) !== paired || state.sessionId !== sessionId) return;
    state.timelineLoadingOlder = false;
    renderLog({ anchor: 'preserve' });
    state.banner = `无法加载更早消息：${error?.message || '电脑没有响应'}`;
    operationError(state.banner, loadOlderMessages);
  }
}

function approvalActionButton(label, className, onClick, actionId) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.textContent = label;
  button.dataset.approvalAction = actionId;
  button.addEventListener('click', onClick);
  return button;
}

let lastAnnouncedApprovalKey = '';

/** @param {any} pending */
function announcePendingApproval(pending) {
  if (!pending) {
    lastAnnouncedApprovalKey = '';
    return;
  }
  const titleText = pending.title || '需要审批';
  const commandText = pending.command || '';
  const totalPending = state.pendingApprovals.length;
  const approvalId = pending.id || pending.requestId || pending.eventId || `${titleText}\0${commandText}`;
  const approvalKey = `${approvalId}:${totalPending}`;
  if (approvalKey === lastAnnouncedApprovalKey) return;
  lastAnnouncedApprovalKey = approvalKey;
  const parts = ['等待审批', titleText];
  if (totalPending > 1) parts.push(`1 / ${totalPending}`);
  announce(parts.join(' · '), { politeness: 'assertive', dedupeKey: approvalKey });
}

/**
 * The composer area is one of: read-only note (subagent/archived), the first
 * pending daemon approval (with the daemon's own action list), or the
 * composer form.
 */
export function renderApproval() {
  const readOnly = currentReadOnlyReason();
  const activePending = state.pendingApprovals.find((/** @type {any} */ item) => !item.sessionId || item.sessionId === state.sessionId) || null;
  const pending = readOnly ? null : activePending;
  readonlyNote.textContent = readOnly;
  readonlyNote.classList.toggle('hidden', !readOnly);
  composer.classList.toggle('hidden', Boolean(pending) || Boolean(readOnly));
  approval.classList.toggle('hidden', !pending);
  if ((pending || readOnly) && (state.pickerSheet || state.attachOpen)) {
    state.pickerSheet = ''; state.pickerPage = ''; state.attachOpen = false;
    renderSheet();
  }
  // Always re-render the slash popup: it must hide itself when an approval
  // arrives mid-typing and may return once the approval resolves.
  renderSlashPop();
  syncApprovalInboxButton();
  scheduleNativeSnapshot();
  updateDocumentTitle();
  announcePendingApproval(pending);
  renderDrawer();
  if (state.approvalInboxOpen) renderSheet();
  if (!pending) return;
  approvalTitle.textContent = pending.title || '需要审批';
  approvalCommand.textContent = pending.command || '';
  el('approval-error').textContent = '';
  el('approval-error').classList.add('hidden');
  const buttons = [];
  if (pending.legacy) {
    buttons.push(
      approvalActionButton('拒绝', 'ghost-btn', () => {
        answerLegacyApproval('rejected', pending).catch((error) => showBanner(error.message));
      }, 'rejected'),
      approvalActionButton('允许一次', 'primary-btn', () => {
        answerLegacyApproval('allowed-once', pending).catch((error) => showBanner(error.message));
      }, 'allowed-once'),
    );
  } else if (pending.actions.length) {
    // Render exactly the daemon's action list — labels, order, and variants.
    for (const action of pending.actions) {
      const className = action.variant === 'primary'
        ? 'primary-btn'
        : action.variant === 'danger' ? 'danger-btn' : 'ghost-btn';
      buttons.push(approvalActionButton(action.label, className, () => {
        respondToPendingApproval(pending, responseForAction(action))
          .catch((error) => showBanner(error.message));
      }, action.id));
    }
  } else {
    buttons.push(
      approvalActionButton('拒绝', 'ghost-btn', () => {
        respondToPendingApproval(pending, genericResponse('deny'))
          .catch((error) => showBanner(error.message));
      }, 'deny'),
      approvalActionButton('允许一次', 'primary-btn', () => {
        respondToPendingApproval(pending, genericResponse('allow'))
          .catch((error) => showBanner(error.message));
      }, 'allow'),
    );
  }
  for (const button of buttons) {
    button.disabled = Boolean(pending.responding);
    buttonBusy(button, pending.responding && button.dataset.approvalAction === pending.respondingAction);
  }
  clearButtonBusy(approvalActions);
  approvalActions.replaceChildren(...buttons);
  renderDrawer();
}

function syncVirtualWindowOnScroll() {
  if (!lastRenderedRows.length || state.timelineError || logEl.classList.contains('hidden')) return;
  const win = virtualList.computeWindow(lastRenderedRows, {
    key: rowKey,
    scrollTop: logEl.scrollTop,
    clientHeight: logEl.clientHeight,
    anchor: 'hold',
  });
  if (
    lastWindow
    && win.start === lastWindow.start
    && win.end === lastWindow.end
    && win.topHeight === lastWindow.topHeight
    && win.bottomHeight === lastWindow.bottomHeight
  ) {
    return;
  }
  const prevTop = logEl.scrollTop;
  const nodes = [];
  if (['chisacode', 'cloud'].includes(state.transport) && state.timelinePage.hasOlder) {
    const older = ensureOlderBtn();
    older.disabled = state.timelineLoadingOlder;
    nodes.push(older);
  }
  if (win.topHeight > 0) {
    const spacer = ensureSpacer('top');
    spacer.style.height = `${win.topHeight}px`;
    nodes.push(spacer);
  }
  const slice = lastRenderedRows.slice(win.start, win.end);
  const rowNodes = logList.nodes(slice, {
    key: rowKey,
    build: (/** @type {any} */ row) => logRowNode(row),
    patch: (/** @type {any} */ node, /** @type {any} */ row) => patchLogRowNode(node, row),
  });
  observeMountedRows(rowNodes, slice);
  nodes.push(...rowNodes);
  if (win.bottomHeight > 0) {
    const spacer = ensureSpacer('bottom');
    spacer.style.height = `${win.bottomHeight}px`;
    nodes.push(spacer);
  }
  nodes.push(...state.outbox.map(outboxNode));
  const queue = queuedMessages(state.sessionValues);
  if (queue.length) nodes.push(queuePanelNode(queue));
  lastWindow = win;
  reconcileChildren(logEl, nodes);
  logEl.scrollTop = prevTop;
}

let jumpFrame = 0;

logEl.addEventListener('scroll', () => {
  if (jumpFrame) return;
  jumpFrame = requestAnimationFrame(() => {
    jumpFrame = 0;
    syncVirtualWindowOnScroll();
    syncJumpBottom();
  });
}, { passive: true });

jumpBottom.addEventListener('click', () => {
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  logUnseen = false;
  if (lastWindow && lastWindow.end < lastRenderedRows.length) {
    renderLog({ anchor: 'bottom' });
  } else {
    logEl.scrollTo({ top: logEl.scrollHeight, behavior: reduced ? 'auto' : 'smooth' });
  }
});
