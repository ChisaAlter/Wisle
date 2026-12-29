'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { loadConfig } = require('./config');
const { currentTheme, officialShellBackground } = require('./chrome');
const { rendererFile } = require('./paths');
const { readFile } = require('./workspace-fs');
const { isPackagedRendererFileUrl } = require('./local-url');
const { normalizePreviewFileTarget } = require('./preview-file-target');
const { createRegisterIpc, unauthorizedError } = require('./ipc-register');
const { attachNativeContextMenu } = require('./native-context-menu');

const FILE_PREVIEW_STATE_CHANNEL = 'shell:file-preview-state';
const FILE_PREVIEW_UPDATE_CHANNEL = 'shell:file-preview-update';
const FILE_PREVIEW_OPEN_WORKBENCH_CHANNEL = 'shell:file-preview-open-in-workbench';
const MAX_PREVIEW_WINDOWS = 5;
const WATCH_DEBOUNCE_MS = 120;
const WATCH_RETRY_MS = 2_000;
const WATCH_RECONCILE_MS = 2_000;
const WATCH_POST_ARM_RECONCILE_MS = 250;
const IMAGE_EXTENSIONS = new Set(['.avif', '.bmp', '.gif', '.ico', '.jpeg', '.jpg', '.png', '.svg', '.webp']);
const VIDEO_EXTENSIONS = new Set(['.m4v', '.mov', '.mp4', '.ogv', '.webm']);
const AUDIO_EXTENSIONS = new Set(['.aac', '.flac', '.m4a', '.mp3', '.oga', '.ogg', '.wav']);
const HTML_EXTENSIONS = new Set(['.htm', '.html', '.xhtml']);

/** @param {string} relativePath */
function previewFileKind(relativePath) {
  const extension = path.extname(String(relativePath || '')).toLowerCase();
  if (IMAGE_EXTENSIONS.has(extension)) return 'image';
  if (VIDEO_EXTENSIONS.has(extension)) return 'video';
  if (AUDIO_EXTENSIONS.has(extension)) return 'audio';
  if (extension === '.pdf') return 'pdf';
  if (HTML_EXTENSIONS.has(extension)) return 'html';
  return 'text';
}

/** @param {string} relativePath */
function previewFileName(relativePath) {
  return path.basename(String(relativePath || '').replace(/\\/g, '/')) || 'File preview';
}

/**
 * @param {string} cwd
 * @param {string} relativePath
 * @param {string} platform
 */
function previewKey(cwd, relativePath, platform) {
  const normalizedRel = String(relativePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const normalizedCwd = String(cwd || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const raw = `${normalizedCwd}\0${normalizedRel}`;
  return platform === 'win32' ? raw.toLowerCase() : raw;
}

/** @param {Electron.BrowserWindowConstructorOptions} options */
function defaultCreateWindow(options) {
  const { BrowserWindow } = require('electron');
  return new BrowserWindow(options);
}

function defaultPreloadPath() {
  return path.join(__dirname, '..', 'preload', 'file-preview.js');
}

function defaultLocale() {
  return loadConfig().locale === 'en' ? 'en' : 'zh';
}

/**
 * Capture a synchronous stat fingerprint for a previewed file.
 * @param {string} filePath
 * @returns {string | null}
 */
function fileStampSync(filePath) {
  try {
    const stat = fs.statSync(filePath, { bigint: true });
    return stat.isFile() ? `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : null;
  } catch {
    return null;
  }
}

/**
 * Watch a single workspace file by observing its parent directory (so atomic
 * write+rename saves never drop the watch), modeled on `git-workspace-watch.js`.
 * @param {string} filePath
 * @param {() => void} onChange
 * @param {{
 *   debounceMs?: number,
 *   retryMs?: number,
 *   pollMs?: number,
 *   postArmReconcileMs?: number,
 *   initialStamp?: string | null,
 *   platform?: string,
 *   watchFn?: typeof fs.watch,
 * }} [options]
 * @returns {() => void}
 */
function watchPreviewFile(filePath, onChange, options = {}) {
  const debounceMs = options.debounceMs ?? WATCH_DEBOUNCE_MS;
  const retryMs = options.retryMs ?? WATCH_RETRY_MS;
  const pollMs = options.pollMs ?? WATCH_RECONCILE_MS;
  const postArmReconcileMs = options.postArmReconcileMs ?? WATCH_POST_ARM_RECONCILE_MS;
  const platform = options.platform ?? process.platform;
  const watchFn = options.watchFn ?? fs.watch;
  const dir = path.dirname(filePath);
  const targetName = path.basename(filePath);
  const caseInsensitive = platform === 'win32' || platform === 'darwin';
  const matchName = (/** @type {string | Buffer | null} */ filename) => {
    if (!filename) return true;
    const text = String(filename);
    return caseInsensitive
      ? text.toLowerCase() === targetName.toLowerCase()
      : text === targetName;
  };

  /** @type {import('node:fs').FSWatcher | null} */
  let watcher = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let retryTimer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let debounceTimer = null;
  /** @type {ReturnType<typeof setInterval> | null} */
  let pollTimer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let postArmTimer = null;
  let closed = false;
  let polling = false;
  /** @type {string | null} */
  let deliveredStamp = options.initialStamp !== undefined ? options.initialStamp : fileStampSync(filePath);

  const fileStampAsync = async () => {
    try {
      const stat = await fs.promises.stat(filePath, { bigint: true });
      return stat.isFile() ? `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : null;
    } catch {
      return null;
    }
  };

  const fire = () => {
    if (closed) return;
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(async () => {
      debounceTimer = null;
      if (closed) return;
      const stamp = await fileStampAsync();
      if (closed || stamp === deliveredStamp) return;
      deliveredStamp = stamp;
      onChange();
    }, debounceMs);
    if (typeof debounceTimer.unref === 'function') debounceTimer.unref();
  };

  const clearPostArmTimer = () => {
    if (postArmTimer !== null) {
      clearTimeout(postArmTimer);
      postArmTimer = null;
    }
  };

  const schedulePostArmReconcile = () => {
    clearPostArmTimer();
    if (closed || postArmReconcileMs <= 0) return;
    postArmTimer = setTimeout(() => {
      postArmTimer = null;
      if (closed || debounceTimer !== null) return;
      void (async () => {
        if (!closed && debounceTimer === null && await fileStampAsync() !== deliveredStamp) {
          fire();
        }
      })();
    }, postArmReconcileMs);
    if (typeof postArmTimer.unref === 'function') postArmTimer.unref();
  };

  const scheduleRetry = () => {
    if (closed || retryTimer !== null) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      arm();
    }, retryMs);
    if (typeof retryTimer.unref === 'function') retryTimer.unref();
  };

  function arm() {
    if (closed || watcher !== null) return;
    try {
      watcher = watchFn(dir, (_eventType, filename) => {
        if (!matchName(filename)) return;
        clearPostArmTimer();
        fire();
      });
      if (watcher && typeof watcher.unref === 'function') watcher.unref();
    } catch {
      scheduleRetry();
      return;
    }
    schedulePostArmReconcile();
    if (watcher && typeof watcher.on === 'function') {
      watcher.on('error', () => {
        clearPostArmTimer();
        try {
          if (watcher) watcher.close();
        } catch {
          // Handle already broken.
        }
        watcher = null;
        scheduleRetry();
      });
    }
  }

  arm();
  if (options.initialStamp !== undefined && fileStampSync(filePath) !== deliveredStamp) {
    fire();
  }
  if (pollMs > 0) {
    pollTimer = setInterval(() => {
      if (closed || polling) return;
      polling = true;
      void (async () => {
        try {
          if (!closed && debounceTimer === null && await fileStampAsync() !== deliveredStamp) {
            fire();
          }
        } finally {
          polling = false;
        }
      })();
    }, pollMs);
    if (typeof pollTimer.unref === 'function') pollTimer.unref();
  }

  return () => {
    closed = true;
    clearPostArmTimer();
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (watcher !== null) {
      try {
        watcher.close();
      } catch {
        // Handle already broken.
      }
      watcher = null;
    }
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  };
}

/**
 * Bounded pool of native, always-on-top floating viewers for workspace files
 * (capped at MAX_PREVIEW_WINDOWS concurrent windows). Each text preview window
 * gets a debounced file watcher that pushes updated snapshots over IPC; all
 * file authority remains in main.
 * @param {Record<string, any>} [options]
 */
function createFilePreviewWindowController(options = {}) {
  const ipcMain = options.ipcMain;
  const workspacePreview = options.workspacePreview;
  const readWorkspaceFile = options.readFile ?? readFile;
  const authority = options.authority;
  const createWindow = options.createWindow ?? defaultCreateWindow;
  const getTheme = options.getTheme ?? currentTheme;
  const getLocale = options.getLocale ?? defaultLocale;
  const preloadPath = options.preloadPath ?? defaultPreloadPath();
  const htmlPath = options.htmlPath ?? rendererFile('file-preview.html');
  const platform = options.platform ?? process.platform;
  const maxWindows = Math.max(1, Number.isInteger(options.maxWindows) ? options.maxWindows : MAX_PREVIEW_WINDOWS);
  const watchDebounceMs = options.watchDebounceMs ?? WATCH_DEBOUNCE_MS;
  const watchPollMs = options.watchPollMs ?? WATCH_RECONCILE_MS;
  const watchPostArmReconcileMs = options.watchPostArmReconcileMs ?? WATCH_POST_ARM_RECONCILE_MS;
  const watchRetryMs = options.watchRetryMs ?? WATCH_RETRY_MS;
  const watchFn = options.watchFn;
  const onOpenInWorkbench = typeof options.onOpenInWorkbench === 'function' ? options.onOpenInWorkbench : null;
  const isAllowedWindowUrl = (/** @type {unknown} */ rawUrl) => isPackagedRendererFileUrl(
    rawUrl,
    path.basename(htmlPath),
    /** @type {any} */ (options).htmlPath ? { resolvePath: () => htmlPath } : undefined,
  );

  /** @type {Map<string, { key: string, cwd: string, relativePath: string, win: any, state: any, stopWatch: (() => void) | null, refreshing: boolean }>} */
  const entries = new Map();
  /** @type {Map<string, number>} */
  const keySequences = new Map();
  let closeEpoch = 0;

  if (!ipcMain || typeof ipcMain.handle !== 'function') {
    throw new TypeError('file preview requires ipcMain');
  }
  if (!workspacePreview || typeof workspacePreview.fileUrl !== 'function') {
    throw new TypeError('file preview requires a workspace preview controller');
  }

  /** @param {any} event */
  function findEntryForEvent(event) {
    const sender = event?.sender;
    const frame = event?.senderFrame;
    if (
      !sender
      || frame !== sender.mainFrame
      || !isAllowedWindowUrl(frame?.url)
      || (typeof sender.isDestroyed === 'function' && sender.isDestroyed())
    ) {
      throw unauthorizedError();
    }
    for (const entry of entries.values()) {
      if (entry.win && !entry.win.isDestroyed() && entry.win.webContents === sender) {
        return entry;
      }
    }
    throw unauthorizedError();
  }

  const register = createRegisterIpc(ipcMain);
  register({
    channel: FILE_PREVIEW_STATE_CHANNEL,
    authorize: (/** @type {any} */ event) => {
      findEntryForEvent(event);
    },
    handler: (/** @type {any} */ event) => findEntryForEvent(event).state,
  });

  register({
    channel: FILE_PREVIEW_OPEN_WORKBENCH_CHANNEL,
    authorize: (/** @type {any} */ event) => {
      findEntryForEvent(event);
    },
    handler: async (/** @type {any} */ event) => {
      const entry = findEntryForEvent(event);
      const sent = onOpenInWorkbench ? await onOpenInWorkbench({
        cwd: entry.cwd,
        relativePath: entry.relativePath,
      }) : false;
      if (sent === false) {
        const message = getLocale() === 'en'
          ? 'Main window is unavailable. Reopen the window and try again.'
          : '主窗口不可用，请重新打开主窗口后重试。';
        return { ok: false, message };
      }
      return { ok: true };
    },
  });

  /** @param {any} entry */
  function stopEntryWatcher(entry) {
    if (entry && typeof entry.stopWatch === 'function') {
      const stop = entry.stopWatch;
      entry.stopWatch = null;
      stop();
    }
  }

  /** @param {string} key */
  function disposeEntry(key, closeWindow = false) {
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    stopEntryWatcher(entry);
    if (closeWindow && entry.win && !entry.win.isDestroyed() && typeof entry.win.close === 'function') {
      entry.win.close();
    }
  }

  /** @param {string} incomingKey */
  function evictIfAtCapacity(incomingKey) {
    if (entries.has(incomingKey)) return;
    while (entries.size >= maxWindows) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      disposeEntry(oldestKey, true);
    }
  }

  /**
   * @param {string} cwd
   * @param {string} relativePath
   */
  function resolveWatchTarget(cwd, relativePath) {
    if (authority && typeof authority.resolveInside === 'function') {
      return authority.resolveInside(cwd, relativePath);
    }
    if (typeof cwd === 'string' && typeof relativePath === 'string' && path.isAbsolute(cwd)) {
      return path.resolve(cwd, relativePath);
    }
    return null;
  }

  /**
   * @param {string} cwd
   * @param {string} relativePath
   * @param {boolean} en
   */
  async function readTextPayload(cwd, relativePath, en) {
    let kind = 'text';
    let text = null;
    let truncated = false;
    let message = null;
    const result = await readWorkspaceFile(cwd, relativePath);
    if (!result?.ok) {
      message = result?.message || (en ? 'Couldn’t read the file. Check that it exists and try again.' : '无法读取该文件，请检查文件是否存在后重试。');
    } else if (result.binary === true) {
      kind = 'unsupported';
      message = en ? 'This binary file cannot be previewed.' : '二进制文件无法预览。';
    } else {
      text = typeof result.text === 'string' ? result.text : '';
      truncated = result.truncated === true;
    }
    return { kind, text, truncated, message };
  }

  /** @param {any} entry @param {string | null} [initialStamp] */
  function attachWatcher(entry, initialStamp) {
    stopEntryWatcher(entry);
    if (entry.state?.kind !== 'text') return;
    const filePath = resolveWatchTarget(entry.cwd, entry.relativePath);
    if (!filePath) return;
    entry.stopWatch = watchPreviewFile(
      filePath,
      () => {
        if (entries.get(entry.key) !== entry || entry.win.isDestroyed() || entry.refreshing) return;
        entry.refreshing = true;
        void (async () => {
          try {
            const en = getLocale() === 'en';
            const payload = await readTextPayload(entry.cwd, entry.relativePath, en);
            if (entries.get(entry.key) !== entry || entry.win.isDestroyed()) return;
            const prev = entry.state;
            if (
              prev
              && prev.kind === payload.kind
              && prev.text === payload.text
              && prev.truncated === payload.truncated
              && prev.message === payload.message
            ) {
              return;
            }
            const theme = getTheme();
            entry.state = {
              ...prev,
              ...payload,
              locale: getLocale(),
              scheme: theme?.scheme === 'dark' ? 'dark' : 'light',
            };
            if (payload.kind !== 'text') stopEntryWatcher(entry);
            const contents = entry.win.webContents;
            if (contents && typeof contents.send === 'function'
              && !(typeof contents.isDestroyed === 'function' && contents.isDestroyed())) {
              contents.send('shell:file-preview-update', entry.state);
            }
          } finally {
            entry.refreshing = false;
          }
        })();
      },
      {
        debounceMs: watchDebounceMs,
        retryMs: watchRetryMs,
        pollMs: watchPollMs,
        postArmReconcileMs: watchPostArmReconcileMs,
        initialStamp,
        platform,
        watchFn,
      },
    );
  }

  /**
   * @param {any} win
   * @param {string} key
   */
  function configureWindow(win, key) {
    if (typeof win.setMenuBarVisibility === 'function') win.setMenuBarVisibility(false);
    if (typeof win.setAlwaysOnTop === 'function') {
      win.setAlwaysOnTop(true, platform === 'darwin' ? 'floating' : 'normal');
    }
    if (platform === 'darwin' && typeof win.setVisibleOnAllWorkspaces === 'function') {
      win.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
    }
    const contents = win.webContents;
    if (contents && typeof contents.setWindowOpenHandler === 'function') {
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    }
    if (contents && typeof contents.on === 'function') {
      const guardNavigation = (/** @type {any} */ event, /** @type {unknown} */ nextUrl) => {
        if (!isAllowedWindowUrl(nextUrl)) event.preventDefault();
      };
      contents.on('will-navigate', guardNavigation);
      contents.on('will-redirect', guardNavigation);
      contents.on('will-frame-navigate', (/** @type {any} */ event) => {
        if (event?.isMainFrame !== false && !isAllowedWindowUrl(event?.url)) {
          event.preventDefault();
        }
      });
      attachNativeContextMenu(contents, { window: win, getLocale, platform });
    }
    if (typeof win.once === 'function') {
      win.once('closed', () => {
        const current = entries.get(key);
        if (current && current.win === win) {
          disposeEntry(key, false);
        }
      });
    }
  }

  /**
   * @param {string} key
   * @param {any} theme
   */
  function ensureWindow(key, theme) {
    const existing = entries.get(key);
    if (existing && existing.win && !existing.win.isDestroyed()) {
      // Refresh LRU ordering.
      entries.delete(key);
      entries.set(key, existing);
      return existing.win;
    }
    evictIfAtCapacity(key);
    const win = createWindow({
      width: 720,
      height: 520,
      minWidth: 320,
      minHeight: 220,
      title: 'File preview',
      show: false,
      alwaysOnTop: true,
      autoHideMenuBar: true,
      fullscreenable: false,
      maximizable: false,
      minimizable: false,
      resizable: true,
      skipTaskbar: true,
      backgroundColor: officialShellBackground(theme),
      ...(platform === 'darwin' ? { type: 'panel' } : {}),
      webPreferences: {
        preload: preloadPath,
        backgroundThrottling: true,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    configureWindow(win, key);
    return win;
  }

  async function open(input = {}) {
    const epoch = closeEpoch;
    const en = getLocale() === 'en';
    const target = normalizePreviewFileTarget(input, authority);
    if (!target.ok) return target;
    const { cwd, relativePath } = target;
    const key = previewKey(cwd, relativePath, platform);
    const sequence = (keySequences.get(key) ?? 0) + 1;
    keySequences.set(key, sequence);
    const isStale = () => epoch !== closeEpoch || keySequences.get(key) !== sequence;

    const opened = await workspacePreview.fileUrl(target);
    if (isStale()) return { ok: false, message: en ? 'The preview was refreshed. View the latest content.' : '预览已刷新，请查看最新内容。' };
    if (!opened?.ok || typeof opened.url !== 'string') return opened;

    let kind = previewFileKind(relativePath);
    let text = null;
    let truncated = false;
    let message = null;
    /** @type {string | null | undefined} */
    let initialStamp;
    if (kind === 'text') {
      const watchTarget = resolveWatchTarget(cwd, relativePath);
      if (watchTarget) initialStamp = fileStampSync(watchTarget);
      const payload = await readTextPayload(cwd, relativePath, en);
      if (isStale()) return { ok: false, message: en ? 'The preview was refreshed. View the latest content.' : '预览已刷新，请查看最新内容。' };
      kind = payload.kind;
      text = payload.text;
      truncated = payload.truncated;
      message = payload.message;
    }

    const theme = getTheme();
    const name = previewFileName(relativePath);
    const state = {
      kind,
      name,
      relativePath,
      url: opened.url,
      text,
      truncated,
      message,
      locale: getLocale(),
      scheme: theme?.scheme === 'dark' ? 'dark' : 'light',
    };
    const existing = entries.get(key);
    const win = ensureWindow(key, theme);
    const entry = existing && existing.win === win
      ? Object.assign(existing, { cwd, relativePath, state })
      : { key, cwd, relativePath, win, state, stopWatch: null, refreshing: false };
    entries.delete(key);
    entries.set(key, entry);

    if (typeof win.setTitle === 'function') {
      win.setTitle(`${state.locale === 'en' ? 'Preview' : '预览'} · ${name}`);
    }
    if (typeof win.setBackgroundColor === 'function') {
      win.setBackgroundColor(officialShellBackground(theme));
    }
    await Promise.resolve(win.loadFile(htmlPath));
    if (isStale() || win.isDestroyed()) {
      return { ok: false, message: 'The preview was refreshed. View the latest content.' };
    }
    attachWatcher(entry, initialStamp);
    if (typeof win.showInactive === 'function') win.showInactive();
    else if (typeof win.show === 'function') win.show();
    return { ok: true };
  }

  async function close() {
    closeEpoch += 1;
    const keys = [...entries.keys()];
    for (const key of keys) {
      disposeEntry(key, true);
    }
    keySequences.clear();
  }

  return { open, close, size: () => entries.size };
}

module.exports = {
  FILE_PREVIEW_STATE_CHANNEL,
  previewFileKind,
  createFilePreviewWindowController,
};
