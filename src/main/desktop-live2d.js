'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { createGrowthTracker, normalizeGrowthState } = require('./pet-growth');
const { createDshWatchWorker } = require('./pet-dsh-watch-host');
const { createPetChat } = require('./pet-chat');
const petStats = require('./pet-stats');
const petSettings = require('./pet-settings');
const { createRegisterIpc, ipcFailure } = require('./ipc-register');
const { createLive2dVoiceBridge } = require('./pet-voice-session');
const { createWakeRecovery, bindDisplayResize, bindPowerMonitorEvents } = require('./desktop-live2d-surface');
const { createReloadBudget } = require('./renderer-recovery');
const { getActiveDesktopLocale } = require('./desktop-locale-state');

// Register privileged pet:// scheme before app ready so WebGPU & ES workers work.
try {
  require('electron').protocol.registerSchemesAsPrivileged([
    { scheme: 'pet', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
  ]);
} catch {
  // `electron.protocol` is unavailable in unit-test stubs.
}

// Desktop pet window: transparent, frameless, always-on-top BrowserWindow covering
// one display; the renderer draws at screen coordinates and toggles click-through.
const PET_WIDTH = 240;
const PET_HEIGHT = 260;
const EDGE_GAP = 24;
const RENDERER_PAGE = 'pet-live2d.html';
const PET_ORIGIN = 'pet://pet';
const PET_PAGE_URL = `${PET_ORIGIN}/${RENDERER_PAGE}`;

const MIME_TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.onnx': 'application/octet-stream',
  '.wasm': 'application/wasm',
};

const LIVE2D_IPC_CHANNELS = Object.freeze([
  'shell:live2d-interactive',
  'shell:live2d-drag-commit', 'shell:live2d-relocate', 'shell:live2d-hide',
  'shell:live2d-growth', 'shell:live2d-feed', 'shell:live2d-care',
  'shell:live2d-settings-get', 'shell:live2d-open-settings', 'shell:live2d-roam',
  'shell:live2d-file-eat', 'shell:live2d-chat', 'shell:live2d-chat-focus',
  'shell:live2d-chat-state', 'shell:live2d-chat-select-model', 'shell:live2d-open-whale',
  'shell:live2d-look',
]);

// Keep the feature available, but only create the window after opt-in.
const LIVE2D_PET_FEATURE = true;

function finite(value, fallback = 0) {
  return Number.isFinite(Number(value)) ? Number(value) : fallback;
}

function normalizeLive2dPetState(value, now = Date.now()) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return {
    enabled: source.enabled === true,
    x: Number.isFinite(source.x) ? Math.round(source.x) : null,
    y: Number.isFinite(source.y) ? Math.round(source.y) : null,
    growth: normalizeGrowthState(source.growth),
    stats: petStats.normalizeStats(source.stats, now),
    settings: petSettings.normalizeSettings(source.settings),
    dsh: petSettings.normalizeDshState(source.dsh),
    fileEaten: petSettings.normalizeFileEaten(source.fileEaten),
    assistantSessionId: typeof source.assistantSessionId === 'string'
      ? source.assistantSessionId : '',
  };
}

function defaultPosition(workArea) {
  const area = workArea && typeof workArea === 'object' ? workArea : {};
  const width = Math.max(0, finite(area.width));
  const height = Math.max(0, finite(area.height));
  const baseX = finite(area.x);
  const baseY = finite(area.y);
  return {
    x: Math.round(baseX + Math.max(0, width - PET_WIDTH - EDGE_GAP)),
    y: Math.round(baseY + Math.max(0, height - PET_HEIGHT - EDGE_GAP)),
  };
}

function isPetFrameUrl(url, petUrl = PET_PAGE_URL) {
  try {
    return new URL(url).href === new URL(petUrl).href;
  } catch {
    return false;
  }
}

const PET_ALLOWED_ROOT_FILES = new Set([
  'pet-live2d.html', 'pet-live2d.js', 'feedback.css', 'pet-physics.js', 'pet-dialogue.js', 'pet-wander.js',
]);
const PET_LIVE2D_MODULE_RE = /^pet-live2d-[a-z0-9-]+\.(?:js|css)$/i;
/** @param {string} root @param {string} rel */
function resolvePetAssetTarget(root, rel) {
  if (!rel || rel.includes('\\') || rel.includes('\0') || rel.split('/').some((seg) => !seg || seg === '.' || seg === '..')) return null;
  if (rel === 'dsh-webui-tokens.css' || rel === 'dom.js' || rel === 'shell-i18n.js') return { base: path.resolve(root, '../shared'), file: path.resolve(root, '../shared', rel), rootOnly: true };
  if (rel === 'pet-head.png') return { base: path.resolve(root, '../../assets'), file: path.resolve(root, '../../assets/whale-head.png'), rootOnly: true };
  if (rel.startsWith('pet-live2d/')) return { base: path.resolve(root, 'pet-live2d'), file: path.resolve(root, rel), rootOnly: false };
  if (rel.startsWith('dialogue/')) return { base: path.resolve(root, 'dialogue'), file: path.resolve(root, rel), rootOnly: false };
  if (PET_ALLOWED_ROOT_FILES.has(rel) || PET_LIVE2D_MODULE_RE.test(rel)) return { base: root, file: path.resolve(root, rel), rootOnly: true };
  return null;
}
const PET_IMMUTABLE_EXTS = new Set(['.wasm', '.onnx', '.js', '.mjs', '.webp', '.png', '.gif']);
function createPetProtocolHandler(rendererFile) {
  const root = path.dirname(rendererFile(RENDERER_PAGE));
  return async (request) => {
    try {
      const url = new URL(request.url);
      if (url.hostname !== 'pet') return new Response('not found', { status: 404 });
      const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      const target = resolvePetAssetTarget(root, rel);
      if (!target) return new Response('not found', { status: 404 });
      const realBase = await fs.promises.realpath(target.base);
      const realFile = await fs.promises.realpath(target.file);
      const inside = target.rootOnly
        ? path.dirname(realFile) === realBase
        : (realFile !== realBase && realFile.startsWith(`${realBase}${path.sep}`));
      const stat = inside ? await fs.promises.stat(realFile) : null;
      if (!inside || !stat?.isFile()) return new Response('not found', { status: 404 });
      const ext = path.extname(realFile).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      if (rel.startsWith('pet-live2d/') && PET_IMMUTABLE_EXTS.has(ext)) {
        const etag = `"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`;
        const cacheControl = 'public, max-age=31536000, immutable';
        if (request.headers?.get?.('if-none-match')?.trim() === etag) {
          return new Response(null, { status: 304, headers: { 'Cache-Control': cacheControl, ETag: etag } });
        }
        return new Response(await fs.promises.readFile(realFile), {
          headers: { 'Content-Type': contentType, 'Cache-Control': cacheControl, ETag: etag },
        });
      }
      return new Response(await fs.promises.readFile(realFile), {
        headers: { 'Content-Type': contentType, 'Cache-Control': 'no-store' },
      });
    } catch {
      return new Response('not found', { status: 404 });
    }
  };
}

function pointInPaddedRect(point, r, pad) {
  return point.x >= r.x - pad && point.x <= r.x + r.w + pad
    && point.y >= r.y - pad && point.y <= r.y + r.h + pad;
}
function pointInsideBounds(point, b) {
  return point.x >= b.x && point.x < b.x + b.width && point.y >= b.y && point.y < b.y + b.height;
}

function resolveLive2dStorageDeps(/** @type {Record<string, any>} */ options) {
  const configMod = require('./config');
  const useLedgerStore = Boolean(options.savePetLedger) || !options.saveConfig;
  const sessionsDir = options.sessionsDir || '';
  const dataWhaleDir = sessionsDir ? path.join(path.dirname(sessionsDir), 'data', 'whale') : '';
  return {
    loadConfig: options.loadConfig || configMod.loadConfig,
    saveConfig: options.saveConfig || configMod.saveConfig,
    useLedgerStore,
    savePetLedger: options.savePetLedger || (useLedgerStore ? configMod.savePetLedger : null),
    flushPetLedger: options.flushPetLedger || (useLedgerStore ? configMod.flushPetLedger : null),
    flushPetLedgerSync: options.flushPetLedgerSync || (useLedgerStore ? configMod.flushPetLedgerSync : null),
    sessionsDir,
    outboxFile: dataWhaleDir ? path.join(dataWhaleDir, 'pet-outbox.jsonl') : '',
    usageFile: dataWhaleDir ? path.join(dataWhaleDir, 'usage-today.json') : '',
    whaleSettingsFile: dataWhaleDir ? path.join(dataWhaleDir, 'settings.json') : '',
  };
}

function resolveLive2dDeps(/** @type {Record<string, any>} */ options) {
  const electron = options.electron || require('electron');
  return {
    electron,
    BrowserWindow: options.BrowserWindow || electron.BrowserWindow,
    screen: options.screen || electron.screen,
    ipcMain: options.ipcMain || electron.ipcMain,
    protocol: options.protocol || electron.protocol,
    powerMonitor: options.powerMonitor || electron.powerMonitor,
    rendererFile: options.rendererFile || require('./paths').rendererFile,
    preloadFile: options.preloadFile || require('./paths').preloadFile,
    getMainWindow: options.getMainWindow || (() => null),
    mirrorRetryMs: typeof options.mirrorRetryMs === 'number' && options.mirrorRetryMs > 0 ? options.mirrorRetryMs : 30000,
    optionsLookModel: typeof options.lookModel === 'string' ? options.lookModel.trim() : '',
    optionsLookProvider: typeof options.lookProvider === 'string' ? options.lookProvider.trim() : '',
    chatModel: options.chatModel || 'deepseek-chat',
    ...resolveLive2dStorageDeps(options),
  };
}

function createLive2dPetManager(options = {}) {
  const {
    electron, BrowserWindow, screen, ipcMain, protocol, rendererFile, preloadFile,
    loadConfig, saveConfig, useLedgerStore, savePetLedger, flushPetLedger, flushPetLedgerSync,
    getMainWindow, sessionsDir, outboxFile, usageFile, whaleSettingsFile, mirrorRetryMs,
    optionsLookModel, optionsLookProvider, chatModel, powerMonitor,
  } = resolveLive2dDeps(options);
  const petUrl = PET_PAGE_URL;

  let state = normalizeLive2dPetState(loadConfig()?.live2dPet);
  /** @type {any} */
  let win = null;
  const getWindow = () => win;
  const reloadBudget = createReloadBudget();
  /** @type {ReturnType<typeof setTimeout> | null} */
  let crashRetryTimer = null;
  let crashCircuitOpen = false;
  const clearCrashRetryTimer = () => { if (crashRetryTimer) { clearTimeout(crashRetryTimer); crashRetryTimer = null; } };
  /** @param {string} channel @param {unknown} payload */
  function sendToPet(channel, payload) {
    if (!win || win.isDestroyed?.() || !win.webContents || win.webContents.isDestroyed?.() || typeof win.webContents.send !== 'function') return false;
    try { win.webContents.send(channel, payload); return true; } catch { return false; }
  }
  const voice = createLive2dVoiceBridge({
    voiceOptions: /** @type {any} */ (options).voiceSession,
    sendDshEvent: (/** @type {Record<string, unknown>} */ event) => { sendToPet('shell:live2d-dsh', event); },
  });
  let petRendererReady = false;
  let dshActivityState = 'idle';
  let interactive = false;
  let chatFocusWanted = false;
  let chatFocusTimer = /** @type {any} */ (0);
  let surfaceRegionKey = '';
  let handlersRegistered = false;
  let systemWatchersBound = false;

  function persist() {
    state = normalizeLive2dPetState(state);
    saveConfig({ live2dPet: state });
  }

  function flushLedgerBestEffort() {
    if (!useLedgerStore) return Promise.resolve();
    try { flushPetLedgerSync?.(); } catch { /* best-effort sync flush; async flush follows */ }
    return Promise.resolve(flushPetLedger?.()).catch(() => { /* best-effort ledger flush during hide/pause/dispose */ });
  }

  const growth = createGrowthTracker({
    sessionsDir,
    getGrowth: () => state.growth,
    saveGrowth: (next) => {
      const previous = state.growth;
      state.growth = next;
      if (useLedgerStore && savePetLedger) {
        void Promise.resolve(savePetLedger({ growth: next })).catch((error) => {
          if (state.growth === next) state.growth = previous;
          dbg(`pet: ledger growth save failed ${String(error)}`);
        });
        return;
      }
      try { persist(); } catch (error) { state.growth = previous; throw error; }
    },
    scanTokens: options.scanTokens,
  });
  /** @type {any} */
  let growthTimer = 0;

  const dshWatch = createDshWatchWorker({
    sessionsDir,
    outboxFile,
    usageFile,
    getDsh: () => state.dsh,
    saveDsh: (next) => {
      const previous = state.dsh;
      const normalized = petSettings.normalizeDshState(next);
      state.dsh = normalized;
      if (useLedgerStore && savePetLedger) {
        return Promise.resolve(savePetLedger({ dsh: normalized })).catch((error) => {
          if (state.dsh === normalized) state.dsh = previous;
          throw error;
        });
      }
      try { persist(); } catch (error) { state.dsh = previous; throw error; }
    },
    onEvent: (ev) => {
      if (!win || win.isDestroyed?.()
        || (ev.type === 'dshWhale' && (!petRendererReady || !win.isVisible()))) {
        return false;
      }
      return sendToPet('shell:live2d-dsh', { ...ev, category: ev.type });
    },
    onState: (s) => {
      const changed = s !== lastDshState;
      dshActivityState = s;
      if (!changed) return;
      if (sendToPet('shell:live2d-dsh', { state: s })) {
        lastDshState = s;
      }
    },
    isPetVisible: () => Boolean(petRendererReady && win && !win.isDestroyed?.() && win.isVisible()),
  });
  /** @type {any} */
  let stopDshWatch = null;

  // Quick chat (§B9): credentials are re-read per call so a key update in
  // settings lands without a restart; memory lives inside pet-chat only.
  const LOOK_COOLDOWN_MS = 4000;
  let lastLookAt = 0;
  // Bridge to the persistent whale-assistant session over the loopback
  // web server: same client-request envelope the renderer RPC uses.
  // Absent origin/cookie (harness not ready) → callers fall back.
  // `transport:true` marks failures where the plugin never answered (harness
  // down / route absent / fetch died) — the only class callers may fall back
  // from. A 200 with `result.ok:false` means the endpoint RAN and rejected:
  // reporting that honestly beats forking a shadow REST reply.
  const whalePost = async (endpoint, payload, timeoutMs = 15000) => {
    const origin = typeof options.getHarnessOrigin === 'function'
      ? options.getHarnessOrigin() : '';
    const cookie = typeof options.getSessionCookie === 'function'
      ? options.getSessionCookie() : '';
    if (!origin || !cookie) {
      return { ok: false, transport: true, reason: 'harness-unavailable' };
    }
    let res;
    try {
      res = await fetch(`${origin}/dsh-whale/${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          type: 'client-request',
          rpcId: `pet-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          method: endpoint,
          payload,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return { ok: false, transport: true, reason: 'network' };
    }
    if (!res.ok) {
      return { ok: false, transport: true, reason: `http-${res.status}` };
    }
    let data;
    try { data = await res.json(); } catch { return { ok: false, transport: true, reason: 'bad-json' }; }
    if (data?.result?.ok === true) {
      return { ok: true, value: data.result.value };
    }
    return { ok: false, reason: data?.result?.error?.message || 'rpc-failed' };
  };
  const whaleEnabled = () => {
    try {
      return loadConfig()?.whaleAssistantEnabled !== false;
    } catch {
      return false;
    }
  };
  const MIRROR_MAX_REJECT_RETRIES = 3;
  let pendingPersonality = null;
  let mirrorTimer = /** @type {any} */ (0);
  let mirrorInFlight = false;
  let mirrorRejectRetries = 0;
  function clearMirrorState() {
    clearTimeout(mirrorTimer);
    mirrorTimer = 0;
    pendingPersonality = null;
    mirrorRejectRetries = 0;
  }
  function scheduleMirrorRetry() {
    if (mirrorTimer || !state.enabled) return;
    mirrorTimer = setTimeout(() => { mirrorTimer = 0; void flushPersonalityMirror(); }, mirrorRetryMs);
    mirrorTimer?.unref?.();
  }
  async function flushPersonalityMirror() {
    if (pendingPersonality === null || mirrorInFlight) return;
    mirrorInFlight = true;
    const personality = pendingPersonality;
    try {
      const res = whaleEnabled() === false
        ? { ok: false, transport: true, reason: 'assistant-disabled' }
        : await whalePost('settings/update', { personality });
      if (res.ok) {
        if (pendingPersonality === personality) pendingPersonality = null;
        mirrorRejectRetries = 0;
      } else if (res.transport === true) {
        scheduleMirrorRetry();
      } else {
        dbg(`personality mirror rejected: ${res.reason || 'unknown'}`);
        if (mirrorRejectRetries < MIRROR_MAX_REJECT_RETRIES) { mirrorRejectRetries += 1; scheduleMirrorRetry(); }
        else { pendingPersonality = null; mirrorRejectRetries = 0; }
      }
    } finally {
      mirrorInFlight = false;
      if (pendingPersonality !== null && pendingPersonality !== personality) void flushPersonalityMirror();
    }
  }
  function queuePersonalityMirror(value) {
    if (!state.enabled || typeof value !== 'string' || !value) return;
    pendingPersonality = value;
    mirrorRejectRetries = 0;
    void flushPersonalityMirror();
  }
  const lookRouteOf = () => {
    const s = petSettings.normalizeSettings(state.settings);
    return { provider: s.lookProvider || optionsLookProvider, model: s.lookModel || optionsLookModel };
  };
  const lookModelOf = () => lookRouteOf().model;
  const getWhaleSettings = () => {
    if (!whaleSettingsFile) return undefined;
    try {
      const raw = JSON.parse(fs.readFileSync(whaleSettingsFile, 'utf8'));
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : undefined;
    } catch { return undefined; }
  };
  const petChat = createPetChat({
    getCreds: () => {
      try { const cfg = loadConfig() || {}; return { apiKey: cfg.apiKey, baseUrl: cfg.baseUrl }; } catch { return {}; }
    },
    lookModel: lookModelOf,
    model: chatModel,
    whale: { enabled: whaleEnabled, post: whalePost },
    getWhaleSettings,
  });

  const CURSOR_POLL_MS = 33;
  const CURSOR_IDLE_MS = 200;
  const CURSOR_PET_PAD = 8;
  /** @type {any} */
  let cursorTimer = 0;
  let lastCursorKey = '';
  let cursorIdlePolls = 0;
  /** @type {any} */
  let cachedWinBounds = null;
  /** @type {any} */
  let cachedFallbackZone = null;
  /** @type {boolean | null} */
  let appliedInteractive = null;
  /** @type {string} */
  let lastSettingsKey = '';
  /** @type {string} */
  let lastMoveKey = '';
  /** @type {string} */
  let lastDshState = '';
  let cursorInPetFrame = false;
  let rendererInteractive = false;
  let powerPaused = false;
  let winSuspended = false;
  let roamRect = null;
  let hitRects = [];
  function readCachedWinBounds() {
    if (cachedWinBounds) return cachedWinBounds;
    try { cachedWinBounds = win.getBounds(); return cachedWinBounds; } catch { return null; }
  }
  function resetOverlayCaches() {
    cachedWinBounds = null;
    cachedFallbackZone = null;
    appliedInteractive = null;
    lastSettingsKey = '';
    lastMoveKey = '';
    lastDshState = '';
    interactive = false;
    roamRect = null;
    hitRects = [];
  }
  function setHitRegions(regions) {
    if (!Array.isArray(regions)) { hitRects = []; return; }
    hitRects = regions.slice(0, 24).flatMap((r) => {
      if (!r || ![r.x, r.y, r.width, r.height].every(Number.isFinite) || r.width <= 0 || r.height <= 0) return [];
      return [{ x: r.x, y: r.y, w: r.width, h: r.height }];
    });
  }
  /** @returns {boolean} */
  function pollCursor() {
    if (!win || win.isDestroyed?.() || powerPaused || winSuspended) return false;
    const point = screen?.getCursorScreenPoint?.();
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return false;
    const bounds = readCachedWinBounds();
    if (!bounds) return false;
    const inside = pointInsideBounds(point, bounds);
    let zone = roamRect;
    if (!zone) {
      if (!cachedFallbackZone) {
        const pos = petPosition();
        const scale = Number.isFinite(state.settings?.scale) ? state.settings.scale : 1;
        cachedFallbackZone = { x: pos.x, y: pos.y, w: PET_WIDTH * scale, h: PET_HEIGHT * scale };
      }
      zone = cachedFallbackZone;
    }
    const inZone = inside && pointInPaddedRect(point, zone, CURSOR_PET_PAD);
    const inHit = inside && hitRects.some((r) => pointInPaddedRect(point, r, CURSOR_PET_PAD));
    const inPet = inZone || inHit;
    if (inPet !== cursorInPetFrame) { cursorInPetFrame = inPet; applyInteractive(); }
    const x = Math.round(point.x - bounds.x);
    const y = Math.round(point.y - bounds.y);
    const key = inside ? `${x},${y}` : 'out';
    if (key === lastCursorKey) {
      cursorIdlePolls = inPet ? 0 : cursorIdlePolls + 1;
      return inPet || cursorIdlePolls < 6;
    }
    cursorIdlePolls = 0;
    lastCursorKey = key;
    sendToPet('shell:live2d-cursor', inside ? { inside: true, x, y } : { inside: false });
    return true;
  }
  function scheduleCursorTick(/** @type {boolean} */ active) {
    if (cursorTimer || powerPaused || winSuspended || !win || win.isDestroyed?.()) return;
    const delay = active ? CURSOR_POLL_MS : CURSOR_IDLE_MS;
    cursorTimer = setTimeout(() => {
      cursorTimer = 0;
      if (powerPaused || winSuspended || !win || win.isDestroyed?.()) return;
      const busy = pollCursor();
      scheduleCursorTick(busy);
    }, delay);
    cursorTimer.unref?.();
  }
  function startCursorPump() {
    if (cursorTimer || powerPaused || winSuspended) return;
    scheduleCursorTick(true);
  }
  function stopCursorPump() {
    clearTimeout(cursorTimer);
    cursorTimer = 0;
    lastCursorKey = '';
    cursorIdlePolls = 0;
    cachedFallbackZone = null;
    cursorInPetFrame = false;
    rendererInteractive = false;
    hitRects = [];
  }

  // Care stats (饱食/心情/亲密) live next to growth in live2dPet.stats.
  // Decay is lazy — reads fold elapsed hours in; writes persist on care
  // actions and on the rescan tick so a crash replays at most a minute.
  function readStats() {
    return petStats.decayStats(state.stats, Date.now());
  }
  function writeStats(next) {
    state.stats = petStats.normalizeStats(next);
    persist();
  }
  function care(kind) {
    if (!petStats.CARE[kind]) return;
    writeStats(petStats.applyCare(readStats(), kind, Date.now()).state);
    pushGrowth(growth.snapshot());
  }

  function pushGrowth(snap) {
    const payload = snap && typeof snap === 'object'
      ? { ...snap, stats: petStats.statsSnapshot(readStats()) }
      : snap;
    sendToPet('shell:live2d-growth', payload);
  }

  function settingsPayload() {
    return { ...petSettings.normalizeSettings(state.settings), lookAvailable: Boolean(lookModelOf()) };
  }

  function pushSettings() {
    const payload = settingsPayload();
    const key = JSON.stringify(payload);
    if (key === lastSettingsKey) return;
    if (sendToPet('shell:live2d-settings', payload)) {
      lastSettingsKey = key;
    }
  }

  function applySettings(payload) {
    const body = payload && typeof payload === 'object' ? payload : {};
    const patch = body.patch && typeof body.patch === 'object' ? body.patch : body;
    const personalityBefore = state.settings?.personality;
    state.settings = body.reset === true ? petSettings.defaultSettings() : petSettings.normalizePatch(state.settings, patch);
    cachedFallbackZone = null;
    persist();
    pushSettings();
    if (state.settings.personality !== personalityBefore) queuePersonalityMirror(state.settings.personality);
    return settingsPayload();
  }

  // Dragging files onto her "feeds" them — metadata only, the files are
  // never deleted/moved/modified. A small satiety trickle is capped at 5
  // files per local day so it can't be farmed.
  function fileEat(names) {
    const clean = (Array.isArray(names) ? names : [])
      .filter((n) => typeof n === 'string' && n.trim())
      .map((n) => n.trim().slice(0, 200))
      .slice(0, 20);
    if (!clean.length) {
      return { ate: false };
    }
    const now = Date.now();
    const day = new Date(now).toLocaleDateString('sv-SE');
    const eaten = petSettings.normalizeFileEaten(state.fileEaten);
    const todayCount = eaten.history.filter((e) => e.day === day).length;
    const satietyGranted = todayCount < 5;
    eaten.total += clean.length;
    eaten.history = eaten.history.concat(clean.map((name) => ({ name, at: now, day }))).slice(-50);
    state.fileEaten = eaten;
    if (satietyGranted) {
      writeStats(petStats.applyCare(readStats(), 'fileEat', now).state);
    }
    persist();
    pushGrowth(growth.snapshot());
    return { ate: true, count: clean.length, satietyGranted, total: eaten.total };
  }
  // The scan itself runs off the main thread inside the growth tracker —
  // a failed scan keeps the last snapshot and retries next tick.
  async function rescanGrowth() {
    const before = state.growth?.tokensSeen ?? 0;
    let next;
    try {
      next = await growth.refresh();
    } catch {
      return;
    }
    const s = readStats();
    const statsMoved = state.stats
      && (s.satiety !== state.stats.satiety || s.mood !== state.stats.mood);
    if (statsMoved) {
      writeStats(s);
    }
    if (next.tokensSeen !== before || statsMoved) {
      pushGrowth(growth.snapshot(next));
    }
  }
  // Feed `amount` tokens (default: all feedable) and tell the renderer to
  // play the token-eat sequence; a level-up rides the same push.
  async function feedTokens(amount) {
    try {
      await growth.refresh();
    } catch (error) { console.warn('[desktop-live2d] refresh growth before feeding failed', error); }
    const res = growth.feed(amount);
    if (res.fed > 0) {
      writeStats(petStats.applyCare(readStats(), 'feedToken', Date.now()).state);
      if (useLedgerStore) await flushLedgerBestEffort();
    }
    pushGrowth(res);
    return res;
  }

  function isAuthorized(event) {
    const sender = event?.sender;
    const frame = event?.senderFrame;
    return Boolean(win && !win.isDestroyed?.() && sender === win.webContents && frame === sender.mainFrame && isPetFrameUrl(frame.url, petUrl));
  }

  function assertAuthorized(event) {
    if (!isAuthorized(event)) {
      const error = new Error('Unauthorized live2d pet IPC sender');
      error.code = 'ERR_DSH_LIVE2D_IPC_SENDER';
      throw error;
    }
  }

  // Effective interactivity = renderer request OR cursor-in-frame hold.
  // Two writers share one switch; merging here keeps them from punching
  // holes in each other's decisions.
  function applyInteractive() {
    const target = rendererInteractive || cursorInPetFrame;
    if (target !== interactive) shapeStats.interactiveToggles += 1;
    setInteractive(target);
  }

  // A transparent desktop-sized HWND must never become a desktop-sized input
  // shield while the renderer is busy. Native regions also bound its visible
  // footprint; keep disjoint surfaces disjoint instead of enclosing their gaps.
  //
  // Diagnostics separate REQUESTS from APPLIED native shape changes: a
  // de-duplicated update is cheap, and counting them together would make a
  // renderer that re-sends identical geometry look like shape churn.
  const shapeStats = { regionRequests: 0, regionApplied: 0, interactiveToggles: 0, hitRegionReports: 0 };
  function setSurfaceRegions(regions) {
    shapeStats.regionRequests += 1;
    if (!win || win.isDestroyed?.() || typeof win.setShape !== 'function'
      || process.platform === 'darwin' || !Array.isArray(regions)) { return; }
    const bounds = readCachedWinBounds();
    if (!bounds) return;
    const clipped = regions.slice(0, 16).flatMap((r) => {
      if (!r || ![r.x, r.y, r.width, r.height].every(Number.isFinite)
        || r.width <= 0 || r.height <= 0) { return []; }
      const x = Math.max(0, Math.floor(r.x));
      const y = Math.max(0, Math.floor(r.y));
      const right = Math.min(bounds.width, Math.ceil(r.x + r.width));
      const bottom = Math.min(bounds.height, Math.ceil(r.y + r.height));
      return right > x && bottom > y ? [{ x, y, width: right - x, height: bottom - y }] : [];
    });
    // Electron's [] removes the region and restores the entire window.
    const shape = clipped.length ? clipped : [{ x: 0, y: 0, width: 0, height: 0 }];
    const key = JSON.stringify(shape);
    if (key === surfaceRegionKey) { return; }
    win.setShape(shape);
    surfaceRegionKey = key;
    shapeStats.regionApplied += 1;
  }

  function setInteractive(next) {
    interactive = next === true;
    if (!win || win.isDestroyed?.() || appliedInteractive === interactive) return;
    appliedInteractive = interactive;
    // Click-through is the default. Cursor tracking does not rely on `forward`
    // — see the cursor pump — it is kept only as a harmless extra on platforms.
    if (interactive) win.setIgnoreMouseEvents(false);
    else win.setIgnoreMouseEvents(true, { forward: true });
  }

  function displayForPoint(x, y) {
    const displays = screen?.getAllDisplays?.() || [];
    return displays.find((display) => {
      const b = display?.bounds;
      return b && x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height;
    }) || null;
  }

  // The overlay covers exactly ONE display — the one the character is on.
  // A window spanning the union of a mixed-DPI setup gets silently
  // relocated by the OS when its top-left lands in the dead zone between
  // monitors, which both shifts every coordinate and leaves an uncovered
  // strip of screen (the drag "vanished" there).
  function overlayBounds() {
    const pet = petPosition();
    const display = displayForPoint(pet.x + PET_WIDTH / 2, pet.y + PET_HEIGHT / 2)
      || displayForPoint(pet.x, pet.y)
      || screen?.getPrimaryDisplay?.();
    const b = display?.bounds;
    return b
      ? { x: finite(b.x), y: finite(b.y), width: finite(b.width), height: finite(b.height) }
      : { x: 0, y: 0, width: 1280, height: 720 };
  }

  // The character's own screen position (validated persisted value, else
  // work-area bottom-right) — sent to the renderer as its draw origin.
  function petPosition() {
    const fallback = defaultPosition(screen?.getPrimaryDisplay?.()?.workArea);
    // A persisted position must land inside a real display — dead-zone
    // coordinates (mixed-DPI gaps between monitors) would paint off-canvas.
    const kept = state.x !== null && state.y !== null && displayForPoint(state.x, state.y);
    return {
      x: kept ? state.x : fallback.x,
      y: kept ? state.y : fallback.y,
    };
  }

  function sendPetPosition() {
    sendToPet('shell:live2d-move', petPosition());
  }

  // The renderer works in window coordinates; send the overlay's ACTUAL
  // bounds (the OS may relocate oversized windows) as origin plus each
  // display's bounds converted to window space, so it can clamp the
  // character inside the screen the cursor is on — including the dead
  // zones a mixed-DPI virtual screen creates between monitors.
  function sendLayout() {
    if (!win || win.isDestroyed?.()) return;
    let origin;
    try { origin = win.getBounds(); } catch { origin = overlayBounds(); }
    cachedWinBounds = origin;
    const allDisplays = screen?.getAllDisplays?.() || [];
    const displays = allDisplays.map((display) => display?.bounds).filter(Boolean).map((b) => ({
      x: finite(b.x) - origin.x, y: finite(b.y) - origin.y, width: finite(b.width), height: finite(b.height),
    }));
    const home = allDisplays.findIndex((display) => {
      const b = display?.bounds;
      return b && origin.x >= b.x && origin.x < b.x + b.width && origin.y >= b.y && origin.y < b.y + b.height;
    });
    // The overlay may have hopped displays — invalidate stale roam/fallback zones.
    roamRect = null;
    cachedFallbackZone = null;
    hitRects = [];
    dbg(`pet: layout origin=${JSON.stringify(origin)} displays=${JSON.stringify(displays)} home=${home} pet=${JSON.stringify(petPosition())}`);
    sendToPet('shell:live2d-layout', {
      origin: { x: origin.x, y: origin.y },
      displays,
      home: home >= 0 ? home : 0,
    });
  }

  // Overlay diagnostics behind DSHD_DEBUG_PET=1 — off in normal runs so the
  // log can never grow unbounded or capture renderer console output.
  const petDebug = process.env.DSHD_DEBUG_PET === '1';
  function dbg(msg) {
    if (!petDebug) {
      return;
    }
    try {
      fs.appendFileSync(
        path.join(require('electron').app?.getPath?.('userData') || '', 'pet-debug.log'),
        `${new Date().toISOString()} ${msg}\n`,
      );
    } catch { /* Debug logging must not interrupt pet interaction. */ }
  }

  function clearWindowState() {
    win = null; petRendererReady = false; resetOverlayCaches();
  }
  function stopRuntimeTimers() {
    clearInterval(growthTimer); growthTimer = 0; stopCursorPump(); stopDshWatchIfRunning();
  }
  function createWindow() {
    petRendererReady = false;
    const bounds = overlayBounds();
    dbg(`pet: createWindow bounds ${JSON.stringify(bounds)} enabled=${state.enabled}`);
    const created = new BrowserWindow({
      ...overlayBounds(),
      transparent: true, frame: false, roundedCorners: false, resizable: false,
      minimizable: false, maximizable: false, fullscreenable: false, hasShadow: false,
      skipTaskbar: true, alwaysOnTop: true, focusable: false, show: false,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: preloadFile(),
        additionalArguments: ['--dshd-shell-role=pet-live2d'],
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });
    win = created;
    // Global theme updates repaint every BrowserWindow. Preserve the overlay's
    // alpha backing on every creation, including renderer/GPU recovery.
    require('./chrome').markWindowTransparent(created);
    // Creation clamps the window to the primary display's size; re-apply the
    // union bounds so the overlay really covers every monitor.
    try { created.setBounds(overlayBounds()); } catch (error) { console.warn('[desktop-live2d] resize overlay failed', error); }
    try { cachedWinBounds = created.getBounds(); dbg(`pet: actual bounds ${JSON.stringify(cachedWinBounds)}`); } catch { cachedWinBounds = null; }
    created.setAlwaysOnTop(true, 'screen-saver');
    created.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true });
    surfaceRegionKey = '';
    setSurfaceRegions([]);
    setInteractive(false);
    created.webContents.setWindowOpenHandler?.(() => ({ action: 'deny' }));
    const blockNonPetUrl = (/** @type {any} */ event, /** @type {string} */ url) => { if (!isPetFrameUrl(url, petUrl)) event.preventDefault(); };
    created.webContents.on?.('will-navigate', blockNonPetUrl);
    created.webContents.on?.('will-redirect', blockNonPetUrl);
    created.webContents.on?.('will-frame-navigate', (/** @type {any} */ event) => { if (!isPetFrameUrl(event.url, petUrl)) event.preventDefault(); });
    created.once('ready-to-show', () => { if (win === created && !created.isDestroyed?.()) { dbg('pet: ready-to-show'); created.showInactive(); } });
    created.webContents.once?.('did-finish-load', () => {
      if (win !== created || created.isDestroyed?.()) return;
      petRendererReady = true;
      // The renderer's document starts with a Chinese lang attribute. Unlike
      // existing lifecycle windows, a newly-created pet window missed earlier
      // shell:locale broadcasts, so send the authoritative active locale before
      // it hydrates UI or subscribes to subsequent changes.
      sendToPet('shell:locale', getActiveDesktopLocale().id === 'en' ? 'en' : 'zh');
      lastSettingsKey = '';
      lastMoveKey = '';
      lastDshState = dshActivityState;
      dbg('pet: did-finish-load');
      sendLayout();
      sendPetPosition();
      pushSettings();
      void rescanGrowth().catch((err) => dbg(`pet: initial growth rescan failed ${String(err)}`));
      pushGrowth(growth.snapshot());
      sendToPet('shell:live2d-dsh', { state: dshActivityState });
      if (powerPaused || winSuspended) sendToPet('shell:live2d-power', { paused: true });
      voice.pushCurrentState();
    });
    created.webContents.on?.('render-process-gone', (_e, details) => {
      dbg(`pet: render-process-gone ${JSON.stringify(details)}`);
      if (win !== created) return;
      // Destroy immediately before backoff/exit so Windows never keeps an opaque-black surface.
      clearWindowState();
      if (!created.isDestroyed?.()) created.destroy?.();
      const reason = details?.reason;
      if (reason === 'clean-exit' || reason === 'killed' || !state.enabled || crashCircuitOpen) return;
      clearCrashRetryTimer();
      const delay = reloadBudget.take();
      if (delay === null) {
        crashCircuitOpen = true;
        stopRuntimeTimers();
        dbg('pet: crash recovery budget exhausted; halting respawns');
        return;
      }
      crashRetryTimer = setTimeout(() => {
        crashRetryTimer = null;
        if (state.enabled && !crashCircuitOpen) recreateWindow();
      }, delay);
      crashRetryTimer.unref?.();
    });
    created.webContents.on?.('console-message', (_e, level, message) => dbg(`console[${level}] ${message}`));
    created.webContents.on?.('did-fail-load', (_e, code, desc) => dbg(`pet: did-fail-load ${code} ${desc}`));
    bindWindowLifecycleEvents(created);
    void created.loadURL(petUrl).catch((/** @type {unknown} */ error) => { console.warn('[src/main/desktop-live2d.js] background operation failed', error); });
    return created;
  }

  /** @param {any} overlayWin */
  function bindWindowLifecycleEvents(overlayWin) {
    overlayWin.on?.('move', () => { if (win === overlayWin) cachedWinBounds = null; });
    overlayWin.on?.('resize', () => { if (win === overlayWin) cachedWinBounds = null; });
    overlayWin.on?.('minimize', () => { if (win === overlayWin) setWindowSuspended(true); });
    overlayWin.on?.('hide', () => { if (win === overlayWin) setWindowSuspended(true); });
    overlayWin.on?.('restore', () => { if (win === overlayWin) setWindowSuspended(false); });
    overlayWin.on?.('show', () => { if (win === overlayWin) setWindowSuspended(false); });
    overlayWin.on?.('closed', () => {
      if (win === overlayWin) {
        dbg('pet: closed');
        clearWindowState();
      }
    });
  }

  /** Rebuild the overlay window after a renderer/GPU/compositor failure. */
  let recreating = false;
  function recreateWindow() {
    if (!state.enabled || recreating) return;
    clearCrashRetryTimer();
    recreating = true;
    try {
      const old = win;
      clearWindowState();
      if (old && !old.isDestroyed?.()) old.destroy();
      createWindow();
      startCursorPump();
    } catch (error) {
      dbg(`pet: recreate failed ${String(error)}`);
    } finally {
      recreating = false;
    }
  }

  /** @type {Array<() => void>} */
  const surfaceWatch = [];
  const wakeOpts = /** @type {any} */ (options);
  const wakeRecovery = createWakeRecovery({
    isEnabled: () => state.enabled, getWindow, recreateWindow, dbg,
    platform: wakeOpts.platform, wakeDebounceMs: wakeOpts.wakeDebounceMs,
    checkSurfaceHealth: wakeOpts.checkSurfaceHealth,
  });
  function bindSystemWatchers() {
    if (systemWatchersBound) return;
    systemWatchersBound = true;
    bindDisplayResize({
      screen, surfaceWatch, isEnabled: () => state.enabled, getWindow,
      overlayBounds, setCachedBounds: (b) => { cachedWinBounds = b; }, sendLayout, dbg,
    });
    bindPowerMonitorEvents(powerMonitor, surfaceWatch, pauseForPower, (ev) => {
      resumeFromPower();
      wakeRecovery.schedule(ev);
    });
    surfaceWatch.push(wakeRecovery.cancel);
  }
  function unbindSystemWatchers() {
    systemWatchersBound = false;
    powerPaused = false;
    wakeRecovery.cancel();
    while (surfaceWatch.length) {
      try { surfaceWatch.pop()?.(); } catch { /* Continue releasing remaining watchers */ }
    }
  }
  function startDshWatchIfNeeded() {
    if (!sessionsDir || !state.enabled || powerPaused || winSuspended || stopDshWatch) return;
    stopDshWatch = dshWatch.start(2000) || null;
  }
  function stopDshWatchIfRunning() {
    if (!stopDshWatch) return;
    stopDshWatch = null;
    void dshWatch.stop().catch(() => { /* best-effort pause */ });
  }
  function suspendSamplingAndNotify() {
    stopRuntimeTimers();
    void Promise.resolve(growth.pause?.()).catch(() => { /* best-effort non-terminal worker pause */ });
    void flushLedgerBestEffort();
    sendToPet('shell:live2d-power', { paused: true });
  }
  function resumeSamplingAndNotify() {
    if (powerPaused || winSuspended) return;
    sendToPet('shell:live2d-power', { paused: false });
    if (state.enabled && !crashCircuitOpen) {
      startDshWatchIfNeeded();
      if (win && !win.isDestroyed?.()) { startGrowthTimer(); startCursorPump(); }
    }
  }
  function setWindowSuspended(/** @type {boolean} */ nextSuspended) {
    const resolved = nextSuspended && !win?.isDestroyed?.();
    if (!nextSuspended && win?.isMinimized?.()) return;
    if (resolved === winSuspended) return;
    winSuspended = resolved;
    if (winSuspended) suspendSamplingAndNotify();
    else resumeSamplingAndNotify();
  }
  function pauseForPower() {
    if (powerPaused) return;
    powerPaused = true;
    suspendSamplingAndNotify();
  }
  function startGrowthTimer() {
    if (growthTimer || powerPaused || winSuspended) return;
    growthTimer = setInterval(() => {
      void rescanGrowth().catch((err) => dbg(`pet: growth rescan failed ${String(err)}`));
    }, 60000);
    growthTimer.unref?.();
  }
  function resumeFromPower() {
    if (!powerPaused) return;
    powerPaused = false;
    resumeSamplingAndNotify();
  }

  function activateRuntime() {
    if (!state.enabled) return;
    registerHandlers();
    bindSystemWatchers();
    startDshWatchIfNeeded();
    queuePersonalityMirror(state.settings?.personality);
  }

  function unregisterHandlers() {
    if (!handlersRegistered) return;
    protocol?.unhandle?.('pet');
    for (const ch of LIVE2D_IPC_CHANNELS) ipcMain.removeHandler?.(ch);
    handlersRegistered = false;
  }

  function deactivateRuntime() {
    clearMirrorState();
    unregisterHandlers();
    unbindSystemWatchers();
  }

  function show() {
    if (!state.enabled) return null;
    clearCrashRetryTimer();
    crashCircuitOpen = false;
    reloadBudget.reset();
    winSuspended = false;
    activateRuntime();
    if (!win || win.isDestroyed?.()) createWindow();
    else if (!win.isVisible()) win.showInactive();
    startGrowthTimer();
    startCursorPump();
    return win;
  }

  function hide() {
    petRendererReady = false;
    wakeRecovery.cancel();
    clearCrashRetryTimer();
    winSuspended = false;
    stopRuntimeTimers();
    clearTimeout(chatFocusTimer);
    chatFocusTimer = 0;
    // Non-terminal recycle so a subsequent show() cleanly respawns the worker.
    void Promise.resolve(growth.pause?.()).catch(() => { /* best-effort non-terminal worker pause */ });
    const current = win;
    clearWindowState();
    if (current && !current.isDestroyed?.()) current.close();
    if (!state.enabled) deactivateRuntime();
    void flushLedgerBestEffort();
  }

  function setEnabled(enabled) {
    state = { ...state, enabled: enabled === true };
    persist();
    if (state.enabled) show();
    else hide();
    try { options.onEnabledChange?.(state.enabled); } catch (error) { console.warn('[desktop-live2d] notify enabled change failed', error); }
    return { ...state };
  }

  function moveTo(x, y) {
    if (!win || win.isDestroyed?.()) return null;
    // Reject malformed drag payloads instead of teleporting the pet to (0,0).
    if (!Number.isFinite(Number(x)) || !Number.isFinite(Number(y))) {
      const current = petPosition();
      return [current.x, current.y];
    }
    const px = Math.round(Number(x));
    const py = Math.round(Number(y));
    const key = `${px},${py}`;
    if (key !== lastMoveKey && sendToPet('shell:live2d-move', { x: px, y: py })) {
      lastMoveKey = key;
    }
    return [px, py];
  }

  function commitPosition(x, y) {
    let px = x;
    let py = y;
    // A committed point that sits off every display is a lost pet — clamp
    // the frame back inside the overlay's home display before persisting.
    if (Number.isFinite(Number(px)) && Number.isFinite(Number(py)) && !displayForPoint(px, py)) {
      const home = readCachedWinBounds() || overlayBounds();
      px = Math.min(Math.max(Number(px), home.x), home.x + home.width - PET_WIDTH);
      py = Math.min(Math.max(Number(py), home.y), home.y + home.height - PET_HEIGHT);
    }
    cachedFallbackZone = null;
    const position = moveTo(px, py) || [finite(px), finite(py)];
    state = { ...state, x: Math.round(position[0]), y: Math.round(position[1]) };
    persist();
    return { ...state };
  }

  // A fresh growth snapshot for the renderer's status panel — feeding and
  // level state live on the canvas now, no native menu.
  async function growthSnapshot() {
    try {
      await growth.refresh();
    } catch (error) { console.warn('[desktop-live2d] refresh growth snapshot failed', error); }
    return { ...growth.snapshot(), stats: petStats.statsSnapshot(readStats()) };
  }

  function registerHandlers() {
    if (handlersRegistered || !ipcMain?.handle) {
      return;
    }
    try {
      protocol?.handle?.('pet', createPetProtocolHandler(rendererFile));
    } catch (error) { console.warn('[desktop-live2d] register pet protocol failed', error); }
    // Every pet channel authorizes with the ownership check; payloads are
    // optional objects — the old `payload?.x` reads tolerate non-objects,
    // so the validator normalizes instead of rejecting.
    const register = createRegisterIpc(ipcMain);
    register({
      channel: 'shell:live2d-interactive',
      authorize: assertAuthorized,
      handler: (_event, payload) => {
      if (Array.isArray(payload?.hitRegions)) { shapeStats.hitRegionReports += 1; }
      setSurfaceRegions(payload?.regions);
      if (Array.isArray(payload?.hitRegions)) setHitRegions(payload.hitRegions);
      if (typeof payload?.interactive === 'boolean') {
        rendererInteractive = payload.interactive;
        applyInteractive();
      }
      return null;
      },
    });
    register({
      channel: 'shell:live2d-care',
      authorize: assertAuthorized,
      handler: (_event, payload) => {
      care(payload?.kind);
      return null;
      },
    });
    register({
      channel: 'shell:live2d-drag-commit',
      authorize: assertAuthorized,
      handler: (_event, payload) => commitPosition(payload?.x, payload?.y),
    });
    // The overlay covers one display, so renderer pointer events die at its
    // edge. The renderer polls this during a drag; when the real cursor has
    // landed on another display, hop the overlay there and re-send layout.
    // The hop is debounced: the cursor must HOLD on the other display across
    // consecutive polls. A throw-flick only grazes the edge for a blink —
    // without the hold she lands on a monitor the user may not even have
    // visible (phantom/headless displays count as real ones to Windows).
    let relocateStreak = 0;
    let lastRelocateAt = 0;
    register({
      channel: 'shell:live2d-relocate',
      authorize: assertAuthorized,
      handler: () => {
      if (!win || win.isDestroyed?.()) {
        return null;
      }
      // Polls only run during a drag (150ms cadence). A gap means the last
      // drag ended — reset the streak so a graze from a previous flick can't
      // combine with this drag's first away-poll into a single-poll hop.
      const now = Date.now();
      if (now - lastRelocateAt > 400) {
        relocateStreak = 0;
      }
      lastRelocateAt = now;
      const point = screen?.getCursorScreenPoint?.();
      const display = point && displayForPoint(point.x, point.y);
      const home = readCachedWinBounds() || win.getBounds();
      const away = Boolean(display)
        && (display.bounds.x !== home.x || display.bounds.y !== home.y);
      relocateStreak = away ? relocateStreak + 1 : 0;
      if (away && relocateStreak >= 2) {
        relocateStreak = 0;
        const b = display.bounds;
        win.setBounds({ x: finite(b.x), y: finite(b.y), width: finite(b.width), height: finite(b.height) });
        sendLayout();
      }
      return null;
      },
    });
    // Hide comes from the status panel's「隐藏桌面宠物」row.
    register({
      channel: 'shell:live2d-hide',
      authorize: assertAuthorized,
      handler: () => { setEnabled(false); return null; },
    });
    // Growth: aggregate token totals only — no message content crosses IPC.
    // The snapshot rescans so the panel's feedable count is fresh.
    register({ channel: 'shell:live2d-growth', authorize: assertAuthorized, handler: () => growthSnapshot() });
    register({
      channel: 'shell:live2d-feed',
      authorize: assertAuthorized,
      handler: (_event, payload) => feedTokens(payload && Number.isFinite(payload.amount) ? payload.amount : undefined),
    });
    // Settings read for the pet renderer: normalized settings plus the
    // derived capability flag. Writes are owned by the main window's
    // settings page (shell:live2d-pet-settings → applySettings); the pet
    // surface itself is read-only.
    register({ channel: 'shell:live2d-settings-get', authorize: assertAuthorized, handler: () => settingsPayload() });
    // Roam rect: where her body is visually RIGHT NOW (screen coords, the
    // renderer's tight alpha bounds + hover pad). Transient only — never
    // folded into state.x/y.
    register({
      channel: 'shell:live2d-roam',
      authorize: assertAuthorized,
      handler: (_event, payload) => {
        const { x, y, w, h } = payload || {};
        if ([x, y, w, h].every(Number.isFinite) && w > 0 && h > 0) {
          roamRect = { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
          cachedFallbackZone = null;
        }
        return null;
      },
    });
    register({ channel: 'shell:live2d-file-eat', authorize: assertAuthorized, handler: (_event, payload) => fileEat(payload?.names) });
    /** @param {string} reason @param {Record<string, unknown>} [extra] */
    const reasonFailure = (reason, extra) => ipcFailure(reason, reason, { ...(extra || {}), reason });
    // The 「⚙ 设置」cell: the settings page lives in the main window's
    // Settings shell (section `pet`), so this channel only navigates — the
    // pet surface stays read-only for settings.
    register({
      channel: 'shell:live2d-open-settings',
      authorize: assertAuthorized,
      handler: async () => {
        if (typeof options.openPetSettings !== 'function') return reasonFailure('unavailable');
        try { return (await options.openPetSettings()) || { ok: true }; }
        catch (error) { return reasonFailure(String(error?.message || error)); }
      },
    });
    // Quick chat (§B9): the renderer sends {text}; the reply is generated
    // with the configured DeepSeek credentials and the current persona.
    // Gated by settings.chatEnabled — a disabled toggle short-circuits to
    // the fallback line without touching the network.
    register({
      channel: 'shell:live2d-chat',
      authorize: assertAuthorized,
      handler: async (_event, payload) => {
        if (!petSettings.normalizeSettings(state.settings).chatEnabled) return reasonFailure('disabled');
        return petChat.chat({ text: payload?.text, personality: petSettings.normalizeSettings(state.settings).personality });
      },
    });
    // Shared-session surface for the quick-chat card: model catalog +
    // current session selection + the shared history tail. Assistant off
    // → enabled:false and the card hides the model/jump chrome.
    register({
      channel: 'shell:live2d-chat-state',
      authorize: assertAuthorized,
      handler: async (_event, request) => {
        if (!whaleEnabled()) return { ok: true, enabled: false, models: [], selected: null, history: [] };
        const res = await whalePost('pet/state', { includeCatalog: request?.includeCatalog !== false });
        if (!res.ok) return reasonFailure(res.reason, { enabled: true });
        const v = res.value || {};
        if (v.ok === false) return reasonFailure(v.error || 'whale-failed', { enabled: true });
        return {
          ok: true, enabled: true, sessionId: String(v.sessionId || ''), name: String(v.name || ''),
          groups: Array.isArray(v.groups) ? v.groups : null,
          selected: v.model && typeof v.model === 'object' ? v.model : null,
          history: Array.isArray(v.history) ? v.history : [],
        };
      },
    });
    // The card's model picker writes the shared session's own selection.
    register({
      channel: 'shell:live2d-chat-select-model',
      authorize: assertAuthorized,
      handler: async (_event, payload) => {
        if (!whaleEnabled()) return reasonFailure('disabled');
        const provider = String(payload?.provider ?? '').trim();
        const model = String(payload?.model ?? '').trim();
        if (!provider || !model) return reasonFailure('invalid-model');
        const res = await whalePost('pet/select-model', {
          provider, model, reasoningEffort: String(payload?.reasoningEffort ?? '').trim(),
        });
        if (!res.ok) return reasonFailure(res.reason);
        if (res.value?.ok === false) return reasonFailure(res.value.error || 'whale-failed');
        return { ok: true, selected: res.value?.selected ?? null };
      },
    });
    // Jump button on the card → raise the main window on the assistant
    // conversation (the same session the card is talking to).
    register({
      channel: 'shell:live2d-open-whale',
      authorize: assertAuthorized,
      handler: async () => {
      if (typeof options.openWhaleAssistant !== 'function') {
        return reasonFailure('unavailable');
      }
      try {
        return (await options.openWhaleAssistant()) || { ok: true };
      } catch (error) {
        return reasonFailure(String(error?.message || error));
      }
      },
    });
    // The overlay is created focusable:false so it can never steal keyboard
    // focus; the chat dialog needs real input (IME included), so the renderer
    // flips this on while the card is open and back off on close.
    register({
      channel: 'shell:live2d-chat-focus',
      authorize: assertAuthorized,
      handler: (_event, payload) => {
      if (!win || win.isDestroyed?.()) {
        return null;
      }
      const on = payload?.focus === true;
      chatFocusWanted = on;
      try {
        win.setFocusable?.(on);
        if (on) {
          win.focus();
        } else {
          win.blur?.();
          // blur() is a no-op on Windows when nothing claims the focus next;
          // a still-focused noactivate pet silently eats keystrokes. If it
          // stuck, hand focus to the main window so typing lands somewhere
          // real instead of a hidden-card window.
          clearTimeout(chatFocusTimer);
          chatFocusTimer = setTimeout(() => {
            chatFocusTimer = 0;
            try {
              if (chatFocusWanted || !win || win.isDestroyed?.() || !win.isFocused?.()) return;
              const main = getMainWindow();
              if (main && !main.isDestroyed?.() && main.isVisible?.()) main.focus();
            } catch { /* focus handoff is best-effort */ }
          }, 120);
          chatFocusTimer.unref?.();
        }
      } catch { /* platform without setFocusable — input just stays read-only */ }
      return null;
      },
    });
    // 「看看屏幕」: manual one-shot — capture the pet's display, JPEG-70 at
    // ≤768px, feed the configured vision model. Cooldown + size cap keep it
    // cheap. On the whale route the glance rides her persistent session as
    // a real prompt when her session model can see (screenshot = user row,
    // comment = assistant row); a text-only session route falls back to a
    // standalone vision call plus a folded plugin notice. The legacy
    // direct path stays memory-only.
    register({
      channel: 'shell:live2d-look',
      authorize: assertAuthorized,
      handler: async () => {
      // No vision model → refuse before the cooldown stamp AND before
      // desktopCapturer: a look that cannot succeed must not take a
      // screenshot at all.
      if (!lookModelOf()) {
        return reasonFailure('no-vision-model');
      }
      const now = Date.now();
      if (now - lastLookAt < LOOK_COOLDOWN_MS) {
        return reasonFailure('cooldown');
      }
      lastLookAt = now;
      const capturer = electron.desktopCapturer;
      if (!capturer?.getSources) {
        return reasonFailure('no-capturer');
      }
      try {
        const pet = petPosition();
        const display = displayForPoint(pet.x + PET_WIDTH / 2, pet.y + PET_HEIGHT / 2)
          || screen?.getPrimaryDisplay?.();
        const sources = await capturer.getSources({
          types: ['screen'],
          thumbnailSize: { width: 768, height: 480 },
        });
        const source = (display && sources.find((s) => s.display_id === String(display.id)))
          || sources[0];
        const jpeg = source?.thumbnail?.toJPEG?.(70);
        if (!jpeg || !jpeg.length) {
          return reasonFailure('no-frame');
        }
        const route = lookRouteOf();
        return petChat.look({
          image: jpeg.toString('base64'),
          provider: route.provider,
          model: route.model,
          personality: petSettings.normalizeSettings(state.settings).personality,
        });
      } catch {
        return reasonFailure('capture-failed');
      }
      },
    });
    handlersRegistered = true;
  }

  function dispose() {
    clearCrashRetryTimer();
    clearInterval(growthTimer);
    growthTimer = 0;
    const growthClosed = Promise.resolve(growth.close?.()).catch(() => { /* Continue releasing IPC, windows and watchers even if growth disposal failed. */ });
    clearMirrorState();
    clearTimeout(chatFocusTimer);
    chatFocusTimer = 0;
    stopCursorPump();
    voice.dispose();
    hide();
    const watcherClosed = stopDshWatch ? (() => { const fn = stopDshWatch; stopDshWatch = null; return fn(); })() : dshWatch.close();
    deactivateRuntime();
    return Promise.all([growthClosed, watcherClosed, flushLedgerBestEffort()]);
  }

  if (state.enabled) {
    activateRuntime();
  }
  return {
    show, hide, setEnabled, applySettings, getSettings: settingsPayload, setInteractive,
    moveTo, commitPosition, pollCursor, dispose, recreateWindow, getWindow,
    voice, getVoiceState: voice.getState, toggleVoice: voice.toggle, interruptVoice: voice.interrupt,
    getState: () => ({ ...state }), isEnabled: () => state.enabled, isInteractive: () => interactive,
    getDiagnostics: () => ({ ...shapeStats }),
  };
}

let activeManager = null;

function configureLive2dPet(/** @type {Record<string, any>} */ options) {
  if (!LIVE2D_PET_FEATURE) {
    return null;
  }
  activeManager?.dispose();
  activeManager = createLive2dPetManager(options);
  return activeManager;
}

function getLive2dPet() {
  return LIVE2D_PET_FEATURE ? activeManager : null;
}

module.exports = {
  LIVE2D_PET_FEATURE,
  PET_WIDTH,
  PET_HEIGHT,
  PET_PAGE_URL,
  normalizeLive2dPetState,
  defaultPosition,
  isPetFrameUrl,
  createPetProtocolHandler,
  createLive2dPetManager,
  configureLive2dPet,
  getLive2dPet,
};
