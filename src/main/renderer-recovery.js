'use strict';

/**
 * A page that crashed, hung or failed to load recovers on its own: it is
 * reloaded a couple of times, and only when that does not help does the
 * surface show a static failure page with a retry link. Recovery never raises
 * a dialog or an overlay (feature card: desktop-launcher).
 */

const { SUPPORTED_LOCALES, resolveDesktopLocale, formatDesktopMessage } = require('./desktop-locale');
const { getActiveDesktopLocale } = require('./desktop-locale-state');

const UNRESPONSIVE = resolveDesktopLocale('zh').messages.recoveryUnresponsive;
const ALL_UNRESPONSIVE_REASONS = new Set(
  SUPPORTED_LOCALES.map((code) => resolveDesktopLocale(code).messages.recoveryUnresponsive),
);
// Waits before each automatic reload; a Harness that is restarting needs a few
// seconds before its page can load again.
const RELOAD_DELAYS_MS = [1000, 3000, 8000];
const RELOAD_WINDOW_MS = 120_000;
// A busy page often answers again by itself; only a long hang is reloaded.
const UNRESPONSIVE_GRACE_MS = 30_000;
const DETAIL_TAIL_LINES = 8;
const DETAIL_BUDGET = 1200;
// The failure page has no bridge, so its recovery actions are fixed custom-scheme
// URLs the shell intercepts instead of scripts.
const RETRY_URL = 'dshd-retry://now';
const REVEAL_REPORT_URL = 'dshd-recovery://reveal-report';
const DISABLE_PLUGINS_URL = 'dshd-recovery://disable-plugins';
const RESTART_URL = 'dshd-recovery://restart';

const ADDRESS_IN_USE = /\blisten EADDRINUSE\b/u;

// Line separators U+2028 and U+2029 break a regex literal, so build it.
const LINE_BREAK = new RegExp(`\\r\\n|[\\n\\r${String.fromCharCode(0x2028, 0x2029)}]`, 'u');

/**
 * @param {import('./desktop-locale').DesktopLocale | string} [locale]
 * @returns {import('./desktop-locale').DesktopLocale}
 */
function pickLocale(locale) {
  if (!locale) return getActiveDesktopLocale();
  if (typeof locale === 'string') return resolveDesktopLocale(locale);
  return locale;
}

/**
 * Return the localized unresponsive reason string for the active or given locale.
 * @param {import('./desktop-locale').DesktopLocale | string} [locale]
 */
function unresponsiveReason(locale) {
  return pickLocale(locale).messages.recoveryUnresponsive;
}

/**
 * Check whether a failure reason string corresponds to an unresponsive-renderer event
 * in any shipped locale.
 * @param {unknown} why
 */
function isUnresponsiveReason(why) {
  return typeof why === 'string' && ALL_UNRESPONSIVE_REASONS.has(why);
}

function createReloadBudget({ delaysMs = RELOAD_DELAYS_MS, windowMs = RELOAD_WINDOW_MS, now = Date.now } = {}) {
  /** @type {number[]} */
  let taken = [];
  return {
    // The wait before the next automatic reload, or null once the budget for
    // this window is spent.
    take() {
      const at = now();
      taken = taken.filter((time) => at - time < windowMs);
      if (taken.length >= delaysMs.length) return null;
      const delay = delaysMs[taken.length];
      taken.push(at);
      return delay;
    },
    reset() {
      taken = [];
    },
  };
}

/** @param {unknown} value */
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/gu, (char) => (
    /** @type {Record<string, string>} */ ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]
  ));
}

/**
 * @param {unknown} why
 * @param {import('./desktop-locale').DesktopLocale | string} [localeOrNotice]
 */
function reasonDetail(why, localeOrNotice) {
  const text = String(why ?? '');
  const tail = text.split(LINE_BREAK).slice(-DETAIL_TAIL_LINES).join('\n');
  const shortened = tail.slice(-DETAIL_BUDGET).replace(/^[\uDC00-\uDFFF]/u, '');
  const truncatedNotice = typeof localeOrNotice === 'string'
    ? localeOrNotice
    : pickLocale(localeOrNotice).messages.recoveryTruncated;
  return shortened === text ? text : `${truncatedNotice}\n${shortened}`;
}

/**
 * @param {unknown} label
 * @param {import('./desktop-locale').DesktopLocale} active
 */
function localizedSurfaceLabel(label, active) {
  if (typeof label === 'function') return String(label(active) ?? '');
  const raw = String(label ?? '');
  if (raw === '桌面端') return active.messages.recoverySurfaceDesktop;
  if (raw === '桌面端主') return active.messages.recoverySurfaceMain;
  if (raw === '启动器') return active.messages.recoverySurfaceLauncher;
  return raw;
}

/**
 * @param {string} template
 * @param {string} reportPath
 */
function formatReportWrittenHtml(template, reportPath) {
  const pathHtml = `<span class="report-path">${escapeHtml(reportPath)}</span>`;
  const parts = String(template ?? '').split('{path}');
  if (parts.length === 1) return `${escapeHtml(template)} ${pathHtml}`;
  return parts.map((part) => escapeHtml(part)).join(pathHtml);
}

/**
 * @typedef {import('./desktop-locale').DesktopLocale} DesktopLocaleBundle
 * @param {{
 *   label: string | ((locale: DesktopLocaleBundle) => string),
 *   why: unknown,
 *   reportPath?: string,
 *   locale?: DesktopLocaleBundle | string,
 *   statusMessage?: string,
 *   statusKind?: 'info' | 'error',
 * }} details
 */
function failurePageHtml({ label, why, reportPath, locale, statusMessage, statusKind = 'info' }) {
  const active = pickLocale(locale);
  const lang = active.id;
  const messages = active.messages;
  const addressInUse = ADDRESS_IN_USE.test(String(why ?? ''));

  const surfaceLabel = localizedSurfaceLabel(label, active);
  const title = messages.recoveryPageTitle;
  const heading = formatDesktopMessage(messages.recoveryHeading, { label: surfaceLabel });
  const subtitle = addressInUse ? messages.startupAddressInUse : messages.recoveryBody;
  const reloadLabel = messages.recoveryRetry;
  const detailText = reasonDetail(why, active);

  const reportHtml = reportPath
    ? `<p class="report-meta">${formatReportWrittenHtml(messages.reportWrittenTo, reportPath)}</p>`
    : `<p class="report-meta">${escapeHtml(messages.reportUnavailable)}</p>`;
  const statusClass = statusKind === 'error' ? 'status-banner status-error' : 'status-banner';
  const statusHtml = statusMessage
    ? `<p class="${statusClass}">${escapeHtml(statusMessage)}</p>`
    : '';

  const revealLink = reportPath
    ? `<a class="btn btn-secondary" href="${REVEAL_REPORT_URL}">${escapeHtml(messages.getDiagnosticReport)}</a>`
    : '';
  const disablePluginsRow = addressInUse
    ? ''
    : `<div class="actions-row"><a class="btn btn-secondary" href="${DISABLE_PLUGINS_URL}">${escapeHtml(messages.disableThirdPartyPlugins)}</a></div>`;

  return `<!doctype html>
<html lang="${escapeHtml(lang)}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${escapeHtml(title)}</title>
<style>
:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --surface: #f8f9fa;
  --fg: #191c1d;
  --fg-muted: #47464b;
  --fg-secondary: #5e5e67;
  --border: #c8c5cb;
  --primary-bg: #1b1b1e;
  --primary-hover: #000000;
  --primary-fg: #ffffff;
  --btn-bg: #ffffff;
  --error: #ba1a1a;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #16171a;
    --surface: #1f2126;
    --fg: #f0f1f2;
    --fg-muted: #b8b8c0;
    --fg-secondary: #a0a0aa;
    --border: #3b3c44;
    --primary-bg: #f0f1f2;
    --primary-hover: #ffffff;
    --primary-fg: #16171a;
    --btn-bg: #1f2126;
    --error: #ff897d;
  }
}
* { box-sizing: border-box; }
html, body {
  min-height: 100%;
  margin: 0;
  background: var(--bg);
  color: var(--fg);
  font: 14px/1.6 Inter, "Segoe UI", "Microsoft YaHei", system-ui, -apple-system, sans-serif;
  -webkit-font-smoothing: antialiased;
}
main {
  max-width: 600px;
  margin: 0 auto;
  padding: clamp(48px, 12vh, 96px) 24px 64px;
}
h1 {
  margin: 0;
  font-size: 24px;
  line-height: 32px;
  font-weight: 600;
  letter-spacing: -0.02em;
  color: var(--fg);
}
.subtitle {
  margin: 8px 0 0;
  font-size: 14px;
  line-height: 22px;
  color: var(--fg-muted);
}
pre {
  margin: 24px 0 0;
  padding: 16px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  color: var(--fg);
  font: 13px/1.6 ui-monospace, "JetBrains Mono", Consolas, Menlo, monospace;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  overflow-x: auto;
}
.report-block {
  margin: 16px 0 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.report-meta {
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--fg-muted);
  overflow-wrap: anywhere;
}
.report-path {
  font-family: ui-monospace, "JetBrains Mono", Consolas, Menlo, monospace;
  font-size: 12px;
  color: var(--fg);
}
.status-banner {
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--fg-secondary);
  overflow-wrap: anywhere;
}
.status-banner.status-error {
  color: var(--error);
}
.actions {
  margin: 32px 0 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.actions-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}
a.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 8px 14px;
  border-radius: 6px;
  font-size: 13px;
  line-height: 18px;
  font-weight: 500;
  text-decoration: none;
  cursor: pointer;
  transition: background-color 150ms ease, border-color 150ms ease;
}
a.btn-primary {
  background: var(--primary-bg);
  border: 1px solid var(--primary-bg);
  color: var(--primary-fg);
}
a.btn-primary:hover {
  background: var(--primary-hover);
  border-color: var(--primary-hover);
}
a.btn-secondary {
  background: var(--btn-bg);
  border: 1px solid var(--border);
  color: var(--fg);
}
a.btn-secondary:hover {
  background: var(--surface);
}
a.btn:focus-visible {
  outline: 2px solid var(--fg);
  outline-offset: 2px;
}
</style></head>
<body><main role="alert">
<h1>${escapeHtml(heading)}</h1>
<p class="subtitle">${escapeHtml(subtitle)}</p>
<pre>${escapeHtml(detailText)}</pre>
<div class="report-block">
${reportHtml}
${statusHtml}
</div>
<div class="actions">
<div class="actions-row">
<a class="btn btn-primary" href="${RETRY_URL}">${escapeHtml(reloadLabel)}</a>
${revealLink}
<a class="btn btn-secondary" href="${RESTART_URL}">${escapeHtml(messages.restartApplication)}</a>
</div>
${disablePluginsRow}
</div>
</main></body></html>`;
}

/** @param {Parameters<typeof failurePageHtml>[0]} details */
function failurePageUrl(details) {
  return `data:text/html;charset=utf-8,${encodeURIComponent(failurePageHtml(details))}`;
}

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {import('electron').WebContents} contents
 * @param {{
 *   label: string | ((locale: import('./desktop-locale').DesktopLocale) => string),
 *   report: (why: string) => Promise<string | undefined>,
 *   budget?: ReturnType<typeof createReloadBudget>,
 *   wait?: (ms: number) => Promise<void>,
 *   graceMs?: number,
 *   getLocale?: () => DesktopLocaleBundle | string,
 *   revealReport?: (reportPath: string) => Promise<void> | void,
 *   disablePluginsAndRestart?: (context: { label: string, why: string, reportPath?: string }) => Promise<void> | void,
 *   restartApp?: () => Promise<void> | void,
 * }} options `report` records the diagnostics for one failure and returns
 *   the report path.
 */
function attachRecovery(contents, {
  label,
  report,
  budget = createReloadBudget(),
  wait = sleep,
  graceMs = UNRESPONSIVE_GRACE_MS,
  getLocale,
  revealReport,
  disablePluginsAndRestart,
  restartApp,
}) {
  let lastUrl = '';
  /** @type {ReturnType<typeof setTimeout> | null} */
  let hangTimer = null;
  let recovering = false;
  /** @type {{ why: string, reportPath?: string } | null} */
  let currentFailure = null;
  const showingFailure = () => contents.getURL().startsWith('data:');
  const activeLocale = () => {
    try {
      return pickLocale(typeof getLocale === 'function' ? getLocale() : undefined);
    } catch {
      return getActiveDesktopLocale();
    }
  };

  /**
   * @param {{ why: string, reportPath?: string, statusMessage?: string, statusKind?: 'info' | 'error' }} state
   */
  const showFailurePage = (state) => {
    if (contents.isDestroyed()) return;
    void Promise.resolve(contents.loadURL(failurePageUrl({
      label,
      why: state.why,
      reportPath: state.reportPath,
      locale: activeLocale(),
      statusMessage: state.statusMessage,
      statusKind: state.statusKind,
    }))).catch(() => { /* The original renderer failure was already recorded; the window may have closed. */ });
  };

  const reload = () => {
    if (contents.isDestroyed()) return;
    if (lastUrl && showingFailure()) void Promise.resolve(contents.loadURL(lastUrl)).catch(() => { /* did-fail-load records the navigation failure and displays the existing recovery surface. */ });
    else contents.reloadIgnoringCache();
  };

  /** @param {string} why */
  const recover = async (why) => {
    if (recovering || contents.isDestroyed()) return;
    recovering = true;
    try {
      const reportPath = await report(why);
      if (contents.isDestroyed() || showingFailure()) return;
      const delay = budget.take();
      if (delay !== null) {
        await wait(delay);
        reload();
        return;
      }
      currentFailure = { why, reportPath };
      showFailurePage(currentFailure);
    } finally {
      recovering = false;
    }
  };

  contents.on('did-finish-load', () => {
    const url = contents.getURL();
    if (url && !url.startsWith('data:')) {
      lastUrl = url;
      currentFailure = null;
    }
  });
  contents.on('render-process-gone', (_event, details) => {
    const reason = details && details.reason;
    if (reason === 'clean-exit' || reason === 'killed') return;
    void recover(reason || activeLocale().messages.recoveryProcessExited);
  });
  contents.on('did-fail-load', (_event, code, desc, url, isMainFrame) => {
    if (isMainFrame === false || code === -3 || String(url).startsWith('data:')) return;
    const detail = desc || code;
    if (detail) console.warn('[renderer-recovery] main-frame load failed:', detail);
    void recover(activeLocale().messages.recoveryLoadFailed);
  });
  contents.on('unresponsive', () => {
    if (hangTimer) clearTimeout(hangTimer);
    hangTimer = setTimeout(() => {
      hangTimer = null;
      void recover(unresponsiveReason(activeLocale()));
    }, graceMs);
    hangTimer.unref?.();
  });
  contents.on('responsive', () => {
    if (hangTimer) clearTimeout(hangTimer);
    hangTimer = null;
  });
  contents.once('destroyed', () => { if (hangTimer) clearTimeout(hangTimer); });
  contents.on('will-navigate', (event, url) => {
    if (url === RETRY_URL) {
      event.preventDefault();
      currentFailure = null;
      budget.reset();
      reload();
      return;
    }
    if (!showingFailure()) return;
    if (url === REVEAL_REPORT_URL) {
      event.preventDefault();
      const failure = currentFailure;
      if (!failure || !failure.reportPath || typeof revealReport !== 'function') return;
      const locale = activeLocale();
      void Promise.resolve()
        .then(() => revealReport(/** @type {string} */ (failure.reportPath)))
        .then(
          () => {
            if (contents.isDestroyed() || !showingFailure() || currentFailure !== failure) return;
            showFailurePage({ ...failure, statusMessage: locale.messages.reportShareHint, statusKind: 'info' });
          },
          () => {
            if (contents.isDestroyed() || !showingFailure() || currentFailure !== failure) return;
            showFailurePage({ ...failure, statusMessage: locale.messages.reportRevealFailed, statusKind: 'error' });
          },
        );
      return;
    }
    if (url === DISABLE_PLUGINS_URL) {
      event.preventDefault();
      if (typeof disablePluginsAndRestart !== 'function') return;
      const failure = currentFailure;
      const locale = activeLocale();
      void Promise.resolve()
        .then(() => disablePluginsAndRestart({
          label: typeof label === 'function' ? label(locale) : label,
          why: failure?.why || '',
          reportPath: failure?.reportPath,
        }))
        .catch(() => {
          if (!failure || contents.isDestroyed() || !showingFailure() || currentFailure !== failure) return;
          showFailurePage({ ...failure, statusMessage: locale.messages.recoveryOperationFailed, statusKind: 'error' });
        });
      return;
    }
    if (url === RESTART_URL) {
      event.preventDefault();
      if (typeof restartApp !== 'function') return;
      const failure = currentFailure;
      const locale = activeLocale();
      void Promise.resolve()
        .then(() => restartApp())
        .catch(() => {
          if (!failure || contents.isDestroyed() || !showingFailure() || currentFailure !== failure) return;
          showFailurePage({ ...failure, statusMessage: locale.messages.recoveryOperationFailed, statusKind: 'error' });
        });
    }
  });

  return { recover, budget };
}

module.exports = {
  UNRESPONSIVE,
  unresponsiveReason,
  isUnresponsiveReason,
  RETRY_URL,
  REVEAL_REPORT_URL,
  DISABLE_PLUGINS_URL,
  RESTART_URL,
  createReloadBudget,
  reasonDetail,
  failurePageHtml,
  attachRecovery,
};
