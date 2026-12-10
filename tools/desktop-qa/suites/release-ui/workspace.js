'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { sleep, waitUntil, pageEvalHelpers, pageScript } = require('../../core');
/** @import { QaWebContents, QaRecorder } from '../../core/page-globals' */

/** @param {string | undefined} workspacePath */
function gitHeadSubject(workspacePath) {
  if (!workspacePath) return '';
  const result = spawnSync('git', ['-C', workspacePath, 'log', '-1', '--pretty=%s'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  return result.status === 0 ? String(result.stdout || '').trim() : '';
}

/** @param {string | undefined} workspacePath */
function gitPorcelain(workspacePath) {
  if (!workspacePath) return '';
  const result = spawnSync('git', ['-C', workspacePath, 'status', '--porcelain'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  return result.status === 0 ? String(result.stdout || '').trim() : '';
}

/** @param {string | undefined} workspacePath */
function dirtyQaNote(workspacePath) {
  if (!workspacePath) return false;
  try {
    fs.writeFileSync(
      path.join(workspacePath, 'note.md'),
      `composer official qa\nline-two\nqa-commit-${Date.now()}\n`,
    );
    return true;
  } catch {
    return false;
  }
}

/** @param {QaWebContents} wc */
async function ensureDebuggerAttached(wc) {
  try {
    if (wc.debugger && !wc.debugger.isAttached()) await wc.debugger.attach('1.3');
  } catch {
    /* already attached or unavailable — sendInputEvent/insertText still work */
  }
}

/** @param {QaWebContents} wc @param {{ x: number, y: number }} box */
async function dispatchPointClick(wc, box) {
  if (typeof wc.sendInputEvent === 'function') {
    wc.sendInputEvent({ type: 'mouseMove', x: box.x, y: box.y });
    wc.sendInputEvent({ type: 'mouseDown', x: box.x, y: box.y, button: 'left', clickCount: 1 });
    wc.sendInputEvent({ type: 'mouseUp', x: box.x, y: box.y, button: 'left', clickCount: 1 });
  }
  if (wc.debugger && wc.debugger.isAttached()) {
    try {
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
        type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1,
      });
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
        type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1,
      });
    } catch {
      /* page click fallback follows */
    }
  }
}

/** @param {QaWebContents} wc @param {string} text @returns {Promise<boolean>} */
async function insertNativeText(wc, text) {
  if (typeof wc.insertText === 'function') {
    await Promise.resolve(wc.insertText(text));
    return true;
  }
  if (wc.debugger && wc.debugger.isAttached()) {
    await wc.debugger.sendCommand('Input.insertText', { text });
    return true;
  }
  return false;
}

/** @param {QaWebContents} wc @param {string} pattern @param {string} value */
async function typeIntoAriaField(wc, pattern, value) {
  const box = /** @type {{ x: number, y: number, w: number, h: number } | null} */ (await pageScript(wc, `
    const dialog = dshDialogNamed('^设置$|^settings$') || dshDialog();
    const card = dialog && dshCustomProviderCard(dialog);
    const el = card && dshField(args.pattern, card);
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
    const r = el.getBoundingClientRect();
    el.focus();
    if (typeof el.select === 'function') el.select();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
  `, { pattern }));
  if (!box || box.w < 1 || box.h < 1) return false;
  await ensureDebuggerAttached(wc);
  await dispatchPointClick(wc, box);
  await pageScript(wc, `
    const dialog = dshDialogNamed('^设置$|^settings$') || dshDialog();
    const card = dialog && dshCustomProviderCard(dialog);
    const el = card && dshField(args.pattern, card);
    if (!el) return false;
    el.click();
    el.focus();
    return true;
  `, { pattern });
  await sleep(40);
  if (!await insertNativeText(wc, value)) {
    await pageScript(wc, `
      const dialog = dshDialogNamed('^设置$|^settings$') || dshDialog();
      const card = dialog && dshCustomProviderCard(dialog);
      const el = card && dshField(args.pattern, card);
      return el ? dshSetValue(el, args.value) : false;
    `, { pattern, value });
  }
  await sleep(80);
  return Boolean(await pageScript(wc, `
    const dialog = dshDialogNamed('^设置$|^settings$') || dshDialog();
    const card = dialog && dshCustomProviderCard(dialog);
    const el = card && dshField(args.pattern, card);
    return Boolean(el && el.value === args.value);
  `, { pattern, value }));
}

/**
 * Real-input fill for a dialog textarea: React controlled components must see
 * trusted input events, so click and insert through the attached debugger
 * (same pattern as the composer) and fall back to dshSetValue only when the
 * debugger is unavailable.
 * @param {QaWebContents} wc
 * @param {string} dialogPattern
 * @param {string} value
 */
async function typeIntoDialogTextarea(wc, dialogPattern, value) {
  const box = /** @type {{ x: number, y: number, w: number, h: number } | null} */ (await pageScript(wc, `
    const dialog = dshDialogNamed(args.dialogPattern);
    const ta = dialog && dialog.querySelector('textarea');
    if (!ta || !dshShown(ta)) return null;
    ta.scrollIntoView({ block: 'center', inline: 'nearest' });
    ta.focus();
    if (typeof ta.select === 'function') ta.select();
    const r = ta.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
  `, { dialogPattern }));
  if (!box || box.w < 1 || box.h < 1) return false;
  await ensureDebuggerAttached(wc);
  await dispatchPointClick(wc, box);
  await pageScript(wc, `
    const dialog = dshDialogNamed(args.dialogPattern);
    const ta = dialog && dialog.querySelector('textarea');
    if (!ta) return false;
    ta.click();
    ta.focus();
    return true;
  `, { dialogPattern });
  await sleep(40);
  if (!await insertNativeText(wc, value)) {
    await pageScript(wc, `
      const dialog = dshDialogNamed(args.dialogPattern);
      const ta = dialog && dialog.querySelector('textarea');
      return ta ? dshSetValue(ta, args.value) : false;
    `, { dialogPattern, value });
  }
  await sleep(80);
  return Boolean(await pageScript(wc, `
    const dialog = dshDialogNamed(args.dialogPattern);
    const ta = dialog && dialog.querySelector('textarea');
    return Boolean(ta && ta.value === args.value);
  `, { dialogPattern, value }));
}

/** @param {QaWebContents} wc */
async function selectComposerAll(wc) {
  if (typeof wc.sendInputEvent === 'function') {
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'A', modifiers: ['control'] });
    wc.sendInputEvent({ type: 'char', keyCode: 'A', modifiers: ['control'] });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'A', modifiers: ['control'] });
  }
  if (wc.debugger && wc.debugger.isAttached()) {
    try {
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
        type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2,
        windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65,
      });
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
        type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2,
        windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65,
      });
    } catch {
      /* page select-all below */
    }
  }
  await pageEvalHelpers(wc, ({ dshComposerInput, dshSelectComposerAll }) => {
    const el = dshComposerInput();
    if (!el) return false;
    dshSelectComposerAll(el);
    return true;
  });
}

/** @param {QaWebContents} wc */
async function pressComposerBackspace(wc) {
  if (typeof wc.sendInputEvent === 'function') {
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' });
  }
  if (wc.debugger && wc.debugger.isAttached()) {
    try {
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
        type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8,
      });
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
        type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8,
      });
    } catch {
      /* ignore */
    }
  }
}

/** @param {QaWebContents} wc @param {string} value @param {number | undefined} [timeoutMs] */
async function typeIntoComposer(wc, value, timeoutMs = undefined) {
  const deadline = timeoutMs == null ? Infinity : Date.now() + timeoutMs;
  const remaining = (/** @type {number} */ cap) => Math.max(0, Math.min(cap, deadline - Date.now()));
  const ready = await waitUntil(() => pageEvalHelpers(wc, ({ dshComposerReady }) => dshComposerReady()), remaining(8_000));
  if (!ready) return false;
  const expected = String(value || '');
  const box = await pageEvalHelpers(wc, ({ dshComposerInput, dshComposerReady }) => {
    const el = dshComposerInput();
    if (!el || !dshComposerReady()) return null;
    el.scrollIntoView({ block: 'nearest' });
    const rect = el.getBoundingClientRect();
    return {
      x: Math.round(rect.x + Math.min(40, rect.width / 2)),
      y: Math.round(rect.y + rect.height / 2),
    };
  });
  if (!box) return false;

  await ensureDebuggerAttached(wc);
  await dispatchPointClick(wc, box);
  await pageEvalHelpers(wc, ({ dshComposerInput }) => {
    const el = dshComposerInput();
    if (!el) return false;
    if (typeof el.click === 'function') el.click();
    el.focus();
    return true;
  });
  await sleep(80);
  const existing = await pageEvalHelpers(wc, ({ dshComposerText }) => dshComposerText());
  if (existing !== expected) {
    await selectComposerAll(wc);
    await sleep(40);
    if (existing) {
      await pressComposerBackspace(wc);
      await sleep(40);
      const leftover = await pageEvalHelpers(wc, ({ dshComposerText }) => dshComposerText());
      if (leftover && leftover !== expected) {
        await selectComposerAll(wc);
        await sleep(20);
        await pressComposerBackspace(wc);
        await sleep(40);
      }
    }
    if (expected) await insertNativeText(wc, expected);
  }
  const written = await waitUntil(async () => {
    const text = await pageEvalHelpers(wc, ({ dshComposerText }) => dshComposerText());
    return text === expected ? true : null;
  }, remaining(2_000));
  if (written) return true;
  if (Date.now() >= deadline) return false;
  return Boolean(await pageScript(wc, 'return dshSetComposerText(args.value);', { value: expected }));
}

/** @param {QaWebContents} wc */
async function clickNewSession(wc) {
  const clicked = await pageEvalHelpers(wc, ({ dshShown }) => {
    const buttons = Array.from(document.querySelectorAll('button')).filter(dshShown);
    const btn = buttons.find((el) => {
      const aria = el.getAttribute('aria-label') || '';
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      return /新建会话|new session in/i.test(aria) || text === '新会话' || text === '新对话';
    });
    if (!btn || btn.disabled) return false;
    btn.click();
    return true;
  });
  if (!clicked) return false;
  await waitUntil(() => pageEvalHelpers(wc, ({ dshComposerReady }) => (dshComposerReady() ? true : null)), 8_000);
  return true;
}

/** @param {QaWebContents} wc @param {string} pattern @param {string | undefined} [rootSelector] */
function clickNamed(wc, pattern, rootSelector = undefined) {
  return pageScript(wc, `
    const root = args.rootSelector ? document.querySelector(args.rootSelector) : document;
    const el = dshFind(args.pattern, root || document);
    if (!el || el.disabled) return false;
    el.click();
    return true;
  `, { pattern, rootSelector: rootSelector || null });
}

/** @param {Electron.WebContents} wc */
async function pressEnter(wc) {
  const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
  await wc.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', ...key });
  await wc.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
}

/** @param {QaWebContents} wc */
async function openComposerModelMenu(wc) {
  const opened = await pageEvalHelpers(wc, ({ composerModelTrigger }) => {
    const trigger = composerModelTrigger();
    if (!trigger || trigger.disabled) return false;
    if (trigger.getAttribute('aria-expanded') !== 'true') trigger.click();
    return true;
  });
  if (!opened) return false;
  return Boolean(await waitUntil(() => pageEvalHelpers(wc, ({ dshShown }) => {
    const menu = document.querySelector('[role="menu"]');
    return menu && dshShown(menu) ? true : null;
  }), 6_000));
}

/** @param {QaWebContents} wc @param {Function | undefined} pressEscape */
async function closeComposerModelMenu(wc, pressEscape) {
  const expanded = await pageEvalHelpers(wc, ({ composerModelTrigger }) => {
    const trigger = composerModelTrigger();
    return Boolean(trigger && trigger.getAttribute('aria-expanded') === 'true');
  });
  if (!expanded) return;
  if (typeof pressEscape === 'function') await pressEscape(wc);
  await sleep(150);
  await pageEvalHelpers(wc, ({ composerModelTrigger }) => {
    const trigger = composerModelTrigger();
    if (trigger && trigger.getAttribute('aria-expanded') === 'true') trigger.click();
    return true;
  });
}

/** @param {QaWebContents} wc @param {number} [timeoutMs] @param {string | null | undefined} [readinessDraft] */
async function waitForComposerIdle(wc, timeoutMs = 10_000, readinessDraft) {
  const deadline = Date.now() + timeoutMs;
  if (readinessDraft != null) {
    const stopped = await waitUntil(() => pageEvalHelpers(wc, ({ dshFind, dshComposerReady, dshComposerSend }) => {
      const stop = dshFind('stop generating|停止生成|deep diving|深潜');
      return dshComposerReady() && dshComposerSend() && (!stop || stop.disabled) ? true : null;
    }), Math.max(0, deadline - Date.now()));
    if (!stopped || !await typeIntoComposer(wc, readinessDraft, Math.max(0, deadline - Date.now()))) return false;
  }
  return Boolean(await waitUntil(() => pageEvalHelpers(wc, ({ dshComposerIdle }) => (dshComposerIdle() ? true : null)),
    Math.max(0, deadline - Date.now())));
}

/** A cleared draft and the matching user bubble prove this send was accepted. */
/** @param {QaWebContents} wc @param {string} text @param {number} [timeoutMs] */
function waitForComposerSubmission(wc, text, timeoutMs = 30_000) {
  return waitUntil(() => pageEvalHelpers(wc, ({ dshShown, dshComposerText, dshComposerReady, dshFind, dshComposerSend }, want) => {
    const echoed = Array.from(document.querySelectorAll('[data-chat-flow-kind="user"]'))
      .some((el) => dshShown(el) && (el.textContent || '').includes(want));
    if (!echoed || dshComposerText() !== '' || !dshComposerReady()) return null;
    const stop = dshFind('stop generating|停止生成|deep diving|深潜');
    if (stop && !stop.disabled) return 'engaged';
    return dshComposerSend() ? 'idle' : null;
  }, text), timeoutMs);
}

/** @param {Electron.WebContents} wc */
function clickComposerSend(wc) {
  return pageEvalHelpers(wc, ({ dshComposerSend }) => {
    const send = dshComposerSend();
    if (!send || send.disabled) return false;
    send.click();
    return true;
  });
}

/** @param {Electron.WebContents} wc @param {Function | undefined} pressEscape */
async function dismissStuckPicker(wc, pressEscape) {
  await pageEvalHelpers(wc, ({ dshDialogNamed, dshShown, dshLabel }) => {
    const dialog = dshDialogNamed('select workspace directory|选择工作区目录');
    if (!dialog) return false;
    const close = Array.from(dialog.querySelectorAll('button')).find((el) =>
      dshShown(el) && /^(open|打开|cancel|取消|close|关闭)$/i.test(dshLabel(el)));
    if (close) {
      close.click();
      return true;
    }
    return false;
  });
  if (typeof pressEscape === 'function') {
    for (let i = 0; i < 4; i += 1) {
      await pressEscape(wc);
      await sleep(100);
    }
  }
  return waitUntil(() => pageEvalHelpers(wc, ({ dshDialogNamed }) =>
    !dshDialogNamed('select workspace directory|选择工作区目录')), 5_000);
}

/**
 * Connect the configured desktop workspace through the in-app directory picker.
 * @param {Electron.WebContents} wc
 * @param {{ workspacePath?: string, pressEscape?: Function }} helpers
 * @param {QaRecorder} rec
 */
async function connectConfiguredWorkspace(wc, helpers, rec) {
  const workspacePath = helpers.workspacePath;
  rec('workspace.path', Boolean(workspacePath), workspacePath || 'missing', true);
  if (!workspacePath) {
    rec('workspace.connected', false, 'helpers.workspacePath missing');
    return false;
  }

  let clicked = await clickNamed(wc, '^add workspace$|^添加工作区$');
  if (!clicked) {
    clicked = await pageScript(wc, `
      const more = document.querySelector('[data-dsh-workspace-more="true"]');
      if (!(more instanceof HTMLElement) || !dshShown(more)) return false;
      more.click();
      return true;
    `);
  }
  rec('workspace.addClicked', Boolean(clicked), '', true);
  await sleep(300);
  await pageEvalHelpers(wc, ({ dshShown, dshLabel }) => {
    const item = /** @type {HTMLElement | undefined} */ (Array.from(document.querySelectorAll('[role="menuitem"]')).find((el) =>
      dshShown(el) && /add workspace|添加工作区/i.test(dshLabel(el))));
    if (!item) return false;
    item.click();
    return true;
  });

  const picker = await waitUntil(() => pageEvalHelpers(wc, ({ dshDialogNamed }) =>
    Boolean(dshDialogNamed('select workspace directory|选择工作区目录'))), 10_000);
  rec('workspace.picker', Boolean(picker), picker ? '' : 'directory picker missing');
  if (!picker) {
    rec('workspace.connected', false, 'picker did not open');
    return false;
  }

  await clickNamed(wc, 'edit path|编辑路径');
  await sleep(250);
  const filled = await pageScript(wc, `
    const dialog = dshDialogNamed('select workspace directory|选择工作区目录');
    if (!dialog) return false;
    const input = Array.from(dialog.querySelectorAll('input, textarea')).find(dshShown)
      || dshFind('edit path|编辑路径', dialog);
    if (!input) return false;
    input.focus();
    return dshSetValue(input, args.path);
  `, { path: workspacePath });
  if (!filled) {
    rec('workspace.connected', false, 'path editor missing');
    return false;
  }
  await pressEnter(wc);
  const openReady = await waitUntil(() => pageScript(wc, `
    const dialog = dshDialogNamed('select workspace directory|选择工作区目录');
    if (!dialog) return null;
    const btn = Array.from(dialog.querySelectorAll('button')).find((el) =>
      dshShown(el) && /^(open|打开)$/i.test(dshLabel(el)) && !el.disabled);
    return Boolean(btn);
  `), 12_000);
  if (openReady) {
    await pageScript(wc, `
      const dialog = dshDialogNamed('select workspace directory|选择工作区目录');
      const btn = dialog && Array.from(dialog.querySelectorAll('button')).find((el) =>
        dshShown(el) && /^(open|打开)$/i.test(dshLabel(el)) && !el.disabled);
      if (!btn) return false;
      btn.click();
      return true;
    `);
  } else {
    await pressEnter(wc);
  }
  let pickerClosed = await waitUntil(() => pageEvalHelpers(wc, ({ dshDialogNamed }) =>
    !dshDialogNamed('select workspace directory|选择工作区目录')), 12_000);
  if (!pickerClosed) {
    await pressEnter(wc);
    pickerClosed = await waitUntil(() => pageEvalHelpers(wc, ({ dshDialogNamed }) =>
      !dshDialogNamed('select workspace directory|选择工作区目录')), 8_000);
  }
  const connected = await waitUntil(() => pageEvalHelpers(wc, ({ dshComposerReady }) => dshComposerReady()), 15_000);
  if (connected && !pickerClosed) {
    pickerClosed = await dismissStuckPicker(wc, helpers.pressEscape);
  }
  rec('workspace.pickerClosed', Boolean(pickerClosed), pickerClosed ? '' : 'picker stayed open', true);
  rec('workspace.connected', Boolean(connected), connected ? workspacePath : 'session still locked');
  return Boolean(connected);
}

module.exports = {
  gitHeadSubject,
  gitPorcelain,
  dirtyQaNote,
  typeIntoAriaField,
  typeIntoDialogTextarea,
  typeIntoComposer,
  clickNewSession,
  clickNamed,
  pressEnter,
  openComposerModelMenu,
  closeComposerModelMenu,
  waitForComposerIdle,
  waitForComposerSubmission,
  clickComposerSend,
  connectConfiguredWorkspace,
};
