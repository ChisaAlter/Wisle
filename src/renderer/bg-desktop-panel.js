(function () {
  'use strict';

  /**
   * @typedef {{
   *   platform: string,
   *   binaryAvailable: boolean,
   *   enabled: boolean,
   *   supported: boolean,
   *   unsupportedReason: string,
   *   phase: string,
   *   authMode: string,
   *   windowMode: string,
   *   childSessionId: number | null,
   *   hostLocked: boolean,
   *   lastError: string,
   *   precheck: {
   *     osVersion: string,
   *     productTypeName: string,
   *     skuSupported: boolean,
   *     childSessionsEnabled: boolean,
   *     termServiceState: string,
   *     authPackage: string,
   *     samName: string,
   *     passwordLikelyRequired: boolean,
   *     reasons: string[],
   *   } | null,
   *   events: { at: string, level: string, code: string, message: string }[],
   * }} BgDesktopSnapshot
   * @typedef {{
   *   getState: () => Promise<BgDesktopSnapshot>,
   *   sendCommand: (payload: Record<string, unknown>) => Promise<{ ok?: boolean, error?: string, snapshot?: BgDesktopSnapshot }>,
   *   close: () => void,
   *   onState: (listener: (snapshot: BgDesktopSnapshot) => void) => () => void,
   *   onTheme: (listener: (theme: { scheme?: string }) => void) => () => void,
   * }} PanelBridge
   */

  const bridge = /** @type {PanelBridge | undefined} */ (
    /** @type {any} */ (window).dshBgDesktopPanel
  );
  if (!bridge) return;

  const resilience = /** @type {any} */ (window).dshIpcResilience;

  /**
   * @param {unknown} error
   * @param {string} [fallback]
   * @returns {string}
   */
  function normalizeError(error, fallback = '操作失败，请重试。') {
    if (resilience && typeof resilience.normalizeIpcError === 'function') {
      return resilience.normalizeIpcError(error, fallback);
    }
    const raw = error instanceof Error ? error.message : String(error ?? '');
    return raw
      .replace(/^Error invoking remote method '[^']*':\s*/i, '')
      .replace(/^Error:\s*/i, '')
      .trim() || fallback;
  }

  const WINDOW_MODE_LABELS = {
    pip: '画中画',
    normal: '普通窗口',
    minimized: '最小化',
    hidden: '隐藏',
  };

  const PHASE_LABELS = {
    unsupported: '不可用',
    idle: '待命',
    enabling: '正在启用',
    starting: '连接中',
    ready: '运行中',
    stopping: '正在停止',
    error: '异常',
  };

  /** @param {string} id @returns {HTMLElement | null} */
  const el = (id) => document.getElementById(id);

  /** @type {BgDesktopSnapshot | null} */
  let latest = null;
  let busy = false;
  let pendingButtonId = '';
  let startupError = '';
  let startupLoading = false;
  let transientError = '';
  /** @type {string[]} */
  let renderedEventKeys = [];

  /** @param {{ scheme?: string } | null | undefined} theme */
  function applyTheme(theme) {
    const scheme = theme && theme.scheme === 'light' ? 'light' : 'dark';
    const dark = scheme === 'dark';
    document.documentElement.toggleAttribute('data-ds-dark-theme', dark);
    document.documentElement.style.colorScheme = scheme;
    document.body?.toggleAttribute('data-ds-dark-theme', dark);
    const applyShellTheme = /** @type {{ applyShellTheme?: (theme: unknown) => void }} */ (/** @type {unknown} */ (window)).applyShellTheme;
    if (typeof applyShellTheme === 'function') {
      applyShellTheme(theme && typeof theme === 'object' ? { ...theme, scheme } : { scheme });
    }
  }

  /** @param {HTMLElement} list @param {string} term @param {string} value */
  function appendFact(list, term, value) {
    const dt = document.createElement('dt');
    dt.textContent = term;
    const dd = document.createElement('dd');
    dd.textContent = value;
    list.append(dt, dd);
  }

  /** @param {BgDesktopSnapshot} snap */
  function renderPrecheck(snap) {
    const facts = el('precheck-facts');
    if (facts) {
      facts.replaceChildren();
      const pre = snap.precheck;
      if (!pre) {
        appendFact(facts, '环境状态', snap.supported ? '未检测' : snap.unsupportedReason);
      } else {
        appendFact(facts, '系统版本', `${pre.osVersion}（${pre.productTypeName || '未知版本'}）`);
        appendFact(facts, '后台桌面环境', pre.childSessionsEnabled ? '已启用' : '未启用');
        appendFact(facts, '远程桌面服务', pre.termServiceState || '未知');
        appendFact(facts, '当前登录账号', `${pre.samName || '-'} / ${pre.authPackage || '-'}`);
        appendFact(facts, '密码登录要求', pre.passwordLikelyRequired ? '需登录密码' : '支持免密');
      }
    }

    const reasons = el('reason-list');
    if (reasons) {
      reasons.replaceChildren();
      const list = snap.precheck ? snap.precheck.reasons : [];
      reasons.hidden = list.length === 0;
      for (const item of list) {
        const li = document.createElement('li');
        li.textContent = item;
        reasons.append(li);
      }
    }
  }

  /**
   * @param {{ at: string, level: string, code: string, message: string }} entry
   * @returns {string}
   */
  function eventEntryKey(entry) {
    return `${entry.at}\0${entry.level}\0${entry.code}\0${entry.message}`;
  }

  /**
   * @param {{ at: string, level: string, code: string, message: string }} entry
   * @returns {HTMLLIElement}
   */
  function createEventRow(entry) {
    const li = document.createElement('li');
    li.className = 'event-item';
    li.dataset.level = entry.level;
    const createGlyph = /** @type {any} */ (window).whaleStatus?.createStatusGlyph;
    if (entry.level === 'error' || entry.level === 'warn') {
      const badge = document.createElement('span');
      badge.className = 'event-badge';
      badge.dataset.level = entry.level;
      if (typeof createGlyph === 'function') {
        badge.append(createGlyph(entry.level, { className: 'event-badge-icon', size: 12 }));
      }
      badge.append(document.createTextNode(entry.level === 'error' ? '错误' : '警告'));
      li.append(badge);
    }
    const timeText = entry.at.length >= 19 ? entry.at.slice(11, 19) : entry.at;
    const msg = document.createElement('span');
    msg.className = 'event-message';
    msg.textContent = `[${timeText}] ${entry.message}`;
    li.append(msg);
    return li;
  }

  /** @param {BgDesktopSnapshot} snap */
  function renderEvents(snap) {
    const eventList = el('event-list');
    if (!eventList) return;
    const entries = Array.isArray(snap.events) ? snap.events : [];
    if (entries.length === 0) {
      renderedEventKeys = [];
      const existingEmpty = eventList.children.length === 1
        && (/** @type {HTMLElement} */ (eventList.children[0])).dataset?.empty === 'true';
      if (!existingEmpty) {
        const li = document.createElement('li');
        li.className = 'event-item';
        li.dataset.empty = 'true';
        li.textContent = '暂无运行事件。';
        eventList.replaceChildren(li);
      }
      return;
    }
    const nextKeys = entries.map(eventEntryKey);
    const hasEmptyPlaceholder = eventList.children.length === 1
      && (/** @type {HTMLElement} */ (eventList.children[0])).dataset?.empty === 'true';

    // When events grow monotonically, insert only newly added rows so role="log"
    // announces just the additions without re-reading prior history.
    const isPrefixExtension = !hasEmptyPlaceholder
      && renderedEventKeys.length > 0
      && renderedEventKeys.length <= nextKeys.length
      && renderedEventKeys.every((key, idx) => key === nextKeys[idx]);

    if (isPrefixExtension) {
      for (let i = renderedEventKeys.length; i < entries.length; i += 1) {
        eventList.prepend(createEventRow(entries[i]));
      }
      renderedEventKeys = nextKeys;
      return;
    }

    if (hasEmptyPlaceholder) {
      eventList.children[0].remove();
    } else if (renderedEventKeys.length > 0) {
      eventList.replaceChildren();
    }
    for (let i = 0; i < entries.length; i += 1) {
      eventList.prepend(createEventRow(entries[i]));
    }
    renderedEventKeys = nextKeys;
  }

  /** @param {BgDesktopSnapshot} snap */
  function renderControls(snap) {
    const running = snap.phase === 'starting' || snap.phase === 'ready' || snap.phase === 'stopping';
    const childEnabled = snap.precheck ? snap.precheck.childSessionsEnabled : true;
    const setDisabled = (/** @type {string} */ id, /** @type {boolean} */ disabled) => {
      const btn = el(id);
      if (btn instanceof HTMLButtonElement) {
        btn.disabled = disabled;
        if (busy && pendingButtonId === id) {
          if (typeof btn.setAttribute === 'function') btn.setAttribute('aria-busy', 'true');
        } else if (typeof btn.removeAttribute === 'function') {
          btn.removeAttribute('aria-busy');
        }
      }
    };

    setDisabled('btn-precheck', busy || !snap.supported);
    setDisabled('btn-enable', busy || !snap.supported || snap.phase === 'enabling');
    setDisabled('btn-restore', busy || !snap.supported);
    setDisabled('btn-start', busy || !snap.supported || running || !childEnabled);
    setDisabled('btn-stop', busy || !running);
    setDisabled('btn-vis-pip', busy || snap.phase !== 'ready');
    setDisabled('btn-vis-normal', busy || snap.phase !== 'ready');
    setDisabled('btn-vis-hidden', busy || snap.phase !== 'ready');
    setDisabled('btn-focus', busy || snap.phase !== 'ready');
  }

  /** @param {BgDesktopSnapshot | null} snap */
  function renderErrorBanner(snap) {
    const errorBanner = el('error-banner');
    if (!errorBanner) return;
    if (startupError && !snap) {
      const row = document.createElement('div');
      row.className = 'error-banner-row';
      const text = document.createElement('span');
      text.className = 'error-banner-text';
      text.textContent = startupError;
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'btn ghost';
      retryBtn.id = 'btn-retry-init';
      retryBtn.textContent = startupLoading ? '正在重试…' : '重试';
      retryBtn.disabled = startupLoading;
      retryBtn.addEventListener('click', () => { void initialLoader.retry(); });
      row.append(text, retryBtn);
      errorBanner.replaceChildren(row);
      errorBanner.hidden = false;
      return;
    }
    const baseMsg = snap ? (snap.supported ? snap.lastError : snap.unsupportedReason) : '';
    const msg = transientError || baseMsg || '';
    errorBanner.hidden = !msg;
    if (errorBanner.children.length > 0 || errorBanner.textContent !== msg) {
      errorBanner.textContent = msg;
    }
  }

  /** @param {string} message */
  function renderStartupError(message) {
    startupError = message;
    const badge = el('phase-badge');
    if (badge) {
      badge.dataset.phase = 'error';
      badge.textContent = PHASE_LABELS.error;
    }
    renderErrorBanner(null);
    for (const id of [
      'btn-precheck', 'btn-enable', 'btn-restore', 'btn-start', 'btn-stop',
      'btn-vis-pip', 'btn-vis-normal', 'btn-vis-hidden', 'btn-focus',
    ]) {
      const btn = el(id);
      if (btn && 'disabled' in btn) /** @type {HTMLButtonElement} */ (btn).disabled = true;
    }
  }

  /** @param {BgDesktopSnapshot} snap */
  function render(snap) {
    startupError = '';
    startupLoading = false;
    latest = snap;
    const badge = el('phase-badge');
    if (badge) {
      badge.dataset.phase = snap.phase;
      const nextBadgeText = PHASE_LABELS[/** @type {keyof typeof PHASE_LABELS} */ (snap.phase)] || snap.phase;
      if (badge.textContent !== nextBadgeText) badge.textContent = nextBadgeText;
    }

    renderErrorBanner(snap);

    const meta = el('session-meta');
    if (meta) {
      const parts = [];
      if (snap.childSessionId !== null) parts.push(`后台桌面 ${snap.childSessionId}`);
      const modeLabel = WINDOW_MODE_LABELS[/** @type {keyof typeof WINDOW_MODE_LABELS} */ (snap.windowMode)] || snap.windowMode;
      parts.push(`窗口模式：${modeLabel}`);
      if (snap.hostLocked) parts.push('本机已锁屏');
      const nextMetaText = parts.join(' · ');
      if (meta.textContent !== nextMetaText) meta.textContent = nextMetaText;
    }

    const authSelect = el('auth-select');
    if (authSelect instanceof HTMLSelectElement && snap.authMode) {
      authSelect.value = snap.authMode;
    }

    renderPrecheck(snap);
    renderEvents(snap);
    renderControls(snap);
  }

  /**
   * @param {Record<string, unknown>} payload
   * @param {string} [buttonId]
   */
  async function send(payload, buttonId = '') {
    if (!bridge || busy) return;
    busy = true;
    pendingButtonId = buttonId;
    transientError = '';
    if (latest) render(latest);
    try {
      const res = await bridge.sendCommand(payload);
      if (res && (res.ok === false || res.error)) {
        transientError = normalizeError(res.error, '操作失败，请重试。');
      } else {
        transientError = '';
      }
      if (res && res.snapshot) render(res.snapshot);
      else renderErrorBanner(latest);
    } catch (error) {
      transientError = normalizeError(error, '操作失败，请重试。');
      renderErrorBanner(latest);
    } finally {
      busy = false;
      pendingButtonId = '';
      if (latest) render(latest);
      else renderErrorBanner(null);
    }
  }

  el('btn-precheck')?.addEventListener('click', () => { void send({ action: 'precheck' }, 'btn-precheck'); });
  el('btn-enable')?.addEventListener('click', () => {
    const chkMin = el('chk-suppress-min');
    const chkTs = el('chk-allow-ts');
    void send({
      action: 'enable',
      suppressMinimized: chkMin instanceof HTMLInputElement ? chkMin.checked : true,
      allowTsConnections: chkTs instanceof HTMLInputElement ? chkTs.checked : false,
    }, 'btn-enable');
  });
  el('btn-restore')?.addEventListener('click', () => { void send({ action: 'restore' }, 'btn-restore'); });
  el('btn-start')?.addEventListener('click', () => {
    const sel = el('auth-select');
    const authMode = sel instanceof HTMLSelectElement ? sel.value : 'credui';
    void send({ action: 'start', authMode, windowMode: 'pip' }, 'btn-start');
  });
  el('btn-stop')?.addEventListener('click', () => { void send({ action: 'stop' }, 'btn-stop'); });
  el('btn-vis-pip')?.addEventListener('click', () => { void send({ action: 'set_visibility', windowMode: 'pip' }, 'btn-vis-pip'); });
  el('btn-vis-normal')?.addEventListener('click', () => { void send({ action: 'set_visibility', windowMode: 'normal' }, 'btn-vis-normal'); });
  el('btn-vis-hidden')?.addEventListener('click', () => { void send({ action: 'set_visibility', windowMode: 'hidden' }, 'btn-vis-hidden'); });
  el('btn-focus')?.addEventListener('click', () => { void send({ action: 'focus' }, 'btn-focus'); });

  const initialLoader = resilience && typeof resilience.createInitialLoader === 'function'
    ? resilience.createInitialLoader({
      load: () => bridge.getState(),
      onSuccess: (/** @type {BgDesktopSnapshot} */ snap) => render(snap),
      onError: (/** @type {string} */ message) => renderStartupError(message),
      onLoadingChange: (/** @type {boolean} */ loading) => {
        startupLoading = loading;
        if (startupError && !latest) renderErrorBanner(null);
      },
      fallbackMessage: '无法加载后台桌面状态，请重试。',
    })
    : {
      load: () => Promise.resolve(bridge.getState()).then(
        (/** @type {BgDesktopSnapshot} */ snap) => { render(snap); return true; },
        (/** @type {unknown} */ error) => { renderStartupError(normalizeError(error, '无法加载后台桌面状态，请重试。')); return false; },
      ),
      retry: () => Promise.resolve(bridge.getState()).then(
        (/** @type {BgDesktopSnapshot} */ snap) => { render(snap); return true; },
        (/** @type {unknown} */ error) => { renderStartupError(normalizeError(error, '无法加载后台桌面状态，请重试。')); return false; },
      ),
    };

  bridge.onTheme(applyTheme);
  bridge.onState(render);
  void initialLoader.load();
})();
