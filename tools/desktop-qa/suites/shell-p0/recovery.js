'use strict';

const {
  waitUntil,
  makeRecorder,
} = require('../../core');
/** @import { QaRecorder, QaStep } from '../../core/page-globals' */

const RECOVERY_STEPS = Object.freeze([
  'recovery.skipSticky',
  'recovery.retryFullPlugins',
  'recovery.crashShowsBoot',
  'recovery.retryRestoresUi',
]);

/**
 * Read boot error copy shown in the main window after a runtime crash.
 * @param {any} win
 * @returns {Promise<{ status: string, retry: string, saveLog: string } | null>}
 */
function readBootCopy(win) {
  if (!win || win.isDestroyed()) return Promise.resolve(null);
  return win.webContents.executeJavaScript(`({
    status: (document.getElementById('status') && document.getElementById('status').textContent) || '',
    retry: (document.getElementById('retry') && document.getElementById('retry').textContent) || '',
    saveLog: (document.getElementById('save-log') && document.getElementById('save-log').textContent) || '',
  })`).catch(() => null);
}

/**
 * Kill the dsh child process, assert the boot recovery UI, and click retry.
 * @param {any} helpers
 * @param {QaRecorder} rec
 * @returns {Promise<boolean>}
 */
async function runCrashAndRetryCheck(helpers, rec) {
  const { win, dsh, harness } = helpers;
  const pid = dsh.child && dsh.child.pid;
  if (!pid) {
    rec('recovery.crashShowsBoot', false, 'dsh child pid missing');
    rec('recovery.retryRestoresUi', false, 'skipped');
    return false;
  }
  try {
    process.kill(pid);
  } catch (error) {
    rec('recovery.crashShowsBoot', false, String(error).slice(0, 200));
    rec('recovery.retryRestoresUi', false, 'kill failed');
    return false;
  }

  const crashed = await waitUntil(() => {
    const snap = harness.snapshot();
    return snap.state === 'error' && snap.failure?.phase === 'runtime' ? snap : null;
  }, 20_000);
  const bootCopy = await readBootCopy(win);
  rec(
    'recovery.crashShowsBoot',
    Boolean(crashed) && /意外退出|立即重启|下载日志/.test(`${bootCopy?.status || ''}${bootCopy?.retry || ''}${bootCopy?.saveLog || ''}`),
    bootCopy ? `${bootCopy.status} / ${bootCopy.retry}` : `state=${harness.snapshot().state}`,
  );

  if (win && !win.isDestroyed()) {
    await win.webContents.executeJavaScript(`(() => {
      const btn = document.getElementById('retry');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
  }
  const restored = await waitUntil(() => {
    const snap = dsh.snapshot();
    return snap.state === 'ready' ? snap : null;
  }, 90_000);
  rec(
    'recovery.retryRestoresUi',
    Boolean(restored),
    restored ? 'Web UI 就绪 after retry' : `state=${dsh.snapshot().state}`,
  );
  return true;
}

/**
 * Verify skip-user-plugins recovery and runtime crash recovery flows.
 * @param {any} helpers
 */
async function runRecoveryQa(helpers) {
  /** @type {QaStep[]} */
  const steps = [];
  const rec = makeRecorder(steps, { tag: '[DSH_QA_SHELL]' });
  const { dsh, harness, saveConfig } = helpers;
  const skipSnap = harness.snapshot();
  rec(
    'recovery.skipSticky',
    skipSnap.pluginRecovery?.skipUserPlugins === true,
    skipSnap.pluginRecovery?.skipUserPlugins ? 'skip-user-plugins sticky' : 'pluginRecovery.skipUserPlugins is false',
  );
  if (typeof harness.retryFullPlugins === 'function') {
    await harness.retryFullPlugins().catch((/** @type {unknown} */ error) => error);
  }
  const afterRetry = await waitUntil(() => {
    const snap = dsh.snapshot();
    return snap.state === 'ready' ? snap : null;
  }, 90_000);
  rec(
    'recovery.retryFullPlugins',
    Boolean(afterRetry) && harness.snapshot().pluginRecovery?.skipUserPlugins !== true,
    afterRetry ? 'full plugin tree retried' : `state=${dsh.snapshot().state}`,
  );

  saveConfig({ harnessAutoRestart: false, closeToTray: true });
  if (typeof harness.refreshPolicy === 'function') harness.refreshPolicy();

  const crashRan = await runCrashAndRetryCheck(helpers, rec);
  if (!crashRan) {
    return { ok: false, failed: ['recovery.crashShowsBoot'], steps };
  }

  saveConfig({ harnessAutoRestart: true });
  if (typeof harness.refreshPolicy === 'function') harness.refreshPolicy();

  const failed = steps.filter((s) => !s.ok && !s.optional).map((s) => s.name);
  return { ok: failed.length === 0, failed, steps };
}

/**
 * @param {{ ok?: boolean, failed?: string[], steps?: QaStep[] } | null | undefined} qa
 */
function assertRecoveryQaResult(qa) {
  if (!qa || qa.ok !== true) {
    throw new Error(`Recovery QA failed: ${(qa?.failed || []).join(', ') || 'unknown'}`);
  }
  const names = new Set((qa.steps || []).map((step) => step.name));
  const missing = RECOVERY_STEPS.filter((name) => !names.has(name));
  if (missing.length > 0) {
    throw new Error(`Recovery QA omitted ${missing.join(', ')}`);
  }
}

module.exports = {
  RECOVERY_STEPS,
  runRecoveryQa,
  assertRecoveryQaResult,
};
