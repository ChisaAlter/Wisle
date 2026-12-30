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
   *   onLocale?: (listener: (locale: unknown) => void) => () => void,
   * }} PanelBridge
   */

  const bridge = /** @type {PanelBridge | undefined} */ (
    /** @type {any} */ (window).dshBgDesktopPanel
  );
  if (!bridge) return;

  const resilience = /** @type {any} */ (window).dshIpcResilience;
  /** @type {Record<'zh' | 'en', Record<string, string>>} */
  const COPY = {
    zh: {
      title: '后台桌面控制台 - Wisle', heading: 'Windows 后台桌面',
      aboutLabel: 'Windows 后台桌面', aboutText: '在后台创建独立的 Windows 桌面供智能体操作鼠标与键盘，不抢占主桌面焦点和输入。\n• 需要 Windows 专业版、企业版或教育版（家庭版不支持）。\n• 仅隔离界面与焦点，与主桌面共用账号权限和本地文件，并非沙箱。',
      aboutAria: '关于「Windows 后台桌面」的说明', securityTitle: '安全边界说明：',
      securityBody: '非沙箱：仅隔离界面与焦点，与主桌面共用账号权限与文件。锁屏时暂停敏感操作，凭据仅驻留内存。',
      precheckTitle: '系统环境预检', precheck: '重新检测', suppressTitle: '最小化窗口时保持后台桌面持续渲染',
      suppressMin: '最小化时保持运行', allowTsTitle: '仅当本地连接被禁用时勾选', allowTs: '允许常规远程桌面',
      enable: '启用环境（管理员）', restore: '还原配置（管理员）', controlsTitle: '后台桌面控制',
      disconnected: '未连接', authLabel: '登录认证方式', 'auth.credui': '系统凭据窗口（推荐）',
      'auth.sso': '免密登录（SSO）', 'auth.rdp': '远程桌面登录窗口', start: '启动后台桌面',
      stop: '停止并注销', 'mode.pip': '画中画窗口', 'mode.normal': '普通窗口',
      'mode.hidden': '后台隐藏', focus: '置顶接管', log: '运行日志',
      'phase.unsupported': '不可用', 'phase.idle': '待命', 'phase.enabling': '正在启用',
      'phase.starting': '连接中', 'phase.ready': '运行中', 'phase.stopping': '正在停止', 'phase.error': '异常',
      'fact.environment': '环境状态', notChecked: '未检测', 'fact.os': '系统版本', unknownVersion: '未知版本',
      'fact.desktop': '后台桌面环境', enabled: '已启用', disabled: '未启用',
      'fact.service': '远程桌面服务', unknown: '未知', 'fact.account': '当前登录账号',
      'fact.password': '密码登录要求', passwordRequired: '需登录密码', passwordless: '支持免密',
      error: '错误', warning: '警告', emptyEvents: '暂无运行事件。', retrying: '正在重试…', retry: '重试',
      session: '后台桌面', windowMode: '窗口模式', hostLocked: '本机已锁屏',
      failed: '操作失败，请重试。', loadFailed: '无法加载后台桌面状态，请重试。',
      separator: '：',
    },
    en: {
      title: 'Background Desktop Console - Wisle', heading: 'Windows Background Desktop',
      aboutLabel: 'Windows Background Desktop', aboutText: 'Create a separate Windows desktop in the background for agents to use the mouse and keyboard without taking over the main desktop focus or input.\n• Requires Windows Pro, Enterprise, or Education (Home is not supported).\n• Isolates the UI and focus only. It shares account permissions and local files with the main desktop; it is not a sandbox.',
      aboutAria: 'About Windows Background Desktop', securityTitle: 'Security boundary:',
      securityBody: 'Not a sandbox: only the UI and focus are isolated. Account permissions and files are shared with the main desktop. Sensitive operations pause when the host is locked; credentials stay in memory only.',
      precheckTitle: 'System Precheck', precheck: 'Check again', suppressTitle: 'Keep the background desktop rendering while the window is minimized',
      suppressMin: 'Keep running when minimized', allowTsTitle: 'Select only when local connections are disabled', allowTs: 'Allow standard Remote Desktop',
      enable: 'Enable environment (Administrator)', restore: 'Restore configuration (Administrator)', controlsTitle: 'Background Desktop Controls',
      disconnected: 'Not connected', authLabel: 'Sign-in method', 'auth.credui': 'Windows credentials prompt (Recommended)',
      'auth.sso': 'Passwordless sign-in (SSO)', 'auth.rdp': 'Remote Desktop sign-in window', start: 'Start background desktop',
      stop: 'Stop and sign out', 'mode.pip': 'Picture-in-picture window', 'mode.normal': 'Normal window',
      'mode.hidden': 'Hide in background', focus: 'Bring to front and take control', log: 'Activity log',
      'phase.unsupported': 'Unavailable', 'phase.idle': 'Idle', 'phase.enabling': 'Enabling',
      'phase.starting': 'Connecting', 'phase.ready': 'Running', 'phase.stopping': 'Stopping', 'phase.error': 'Error',
      'fact.environment': 'Environment', notChecked: 'Not checked', 'fact.os': 'Windows version', unknownVersion: 'Unknown version',
      'fact.desktop': 'Background desktop', enabled: 'Enabled', disabled: 'Disabled',
      'fact.service': 'Remote Desktop service', unknown: 'Unknown', 'fact.account': 'Signed-in account',
      'fact.password': 'Password requirement', passwordRequired: 'Password required', passwordless: 'Passwordless supported',
      error: 'Error', warning: 'Warning', emptyEvents: 'No activity yet.', retrying: 'Retrying…', retry: 'Retry',
      session: 'Background desktop', windowMode: 'Window mode', hostLocked: 'Host is locked',
      failed: 'Operation failed. Try again.', loadFailed: 'Could not load background desktop status. Try again.',
      separator: ':',
    },
  };
  const localeMatch = String(window.location.search || '').match(/[?&]locale=([^&]+)/u);
  /** @type {'zh' | 'en'} */
  let locale = (localeMatch ? decodeURIComponent(localeMatch[1]) : document.documentElement.lang || 'zh').toLowerCase().startsWith('en') ? 'en' : 'zh';
  /** @param {string} [key] */
  const t = (key = '') => COPY[locale][key] || COPY.zh[key] || key;
  /** @param {unknown} nextLocale */
  function applyLocale(nextLocale) {
    const next = String(nextLocale || '').toLowerCase().startsWith('en') ? 'en' : 'zh';
    if (next === locale && document.documentElement.lang === next) return;
    locale = next;
    document.documentElement.lang = locale;
    translatePanel();
    if (typeof latest !== 'undefined' && latest) render(latest);
    else if (typeof startupError !== 'undefined' && startupError) renderStartupError(startupError);
  }

  /** @param {string} selector */
  function panelElements(selector) {
    return /** @type {NodeListOf<HTMLElement> | undefined} */ (document.querySelectorAll?.(selector)) || [];
  }

  function translatePanel() {
    for (const node of panelElements('[data-i18n]')) {
      node.textContent = t(node.dataset.i18n);
    }
    for (const node of panelElements('[data-i18n-title]')) {
      node.title = t(node.dataset.i18nTitle);
    }
    for (const node of panelElements('[data-info-tip-label]')) node.dataset.infoTipLabel = t('aboutLabel');
    for (const node of panelElements('[data-info-tip-text]')) node.dataset.infoTipText = t('aboutText');
    for (const node of panelElements('[aria-label]')) {
      if (node.dataset.i18n === 'aboutAria') node.setAttribute('aria-label', t('aboutAria'));
    }
    document.title = t('title');
  }

  /**
   * @param {unknown} error
   * @param {string} [fallback]
   * @returns {string}
   */
  function normalizeError(error, fallback = t('failed')) {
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
    pip: 'mode.pip', normal: 'mode.normal', minimized: 'mode.hidden', hidden: 'mode.hidden',
  };

  const PHASE_LABELS = {
    unsupported: 'phase.unsupported', idle: 'phase.idle', enabling: 'phase.enabling',
    starting: 'phase.starting', ready: 'phase.ready', stopping: 'phase.stopping', error: 'phase.error',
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
  applyLocale(locale);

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
        appendFact(facts, t('fact.environment'), snap.supported ? t('notChecked') : snap.unsupportedReason);
      } else {
        appendFact(facts, t('fact.os'), `${pre.osVersion} (${pre.productTypeName || t('unknownVersion')})`);
        appendFact(facts, t('fact.desktop'), pre.childSessionsEnabled ? t('enabled') : t('disabled'));
        appendFact(facts, t('fact.service'), pre.termServiceState || t('unknown'));
        appendFact(facts, t('fact.account'), `${pre.samName || '-'} / ${pre.authPackage || '-'}`);
        appendFact(facts, t('fact.password'), pre.passwordLikelyRequired ? t('passwordRequired') : t('passwordless'));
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
      badge.append(document.createTextNode(entry.level === 'error' ? t('error') : t('warning')));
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
        li.textContent = t('emptyEvents');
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
      retryBtn.textContent = startupLoading ? t('retrying') : t('retry');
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
      badge.textContent = t(PHASE_LABELS.error);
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
      const nextBadgeText = t(PHASE_LABELS[/** @type {keyof typeof PHASE_LABELS} */ (snap.phase)] || snap.phase);
      if (badge.textContent !== nextBadgeText) badge.textContent = nextBadgeText;
    }

    renderErrorBanner(snap);

    const meta = el('session-meta');
    if (meta) {
      const parts = [];
      if (snap.childSessionId !== null) parts.push(`${t('session')} ${snap.childSessionId}`);
      const modeLabel = t(WINDOW_MODE_LABELS[/** @type {keyof typeof WINDOW_MODE_LABELS} */ (snap.windowMode)] || snap.windowMode);
      parts.push(`${t('windowMode')}${t('separator')} ${modeLabel}`);
      if (snap.hostLocked) parts.push(t('hostLocked'));
      const nextMetaText = snap.childSessionId === null && !snap.hostLocked ? t('disconnected') : parts.join(' · ');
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
  if (typeof bridge.onLocale === 'function') bridge.onLocale((next) => applyLocale(next));
  void initialLoader.load();
})();
