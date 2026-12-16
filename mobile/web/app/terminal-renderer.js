// app/terminal-renderer.js — lazy-loaded only when the user opens the Terminal tab.
import { h } from '../ui/dom.js';
import { TERMINAL_SHORTCUT_KEYS, computeTerminalGrid } from '../ui/terminal-buffer.js';

const STICKY_BOTTOM_THRESHOLD = 24;

/** @type {ResizeObserver | null} */
let activeResizeObserver = null;
/** @type {AbortController | null} */
let activeAbortController = null;
/** @type {(() => void) | null} */
let activeViewportCleanup = null;
/** @type {{ viewport: HTMLElement, pre: HTMLElement, scrollBottomBtn: HTMLButtonElement, pinnedToBottom: boolean, pendingText: string | null } | null} */
let activeScrollState = null;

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
 * @param {HTMLElement} viewport
 */
function isNearBottom(viewport) {
  return viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= STICKY_BOTTOM_THRESHOLD;
}

/**
 * @param {HTMLElement} viewport
 */
function hasSelectionInside(viewport) {
  const sel = typeof window !== 'undefined' ? window.getSelection?.() : null;
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false;
  const anchor = sel.anchorNode;
  const focus = sel.focusNode;
  return Boolean((anchor && viewport.contains(anchor)) || (focus && viewport.contains(focus)));
}

export function detachTerminalRenderer() {
  if (activeResizeObserver) {
    activeResizeObserver.disconnect();
    activeResizeObserver = null;
  }
  if (activeAbortController) {
    activeAbortController.abort();
    activeAbortController = null;
  }
  if (activeViewportCleanup) {
    activeViewportCleanup();
    activeViewportCleanup = null;
  }
  activeScrollState = null;
}

/**
 * @param {any} model
 */
function buildSessionStrip(model) {
  const { pane, cwd, busy, onCreate, onSelect, onRequestKill, onRefresh } = model;
  const strip = h('div', { class: 'term-strip' });
  const pills = h('div', { class: 'term-pills', role: 'tablist', 'aria-label': '终端会话' });
  for (const term of pane.terminals) {
    const active = term.id === pane.activeId;
    const label = term.title || term.name || term.id.slice(0, 8);
    const pill = listen(h('button', {
      type: 'button',
      class: active ? 'term-pill is-active' : 'term-pill',
      title: label,
      disabled: busy,
      role: 'tab',
      'aria-selected': String(active),
    }), 'click', () => onSelect(term.id));
    if (active) pill.append(h('span', { class: 'term-dot', 'aria-hidden': 'true' }));
    pill.append(h('span', {}, label));
    pills.append(pill);
  }
  const create = listen(h('button', {
    type: 'button',
    class: 'term-new-btn',
    disabled: busy || !cwd || Boolean(pane.registration),
  }, '+ 新建'), 'click', () => onCreate());

  const stripActions = h('div', { class: 'term-strip-actions' });
  if (pane.activeId) {
    stripActions.append(listen(h('button', {
      type: 'button',
      class: 'term-icon-btn',
      title: '重命名终端',
      'aria-label': '重命名当前终端',
      disabled: busy,
    }, '改名'), 'click', () => {
      pane.renaming = !pane.renaming;
      pane.confirmKillId = '';
      onRefresh();
    }));
    stripActions.append(listen(h('button', {
      type: 'button',
      class: 'term-icon-btn is-danger',
      title: '关闭当前终端',
      'aria-label': '关闭当前终端',
      disabled: busy,
    }, '关闭'), 'click', () => onRequestKill(pane.activeId)));
  }
  strip.append(pills, create, stripActions);
  return strip;
}

/**
 * @param {any} pane
 */
function findActiveTerminal(pane) {
  return pane.terminals.find((/** @type {any} */ t) => t.id === pane.activeId);
}

/**
 * @param {any} model
 */
function buildInlineRenameBar(model) {
  const { pane, onRename, onRefresh } = model;
  if (!pane.renaming || !pane.activeId) return null;
  const current = findActiveTerminal(pane);
  const renameInput = /** @type {HTMLInputElement} */ (h('input', {
    type: 'text',
    class: 'term-inline-input',
    value: current?.title || current?.name || '',
    placeholder: '输入新的终端名称…',
    maxlength: '120',
  }));
  return listen(h('form', {
    class: 'term-inline-bar',
  },
  renameInput,
  h('button', { type: 'submit', class: 'term-inline-confirm' }, '保存'),
  listen(h('button', {
    type: 'button',
    class: 'term-inline-cancel',
  }, '取消'), 'click', () => {
    pane.renaming = false;
    onRefresh();
  })), 'submit', (/** @type {Event} */ event) => {
    event.preventDefault();
    const nextTitle = renameInput.value.trim();
    if (nextTitle) onRename(pane.activeId, nextTitle);
  });
}

/**
 * @param {any} model
 */
function buildKillConfirmBar(model) {
  const { pane, onCancelKill, onConfirmKill } = model;
  if (!pane.confirmKillId || pane.confirmKillId !== pane.activeId) return null;
  const current = findActiveTerminal(pane);
  const name = current?.title || current?.name || pane.activeId;
  return h('div', { class: 'term-confirm-bar', role: 'alert' },
    h('span', { class: 'term-confirm-text' }, `确认关闭终端「${name}」并终止其进程？`),
    h('div', { class: 'term-confirm-actions' },
      listen(h('button', { type: 'button', class: 'term-inline-cancel' }, '取消'), 'click', () => onCancelKill()),
      listen(h('button', { type: 'button', class: 'term-inline-danger' }, '确认关闭'), 'click', () => onConfirmKill(pane.activeId)),
    ),
  );
}

/**
 * @param {any} pane
 * @param {string} cwd
 */
function resolveTerminalPlaceholderText(pane, cwd) {
  if (!cwd) return '先打开一个包含工作目录的会话，即可启动远程终端。';
  if (pane.loading && !pane.terminals.length) return '正在连接工作区终端…';
  if (!pane.activeId && (pane.error || pane.registration)) return '';
  if (!pane.activeId) return `当前工作区（${cwd}）暂无运行中的终端。\n点击上方「+ 新建」启动交互式 Shell。`;
  const activeBuffer = pane.buffers.get(pane.activeId);
  return activeBuffer ? activeBuffer.getText() : '';
}

/**
 * @param {any} pane
 * @param {string} cwd
 */
function buildTerminalViewport(pane, cwd) {
  const wrap = h('div', { class: 'term-viewport-wrap' });
  const viewport = /** @type {HTMLElement} */ (h('div', {
    class: 'term-viewport',
    tabindex: '0',
    'aria-label': '远程终端输出',
  }));
  const pre = /** @type {HTMLElement} */ (h('pre', { class: 'term-output', 'data-term-output': pane.activeId || '' }));
  pre.textContent = resolveTerminalPlaceholderText(pane, cwd);
  viewport.append(pre);
  if (pane.activeId) viewport.append(h('span', { class: 'term-cursor', 'aria-hidden': 'true' }));
  const scrollBottomBtn = /** @type {HTMLButtonElement} */ (h('button', {
    type: 'button',
    class: 'term-scroll-bottom',
    hidden: true,
    'aria-label': '回到底部查看最新输出',
  }, '回到底部'));
  wrap.append(viewport, scrollBottomBtn);
  return { wrap, viewport, pre, scrollBottomBtn };
}

/**
 * @param {any} pane
 * @param {(line: string) => boolean} onSendText
 */
function buildTerminalFooter(pane, onSendText) {
  const footer = h('div', { class: 'term-footer' });
  const keyRow = h('div', { class: 'term-keys', role: 'toolbar', 'aria-label': '终端快捷键' });
  for (const key of TERMINAL_SHORTCUT_KEYS) {
    keyRow.append(listen(h('button', {
      type: 'button',
      class: 'term-key',
      disabled: !pane.activeId,
      'data-key': key.label,
    }, key.label), 'click', () => onSendText(key.seq)));
  }
  footer.append(keyRow);

  const cmdInput = /** @type {HTMLInputElement} */ (h('input', {
    type: 'text',
    class: 'term-cmd-input',
    placeholder: pane.activeId ? '输入终端命令…' : '新建终端后即可输入命令…',
    disabled: !pane.activeId,
    autocomplete: 'off',
    autocapitalize: 'off',
    spellcheck: 'false',
  }));
  const terminalId = pane.activeId;
  cmdInput.value = pane.commands.get(terminalId) || '';
  cmdInput.addEventListener('input', () => pane.commands.set(terminalId, cmdInput.value));
  const cmdForm = listen(h('form', {
    class: 'term-cmd-form',
  },
  cmdInput,
  h('button', {
    type: 'submit',
    class: 'term-send-btn',
    disabled: !pane.activeId,
    'aria-label': '发送命令',
  }, '↑')), 'submit', (/** @type {Event} */ event) => {
    event.preventDefault();
    if (!terminalId || terminalId !== pane.activeId) return;
    if (onSendText(`${cmdInput.value}\r`)) {
      cmdInput.value = '';
      pane.commands.delete(terminalId);
    }
  });
  footer.append(cmdForm);
  return footer;
}

/**
 * @param {HTMLElement} viewport
 * @param {(cols: number, rows: number) => void} onResize
 * @param {AbortSignal} signal
 */
function observeTerminalResize(viewport, onResize, signal) {
  let lastCols = 0;
  let lastRows = 0;
  const emitResize = () => {
    if (signal.aborted || viewport.isConnected === false) {
      detachTerminalRenderer();
      return;
    }
    const rect = viewport.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const { cols, rows } = computeTerminalGrid(rect.width, rect.height);
    if (cols !== lastCols || rows !== lastRows) {
      lastCols = cols;
      lastRows = rows;
      onResize(cols, rows);
    }
  };
  let timer = 0;
  const queueResize = () => {
    if (signal.aborted || viewport.isConnected === false) {
      detachTerminalRenderer();
      return;
    }
    clearTimeout(timer);
    timer = window.setTimeout(emitResize, 200);
  };
  if (typeof ResizeObserver === 'function') {
    activeResizeObserver = new ResizeObserver(queueResize);
    activeResizeObserver.observe(viewport);
  }
  window.visualViewport?.addEventListener('resize', queueResize, { signal });
  window.addEventListener('resize', queueResize, { signal });
  const frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(emitResize) : 0;
  activeViewportCleanup = () => {
    if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
    clearTimeout(timer);
  };
}

/**
 * Render the interactive mobile terminal UI into `container`.
 * Matches the approved Stitch design: session strip, dark monospace viewport,
 * and sticky touch shortcut bar + command input.
 * @param {HTMLElement} container
 * @param {any} model
 */
export function renderTerminalView(container, model) {
  detachTerminalRenderer();

  const { pane, cwd, onSendText, onResize } = model;
  const controller = new AbortController();
  activeAbortController = controller;
  const { signal } = controller;

  const root = h('div', { class: 'term-pane' });
  root.append(buildSessionStrip(model));

  const renameBar = buildInlineRenameBar(model);
  if (renameBar) root.append(renameBar);
  const confirmBar = buildKillConfirmBar(model);
  if (confirmBar) root.append(confirmBar);
  const registration = pane.registration;
  if (registration) {
    root.append(h('div', { class: 'term-inline-bar term-register', role: 'group', 'aria-label': '登记工作区' },
      h('strong', {}, '登记工作区并新建终端？'),
      h('span', {}, '远程终端服务尚未登记此目录。登记后，配对设备可以在此目录启动终端并执行命令。'),
      h('code', {}, registration.cwd),
      h('div', { class: 'term-confirm-actions' },
        listen(h('button', { type: 'button', class: 'term-inline-cancel' }, '取消'), 'click', model.onCancelRegistration),
        listen(h('button', { type: 'button', class: 'term-inline-confirm' }, '登记并新建'), 'click', () => model.onRegister(registration)),
      ),
    ));
  }
  if (pane.error) root.append(h('div', { class: 'term-error', role: 'alert' }, pane.error));

  const { wrap, viewport, pre, scrollBottomBtn } = buildTerminalViewport(pane, cwd);
  const scrollState = {
    viewport,
    pre,
    scrollBottomBtn,
    pinnedToBottom: true,
    pendingText: /** @type {string | null} */ (null),
  };
  activeScrollState = scrollState;

  viewport.addEventListener('scroll', () => {
    scrollState.pinnedToBottom = isNearBottom(viewport);
    scrollBottomBtn.hidden = scrollState.pinnedToBottom;
  }, { signal, passive: true });

  scrollBottomBtn.addEventListener('click', () => {
    if (scrollState.pendingText !== null) {
      pre.textContent = scrollState.pendingText;
      scrollState.pendingText = null;
    }
    scrollState.pinnedToBottom = true;
    scrollBottomBtn.hidden = true;
    viewport.scrollTop = viewport.scrollHeight;
  }, { signal });

  document.addEventListener?.('selectionchange', () => {
    if (scrollState.pendingText === null || hasSelectionInside(viewport)) return;
    pre.textContent = scrollState.pendingText;
    scrollState.pendingText = null;
    if (scrollState.pinnedToBottom) viewport.scrollTop = viewport.scrollHeight;
  }, { signal });

  root.append(wrap, buildTerminalFooter(pane, onSendText));
  container.append(root);

  queueMicrotask(() => {
    if (signal.aborted) return;
    viewport.scrollTop = viewport.scrollHeight;
  });

  if (pane.activeId) observeTerminalResize(viewport, onResize, signal);
}

/**
 * Fast-path in-place output update so streaming PTY frames do not rebuild the DOM.
 * @param {HTMLElement} container
 * @param {string} terminalId
 * @param {string} text
 */
export function updateTerminalOutputDom(container, terminalId, text) {
  const pre = container.querySelector(`pre[data-term-output="${CSS.escape(terminalId)}"]`);
  if (!pre) return false;
  const viewport = pre.parentElement;
  if (!viewport || viewport.isConnected === false) {
    detachTerminalRenderer();
    return false;
  }
  const tracked = activeScrollState && activeScrollState.pre === pre ? activeScrollState : null;
  if (tracked && !tracked.pinnedToBottom && hasSelectionInside(viewport)) {
    tracked.pendingText = text;
    tracked.scrollBottomBtn.hidden = false;
    return true;
  }
  const shouldStick = tracked ? tracked.pinnedToBottom : isNearBottom(viewport);
  pre.textContent = text;
  if (tracked) tracked.pendingText = null;
  if (shouldStick) {
    viewport.scrollTop = viewport.scrollHeight;
  } else if (tracked) {
    tracked.scrollBottomBtn.hidden = false;
  }
  return true;
}
