'use strict';

const LEAVE_FULLSCREEN_TIMEOUT_MS = 1200;
/** @type {WeakSet<Electron.BrowserWindow>} */
const pendingFullscreenMinimizes = new WeakSet();

/**
 * Minimize a window, leaving native fullscreen first when needed.
 * AppKit ignores miniaturize: while an NSWindow sits in a full-screen Space, so
 * fullscreen windows minimize on 'leave-full-screen' with an unref'd timeout
 * fallback and coalesce repeated requests until that one minimize completes.
 *
 * @param {Electron.BrowserWindow | null | undefined} win
 * @param {{ timeoutMs?: number }} [options]
 * @returns {void}
 */
function minimizeWindow(win, { timeoutMs = LEAVE_FULLSCREEN_TIMEOUT_MS } = {}) {
  if (!win || win.isDestroyed() || !win.minimizable) return;
  const target = win;
  if (!target.isFullScreen?.()) {
    // After a caption-classified mousedown, Windows ignores minimize/maximize
    // in the same turn; run on the next tick.
    setImmediate(() => {
      if (!target.isDestroyed() && target.minimizable) target.minimize();
    });
    return;
  }
  if (pendingFullscreenMinimizes.has(target)) return;
  pendingFullscreenMinimizes.add(target);

  let settled = false;
  const timer = setTimeout(finish, timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  target.once('leave-full-screen', onLeaveFullScreen);
  try {
    target.setFullScreen(false);
  } catch {
    finish();
  }

  function onLeaveFullScreen() {
    finish();
  }

  function finish() {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    target.removeListener('leave-full-screen', onLeaveFullScreen);
    pendingFullscreenMinimizes.delete(target);
    if (!target.isDestroyed() && target.minimizable) target.minimize();
  }
}

module.exports = { minimizeWindow };
