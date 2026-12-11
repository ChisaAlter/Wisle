'use strict';

/**
 * Default surface health check for Windows wake/unlock recovery.
 * @param {any} targetWin
 * @param {string} platform
 */
async function defaultCheckSurfaceHealth(targetWin, platform) {
  if (!targetWin || targetWin.isDestroyed?.() || targetWin.webContents?.isCrashed?.()) {
    return false;
  }
  if (platform !== 'win32' || typeof targetWin.webContents?.executeJavaScript !== 'function') {
    return true;
  }
  try {
    const ok = await targetWin.webContents.executeJavaScript(
      'Boolean(document.getElementById("pet")?.width > 0)',
      true,
    );
    return ok === true;
  } catch {
    return false;
  }
}

/**
 * Creates a debounced wake recovery scheduler that verifies transparent
 * surface health before recreating the overlay window.
 * @param {{
 *   isEnabled: () => boolean,
 *   getWindow: () => any,
 *   recreateWindow: () => void,
 *   dbg: (msg: string) => void,
 *   platform?: string,
 *   wakeDebounceMs?: number,
 *   checkSurfaceHealth?: (win: any) => boolean | Promise<boolean>,
 * }} cfg
 */
function createWakeRecovery(cfg) {
  const platform = cfg.platform || process.platform;
  const debounceMs = Number.isFinite(cfg.wakeDebounceMs) ? /** @type {number} */ (cfg.wakeDebounceMs) : 250;
  const checkHealth = cfg.checkSurfaceHealth
    || ((/** @type {any} */ targetWin) => defaultCheckSurfaceHealth(targetWin, platform));
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;

  function cancel() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  /** @param {string} ev */
  function schedule(ev) {
    const current = cfg.getWindow();
    if (!cfg.isEnabled() || !current || current.isDestroyed?.()) { return; }
    cancel();
    const run = () => {
      timer = null;
      const win = cfg.getWindow();
      if (!cfg.isEnabled() || !win || win.isDestroyed?.()) { return; }
      void Promise.resolve(checkHealth(win)).catch(() => false).then((healthy) => {
        if (healthy === false && cfg.isEnabled() && cfg.getWindow() === win && !win.isDestroyed?.()) {
          cfg.dbg(`pet: surface-risk ${ev} unhealthy → recreate`);
          cfg.recreateWindow();
        }
      });
    };
    if (debounceMs <= 0) {
      run();
      return;
    }
    timer = setTimeout(run, debounceMs);
    timer.unref?.();
  }

  return { schedule, cancel };
}

/**
 * Binds screen display-change events to resize the overlay window in place
 * and push the updated display layout without destroying the window.
 * @param {{
 *   screen: any,
 *   surfaceWatch: Array<() => void>,
 *   isEnabled: () => boolean,
 *   getWindow: () => any,
 *   overlayBounds: () => any,
 *   setCachedBounds: (bounds: any) => void,
 *   sendLayout: () => void,
 *   dbg: (msg: string) => void,
 * }} cfg
 */
function bindDisplayResize(cfg) {
  if (!cfg.screen || typeof cfg.screen.on !== 'function') { return; }
  const resizeInPlace = (/** @type {string} */ eventName) => {
    const win = cfg.getWindow();
    if (!cfg.isEnabled() || !win || win.isDestroyed?.()) { return; }
    const bounds = cfg.overlayBounds();
    cfg.dbg(`pet: display ${eventName} → resize ${JSON.stringify(bounds)}`);
    try { win.setBounds(bounds); } catch (error) { console.warn('[desktop-live2d] resize overlay failed', error); }
    try { cfg.setCachedBounds(win.getBounds()); } catch { cfg.setCachedBounds(bounds); }
    cfg.sendLayout();
  };
  for (const eventName of ['display-metrics-changed', 'display-added', 'display-removed']) {
    const handler = () => resizeInPlace(eventName);
    cfg.screen.on(eventName, handler);
    cfg.surfaceWatch.push(() => cfg.screen.removeListener?.(eventName, handler));
  }
}

/**
 * Binds powerMonitor suspend/lock/resume/unlock events to pause and wake hooks.
 * @param {any} powerMonitor
 * @param {Array<() => void>} surfaceWatch
 * @param {() => void} onPause
 * @param {(ev: string) => void} onWake
 */
function bindPowerMonitorEvents(powerMonitor, surfaceWatch, onPause, onWake) {
  if (!powerMonitor || typeof powerMonitor.on !== 'function') return;
  for (const ev of ['suspend', 'lock-screen']) {
    powerMonitor.on(ev, onPause);
    surfaceWatch.push(() => powerMonitor.removeListener?.(ev, onPause));
  }
  for (const ev of ['resume', 'unlock-screen']) {
    const handler = () => onWake(ev);
    powerMonitor.on(ev, handler);
    surfaceWatch.push(() => powerMonitor.removeListener?.(ev, handler));
  }
}

module.exports = { createWakeRecovery, bindDisplayResize, bindPowerMonitorEvents };
