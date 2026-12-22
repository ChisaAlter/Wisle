'use strict';

/**
 * Isolated Platform documents owned by the desktop account lifetime. Ported
 * from upstream apps/desktop/platform-view.ts; the owner window is our main
 * BrowserWindow (WebContentsView children of its contentView), and the
 * PlatformSession arrives via the loopback publisher instead of the
 * desktop-host process channel.
 */

const { createHash } = require('node:crypto');
const { WebContentsView, session } = require('electron');
const { constantTimeEqual } = require('../shared/secret');
const { openExternalHttp } = require('./open-external');

const PLATFORM_IPC = {
  bootstrap: 'dsh-platform:bootstrap',
  localeChanged: 'dsh-platform:locale-changed',
  open: 'dsh-platform:open',
  bounds: 'dsh-platform:bounds',
  close: 'dsh-platform:close',
};

/** Merge Cookie header pairs by case-sensitive name (upstream port). */
function mergePlatformCookies(base, override) {
  const cookies = new Map();
  for (const header of [base, override]) {
    for (const pair of String(header || '').split(';')) {
      const separator = pair.indexOf('=');
      if (separator < 1) continue;
      cookies.set(pair.slice(0, separator).trim(), pair.slice(separator + 1).trim());
    }
  }
  return [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
}

function desktopClientHeaders(platform) {
  if (platform === null) return {};
  return { 'x-client-platform': platform === 'win32' ? 'desktop-win' : 'desktop-mac' };
}

function platformClientHeaders(platform, client) {
  return {
    'x-client-bundle-id': '',
    'x-client-platform': 'web',
    ...desktopClientHeaders(platform),
    'x-client-version': String(client.version),
    'x-client-locale': String(client.locale).toLowerCase().split(/[-_]/)[0] === 'zh' ? 'zh_CN' : 'en_US',
    'x-client-timezone-offset': String(client.timezoneOffsetSeconds),
  };
}

/** Decode the renderer rectangle before allocating a native view. */
function platformBounds(value) {
  if (typeof value !== 'object' || value === null) throw new Error('Invalid Platform bounds');
  const result = { x: 0, y: 0, width: 0, height: 0 };
  for (const key of ['x', 'y', 'width', 'height']) {
    const n = value[key];
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 100000) throw new Error('Invalid Platform bounds');
    result[key] = Math.round(n);
  }
  return result;
}

class DesktopPlatformView {
  /**
   * @param {string} preload - platform preload path.
   * @param {() => 'en_US'|'zh_CN'} getLocale - current language.
   * @param {'darwin'|'win32'} platform - OS reported to Platform.
   * @param {() => object} clientMetadata - {version, locale, timezoneOffsetSeconds}.
   */
  constructor(preload, getLocale, platform, clientMetadata) {
    this.preload = preload;
    this.getLocale = getLocale;
    this.platform = platform;
    this.clientMetadata = clientMetadata;
    this.account = null;
    this.view = undefined;
    this.owner = undefined;
    this.releaseOwner = undefined;
    this.releaseView = undefined;
    this.generation = 0;
    this.storageCleanup = new Map();
    this.disposed = false;
  }

  /** Private Host credentials; identity enrichment preserves an open temporary document. */
  setSession(next) {
    if (constantTimeEqual(next?.token ?? '', this.account?.token ?? '') && next?.origin === this.account?.origin
      && next?.embeddedPageDist === this.account?.embeddedPageDist
      && JSON.stringify(next?.requestHeaders) === JSON.stringify(this.account?.requestHeaders)) {
      if (next?.userId === this.account?.userId || this.account?.userId === null) {
        this.account = next;
        return;
      }
    }
    this.close();
    this.account = next;
  }

  /**
   * @param {any} owner
   * @param {any} page
   * @param {any} bounds
   * @param {{ ownerContents?: any }} [options]
   */
  async open(owner, page, bounds, { ownerContents } = {}) {
    if (this.disposed) throw new Error('Platform view disposed');
    this.close();
    const account = this.account;
    if (account === null) throw new Error('Platform account unavailable');
    const trackedContents = ownerContents ?? owner?.webContents;
    if (!owner || owner.isDestroyed() || (trackedContents && trackedContents.isDestroyed?.())) return;
    const generation = this.generation;
    this.owner = owner;
    this.bounds = bounds;
    const closeOwnedView = () => { if (generation === this.generation) this.close(); };
    const navigateOwner = (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) closeOwnedView();
    };
    this.releaseOwner = bindPlatformOwnerListeners(owner, trackedContents, closeOwnedView, navigateOwner);
    const browserSession = resolvePlatformSession(account);
    const failure = await this.cleanStorage(browserSession);
    if (generation !== this.generation) return;
    if (failure !== null) {
      this.close();
      throw failure.error;
    }
    installPlatformSessionHandlers(browserSession, account, this.platform, this.clientMetadata);
    const view = new WebContentsView({ webPreferences: {
      session: browserSession, preload: this.preload, sandbox: true, contextIsolation: true,
      additionalArguments: [`--dsh-platform-origin=${account.origin}`],
      nodeIntegration: false, webSecurity: true,
    } });
    this.view = view;
    this.releaseView = bindPlatformViewListeners(view, account.origin, () => {
      if (this.view === view) this.close();
    });
    view.setVisible(false);
    owner.contentView.addChildView(view);
    view.setBounds(this.bounds);
    try {
      await loadPlatformDocument(view, account, page);
    } catch (error) {
      if (generation === this.generation) this.close();
      throw error;
    }
    if (generation === this.generation && this.view === view) view.setVisible(true);
  }

  /** @param {Electron.Rectangle} bounds */
  setBounds(bounds) {
    this.bounds = bounds;
    this.view?.setBounds(bounds);
  }

  /** Return prepared credentials + locale only to the current Platform main frame. */
  bootstrap(event) {
    const view = this.view;
    const account = this.account;
    let senderOrigin = '';
    try { senderOrigin = new URL(event.senderFrame.url).origin; } catch { senderOrigin = ''; }
    if (view === undefined || account === null || event.sender !== view.webContents
      || event.senderFrame !== view.webContents.mainFrame || senderOrigin !== account.origin) {
      throw new Error('Rejected Platform bootstrap');
    }
    return { origin: account.origin, token: account.token, locale: this.getLocale() };
  }

  notifyLocaleChanged() {
    const view = this.view;
    if (view !== undefined && !view.webContents.isDestroyed()) {
      view.webContents.send(PLATFORM_IPC.localeChanged, this.getLocale());
    }
  }

  /** Destroy the document and clear authentication; page preferences survive reopening. */
  close() {
    this.generation += 1;
    const view = this.view;
    this.view = undefined;
    const releaseView = this.releaseView;
    this.releaseView = undefined;
    const releaseOwner = this.releaseOwner;
    this.releaseOwner = undefined;
    const owner = this.owner;
    this.owner = undefined;
    try {
      releaseOwner?.();
    } catch {
      // Ignore already-destroyed owner windows or webContents during teardown.
    }
    if (view === undefined) return;
    try {
      if (owner !== undefined && !owner.isDestroyed?.()) owner.contentView.removeChildView(view);
    } catch {
      // Owner window may already be torn down concurrently.
    }
    releaseView?.();
    const browserSession = view.webContents.session;
    const destroyed = destroyPlatformWebContents(view.webContents);
    browserSession.webRequest.onBeforeSendHeaders(null);
    browserSession.webRequest.onCompleted(null);
    browserSession.webRequest.onErrorOccurred(null);
    browserSession.flushStorageData();
    void this.cleanStorage(browserSession, destroyed);
  }

  async dispose() {
    this.disposed = true;
    this.account = null;
    await this.closeAndWait();
  }

  async closeAndWait() {
    this.close();
    const results = await Promise.all([...this.storageCleanup.values()]);
    const failures = results.filter((result) => result !== null);
    if (failures.length > 0) throw new AggregateError(failures.map((result) => result.error), 'Platform storage cleanup failed');
  }

  cleanStorage(browserSession, destroyed = Promise.resolve()) {
    const previous = this.storageCleanup.get(browserSession);
    const cleanup = Promise.all([previous, destroyed]).then(async () => {
      await browserSession.closeAllConnections();
      const results = await Promise.allSettled([
        browserSession.clearStorageData(browserSession.isPersistent()
          ? { storages: ['cookies', 'filesystem', 'indexdb', 'shadercache', 'serviceworkers', 'cachestorage'] } : undefined),
        browserSession.clearCache(),
        browserSession.clearAuthCache(),
      ]);
      const failures = results.filter((result) => result.status === 'rejected');
      if (failures.length > 0) throw new AggregateError(failures.map((result) => result.reason), 'Platform storage cleanup failed');
    }).then(() => null, (error) => ({ error })).finally(() => {
      if (this.storageCleanup.get(browserSession) === cleanup) {
        this.storageCleanup.delete(browserSession);
      }
    });
    this.storageCleanup.set(browserSession, cleanup);
    return cleanup;
  }
}

/**
 * Resolve the isolated Electron session partition for the Platform view,
 * reusing a single controlled anonymous partition when `userId` is null.
 * @param {{ origin: string, userId: string | null }} account
 * @returns {Electron.Session}
 */
function resolvePlatformSession(account) {
  if (account.userId === null) {
    return session.fromPartition('dsh-platform-anonymous');
  }
  return session.fromPartition(
    `persist:dsh-platform-${createHash('sha256').update(JSON.stringify([account.origin, account.userId])).digest('hex')}`,
  );
}

/**
 * Load the requested embedded Platform page and tolerate ERR_ABORTED navigations.
 * @param {any} view
 * @param {{ origin: string, embeddedPageDist?: string }} account
 * @param {'usage' | 'top-up'} page
 * @returns {Promise<boolean>}
 */
async function loadPlatformDocument(view, account, page) {
  try {
    const url = new URL(page === 'usage' ? '/usage' : '/top_up', account.origin);
    if (account.embeddedPageDist) url.searchParams.set('dist', account.embeddedPageDist);
    await view.webContents.loadURL(url.href);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ERR_ABORTED') {
      return true;
    }
    throw error;
  }
}

/**
 * Install fail-closed permission handlers and origin-scoped header injection
 * on a Platform session partition.
 * @param {Electron.Session} browserSession
 * @param {any} account
 * @param {'darwin'|'win32'} platform
 * @param {() => object} clientMetadata
 */
function installPlatformSessionHandlers(browserSession, account, platform, clientMetadata) {
  browserSession.setPermissionRequestHandler((_contents, _permission, callback) => { callback(false); });
  browserSession.setPermissionCheckHandler(() => false);
  const deploymentHeaders = Object.fromEntries(
    Object.entries(account.requestHeaders ?? {}).map(([name, value]) => [name.toLowerCase(), value]),
  );
  const injectedNames = new Set([...Object.keys(deploymentHeaders),
    ...Object.keys(platformClientHeaders(platform, clientMetadata()))]
    .map((name) => name.toLowerCase()));
  const injectedRequests = new Set();
  browserSession.webRequest.onCompleted((details) => { injectedRequests.delete(details.id); });
  browserSession.webRequest.onErrorOccurred((details) => { injectedRequests.delete(details.id); });
  browserSession.webRequest.onBeforeSendHeaders((details, callback) => {
    let headers = Object.fromEntries(Object.entries(details.requestHeaders).map(([name, value]) => [name.toLowerCase(), value]));
    let requestOrigin = '';
    try { requestOrigin = new URL(details.url).origin; } catch { requestOrigin = ''; }
    if (requestOrigin && requestOrigin === account.origin) {
      injectedRequests.add(details.id);
      const injected = /** @type {Record<string, string | undefined>} */ ({
        ...deploymentHeaders,
        ...platformClientHeaders(platform, clientMetadata()),
      });
      const cookie = headers.cookie ?? '';
      Object.assign(headers, injected);
      if (injected.cookie !== undefined) headers.cookie = mergePlatformCookies(cookie, injected.cookie);
    } else if (injectedRequests.has(details.id)) {
      headers = Object.fromEntries(Object.entries(headers).filter(([name]) => !injectedNames.has(name.toLowerCase())));
    }
    callback({ requestHeaders: headers });
  });
}

/**
 * Attach navigation, webview, popup, and crash listeners onto a Platform
 * WebContentsView and return a teardown callback for `close()`.
 * @param {any} view
 * @param {string} allowedOrigin
 * @param {() => void} onClose
 * @returns {() => void}
 */
function bindPlatformViewListeners(view, allowedOrigin, onClose) {
  const wc = view.webContents;
  wc.setWindowOpenHandler((/** @type {{ url: string }} */ { url }) => {
    try {
      const destination = new URL(url);
      if (destination.protocol === 'https:' && !destination.username && !destination.password) {
        void openExternalHttp(url).catch((error) => { console.warn('[src/main/platform-view.js] background operation failed', error); });
      }
    } catch {
      // Ignore unparseable window.open URLs.
    }
    return { action: 'deny' };
  });
  const allowNavigation = (/** @type {string} */ url) => {
    try {
      const parsed = new URL(url);
      return parsed.origin === allowedOrigin && !parsed.username && !parsed.password;
    } catch {
      return false;
    }
  };
  const onWillNavigate = (/** @type {any} */ event, /** @type {string} */ url) => {
    if (!allowNavigation(url)) event.preventDefault();
  };
  const onWillRedirect = (/** @type {any} */ event, /** @type {string} */ url) => {
    if (!allowNavigation(url)) event.preventDefault();
  };
  const onWillAttachWebview = (/** @type {any} */ event) => { event.preventDefault(); };
  wc.on('will-navigate', onWillNavigate);
  wc.on('will-redirect', onWillRedirect);
  wc.on('will-attach-webview', onWillAttachWebview);
  wc.on('preload-error', onClose);
  wc.on('render-process-gone', onClose);
  return () => {
    if (!wc || wc.isDestroyed?.()) return;
    try { wc.setWindowOpenHandler?.(() => ({ action: 'deny' })); } catch { /* ignore destroyed wc */ }
    try {
      wc.removeListener?.('will-navigate', onWillNavigate);
      wc.removeListener?.('will-redirect', onWillRedirect);
      wc.removeListener?.('will-attach-webview', onWillAttachWebview);
      wc.removeListener?.('preload-error', onClose);
      wc.removeListener?.('render-process-gone', onClose);
    } catch {
      // Ignore destroyed webContents listeners during teardown.
    }
  };
}

/**
 * Attach lifecycle listeners on the owner window and its host webContents and
 * return a guard-safe teardown callback that never crashes on destroyed objects.
 * @param {any} owner
 * @param {any} trackedContents
 * @param {() => void} closeOwnedView
 * @param {(event: any, url: string, isInPlace: boolean, isMainFrame: boolean) => void} navigateOwner
 * @returns {() => void}
 */
function bindPlatformOwnerListeners(owner, trackedContents, closeOwnedView, navigateOwner) {
  if (trackedContents && !trackedContents.isDestroyed?.()) {
    trackedContents.on('did-start-navigation', navigateOwner);
    trackedContents.on('render-process-gone', closeOwnedView);
    trackedContents.on('destroyed', closeOwnedView);
  }
  owner.on('closed', closeOwnedView);
  return () => {
    try {
      if (trackedContents && !trackedContents.isDestroyed?.()) {
        trackedContents.removeListener('did-start-navigation', navigateOwner);
        trackedContents.removeListener('render-process-gone', closeOwnedView);
        trackedContents.removeListener('destroyed', closeOwnedView);
      }
    } catch {
      // Ignore already-destroyed host webContents when cleaning up after crash.
    }
    try {
      if (!owner.isDestroyed?.()) {
        owner.removeListener('closed', closeOwnedView);
      }
    } catch {
      // Ignore already-closed owner BrowserWindow.
    }
  };
}

/**
 * Close and guarantee destruction of a platform WebContentsView's webContents,
 * falling back to `destroy()` if `close()` stalls past a short unref'd grace window.
 * @param {any} wc
 * @returns {Promise<void>}
 */
function destroyPlatformWebContents(wc) {
  if (!wc || wc.isDestroyed?.()) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let forceTimer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (forceTimer !== null) {
        clearTimeout(forceTimer);
        forceTimer = null;
      }
      resolve();
    };
    wc.once?.('destroyed', finish);
    try {
      if (typeof wc.close === 'function') {
        wc.close({ waitForBeforeUnload: false });
      } else {
        wc.destroy?.();
        finish();
        return;
      }
    } catch {
      try { wc.destroy?.(); } catch { /* ignore double destroy */ }
      finish();
      return;
    }
    if (wc.isDestroyed?.()) {
      finish();
      return;
    }
    forceTimer = setTimeout(() => {
      forceTimer = null;
      try { wc.removeListener?.('destroyed', finish); } catch { /* ignore */ }
      try {
        if (!wc.isDestroyed?.()) wc.destroy?.();
      } catch {
        // Ignore already destroyed webContents.
      }
      finish();
    }, 250);
    forceTimer.unref?.();
  });
}

module.exports = { DesktopPlatformView, PLATFORM_IPC, platformBounds, mergePlatformCookies, platformClientHeaders };
