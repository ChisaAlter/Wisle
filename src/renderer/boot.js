const $id = (/** @type {string} */ id) => document.getElementById(id);
const statusEl = $id('status');
const statusTextEl = $id('status-text');
const tickerEl = $id('ticker');
const tickerInnerEl = document.getElementById('ticker-inner');
const tickerPillRowEl = $id('ticker-pill-row');
const tickerLineEl = document.getElementById('ticker-line');
const tickerCountEl = document.getElementById('ticker-count');
const tickerOpenEl = $id('ticker-open');
const tickerExpandEl = $id('ticker-expand');
const tickerPillLogsEl = $id('ticker-pill-logs');
const tickerErrorPanelEl = $id('ticker-error-panel');
const tickerCollapseEl = $id('ticker-collapse');
const tickerErrorCountEl = $id('ticker-error-count');
const tickerRecoveryEl = $id('ticker-recovery');
const tickerNoticeEl = $id('ticker-notice');
const failureEl = $id('failure');
const failureDetailEl = $id('failure-detail');
const failureToggleEl = $id('failure-toggle');
const failureCopyEl = $id('failure-copy');
const failureDismissEl = $id('failure-dismiss');
const failureOpenLogsEl = $id('failure-open-logs');
const actionsEl = $id('actions');
const logEl = $id('log');
const drawerEl = document.getElementById('logdrawer');
const logCountEl = document.getElementById('log-count');
const logCopyEl = $id('log-copy');
const logCloseEl = document.getElementById('log-close');
const retryEl = /** @type {HTMLButtonElement | null} */ ($id('retry'));
const cancelRestartEl = $id('cancel-restart');
const openLauncherEl = $id('open-launcher');
const saveLogEl = $id('save-log');
const BOOT_FALLBACK_ZH = {
  'boot.failure.showDetails': '详情', 'boot.failure.hideDetails': '收起详情', 'boot.failure.copyDetails': '复制诊断',
  'boot.failure.copied': '已复制', 'boot.failure.back': '返回', 'boot.failure.dismiss': '关闭',
  'boot.failure.moduleNotFound': '运行组件文件缺失（{target}），请重新构建或重新安装 Wisle。',
  'boot.failure.moduleNotFoundGeneric': '运行组件文件缺失，请重新构建或重新安装 Wisle。',
  'boot.failure.pluginsNotActivated': '核心插件未能启动（{plugins}），请检查安装完整性或重试。',
  'boot.failure.pluginsNotActivatedCount': '{count} 个核心插件未能启动，请查看诊断详情或日志。',
  'boot.failure.hostExited': '桌面服务进程异常退出，可重试或查看诊断详情。',
  'boot.ticker.viewAllTitle': '查看全部日志', 'boot.ticker.allLogs': '全部日志', 'boot.ticker.collapse': '收起',
  'boot.ticker.expand': '展开', 'boot.ticker.warning': '警告', 'boot.drawer.lineCount': '{count} 行',
  'boot.drawer.copyLogs': '复制日志', 'boot.drawer.copied': '已复制', 'boot.busy.saving': '保存中…',
  'boot.busy.restarting': '正在重启…', 'boot.busy.cancelling': '正在取消…', 'boot.busy.opening': '打开中…',
  'boot.notice.logSaved': '日志已保存：{path}', 'boot.error.saveLogFailed': '保存日志失败：{message}',
  'boot.error.restartRejected': '重启失败，请稍后重试', 'boot.error.cancelFailed': '取消自动重启失败：{message}',
  'boot.error.openLauncherFailed': '打开启动器失败：{message}', 'boot.error.unknown': '未知错误',
};

/**
 * @param {string} key
 * @param {Record<string, unknown>} [vars]
 */
function bootT(key, vars) {
  const i18n = (/** @type {any} */ (window)).shellI18n;
  if (i18n && typeof i18n.t === 'function') return i18n.t(key, vars);
  const template = /** @type {Record<string, string>} */ (BOOT_FALLBACK_ZH)[key] || key;
  return vars ? template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, k) => (k in vars ? String(vars[k]) : `{${k}}`)) : template;
}

/** @param {unknown} raw */
function stripIpcErrorPrefix(raw) {
  const fn = (/** @type {any} */ (globalThis)).BootRecovery?.stripIpcErrorPrefix;
  return fn ? fn(raw) : String(raw ?? '').replace(/^Error invoking remote method '[^']*':\s*/i, '').replace(/^Error:\s*/i, '').trim();
}

/** @param {string} text @param {number} [maxLen] */
function firstMeaningfulLine(text, maxLen = 160) {
  const fn = (/** @type {any} */ (globalThis)).BootRecovery?.firstMeaningfulLine;
  if (fn) return fn(text, maxLen);
  const picked = String(text ?? '').split(/\r?\n/).map((s) => s.trim()).find((s) => s && !/^at\s+\S/.test(s)) || '';
  return picked.length > maxLen ? `${picked.slice(0, maxLen - 1).trimEnd()}…` : picked;
}

function copyTextToClipboard(text) {
  const clip = typeof navigator !== 'undefined' ? navigator.clipboard : null;
  return text && clip && typeof clip.writeText === 'function' ? clip.writeText(text).then(() => true, () => false) : Promise.resolve(false);
}

/** @param {HTMLElement | null} button @param {string} copiedKey @param {string} idleKey */
function flashCopiedLabel(button, copiedKey, idleKey) {
  if (!button) return;
  if (/** @type {any} */ (button)._copyTimer) clearTimeout(/** @type {any} */ (button)._copyTimer);
  button.textContent = bootT(copiedKey);
  /** @type {any} */ (button)._copyTimer = setTimeout(() => {
    /** @type {any} */ (button)._copyTimer = null;
    button.textContent = bootT(idleKey);
  }, 1800);
}

let startupFailureSummary = '';
let startupFailureDetail = '';
/** @type {{ summary: string, detail: string } | null} */
let actionError = null;
let tickerFolded = false;
let failureExpanded = false;
let currentFailureDetail = '';
let currentFailureCopyText = '';
/** @type {ReturnType<typeof setTimeout> | null} */
let tickerNoticeTimer = null;

function getActiveError() {
  if (actionError?.summary) return { summary: actionError.summary, detail: actionError.detail, isActionError: true };
  if (startupFailureSummary) return { summary: startupFailureSummary, detail: startupFailureDetail, isActionError: false };
  return null;
}

/** @param {HTMLElement | null} el @param {string} key @param {boolean} on */
function toggleDataFlag(el, key, on) {
  if (!el) return;
  if (on) el.dataset[key] = 'true';
  else delete el.dataset[key];
}

function clearTickerNotice() {
  if (tickerNoticeTimer) { clearTimeout(tickerNoticeTimer); tickerNoticeTimer = null; }
  if (tickerNoticeEl) { tickerNoticeEl.textContent = ''; tickerNoticeEl.hidden = true; delete tickerNoticeEl.dataset.tone; }
  toggleDataFlag(tickerEl, 'hasNotice', false);
}

/** @param {string} message @param {string} [tone] */
function showTickerNotice(message, tone = 'success') {
  clearTickerNotice();
  if (!message) return;
  if (tickerNoticeEl) { tickerNoticeEl.textContent = message; tickerNoticeEl.dataset.tone = tone; tickerNoticeEl.hidden = false; }
  toggleDataFlag(tickerEl, 'hasNotice', true);
  announceBoot(message, 'polite', `ticker-notice:${message}`);
  tickerNoticeTimer = setTimeout(() => { tickerNoticeTimer = null; clearTickerNotice(); }, 4500);
}

/** @param {boolean} hasError @param {boolean} folded @param {boolean} expanded */
function syncTickerChrome(hasError, folded, expanded) {
  if (tickerEl) tickerEl.dataset.mode = hasError ? 'error' : 'pill';
  toggleDataFlag(tickerEl, 'folded', folded);
  toggleDataFlag(tickerEl, 'expanded', expanded);
  if (tickerInnerEl) {
    if (hasError) {
      tickerInnerEl.removeAttribute?.('role');
      tickerInnerEl.removeAttribute?.('tabindex');
      tickerInnerEl.removeAttribute?.('title');
    } else {
      tickerInnerEl.setAttribute?.('role', 'button');
      tickerInnerEl.setAttribute?.('tabindex', '0');
      tickerInnerEl.setAttribute?.('title', bootT('boot.ticker.viewAllTitle'));
    }
  }
  if (tickerPillRowEl) tickerPillRowEl.hidden = expanded;
  if (tickerOpenEl) tickerOpenEl.hidden = hasError;
  if (tickerExpandEl) { tickerExpandEl.hidden = !folded; tickerExpandEl.textContent = bootT('boot.ticker.expand'); }
  if (tickerPillLogsEl) { tickerPillLogsEl.hidden = !folded; tickerPillLogsEl.textContent = bootT('boot.ticker.allLogs'); }
  if (tickerErrorPanelEl) tickerErrorPanelEl.hidden = !expanded;
}

/** @param {{ summary: string, detail: string, isActionError: boolean } | null} active @param {boolean} expanded */
function syncFailureHeader(active, expanded) {
  const summary = active?.summary || '';
  if (failureEl) { failureEl.textContent = summary; failureEl.hidden = !summary; }
  if (failureDismissEl) {
    failureDismissEl.hidden = !active?.isActionError;
    failureDismissEl.textContent = bootT(startupFailureSummary ? 'boot.failure.back' : 'boot.failure.dismiss');
  }
  if (tickerCollapseEl) {
    tickerCollapseEl.textContent = bootT('boot.ticker.collapse');
    tickerCollapseEl.setAttribute?.('aria-expanded', String(expanded));
  }
}

/** @param {{ summary: string, detail: string, isActionError: boolean } | null} active */
function syncFailureDetailWell(active) {
  const summary = active?.summary || '';
  const detail = active?.detail || '';
  const hasDetail = Boolean(detail && (detail !== summary || detail.includes('\n') || detail.length > 160));
  currentFailureDetail = hasDetail ? detail : '';
  currentFailureCopyText = currentFailureDetail || summary;
  const detailOpen = Boolean(currentFailureDetail) && failureExpanded;
  if (failureToggleEl) {
    failureToggleEl.hidden = !currentFailureDetail;
    failureToggleEl.setAttribute?.('aria-expanded', String(detailOpen));
    failureToggleEl.textContent = bootT(detailOpen ? 'boot.failure.hideDetails' : 'boot.failure.showDetails');
  }
  if (failureDetailEl) { failureDetailEl.textContent = currentFailureDetail; failureDetailEl.hidden = !detailOpen; }
  if (failureCopyEl) failureCopyEl.hidden = !currentFailureCopyText;
  toggleDataFlag(tickerErrorPanelEl, 'detailExpanded', detailOpen);
}

function syncTickerSurface() {
  const active = getActiveError();
  const hasError = Boolean(active);
  const folded = hasError && tickerFolded;
  const expanded = hasError && !tickerFolded;
  syncTickerChrome(hasError, folded, expanded);
  syncFailureHeader(active, expanded);
  syncFailureDetailWell(active);
  refreshTickerLine();
}

/** @param {string} summary @param {string} [detail] */
function showFailure(summary, detail = '') {
  const cleanSummary = String(summary || '').trim();
  const cleanDetail = String(detail || '').trim();
  const changed = cleanSummary !== startupFailureSummary || cleanDetail !== startupFailureDetail;
  startupFailureSummary = cleanSummary;
  startupFailureDetail = cleanDetail;
  if (changed || !cleanSummary) {
    failureExpanded = false;
    tickerFolded = false;
    if (changed && cleanSummary) actionError = null;
  }
  syncTickerSurface();
}

tickerCollapseEl?.addEventListener('click', () => {
  if (!getActiveError()) return;
  tickerFolded = true;
  syncTickerSurface();
  tickerExpandEl?.focus?.();
});
tickerExpandEl?.addEventListener('click', () => {
  if (!getActiveError()) return;
  tickerFolded = false;
  syncTickerSurface();
  tickerCollapseEl?.focus?.();
});
tickerPillLogsEl?.addEventListener('click', () => openDrawer());
failureDismissEl?.addEventListener('click', () => { actionError = null; failureExpanded = false; syncTickerSurface(); });
failureToggleEl?.addEventListener('click', () => { if (!currentFailureDetail) return; failureExpanded = !failureExpanded; syncTickerSurface(); });
failureCopyEl?.addEventListener('click', () => {
  void copyTextToClipboard(currentFailureCopyText).then((ok) => { if (ok) flashCopiedLabel(failureCopyEl, 'boot.failure.copied', 'boot.failure.copyDetails'); });
});
failureOpenLogsEl?.addEventListener('click', () => openDrawer());
logCopyEl?.addEventListener('click', () => {
  const text = (logEl ? [...logEl.children].map((li) => li.textContent || '') : []).join('\n').trim();
  void copyTextToClipboard(text).then((ok) => { if (ok) flashCopiedLabel(logCopyEl, 'boot.drawer.copied', 'boot.drawer.copyLogs'); });
});

/** @param {string} body @param {string} [tone] */
function actionFeedback(body, tone = 'error') {
  const cleaned = stripIpcErrorPrefix(body);
  if (!cleaned) return;
  if (tone !== 'error') { showTickerNotice(cleaned, tone); return; }
  const verbose = cleaned.includes('\n') || cleaned.length > 180;
  const summary = verbose ? firstMeaningfulLine(cleaned, 160) : cleaned;
  actionError = { summary, detail: verbose ? cleaned : '' };
  tickerFolded = false;
  failureExpanded = false;
  syncTickerSurface();
  announceBoot(summary, 'assertive', `action-error:${summary}`);
}

/** @param {string} state */
function hintForState(state) {
  if (state === 'ready') return bootT('boot.hint.ready');
  if (state === 'stopping') return bootT('boot.hint.stopping');
  if (state === 'error') return bootT('boot.hint.error');
  return '';
}

/** @param {string} state */
function labelForState(state) {
  const key = ['idle', 'starting', 'ready', 'stopping', 'error'].includes(state)
    ? `boot.status.${state}`
    : 'boot.status.starting';
  return bootT(key);
}

/** @type {any} */
let latestSnapshot = null;
let countdownTimer = null;
/** @type {any} */
let pluginBoot = null;
let actionNotice = '';
let hintText = '';
let auxText = '';
let latestLogLine = '';
let latestLogImportant = false;
let lastAnnouncedStateKey = '';
let lastAnnouncedRecoveryKey = '';

/**
 * Announce meaningful boot state and recovery transitions through the
 * non-interactive live announcer (never from the 250ms countdown ticker).
 * @param {string} message
 * @param {'polite' | 'assertive'} [politeness]
 * @param {string} [dedupeKey]
 */
function announceBoot(message, politeness = 'polite', dedupeKey) {
  const feedback = /** @type {any} */ (window).shellFeedback;
  if (feedback && typeof feedback.announce === 'function' && message) {
    feedback.announce(message, { politeness, dedupeKey });
  }
}

/**
 * @param {any} snapshot
 * @param {string} state
 */
function announceBootTransitions(snapshot, state) {
  const statusCopy = statusTextEl?.textContent || '';
  const isEn = (/** @type {any} */ (window)).shellI18n?.getLocale?.() === 'en';
  const stateAnnouncement = [statusCopy, hintText].filter(Boolean).join(isEn ? '. ' : '。');
  const stateKey = `${state}:${statusCopy}:${hintText}`;
  if (stateKey !== lastAnnouncedStateKey) {
    lastAnnouncedStateKey = stateKey;
    announceBoot(stateAnnouncement, state === 'error' ? 'assertive' : 'polite', stateKey);
  }
  const recovery = snapshot?.recovery;
  const recoveryStatusKey = recovery?.status
    ? `${recovery.status}:${Number(recovery.attempt) || 0}:${recovery.reason || ''}`
    : '';
  if (recoveryStatusKey === lastAnnouncedRecoveryKey) return;
  lastAnnouncedRecoveryKey = recoveryStatusKey;
  if (!recoveryStatusKey) return;
  const milestone = recoveryText(snapshot);
  if (milestone) {
    announceBoot(milestone, recovery.status === 'exhausted' ? 'assertive' : 'polite', `recovery:${recoveryStatusKey}`);
  }
}

// The ticker line multiplexes three sources with clear precedence:
// folded error summary > recovery feedback > state hint > latest log line.
function refreshTickerLine() {
  if (!tickerLineEl) return;
  const active = getActiveError();
  if (active && tickerFolded) {
    tickerLineEl.classList.toggle('important', false);
    tickerLineEl.textContent = active.summary;
    return;
  }
  const text = auxText || hintText || latestLogLine;
  const important = !auxText && !hintText && latestLogImportant;
  tickerLineEl.classList.toggle('important', important);
  if (important && text) {
    const createGlyph = /** @type {any} */ (window).whaleStatus?.createStatusGlyph;
    const badge = document.createElement('span');
    badge.className = 'ticker-alert-badge';
    if (typeof createGlyph === 'function') {
      badge.append(createGlyph('warn', { className: 'ticker-alert-icon', size: 12 }));
    }
    badge.append(document.createTextNode(bootT('boot.ticker.warning')));
    tickerLineEl.replaceChildren(badge, document.createTextNode(` ${text}`));
  } else {
    tickerLineEl.textContent = text;
  }
}

// The bottom ticker opens a drawer with the full log; closing paths are the
// backdrop, the × button, and Escape.
/** @type {Element | null} */
let lastFocusBeforeDrawer = null;

/** @param {boolean} inert */
function setDrawerBackgroundInert(inert) {
  if (!drawerEl) return;
  const setModalInert = (/** @type {any} */ (window)).whaleFocus?.setModalInert;
  if (typeof setModalInert === 'function') {
    setModalInert(drawerEl, inert);
    return;
  }
  const scene = document.querySelector('.scene');
  if (!scene || !scene.children) return;
  for (const child of scene.children) {
    if (child !== drawerEl && 'inert' in child) {
      /** @type {HTMLElement} */ (child).inert = inert;
    }
  }
}

function openDrawer() {
  if (!drawerEl || !drawerEl.hidden) return;
  lastFocusBeforeDrawer = document.activeElement;
  setDrawerBackgroundInert(true);
  drawerEl.hidden = false;
  if (logEl) logEl.scrollTop = logEl.scrollHeight;
  logCloseEl?.focus?.();
}

function closeDrawer() {
  if (!drawerEl || drawerEl.hidden) return;
  drawerEl.hidden = true;
  setDrawerBackgroundInert(false);
  const restore = /** @type {HTMLElement | null} */ (lastFocusBeforeDrawer);
  lastFocusBeforeDrawer = null;
  if (restore && typeof restore.focus === 'function' && restore.isConnected !== false && !restore.hidden) {
    restore.focus();
  } else if (getActiveError()) {
    (tickerFolded ? tickerExpandEl : tickerCollapseEl)?.focus?.();
  } else {
    tickerInnerEl?.focus?.();
  }
}

function activateTickerPill() {
  if (!getActiveError()) { openDrawer(); return; }
  if (tickerFolded) { tickerFolded = false; syncTickerSurface(); }
}
tickerInnerEl?.addEventListener('click', (event) => {
  const target = /** @type {Element | null} */ (event?.target || null);
  if (typeof target?.closest === 'function' && target.closest('button')) return;
  activateTickerPill();
});
tickerInnerEl?.addEventListener('keydown', (event) => {
  if (event.target !== tickerInnerEl || (event.key !== 'Enter' && event.key !== ' ')) return;
  event.preventDefault();
  activateTickerPill();
});
logCloseEl?.addEventListener('click', closeDrawer);
drawerEl?.addEventListener('click', (event) => { if (event.target === drawerEl) closeDrawer(); });
document.addEventListener('keydown', (event) => {
  if (!drawerEl || drawerEl.hidden) return;
  if (event.key === 'Escape') { event.preventDefault(); closeDrawer(); return; }
  if (event.key !== 'Tab') return;
  const focusables = /** @type {HTMLElement[]} */ ([logCopyEl, logCloseEl, logEl].filter((el) => Boolean(el && !(/** @type {any} */ (el)).disabled)));
  if (!focusables.length) return;
  const idx = document.activeElement ? focusables.indexOf(/** @type {HTMLElement} */ (document.activeElement)) : -1;
  const next = idx < 0 ? (event.shiftKey ? focusables.length - 1 : 0) : (idx + (event.shiftKey ? -1 : 1) + focusables.length) % focusables.length;
  event.preventDefault();
  focusables[next]?.focus();
});

function invoke(method, ...args) {
  try {
    const api = window.shell;
    if (!api || typeof api[method] !== 'function') return Promise.reject(new Error(bootT('boot.error.bridgeUnavailable')));
    return Promise.resolve(api[method](...args));
  } catch (error) {
    return Promise.reject(error);
  }
}

function listen(method, handler) {
  try {
    const api = window.shell;
    if (api && typeof api[method] === 'function') {
      Promise.resolve(api[method](handler)).catch(() => { /* The boot page can close while its unsubscribe or event registration is in flight. */ });
    }
  } catch { /* ignore */ }
}

function recoveryText(snapshot) {
  const recovery = snapshot?.recovery;
  if (!recovery) return '';
  const attempt = Number(recovery.attempt) || 0;
  const maxAttempts = Number(recovery.maxAttempts) || 0;
  if (recovery.status === 'scheduled') {
    const at = Number(recovery.nextRetryAt);
    const seconds = Math.max(1, Math.ceil((Number.isFinite(at) ? Math.max(0, at - Date.now()) : 0) / 1000));
    return bootT('boot.recovery.scheduled', { seconds, attempt, maxAttempts });
  }
  if (recovery.status === 'restarting') return bootT('boot.recovery.restarting', { attempt, maxAttempts });
  if (recovery.status === 'monitoring') return bootT('boot.recovery.monitoring', { attempt, maxAttempts });
  if (recovery.status === 'exhausted') return bootT('boot.recovery.exhausted', { attempt });
  if (recovery.status === 'cancelled') return bootT(recovery.reason === 'disabled' ? 'boot.recovery.disabled' : 'boot.recovery.cancelled');
  return '';
}

function refreshCountdown() {
  if (!latestSnapshot && !actionNotice) {
    if (tickerRecoveryEl) { tickerRecoveryEl.textContent = ''; tickerRecoveryEl.hidden = true; }
    return;
  }
  const recovery = latestSnapshot ? recoveryText(latestSnapshot) : '';
  auxText = [recovery, actionNotice].filter(Boolean).join(' ');
  if (tickerRecoveryEl) { tickerRecoveryEl.textContent = recovery; tickerRecoveryEl.hidden = !recovery; }
  refreshTickerLine();
}

function manageCountdown(snapshot) {
  if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
  if (snapshot?.recovery?.status === 'scheduled') countdownTimer = setInterval(refreshCountdown, 250);
}

function setHint(text) {
  hintText = text || '';
  refreshTickerLine();
}

function applyPluginBootCopy(payload) {
  if (payload.failed) {
    statusTextEl.textContent = bootT('boot.status.pluginFailed');
    statusEl.className = 'status error';
    const described = describeBootFailure(
      { message: payload.error || '', detail: payload.detail || '' },
      { error: payload.error || '' },
    );
    const failMessage = described.summary || bootT('boot.hint.pluginFailed');
    setHint(failMessage);
    showFailure(failMessage, described.detail);
    const colon = (/** @type {any} */ (window)).shellI18n?.getLocale?.() === 'en' ? ': ' : '：';
    announceBoot(`${bootT('boot.status.pluginFailed')}${colon}${failMessage}`, 'assertive', `plugin-failed:${failMessage}`);
    document.body.dataset.state = 'error';
    if (actionsEl) actionsEl.hidden = false;
    updateRetryButton(false, false);
    if (openLauncherEl) openLauncherEl.hidden = false;
    return;
  }
  statusTextEl.textContent = payload.total > 0
    ? bootT('boot.status.pluginLoadingCount', { ready: payload.ready, total: payload.total })
    : bootT('boot.status.pluginLoading');
  statusEl.className = 'status ready';
  setHint(bootT('boot.hint.pluginLoading'));
}

function applyPluginRecoveryCopy(snapshot) {
  if (snapshot?.pluginRecovery?.skipUserPlugins !== true) return false;
  const copy = globalThis.BootRecovery?.skipStartingCopy?.();
  if (!copy) return false;
  statusTextEl.textContent = copy.status;
  statusEl.className = 'status ready';
  setHint(copy.hint);
  document.body.dataset.state = 'starting';
  return true;
}

function renderPluginBoot(payload) {
  pluginBoot = payload;
  if (!payload || payload.settled || latestSnapshot?.state === 'error') return;
  applyPluginBootCopy(payload);
}

/** @param {any} failure @param {any} snapshot @returns {{ summary: string, detail: string }} */
function describeBootFailure(failure, snapshot) {
  const fn = (/** @type {any} */ (globalThis)).BootRecovery?.describeBootFailure;
  if (fn) return fn(failure, snapshot, bootT);
  const raw = stripIpcErrorPrefix(failure?.message || snapshot?.error || '');
  const detail = String(failure?.detail || '').trim();
  const summary = firstMeaningfulLine(raw || detail, 160);
  return { summary, detail: detail || (raw !== summary ? raw : '') };
}

/** @param {boolean} runtimeFailure @param {boolean} recoveryBusy */
function updateRetryButton(runtimeFailure, recoveryBusy) {
  if (!retryEl) return;
  if (retryEl.getAttribute('aria-busy') === 'true') { retryEl.disabled = true; return; }
  retryEl.textContent = globalThis.BootRecovery?.retryActionLabel
    ? globalThis.BootRecovery.retryActionLabel(runtimeFailure)
    : bootT(runtimeFailure ? 'boot.action.restartNow' : 'boot.action.retry');
  retryEl.disabled = recoveryBusy;
}

/** @param {HTMLElement | null} button @param {string} label */
function setButtonLabelIfIdle(button, label) {
  if (button && button.getAttribute('aria-busy') !== 'true') button.textContent = label;
}

function renderState(snapshot) {
  latestSnapshot = snapshot;
  const state = snapshot?.state || 'starting';
  const failure = snapshot?.failure;
  const recovery = snapshot?.recovery;
  const runtimeFailure = state === 'error' && failure?.phase === 'runtime';
  const recoveryBusy = recovery?.status === 'restarting';
  const recoveryScheduled = recovery?.status === 'scheduled';
  document.body.dataset.state = state;

  const usingOfficialRecovery = state === 'starting' && applyPluginRecoveryCopy(snapshot);

  if (!usingOfficialRecovery) {
    statusTextEl.textContent = state === 'error'
      ? (runtimeFailure
        ? bootT('boot.status.runtimeCrash')
        : (globalThis.BootRecovery?.startupErrorLabel?.() || bootT('boot.status.startupError')))
      : labelForState(state);
    statusEl.className = `status ${state}`;
    setHint(runtimeFailure
      ? bootT('boot.hint.runtimeCrash')
      : hintForState(state));
  }

  if (state === 'error') {
    const described = describeBootFailure(failure, snapshot);
    showFailure(described.summary, described.detail);
  } else {
    showFailure('', '');
  }
  announceBootTransitions(snapshot, state);

  const canAct = state === 'error' || recoveryScheduled || recoveryBusy;
  if (!canAct) {
    actionNotice = '';
    actionError = null;
    clearTickerNotice();
    syncTickerSurface();
  }
  refreshCountdown();
  manageCountdown(snapshot);

  actionsEl.hidden = !canAct;
  updateRetryButton(runtimeFailure, recoveryBusy);
  setButtonLabelIfIdle(
    saveLogEl,
    globalThis.BootRecovery?.downloadLogLabel ? globalThis.BootRecovery.downloadLogLabel() : bootT('boot.action.saveLog'),
  );
  // Plugin-level recovery lives on the launcher Recovery Board; the boot
  // page only bridges there on a settled failure.
  setButtonLabelIfIdle(
    openLauncherEl,
    globalThis.BootRecovery?.openLauncherLabel ? globalThis.BootRecovery.openLauncherLabel() : bootT('boot.action.openLauncher'),
  );
  const recoveryStatus = snapshot?.recovery?.status;
  openLauncherEl.hidden = !(globalThis.BootRecovery?.showLauncherBridge
    ? globalThis.BootRecovery.showLauncherBridge(state, recoveryStatus)
    : state === 'error' && recoveryStatus !== 'scheduled' && recoveryStatus !== 'restarting');
  cancelRestartEl.hidden = !recoveryScheduled;
  cancelRestartEl.disabled = recoveryBusy || cancelRestartEl.getAttribute('aria-busy') === 'true';

  if (Array.isArray(snapshot?.logs)) {
    // Merge streamed DOM with the snapshot instead of replacing it: the
    // streamed buffer may hold more history than the snapshot tail, and
    // post-snapshot stream lines stay appended. Whichever side has the
    // longer head wins the shared prefix; a missing tail means divergence
    // (fresh attempt) and the snapshot replaces the buffer.
    const snap = snapshot.logs.map((line) => String(line ?? ''));
    const dom = [...logEl.children].map((li) => li.textContent);
    const idx = snap.length ? dom.lastIndexOf(snap[snap.length - 1]) : -1;
    if (idx === -1) {
      logEl.replaceChildren();
      snap.forEach((line) => appendLog(line));
    } else if (idx + 1 < dom.length || idx < snap.length - 1) {
      const merged = (idx < snap.length - 1 ? snap : dom.slice(0, idx + 1))
        .concat(dom.slice(idx + 1));
      logEl.replaceChildren();
      merged.forEach((line) => appendLog(line));
    }
    updateLogCount();
  }

  if (state === 'ready' && pluginBoot && !pluginBoot.settled && !pluginBoot.failed) {
    applyPluginBootCopy(pluginBoot);
  }
}

function isImportantLog(line) {
  return globalThis.BootRecovery?.isImportantBootLog
    ? globalThis.BootRecovery.isImportantBootLog(line)
    : /ERR_[A-Z0-9_]+|Cannot find (?:package|module)|Error \[|plugin tree failed to load|cannot get property|cannot resolve profile bundle/.test(line);
}

// Only the ambient scene uses this clock. Keep CSS easing and offsets, but
// don't composite a whole window at monitor refresh rate while DSH loads.
function bindBootMotion() {
  const ambient = new Set(['twinkle', 'snow-fall', 'brand-sheen', 'dot-blink', 'pulse']);
  let clock = 0;
  const sync = () => {
    window.clearInterval(clock);
    const tracks = document.getAnimations()
      .filter(animation => animation instanceof CSSAnimation && ambient.has(animation.animationName))
      .map(animation => {
        animation.pause();
        return { animation, from: Number(animation.currentTime) };
      });
    if (!tracks.length || document.hidden) return;
    const start = performance.now();
    clock = window.setInterval(() => {
      const elapsed = performance.now() - start;
      for (const { animation, from } of tracks) {
        if (animation.playState !== 'idle') animation.currentTime = from + elapsed;
      }
    }, Math.ceil(1000 / 24));
  };
  document.addEventListener('animationstart', event => { if (ambient.has(event.animationName)) sync(); });
  document.addEventListener('animationcancel', event => { if (ambient.has(event.animationName)) sync(); });
  document.addEventListener('visibilitychange', sync);
  sync();
}

document.addEventListener('DOMContentLoaded', bindBootMotion, { once: true });

function updateLogCount() {
  const total = logEl?.children?.length ?? 0;
  const counterText = `L ${String(total).padStart(2, '0')}`;
  if (tickerCountEl) tickerCountEl.textContent = counterText;
  if (tickerErrorCountEl) tickerErrorCountEl.textContent = counterText;
  if (logCountEl) logCountEl.textContent = bootT('boot.drawer.lineCount', { count: total });
}

// The ticker only ever paints the latest line; the drawer keeps the full
// buffer (capped) with important lines marked.
function appendLog(line) {
  const text = typeof line === 'string' ? line : String(line ?? '');
  const important = isImportantLog(text);
  const item = document.createElement('li');
  item.textContent = text;
  if (important) item.className = 'important';
  logEl.appendChild(item);
  while (logEl.children.length > 400) logEl.removeChild(logEl.firstChild);
  latestLogLine = text;
  latestLogImportant = important;
  refreshTickerLine();
  updateLogCount();
}

function makeStartupError(message = '') {
  return { state: 'error', error: message, failure: { phase: 'startup', message } };
}

/**
 * @param {HTMLElement | null} button
 * @param {string} busyKey
 * @param {() => Promise<void>} run
 * @param {() => boolean} [isDisabledAfter]
 */
function bindBootAction(button, busyKey, run, isDisabledAfter) {
  button?.addEventListener('click', async () => {
    const btn = /** @type {HTMLButtonElement} */ (button);
    if (btn.getAttribute('aria-busy') === 'true') return;
    actionError = null;
    clearTickerNotice();
    syncTickerSurface();
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    const restoreLabel = window.shellFeedback.buttonBusy(btn, bootT(busyKey));
    try {
      await run();
    } finally {
      restoreLabel();
      btn.removeAttribute('aria-busy');
      btn.disabled = isDisabledAfter ? isDisabledAfter() : false;
    }
  });
}

if (retryEl) {
  const retryButton = retryEl;
  retryButton.addEventListener('click', () => {
    if (retryButton.getAttribute('aria-busy') === 'true') return;
    actionNotice = '';
    actionError = null;
    clearTickerNotice();
    retryButton.disabled = true;
    retryButton.setAttribute('aria-busy', 'true');
    const restoreLabel = (/** @type {any} */ (window)).shellFeedback.buttonBusy(retryButton, bootT('boot.busy.restarting'));
    cancelRestartEl.hidden = true;
    renderState({ state: 'starting', recovery: { status: 'inactive' } });
    invoke('restart')
      .then((snapshot) => {
        if (snapshot && snapshot.state && snapshot.ok !== false) { renderState(snapshot); return; }
        renderState(makeStartupError(snapshot?.error ? String(snapshot.error) : bootT('boot.error.restartRejected')));
      })
      .catch((error) => renderState(makeStartupError(error.message || String(error))))
      .finally(() => {
        restoreLabel();
        retryButton.removeAttribute('aria-busy');
        const snap = /** @type {any} */ (latestSnapshot);
        updateRetryButton(snap?.state === 'error' && snap?.failure?.phase === 'runtime', snap?.recovery?.status === 'restarting');
      });
  });
}

bindBootAction(cancelRestartEl, 'boot.busy.cancelling', async () => {
  try { renderState(await invoke('cancelRestart')); } catch (error) {
    actionFeedback(bootT('boot.error.cancelFailed', { message: stripIpcErrorPrefix(error instanceof Error ? error.message : error) }));
  }
}, () => latestSnapshot?.recovery?.status === 'restarting');

bindBootAction(openLauncherEl, 'boot.busy.opening', async () => {
  try {
    const result = await invoke('openLauncher');
    if (result && result.ok === false) {
      actionFeedback(bootT('boot.error.openLauncherFailed', { message: stripIpcErrorPrefix(result.error || result.reason || bootT('boot.error.unknown')) }));
    }
  } catch (error) {
    actionFeedback(bootT('boot.error.openLauncherFailed', { message: stripIpcErrorPrefix(error instanceof Error ? error.message : error) }));
  }
});

bindBootAction(saveLogEl, 'boot.busy.saving', async () => {
  try {
    const result = await invoke('saveBootLog');
    if (!result || result.canceled) return;
    if (result.ok) actionFeedback(bootT('boot.notice.logSaved', { path: result.path }), 'success');
    else actionFeedback(bootT('boot.error.saveLogFailed', { message: stripIpcErrorPrefix(result.error || bootT('boot.error.unknown')) }));
  } catch (error) {
    actionFeedback(bootT('boot.error.saveLogFailed', { message: stripIpcErrorPrefix(error instanceof Error ? error.message : error) }));
  }
});

invoke('getState')
  .then(renderState)
  .catch((error) => renderState(makeStartupError(error.message || String(error))));

listen('onState', renderState);
listen('onLog', (payload) => (Array.isArray(payload) ? payload : [payload]).forEach(appendLog));
listen('onPluginBoot', renderPluginBoot);
if (typeof window.watchShellTheme === 'function') window.watchShellTheme();
updateLogCount();
if ((/** @type {any} */ (window)).shellI18n) {
  (/** @type {any} */ (window)).shellI18n.watchLocale((/** @type {any} */ (window)).shell);
  (/** @type {any} */ (window)).shellI18n.subscribe(() => {
    updateLogCount();
    syncTickerSurface();
    if (latestSnapshot) {
      renderState(latestSnapshot);
    } else if (pluginBoot && !pluginBoot.settled) {
      applyPluginBootCopy(pluginBoot);
    } else if (statusTextEl) {
      statusTextEl.textContent = labelForState('starting');
    }
  });
}
