'use strict';

const { sleep, makeRecorder } = require('../../core');
const { trayMenuTemplate } = require('../../../../src/main/tray-menu');
const {
  surfacesCollapsed,
  probeShortcutToggle,
  runShortcutChecks,
} = require('./shortcuts');
const {
  runWindowControlChecks,
  runTrayChecks,
  runCloseQuitAndPersistWrite,
} = require('./window-tray');
const {
  PERSIST_STEPS,
  countSessionJsonl,
  runPersistQa,
  assertPersistQaResult,
} = require('./persist');
const {
  RECOVERY_STEPS,
  runRecoveryQa,
  assertRecoveryQaResult,
} = require('./recovery');
/** @import { QaStep, QaWebContents } from '../../core/page-globals' */

const SHELL_P0_STEPS = Object.freeze([
  'shell.shortcut.settings',
  'shell.shortcut.surfaces',
  'shell.shortcut.terminal',
  'shell.window.maximizeRestore',
  'shell.window.minimizeRestore',
  'shell.window.controlsClickable',
  'shell.desk.closeToTray',
  'shell.desk.trayShow',
  'shell.desk.trayOpenLauncher',
  'shell.desk.traySettings',
  'shell.desk.trayMarketplace',
  'shell.desk.noExtraWindow',
  'shell.desk.closeWouldQuit',
  'shell.desk.trayLabels',
  'shell.persist.write',
]);

/**
 * Drive desktop-shell P0s that the page walk cannot see: shortcuts, window
 * chrome, close-to-tray, tray callbacks, and a persist marker.
 * @param {QaWebContents} wc
 * @param {any} helpers
 */
async function runShellP0Qa(wc, helpers) {
  /** @type {QaStep[]} */
  const steps = [];
  const rec = makeRecorder(steps, { tag: '[DSH_QA_SHELL]' });
  const win = helpers.win;
  const { BrowserWindow } = require('electron');
  const windowCountAtStart = BrowserWindow.getAllWindows().length;

  const dismiss = async () => {
    if (typeof helpers.pressEscape === 'function') {
      for (let i = 0; i < 4; i += 1) {
        await helpers.pressEscape(wc);
        await sleep(80);
      }
    }
  };

  rec(
    'shell.desk.trayLabels',
    true,
    trayMenuTemplate({
      onShow() {}, onOpenLauncher() {}, onSettings() {}, onMarketplace() {}, onRestart() {}, onQuit() {},
    }).map((/** @type {{ label?: string, type?: string }} */ item) => item.label || item.type).join(' | '),
  );

  if (win && !win.isDestroyed()) {
    win.show();
    win.focus();
  }

  await runShortcutChecks(win, wc, dismiss, rec);
  await runWindowControlChecks(win, wc, rec);
  await runTrayChecks(win, wc, helpers, windowCountAtStart, dismiss, rec);
  await runCloseQuitAndPersistWrite(win, helpers, rec);

  if (process.env.DSH_QA_TRAY_QUIT === '1') {
    process.env.DSH_QA_ALLOW_QUIT = '1';
    helpers.invokeTrayAction('quit');
    return { ok: true, failed: [], steps, trayQuitRequested: true };
  }

  const failed = steps.filter((s) => !s.ok && !s.optional).map((s) => s.name);
  return { ok: failed.length === 0, failed, steps };
}

/**
 * @param {{ ok?: boolean, failed?: string[], steps?: QaStep[] } | null | undefined} qa
 */
function assertShellP0QaResult(qa) {
  if (!qa || qa.ok !== true) {
    throw new Error(`Shell P0 QA failed: ${(qa?.failed || []).join(', ') || 'unknown'}`);
  }
  const names = new Set((qa.steps || []).map((step) => step.name));
  const missing = SHELL_P0_STEPS.filter((name) => !names.has(name));
  if (missing.length > 0) {
    throw new Error(`Shell P0 QA omitted ${missing.join(', ')}`);
  }
}

module.exports = {
  SHELL_P0_STEPS,
  PERSIST_STEPS,
  RECOVERY_STEPS,
  surfacesCollapsed,
  probeShortcutToggle,
  countSessionJsonl,
  runShellP0Qa,
  runPersistQa,
  runRecoveryQa,
  assertShellP0QaResult,
  assertPersistQaResult,
  assertRecoveryQaResult,
};
