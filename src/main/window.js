const { app, WebContentsView, BrowserWindow, nativeImage, screen } = require('electron');
const { allowHangCallStacks, attachRendererRecovery } = require('./window-renderer-recovery');
const { attachNativeContextMenu } = require('./native-context-menu');
const { rendererFile, assetFile, preloadFile } = require('./paths');
const { applyWindowsAppDetails } = require('./window-app-details');
const { REMOTE_FEATURE_ENABLED, loadConfig } = require('./config');
const { normalizeLocale } = require('../shared/shell-i18n');
const { shellWindowChrome, attachIntegratedChrome, hideNativeMenu, prepareHarnessChrome, syncHarnessChrome, reassertHarnessChrome, currentTheme, markWindowTransparent, paintBackground, resetWindowMaterial } = require('./chrome');
const { normalizeSettingsSection, buildSettingsSectionScript } = require('./settings-jump');
const { buildMarketplaceScript } = require('./marketplace-jump');
const { createListenerSet, createSessionJumpQueue } = require('./session-jump');
const {
  isLoopbackHttpUrl,
  isSameOriginLoopbackUrl,
  isLocalAppNavigationUrl,
  isLauncherNavigationUrl,
  rewriteLoopbackLoadUrl,
  shouldAllowPrivilegedNavigate,
  shouldAllowPrivilegedRedirect,
} = require('./local-url');
const { openExternalHttp } = require('./open-external');
const {
  WINDOW_MATERIAL_ARGUMENT, WINDOW_CRYSTAL_ARGUMENT, WINDOW_TRANSPARENCY_DISABLED_ARGUMENT,
  windowsAcrylicSupported, windowsCrystalSupported, syncWindowMaterialForSystemTransparency,
} = require('./window-material');
const { prepareWindowAcrylic, isSystemTransparencyEnabled } = require('./window-acrylic');
const { readSystemTransparencyEnabled, attachWindowTransparencySync } = require('./window-transparency');
const { isSoftwareGpu } = require('./gpu-tier');
const { applyHarnessCookieToSession, launchTokenFromUrl, loadUrlAfterRedeem } = require('./harness-browser-auth');
const { createForegroundPolicy, focusHarnessView, bindHarnessFocusHandoff } = require('./foreground');
const { getMinimalMode } = require('./render-mode');
const { clampWindowToDisplays, presentWindow, watchDisplayChanges } = require('./window-geometry-guard');
const {
  getMainWindow,
  setMainWindow,
  getHarnessView,
  setHarnessView,
  getHarnessWebContents,
  getHarnessOrigin,
  setHarnessOrigin,
  getLauncherWindow,
  setLauncherWindow,
  emitHarnessViewEvent,
} = require('./window-registry');
// Render hints (src/main/gpu-tier.js), resolved once after ready. The Harness
// view waits briefly for them because its preload reads them from argv.
const RENDER_HINTS_WAIT_MS = 3000;
let renderHints = { lowPowerGpu: false, softwareRenderer: false };
let renderHintsReady = Promise.resolve();

function setRenderHintsSource(source) {
  renderHintsReady = Promise.resolve(source).then((tier) => {
    renderHints = { lowPowerGpu: tier?.lowPower === true, softwareRenderer: isSoftwareGpu(tier) };
  }, () => {});
}

function renderHintsSettled() {
  let timer;
  return Promise.race([
    renderHintsReady,
    new Promise((resolve) => { timer = setTimeout(resolve, RENDER_HINTS_WAIT_MS); }),
  ]).finally(() => clearTimeout(timer));
}

let foregroundPolicy = null;
function foreground() {
  foregroundPolicy ||= createForegroundPolicy({ app, BrowserWindow });
  return foregroundPolicy;
}

const PLUGIN_BOOT_TIMEOUT_MS = 90_000;

const PLUGIN_BOOT_PROBE = `(() => {
  const boot = document.querySelector('[data-dshd-boot-status]');
  const status = boot ? boot.getAttribute('data-dshd-boot-status') : null;
  const hasApp = Boolean(document.querySelector('[data-dsh-settings-trigger], [class*="frame"]'));
  return {
    ready: boot ? Number(boot.getAttribute('data-dshd-boot-ready')) || 0 : 0,
    total: boot ? Number(boot.getAttribute('data-dshd-boot-total')) || 0 : 0,
    pending: !hasApp,
    failed: status === 'failed',
    hasApp,
    error: boot ? String(boot.getAttribute('data-dshd-boot-error') || '') : '',
  };
})()`;

let mainWindow = null;
/** @type {any} */
let harnessView = null;
/** @type {any} */
let prewarmedHarnessView = null;
/** @type {any} */
let prewarmTimer = null;
let prewarmGen = 0;
let viewTransitionSeq = 0;
let harnessRevealed = false;
let harnessOrigin = '';
const harnessOriginListeners = createListenerSet();
const mainWindowListeners = createListenerSet();
const powerRecoveryListeners = createListenerSet();
const sessionJump = createSessionJumpQueue();
let pluginBootWatch = null;
let pendingMarketplaceJump = false;
/** @type {any} */
let launcherWindow = null;

setMainWindow(null);
setHarnessView(null);
setHarnessOrigin('');
setLauncherWindow(null);

function pluginBootCancelled(message = 'Web UI 插件加载已取消') {
  const error = new Error(message);
  error.code = 'HARNESS_OPERATION_CANCELLED';
  return error;
}

function cancelPluginBootWatch() {
  pluginBootWatch?.cancel();
}

function iconImage() {
  if (process.platform === 'win32') {
    const ico = nativeImage.createFromPath(assetFile('icon.ico'));
    if (!ico.isEmpty()) return ico;
  }
  const png = nativeImage.createFromPath(assetFile('icon.png'));
  if (!png.isEmpty()) {
    return process.platform === 'win32' ? png.resize({ width: 48, height: 48 }) : png;
  }
  const svg = nativeImage.createFromPath(assetFile('icon.svg'));
  return svg.isEmpty() ? undefined : svg;
}

function dockIconImage() {
  const macPng = nativeImage.createFromPath(assetFile('icon-mac.png'));
  return macPng && !macPng.isEmpty() ? macPng : iconImage();
}

/** @param {Electron.App | null | undefined} [targetApp] */
function applyDevDockIcon(targetApp = app) {
  if (process.platform !== 'darwin' || targetApp?.isPackaged || typeof targetApp?.dock?.setIcon !== 'function') {
    return false;
  }
  const image = dockIconImage();
  if (!image || image.isEmpty()) return false;
  targetApp.dock.setIcon(image);
  return true;
}

function attachWindowsAppDetails(win) {
  if (process.platform !== 'win32') return;
  applyWindowsAppDetails(win, {
    launcher: require('../launcher/product').isLauncherPackage(),
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    appPath: app.getAppPath(),
    iconPath: assetFile('icon.ico'),
  });
}

function createMainWindow({ activate = true } = {}) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    return mainWindow;
  }

  mainWindow = new BrowserWindow({
    ...shellWindowChrome({
      width: 1440,
      height: 920,
      minWidth: 960,
      minHeight: 640,
      show: false,
      icon: iconImage(),
    }),
    webPreferences: {
      preload: preloadFile(),
      additionalArguments: [
        '--dshd-shell-role=boot',
        ...(getMinimalMode() ? ['--dshd-minimal=1'] : []),
      ],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  setMainWindow(mainWindow);

  attachWindowsAppDetails(mainWindow);
  markWindowTransparent(mainWindow);
  attachIntegratedChrome(mainWindow);
  // Created before the window exists so focus already lost to another app
  // (during a long first start) is known when it becomes ready.
  const presenter = foreground();
  mainWindow.once('ready-to-show', () => {
    hideNativeMenu(mainWindow);
    presenter.present(mainWindow, activate);
  });
  mainWindow.on('closed', () => {
    hideHarnessView(mainWindow);
    mainWindow = null;
    setMainWindow(null);
    mainWindowListeners.emit(null);
  });

  attachPrivilegedNavigationGuards(mainWindow.webContents, {
    allowUrl: isLocalAppNavigationUrl,
    openDeniedExternal: true,
  });
  if (typeof attachNativeContextMenu === 'function') {
    attachNativeContextMenu(mainWindow.webContents, { window: mainWindow });
  }
  attachRendererRecovery(mainWindow.webContents, (locale) => locale.messages.recoverySurfaceDesktop);
  mainWindowListeners.emit(mainWindow);

  return mainWindow;
}

/**
 * Pin a privileged BrowserWindow/BrowserView to an allowlist; denied
 * navigations optionally open http(s) in the system browser, and harness
 * contents may send denied loopback (not same-origin) to the preview surface.
 * @param {Electron.WebContents} contents
 * @param {{ allowUrl: (url: unknown) => boolean, openDeniedExternal?: boolean, openDeniedLoopback?: boolean }} options
 */
function attachPrivilegedNavigationGuards(contents, options) {
  const { allowUrl, openDeniedExternal = false, openDeniedLoopback = false } = options;
  // Generated documents may run scripts, but must keep their original CSP.
  // Remember the frame identity before its scripts can change window.name.
  const generatedFrames = new Set();
  const isGeneratedFrame = (frame) => frame?.name === 'whale-visual-reply'
    || (typeof frame?.name === 'string' && (frame.name.startsWith('whale-ui:') || frame.name.startsWith('dsh-pad:')));
  contents.on('frame-created', (_event, { frame }) => {
    if (isGeneratedFrame(frame)) generatedFrames.add(frame.frameTreeNodeId);
  });
  contents.on('did-start-navigation', (event, _url, inPlace, isMainFrame) => {
    if ((event?.isMainFrame ?? isMainFrame) && !(event?.isSameDocument ?? inPlace)) generatedFrames.clear();
  });
  contents.once?.('destroyed', () => { generatedFrames.clear(); });
  contents.on('will-frame-navigate', event => {
    const frame = event.frame;
    if (isGeneratedFrame(frame)) generatedFrames.add(frame.frameTreeNodeId);
    if (!event.isMainFrame && frame
      && generatedFrames.has(frame.frameTreeNodeId)
      && event.url !== 'about:srcdoc') {
      event.preventDefault();
    }
  });

  function handleDeniedHttp(url) {
    if (openDeniedLoopback && isLoopbackHttpUrl(url)) {
      if (!allowUrl(url)) {
        const next = rewriteLoopbackLoadUrl(url);
        if (next && typeof contents.send === 'function') {
          contents.send('shell:open-preview-url', { url: next });
        }
      }
      return;
    }
    if (openDeniedExternal) {
      void openExternalHttp(url);
    }
  }

  contents.setWindowOpenHandler(({ url }) => {
    handleDeniedHttp(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => {
    const current = contents.getURL();
    if (!shouldAllowPrivilegedNavigate({ nextUrl: url, currentUrl: current, allowUrl })) {
      event.preventDefault();
      handleDeniedHttp(url);
    }
  });
  contents.on('will-redirect', (event, url) => {
    if (!shouldAllowPrivilegedRedirect({ nextUrl: url, allowUrl })) {
      event.preventDefault();
    }
  });
}

/** @param {(origin: string) => void} listener @returns {() => void} */
const onHarnessOriginChange = (listener) => harnessOriginListeners.add(listener);
/** @param {(win: Electron.BrowserWindow | null) => void} listener @returns {() => void} */
const onMainWindowChange = (listener) => mainWindowListeners.add(listener);
/** @param {(eventName: string) => void} listener @returns {() => void} */
const onPowerRecovery = (listener) => powerRecoveryListeners.add(listener);
const notifyHarnessOrigin = () => harnessOriginListeners.emit(getHarnessOrigin());
const isHarnessNavigationUrl = (url) => Boolean(harnessOrigin && isSameOriginLoopbackUrl(url, harnessOrigin));
const harnessPageContents = (win) => getHarnessWebContents(win) || win?.webContents;
const sendPluginBoot = (payload) => sendToBoot('shell:plugin-boot', payload);

function setBootHarnessCovered(win, covered) {
  const COVERED_BLANK_URL = `data:text/html;charset=utf-8,${encodeURIComponent(
    '<!doctype html><style>html,body{margin:0;height:100%;background:transparent;-webkit-app-region:no-drag;}</style><body></body>',
  )}`;
  if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) {
    return;
  }
  const seq = (win._dshBootCoverSeq = (win._dshBootCoverSeq || 0) + 1);
  if (!covered) {
    try { win.webContents.setBackgroundThrottling?.(false); } catch { /* ignore */ }
  }
  const url = typeof win.webContents.getURL === 'function' ? win.webContents.getURL() : '';
  if (!isLocalAppNavigationUrl(url)) {
    return;
  }
  if (covered) {
    // Release boot.html's DOM, V8 heap, and compositor tiles once the Harness view
    // fully covers the window; showBoot() reloads boot.html on demand if needed.
    // Explicitly load a full-viewport no-drag document BEFORE enabling background
    // throttling so Chromium flushes NativeWindowViews::draggable_region_ (loading
    // about:blank or throttling first leaves boot.html's 48px HTCAPTION drag region
    // stuck on the parent BrowserWindow and swallows BrowserView topbar clicks).
    if (typeof win.webContents.loadURL === 'function') {
      void Promise.resolve(win.webContents.loadURL(COVERED_BLANK_URL)).then(() => {
        if (win._dshBootCoverSeq !== seq || win.isDestroyed() || win.webContents.isDestroyed()) {
          return;
        }
        try { win.webContents.setBackgroundThrottling?.(true); } catch { /* ignore */ }
      }).catch(() => {
        // boot document may already be closing
      });
      return;
    }
    try { win.webContents.setBackgroundThrottling?.(true); } catch { /* ignore */ }
  }
  const flag = covered ? 'true' : 'false';
  // Clear the fade marker too: uncovering (runtime death → back to boot)
  // must not inherit the scene's faded-out opacity mid-transition.
  void win.webContents.executeJavaScript(
    `document.body && (document.body.toggleAttribute('data-harness-covered', ${flag}), document.body.removeAttribute('data-harness-fade'))`,
  ).catch(() => {
    // boot document may already be gone
  });
}

function disposePrewarmedHarnessView() {
  prewarmGen += 1;
  if (prewarmTimer) { clearTimeout(prewarmTimer); prewarmTimer = null; }
  const view = prewarmedHarnessView;
  prewarmedHarnessView = null;
  if (view && !view.webContents.isDestroyed()) view.webContents.close();
}

function hideHarnessView(win, { keepPrewarmed = false, keepTransitionSeq = false } = {}) {
  if (!keepTransitionSeq) viewTransitionSeq += 1;
  if (!keepPrewarmed) disposePrewarmedHarnessView();
  harnessRevealed = false;
  harnessOrigin = '';
  setHarnessOrigin('');
  notifyHarnessOrigin();
  setBootHarnessCovered(win, false);
  resetWindowMaterial?.(win);
  cancelPluginBootWatch();
  emitHarnessViewEvent('hide', win);
  if (!harnessView) {
    return;
  }
  const view = harnessView;
  harnessView = null;
  setHarnessView(null);
  try {
    win?.contentView?.removeChildView(view);
  } catch {
    // already detached
  }
  if (!view.webContents.isDestroyed()) view.webContents.close();
}

function layoutHarnessView(win) {
  if (!harnessView || !win || win.isDestroyed() || !harnessRevealed) {
    return;
  }
  const bounds = win.getContentBounds();
  harnessView.setBounds({ x: 0, y: 0, width: bounds.width, height: bounds.height });
  emitHarnessViewEvent('layout', win);
}

// Keep the Harness view invisible only while initial chrome injection and two
// compositor frames settle, avoiding full-window capturePage GPU readbacks and
// temporary curtain BrowserWindows on cold startup.
const HARNESS_FADE_CSS = [
  'html[data-dshd-harness-fade] { opacity: 0 !important; transition: none !important; pointer-events: none !important; }',
  'html[data-dshd-harness-fade="ready"], html[data-dshd-harness-fade="in"] { opacity: 1 !important; }',
].join('\n');

async function revealHarnessView(win) {
  if (!harnessView || !win || win.isDestroyed()) {
    return;
  }
  const view = harnessView;
  const generation = view._dshRevealGeneration = (view._dshRevealGeneration || 0) + 1;
  const current = () => harnessView === view && view._dshRevealGeneration === generation
    && !win.isDestroyed() && !view.webContents.isDestroyed();
  const mount = () => {
    harnessRevealed = true;
    if (!win.contentView.children.includes(view)) {
      win.contentView.addChildView(view);
    }
    layoutHarnessView(win);
    win.contentView.addChildView(view);
  };
  let cssKey;
  try {
    cssKey = await view.webContents.insertCSS(HARNESS_FADE_CSS);
    if (!current()) return;
    await view.webContents.executeJavaScript(
      `document.documentElement && document.documentElement.setAttribute('data-dshd-harness-fade','')`,
    );
    if (!current()) return;
    prepareHarnessChrome(win);
    await syncHarnessChrome(win, view.webContents);
    if (!current()) return;
    mount();
    // Warm two compositor frames before revealing so first paint never flashes half-styled chrome.
    await view.webContents.executeJavaScript(`(async () => {
      document.documentElement.setAttribute('data-dshd-harness-fade', 'ready');
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 250);
        requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); resolve(); }));
      });
    })()`);
    if (!current()) return;
    await view.webContents.executeJavaScript(
      `document.documentElement && document.documentElement.removeAttribute('data-dshd-harness-fade')`,
    );
  } catch (error) {
    if (!current()) return;
    await syncHarnessChrome(win, view.webContents);
    if (!current()) return;
    mount();
    // Fallback must release the hold and attach the view, not just hide boot.
    let released = !cssKey;
    if (cssKey) {
      try { await view.webContents.removeInsertedCSS(cssKey); released = true; } catch { /* Try removing the attribute below when CSS removal fails. */ }
    }
    if (!current()) return;
    try {
      await view.webContents.executeJavaScript(
        `document.documentElement && document.documentElement.removeAttribute('data-dshd-harness-fade')`,
      );
      released = true;
    } catch { /* The original reveal error is rethrown below unless another release path succeeded. */ }
    if (!released) throw error;
  } finally {
    if (cssKey && !view.webContents.isDestroyed()) {
      await view.webContents.removeInsertedCSS(cssKey).catch(() => { /* The reveal result is already determined; CSS removal may race a destroyed renderer. */ });
    }
  }
  if (!current()) return;
  setBootHarnessCovered(win, true);
  if (typeof focusHarnessView === 'function') focusHarnessView(win, view, harnessRevealed);
  emitHarnessViewEvent('show', win);
  consumePendingMarketplaceJump(win);
  consumePendingSessionJump(win);
}

function watchPluginBoot(view, win) {
  const deadline = Date.now() + PLUGIN_BOOT_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const watch = { timer: null, settled: false, cancel: null };
    const finish = (callback, value) => {
      if (watch.settled) return;
      watch.settled = true;
      if (watch.timer) { clearTimeout(watch.timer); watch.timer = null; }
      if (pluginBootWatch === watch) pluginBootWatch = null;
      callback(value);
    };
    const isCurrent = () => pluginBootWatch === watch && !watch.settled;
    watch.cancel = () => finish(reject, pluginBootCancelled());
    cancelPluginBootWatch();
    pluginBootWatch = watch;

    let lastBootKey = '';
    const tick = async () => {
      watch.timer = null;
      if (!isCurrent()) return;
      if (!view || view.webContents.isDestroyed()) {
        finish(reject, pluginBootCancelled('Web UI 在插件加载期间已关闭'));
        return;
      }
      let status;
      try { status = await view.webContents.executeJavaScript(PLUGIN_BOOT_PROBE); }
      catch { status = { pending: true, ready: 0, total: 0, failed: false, hasApp: false, error: '' }; }
      if (!isCurrent()) return;
      const settled = Boolean(status.hasApp);
      const timedOut = !settled && !status.failed && Date.now() > deadline;
      const error = status.error || (timedOut ? '应用启动超时，请重试或重新安装 Wisle。' : '');
      const payload = {
        ready: status.ready,
        total: status.total,
        pending: Boolean(status.pending) && !settled && !timedOut,
        failed: Boolean(status.failed) || timedOut,
        settled,
        error,
      };
      const bootKey = JSON.stringify(payload);
      if (bootKey !== lastBootKey) {
        lastBootKey = bootKey;
        sendPluginBoot(payload);
      }
      if (status.failed || timedOut) {
        finish(reject, new Error(error || '插件加载失败，请重试或重启应用。'));
        return;
      }
      if (settled) {
        try {
          await revealHarnessView(win);
        } catch (revealError) {
          finish(reject, revealError);
          return;
        }
        if (!isCurrent()) return;
        finish(resolve, status);
        return;
      }
      watch.timer = setTimeout(tick, 100);
    };
    watch.timer = setTimeout(tick, 50);
  });
}

/** @param {any} win */
function createHarnessView(win) {
  const acrylicReady = !renderHints.softwareRenderer && windowsAcrylicSupported() && prepareWindowAcrylic(win);
  const crystalReady = !renderHints.softwareRenderer && windowsCrystalSupported();
  const transparencyDisabled = acrylicReady && !readSystemTransparencyEnabled(isSystemTransparencyEnabled);
  const view = new WebContentsView({
    webPreferences: {
      preload: preloadFile(),
      additionalArguments: [
        '--dshd-shell-role=harness',
        `--dshd-remote-feature=${REMOTE_FEATURE_ENABLED ? '1' : '0'}`,
        ...(renderHints.lowPowerGpu ? ['--dshd-low-power-gpu=1'] : []),
        ...(acrylicReady
          ? [
              WINDOW_MATERIAL_ARGUMENT,
              ...(transparencyDisabled ? [WINDOW_TRANSPARENCY_DISABLED_ARGUMENT] : []),
            ]
          : (crystalReady ? [WINDOW_CRYSTAL_ARGUMENT] : [])),
      ],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false,
      webviewTag: true,
    },
  });
  // Transparent WebContentsView lets the CSS 20px rounded silhouette and Win32
  // acrylic/crystal composition show cleanly across Windows, macOS, and Linux.
  view.setBackgroundColor?.('#00000000');
  return view;
}

/** @param {any} win */
function scheduleHarnessPrewarm(win) {
  disposePrewarmedHarnessView();
  const gen = prewarmGen;
  prewarmTimer = setTimeout(() => {
    prewarmTimer = null;
    void renderHintsSettled().then(() => {
      if (gen !== prewarmGen || !win || win.isDestroyed() || getHarnessView() || prewarmedHarnessView || !isBootLoaded(win)) return;
      /** @type {any} */
      const view = createHarnessView(win);
      view._dshOwnerWin = win;
      prewarmedHarnessView = view;
    });
  }, 0);
  prewarmTimer.unref?.();
}

/** @param {any} win */
function bindHarnessWindowLifecycle(win) {
  if (win._dshHarnessResizeBound) return;
  win._dshHarnessResizeBound = true;
  const relayout = () => layoutHarnessView(win);
  win.on('resize', relayout);
  win.on('maximize', relayout);
  win.on('unmaximize', relayout);
  win.on('enter-full-screen', relayout);
  win.on('leave-full-screen', relayout);
  // A cross-monitor drag finishes its DIP/DPI transition only when the move
  // completes; the last 'resize' can still read stale bounds, and a pure
  // scale-factor swap reports no size delta at all.
  win.on('moved', relayout);
  win.on('restore', relayout);
  // The reveal/nav inject can still be lost to a frame swap mid-eval or a
  // page DOM rebuild between navigations; probe cheaply (1 line) when the user
  // returns and re-inject only if chrome nodes actually disappeared.
  let lastChromeAssert = 0;
  const reassertChrome = () => {
    if (!harnessRevealed || !harnessView || harnessView.webContents.isDestroyed()) return;
    const now = Date.now();
    if (now - lastChromeAssert < 800) return;
    lastChromeAssert = now;
    void reassertHarnessChrome(win, harnessView.webContents);
  };
  const cleanupFocusHandoff = bindHarnessFocusHandoff(win, () => ({ view: harnessView, revealed: harnessRevealed }));
  win.on('focus', reassertChrome);
  win.on('show', reassertChrome);
  /** @type {any} */
  let throttleTimer = null;
  const setThrottle = (/** @type {boolean} */ on) => {
    try { if (harnessView && !harnessView.webContents.isDestroyed()) harnessView.webContents.setBackgroundThrottling?.(on); } catch { /* ignore */ }
  };
  const scheduleThrottle = () => {
    if (throttleTimer) clearTimeout(throttleTimer);
    throttleTimer = setTimeout(() => { throttleTimer = null; if (!win.isDestroyed() && (win.isMinimized?.() || !win.isVisible?.())) setThrottle(true); }, 2000);
    throttleTimer.unref?.();
  };
  const clearThrottle = () => {
    if (throttleTimer) { clearTimeout(throttleTimer); throttleTimer = null; }
    setThrottle(false);
  };
  win.on('minimize', scheduleThrottle);
  win.on('hide', scheduleThrottle);
  win.on('restore', clearThrottle);
  win.on('show', clearThrottle);
  win.on('focus', clearThrottle);
  const cleanupTransparency = attachWindowTransparencySync({
    win,
    getHarnessView: () => harnessView,
    isSystemTransparencyEnabled,
    isTransparent: () => true,
    getRestoreColor: () => currentTheme().bg,
    syncWindowMaterialForSystemTransparency,
    windowsAcrylicSupported,
  });
  const relayoutOnDisplayChange = () => {
    if (!win.isDestroyed()) {
      clampWindowToDisplays(win, screen);
      relayout();
      // A display/session reconfiguration can leave a transparent
      // window's layered surface compositing opaque-black; invalidate
      // forces a repaint so an alive renderer's content returns.
      try { win.webContents.invalidate(); } catch { /* A display change can race a closed main renderer. */ }
      try { harnessView?.webContents.invalidate(); } catch { /* A display change can race a closed Harness renderer. */ }
    }
  };
  const unwatchDisplayChanges = watchDisplayChanges(screen, relayoutOnDisplayChange);
  const { powerMonitor } = require('electron');
  const resumeRendering = powerMonitor && typeof powerMonitor.on === 'function' ? (/** @type {string} */ eventName) => {
    if (harnessView && !harnessView.webContents.isDestroyed()) {
      harnessView.webContents.send('shell:render-resume');
    }
    relayoutOnDisplayChange();
    try { powerRecoveryListeners.emit(eventName); } catch { /* isolate passive cloud recovery errors */ }
  } : null;
  const powerEvents = resumeRendering
    ? ['resume', 'unlock-screen'].map((ev) => ({ ev, fn: () => resumeRendering(ev) }))
    : [];
  for (const { ev, fn } of powerEvents) powerMonitor.on(ev, fn);
  win.once('closed', () => {
    if (throttleTimer) { clearTimeout(throttleTimer); throttleTimer = null; }
    cleanupFocusHandoff();
    cleanupTransparency();
    unwatchDisplayChanges();
    for (const { ev, fn } of powerEvents) powerMonitor.removeListener(ev, fn);
  });
}

function ensureHarnessView(win) {
  if (harnessView && !harnessView.webContents.isDestroyed()) return harnessView;
  hideHarnessView(win, { keepPrewarmed: true, keepTransitionSeq: true });
  const reusable = prewarmedHarnessView && prewarmedHarnessView._dshOwnerWin === win
    && !prewarmedHarnessView.webContents.isDestroyed();
  if (reusable) {
    harnessView = prewarmedHarnessView;
    prewarmedHarnessView = null;
    prewarmGen += 1;
    if (prewarmTimer) { clearTimeout(prewarmTimer); prewarmTimer = null; }
  } else {
    disposePrewarmedHarnessView();
    harnessView = createHarnessView(win);
  }
  setHarnessView(harnessView);
  win.contentView.addChildView(harnessView);
  harnessView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
  allowHangCallStacks(harnessView.webContents.session);
  emitHarnessViewEvent('created', harnessView, win);
  attachPrivilegedNavigationGuards(harnessView.webContents, {
    allowUrl: isHarnessNavigationUrl,
    openDeniedExternal: true,
    openDeniedLoopback: true,
  });
  if (typeof attachNativeContextMenu === 'function') {
    attachNativeContextMenu(harnessView.webContents, { window: win });
  }
  attachRendererRecovery(harnessView.webContents, (locale) => locale.messages.recoverySurfaceMain);
  const applyChrome = () => {
    win._dshSyncSystemTransparency?.(true);
    if (!harnessRevealed || !harnessView || harnessView.webContents.isDestroyed()) {
      return;
    }
    prepareHarnessChrome(win);
    syncHarnessChrome(win, harnessView.webContents);
  };
  const reassertInPageChrome = () => {
    if (!harnessRevealed || !harnessView || harnessView.webContents.isDestroyed()) {
      return;
    }
    void reassertHarnessChrome(win, harnessView.webContents);
  };
  harnessView.webContents.on('did-finish-load', applyChrome);
  harnessView.webContents.on('dom-ready', applyChrome);
  harnessView.webContents.on('did-navigate', applyChrome);
  harnessView.webContents.on('did-navigate-in-page', reassertInPageChrome);
  bindHarnessWindowLifecycle(win);
  win._dshSyncSystemTransparency?.(true);
  return harnessView;
}

function currentLocale() {
  try {
    return normalizeLocale(loadConfig()?.locale);
  } catch {
    return 'zh';
  }
}

function showBoot(options = {}) {
  const win = createMainWindow(options);
  hideHarnessView(win);
  const seq = viewTransitionSeq;
  paintBackground(win, currentTheme().bg);
  try { win.webContents.setBackgroundThrottling?.(false); } catch { /* ignore */ }
  const locale = typeof currentLocale === 'function' ? currentLocale() : 'zh';
  const loaded = isBootLoaded(win)
    ? Promise.resolve()
    : win.loadFile(rendererFile('boot.html'), { query: { locale } });
  return loaded.then(() => {
    if (seq === viewTransitionSeq && !win.isDestroyed() && !getHarnessView() && isBootLoaded(win)) scheduleHarnessPrewarm(win);
  });
}

function showHarness(baseUrl, options = {}) {
  const loadUrl = rewriteLoopbackLoadUrl(baseUrl);
  if (!loadUrl) return Promise.reject(new Error('Harness URL must be a loopback http(s) address'));
  const cookie = typeof options.cookie === 'string' ? options.cookie : '';
  const viewUrl = cookie && launchTokenFromUrl(loadUrl) ? loadUrlAfterRedeem(loadUrl) : loadUrl;
  const win = createMainWindow(options);
  hideHarnessView(win, { keepPrewarmed: true });
  const seq = viewTransitionSeq;
  const locale = typeof currentLocale === 'function' ? currentLocale() : 'zh';
  const bootReady = isBootLoaded(win)
    ? Promise.resolve()
    : win.loadFile(rendererFile('boot.html'), { query: { locale } });
  return bootReady.then(async () => {
    await renderHintsSettled();
    if (seq !== viewTransitionSeq || win.isDestroyed()) throw pluginBootCancelled();
    const view = ensureHarnessView(win);
    harnessOrigin = new URL(viewUrl).origin;
    setHarnessOrigin(harnessOrigin);
    notifyHarnessOrigin();
    if (cookie) await applyHarnessCookieToSession(view.webContents.session, harnessOrigin, cookie);
    if (seq !== viewTransitionSeq || win.isDestroyed() || view.webContents.isDestroyed()) throw pluginBootCancelled();
    sendPluginBoot({ ready: 0, total: 0, pending: true, failed: false, settled: false, error: '' });
    return view.webContents.loadURL(viewUrl).then(() => {
      if (seq !== viewTransitionSeq) throw pluginBootCancelled();
      return watchPluginBoot(view, win);
    });
  });
}

function showMain({ activate = true } = {}) {
  const win = getMainWindow();
  if (!win) return null;
  presentWindow(win, { activate });
  return win;
}

/** Tear down the desktop shell window after the kernel stops (launcher stays open). */
function dismissMainWindow() {
  const win = getMainWindow();
  if (!win || win.isDestroyed()) return false;
  hideHarnessView(win);
  win.destroy();
  return true;
}

function isHarnessLoaded(win) {
  if (!harnessRevealed) return false;
  const wc = getHarnessWebContents(win);
  return Boolean(wc && isHarnessNavigationUrl(wc.getURL() || ''));
}

function isBootLoaded(win) {
  return isLocalAppNavigationUrl(win?.webContents.getURL() || '');
}

function openHarnessSettings(sectionId) {
  const requested = normalizeSettingsSection(sectionId);
  if (!requested.ok) return Promise.resolve(false);
  const win = showMain();
  if (!win || !isHarnessLoaded(win)) return Promise.resolve(false);
  return harnessPageContents(win).executeJavaScript(buildSettingsSectionScript(requested.section)).catch(() => false);
}

function jumpToMarketplaceTab() {
  const win = getMainWindow();
  if (!win || !isHarnessLoaded(win)) return Promise.resolve(false);
  return harnessPageContents(win).executeJavaScript(buildMarketplaceScript()).catch(() => false);
}

function consumePendingMarketplaceJump(win) {
  if (!pendingMarketplaceJump || !win || !isHarnessLoaded(win)) return;
  void jumpToMarketplaceTab().then((ok) => { if (ok) pendingMarketplaceJump = false; });
}

function openMarketplace() {
  const win = showMain();
  if (!win || !isHarnessLoaded(win)) { pendingMarketplaceJump = true; return win || null; }
  return jumpToMarketplaceTab();
}

/** @param {any} win */
function consumePendingSessionJump(win) { sessionJump.consume(win, isHarnessLoaded, getHarnessWebContents); }
/** @param {string} sessionId */
function openHarnessSession(sessionId) { return sessionJump.request(showMain({ activate: true }), isHarnessLoaded, getHarnessWebContents, sessionId); }

function sendToBoot(channel, payload) {
  const win = getMainWindow();
  if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed?.()) return;
  if (isLocalAppNavigationUrl(win.webContents.getURL())) win.webContents.send(channel, payload);
}

function isLauncherLoaded(win) {
  if (!win || win.isDestroyed?.() || !win.webContents || win.webContents.isDestroyed?.()) return false;
  try { return isLauncherNavigationUrl(win.webContents.getURL() || ''); } catch { return false; }
}

function createLauncherWindow() {
  if (launcherWindow && !launcherWindow.isDestroyed()) {
    return launcherWindow;
  }
  if (typeof app !== 'undefined' && app && typeof app.isReady === 'function' && !app.isReady()) {
    throw new Error('createLauncherWindow() cannot be called before Electron app is ready');
  }
  const minimalMode = typeof getMinimalMode === 'function' && Boolean(getMinimalMode());
  launcherWindow = new BrowserWindow({
    ...shellWindowChrome({
      width: 1060,
      height: 660,
      minWidth: 860,
      minHeight: 560,
      show: false,
      icon: iconImage(),
    }),
    webPreferences: {
      preload: preloadFile(),
      additionalArguments: [
        '--dshd-shell-role=launcher',
        ...(require('../launcher/product').isLauncherPackage() ? ['--dshd-slim-launcher=1'] : []),
        ...(minimalMode ? ['--dshd-minimal=1'] : []),
      ],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  setLauncherWindow(launcherWindow);
  attachWindowsAppDetails(launcherWindow);
  const launcherFn = /** @type {any} */ (createLauncherWindow);
  if (Array.isArray(launcherFn._pending) && launcherFn._pending.length) {
    /** @type {any} */ (launcherWindow)._dshPendingMessages = launcherFn._pending;
    launcherFn._pending = null;
  }
  markWindowTransparent(launcherWindow);
  attachIntegratedChrome(launcherWindow, { role: 'launcher' });
  launcherWindow.once('ready-to-show', () => {
    hideNativeMenu(launcherWindow);
  });
  launcherWindow.on('closed', () => {
    launcherWindow = null;
    setLauncherWindow(null);
    if (launcherFn._pending) launcherFn._pending = null;
  });
  attachPrivilegedNavigationGuards(launcherWindow.webContents, {
    allowUrl: isLauncherNavigationUrl,
    openDeniedExternal: true,
  });
  if (typeof attachNativeContextMenu === 'function') {
    attachNativeContextMenu(launcherWindow.webContents, { window: launcherWindow });
  }
  attachRendererRecovery(launcherWindow.webContents, (locale) => locale.messages.recoverySurfaceLauncher);
  return launcherWindow;
}

function showLauncher({ activate = true } = {}) {
  const win = createLauncherWindow();
  if (win.isDestroyed()) return Promise.resolve(win);
  const theme = typeof currentTheme === 'function' ? currentTheme() : null;
  const isDark = theme?.scheme !== 'light';
  const ready = isLauncherLoaded(win) && !win._dshLauncherLoad
    ? Promise.resolve()
    : (win._dshLauncherLoad ||= Promise.resolve(win.loadFile(rendererFile('launcher.html'), {
      query: { dark: isDark ? '1' : '0', locale: typeof currentLocale === 'function' ? currentLocale() : 'zh' },
    })).then(() => {
      win._dshLauncherLoad = null;
      if (win.isDestroyed()) {
        win._dshPendingMessages = [];
        return;
      }
      while (Array.isArray(win._dshPendingMessages) && win._dshPendingMessages.length && !win.isDestroyed()) {
        const queued = win._dshPendingMessages;
        win._dshPendingMessages = [];
        for (const item of queued) {
          if (win.isDestroyed()) break;
          win.webContents.send(item.channel, item.payload);
        }
      }
    }, (error) => {
      win._dshLauncherLoad = null;
      throw error;
    }));
  return ready.then(() => {
    if (win.isDestroyed()) return win;
    presentWindow(win, { activate });
    return win;
  });
}

/** Create or reuse the launcher window without showing it (cold start / IPC). */
function prepareLauncher() { return Promise.resolve(createLauncherWindow()); }

function sendToLauncher(channel, payload) {
  if (launcherWindow && launcherWindow.isDestroyed()) return;
  const win = getLauncherWindow();
  if (win && (!win.webContents || win.webContents.isDestroyed?.())) return;
  if (win && !win._dshLauncherLoad && isLauncherNavigationUrl(win.webContents.getURL())) {
    win.webContents.send(channel, payload); return;
  }
  const launcherFn = /** @type {any} */ (createLauncherWindow);
  const queued = win ? (win._dshPendingMessages ||= []) : (launcherFn._pending ||= []);
  if (channel === 'shell:show-tab' || channel === 'shell:update-progress'
    || channel === 'shell:desktop-ready' || channel === 'shell:desktop-failed'
    || channel === 'shell:desktop-stopped') {
    const existing = queued.findIndex((/** @type {any} */ item) => item.channel === channel);
    if (existing !== -1) queued.splice(existing, 1);
  }
  if (queued.length >= 32) queued.shift();
  queued.push({ channel, payload });
}

function closeLauncherWindow() {
  const win = getLauncherWindow();
  const launcherFn = /** @type {any} */ (createLauncherWindow);
  if (win) win.close();
  else if (launcherFn._pending) launcherFn._pending = null;
}

module.exports = {
  setRenderHintsSource, isLowPowerGpu: () => renderHints.lowPowerGpu, createMainWindow, getMainWindow, getHarnessView, getHarnessWebContents,
  getHarnessOrigin, onHarnessOriginChange, onMainWindowChange, onPowerRecovery, isHarnessNavigationUrl, hideHarnessView,
  dismissMainWindow, showBoot, showHarness, showMain, openHarnessSettings, openMarketplace, openHarnessSession,
  sendToBoot, createLauncherWindow, getLauncherWindow, showLauncher, prepareLauncher, sendToLauncher,
  closeLauncherWindow, setBootHarnessCovered, isBootLoaded, isHarnessLoaded, iconImage, dockIconImage, applyDevDockIcon, attachPrivilegedNavigationGuards,
};
