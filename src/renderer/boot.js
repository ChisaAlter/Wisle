const statusEl = document.getElementById('status');
const statusTextEl = document.getElementById('status-text');
const failureEl = document.getElementById('failure');
const actionsEl = document.getElementById('actions');
const logEl = document.getElementById('log');
const tickerInnerEl = document.getElementById('ticker-inner');
const tickerLineEl = document.getElementById('ticker-line');
const tickerCountEl = document.getElementById('ticker-count');
const drawerEl = document.getElementById('logdrawer');
const logCountEl = document.getElementById('log-count');
const logCloseEl = document.getElementById('log-close');
const retryEl = /** @type {HTMLButtonElement | null} */ (document.getElementById('retry'));
const cancelRestartEl = document.getElementById('cancel-restart');
const openLauncherEl = document.getElementById('open-launcher');
const saveLogEl = document.getElementById('save-log');
const BOOT_FALLBACK_ZH = {
  'boot.failure.detailsTitle': '启动详情',
  'boot.drawer.lineCount': '{count} 行',
  'boot.busy.saving': '保存中…',
  'boot.busy.restarting': '正在重启…',
  'boot.busy.cancelling': '正在取消…',
  'boot.busy.opening': '打开中…',
  'boot.notice.logSaved': '日志已保存：{path}',
  'boot.error.saveLogFailed': '保存日志失败：{message}',
  'boot.error.restartRejected': '重启失败，请稍后重试',
  'boot.error.cancelFailed': '取消自动重启失败：{message}',
  'boot.error.openLauncherFailed': '打开启动器失败：{message}',
  'boot.error.unknown': '未知错误',
  'boot.ticker.warning': '警告',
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

const failurePanel = document.createElement('div');
failurePanel.append(failureEl);
const failureFeedback = window.shellFeedback.mountProgress(failurePanel, { title: bootT('boot.failure.detailsTitle') });
let lastFailureText = '';

function showFailure(text) {
  failureEl.textContent = text;
  failureEl.hidden = !text;
  if (text) failureFeedback.show({ active: false, reset: text !== lastFailureText, label: bootT('boot.failure.detailsTitle') });
  else failureFeedback.hide();
  lastFailureText = text;
}

function actionFeedback(body, tone = 'error') {
  window.shellFeedback.notice({ body, tone });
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
// recovery/action feedback > state hint > latest log line.
function refreshTickerLine() {
  if (!tickerLineEl) return;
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
  if (restore && typeof restore.focus === 'function' && restore.isConnected !== false) {
    restore.focus();
  } else {
    tickerInnerEl?.focus?.();
  }
}

tickerInnerEl?.addEventListener('click', openDrawer);
tickerInnerEl?.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    openDrawer();
  }
});
logCloseEl?.addEventListener('click', closeDrawer);
drawerEl?.addEventListener('click', (event) => {
  if (event.target === drawerEl) {
    closeDrawer();
  }
});
document.addEventListener('keydown', (event) => {
  if (!drawerEl || drawerEl.hidden) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    closeDrawer();
    return;
  }
  if (event.key === 'Tab') {
    const focusables = /** @type {HTMLElement[]} */ (
      [logCloseEl, logEl].filter((el) => Boolean(el && !(/** @type {any} */ (el)).disabled))
    );
    if (!focusables.length) return;
    const active = /** @type {HTMLElement | null} */ (document.activeElement);
    const idx = active ? focusables.indexOf(active) : -1;
    const next = idx < 0
      ? (event.shiftKey ? focusables.length - 1 : 0)
      : (idx + (event.shiftKey ? -1 : 1) + focusables.length) % focusables.length;
    event.preventDefault();
    focusables[next]?.focus();
  }
});

function invoke(method, ...args) {
  try {
    const api = window.shell;
    if (!api || typeof api[method] !== 'function') {
      return Promise.reject(new Error(bootT('boot.error.bridgeUnavailable')));
    }
    return Promise.resolve(api[method](...args));
  } catch (error) {
    return Promise.reject(error);
  }
}

function listen(method, handler) {
  try {
    const api = window.shell;
    if (!api || typeof api[method] !== 'function') {
      return;
    }
    Promise.resolve(api[method](handler)).catch(() => { /* The boot page can close while its unsubscribe or event registration is in flight. */ });
  } catch {
    // ignore
  }
}

function recoveryText(snapshot) {
  const recovery = snapshot?.recovery;
  if (!recovery) {
    return '';
  }
  const attempt = Number(recovery.attempt) || 0;
  const maxAttempts = Number(recovery.maxAttempts) || 0;
  if (recovery.status === 'scheduled') {
    const at = Number(recovery.nextRetryAt);
    const remaining = Number.isFinite(at) ? Math.max(0, at - Date.now()) : 0;
    const seconds = Math.max(1, Math.ceil(remaining / 1000));
    return bootT('boot.recovery.scheduled', { seconds, attempt, maxAttempts });
  }
  if (recovery.status === 'restarting') {
    return bootT('boot.recovery.restarting', { attempt, maxAttempts });
  }
  if (recovery.status === 'monitoring') {
    return bootT('boot.recovery.monitoring', { attempt, maxAttempts });
  }
  if (recovery.status === 'exhausted') {
    return bootT('boot.recovery.exhausted', { attempt });
  }
  if (recovery.status === 'cancelled') {
    return bootT(recovery.reason === 'disabled' ? 'boot.recovery.disabled' : 'boot.recovery.cancelled');
  }
  return '';
}

function refreshCountdown() {
  if (!latestSnapshot && !actionNotice) {
    return;
  }
  const recovery = latestSnapshot ? recoveryText(latestSnapshot) : '';
  auxText = [recovery, actionNotice].filter(Boolean).join(' ');
  refreshTickerLine();
}

function manageCountdown(snapshot) {
  if (countdownTimer) {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }
  if (snapshot?.recovery?.status === 'scheduled') {
    countdownTimer = setInterval(refreshCountdown, 250);
  }
}

function setHint(text) {
  hintText = text || '';
  refreshTickerLine();
}

function applyPluginBootCopy(payload) {
  if (payload.failed) {
    statusTextEl.textContent = bootT('boot.status.pluginFailed');
    statusEl.className = 'status error';
    const failMessage = payload.error || bootT('boot.hint.pluginFailed');
    setHint(failMessage);
    showFailure(failMessage);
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
  if (!payload || payload.settled) {
    return;
  }
  if (latestSnapshot?.state === 'error') {
    return;
  }
  applyPluginBootCopy(payload);
}

// Failure copy for people, not logs: known technical failures map to a
// localized cause + next step; the raw message stays in the log dock.
/** @type {Array<[RegExp, string]>} */
const FAILURE_TEXT_PATTERNS = [
  [/spawn\s+\S+\s+ENOENT|ENOENT/i, 'boot.failure.enoent'],
  [/EADDRINUSE|address already in use/i, 'boot.failure.eaddrinuse'],
  [/EACCES|permission denied|EPERM/i, 'boot.failure.eacces'],
  [/dsh 进程结束|exit(?:ed)?\s+(?:with|code)/i, 'boot.failure.exited'],
];

function failureText(failure, snapshot) {
  const raw = String(failure?.message || snapshot?.error || '').trim();
  if (!raw) {
    return '';
  }
  for (const [pattern, key] of FAILURE_TEXT_PATTERNS) {
    if (pattern.test(raw)) {
      return bootT('boot.failure.detailsSuffix', { text: bootT(key) });
    }
  }
  // A plain sentence (spaces, CJK, punctuation) is already user copy; a bare
  // technical token is not.
  if (!/^[A-Za-z][\w./:-]*$/.test(raw)) {
    return raw;
  }
  return bootT('boot.failure.generic');
}

/**
 * @param {boolean} runtimeFailure
 * @param {boolean} recoveryBusy
 */
function updateRetryButton(runtimeFailure, recoveryBusy) {
  if (!retryEl) return;
  if (retryEl.getAttribute('aria-busy') === 'true') {
    retryEl.disabled = true;
    return;
  }
  retryEl.textContent = globalThis.BootRecovery?.retryActionLabel
    ? globalThis.BootRecovery.retryActionLabel(runtimeFailure)
    : bootT(runtimeFailure ? 'boot.action.restartNow' : 'boot.action.retry');
  retryEl.disabled = recoveryBusy;
}

/** @param {HTMLElement | null} button @param {string} label */
function setButtonLabelIfIdle(button, label) {
  if (button && button.getAttribute('aria-busy') !== 'true') {
    button.textContent = label;
  }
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

  showFailure(state === 'error' ? failureText(failure, snapshot) : '');
  announceBootTransitions(snapshot, state);

  const canAct = state === 'error' || recoveryScheduled || recoveryBusy;
  if (!canAct) {
    actionNotice = '';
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
  tickerCountEl.textContent = `L ${String(total).padStart(2, '0')}`;
  logCountEl.textContent = bootT('boot.drawer.lineCount', { count: total });
}

// The ticker only ever paints the latest line; the drawer keeps the full
// buffer (capped) with important lines marked.
function appendLog(line) {
  const text = typeof line === 'string' ? line : String(line ?? '');
  const important = isImportantLog(text);
  const item = document.createElement('li');
  item.textContent = text;
  if (important) {
    item.className = 'important';
  }
  logEl.appendChild(item);
  while (logEl.children.length > 400) {
    logEl.removeChild(logEl.firstChild);
  }
  latestLogLine = text;
  latestLogImportant = important;
  refreshTickerLine();
  updateLogCount();
}

if (retryEl) {
  const retryButton = retryEl;
  retryButton.addEventListener('click', () => {
    if (retryButton.getAttribute('aria-busy') === 'true') return;
    actionNotice = '';
    retryButton.disabled = true;
    retryButton.setAttribute('aria-busy', 'true');
    const restoreLabel = (/** @type {any} */ (window)).shellFeedback.buttonBusy(retryButton, bootT('boot.busy.restarting'));
    cancelRestartEl.hidden = true;
    renderState({ state: 'starting', recovery: { status: 'inactive' } });
    invoke('restart')
      .then((snapshot) => {
        if (snapshot && snapshot.state && snapshot.ok !== false) {
          renderState(snapshot);
          return;
        }
        const message = snapshot && snapshot.error ? String(snapshot.error) : bootT('boot.error.restartRejected');
        renderState({
          state: 'error',
          error: message,
          failure: {
            phase: 'startup',
            message,
          },
        });
      })
      .catch((error) => {
        renderState({
          state: 'error',
          error: error.message || String(error),
          failure: {
            phase: 'startup',
            message: error.message || String(error),
          },
        });
      })
      .finally(() => {
        restoreLabel();
        retryButton.removeAttribute('aria-busy');
        const snap = /** @type {any} */ (latestSnapshot);
        updateRetryButton(
          snap?.state === 'error' && snap?.failure?.phase === 'runtime',
          snap?.recovery?.status === 'restarting',
        );
      });
  });
}

cancelRestartEl.addEventListener('click', async () => {
  if (cancelRestartEl.getAttribute('aria-busy') === 'true') return;
  cancelRestartEl.disabled = true;
  cancelRestartEl.setAttribute('aria-busy', 'true');
  const restoreLabel = window.shellFeedback.buttonBusy(cancelRestartEl, bootT('boot.busy.cancelling'));
  try {
    renderState(await invoke('cancelRestart'));
  } catch (error) {
    actionFeedback(bootT('boot.error.cancelFailed', { message: error.message || String(error) }));
  } finally {
    restoreLabel();
    cancelRestartEl.removeAttribute('aria-busy');
    cancelRestartEl.disabled = latestSnapshot?.recovery?.status === 'restarting';
  }
});

openLauncherEl.addEventListener('click', async () => {
  if (openLauncherEl.getAttribute('aria-busy') === 'true') return;
  openLauncherEl.disabled = true;
  openLauncherEl.setAttribute('aria-busy', 'true');
  const restoreLabel = window.shellFeedback.buttonBusy(openLauncherEl, bootT('boot.busy.opening'));
  try {
    const result = await invoke('openLauncher');
    if (result && result.ok === false) {
      actionFeedback(bootT('boot.error.openLauncherFailed', { message: result.error || result.reason || bootT('boot.error.unknown') }));
    }
  } catch (error) {
    actionFeedback(bootT('boot.error.openLauncherFailed', { message: error.message || String(error) }));
  } finally {
    restoreLabel();
    openLauncherEl.disabled = false;
    openLauncherEl.removeAttribute('aria-busy');
  }
});

saveLogEl.addEventListener('click', async () => {
  if (saveLogEl.getAttribute('aria-busy') === 'true') return;
  saveLogEl.disabled = true;
  saveLogEl.setAttribute('aria-busy', 'true');
  const restoreLabel = window.shellFeedback.buttonBusy(saveLogEl, bootT('boot.busy.saving'));
  try {
    const result = await invoke('saveBootLog');
    if (!result || result.canceled) return;
    if (result.ok) {
      actionFeedback(bootT('boot.notice.logSaved', { path: result.path }), 'success');
    } else {
      actionFeedback(bootT('boot.error.saveLogFailed', { message: result.error || bootT('boot.error.unknown') }));
    }
  } catch (error) {
    actionFeedback(bootT('boot.error.saveLogFailed', { message: error.message || String(error) }));
  } finally {
    restoreLabel();
    saveLogEl.disabled = false;
    saveLogEl.removeAttribute('aria-busy');
  }
});

invoke('getState')
  .then(renderState)
  .catch((error) => {
    renderState({
      state: 'error',
      error: error.message || String(error),
      failure: {
        phase: 'startup',
        message: error.message || String(error),
      },
    });
  });

listen('onState', renderState);
listen('onLog', (payload) => (Array.isArray(payload) ? payload : [payload]).forEach(appendLog));
listen('onPluginBoot', renderPluginBoot);
if (typeof window.watchShellTheme === 'function') {
  window.watchShellTheme();
}
updateLogCount();
if ((/** @type {any} */ (window)).shellI18n) {
  (/** @type {any} */ (window)).shellI18n.watchLocale((/** @type {any} */ (window)).shell);
  (/** @type {any} */ (window)).shellI18n.subscribe(() => {
    updateLogCount();
    if (latestSnapshot) {
      renderState(latestSnapshot);
    } else if (pluginBoot && !pluginBoot.settled) {
      applyPluginBootCopy(pluginBoot);
    }
  });
}
