'use strict';

/**
 * Create the single-instance and Dock activation event registrar for the slim
 * launcher. Replaces `bootstrapSingleInstance`'s default `second-instance`
 * listener, so it preserves argv forwarding and `--background` suppression
 * while adding macOS `activate` handling.
 *
 * @param {{ isQuitting?: () => boolean }} [options]
 * @returns {(payload: import('../shared/single-instance-bootstrap').RegisterEventsPayload) => void}
 */
function createLauncherEvents({ isQuitting = () => false } = {}) {
  return ({ app, showForeground, onSecondInstanceArgv }) => {
    if (typeof app.on !== 'function') return;
    app.on('second-instance', (/** @type {unknown} */ _event, /** @type {unknown} */ commandLine) => {
      const nextArgv = Array.isArray(commandLine) ? commandLine : [];
      if (typeof onSecondInstanceArgv === 'function') {
        onSecondInstanceArgv(nextArgv);
      }
      if (nextArgv.includes('--background')) return;
      showForeground();
    });
    app.on('activate', () => {
      if (isQuitting()) return;
      showForeground();
    });
  };
}

/**
 * Whether the slim launcher should quit when all windows are closed.
 *
 * @param {{
 *   platform?: string,
 *   quitting?: boolean,
 *   hasTray?: boolean,
 *   hideOnClose?: boolean,
 * }} options
 * @returns {boolean}
 */
function shouldQuitWithoutWindows({ platform, quitting, hasTray, hideOnClose }) {
  if (quitting) return false;
  if (platform === 'darwin') return false;
  return !hasTray || !hideOnClose;
}

/**
 * Whether the slim launcher must surface its window after cold-start gating
 * because no tray is available to reach a hidden window.
 *
 * @param {{
 *   quitting?: boolean,
 *   hasTray?: boolean,
 *   visible?: boolean,
 *   outcome?: string | null,
 * }} options
 * @returns {boolean}
 */
function needsWindowFallback({ quitting, hasTray, visible, outcome }) {
  if (quitting) return false;
  if (hasTray) return false;
  if (visible) return false;
  return outcome !== 'installer';
}

module.exports = {
  createLauncherEvents,
  shouldQuitWithoutWindows,
  needsWindowFallback,
};
