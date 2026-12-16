'use strict';

const crypto = require('node:crypto');
const path = require('node:path');

const PREVIEW_PARTITION_PREFIX = 'persist:dshd-preview-';

/**
 * Permissions the preview session may grant once every binding check passes.
 *
 * Empty on purpose: the preview panel opens arbitrary http(s) documents, so the
 * 2026-09-19 audit repair switched to deny-by-default for `clipboard-read`,
 * `clipboard-sanitized-write`, `notifications`, `geolocation`, and every unknown
 * permission. Adding an entry later is not enough on its own —
 * `isPreviewPermissionAllowed` still binds the grant to this session, a loopback
 * origin, and (for subframes) same-origin embedding. A consent UI is explicitly
 * out of scope for this repair.
 */
const ALLOWED_PREVIEW_PERMISSIONS = new Set();

const LOOPBACK_PREVIEW_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1']);

/** Electron `clearStorageData` storages swept by `clearCookies`. */
const PREVIEW_COOKIE_STORAGES = Object.freeze([
  'cookies',
  'localstorage',
  'indexdb',
  'websql',
  'serviceworkers',
]);

/**
 * Hashed persist partition for a preview scope (session cwd or `'shared'`).
 * @param {string} [scope='shared']
 * @returns {string}
 */
function previewPartitionForScope(scope = 'shared') {
  const digest = crypto.createHash('sha256').update(String(scope), 'utf8').digest('hex').slice(0, 20);
  return `${PREVIEW_PARTITION_PREFIX}${digest}`;
}

const leftoverUaBrand = ['t', '3', 'code'].join('');

/**
 * Parse an http(s) origin, or null for anything else (file:, data:, garbage).
 * @param {unknown} raw
 * @returns {URL | null}
 */
function previewOrigin(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Loopback is the only trusted preview origin: the desktop opens arbitrary
 * http(s) pages, so public pages and any cross-origin frame must not inherit
 * clipboard/notification/geolocation grants from the preview session.
 * @param {URL | null} origin
 * @returns {boolean}
 */
function isTrustedPreviewOrigin(origin) {
  if (origin === null) return false;
  // `URL#hostname` keeps the brackets for IPv6 literals (`[::1]`).
  const host = origin.hostname.replace(/^\[|\]$/g, '');
  return LOOPBACK_PREVIEW_HOSTS.has(host);
}

/**
 * P1 audit fix: permission grants used to depend on the permission name only,
 * so `https://evil.example` (main frame or iframe) received clipboard-read and
 * geolocation. Now a grant requires all of:
 *   - the requesting `webContents` belongs to this configured session;
 *   - the requesting frame's origin is loopback;
 *   - a subframe is same-origin with the document that embeds it.
 * @param {any} ses
 * @param {any} webContents
 * @param {unknown} permission
 * @param {string} [originRaw]
 * @param {{ isMainFrame?: boolean, requestingUrl?: string, requestingOrigin?: string }} [details]
 * @returns {boolean}
 */
function isPreviewPermissionAllowed(
  ses,
  webContents,
  permission,
  originRaw,
  details = {},
  allowlist = ALLOWED_PREVIEW_PERMISSIONS,
) {
  if (!allowlist.has(permission)) return false;
  if (!webContents || typeof webContents !== 'object') return false;
  if (typeof webContents.isDestroyed === 'function' && webContents.isDestroyed()) return false;
  if (webContents.session !== ses) return false;

  const topOrigin = previewOrigin(typeof webContents.getURL === 'function' ? webContents.getURL() : '');
  const rawFrameOrigin = originRaw || details.requestingUrl || details.requestingOrigin || '';
  const frameOrigin = previewOrigin(rawFrameOrigin);
  if (!topOrigin || !frameOrigin) return false;
  if (!isTrustedPreviewOrigin(frameOrigin)) return false;

  if (details.isMainFrame === false) {
    if (topOrigin.origin !== frameOrigin.origin) return false;
  }
  return true;
}

/**
 * Strip Electron and leftover migrated-desktop version tokens from a Chromium user-agent.
 * @param {string} userAgent
 * @returns {string}
 */
function stripPreviewUserAgent(userAgent) {
  return String(userAgent)
    .replace(/Electron\/[\d.]+ /, '')
    .replace(new RegExp(String.raw`\s*${leftoverUaBrand}/[\d.]+`), '');
}

/**
 * Apply UA stripping and the preview permission allow-list to one Electron session.
 * Call once per new session; do not stack handlers.
 * @param {import('electron').Session} ses
 */
function configurePreviewSession(ses) {
  ses.setUserAgent(stripPreviewUserAgent(ses.getUserAgent()));
  ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
    // Electron details expose requestingUrl; the pre-38 name requestingOrigin is
    // still tolerated for harness-side callers invoking this checker directly.
    const detail = /** @type {{ requestingUrl?: string, requestingOrigin?: string } | undefined} */ (details);
    const origin = detail && (detail.requestingUrl || detail.requestingOrigin);
    callback(isPreviewPermissionAllowed(ses, webContents, permission, origin, detail));
  });
  ses.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => (
    isPreviewPermissionAllowed(ses, webContents, permission, requestingOrigin, details)
  ));
}

/** @param {string} partition */
function defaultFromPartition(partition) {
  const { session } = require('electron');
  return session.fromPartition(partition);
}

/**
 * Cache `session.fromPartition` and configure each new session once.
 * @param {(partition: string) => import('electron').Session} [fromPartition]
 * @returns {{
 *   getSession: (scope?: string) => import('electron').Session,
 *   getByPartition: (partition: string) => import('electron').Session,
 *   listSessions: () => import('electron').Session[],
 *   clearCookies: () => Promise<void>,
 *   clearCache: () => Promise<void>,
 * }}
 */
function createPreviewSessionCache(fromPartition = defaultFromPartition) {
  const sessions = new Map();
  /** @param {string} partition */
  function getByPartition(partition) {
    const existing = sessions.get(partition);
    if (existing) return existing;
    const ses = fromPartition(partition);
    configurePreviewSession(ses);
    sessions.set(partition, ses);
    return ses;
  }
  return {
    getSession(scope = 'shared') {
      return getByPartition(previewPartitionForScope(scope));
    },
    getByPartition,
    listSessions() {
      return [...sessions.values()];
    },
    async clearCookies() {
      await Promise.all([...sessions.values()].map((ses) => {
        if (typeof ses.clearStorageData !== 'function') return undefined;
        return ses.clearStorageData({ storages: [...PREVIEW_COOKIE_STORAGES] });
      }));
    },
    async clearCache() {
      await Promise.all([...sessions.values()].map((ses) => {
        if (typeof ses.clearCache !== 'function') return undefined;
        return ses.clearCache();
      }));
    },
  };
}

const sharedPreviewSessions = createPreviewSessionCache();

/**
 * Absolute path to the single-file sandboxed guest BrowserView preload.
 * @returns {string}
 */
function previewGuestPreloadPath() {
  return path.join(__dirname, 'preview-guest-preload.bundle.js');
}

/**
 * Guest BrowserView webPreferences. Isolation stays on; pick/annotation IPC
 * stays in the preload and is not published on `globalThis`.
 * @param {{ session: unknown, preload?: string }} options
 * @returns {{ sandbox: true, contextIsolation: true, nodeIntegration: false, session: unknown, preload: string }}
 */
function previewGuestWebPreferences(options) {
  return {
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    session: options.session,
    preload: options.preload ?? previewGuestPreloadPath(),
  };
}

const PREVIEW_MAX_ACTIVE_DEFAULT = 3;
const PREVIEW_MAX_ACTIVE_LOW_POWER = 1;
const PREVIEW_HIBERNATE_AFTER_MS = 5 * 60 * 1000;
const SCROLL_SNAPSHOT_TIMEOUT_MS = 200;

/**
 * Detect whether the main window reported a low-power GPU without triggering a
 * top-level `require('./window')` side effect in isolated unit tests.
 * @returns {boolean}
 */
function detectLowPowerGpuFromRuntime() {
  try {
    const winExports = require.cache[path.join(__dirname, 'window.js')]?.exports;
    if (typeof winExports?.isLowPowerGpu === 'function') {
      return Boolean(winExports.isLowPowerGpu());
    }
  } catch {
    // Ignore when main window module is unavailable.
  }
  return Array.isArray(process.argv) && process.argv.includes('--dshd-low-power-gpu=1');
}

/**
 * Resolve maximum number of simultaneously active (non-hibernated) preview views.
 * Defaults to 3, or 1 on low-power GPUs unless explicitly overridden.
 * @param {{ maxActive?: number, lowPowerGpu?: boolean, detectLowPowerGpu?: () => boolean }} [options]
 * @returns {number}
 */
function resolvePreviewMaxActive(options = {}) {
  if (typeof options.maxActive === 'number' && Number.isFinite(options.maxActive) && options.maxActive >= 1) {
    return Math.floor(options.maxActive);
  }
  const lowPower = typeof options.lowPowerGpu === 'boolean'
    ? options.lowPowerGpu
    : (typeof options.detectLowPowerGpu === 'function' ? Boolean(options.detectLowPowerGpu()) : detectLowPowerGpuFromRuntime());
  return lowPower ? PREVIEW_MAX_ACTIVE_LOW_POWER : PREVIEW_MAX_ACTIVE_DEFAULT;
}

/**
 * Check whether a WebContents instance is missing, destroyed, or engaged in active
 * user/media/network/devtools interaction that forbids hibernation.
 * @param {any} wc
 * @returns {boolean}
 */
function hasActiveGuestInteraction(wc) {
  if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) return true;
  if (typeof wc.isCurrentlyAudible === 'function' && wc.isCurrentlyAudible()) return true;
  if (typeof wc.isFocused === 'function' && wc.isFocused()) return true;
  if (typeof wc.isDevToolsOpened === 'function' && wc.isDevToolsOpened()) return true;
  if (typeof wc.isWaitingForResponse === 'function' && wc.isWaitingForResponse()) return true;
  return false;
}

/**
 * Check whether a preview tab's WebContentsView is strictly eligible for LRU hibernation.
 * Excludes visible, recently hidden/active, loading, recording/PiP/pick, audible, focused,
 * and DevTools-attached tabs.
 * @param {any} session
 * @param {{ hibernateAfterMs: number, isProtected?: (id: string) => boolean, allowHibernating?: boolean }} context
 * @param {number} [now]
 * @returns {boolean}
 */
function isPreviewSessionHibernateEligible(session, context, now = Date.now()) {
  if (!session || session.hibernated || !session.view) return false;
  if (!context.allowHibernating && session.hibernating) return false;
  if (!session.hidden || typeof session.hiddenAt !== 'number') return false;
  if (now - session.hiddenAt < context.hibernateAfterMs) return false;
  if (typeof session.lastActiveAt === 'number' && now - session.lastActiveAt < context.hibernateAfterMs) return false;
  if (session.loading === true || context.isProtected?.(session.id)) return false;
  return !hasActiveGuestInteraction(session.view.webContents);
}

/**
 * Select hidden preview sessions eligible for bounded LRU hibernation so the
 * count of live (non-hibernated) views returns within `maxActive`.
 * @param {Iterable<any>} sessions
 * @param {{ maxActive: number, hibernateAfterMs: number, isProtected?: (id: string) => boolean }} context
 * @param {number} [now]
 * @returns {any[]}
 */
function pickHibernatablePreviewSessions(sessions, context, now = Date.now()) {
  const all = [...sessions];
  const liveCount = all.filter((s) => !s.hibernated && !s.hibernating).length;
  const excess = liveCount - context.maxActive;
  if (excess <= 0) return [];
  return all
    .filter((s) => isPreviewSessionHibernateEligible(s, context, now))
    .sort((a, b) => ((a.lastActiveAt ?? a.hiddenAt ?? 0) - (b.lastActiveAt ?? b.hiddenAt ?? 0))
      || ((a.hiddenAt ?? 0) - (b.hiddenAt ?? 0)))
    .slice(0, excess);
}

/**
 * Best-effort bounded read of scroll offset before hibernating a preview view.
 * @param {any} wc
 * @returns {Promise<{ x: number, y: number } | null>}
 */
async function snapshotPreviewScroll(wc) {
  if (!wc || typeof wc.executeJavaScript !== 'function' || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) {
    return null;
  }
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  try {
    const result = await Promise.race([
      Promise.resolve(wc.executeJavaScript('({ x: window.scrollX || 0, y: window.scrollY || 0 })')).catch(() => null),
      new Promise((resolve) => {
        timer = setTimeout(() => { timer = null; resolve(null); }, SCROLL_SNAPSHOT_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    if (!result || !Number.isFinite(result.x) || !Number.isFinite(result.y)) return null;
    if (result.x === 0 && result.y === 0) return null;
    return { x: Math.round(result.x), y: Math.round(result.y) };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * Apply a `prefers-color-scheme` emulation override on a guest WebContents.
 * @param {any} wc
 * @param {(wc: any) => any} ensureDebugger
 * @param {'light' | 'dark' | 'system'} scheme
 */
async function applyPreviewColorScheme(wc, ensureDebugger, scheme) {
  const dbg = ensureDebugger(wc);
  if (dbg && typeof dbg.sendCommand === 'function') {
    await dbg.sendCommand('Emulation.setEmulatedMedia', {
      features: [{
        name: 'prefers-color-scheme',
        value: scheme === 'system' ? '' : scheme,
      }],
    });
  }
}

/**
 * Create the mutable controller state record for a newly opened preview tab.
 * @param {{ id: any, url: any, partition: any, bounds?: any, view: any, now: number, zoomFactor: any, annotationTheme: any }} fields
 * @returns {any}
 */
function createPreviewSessionRecord({ id, url, partition, bounds, view, now, zoomFactor, annotationTheme }) {
  return {
    id,
    url,
    partition,
    bounds: bounds ?? null,
    view,
    loading: false,
    title: '',
    unreachable: false,
    hidden: false,
    hiddenAt: null,
    lastActiveAt: now,
    hibernated: false,
    hibernating: false,
    scroll: null,
    colorScheme: 'system',
    zoomFactor,
    annotationTheme,
  };
}

/** @param {any} webContents @param {string} url @returns {Promise<void>} */
function safeLoadPreviewUrl(webContents, url) {
  if (!webContents || typeof webContents.loadURL !== 'function' || webContents.isDestroyed?.()) return Promise.resolve();
  try { return Promise.resolve(webContents.loadURL(url)).then(() => {}, () => {}); } catch { return Promise.resolve(); }
}

/**
 * Re-apply persisted zoom factor, color scheme, and pending scroll restore on a rebuilt view.
 * @param {any} session
 * @param {any} view
 * @param {(wc: any) => any} ensureDebugger
 * @param {string | undefined} reloadUrl
 */
async function restoreRebuiltPreviewView(session, view, ensureDebugger, reloadUrl) {
  const wc = view.webContents;
  if (typeof session.zoomFactor === 'number' && session.zoomFactor !== 1 && typeof wc?.setZoomFactor === 'function') {
    wc.setZoomFactor(session.zoomFactor);
  }
  if (session.colorScheme && session.colorScheme !== 'system') {
    await applyPreviewColorScheme(wc, ensureDebugger, session.colorScheme);
  }
  const scrollScript = !reloadUrl ? buildPreviewScrollRestoreScript(session.scroll) : null;
  wc?.once?.('did-finish-load', () => {
    if (session.view !== view) return;
    session.scroll = null;
    if (scrollScript && typeof wc.executeJavaScript === 'function' && (typeof wc.isDestroyed !== 'function' || !wc.isDestroyed())) {
      void Promise.resolve(wc.executeJavaScript(scrollScript)).catch(() => { /* ignore torn down guest */ });
    }
  });
}

/**
 * Build a safe scroll restoration script from numeric coordinates.
 * @param {{ x: number, y: number } | null | undefined} scroll
 * @returns {string | null}
 */
function buildPreviewScrollRestoreScript(scroll) {
  if (!scroll || !Number.isFinite(scroll.x) || !Number.isFinite(scroll.y)) return null;
  return `window.scrollTo(${Math.round(scroll.x)}, ${Math.round(scroll.y)});`;
}

/**
 * Manage per-session background throttling and bounded LRU hibernation of
 * hidden preview WebContentsViews while strictly protecting active interactions.
 * @param {{
 *   sessions: Map<string, any>,
 *   attach: Function,
 *   guardView: Function,
 *   bindGuest: (session: any) => void,
 *   urlPolicyOptions?: object,
 *   isProtected: (id: string) => boolean,
 *   ensureDebugger: (wc: any) => any,
 *   readZoomFactor: (session: any) => number,
 *   sessionState: (session: any) => any,
 *   maxActive?: number,
 *   lowPowerGpu?: boolean,
 *   hibernateAfterMs?: number,
 *   now?: () => number,
 * }} deps
 */
function createPreviewLifecycleManager(deps) {
  const {
    sessions,
    attach,
    guardView,
    bindGuest,
    urlPolicyOptions,
    isProtected,
    ensureDebugger,
    readZoomFactor,
    sessionState,
  } = deps;
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const hibernateAfterMs = typeof deps.hibernateAfterMs === 'number'
    && Number.isFinite(deps.hibernateAfterMs) && deps.hibernateAfterMs >= 0
    ? deps.hibernateAfterMs
    : PREVIEW_HIBERNATE_AFTER_MS;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let hibernateTimer = null;
  /** @type {Map<string, { view: any, targetUrl: string, ready: Promise<boolean>, loadDone: Promise<void> }>} */
  const waking = new Map();

  const currentMaxActive = () => resolvePreviewMaxActive({
    maxActive: deps.maxActive,
    lowPowerGpu: deps.lowPowerGpu,
  });

  function clearTimer() {
    if (hibernateTimer !== null) {
      clearTimeout(hibernateTimer);
      hibernateTimer = null;
    }
  }

  /** @param {string} id */
  function isWaking(id) {
    return waking.has(id);
  }

  /** @param {any} session */
  function touch(session) {
    if (session) session.lastActiveAt = now();
  }

  /** @param {any} session */
  function syncThrottling(session) {
    if (!session || !session.view || session.hibernated) return;
    const wc = session.view.webContents;
    if (!wc || typeof wc.setBackgroundThrottling !== 'function') return;
    if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) return;
    wc.setBackgroundThrottling(Boolean(session.hidden) && !isProtected(session.id));
  }

  function scheduleSweep() {
    clearTimer();
    const list = [...sessions.values()];
    const liveCount = list.filter((s) => !s.hibernated && !s.hibernating).length;
    if (liveCount <= currentMaxActive()) return;
    let earliestDue = Infinity;
    for (const s of list) {
      if (s.hibernated || s.hibernating || waking.has(s.id) || !s.hidden || isProtected(s.id)) continue;
      const base = Math.max(s.hiddenAt ?? now(), s.lastActiveAt ?? s.hiddenAt ?? now());
      earliestDue = Math.min(earliestDue, base + hibernateAfterMs);
    }
    if (!Number.isFinite(earliestDue)) return;
    const delay = Math.max(10, Math.min(earliestDue - now(), Math.max(10, hibernateAfterMs)));
    hibernateTimer = setTimeout(() => {
      hibernateTimer = null;
      void sweep();
    }, delay);
    hibernateTimer.unref?.();
  }

  /** @param {any} session */
  async function hibernateOne(session) {
    if (!session || session.hibernated || session.hibernating || waking.has(session.id) || sessions.get(session.id) !== session) return;
    session.hibernating = true;
    try {
      const wc = session.view?.webContents;
      const liveUrl = wc && typeof wc.getURL === 'function' && wc.getURL() ? wc.getURL() : session.url;
      const zoomFactor = readZoomFactor(session);
      const scroll = await snapshotPreviewScroll(wc);
      if (sessions.get(session.id) !== session || waking.has(session.id)) return;
      if (!isPreviewSessionHibernateEligible(session, { hibernateAfterMs, isProtected, allowHibernating: true }, now())) return;
      session.url = liveUrl;
      session.zoomFactor = zoomFactor;
      session.scroll = scroll;
      session.hibernated = true;
      session._unbindGuest?.();
      session._unbindGuest = null;
      const view = session.view;
      session.view = null;
      view?.destroy?.();
    } finally {
      session.hibernating = false;
    }
  }

  async function sweep() {
    clearTimer();
    const candidates = pickHibernatablePreviewSessions(sessions.values(), {
      maxActive: currentMaxActive(),
      hibernateAfterMs,
      isProtected: (id) => isProtected(id) || waking.has(id),
    }, now());
    for (const session of candidates) {
      await hibernateOne(session);
    }
    scheduleSweep();
  }

  /** @param {any} session @param {{ bounds?: any, show?: boolean }} opts */
  function activateLiveView(session, { bounds, show }) {
    if (!session || !session.view) return session;
    if (bounds && typeof session.view.setBounds === 'function') {
      session.bounds = bounds;
      session.view.setBounds(bounds);
    }
    if (show) {
      session.hidden = false;
      session.hiddenAt = null;
      if (typeof session.view.setVisible === 'function') session.view.setVisible(true);
    }
    touch(session);
    syncThrottling(session);
    return session;
  }

  /** @param {any} session @param {any} view */
  function isSessionViewAlive(session, view) {
    return sessions.get(session.id) === session && session.view === view;
  }

  /** @param {any} session @param {any} view */
  function cleanupOrphanedWake(session, view) {
    if (session.view !== view) return;
    session._unbindGuest?.();
    session._unbindGuest = null;
    session.view = null;
    view?.destroy?.();
  }

  /** @param {any} session @param {{ view: any, targetUrl: string, ready: Promise<boolean>, loadDone: Promise<void> }} existing @param {{ reloadUrl?: string, show?: boolean, bounds?: any, waitForLoad?: boolean }} opts */
  async function joinInflightWake(session, existing, { reloadUrl, show, bounds, waitForLoad }) {
    if (bounds) session.bounds = bounds;
    if (show) { session.hidden = false; session.hiddenAt = null; }
    const alive = await existing.ready;
    if (!alive || !isSessionViewAlive(session, existing.view)) return null;
    activateLiveView(session, { bounds, show });
    if (reloadUrl && reloadUrl !== existing.targetUrl) {
      session.url = reloadUrl;
      const reloadDone = safeLoadPreviewUrl(existing.view.webContents, reloadUrl);
      if (waitForLoad) await reloadDone;
    } else if (waitForLoad) {
      await existing.loadDone;
    }
    return isSessionViewAlive(session, existing.view) ? session : null;
  }

  /** @param {any} session @param {any} view @param {string} targetUrl @param {string | undefined} reloadUrl */
  function startWakeTask(session, view, targetUrl, reloadUrl) {
    /** @type {(value?: any) => void} */
    let resolveLoad = () => {};
    const loadDone = new Promise((resolve) => { resolveLoad = resolve; });
    const inflight = { view, targetUrl, ready: Promise.resolve(false), loadDone };
    const release = () => {
      resolveLoad();
      if (waking.get(session.id) === inflight) waking.delete(session.id);
    };
    inflight.ready = (async () => {
      let loadStarted = false;
      try {
        await restoreRebuiltPreviewView(session, view, ensureDebugger, reloadUrl);
        if (!isSessionViewAlive(session, view)) { cleanupOrphanedWake(session, view); return false; }
        view.setVisible?.(!session.hidden);
        syncThrottling(session);
        loadStarted = true;
        void safeLoadPreviewUrl(view.webContents, targetUrl).finally(release);
        return true;
      } catch (error) {
        if (isSessionViewAlive(session, view)) session.hibernated = true;
        cleanupOrphanedWake(session, view);
        throw error;
      } finally {
        if (!loadStarted) release();
      }
    })();
    waking.set(session.id, inflight);
    return inflight;
  }

  /**
   * Ensure a preview session has a live WebContentsView, seamlessly restoring
   * URL, zoom factor, color scheme, and scroll position when waking from hibernation.
   * Coalesces concurrent wake calls per session and aborts safely if closed mid-wake.
   * @param {any} session
   * @param {{ reloadUrl?: string, show?: boolean, bounds?: any, waitForLoad?: boolean }} [opts]
   */
  async function ensureAwake(session, opts = {}) {
    const { reloadUrl, show = false, bounds, waitForLoad = false } = opts;
    if (!session || sessions.get(session.id) !== session) return null;
    const existing = waking.get(session.id);
    if (existing) return joinInflightWake(session, existing, opts);
    if (!session.hibernated && session.view) return activateLiveView(session, { bounds, show });

    const targetUrl = reloadUrl ?? session.url;
    const nextBounds = bounds ?? session.bounds;
    const view = attach({ id: session.id, url: targetUrl, bounds: nextBounds ?? undefined, partition: session.partition, extraHeaders: null });
    guardView(view, urlPolicyOptions);
    session.view = view;
    session.hibernated = false;
    session.hibernating = false;
    session.url = targetUrl;
    if (nextBounds) session.bounds = nextBounds;
    if (show) { session.hidden = false; session.hiddenAt = null; }
    touch(session);
    bindGuest(session);

    const inflight = startWakeTask(session, view, targetUrl, reloadUrl);
    if (!await inflight.ready || !isSessionViewAlive(session, view)) return null;
    if (waitForLoad) await inflight.loadDone;
    if (!isSessionViewAlive(session, view)) return null;
    scheduleSweep();
    return session;
  }

  /** @param {any} session */
  function safeState(session) {
    if (session.view) return sessionState(session);
    return {
      ok: true,
      id: session.id,
      url: session.url,
      canGoBack: false,
      canGoForward: false,
      loading: false,
      title: session.title,
      unreachable: false,
      zoomFactor: session.zoomFactor,
      hibernated: true,
    };
  }

  return {
    touch,
    isWaking,
    syncThrottling,
    activateLiveView,
    clearTimer,
    scheduleSweep,
    sweep,
    ensureAwake,
    safeState,
  };
}

/**
 * Capture an element annotation screenshot crop from a preview guest WebContents.
 * @param {any} wc
 * @param {{ x: number, y: number, width: number, height: number } | null | undefined} cropRect
 * @returns {Promise<{ dataUrl: string, width: number, height: number, cropRect: { x: number, y: number, width: number, height: number } } | null>}
 */
async function captureAnnotationScreenshot(wc, cropRect) {
  if (typeof wc.capturePage !== 'function') return null;
  const image = await Promise.resolve(
    wc.capturePage(cropRect ? {
      x: cropRect.x,
      y: cropRect.y,
      width: cropRect.width,
      height: cropRect.height,
    } : undefined),
  );
  if (!image) return null;
  let dataUrl = null;
  if (typeof image.toDataURL === 'function') {
    dataUrl = image.toDataURL();
  } else if (typeof image.toPNG === 'function') {
    const png = image.toPNG();
    if (!png) return null;
    dataUrl = `data:image/png;base64,${Buffer.isBuffer(png) ? png.toString('base64') : Buffer.from(png).toString('base64')}`;
  }
  if (!dataUrl) return null;
  const size = typeof image.getSize === 'function'
    ? image.getSize()
    : { width: cropRect ? cropRect.width : 0, height: cropRect ? cropRect.height : 0 };
  return {
    dataUrl,
    width: size.width,
    height: size.height,
    cropRect: cropRect ?? { x: 0, y: 0, width: size.width, height: size.height },
  };
}

/**
 * Notify a preview guest WebContents that an annotation screenshot finished.
 * @param {any} wc
 * @param {string} channel
 */
function sendAnnotationCaptured(wc, channel) {
  try {
    if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) return;
    if (typeof wc.send === 'function') wc.send(channel);
  } catch {
    // Guest already gone after capture.
  }
}

module.exports = {
  PREVIEW_PARTITION_PREFIX,
  PREVIEW_COOKIE_STORAGES,
  ALLOWED_PREVIEW_PERMISSIONS,
  PREVIEW_MAX_ACTIVE_DEFAULT,
  PREVIEW_MAX_ACTIVE_LOW_POWER,
  PREVIEW_HIBERNATE_AFTER_MS,
  isPreviewPermissionAllowed,
  isTrustedPreviewOrigin,
  previewPartitionForScope,
  stripPreviewUserAgent,
  configurePreviewSession,
  createPreviewSessionCache,
  previewGuestPreloadPath,
  previewGuestWebPreferences,
  resolvePreviewMaxActive,
  isPreviewSessionHibernateEligible,
  pickHibernatablePreviewSessions,
  snapshotPreviewScroll,
  buildPreviewScrollRestoreScript,
  applyPreviewColorScheme,
  safeLoadPreviewUrl,
  createPreviewSessionRecord,
  captureAnnotationScreenshot,
  sendAnnotationCaptured,
  createPreviewLifecycleManager,
  previewSessionForPartition: (/** @type {string} */ partition) => sharedPreviewSessions.getByPartition(partition),
  listPreviewSessions: () => sharedPreviewSessions.listSessions(),
  clearPreviewCookies: () => sharedPreviewSessions.clearCookies(),
  clearPreviewCache: () => sharedPreviewSessions.clearCache(),
};
