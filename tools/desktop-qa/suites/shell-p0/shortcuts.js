'use strict';

const {
  sleep,
  waitUntil,
  pageEvalHelpers,
  primaryShortcut,
} = require('../../core');
/** @import { QaRecorder, QaWebContents } from '../../core/page-globals' */

/**
 * Dispatch a native modifier+key chord so Electron's before-input-event shortcut pipeline handles it.
 * @param {QaWebContents} wc
 * @param {{ key: string, code: string, vk: number }} chord
 */
async function sendAccel(wc, { key, code, vk }) {
  const modifier = primaryShortcut.electron;
  if (typeof wc.sendInputEvent === 'function') {
    wc.sendInputEvent({ type: 'keyDown', keyCode: key, modifiers: [modifier] });
    await sleep(30);
    wc.sendInputEvent({ type: 'keyUp', keyCode: key, modifiers: [modifier] });
    return;
  }
  if (wc.debugger && wc.debugger.isAttached()) {
    await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
      type: 'rawKeyDown', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: primaryShortcut.cdp,
    });
    await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
      type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: primaryShortcut.cdp,
    });
  }
}

/**
 * Click an application menu item by label path.
 * @param {string[]} pathLabels
 * @returns {boolean}
 */
function clickMenuItem(pathLabels) {
  const { Menu } = require('electron');
  /** @type {any} */
  let menu = Menu.getApplicationMenu();
  if (!menu) return false;
  for (const label of pathLabels) {
    /** @type {any} */
    const item = menu.items.find((/** @type {{ label?: string }} */ entry) => entry.label === label);
    if (!item) return false;
    if (item.submenu) {
      menu = item.submenu;
      continue;
    }
    if (typeof item.click === 'function') {
      item.click();
      return true;
    }
    return false;
  }
  return false;
}

/**
 * @param {QaWebContents} wc
 * @returns {Promise<boolean | null>}
 */
function surfacesCollapsed(wc) {
  return pageEvalHelpers(wc, () => {
    const frame = document.querySelector('[data-dsh-frame], [class*="frame"]');
    const rightbar = document.querySelector('[data-rightbar-col]');
    if (!frame || !rightbar) return null;
    const attrCollapsed = frame.hasAttribute('data-rightbar-collapsed');
    const width = rightbar.getBoundingClientRect().width;
    if (attrCollapsed && width <= 1) return true;
    if (!attrCollapsed && width > 8) return false;
    return null;
  });
}

/**
 * @param {QaWebContents} wc
 * @returns {Promise<boolean>}
 */
function terminalDrawerOpen(wc) {
  return pageEvalHelpers(wc, ({ dshShown }) => {
    const root = document.querySelector('[data-terminal-owner="drawer"]');
    return Boolean(root && dshShown(root) && root.getBoundingClientRect().height > 8);
  });
}

/**
 * @param {QaWebContents} wc
 * @returns {Promise<boolean>}
 */
function settingsOpen(wc) {
  return pageEvalHelpers(wc, ({ dshDialog }) => Boolean(dshDialog()));
}

/**
 * @param {QaWebContents} wc
 * @returns {Promise<boolean>}
 */
function marketNavCurrent(wc) {
  return pageEvalHelpers(wc, ({ dshShown }) => {
    const nav = document.querySelector('[data-dsh-settings-section="market"]');
    return Boolean(nav && (nav.getAttribute('aria-current') === 'true' || dshShown(nav)));
  });
}

/**
 * Ensure no settings dialog blocks input and both host window and harness webContents hold focus.
 * @param {any} win
 * @param {QaWebContents} wc
 * @param {(() => Promise<void>) | undefined} dismiss
 * @param {number} [timeoutMs]
 * @returns {Promise<{ closed: boolean, focused: boolean }>}
 */
async function ensureShortcutFocus(win, wc, dismiss, timeoutMs = 3_000) {
  const nudge = () => {
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      if (typeof win.moveTop === 'function') win.moveTop();
      win.focus();
    }
    if (wc && (!wc.isDestroyed || !wc.isDestroyed())) {
      if (typeof wc.focus === 'function') wc.focus();
    }
  };
  nudge();
  let closed = await waitUntil(async () => (!(await settingsOpen(wc)) ? true : null), timeoutMs, 100);
  if (!closed && typeof dismiss === 'function') {
    nudge();
    await dismiss();
    closed = await waitUntil(async () => (!(await settingsOpen(wc)) ? true : null), timeoutMs, 100);
  }
  const focused = await waitUntil(async () => {
    const winFocused = !win || win.isDestroyed() ? true : win.isFocused();
    const frameReady = Boolean(wc && (!wc.isDestroyed || !wc.isDestroyed()) && wc.focusedFrame !== null);
    if (winFocused && frameReady) return true;
    nudge();
    return false;
  }, timeoutMs, 100);
  return { closed: Boolean(closed), focused: Boolean(focused) };
}

/**
 * Send a real keyboard chord and verify the target UI state flips cleanly, then restore it.
 * @param {any} win
 * @param {QaWebContents} wc
 * @param {(() => Promise<void>) | undefined} dismiss
 * @param {{ label: string, chord: { key: string, code: string, vk: number }, read: () => Promise<boolean | null>, focusTimeoutMs?: number }} opts
 * @returns {Promise<{ ok: boolean, detail: string }>}
 */
async function probeShortcutToggle(win, wc, dismiss, opts) {
  const focus = await ensureShortcutFocus(win, wc, dismiss, opts.focusTimeoutMs);
  if (!focus.closed || !focus.focused) {
    return {
      ok: false,
      detail: `focus precondition failed; focused=${focus.focused}; dialogClosed=${focus.closed}`,
    };
  }
  const canSend = typeof wc.sendInputEvent === 'function'
    || Boolean(wc.debugger && wc.debugger.isAttached());
  if (!canSend) {
    return { ok: false, detail: 'no keyboard input transport available' };
  }
  const before = await opts.read();
  await sendAccel(wc, opts.chord);
  const flipped = await waitUntil(async () => {
    const current = await opts.read();
    return current !== null && current !== before ? { value: current } : null;
  }, 2_000, 100);
  const after = flipped ? flipped.value : await opts.read();
  const toggled = before !== null && after !== null && after !== before;
  if (toggled) {
    await sendAccel(wc, opts.chord);
    await waitUntil(async () => (await opts.read()) === before, 1_500, 100);
  }
  const suffix = toggled ? '' : `; focused=${focus.focused}; dialogClosed=${focus.closed}`;
  return {
    ok: toggled,
    detail: `before${opts.label}=${before}; after${opts.label}=${after}${suffix}`,
  };
}

/**
 * Verify settings menu shortcut, surfaces toggle chord, and terminal drawer chord.
 * @param {any} win
 * @param {QaWebContents} wc
 * @param {() => Promise<void>} dismiss
 * @param {QaRecorder} rec
 */
async function runShortcutChecks(win, wc, dismiss, rec) {
  const { messages } = require('../../../../src/main/desktop-locale-state').getActiveDesktopLocale();
  const parent = process.platform === 'darwin' ? require('electron').app.name : messages.fileMenu;
  const settingsClicked = clickMenuItem([parent, messages.settingsMenu]);
  const settingsOpened = settingsClicked
    ? await waitUntil(() => settingsOpen(wc).then((open) => (open ? true : null)), 8_000)
    : false;
  rec(
    'shell.shortcut.settings',
    Boolean(settingsOpened),
    settingsClicked ? (settingsOpened ? 'Ctrl+, menu path opened settings' : 'menu click did not open settings') : `Missing menu: ${parent} > ${messages.settingsMenu}`,
  );
  await dismiss();

  const surfacesCheck = await probeShortcutToggle(win, wc, dismiss, {
    label: 'Collapsed',
    chord: { key: '\\', code: 'Backslash', vk: 220 },
    read: () => surfacesCollapsed(wc),
  });
  rec('shell.shortcut.surfaces', surfacesCheck.ok, surfacesCheck.detail);

  const terminalCheck = await probeShortcutToggle(win, wc, dismiss, {
    label: 'Open',
    chord: { key: '`', code: 'Backquote', vk: 192 },
    read: () => terminalDrawerOpen(wc),
  });
  rec('shell.shortcut.terminal', terminalCheck.ok, terminalCheck.detail);
}

module.exports = {
  surfacesCollapsed,
  terminalDrawerOpen,
  settingsOpen,
  marketNavCurrent,
  probeShortcutToggle,
  runShortcutChecks,
};
