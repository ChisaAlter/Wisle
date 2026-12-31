'use strict';

const LEAVE_FULLSCREEN_TIMEOUT_MS = 1200;
/** @type {WeakSet<Electron.BrowserWindow>} */
const pendingFullscreenMinimizes = new WeakSet();

/**
 * Minimize a window, leaving native fullscreen first on macOS.
 * AppKit ignores miniaturize: while an NSWindow sits in a full-screen Space, so
 * macOS fullscreen windows minimize on 'leave-full-screen' with an unref'd
 * timeout fallback and coalesce repeats until that one minimize completes.
 * Other platforms keep native direct minimize so fullscreen restore is unchanged.
 *
 * @param {Electron.BrowserWindow | null | undefined} win
 * @param {{ timeoutMs?: number, platform?: NodeJS.Platform | string }} [options]
 * @returns {void}
 */
function minimizeWindow(win, { timeoutMs = LEAVE_FULLSCREEN_TIMEOUT_MS, platform = process.platform } = {}) {
  if (!win || win.isDestroyed() || !win.minimizable) return;
  const target = win;
  if (platform !== 'darwin' || !target.isFullScreen?.()) {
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
