// app/terminal-renderer.js — lazy-loaded only when the user opens the Terminal tab.
import { h } from '../ui/dom.js';
import { TERMINAL_SHORTCUT_KEYS, computeTerminalGrid } from '../ui/terminal-buffer.js';

/** @type {ResizeObserver | null} */
let activeResizeObserver = null;
/** @type {(() => void) | null} */
let activeViewportCleanup = null;

function listen(el, event, fn) {
  el.addEventListener(event, fn);
  return el;
}

export function detachTerminalRenderer() {
  if (activeResizeObserver) {
    activeResizeObserver.disconnect();
    activeResizeObserver = null;
  }
  if (activeViewportCleanup) {
    activeViewportCleanup();
    activeViewportCleanup = null;
  }
}

/**
 * Render the interactive mobile terminal UI into `container`.
 * Matches the approved Stitch design: session strip, dark monospace viewport,
 * and sticky touch shortcut bar + command input.
 */
export function renderTerminalView(container, model) {
  detachTerminalRenderer();

  const {
    pane,
    cwd,
    busy,
    onCreate,
    onSelect,
    onRename,
    onRequestKill,
    onCancelKill,
    onConfirmKill,
    onSendText,
    onSendRaw,
    onResize,
    onRefresh,
  } = model;

  const root = h('div', { class: 'term-pane' });

  // 1. Session switcher strip
  const strip = h('div', { class: 'term-strip' });
  const pills = h('div', { class: 'term-pills', role: 'tablist', 'aria-label': '终端会话' });
  for (const term of pane.terminals) {
    const active = term.id === pane.activeId;
    const label = term.title || term.name || term.id.slice(0, 8);
    const pill = listen(h('button', {
      type: 'button',
      class: active ? 'term-pill is-active' : 'term-pill',
      role: 'tab',
      'aria-selected': String(active),
    }), 'click', () => onSelect(term.id));
    if (active) pill.append(h('span', { class: 'term-dot', 'aria-hidden': 'true' }));
    pill.append(h('span', {}, label));
    pills.append(pill);
  }
  pills.append(listen(h('button', {
    type: 'button',
    class: 'term-new-btn',
    disabled: busy || !cwd,
  }, '+ 新建'), 'click', () => onCreate()));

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
  strip.append(pills, stripActions);
  root.append(strip);

  // Inline rename bar
  if (pane.renaming && pane.activeId) {
    const current = pane.terminals.find((t) => t.id === pane.activeId);
    const renameInput = h('input', {
      type: 'text',
      class: 'term-inline-input',
      value: current?.title || current?.name || '',
      placeholder: '输入新的终端名称…',
      maxlength: '120',
    });
    const renameForm = listen(h('form', {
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
    })), 'submit', (event) => {
      event.preventDefault();
      const nextTitle = renameInput.value.trim();
      if (nextTitle) onRename(pane.activeId, nextTitle);
    });
    root.append(renameForm);
  }

  // Inline destructive confirmation for killing a terminal
  if (pane.confirmKillId && pane.confirmKillId === pane.activeId) {
    const current = pane.terminals.find((t) => t.id === pane.activeId);
    const name = current?.title || current?.name || pane.activeId;
    root.append(h('div', { class: 'term-confirm-bar', role: 'alert' },
      h('span', { class: 'term-confirm-text' }, `确认关闭终端「${name}」并终止其进程？`),
      h('div', { class: 'term-confirm-actions' },
        listen(h('button', { type: 'button', class: 'term-inline-cancel' }, '取消'), 'click', () => onCancelKill()),
        listen(h('button', { type: 'button', class: 'term-inline-danger' }, '确认关闭'), 'click', () => onConfirmKill(pane.activeId)),
      ),
    ));
  }

  if (pane.error) {
    root.append(h('div', { class: 'term-error', role: 'alert' }, pane.error));
  }

  // 2. Dark monospace terminal viewport
  const viewport = h('div', {
    class: 'term-viewport',
    tabindex: '0',
    'aria-label': '远程终端输出',
  });
  const pre = h('pre', { class: 'term-output', 'data-term-output': pane.activeId || '' });
  const activeBuffer = pane.activeId ? pane.buffers.get(pane.activeId) : null;
  if (!cwd) {
    pre.textContent = '先打开一个包含工作目录的会话，即可启动远程终端。';
  } else if (pane.loading && !pane.terminals.length) {
    pre.textContent = '正在连接工作区终端…';
  } else if (!pane.activeId) {
    pre.textContent = `当前工作区（${cwd}）暂无运行中的终端。\n点击上方「+ 新建」启动交互式 Shell。`;
  } else {
    pre.textContent = activeBuffer ? activeBuffer.getText() : '';
  }
  const cursor = h('span', { class: 'term-cursor', 'aria-hidden': 'true' });
  viewport.append(pre);
  if (pane.activeId) viewport.append(cursor);
  root.append(viewport);

  // 3. Sticky mobile touch shortcut bar + command input
  const footer = h('div', { class: 'term-footer' });
  const keyRow = h('div', { class: 'term-keys', role: 'toolbar', 'aria-label': '终端快捷键' });
  for (const key of TERMINAL_SHORTCUT_KEYS) {
    keyRow.append(listen(h('button', {
      type: 'button',
      class: 'term-key',
      disabled: !pane.activeId,
      'data-key': key.label,
    }, key.label), 'click', () => onSendRaw(key.seq)));
  }
  footer.append(keyRow);

  const cmdInput = h('input', {
    type: 'text',
    class: 'term-cmd-input',
    placeholder: pane.activeId ? '输入终端命令…' : '新建终端后即可输入命令…',
    disabled: !pane.activeId,
    autocomplete: 'off',
    autocapitalize: 'off',
    spellcheck: 'false',
  });
  const cmdForm = listen(h('form', {
    class: 'term-cmd-form',
  },
  cmdInput,
  h('button', {
    type: 'submit',
    class: 'term-send-btn',
    disabled: !pane.activeId,
    'aria-label': '发送命令',
  }, '↑')), 'submit', (event) => {
    event.preventDefault();
    if (!pane.activeId) return;
    const line = cmdInput.value;
    cmdInput.value = '';
    onSendText(`${line}\r`);
  });
  footer.append(cmdForm);
  root.append(footer);

  container.append(root);

  // Scroll to bottom and observe viewport/keyboard resize
  queueMicrotask(() => {
    viewport.scrollTop = viewport.scrollHeight;
  });

  if (pane.activeId) {
    let lastCols = 0;
    let lastRows = 0;
    const emitResize = () => {
      const rect = viewport.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const { cols, rows } = computeTerminalGrid(rect.width, rect.height);
      if (cols !== lastCols || rows !== lastRows) {
        lastCols = cols;
        lastRows = rows;
        onResize(cols, rows);
      }
    };
    if (typeof ResizeObserver === 'function') {
      activeResizeObserver = new ResizeObserver(emitResize);
      activeResizeObserver.observe(viewport);
    }
    const onVvResize = () => emitResize();
    window.visualViewport?.addEventListener('resize', onVvResize);
    window.addEventListener('resize', onVvResize);
    activeViewportCleanup = () => {
      window.visualViewport?.removeEventListener('resize', onVvResize);
      window.removeEventListener('resize', onVvResize);
    };
    requestAnimationFrame(emitResize);
  }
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
  pre.textContent = text;
  const viewport = pre.parentElement;
  if (viewport) viewport.scrollTop = viewport.scrollHeight;
  return true;
}
