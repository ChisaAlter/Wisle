'use strict';

// Update center overlay: renders the main-owned update snapshot and sends
// commands back. `describe()` is pure (copy + actions per state) and unit
// tested; the rest paints it.

(() => {
  /** @type {any} */
  const i18n = typeof module !== 'undefined' && module.exports
    ? require('../shared/shell-i18n')
    : (typeof window !== 'undefined' ? /** @type {any} */ (window).shellI18n : null);

  /** @param {string} key @param {string} fallback @param {Record<string, unknown>} [vars] @param {unknown} [locale] */
  function tr(key, fallback, vars, locale) {
    if (i18n && typeof i18n.t === 'function') return i18n.t(key, vars, locale);
    if (!vars) return fallback;
    return fallback.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name) => (
      Object.prototype.hasOwnProperty.call(vars, name) && vars[name] !== undefined && vars[name] !== null
        ? String(vars[name])
        : match
    ));
  }

  function formatBytes(bytes) {
    const value = Number(bytes) || 0;
    if (value >= 1024 * 1024 * 1024) return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
    if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(value >= 100 * 1024 * 1024 ? 0 : 1)} MB`;
    if (value >= 1024) return `${Math.round(value / 1024)} KB`;
    return `${value} B`;
  }

  /** @param {number} seconds @param {unknown} [locale] */
  function formatEta(seconds, locale) {
    if (!Number.isFinite(seconds) || seconds <= 0) return '';
    if (seconds < 60) return tr('updateCenter.eta.seconds', '剩余约 {value} 秒', { value: Math.max(1, Math.round(seconds)) }, locale);
    if (seconds < 3600) return tr('updateCenter.eta.minutes', '剩余约 {value} 分钟', { value: Math.ceil(seconds / 60) }, locale);
    return tr('updateCenter.eta.hoursMinutes', '剩余约 {hours} 小时 {minutes} 分钟', {
      hours: Math.floor(seconds / 3600), minutes: Math.ceil((seconds % 3600) / 60),
    }, locale);
  }

  function formatClock(ms) {
    if (!ms) return '';
    const date = new Date(ms);
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  }

  function formatDate(value) {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ''));
    return match ? `${match[1]}-${match[2]}-${match[3]}` : '';
  }

  function routeLabel(view, id) {
    return view.routes?.find((route) => route.id === id)?.label || id;
  }

  /** @param {any} view @param {unknown} [locale] */
  function sizeLine(view, locale) {
    const plan = view.plan;
    if (!plan?.downloadBytes) return '';
    return tr('updateCenter.sizeLine', '需下载 {size}', { size: formatBytes(plan.downloadBytes) }, locale);
  }

  /** @param {any} view @param {any} progress @param {string} prefix @param {unknown} [locale] */
  function buildProgressLine(view, progress, prefix, locale) {
    if (!progress?.total) return { percent: null, text: prefix, state: 'indeterminate' };
    const percent = Math.min(100, Math.floor((progress.received / progress.total) * 100));
    const parts = [`${formatBytes(progress.received)} / ${formatBytes(progress.total)}`];
    if (view.phase === 'downloading' && progress.bytesPerSecond > 0) parts.push(`${formatBytes(progress.bytesPerSecond)}/s`);
    if (view.phase === 'downloading') parts.push(formatEta(progress.etaSeconds, locale));
    if (view.phase === 'downloading' && progress.resumedFrom > 0) {
      parts.push(tr('updateCenter.resumedFrom', '从 {size} 处继续', { size: formatBytes(progress.resumedFrom) }, locale));
    }
    if (progress.retrying) {
      parts.push(tr(
        'updateCenter.retrying',
        '连接中断，正在重试（{attempt}/{maxAttempts}）',
        { attempt: progress.retrying.attempt, maxAttempts: progress.retrying.maxAttempts },
        locale,
      ));
    }
    return { percent, text: [prefix, ...parts].filter(Boolean).join(' · '), state: view.phase === 'paused' ? 'paused' : 'active' };
  }

  /** @param {unknown} error */
  function cleanErrorMessage(error) {
    const raw = (error && typeof error === 'object' && 'message' in error)
      ? /** @type {{ message?: unknown }} */ (error).message
      : error;
    return String(raw ?? '')
      .replace(/^Error invoking remote method '[^']*':\s*/i, '')
      .replace(/^Error:\s*/, '')
      .trim();
  }

  /**
   * Maps a rejected Update Center command ID to its error operation, cleaned
   * message, and retry action.
   * @param {string} id
   * @param {any} arg
   * @param {unknown} error
   */
  function describeCommandError(id, arg, error) {
    const commandId = String(id || 'check');
    const operationMap = /** @type {Record<string, string>} */ ({
      check: 'check', download: 'download', downloadFull: 'download', resume: 'download',
      install: 'install', installVersion: 'install', setRoute: 'setRoute',
      setAutoDownload: 'setAutoDownload', pause: 'pause', cancel: 'cancel',
    });
    const operation = operationMap[commandId] || commandId;
    /** @type {{ id: string, arg?: any }} */
    const retry = arg !== undefined ? { id: commandId, arg } : { id: commandId };
    return { operation, message: cleanErrorMessage(error) || '未知原因', retry };
  }

  /** @param {string} id @param {string} label @param {any} retry */
  function buildRetryAction(id, label, retry) {
    /** @type {any} */
    const action = { id, label, kind: 'primary' };
    if (retry?.arg !== undefined) action.arg = retry.arg;
    return action;
  }

  /** @param {any} view @param {any} target @param {any} error @param {unknown} [locale] */
  function describeErrorActions(view, target, error, locale) {
    if (error.operation === 'download') {
      const retryId = error.retry?.id || 'resume';
      const retryLabel = retryId === 'downloadFull'
        ? tr('updateCenter.action.redownloadFull', '重新完整下载', undefined, locale)
        : (error.canResume
          ? tr('updateCenter.action.resume', '继续下载', undefined, locale)
          : tr('updateCenter.action.redownload', '重新下载', undefined, locale));
      const actions = [];
      if (view.plan?.method === 'delta' && retryId !== 'downloadFull') {
        actions.push({ id: 'downloadFull', label: tr('updateCenter.action.downloadFull', '完整下载', undefined, locale), kind: 'link' });
      }
      actions.push(buildRetryAction(retryId, retryLabel, error.retry));
      return actions;
    }
    if (error.operation === 'install') {
      if (error.retry?.id === 'install' || error.retry?.id === 'installVersion') {
        return [buildRetryAction(error.retry.id, tr('updateCenter.action.retryInstall', '重试安装', undefined, locale), error.retry)];
      }
      return [{ id: target ? 'resume' : 'check', label: tr('updateCenter.action.redownloadAndInstall', '重新下载并安装', undefined, locale), kind: 'primary' }];
    }
    return [buildRetryAction(error.retry?.id || 'check', tr('updateCenter.action.retry', '重试', undefined, locale), error.retry)];
  }

  /** @param {any} view @param {any} target @param {string} versionLine @param {(prefix: string) => any} progressLine @param {any} out @param {unknown} [locale] */
  function describeErrorPhase(view, target, versionLine, progressLine, out, locale) {
    const error = view.error || {};
    out.headline = target
      ? `v${target.version}`
      : tr('updateCenter.headline.idle', '当前版本 v{version}', { version: view.current }, locale);
    out.subline = target ? versionLine : '';
    if (error.operation === 'download' && view.progress?.total) {
      out.progress = { ...progressLine(tr('updateCenter.progress.stopped', '已停止', undefined, locale)), state: 'paused' };
    }
    const problemActions = [];
    if (error.suggestRoute) {
      problemActions.push({
        id: 'setRoute',
        arg: error.suggestRoute,
        label: tr('updateCenter.action.switchRoute', '改用 {route} 线路', { route: routeLabel(view, error.suggestRoute) }, locale),
        kind: 'secondary',
      });
    }
    const leadMap = /** @type {Record<string, [string, string]>} */ ({
      check: ['updateCenter.error.check', '检查更新失败'], download: ['updateCenter.error.download', '下载未完成'],
      install: ['updateCenter.error.install', '安装没有启动'], setRoute: ['updateCenter.error.setRoute', '切换线路失败'],
      setAutoDownload: ['updateCenter.error.setAutoDownload', '更新自动下载设置失败'],
      pause: ['updateCenter.error.pause', '暂停下载失败'], cancel: ['updateCenter.error.cancel', '取消下载失败'],
    });
    const leadEntry = leadMap[String(error.operation || '')] || ['updateCenter.error.generic', '更新失败'];
    const lead = tr(leadEntry[0], leadEntry[1], undefined, locale);
    const message = error.message || tr('updateCenter.error.unknownReason', '未知原因', undefined, locale);
    const networkHint = error.network
      ? tr('updateCenter.error.networkHint', '。网络连接不稳定或该线路暂时无法访问。', undefined, locale)
      : '';
    out.problem = {
      tone: 'error',
      text: tr('updateCenter.error.format', '{lead}：{message}{networkHint}', { lead, message, networkHint }, locale),
      actions: problemActions,
    };
    out.actions = describeErrorActions(view, target, error, locale);
  }

  /** @param {any} view @param {any} target @param {string} versionLine @param {string} readyVersionLine @param {(prefix: string) => any} progressLine @param {any} out @param {unknown} [locale] */
  function describeActivePhase(view, target, versionLine, readyVersionLine, progressLine, out, locale) {
    switch (view.phase) {
      case 'available':
        out.headline = tr('updateCenter.headline.available', '新版本 v{version}', { version: target.version }, locale);
        out.subline = versionLine;
        out.actions = [];
        if (view.plan?.method === 'delta') {
          out.actions.push({
            id: 'downloadFull',
            label: tr('updateCenter.action.downloadFullSize', '完整下载（{size}）', { size: formatBytes(view.plan.fullBytes) }, locale),
            kind: 'link',
          });
        }
        out.actions.push({ id: 'download', label: tr('updateCenter.action.download', '下载更新', undefined, locale), kind: 'primary' });
        return true;
      case 'downloading':
        out.headline = tr('updateCenter.headline.downloading', '正在下载 v{version}', { version: target.version }, locale);
        out.subline = versionLine;
        out.progress = progressLine(view.explicit ? '' : tr('updateCenter.progress.background', '后台下载', undefined, locale));
        out.actions = [
          { id: 'cancel', label: tr('updateCenter.action.cancelDownload', '取消下载', undefined, locale), kind: 'link' },
          { id: 'pause', label: tr('updateCenter.action.pause', '暂停', undefined, locale), kind: 'primary' },
        ];
        return true;
      case 'paused':
        out.headline = tr('updateCenter.headline.paused', '已暂停 v{version}', { version: target.version }, locale);
        out.subline = versionLine;
        out.progress = progressLine(tr('updateCenter.progress.paused', '已暂停', undefined, locale));
        out.actions = [
          { id: 'cancel', label: tr('updateCenter.action.cancelDownload', '取消下载', undefined, locale), kind: 'link' },
          { id: 'resume', label: tr('updateCenter.action.resume', '继续下载', undefined, locale), kind: 'primary' },
        ];
        return true;
      case 'verifying':
        out.headline = tr('updateCenter.headline.verifying', '正在校验 v{version}', { version: target?.version || '' }, locale);
        out.subline = versionLine;
        out.progress = {
          percent: null,
          text: tr('updateCenter.progress.verifying', '正在核对安装包完整性（SHA512）…', undefined, locale),
          state: 'indeterminate',
        };
        out.actions = [{ id: 'install', label: tr('updateCenter.action.verifying', '正在校验…', undefined, locale), kind: 'primary', disabled: true }];
        return true;
      case 'ready':
        out.headline = tr('updateCenter.headline.ready', 'v{version} 已准备好', { version: target.version }, locale);
        out.badge = { text: tr('updateCenter.badge.ready', '可以安装', undefined, locale), tone: 'ready' };
        out.subline = readyVersionLine;
        out.actions = [
          { id: 'close', label: tr('updateCenter.action.later', '稍后', undefined, locale), kind: 'secondary' },
          {
            id: 'install',
            label: view.platform === 'darwin'
              ? tr('updateCenter.action.openDmg', '打开安装映像', undefined, locale)
              : tr('updateCenter.action.installNow', '安装并重启', undefined, locale),
            kind: 'primary',
          },
        ];
        if (view.error?.manual) {
          out.problem = {
            tone: 'info',
            text: view.error.message || tr('updateCenter.error.manualInstall', '请在打开的安装映像中完成更新。', undefined, locale),
            actions: [],
          };
        }
        return true;
      case 'installing':
        out.headline = tr('updateCenter.headline.installing', '正在安装 v{version}', { version: target?.version || '' }, locale);
        out.subline = tr('updateCenter.subline.installing', '安装程序启动后，Wisle 会自动退出并完成更新。', undefined, locale);
        out.progress = {
          percent: null,
          text: tr('updateCenter.progress.launchingInstaller', '正在启动安装程序…', undefined, locale),
          state: 'indeterminate',
        };
        out.actions = [{ id: 'install', label: tr('updateCenter.action.installing', '正在安装…', undefined, locale), kind: 'primary', disabled: true }];
        return true;
      default:
        return false;
    }
  }

  /**
   * Copy and actions for one snapshot. Actions are { id, label, kind } where
   * kind is primary | secondary | link | danger.
   * @param {any} view
   * @param {unknown} [locale]
   */
  function describe(view, locale) {
    const target = view.target;
    /** @type {any} */
    const out = {
      headline: '', badge: null, subline: '', progress: null, problem: null, actions: [], notes: Boolean(target),
    };
    const releasedDate = target ? formatDate(target.publishedAt) : '';
    const baseVersionParts = target
      ? [
        releasedDate && tr('updateCenter.releasedAt', '发布于 {date}', { date: releasedDate }, locale),
        tr('updateCenter.currentShort', '当前 v{version}', { version: view.current }, locale),
      ].filter(Boolean)
      : [];
    const readyVersionLine = baseVersionParts.join(' · ');
    const versionLine = target
      ? [...baseVersionParts, sizeLine(view, locale)].filter(Boolean).join(' · ')
      : '';
    /** @param {string} prefix */
    const progressLine = (prefix) => buildProgressLine(view, view.progress, prefix, locale);

    if (view.phase === 'idle' || view.phase === 'current') {
      out.headline = view.phase === 'current'
        ? tr('updateCenter.headline.current', '已是最新版本 v{version}', { version: view.current }, locale)
        : tr('updateCenter.headline.idle', '当前版本 v{version}', { version: view.current }, locale);
      out.subline = view.checkedAt
        ? tr('updateCenter.subline.checkedAt', '上次检查 {time} · 线路 {route}', {
          time: formatClock(view.checkedAt),
          route: routeLabel(view, view.route),
        }, locale)
        : '';
      out.actions = [{ id: 'check', label: tr('updateCenter.action.check', '检查更新', undefined, locale), kind: 'primary' }];
    } else if (view.phase === 'checking') {
      out.headline = tr('updateCenter.headline.checking', '正在检查更新…', undefined, locale);
      out.subline = tr('updateCenter.subline.checking', '当前 v{version} · 线路 {route}', {
        version: view.current,
        route: routeLabel(view, view.route),
      }, locale);
      out.actions = [{ id: 'check', label: tr('updateCenter.action.checking', '正在检查…', undefined, locale), kind: 'primary', disabled: true }];
    } else if (view.phase === 'error') {
      describeErrorPhase(view, target, versionLine, progressLine, out, locale);
    } else if (!describeActivePhase(view, target, versionLine, readyVersionLine, progressLine, out, locale)) {
      out.headline = tr('updateCenter.headline.idle', '当前版本 v{version}', { version: view.current }, locale);
      out.actions = [{ id: 'check', label: tr('updateCenter.action.check', '检查更新', undefined, locale), kind: 'primary' }];
    }
    return out;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { describe, describeCommandError, cleanErrorMessage, formatBytes, formatEta };
  }
  if (typeof window === 'undefined' || !window.whaleUpdateCenter) return;

  const api = window.whaleUpdateCenter;
  const resilience = /** @type {any} */ (window).dshIpcResilience;
  const $ = (id) => document.getElementById(id);
  /** @type {Parameters<typeof describe>[0] | null} */
  let view = null;
  let pending = false;
  let startupError = '';
  let startupLoading = false;
  let notesTab = 0;
  let lastNotes = '';
  let lastNotesTabsKey = '';
  /** @type {Array<{ label: string, text: string }>} */
  let currentNotes = [];
  let initialFocused = false;

  /** @param {unknown} error @param {string} [fallback] */
  function normalizeError(error, fallback = '未知错误') {
    if (resilience && typeof resilience.normalizeIpcError === 'function') {
      return resilience.normalizeIpcError(error, fallback);
    }
    return cleanErrorMessage(error) || fallback;
  }

  function closeWindow() {
    const fallback = () => { if (typeof window.close === 'function') window.close(); };
    if (resilience && typeof resilience.safeClose === 'function') {
      return resilience.safeClose(() => api.close(), fallback);
    }
    return Promise.resolve(api.close()).catch(fallback);
  }

  /** @param {any} themeOrScheme */
  function applyTheme(themeOrScheme) {
    if (!themeOrScheme) return;
    const applyShellTheme = /** @type {{ applyShellTheme?: (theme: unknown) => void }} */ (/** @type {unknown} */ (window)).applyShellTheme;
    const scheme = typeof themeOrScheme === 'string'
      ? themeOrScheme
      : (typeof themeOrScheme.scheme === 'string' ? themeOrScheme.scheme : '');
    if (!scheme) return;
    if (typeof applyShellTheme === 'function') {
      applyShellTheme(typeof themeOrScheme === 'object' ? themeOrScheme : { scheme });
      return;
    }
    const dark = scheme === 'dark';
    document.documentElement.toggleAttribute('data-ds-dark-theme', dark);
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
    document.body.toggleAttribute('data-ds-dark-theme', dark);
  }

  const params = new URLSearchParams(location.search);
  applyTheme(params.get('scheme'));
  document.documentElement.toggleAttribute('data-window-maximized', params.get('maximized') === '1');
  api.onTheme((theme) => applyTheme(theme));
  api.onWindowState((state) => document.documentElement.toggleAttribute('data-window-maximized', Boolean(state?.maximized)));
  i18n?.hydrate?.(document);
  i18n?.watchLocale?.(api);
  i18n?.subscribe?.(() => { if (view) render(view); });

  /** @param {any} action */
  function createActionButton(action) {
    const node = /** @type {HTMLButtonElement & { _action?: any }} */ (document.createElement('button'));
    node.type = 'button';
    node._action = action;
    node.dataset.actionKey = `${action.id}:${action.arg ?? ''}`;
    node.className = action.kind;
    node.textContent = action.label;
    node.disabled = Boolean(action.disabled) || pending;
    node.addEventListener('click', () => {
      const current = node._action;
      if (current) void run(current.id, current.arg);
    });
    return node;
  }

  /**
   * @param {HTMLElement | null} container
   * @param {any[]} actions
   */
  function syncActionButtons(container, actions) {
    if (!container) return;
    const preserveFocus = (/** @type {any} */ (window)).whaleFocus?.preserveFocus;
    const fallback = () => $('center');
    const apply = () => {
      const existing = /** @type {Array<HTMLButtonElement & { _action?: any }>} */ ([...container.children]);
      const sameShape = existing.length === actions.length
        && actions.every((action, idx) => existing[idx]?.dataset?.actionKey === `${action.id}:${action.arg ?? ''}`);
      if (sameShape) {
        actions.forEach((action, idx) => {
          const node = existing[idx];
          node._action = action;
          if (node.className !== action.kind) node.className = action.kind;
          if (node.textContent !== action.label) node.textContent = action.label;
          node.disabled = Boolean(action.disabled) || pending;
        });
        return;
      }
      container.replaceChildren(...actions.map(createActionButton));
    };
    if (typeof preserveFocus === 'function') {
      preserveFocus(container, apply, { fallback });
    } else {
      apply();
    }
  }

  // A rejected proxy is an input problem, not a failed check: mark the field
  // invalid and show a persistent inline validation message linked via
  // aria-describedby and aria-errormessage while keeping what the user typed.
  const proxyInput = /** @type {HTMLInputElement} */ (document.getElementById('proxy'));
  const proxyError = /** @type {HTMLElement | null} */ (document.getElementById('proxy-error'));
  let proxyRejected = false;
  /** @param {string} message */
  function showProxyError(message) {
    const cleaned = String(message || '').trim();
    proxyRejected = Boolean(cleaned);
    proxyInput.setAttribute('aria-invalid', String(proxyRejected));
    proxyInput.setAttribute('aria-describedby', proxyRejected ? 'proxy-error proxy-hint' : 'proxy-hint');
    if (proxyRejected) proxyInput.setAttribute('aria-errormessage', 'proxy-error');
    else proxyInput.removeAttribute('aria-errormessage');
    if (proxyError) {
      const invalidPrefix = tr('updateCenter.proxyInvalidTitle', '代理设置无效');
      proxyError.textContent = proxyRejected
        ? (cleaned.startsWith(invalidPrefix)
          ? cleaned
          : tr('updateCenter.proxyInvalidFormat', '代理设置无效：{message}', { message: cleaned }))
        : '';
      proxyError.hidden = !proxyRejected;
    }
  }

  /** @param {string} value */
  async function saveProxy(value) {
    if (pending) return;
    pending = true;
    if (view) render(view);
    try {
      const next = await api.command('setProxy', value);
      showProxyError('');
      render(next);
    } catch (error) {
      showProxyError(normalizeError(error, '未知原因'));
    } finally {
      pending = false;
      if (view) render(view);
    }
  }

  /**
   * @param {string} id
   * @param {any} [arg]
   */
  async function run(id, arg) {
    if (id === 'close') { void closeWindow(); return; }
    if (id === 'retryLoad') { void initialLoader.retry(); return; }
    if (id === 'copyStartupError') {
      const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : null;
      if (clipboard && typeof clipboard.writeText === 'function' && startupError) {
        void clipboard.writeText(startupError).catch(() => { /* ignore clipboard denial */ });
      }
      return;
    }
    if (pending) return;
    pending = true;
    if (view) render(view);
    try {
      render(await api.command(id, arg));
    } catch (error) {
      if (view) render({ ...view, phase: 'error', error: describeCommandError(id, arg, error) });
    } finally {
      pending = false;
      if (view) render(view);
    }
  }

  /**
   * @param {number} index
   * @param {boolean} [focus]
   */
  function selectNotesTab(index, focus = false) {
    const tabs = $('notes-tabs');
    const content = $('content');
    const notes = currentNotes;
    if (!tabs || !content || !notes.length) return;
    notesTab = Math.max(0, Math.min(index, notes.length - 1));
    const tabNodes = /** @type {HTMLButtonElement[]} */ ([...tabs.children]);
    const tabbed = notes.length >= 2;
    tabNodes.forEach((tab, i) => {
      const selected = i === notesTab;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
    });
    content.setAttribute('role', tabbed ? 'tabpanel' : 'region');
    if (tabbed && tabNodes[notesTab]?.id) {
      content.setAttribute('aria-labelledby', tabNodes[notesTab].id);
    } else {
      content.removeAttribute('aria-labelledby');
    }
    const text = notes[notesTab]?.text || '';
    const notesEl = $('notes');
    if (notesEl && notesEl.textContent !== text) notesEl.textContent = text;
    if (focus) tabNodes[notesTab]?.focus?.();
  }

  /** @param {any} target */
  function renderNotes(target) {
    const tabs = $('notes-tabs');
    const content = $('content');
    if (!tabs || !content) return;
    const notes = target?.notesTabs || [];
    currentNotes = notes;
    const key = JSON.stringify(notes.map((/** @type {any} */ tab) => tab.text));
    if (key !== lastNotes) { lastNotes = key; notesTab = 0; }
    const visible = notes.some((/** @type {any} */ tab) => tab.text);
    content.hidden = !visible;
    $('center')?.classList.toggle('has-notes', visible);
    const tabbed = visible && notes.length >= 2;
    tabs.hidden = !tabbed;
    const tabsKey = notes.length < 2 ? '' : JSON.stringify(notes.map((/** @type {any} */ tab) => tab.label));
    if (tabsKey !== lastNotesTabsKey) {
      lastNotesTabsKey = tabsKey;
      tabs.replaceChildren(...(notes.length < 2 ? [] : notes.map((/** @type {any} */ tab, /** @type {number} */ index) => {
        const node = document.createElement('button');
        node.type = 'button';
        node.id = `notes-tab-${index}`;
        node.setAttribute('role', 'tab');
        node.setAttribute('aria-controls', 'content');
        node.textContent = tab.label;
        node.addEventListener('click', () => selectNotesTab(index));
        node.addEventListener('keydown', (event) => {
          let next = -1;
          if (event.key === 'ArrowRight') next = (index + 1) % currentNotes.length;
          else if (event.key === 'ArrowLeft') next = (index + currentNotes.length - 1) % currentNotes.length;
          else if (event.key === 'Home') next = 0;
          else if (event.key === 'End') next = currentNotes.length - 1;
          if (next < 0) return;
          event.preventDefault();
          selectNotesTab(next, true);
        });
        return node;
      })));
    }
    selectNotesTab(notesTab);
  }

  /**
   * @param {any[]} routes
   * @param {string} activeRoute
   * @param {boolean} disabled
   */
  function syncRoutes(routes, activeRoute, disabled) {
    const host = $('routes');
    if (!host) return;
    const list = routes || [];
    const existing = /** @type {Array<HTMLButtonElement & { _routeId?: string }>} */ ([...host.children]);
    const activeIndex = list.findIndex((route) => route.id === activeRoute);
    const focusIndex = activeIndex >= 0 ? activeIndex : 0;
    const sameShape = existing.length === list.length
      && list.every((route, idx) => existing[idx]?.dataset?.routeId === route.id);
    if (sameShape) {
      list.forEach((route, idx) => {
        const node = existing[idx];
        node._routeId = route.id;
        if (node.textContent !== route.label) node.textContent = route.label;
        const nextTitle = route.detail || '';
        if (node.title !== nextTitle) node.title = nextTitle;
        const checked = route.id === activeRoute;
        node.setAttribute('aria-checked', String(checked));
        node.tabIndex = idx === focusIndex ? 0 : -1;
        node.disabled = disabled;
      });
      return;
    }
    host.replaceChildren(...list.map((route, idx) => {
      const node = /** @type {HTMLButtonElement & { _routeId?: string }} */ (document.createElement('button'));
      node.type = 'button';
      node.setAttribute('role', 'radio');
      node.dataset.routeId = route.id;
      node._routeId = route.id;
      node.textContent = route.label;
      node.title = route.detail || '';
      node.setAttribute('aria-checked', String(route.id === activeRoute));
      node.tabIndex = idx === focusIndex ? 0 : -1;
      node.disabled = disabled;
      node.addEventListener('click', () => {
        if (node._routeId && node._routeId !== view?.route) void run('setRoute', node._routeId);
      });
      node.addEventListener('keydown', (event) => {
        const radios = /** @type {Array<HTMLButtonElement & { _routeId?: string }>} */ (
          [...host.querySelectorAll('[role="radio"]')].filter((el) => !(/** @type {HTMLButtonElement} */ (el)).disabled)
        );
        const pos = radios.indexOf(node);
        if (pos < 0 || !radios.length) return;
        let next = -1;
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (pos + 1) % radios.length;
        else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (pos + radios.length - 1) % radios.length;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = radios.length - 1;
        if (next < 0) return;
        event.preventDefault();
        const target = radios[next];
        radios.forEach((el, i) => { el.tabIndex = i === next ? 0 : -1; });
        target.focus();
        if (target._routeId && target._routeId !== view?.route) void run('setRoute', target._routeId);
      });
      return node;
    }));
  }

  function revealDialog() {
    document.body.classList.add('visible');
    if (!initialFocused) {
      initialFocused = true;
      $('center')?.focus?.();
    }
  }

  /** @param {string} message */
  function renderStartupError(message) {
    startupError = message;
    const setText = (/** @type {string} */ id, /** @type {string} */ text) => { const el = $(id); if (el) el.textContent = text; };
    const setHidden = (/** @type {string} */ id, /** @type {boolean} */ hidden) => { const el = $(id); if (el) el.hidden = hidden; };
    setText('headline', '无法加载更新状态');
    setHidden('badge', true);
    setText('subline', '初始化更新服务失败');
    setHidden('subline', false);
    setHidden('progress', true);
    const problem = $('problem');
    if (problem) { problem.hidden = false; problem.dataset.tone = 'error'; }
    setText('problem-text', message);
    syncActionButtons($('problem-actions'), [{ id: 'copyStartupError', label: '复制错误详情', kind: 'secondary' }]);
    renderNotes(null);
    $('preferences')?.setAttribute('data-startup-error', 'true');
    const fallbackRoutes = view?.routes?.length ? view.routes : [{ id: 'cnb', label: 'CNB' }, { id: 'github', label: 'GitHub' }];
    syncRoutes(fallbackRoutes, view?.route || 'cnb', true);
    proxyInput.disabled = true;
    const autoDownload = /** @type {HTMLInputElement | null} */ ($('auto-download'));
    if (autoDownload) autoDownload.disabled = true;
    syncActionButtons($('actions'), [
      { id: 'retryLoad', label: startupLoading ? '正在重试…' : '重试', kind: 'primary', disabled: startupLoading },
      { id: 'close', label: '关闭', kind: 'secondary' },
    ]);
    revealDialog();
  }

  /** @param {any} next */
  function render(next) {
    startupError = '';
    startupLoading = false;
    $('preferences')?.removeAttribute('data-startup-error');
    view = next;
    const model = describe(view);
    $('headline').textContent = model.headline;
    $('badge').hidden = !model.badge;
    if (model.badge) { $('badge').textContent = model.badge.text; $('badge').dataset.tone = model.badge.tone; }
    $('subline').textContent = model.subline;
    $('subline').hidden = !model.subline;

    $('progress').hidden = !model.progress;
    if (model.progress) {
      $('progress').dataset.state = model.progress.state;
      $('bar-fill').style.transform = model.progress.percent === null
        ? 'scaleX(1)'
        : `scaleX(${model.progress.percent / 100})`;
      const bar = $('progress').querySelector('.bar');
      if (model.progress.percent === null) bar.removeAttribute('aria-valuenow');
      else bar.setAttribute('aria-valuenow', String(model.progress.percent));
      $('progress-text').textContent = model.progress.text;
    }

    $('problem').hidden = !model.problem;
    if (model.problem) {
      $('problem').dataset.tone = model.problem.tone;
      $('problem-text').textContent = model.problem.text;
      syncActionButtons($('problem-actions'), model.problem.actions);
    } else {
      syncActionButtons($('problem-actions'), []);
    }

    renderNotes(model.notes ? view.target : null);

    const routeDisabled = pending || view.phase === 'verifying' || view.phase === 'installing' || view.phase === 'checking';
    syncRoutes(view.routes, view.route, routeDisabled);
    $('auto-download').checked = Boolean(view.autoDownload);
    // Do not overwrite what the user is typing; the saved value is shown whenever the field is not focused, pending, or rejected.
    if (document.activeElement !== proxyInput && !proxyRejected && !pending) proxyInput.value = view.proxy || '';
    proxyInput.disabled = pending;
    $('auto-download').disabled = pending;
    syncActionButtons($('actions'), model.actions);
    revealDialog();
  }

  proxyInput.addEventListener('input', () => {
    if (!proxyRejected) return;
    const value = proxyInput.value.trim();
    if (!value || value === (view?.proxy || '')) showProxyError('');
  });
  proxyInput.addEventListener('change', () => {
    const value = proxyInput.value.trim();
    if (value !== (view?.proxy || '')) void saveProxy(value);
    else showProxyError('');
  });
  proxyInput.addEventListener('keydown', (event) => { if (event.key === 'Enter') proxyInput.blur(); });
  $('auto-download').addEventListener('change', (event) => { void run('setAutoDownload', event.target.checked); });
  $('close').addEventListener('click', () => { void closeWindow(); });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      void closeWindow();
      return;
    }
    if (event.key !== 'Tab') return;
    const center = $('center');
    if (!center) return;
    const candidates = /** @type {HTMLElement[]} */ (
      [...center.querySelectorAll('button:not(:disabled):not([tabindex="-1"]), input:not(:disabled):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"]):not(:disabled)')]
        .filter((el) => !(/** @type {HTMLElement} */ (el)).hidden && !el.closest?.('[hidden]'))
    );
    if (!candidates.length) return;
    const active = /** @type {HTMLElement | null} */ (document.activeElement);
    const current = active ? candidates.indexOf(active) : -1;
    const next = current < 0
      ? (event.shiftKey ? candidates.length - 1 : 0)
      : (current + (event.shiftKey ? -1 : 1) + candidates.length) % candidates.length;
    event.preventDefault();
    candidates[next]?.focus();
  });
  const startupFallbackMsg = '无法连接到更新服务，请重试或稍后再试。';
  const loadDirect = () => Promise.resolve(api.state()).then(
    (/** @type {any} */ next) => { render(next); return true; },
    (/** @type {unknown} */ error) => { renderStartupError(normalizeError(error, startupFallbackMsg)); return false; },
  );
  const initialLoader = resilience && typeof resilience.createInitialLoader === 'function'
    ? resilience.createInitialLoader({
      load: () => api.state(),
      onSuccess: (/** @type {any} */ next) => render(next),
      onError: (/** @type {string} */ message) => renderStartupError(message),
      onLoadingChange: (/** @type {boolean} */ loading) => {
        startupLoading = loading;
        if (startupError && !view) renderStartupError(startupError);
      },
      fallbackMessage: startupFallbackMsg,
    })
    : { load: loadDirect, retry: loadDirect };
  api.subscribe((/** @type {any} */ next) => { render(next); });
  void initialLoader.load();
})();
