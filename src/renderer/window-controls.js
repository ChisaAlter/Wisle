// Aliased names: classic scripts share one global lexical scope, and
// launcher-core.js also destructures `h`/`mount` at top level on the same page.
const { h: wcH, mount: wcMount } = (typeof module !== 'undefined' && module.exports)
  ? require('../shared/dom')
  : window.whaleDom;

const WC_FALLBACK_LABELS = {
  zh: { minimize: '最小化', maximize: '最大化', restore: '还原', close: '关闭' },
  en: { minimize: 'Minimize', maximize: 'Maximize', restore: 'Restore', close: 'Close' },
};

function wcI18n() {
  return typeof window !== 'undefined'
    ? (/** @type {any} */ (window)).shellI18n
    : (/** @type {any} */ (globalThis)).shellI18n;
}

/** @returns {'zh' | 'en'} */
function wcLocale() {
  const i18n = wcI18n();
  if (i18n && typeof i18n.getLocale === 'function') {
    return i18n.getLocale() === 'en' ? 'en' : 'zh';
  }
  const raw = String(document.documentElement?.getAttribute?.('lang') || document.documentElement?.lang || '').trim().toLowerCase();
  return raw === 'en' || raw.startsWith('en-') ? 'en' : 'zh';
}

/** @param {'minimize' | 'maximize' | 'restore' | 'close'} key */
function wcLabel(key) {
  const i18n = wcI18n();
  if (i18n && typeof i18n.t === 'function') {
    return i18n.t(`wc.${key}`);
  }
  const loc = wcLocale();
  return WC_FALLBACK_LABELS[loc][key] || key;
}

function iconMin() {
  return wcH('svg', { viewBox: '0 0 12 12', 'aria-hidden': 'true' },
    wcH('rect', { x: '2', y: '5.4', width: '8', height: '1.2', rx: '0.6', fill: 'currentColor' }));
}

function iconMax() {
  return wcH('svg', { viewBox: '0 0 12 12', 'aria-hidden': 'true' },
    wcH('rect', { x: '2.4', y: '2.4', width: '7.2', height: '7.2', rx: '1.4', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.2' }));
}

function iconRestore() {
  return wcH('svg', { viewBox: '0 0 12 12', 'aria-hidden': 'true' },
    wcH('rect', { x: '3.4', y: '2.2', width: '6.2', height: '6.2', rx: '1.2', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.15' }),
    wcH('rect', { x: '2.2', y: '3.6', width: '6.2', height: '6.2', rx: '1.2', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.15' }));
}

function iconClose() {
  return wcH('svg', { viewBox: '0 0 12 12', 'aria-hidden': 'true' },
    wcH('path', { d: 'M3 3l6 6M9 3L3 9', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.25', 'stroke-linecap': 'round' }));
}

function mountWindowControls(host) {
  if (!host || host.dataset?.wcMounted === '1') {
    return;
  }
  if (host.dataset) {
    host.dataset.wcMounted = '1';
  }
  const hideMin = host.dataset.minimize === 'false';
  const hideMax = host.dataset.maximize === 'false';
  const nativeMac = (window.shell?.platform ?? document.documentElement.dataset.platform) === 'darwin';
  host.hidden = nativeMac;
  wcMount(host, ...(nativeMac ? [] : [
    ...(hideMin ? [] : [wcH('button', { type: 'button', 'data-act': 'minimize', 'aria-label': wcLabel('minimize') }, iconMin())]),
    ...(hideMax ? [] : [wcH('button', { type: 'button', 'data-act': 'maximize', 'aria-label': wcLabel('maximize') }, iconMax())]),
    wcH('button', { type: 'button', 'data-act': 'close', 'aria-label': wcLabel('close') }, iconClose()),
  ]));

  host.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) {
      return;
    }
    const button = event.target.closest('[data-act]');
    if (!button || !window.shell || typeof window.shell.windowAction !== 'function') {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    host.dataset.pointerAct = '1';
    window.shell.windowAction(button.dataset.act);
    window.setTimeout(() => {
      delete host.dataset.pointerAct;
    }, 0);
  });
  host.addEventListener('click', (event) => {
    if (host.dataset.pointerAct === '1') {
      return;
    }
    const button = event.target.closest('[data-act]');
    if (!button || !window.shell || typeof window.shell.windowAction !== 'function') {
      return;
    }
    window.shell.windowAction(button.dataset.act);
  });

  const minBtn = host.querySelector('[data-act="minimize"]');
  const maxBtn = host.querySelector('[data-act="maximize"]');
  const closeBtn = host.querySelector('[data-act="close"]');
  let isMaximized = false;
  const syncControlLabels = () => {
    if (minBtn) minBtn.setAttribute('aria-label', wcLabel('minimize'));
    if (maxBtn) maxBtn.setAttribute('aria-label', wcLabel(isMaximized ? 'restore' : 'maximize'));
    if (closeBtn) closeBtn.setAttribute('aria-label', wcLabel('close'));
  };
  const applyState = (state) => {
    if (!state) {
      return;
    }
    isMaximized = Boolean(state.maximized);
    document.documentElement.toggleAttribute('data-window-maximized', isMaximized);
    document.documentElement.toggleAttribute('data-fullscreen', Boolean(state.fullscreen));
    if (!maxBtn) {
      return;
    }
    wcMount(maxBtn, isMaximized ? iconRestore() : iconMax());
    maxBtn.setAttribute('aria-label', wcLabel(isMaximized ? 'restore' : 'maximize'));
  };

  const i18n = wcI18n();
  if (i18n && typeof i18n.subscribe === 'function') {
    i18n.subscribe(syncControlLabels);
  }
  const shellApi = (/** @type {any} */ (window)).shell;
  if (shellApi && typeof shellApi.onLocale === 'function') {
    shellApi.onLocale(() => {
      syncControlLabels();
    });
  }

  if (window.shell && typeof window.shell.getWindowState === 'function') {
    Promise.resolve(window.shell.getWindowState()).then(applyState).catch(() => { /* The window-state push listener remains authoritative when the initial read races closure. */ });
  }
  if (window.shell && typeof window.shell.onWindowState === 'function') {
    window.shell.onWindowState(applyState);
  }
}

// Keep the silhouette ring one physical pixel at fractional Windows scaling.
function syncWindowHairline() {
  document.documentElement.style.setProperty('--dsh-window-hairline', `${1 / (window.devicePixelRatio || 1)}px`);
}
syncWindowHairline();
window.addEventListener('resize', syncWindowHairline);
(function watchWindowDpr() {
  if (typeof window.matchMedia !== 'function') return;
  const mq = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
  mq.addEventListener?.('change', () => { syncWindowHairline(); watchWindowDpr(); }, { once: true });
})();
document.querySelectorAll('.window-controls').forEach(mountWindowControls);
if (typeof window !== 'undefined') {
  /** @type {Window & { mountWindowControls?: typeof mountWindowControls }} */ (window).mountWindowControls = mountWindowControls;
}
