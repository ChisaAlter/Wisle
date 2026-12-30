'use strict';

// Update center overlay: renders the main-owned update snapshot and sends
// commands back. `describe()` is pure (copy + actions per state) and unit
// tested; the rest paints it.

(() => {
  const modelApi = typeof module !== 'undefined' && module.exports
    ? require('./update-center-model')
    : (typeof window !== 'undefined' ? /** @type {any} */ (window).whaleUpdateCenterModel : null);
  const { tr, describe, describeCommandError, cleanErrorMessage, formatBytes, formatEta } = modelApi || {};
  /** @type {any} */
  const i18n = typeof window !== 'undefined' ? /** @type {any} */ (window).shellI18n : null;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { describe, describeCommandError, cleanErrorMessage, formatBytes, formatEta };
  }
  if (typeof window === 'undefined' || !window.whaleUpdateCenter) return;

  const api = window.whaleUpdateCenter;
  const resilience = /** @type {any} */ (window).dshIpcResilience;
  const $ = (id) => document.getElementById(id);
  /** @type {any} */
  let view = null;
  let pending = false;
  let pendingActionKey = '';
  let startupError = '';
  let startupLoading = false;
  let notesTab = 0;
  let lastNotes = '';
  let lastNotesTabsKey = '';
  /** @type {Array<{ label: string, text: string }>} */
  let currentNotes = [];
  let initialFocused = false;

  /**
   * @param {unknown} error
   * @param {string} [fallback]
   * @returns {string}
   */
  function normalizeError(error, fallback = tr('updateCenter.error.unknownReason', '原因未知，请重试。')) {
    if (resilience && typeof resilience.normalizeIpcError === 'function') {
      const normalized = resilience.normalizeIpcError(error, fallback);
      const english = i18n?.getLocale?.() === 'en' || new URLSearchParams(location.search).get('locale') === 'en';
      return english && /[\u3400-\u9fff]/u.test(normalized) ? fallback : normalized;
    }
    const raw = error instanceof Error ? error.message : String(error ?? '');
    const normalized = raw
      .replace(/^Error invoking remote method '[^']*':\s*/i, '')
      .replace(/^Error:\s*/i, '')
      .trim() || fallback;
    const english = i18n?.getLocale?.() === 'en' || new URLSearchParams(location.search).get('locale') === 'en';
    return english && /[\u3400-\u9fff]/u.test(normalized) ? fallback : normalized;
  }

  function closeWindow() {
    if (resilience && typeof resilience.safeClose === 'function') {
      return resilience.safeClose(() => api.close(), () => {
        if (typeof window.close === 'function') window.close();
      });
    }
    return Promise.resolve(api.close()).catch(() => {
      if (typeof window.close === 'function') window.close();
    });
  }

  /** @param {string} scheme */
  function applyScheme(scheme) {
    const dark = scheme === 'dark';
    document.documentElement.toggleAttribute('data-ds-dark-theme', dark);
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
    document.body.toggleAttribute('data-ds-dark-theme', dark);
  }

  /** @param {any} themeOrScheme */
  function applyTheme(themeOrScheme) {
    if (!themeOrScheme) return;
    const applyShellTheme = /** @type {{ applyShellTheme?: (theme: unknown) => void }} */ (/** @type {unknown} */ (window)).applyShellTheme;
    if (typeof themeOrScheme === 'object') {
      if (typeof applyShellTheme === 'function' && typeof themeOrScheme.scheme === 'string') {
        applyShellTheme(themeOrScheme);
        return;
      }
      if (typeof themeOrScheme.scheme === 'string') applyScheme(themeOrScheme.scheme);
      return;
    }
    if (typeof themeOrScheme === 'string') {
      if (typeof applyShellTheme === 'function') {
        applyShellTheme({ scheme: themeOrScheme });
        return;
      }
      applyScheme(themeOrScheme);
    }
  }

  const params = new URLSearchParams(location.search);
  applyTheme(params.get('scheme'));
  document.documentElement.toggleAttribute('data-window-maximized', params.get('maximized') === '1');
  api.onTheme((theme) => applyTheme(theme));
  api.onWindowState((state) => document.documentElement.toggleAttribute('data-window-maximized', Boolean(state?.maximized)));
  if (i18n) {
    if (typeof i18n.hydrate === 'function') i18n.hydrate(document);
    if (typeof i18n.watchLocale === 'function') i18n.watchLocale(api);
    /** @type {any} */ (window).InfoTip?.refresh?.(document);
    if (typeof i18n.subscribe === 'function') {
      i18n.subscribe(() => {
        /** @type {any} */ (window).InfoTip?.refresh?.(document);
        if (view) render(view);
      });
    }
  }

  /** @param {any} action */
  function createActionButton(action) {
    const node = /** @type {HTMLButtonElement & { _action?: any }} */ (document.createElement('button'));
    node.type = 'button';
    node._action = action;
    const actionKey = `${action.id}:${action.arg ?? ''}`;
    node.dataset.actionKey = actionKey;
    node.className = action.kind;
    node.textContent = action.label;
    node.disabled = Boolean(action.disabled) || pending;
    if (pending && pendingActionKey === actionKey) node.setAttribute('aria-busy', 'true');
    else node.removeAttribute('aria-busy');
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
          const actionKey = `${action.id}:${action.arg ?? ''}`;
          node._action = action;
          if (node.className !== action.kind) node.className = action.kind;
          if (node.textContent !== action.label) node.textContent = action.label;
          node.disabled = Boolean(action.disabled) || pending;
          if (pending && pendingActionKey === actionKey) node.setAttribute('aria-busy', 'true');
          else node.removeAttribute('aria-busy');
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
    if (proxyRejected) proxyInput.setAttribute('aria-describedby', 'proxy-error');
    else proxyInput.removeAttribute('aria-describedby');
    if (proxyRejected) proxyInput.setAttribute('aria-errormessage', 'proxy-error');
    else proxyInput.removeAttribute('aria-errormessage');
    if (proxyError) {
      const invalidPrefix = tr('updateCenter.proxyInvalidTitle', '代理设置无效');
      proxyError.textContent = proxyRejected
        ? (cleaned.startsWith(invalidPrefix)
          ? cleaned
          : tr('updateCenter.proxyInvalidFormat', '代理设置无效，请检查 HTTP 代理地址后重试。', { message: cleaned }))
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
      showProxyError(normalizeError(error, tr('updateCenter.error.unknownReason', '原因未知，请重试。')));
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
    pendingActionKey = `${id}:${arg ?? ''}`;
    if (view) render(view);
    try {
      render(await api.command(id, arg));
    } catch (error) {
      if (view) render({ ...view, phase: 'error', error: describeCommandError(id, arg, error) });
    } finally {
      pending = false;
      pendingActionKey = '';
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

  /** @param {string} message */
  function renderStartupError(message) {
    startupError = message;
    const headline = $('headline');
    if (headline) headline.textContent = tr('updateCenter.startup.headline', '无法加载更新状态');
    const badge = $('badge');
    if (badge) badge.hidden = true;
    const subline = $('subline');
    if (subline) {
      subline.textContent = tr('updateCenter.startup.subline', '更新服务启动失败，请重试。');
      subline.hidden = false;
    }
    const progress = $('progress');
    if (progress) progress.hidden = true;
    const problem = $('problem');
    if (problem) {
      problem.hidden = false;
      problem.dataset.tone = 'error';
    }
    const problemText = $('problem-text');
    if (problemText) problemText.textContent = message;
    syncActionButtons($('problem-actions'), [
      { id: 'copyStartupError', label: tr('updateCenter.startup.copyError', '复制错误详情'), kind: 'secondary' },
    ]);
    renderNotes(null);
    const prefs = $('preferences');
    if (prefs) prefs.setAttribute('data-startup-error', 'true');
    const fallbackRoutes = view?.routes?.length
      ? view.routes
      : [{ id: 'cnb', label: 'CNB' }, { id: 'github', label: 'GitHub' }];
    syncRoutes(fallbackRoutes, view?.route || 'cnb', true);
    proxyInput.disabled = true;
    const autoDownload = /** @type {HTMLInputElement | null} */ ($('auto-download'));
    if (autoDownload) autoDownload.disabled = true;
    syncActionButtons($('actions'), [
      {
        id: 'retryLoad',
        label: startupLoading ? tr('updateCenter.startup.retrying', '正在重试…') : tr('updateCenter.action.retry', '重试'),
        kind: 'primary',
        disabled: startupLoading,
      },
      { id: 'close', label: tr('updateCenter.close', '关闭'), kind: 'secondary' },
    ]);
    document.body.classList.add('visible');
    if (!initialFocused) {
      initialFocused = true;
      $('center')?.focus?.();
    }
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
    document.body.classList.add('visible');
    if (!initialFocused) {
      initialFocused = true;
      $('center')?.focus?.();
    }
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
  const initialLoader = resilience && typeof resilience.createInitialLoader === 'function'
    ? resilience.createInitialLoader({
      load: () => api.state(),
      onSuccess: (/** @type {any} */ next) => render(next),
      onError: (/** @type {string} */ message) => renderStartupError(message),
      onLoadingChange: (/** @type {boolean} */ loading) => {
        startupLoading = loading;
        if (startupError && !view) renderStartupError(startupError);
      },
      fallbackMessage: tr('updateCenter.error.unknownReason', '原因未知，请重试。'),
    })
    : {
      load: () => Promise.resolve(api.state()).then(
        (/** @type {any} */ next) => { render(next); return true; },
        (/** @type {unknown} */ error) => {
          renderStartupError(normalizeError(error, tr('updateCenter.startup.fallback', '无法连接到更新服务，请稍后重试。')));
          return false;
        },
      ),
      retry: () => Promise.resolve(api.state()).then(
        (/** @type {any} */ next) => { render(next); return true; },
        (/** @type {unknown} */ error) => {
          renderStartupError(normalizeError(error, tr('updateCenter.startup.fallback', '无法连接到更新服务，请稍后重试。')));
          return false;
        },
      ),
    };
  api.subscribe((/** @type {any} */ next) => { render(next); });
  void initialLoader.load();
})();
