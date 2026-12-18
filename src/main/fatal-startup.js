'use strict';

const { MAX_FATAL_DIALOG_SUMMARY_CHARS, summarizeErrorText } = require('../shared/error-format');

const DEFAULT_FATAL_STARTUP_TIMEOUT_MS = 3000;

/**
 * Format an error or rejection reason for main-process logs.
 * @param {unknown} error
 * @returns {string}
 */
function formatFailureDetail(error) {
  if (error instanceof Error) {
    const extra = /** @type {{ hostMessage?: unknown, diagnostic?: unknown }} */ (error);
    const base = error.stack || error.message || error.name;
    const parts = [base];
    if (typeof extra.hostMessage === 'string' && extra.hostMessage && !base.includes(extra.hostMessage)) {
      parts.push(extra.hostMessage);
    }
    if (typeof extra.diagnostic === 'string' && extra.diagnostic && !base.includes(extra.diagnostic)) {
      parts.push(extra.diagnostic);
    }
    return parts.join('\n');
  }
  return String(error);
}

/**
 * Format a concise single-line summary for a native error dialog (capped at 280 chars, no stack frames).
 * @param {unknown} error
 * @returns {string}
 */
function formatFailureSummary(error) {
  if (error instanceof Error) {
    const extra = /** @type {{ summary?: unknown, diagnostic?: unknown }} */ (error);
    const primary = typeof extra.summary === 'string' && extra.summary
      ? extra.summary
      : (error.message || error.name || 'Unknown error');
    return summarizeErrorText(primary, {
      diagnostic: typeof extra.diagnostic === 'string' ? extra.diagnostic : '',
      maxChars: MAX_FATAL_DIALOG_SUMMARY_CHARS,
      fallback: 'Unknown error',
    });
  }
  return summarizeErrorText(error, {
    maxChars: MAX_FATAL_DIALOG_SUMMARY_CHARS,
    fallback: 'Unknown error',
  });
}

/**
 * Build a concise native error dialog payload for a fatal startup failure.
 * @param {{ productName: string, error: unknown, reportPath?: string, locale?: string }} input
 * @returns {{ title: string, message: string, detail: string }}
 */
function formatFatalStartupDialog({ productName, error, reportPath, locale }) {
  const isEn = typeof locale === 'string' && /^en(?:[-_]|$)/i.test(locale.trim());
  const summary = formatFailureSummary(error);
  const detailLines = [summary];
  if (reportPath) {
    detailLines.push(isEn ? `Diagnostic report: ${reportPath}` : `诊断报告：${reportPath}`);
  }
  return {
    title: isEn ? `${productName} failed to start` : `${productName} 启动失败`,
    message: isEn
      ? `${productName} encountered a fatal error during startup and will now exit.`
      : `${productName} 启动时遇到致命错误，即将退出。`,
    detail: detailLines.join('\n\n'),
  };
}

/**
 * Create a latched fatal startup teardown routine.
 *
 * On the first fatal startup error:
 * 1. Logs the error immediately.
 * 2. Arms a hard `timeoutMs` (default 3000 ms) exit timer so a hanging report
 *    write or dialog can never strand a headless process.
 * 3. Writes a crash report via `report(error)` without throwing.
 * 4. Releases the single-instance lock before showing any dialog or exiting.
 * 5. Shows a concise native error dialog when `isAppReady()` is true and
 *    `isDialogSuppressed()` is false.
 * 6. Exits with code 1.
 *
 * Any repeated or recursive invocation while teardown is already latched
 * releases the single-instance lock (if not yet released) and calls `exit(1)`
 * immediately without spawning duplicate reports or dialogs.
 *
 * @param {{
 *   log?: (message: string, level?: string) => void,
 *   report?: (error: unknown) => Promise<string | undefined> | string | undefined,
 *   isAppReady?: () => boolean,
 *   isDialogSuppressed?: () => boolean,
 *   showErrorDialog?: (options: { title: string, message: string, detail: string }) => unknown,
 *   releaseSingleInstanceLock?: () => void,
 *   exit: (code: number) => void,
 *   productName?: string,
 *   getLocale?: () => string | undefined,
 *   timeoutMs?: number,
 * }} deps
 * @returns {(error: unknown, origin?: string) => Promise<void>}
 */
function createFatalStartupHandler(deps) {
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const report = typeof deps.report === 'function' ? deps.report : async () => undefined;
  const isAppReady = typeof deps.isAppReady === 'function' ? deps.isAppReady : () => false;
  const isDialogSuppressed = typeof deps.isDialogSuppressed === 'function' ? deps.isDialogSuppressed : () => false;
  const showErrorDialog = typeof deps.showErrorDialog === 'function' ? deps.showErrorDialog : undefined;
  const releaseSingleInstanceLock = typeof deps.releaseSingleInstanceLock === 'function'
    ? deps.releaseSingleInstanceLock
    : () => {};
  const exit = deps.exit;
  const productName = deps.productName || 'Wisle';
  const getLocale = typeof deps.getLocale === 'function' ? deps.getLocale : () => undefined;
  const timeoutMs = Number.isFinite(deps.timeoutMs) && /** @type {number} */ (deps.timeoutMs) >= 0
    ? /** @type {number} */ (deps.timeoutMs)
    : DEFAULT_FATAL_STARTUP_TIMEOUT_MS;

  let handling = false;
  let exited = false;
  let lockReleased = false;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let activeTimer;

  function releaseLockOnce() {
    if (lockReleased) return;
    lockReleased = true;
    try {
      releaseSingleInstanceLock();
    } catch {
      // Single-instance lock release failure must not block process exit.
    }
  }

  function finishExit() {
    if (exited) return;
    exited = true;
    if (activeTimer !== undefined) {
      clearTimeout(activeTimer);
      activeTimer = undefined;
    }
    releaseLockOnce();
    exit(1);
  }

  function canShowDialog() {
    if (!showErrorDialog) return false;
    try {
      if (!isAppReady()) return false;
    } catch {
      return false;
    }
    try {
      if (isDialogSuppressed()) return false;
    } catch {
      return false;
    }
    return true;
  }

  return async function handleFatalStartup(error, origin = 'startup') {
    if (handling) {
      if (activeTimer !== undefined) {
        clearTimeout(activeTimer);
        activeTimer = undefined;
      }
      releaseLockOnce();
      exited = true;
      exit(1);
      return;
    }
    handling = true;

    try {
      log(`主进程启动失败（${origin}）：${formatFailureDetail(error)}`, 'error');
    } catch {
      // Logging failure during fatal startup must not prevent crash reporting or exit.
    }

    activeTimer = setTimeout(finishExit, timeoutMs);

    /** @type {string | undefined} */
    let reportPath;
    try {
      const result = await Promise.resolve(report(error));
      if (typeof result === 'string' && result) {
        reportPath = result;
      }
    } catch {
      // Crash-report failure must not block dialog presentation or process exit.
    }

    releaseLockOnce();

    if (!exited && canShowDialog() && showErrorDialog) {
      try {
        await Promise.resolve(showErrorDialog(formatFatalStartupDialog({
          productName,
          error,
          reportPath,
          locale: getLocale(),
        })));
      } catch {
        // Native error dialog failure must not block process exit.
      }
    }

    finishExit();
  };
}

module.exports = {
  DEFAULT_FATAL_STARTUP_TIMEOUT_MS,
  formatFailureSummary,
  formatFailureDetail,
  createFatalStartupHandler,
};
