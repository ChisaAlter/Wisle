'use strict';
const {
  previewGuestWebPreferences,
  previewPartitionForScope,
  previewSessionForPartition,
  listPreviewSessions,
  clearPreviewCookies,
  clearPreviewCache,
  PREVIEW_COOKIE_STORAGES,
  applyPreviewColorScheme,
  createPreviewSessionRecord,
  captureAnnotationScreenshot,
  sendAnnotationCaptured,
  createPreviewLifecycleManager,
} = require('./preview-session');
const path = require('node:path');
const {
  PREVIEW_PIP_FRAME_CHANNEL,
  PICTURE_IN_PICTURE_INITIAL_WIDTH,
  PICTURE_IN_PICTURE_INITIAL_HEIGHT,
  PICTURE_IN_PICTURE_MIN_WIDTH,
  PICTURE_IN_PICTURE_MIN_HEIGHT,
  PICTURE_IN_PICTURE_ASPECT_RATIO_EPSILON,
  PREVIEW_PIP_FRAME_INTERVAL_MS,
  PREVIEW_PIP_JPEG_QUALITY,
  buildPreviewPictureInPictureDataUrl,
  fitPictureInPictureContentSize,
} = require('./preview-pip-protocol');
const {
  START_PICK_CHANNEL,
  CANCEL_PICK_CHANNEL,
  ELEMENT_PICKED_CHANNEL,
  ANNOTATION_CAPTURED_CHANNEL,
  ANNOTATION_THEME_CHANNEL,
} = require('./preview-guest-protocol');
const { randomUUID } = require('node:crypto');
const { DEFAULT_ZOOM_FACTOR, ZOOM_EPSILON, nextZoomLevel } = require('./preview-zoom');
const {
  DEFAULT_ANNOTATION_THEME,
  isPreviewAnnotationPayload,
  normalizeCaptureRect,
} = require('./preview-pick-helpers');
const fs = require('node:fs/promises');
const { atomicWriteFile } = require('../shared/fs-safe');
const { unknownPreviewId, failClosed, toBuffer, ensureDebugger, pipPreloadPath, pipWindowTitle, defaultAttach, liveWebContents, sessionState, isPreviewRefreshShortcut, resolvePreviewLoadUrl, rejectRemote, previewScope, guardView, applyZoom, readZoomFactor, safeLoadPreviewUrl, artifactSiteSlug, MAX_RECORDING_BYTES, resolvePreviewArtifactPath } = require('./preview-common');

/**
 * In-process preview table. Tests inject `attach`; production uses BrowserView
 * on an isolated partition so the user API key never rides the guest session.
 * @param {{ attach?: Function, onState?: (state: object) => void, onRecordingFrame?: (frame: object) => void, sessionCache?: { listSessions?: Function, clearCookies?: Function, clearCache?: Function }, createPipWindow?: Function, userDataPath?: string, showItemInFolder?: Function, clipboard?: { writeImage?: Function }, nativeImage?: { createFromPath?: Function }, blockedOrigins?: string[], getHarnessOrigin?: () => string, maxActive?: number, lowPowerGpu?: boolean, hibernateAfterMs?: number, now?: () => number }} [options]
 */
function createPreviewController(options = {}) {
  const attach = options.attach ?? defaultAttach;
  const onState = typeof options.onState === 'function' ? options.onState : null;
  const onRecordingFrame = typeof options.onRecordingFrame === 'function' ? options.onRecordingFrame : null;
  const createPipWindow = typeof options.createPipWindow === 'function'
    ? options.createPipWindow
    : (windowOptions) => new (require('electron').BrowserWindow)(windowOptions);
  const sessionCache = options.sessionCache ?? {
    listSessions: listPreviewSessions,
    clearCookies: clearPreviewCookies,
    clearCache: clearPreviewCache,
  };
  const injectedUserDataPath = typeof options.userDataPath === 'string' ? options.userDataPath : null;
  const urlPolicyOptions = (options.blockedOrigins || options.getHarnessOrigin)
    ? { blockedOrigins: options.blockedOrigins, getHarnessOrigin: options.getHarnessOrigin }
    : undefined;
  const showItemInFolder = typeof options.showItemInFolder === 'function' ? options.showItemInFolder : null;
  const clipboard = options.clipboard ?? null;
  const nativeImage = options.nativeImage ?? null;
  const sessions = new Map();
  const pickSessions = new Map();
  /** @type {null | { window: object, previewId: string, lastAspectRatio: number | undefined }} */
  let pipSession = null;
  /** @type {Map<string, { timer: ReturnType<typeof setInterval> | null, consumers: Set<string> }>} */
  const frameCaptureSessions = new Map();
  const frameCapturesInFlight = new Map();

  function resolveUserDataPath() {
    if (injectedUserDataPath) return injectedUserDataPath;
    try {
      return require('electron').app.getPath('userData');
    } catch {
      return null;
    }
  }

  function liveState(session) {
    return {
      ...sessionState(session),
      pictureInPicture: pipSession !== null && pipSession.previewId === session.id,
    };
  }

  function publishState(session) {
    if (!onState) return;
    onState(liveState(session));
  }

  function releasePictureInPicture(closeWindow) {
    const current = pipSession;
    if (!current) return;
    pipSession = null;
    stopFrameCapture(current.previewId, 'picture-in-picture');
    if (closeWindow && current.window && typeof current.window.isDestroyed === 'function' && !current.window.isDestroyed()) {
      current.window.close();
    }
    const session = sessions.get(current.previewId);
    if (session) publishState(session);
  }

  /** @param {string} previewId @param {any} current */
  function clearFrameCaptureSession(previewId, current) {
    if (current.timer) clearInterval(current.timer);
    frameCaptureSessions.delete(previewId);
    const session = sessions.get(previewId);
    if (session) {
      lifecycle.syncThrottling(session);
      lifecycle.scheduleSweep();
    }
  }

  function stopFrameCapture(previewId, consumer) {
    const current = frameCaptureSessions.get(previewId);
    if (!current || !current.consumers.has(consumer)) return;
    current.consumers.delete(consumer);
    if (current.consumers.size === 0) clearFrameCaptureSession(previewId, current);
  }

  /** @param {string} previewId */
  function stopAllFrameCapture(previewId) {
    const current = frameCaptureSessions.get(previewId);
    if (current) clearFrameCaptureSession(previewId, current);
  }

  async function startFrameCapture(previewId, consumer) {
    let current = frameCaptureSessions.get(previewId);
    if (current) {
      current.consumers.add(consumer);
      const session = sessions.get(previewId);
      if (session) lifecycle.syncThrottling(session);
      return;
    }
    current = { timer: null, consumers: new Set([consumer]) };
    frameCaptureSessions.set(previewId, current);
    const session = sessions.get(previewId);
    if (session) lifecycle.syncThrottling(session);
    const prior = frameCapturesInFlight.get(previewId);
    if (prior) await prior.catch(() => { /* The previous frame consumer owns its failure; serialize the next capture after it settles. */ });
    if (frameCaptureSessions.get(previewId) !== current) return;
    await capturePreviewFrame(previewId);
    if (frameCaptureSessions.get(previewId) !== current) return;
    const timer = setInterval(() => {
      void capturePreviewFrame(previewId);
    }, PREVIEW_PIP_FRAME_INTERVAL_MS);
    if (typeof timer.unref === 'function') timer.unref();
    current.timer = timer;
  }

  async function capturePreviewFrame(previewId) {
    const capture = frameCaptureSessions.get(previewId);
    if (!capture || capture.consumers.size === 0 || frameCapturesInFlight.has(previewId)) return;
    const pending = publishCapturedPreviewFrame(previewId, capture);
    frameCapturesInFlight.set(previewId, pending);
    try {
      await pending;
    } finally {
      if (frameCapturesInFlight.get(previewId) === pending) frameCapturesInFlight.delete(previewId);
    }
  }

  async function publishCapturedPreviewFrame(previewId, capture) {
    const wc = liveWebContents(sessions.get(previewId));
    if (!wc || typeof wc.capturePage !== 'function') return;
    let image;
    try {
      image = await Promise.resolve(wc.capturePage());
    } catch {
      // Chromium can throw while a hidden guest warms its first frame.
      return;
    }
    if (frameCaptureSessions.get(previewId) !== capture) return;
    const size = typeof image.getSize === 'function' ? image.getSize() : { width: 0, height: 0 };
    if (
      !Number.isFinite(size.width)
      || !Number.isFinite(size.height)
      || size.width <= 0
      || size.height <= 0
    ) {
      return;
    }
    if (typeof image.toJPEG !== 'function') return;
    const jpeg = image.toJPEG(PREVIEW_PIP_JPEG_QUALITY);
    const data = Buffer.isBuffer(jpeg) ? jpeg.toString('base64') : Buffer.from(jpeg).toString('base64');
    const frame = {
      id: previewId,
      data,
      width: size.width,
      height: size.height,
    };
    if (capture.consumers.has('picture-in-picture')) {
      const current = pipSession;
      if (current && current.previewId === previewId && current.window
        && (typeof current.window.isDestroyed !== 'function' || !current.window.isDestroyed())) {
        const aspectRatio = size.width / size.height;
        try {
          if (
            current.lastAspectRatio === undefined
            || Math.abs(current.lastAspectRatio - aspectRatio) > PICTURE_IN_PICTURE_ASPECT_RATIO_EPSILON
          ) {
            const contentSize = typeof current.window.getContentSize === 'function'
              ? current.window.getContentSize()
              : [PICTURE_IN_PICTURE_INITIAL_WIDTH, PICTURE_IN_PICTURE_INITIAL_HEIGHT];
            const fitted = fitPictureInPictureContentSize(contentSize, aspectRatio);
            current.window.setAspectRatio(0);
            current.window.setContentSize(fitted[0], fitted[1], false);
            current.window.setAspectRatio(aspectRatio);
            current.lastAspectRatio = aspectRatio;
          }
          current.window.webContents.send(PREVIEW_PIP_FRAME_CHANNEL, frame);
        } catch {
          // Frame delivery failed; the interval retries.
        }
      }
    }
    if (capture.consumers.has('recording') && onRecordingFrame) {
      try {
        onRecordingFrame(frame);
      } catch {
        // Harness listener failed; the interval retries.
      }
    }
  }

  function requireSession(id) {
    const session = sessions.get(id);
    if (!session) {
      throw new Error(`unknown preview id: ${id}`);
    }
    return session;
  }

  function bindGuest(session, view = session.view) {
    session._unbindGuest?.();
    session._unbindGuest = null;
    const contents = view?.webContents;
    if (!contents) return () => {};
    let unbound = false;
    const isCurrent = () => !unbound && sessions.get(session.id) === session && session.view === view && !contents.isDestroyed?.();
    const emit = () => {
      if (!isCurrent()) return;
      const state = liveState(session);
      session.url = state.url;
      if (onState) onState(state);
    };
    /** @type {Array<[string, (...args: any[]) => void]>} */
    const listeners = [
      ['did-navigate', emit],
      ['did-navigate-in-page', emit],
      ['did-start-loading', () => { if (!isCurrent()) return; session.loading = true; session.unreachable = false; emit(); }],
      ['did-stop-loading', () => { if (!isCurrent()) return; session.loading = false; emit(); }],
      ['did-fail-load', (_event, code, _description, _failedUrl, isMainFrame) => {
        if (!isCurrent() || code === -3 || isMainFrame === false) return;
        session.unreachable = true;
        emit();
      }],
      ['page-title-updated', (_event, title) => { if (!isCurrent()) return; session.title = typeof title === 'string' ? title : ''; emit(); }],
      ['before-input-event', (event, input) => {
        if (!isCurrent() || !isPreviewRefreshShortcut(input)) return;
        event.preventDefault();
        if (typeof contents.reload === 'function') contents.reload();
      }],
    ];
    for (const [ev, fn] of listeners) contents.on(ev, fn);
    const unbind = () => {
      if (unbound) return;
      unbound = true;
      const detach = typeof contents.off === 'function' ? contents.off.bind(contents) : contents.removeListener?.bind(contents);
      if (detach) for (const [ev, fn] of listeners) detach(ev, fn);
    };
    session._unbindGuest = unbind;
    return unbind;
  }

  const lifecycle = createPreviewLifecycleManager({
    sessions, attach, guardView, bindGuest, urlPolicyOptions, ensureDebugger, readZoomFactor, sessionState,
    isProtected: (id) => frameCaptureSessions.has(id) || pickSessions.has(id) || (pipSession !== null && pipSession.previewId === id),
    maxActive: options.maxActive, lowPowerGpu: options.lowPowerGpu, hibernateAfterMs: options.hibernateAfterMs, now: options.now,
  });

  /** @param {any} s */
  const needsWake = (s) => s.hibernated || !s.view || lifecycle.isWaking(s.id);
  /** @param {any} s */
  const isLiveSession = (s) => Boolean(s && sessions.get(s.id) === s && s.view);

  /**
   * Run `fn(session)` synchronously when already live (avoiding an extra
   * microtask hop before a concurrent close/closeAll), or wake first and
   * re-check liveness in the same continuation right before invoking `fn`.
   * @param {any} id
   * @param {{ wakeOpts?: any, throwOnMissing?: boolean }} opts
   * @param {(session: any) => any} fn
   */
  function runWithLiveSession(id, { wakeOpts, throwOnMissing = false }, fn) {
    const session = sessions.get(id);
    if (!session) return throwOnMissing ? Promise.reject(new Error(`unknown preview id: ${id}`)) : Promise.resolve(unknownPreviewId());
    if (!needsWake(session)) {
      lifecycle.touch(session);
      try { return Promise.resolve(fn(session)); } catch (error) { return Promise.reject(error); }
    }
    return lifecycle.ensureAwake(session, wakeOpts).then((awake) => {
      if (!awake || !isLiveSession(session)) {
        if (throwOnMissing) throw new Error(`unknown preview id: ${id}`);
        return unknownPreviewId();
      }
      return fn(awake);
    });
  }

  return {
    /** @param {{ url?: string, scope?: string, bounds?: any }} [input] */
    async open(input = {}) {
      const loadUrl = resolvePreviewLoadUrl(input.url, urlPolicyOptions);
      if (!loadUrl) return rejectRemote();
      const id = randomUUID();
      const partition = previewPartitionForScope(previewScope(input.scope));
      const view = attach({ id, url: loadUrl, bounds: input.bounds, partition, extraHeaders: null });
      guardView(view, urlPolicyOptions);
      const session = createPreviewSessionRecord({
        id, url: loadUrl, partition, bounds: input.bounds, view,
        now: (options.now || Date.now)(), zoomFactor: DEFAULT_ZOOM_FACTOR, annotationTheme: { ...DEFAULT_ANNOTATION_THEME },
      });
      sessions.set(id, session);
      bindGuest(session);
      lifecycle.syncThrottling(session);
      void safeLoadPreviewUrl(view.webContents, loadUrl);
      void lifecycle.sweep();
      return { ok: true, id, url: loadUrl };
    },

    async navigate(id, url) {
      const loadUrl = resolvePreviewLoadUrl(url, urlPolicyOptions);
      if (!loadUrl) return rejectRemote();
      const session = requireSession(id);
      if (needsWake(session)) {
        const live = await lifecycle.ensureAwake(session, { reloadUrl: loadUrl });
        if (!live || !isLiveSession(session)) {
          throw new Error(`unknown preview id: ${id}`);
        }
      } else {
        lifecycle.touch(session);
        void safeLoadPreviewUrl(session.view.webContents, loadUrl);
        session.url = loadUrl;
      }
      return { ok: true, id, url: loadUrl };
    },

    async resize(id, bounds) {
      const session = sessions.get(id);
      if (!session || !bounds) return;
      session.bounds = bounds;
      if (session.view) session.view.setBounds(bounds);
    },

    async hide(id) {
      const session = sessions.get(id);
      if (!session) return;
      session.hidden = true;
      if (typeof session.hiddenAt !== 'number') session.hiddenAt = (options.now || Date.now)();
      if (session.view) {
        session.view.setVisible(false);
        lifecycle.syncThrottling(session);
      }
      void lifecycle.sweep();
    },

    async show(id, bounds) {
      const session = requireSession(id);
      if (needsWake(session)) {
        const live = await lifecycle.ensureAwake(session, { show: true, bounds });
        if (!live || sessions.get(id) !== session) return;
      } else {
        lifecycle.activateLiveView(session, { show: true, bounds });
      }
      lifecycle.scheduleSweep();
    },

    back(id) {
      return runWithLiveSession(id, { throwOnMissing: true }, (session) => {
        const contents = session.view.webContents;
        if (typeof contents.canGoBack === 'function' && contents.canGoBack() && typeof contents.goBack === 'function') contents.goBack();
        return lifecycle.safeState(session);
      });
    },

    forward(id) {
      return runWithLiveSession(id, { throwOnMissing: true }, (session) => {
        const contents = session.view.webContents;
        if (typeof contents.canGoForward === 'function' && contents.canGoForward() && typeof contents.goForward === 'function') contents.goForward();
        return lifecycle.safeState(session);
      });
    },

    reload(id) {
      const wasHibernated = Boolean(sessions.get(id)?.hibernated);
      return runWithLiveSession(id, { throwOnMissing: true }, (session) => {
        if (!wasHibernated && typeof session.view.webContents.reload === 'function') session.view.webContents.reload();
        return lifecycle.safeState(session);
      });
    },

    hardReload(id) {
      return runWithLiveSession(id, { throwOnMissing: true }, (session) => {
        if (typeof session.view.webContents.reloadIgnoringCache === 'function') session.view.webContents.reloadIgnoringCache();
        return lifecycle.safeState(session);
      });
    },

    async stop(id) {
      const session = requireSession(id);
      if (session.hibernated || !session.view) return lifecycle.safeState(session);
      if (typeof session.view.webContents.stop === 'function') session.view.webContents.stop();
      return lifecycle.safeState(session);
    },

    zoomIn(id) {
      return runWithLiveSession(id, { throwOnMissing: true }, (session) => applyZoom(session, nextZoomLevel(readZoomFactor(session), 'in')));
    },

    zoomOut(id) {
      return runWithLiveSession(id, { throwOnMissing: true }, (session) => applyZoom(session, nextZoomLevel(readZoomFactor(session), 'out')));
    },

    resetZoom(id) {
      return runWithLiveSession(id, { throwOnMissing: true }, (session) => applyZoom(session, DEFAULT_ZOOM_FACTOR));
    },

    setColorScheme(id, scheme) {
      if (scheme !== 'light' && scheme !== 'dark' && scheme !== 'system') {
        return Promise.resolve({ ok: false, message: 'Couldn’t set the color scheme. Try again.' });
      }
      return runWithLiveSession(id, { throwOnMissing: true }, async (session) => {
        session.colorScheme = scheme;
        await applyPreviewColorScheme(session.view.webContents, ensureDebugger, scheme);
        return lifecycle.safeState(session);
      });
    },

    async clearCookies() {
      if (typeof sessionCache.clearCookies === 'function') {
        await sessionCache.clearCookies();
      } else {
        const list = typeof sessionCache.listSessions === 'function' ? sessionCache.listSessions() : [];
        await Promise.all(list.map((ses) => (
          typeof ses.clearStorageData === 'function'
            ? ses.clearStorageData({ storages: [...PREVIEW_COOKIE_STORAGES] })
            : undefined
        )));
      }
      return { ok: true };
    },

    async clearCache() {
      if (typeof sessionCache.clearCache === 'function') {
        await sessionCache.clearCache();
      } else {
        const list = typeof sessionCache.listSessions === 'function' ? sessionCache.listSessions() : [];
        await Promise.all(list.map((ses) => (
          typeof ses.clearCache === 'function' ? ses.clearCache() : undefined
        )));
      }
      return { ok: true };
    },

    captureScreenshot(id) {
      return runWithLiveSession(id, { wakeOpts: { waitForLoad: true } }, async (session) => {
        const contents = session.view.webContents;
        try {
          if (typeof contents.capturePage !== 'function') {
            return { ok: false, message: 'Couldn’t capture the page. Try again later.' };
          }
          const image = await Promise.resolve(contents.capturePage());
          const png = image && typeof image.toPNG === 'function' ? image.toPNG() : null;
          if (!png) return { ok: false, message: 'Couldn’t capture the screenshot. Try again.' };
          const bytes = toBuffer(png);
          if (bytes.length === 0) return { ok: false, message: 'The screenshot is empty. Try again.' };
          const userData = resolveUserDataPath();
          if (!userData) return { ok: false, message: 'User data folder is unavailable. Restart the app and try again.' };
          const rawUrl = typeof contents.getURL === 'function' ? contents.getURL() : session.url;
          const slug = artifactSiteSlug(typeof rawUrl === 'string' ? rawUrl : '');
          const fileId = `browser-screenshot-${slug}-${Date.now().toString(36)}`;
          const directory = path.join(userData, 'preview-recordings');
          const artifactPath = path.join(directory, `${fileId}.png`);
          await fs.mkdir(directory, { recursive: true });
          await atomicWriteFile(artifactPath, bytes);
          return {
            ok: true,
            path: artifactPath,
            mimeType: 'image/png',
            sizeBytes: bytes.length,
            pngBase64: bytes.toString('base64'),
          };
        } catch (error) {
          return failClosed(error);
        }
      });
    },

    async setAnnotationTheme(id, theme) {
      const session = sessions.get(id);
      if (!session) return unknownPreviewId();
      session.annotationTheme = { ...DEFAULT_ANNOTATION_THEME, ...theme };
      const wc = session.view?.webContents;
      if (wc && typeof wc.send === 'function' && (typeof wc.isDestroyed !== 'function' || !wc.isDestroyed())) {
        wc.send(ANNOTATION_THEME_CHANNEL, theme);
      }
      return { ok: true };
    },

    async cancelPickElement(id) {
      const pending = pickSessions.get(id);
      if (pending) pending.cancel();
      const session = sessions.get(id);
      if (session?.view) {
        const wc = session.view.webContents;
        if (wc && typeof wc.send === 'function' && (typeof wc.isDestroyed !== 'function' || !wc.isDestroyed())) {
          wc.send(CANCEL_PICK_CHANNEL);
        }
        lifecycle.syncThrottling(session);
        lifecycle.scheduleSweep();
      }
      return { ok: true };
    },

    pickElement(id) {
      return runWithLiveSession(id, { wakeOpts: { waitForLoad: true } }, (session) => {
        const previous = pickSessions.get(id);
        if (previous) previous.cancel();
        const wc = session.view.webContents;
        return new Promise((resolve) => {
          let settled = false;
          const finish = (result) => {
            if (settled) return;
            settled = true;
            pickSessions.delete(id);
            cleanup();
            lifecycle.syncThrottling(session);
            lifecycle.scheduleSweep();
            resolve(result);
          };
          const onMessage = (_event, payload, crop) => {
            if (!isPreviewAnnotationPayload(payload)) {
              finish({ ok: false, message: 'cancelled' });
              return;
            }
            const cropRect = normalizeCaptureRect(crop);
            Promise.resolve(captureAnnotationScreenshot(wc, cropRect)).then((screenshot) => {
              sendAnnotationCaptured(wc, ANNOTATION_CAPTURED_CHANNEL);
              const annotation = screenshot ? { ...payload, screenshot } : payload;
              finish({
                ok: true,
                annotation,
                screenshot: screenshot || undefined,
              });
            }, () => {
              sendAnnotationCaptured(wc, ANNOTATION_CAPTURED_CHANNEL);
              finish({ ok: true, annotation: payload });
            });
          };
          const onDestroyed = () => finish({ ok: false, message: 'cancelled' });
          const onNavigated = (_event, _url, _isInPlace, isMainFrame) => {
            if (isMainFrame) finish({ ok: false, message: 'cancelled' });
          };
          const cleanup = () => {
            if (wc.ipc && typeof wc.ipc.removeListener === 'function') {
              wc.ipc.removeListener(ELEMENT_PICKED_CHANNEL, onMessage);
            }
            if (typeof wc.off === 'function') {
              wc.off('destroyed', onDestroyed);
              wc.off('did-start-navigation', onNavigated);
            }
          };
          pickSessions.set(id, {
            cancel() {
              finish({ ok: false, message: 'cancelled' });
            },
          });
          lifecycle.syncThrottling(session);
          if (wc.ipc && typeof wc.ipc.on === 'function') wc.ipc.on(ELEMENT_PICKED_CHANNEL, onMessage);
          if (typeof wc.once === 'function') wc.once('destroyed', onDestroyed);
          if (typeof wc.on === 'function') wc.on('did-start-navigation', onNavigated);
          else if (typeof wc.once === 'function') wc.once('did-start-navigation', onNavigated);
          if (typeof wc.isFocused === 'function' && !wc.isFocused() && typeof wc.focus === 'function') {
            wc.focus();
          }
          if (typeof wc.send === 'function') {
            wc.send(START_PICK_CHANNEL, session.annotationTheme ?? { ...DEFAULT_ANNOTATION_THEME });
          }
        });
      });
    },

    async state(id) {
      return lifecycle.safeState(requireSession(id));
    },

    openDevTools(id) {
      return runWithLiveSession(id, { throwOnMissing: true }, (session) => {
        const contents = session.view.webContents;
        if (typeof contents.openDevTools === 'function') contents.openDevTools({ mode: 'detach' });
        return { ok: true, id };
      });
    },

    async close(id) {
      const session = sessions.get(id);
      if (!session) return;
      if (pipSession && pipSession.previewId === id) {
        releasePictureInPicture(true);
      }
      stopAllFrameCapture(id);
      const pending = pickSessions.get(id);
      if (pending) pending.cancel();
      session._unbindGuest?.();
      session._unbindGuest = null;
      const view = session.view;
      session.view = null;
      sessions.delete(id);
      view?.destroy?.();
      lifecycle.scheduleSweep();
    },

    /** Destroy every live view (app quit, harness restart, renderer teardown). */
    async closeAll() {
      lifecycle.clearTimer();
      releasePictureInPicture(true);
      for (const previewId of [...frameCaptureSessions.keys()]) stopAllFrameCapture(previewId);
      for (const pending of [...pickSessions.values()]) pending.cancel();
      pickSessions.clear();
      const all = [...sessions.values()];
      sessions.clear();
      for (const session of all) {
        session._unbindGuest?.();
        session._unbindGuest = null;
        const view = session.view;
        session.view = null;
        try {
          view?.destroy?.();
        } catch {
          // A view that already closed must not block the sweep.
        }
      }
    },

    openPictureInPicture(id) {
      return runWithLiveSession(id, { wakeOpts: { waitForLoad: true } }, async (session) => {
        if (pipSession && !pipSession.window.isDestroyed?.()) {
          if (pipSession.previewId === id) { pipSession.window.showInactive(); return { ok: true }; }
          releasePictureInPicture(true);
        } else if (pipSession) releasePictureInPicture(false);
        session.hidden = true;
        if (typeof session.hiddenAt !== 'number') session.hiddenAt = (options.now || Date.now)();
        session.view.setVisible(false);
        const win = createPipWindow({
          width: PICTURE_IN_PICTURE_INITIAL_WIDTH, height: PICTURE_IN_PICTURE_INITIAL_HEIGHT,
          minWidth: PICTURE_IN_PICTURE_MIN_WIDTH, minHeight: PICTURE_IN_PICTURE_MIN_HEIGHT,
          title: pipWindowTitle(session), show: false, alwaysOnTop: true, autoHideMenuBar: true,
          fullscreenable: false, maximizable: false, minimizable: false, resizable: true,
          skipTaskbar: true, backgroundColor: '#111111', ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
          webPreferences: { preload: pipPreloadPath(), backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, sandbox: true },
        });
        configurePipWindowGuards(win, () => { if (pipSession?.window === win) releasePictureInPicture(false); });
        pipSession = { window: win, previewId: id, lastAspectRatio: undefined };
        const isActivePip = () => Boolean(pipSession?.window === win && !win.isDestroyed?.());
        try {
          await Promise.resolve(win.loadURL(buildPreviewPictureInPictureDataUrl()));
          if (isActivePip()) await startFrameCapture(id, 'picture-in-picture');
        } catch (error) {
          if (pipSession?.window === win) releasePictureInPicture(true);
          else if (!win.isDestroyed?.()) win.destroy?.();
          throw error;
        }
        if (isActivePip()) {
          win.showInactive();
          publishState(session);
        }
        return { ok: true };
      });
    },

    async closePictureInPicture() {
      releasePictureInPicture(true);
      return { ok: true };
    },

    startRecording(id) {
      return runWithLiveSession(id, { wakeOpts: { waitForLoad: true } }, async () => {
        await startFrameCapture(id, 'recording');
        return { ok: true };
      });
    },

    async stopRecording(id) {
      if (typeof id === 'string' && id.length > 0) {
        stopFrameCapture(id, 'recording');
        return { ok: true };
      }
      for (const previewId of [...frameCaptureSessions.keys()]) {
        stopFrameCapture(previewId, 'recording');
      }
      return { ok: true };
    },

    async saveRecording(id, payload = {}) {
      const userData = resolveUserDataPath();
      if (!userData) return { ok: false, message: 'User data folder is unavailable. Restart the app and try again.' };
      const mimeType = typeof payload.mimeType === 'string' && payload.mimeType.length > 0
        ? payload.mimeType
        : 'video/webm';
      const extension = mimeType.includes('mp4') ? 'mp4' : 'webm';
      const recordingId = `browser-recording-${Date.now().toString(36)}`;
      const directory = path.join(userData, 'preview-recordings');
      const artifactPath = path.join(directory, `${recordingId}.${extension}`);
      try {
        const bytes = toBuffer(payload.data);
        if (bytes.length > MAX_RECORDING_BYTES) {
          return { ok: false, message: 'Recording exceeds the 512 MiB limit. Record a shorter clip.' };
        }
        await fs.mkdir(directory, { recursive: true });
        await atomicWriteFile(artifactPath, bytes);
        return {
          ok: true,
          id: recordingId,
          previewId: id,
          path: artifactPath,
          mimeType,
          sizeBytes: bytes.length,
        };
      } catch (error) {
        return failClosed(error);
      }
    },

    async revealArtifact(artifactPath) {
      const resolved = resolvePreviewArtifactPath(resolveUserDataPath(), artifactPath);
      if (!resolved) {
        return { ok: false, message: 'This file isn’t a preview recording.' };
      }
      try {
        const reveal = showItemInFolder ?? ((next) => require('electron').shell.showItemInFolder(next));
        reveal(resolved);
        return { ok: true };
      } catch (error) {
        return failClosed(error);
      }
    },

    async copyArtifactToClipboard(artifactPath) {
      const resolved = resolvePreviewArtifactPath(resolveUserDataPath(), artifactPath);
      if (!resolved) {
        return { ok: false, message: 'This file isn’t a preview recording.' };
      }
      try {
        const imageApi = nativeImage ?? require('electron').nativeImage;
        const clip = clipboard ?? require('electron').clipboard;
        const image = imageApi.createFromPath(resolved);
        if (!image || (typeof image.isEmpty === 'function' && image.isEmpty())) {
          return { ok: false, message: 'The image is empty and can’t be copied. Capture it again.' };
        }
        clip.writeImage(image);
        return { ok: true };
      } catch (error) {
        return failClosed(error);
      }
    },
  };
}

/**
 * @param {any} win
 * @param {() => void} onClosed
 */
function configurePipWindowGuards(win, onClosed) {
  win.once?.('closed', onClosed);
  win.setAlwaysOnTop?.(true, process.platform === 'darwin' ? 'floating' : 'normal');
  if (process.platform === 'darwin') {
    win.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  }
  win.webContents?.setWindowOpenHandler?.(() => ({ action: 'deny' }));
  win.webContents?.on?.('will-navigate', (/** @type {any} */ event) => { event.preventDefault(); });
}

module.exports = { createPreviewController };
