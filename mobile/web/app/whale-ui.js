import { schemeIsDark } from '../ui/settings-hub.js?v=20261028-mobile';
import { normalizeUiLanguage } from '../conversation/markdown.js?v=20261028-mobile';
import {
  formatWhaleUiStatePatchSummary,
  readPersistedWhaleUiState,
  reconcileCardPatches,
  routeWhaleUiStatePatchCall,
  savePersistedWhaleUiState,
} from '../conversation/whale-ui-state.js';
import { DEFAULT_WHALE_UI_HEIGHT, WHALE_UI_HIBERNATE_ROOT_MARGIN, WHALE_UI_MAX_ACTIVE_FRAMES, createWhaleUiHibernationController } from '../ui/whale-ui-hibernation.js';
import { copyText, setToast } from './chrome.js?v=20261117-app-split';
import { darkQuery, logEl, state, store } from './context.js?v=20261117-app-split';
import { AppCommands, invoke } from './events.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { tabListNode } from './nodes.js?v=20261117-app-split';

const UI_FENCE_TITLE = /Title\(\s*"([^"]+)"/;

const WHALE_CHANNEL = 'whale-ui';

const WHALE_VERSION = 2;

const WHALE_FRAME_PREFIX = 'whale-ui:';

const WHALE_CAPABILITY_ACTIONS = ['assistant', 'open-url', 'clipboard', 'download'];

const WHALE_CAPABILITY_RESOURCES = ['/api/wiki', '/api/image-search', '/api/street-route'];

const ALLOWED_WHALE_BUNDLES = new Set([
  'mermaid.js',
  'three.js',
  'echarts-core.js',
  'echarts-full.js',
  'icons.js',
  'maplibre.js',
  'standalone-runtime.js',
]);

const MAX_WHALE_RESOURCE_CACHE = 64;

const WHALE_THEME_TOKEN_KEYS = [
  '--dsw-alias-label-primary', '--dsw-alias-label-secondary', '--dsw-alias-label-tertiary',
  '--dsw-alias-label-primary-foreground', '--dsw-alias-bg-base', '--dsw-alias-bg-layer-1',
  '--dsw-alias-interactive-bg-hover', '--dsw-alias-interactive-bg-active',
  '--dsw-alias-border-l1', '--dsw-alias-border-l2', '--dsw-alias-state-business-primary',
  '--dsw-alias-button-primary-fill', '--dsw-alias-button-primary-hover', '--dsw-alias-brand-primary',
  '--dsw-alias-state-success-primary', '--dsw-alias-state-warn-primary', '--dsw-alias-state-error-primary',
  '--dsw-static-green-500', '--dsw-static-amber-500', '--dsw-static-red-500',
  '--dsw-font-family-base', '--dsw-font-family', '--ds-font-family-code',
  '--dsw-font-family-code', '--dsw-font-family-mono', '--dsw-radius-sm', '--dsw-radius-md',
];

const whaleUiInstances = new Map();

const whaleUiStateStore = new Map();
const patchResults = new Map();

const whaleUiBundleCache = new Map();

const whaleUiResourceCache = new Map();

export const assistantUiRowCache = new Map();

const whaleUiHibernation = createWhaleUiHibernationController({
  getRoot: () => logEl || null,
  locale: whaleUiLocale,
  framePrefix: WHALE_FRAME_PREFIX,
  viewerSrc: './whale-ui/viewer.html',
  onTouch: touchWhaleUiEntry,
  rootMargin: WHALE_UI_HIBERNATE_ROOT_MARGIN,
  maxActiveFrames: WHALE_UI_MAX_ACTIVE_FRAMES,
});

export function resetWhaleUiCards() {
  whaleUiHibernation.reset();
  whaleUiInstances.clear();
  whaleUiStateStore.clear();
  patchResults.clear();
  assistantUiRowCache.clear();
}

/** @param {any} entry */
function touchWhaleUiEntry(entry) {
  if (!entry?.instanceId) return;
  whaleUiInstances.delete(entry.instanceId);
  whaleUiInstances.set(entry.instanceId, entry);
  whaleUiHibernation.touch(entry);
}

/**
 * Route one settled `render_ui` `state-patch` call within its owning session with
 * target existence checks and persisted `callId` replay protection.
 * @param {{ sessionId?: string, callId: string, targetId: string, patch: Record<string, any> }} input
 */
export function applyWhaleUiStatePatchCall({ sessionId = state.sessionId || 'local', callId, targetId, patch }) {
  return routeWhaleUiStatePatchCall({
    sessionId,
    callId,
    targetId,
    patch,
    instances: whaleUiInstances,
    stateStore: whaleUiStateStore,
    onTouch: touchWhaleUiEntry,
    onPostPatch: (entry, validPatch) => {
      if (entry.ready && entry.iframe?.isConnected) {
        postWhaleUiMessage(entry, { type: 'state-patch', patch: validPatch });
      }
    },
  });
}

/** @param {string} sessionId @param {any[]} rows */
export function reconcileWhaleUiResults(sessionId, rows) {
  if (!sessionId || sessionId !== state.sessionId) return rows;
  return reconcileCardPatches(sessionId, rows, whaleUiStateStore, patchResults, applyWhaleUiStatePatchCall);
}

/** Pure projection: rendering a status row must never mutate a live card.
 * @param {{ targetId?: string, statePatch?: Record<string, any> | null, streaming?: boolean, outcome?: string, result?: ReturnType<typeof applyWhaleUiStatePatchCall> }} opts
 */
export function whaleUiStatePatchNode({ targetId = '', statePatch = null, streaming = false, outcome, result }) {
  const node = document.createElement('div');
  node.className = 'meta-row whale-ui-state-patch';
  node.setAttribute('role', 'status');
  node.dataset.whaleUiStatePatch = result?.targetId || targetId || '';
  if (result?.deduplicated) node.dataset.deduplicated = 'true';
  node.textContent = formatWhaleUiStatePatchSummary({
    targetId,
    statePatch,
    streaming: Boolean(streaming),
    applied: result?.applied === true,
    outcome,
    locale: whaleUiLocale(),
  });
  return node;
}

function whaleUiLocale() {
  return /^en\b/i.test(navigator.language || '') ? 'en' : 'zh';
}

function buildWhaleUiTheme() {
  const dark = schemeIsDark(store.scheme, darkQuery.matches);
  const appearance = dark ? 'dark' : 'light';
  const variables = dark
    ? {
      '--whale-fg': '#f4f6fa',
      '--whale-fg-muted': '#b4bac6',
      '--whale-fg-faint': '#8890a0',
      '--whale-bg': '#181a1f',
      '--whale-surface': '#1f2229',
      '--whale-panel': '#22252d',
      '--whale-hover': 'rgba(255, 255, 255, 0.06)',
      '--whale-active': 'rgba(255, 255, 255, 0.105)',
      '--whale-border': 'rgba(255, 255, 255, 0.095)',
      '--whale-accent': '#5e9bff',
      '--whale-on-accent': '#ffffff',
      '--whale-button': '#5e9bff',
      '--whale-button-hover': '#4d88ff',
      '--whale-on-button': '#ffffff',
      '--whale-ok': '#22c55e',
      '--whale-warn': '#f59e0b',
      '--whale-danger': '#f25a5a',
    }
    : {
      '--whale-fg': '#14161a',
      '--whale-fg-muted': '#424957',
      '--whale-fg-faint': '#646d7e',
      '--whale-bg': '#ffffff',
      '--whale-surface': '#f7f8fa',
      '--whale-panel': '#ffffff',
      '--whale-hover': 'rgba(17, 20, 26, 0.048)',
      '--whale-active': 'rgba(17, 20, 26, 0.085)',
      '--whale-border': 'rgba(17, 20, 26, 0.095)',
      '--whale-accent': '#2f6bff',
      '--whale-on-accent': '#ffffff',
      '--whale-button': '#2f6bff',
      '--whale-button-hover': '#225be6',
      '--whale-on-button': '#ffffff',
      '--whale-ok': '#22c55e',
      '--whale-warn': '#f59e0b',
      '--whale-danger': '#ec1313',
    };
  try {
    const computed = getComputedStyle(document.documentElement);
    for (const key of WHALE_THEME_TOKEN_KEYS) {
      const value = computed.getPropertyValue(key)?.trim();
      if (value) variables[key] = value;
    }
  } catch { /* ignore */ }
  return { appearance, variables };
}

/**
 * Report host-supported Whale UI actions, resource endpoints, and current offline state.
 */
export function buildWhaleUiCapabilities() {
  return {
    actions: [...WHALE_CAPABILITY_ACTIONS],
    resources: [...WHALE_CAPABILITY_RESOURCES],
    offline: typeof navigator !== 'undefined' && navigator.onLine === false,
  };
}

function buildWhaleUiContextPayload() {
  return {
    type: 'context',
    theme: buildWhaleUiTheme(),
    locale: whaleUiLocale(),
    density: 'coarse',
    capabilities: buildWhaleUiCapabilities(),
  };
}

function postWhaleUiMessage(entry, payload) {
  const target = entry?.iframe?.contentWindow;
  if (!target) return;
  target.postMessage({
    channel: WHALE_CHANNEL,
    version: WHALE_VERSION,
    instanceId: entry.instanceId,
    ...payload,
  }, '*');
}

function postWhaleUiRender(entry) {
  if (!entry?.ready) return;
  postWhaleUiMessage(entry, {
    type: 'render',
    program: entry.program,
    language: entry.language,
    streaming: Boolean(entry.streaming),
    state: entry.state || {},
    theme: buildWhaleUiTheme(),
    locale: whaleUiLocale(),
    density: 'coarse',
    capabilities: buildWhaleUiCapabilities(),
  });
}

function broadcastWhaleUiContext() {
  const payload = buildWhaleUiContextPayload();
  for (const entry of whaleUiInstances.values()) {
    if (entry.ready && entry.iframe?.isConnected) postWhaleUiMessage(entry, payload);
  }
}

export function broadcastWhaleUiTheme() {
  broadcastWhaleUiContext();
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function loadWhaleUiBundleBase64(name) {
  const key = typeof name === 'string' ? name : '';
  if (!ALLOWED_WHALE_BUNDLES.has(key)) {
    console.warn('[mobile/web/app/whale-ui.js] unsupported interactive component bundle', String(name));
    return Promise.reject(new Error('无法加载该交互组件，请刷新重试。'));
  }
  let task = whaleUiBundleCache.get(key);
  if (!task) {
    task = fetch(`./whale-ui/assets/${encodeURIComponent(key)}`)
      .then(async (response) => {
        if (!response.ok) {
          console.warn('[mobile/web/app/whale-ui.js] interactive component bundle request failed', key, response.status);
          throw new Error('加载交互组件失败，请刷新重试。');
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        return bytesToBase64(bytes);
      })
      .catch((error) => {
        whaleUiBundleCache.delete(key);
        throw error;
      });
    whaleUiBundleCache.set(key, task);
  }
  return task;
}

/** @param {string} key */
function getCachedResource(key) {
  if (!whaleUiResourceCache.has(key)) return undefined;
  const value = whaleUiResourceCache.get(key);
  whaleUiResourceCache.delete(key);
  whaleUiResourceCache.set(key, value);
  return value;
}

/** @param {string} key @param {any} value */
function setCachedResource(key, value) {
  if (whaleUiResourceCache.has(key)) whaleUiResourceCache.delete(key);
  else if (whaleUiResourceCache.size >= MAX_WHALE_RESOURCE_CACHE) {
    const oldest = whaleUiResourceCache.keys().next().value;
    if (oldest !== undefined) whaleUiResourceCache.delete(oldest);
  }
  whaleUiResourceCache.set(key, value);
}

/** @param {unknown} value */
function safeHttpsImageUrl(value) {
  if (typeof value !== 'string') return '';
  try {
    const url = new URL(value.startsWith('//') ? `https:${value}` : value);
    return url.protocol === 'https:' ? url.href : '';
  } catch {
    return '';
  }
}

/** @param {string[]} photos @param {unknown} candidate @param {RegExp} rejectPattern */
function pushFilteredPhoto(photos, candidate, rejectPattern) {
  const url = safeHttpsImageUrl(candidate);
  if (url && !photos.includes(url) && !rejectPattern.test(url)) {
    photos.push(url);
  }
}

/** @param {string[]} photos @param {any} media @param {RegExp} rejectPattern */
function collectWikiMediaPhotos(photos, media, rejectPattern) {
  for (const item of Array.isArray(media?.items) ? media.items : []) {
    if (item?.type === 'image') {
      const firstSource = Array.isArray(item.srcset) ? item.srcset[0] : null;
      pushFilteredPhoto(photos, firstSource?.src, rejectPattern);
    }
    if (photos.length >= 3) break;
  }
}

/** @param {Record<string, any>} query */
async function resolveWikiResource(query) {
  const title = typeof query.title === 'string' ? query.title.trim() : '';
  if (!title || title.length > 200) {
    return { status: 400, body: { error: { message: '标题需包含 1 到 200 个字符。' } } };
  }
  const article = encodeURIComponent(title.replaceAll(' ', '_'));
  const [summaryRes, mediaRes] = await Promise.all([
    fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${article}`),
    fetch(`https://en.wikipedia.org/api/rest_v1/page/media-list/${article}`),
  ]);
  const summary = summaryRes.ok ? await summaryRes.json() : {};
  const media = mediaRes.ok ? await mediaRes.json() : {};
  const rejectPattern = /\.(?:svg)(?:\?|$)|(?:flag|logo|coat_of_arms|locator_map)/i;
  /** @type {string[]} */
  const photos = [];
  pushFilteredPhoto(photos, summary?.thumbnail?.source, rejectPattern);
  collectWikiMediaPhotos(photos, media, rejectPattern);
  const lat = summary?.coordinates?.lat;
  const lng = summary?.coordinates?.lon;
  const coords = Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : {};
  return { status: 200, body: { ...coords, photos: photos.slice(0, 3) } };
}

/** @param {string[]} photos @param {string} term @param {RegExp} rejectPattern */
async function appendCommonsImages(photos, term, rejectPattern) {
  const commonsUrl = new URL('https://commons.wikimedia.org/w/api.php');
  commonsUrl.search = new URLSearchParams({
    action: 'query',
    format: 'json',
    formatversion: '2',
    origin: '*',
    generator: 'search',
    gsrsearch: `${term} filetype:bitmap`,
    gsrnamespace: '6',
    gsrlimit: '8',
    prop: 'imageinfo',
    iiprop: 'url|mime',
    iiurlwidth: '960',
  }).toString();
  const commonsRes = await fetch(commonsUrl.href);
  if (!commonsRes.ok) return;
  const commonsData = await commonsRes.json();
  const files = (Array.isArray(commonsData?.query?.pages) ? commonsData.query.pages : [])
    .sort((/** @type {any} */ a, /** @type {any} */ b) => (a?.index ?? 0) - (b?.index ?? 0));
  for (const page of files) {
    for (const info of Array.isArray(page?.imageinfo) ? page.imageinfo : []) {
      if (String(info?.mime ?? '').startsWith('image/')) {
        pushFilteredPhoto(photos, info?.thumburl ?? info?.url, rejectPattern);
      }
    }
  }
}

/** @param {Record<string, any>} query */
async function resolveImageSearchResource(query) {
  const term = typeof query.q === 'string' ? query.q.trim().replace(/\s+/g, ' ') : '';
  if (term.length < 2 || term.length > 200) {
    return { status: 400, body: { error: { message: '关键词需为 2 到 200 个字符。' } } };
  }
  const rejectPattern = /\.(?:svg)(?:\?|$)|(?:flag|logo|coat_of_arms|locator_map|signature)/i;
  /** @type {string[]} */
  const photos = [];
  const wikiUrl = new URL('https://en.wikipedia.org/w/api.php');
  wikiUrl.search = new URLSearchParams({
    action: 'query',
    format: 'json',
    formatversion: '2',
    origin: '*',
    generator: 'search',
    gsrsearch: term,
    gsrlimit: '6',
    prop: 'pageimages',
    piprop: 'thumbnail',
    pithumbsize: '960',
  }).toString();
  const wikiRes = await fetch(wikiUrl.href);
  if (!wikiRes.ok) throw new Error(`Resource service returned ${wikiRes.status}.`);
  const wikiData = await wikiRes.json();
  const pages = (Array.isArray(wikiData?.query?.pages) ? wikiData.query.pages : [])
    .sort((/** @type {any} */ a, /** @type {any} */ b) => (a?.index ?? 0) - (b?.index ?? 0));
  const words = term.toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  for (const page of pages) {
    if (words.some((/** @type {string} */ word) => String(page?.title ?? '').toLocaleLowerCase().includes(word))) {
      pushFilteredPhoto(photos, page?.thumbnail?.source, rejectPattern);
    }
  }
  if (photos.length < 4) await appendCommonsImages(photos, term, rejectPattern);
  return { status: 200, body: { images: photos.slice(0, 4) } };
}

/** @param {Record<string, any>} query */
async function resolveStreetRouteResource(query) {
  const source = typeof query.coords === 'string' ? query.coords : '';
  const points = source.split(';').map((pair) => pair.split(',').map((part) => (part.trim() === '' ? NaN : Number(part))));
  const invalid = points.length < 2 || points.length > 25
    || points.some((pair) => pair.length !== 2 || !Number.isFinite(pair[0]) || !Number.isFinite(pair[1])
      || Math.abs(pair[0]) > 180 || Math.abs(pair[1]) > 90);
  if (invalid) {
    return { status: 400, body: { error: { message: '坐标需包含 2 到 25 组有效的经度、纬度。' } } };
  }
  const coordinates = points.map((pair) => pair.join(',')).join(';');
  const res = await fetch(`https://router.project-osrm.org/route/v1/driving/${coordinates}?overview=full&geometries=geojson&steps=false`);
  const data = res.ok ? await res.json() : {};
  const route = data?.routes?.[0]?.geometry?.coordinates;
  if (!Array.isArray(route) || route.length < 2) throw new Error('No street route was returned.');
  return { status: 200, body: { points: route.map(([lng, lat]) => [lat, lng]) } };
}

async function resolveWhaleUiResource(path, query = {}) {
  const key = JSON.stringify([path, query]);
  const cached = getCachedResource(key);
  if (cached !== undefined) return cached;
  try {
    let result;
    if (path === '/api/wiki') result = await resolveWikiResource(query);
    else if (path === '/api/image-search') result = await resolveImageSearchResource(query);
    else if (path === '/api/street-route') result = await resolveStreetRouteResource(query);
    else return { status: 404, body: { error: { message: '未知的资源路径。' } } };
    if (result.status === 200) setCachedResource(key, result);
    return result;
  } catch (error) {
    return { status: 502, body: { error: { message: error?.message || '资源暂时不可用，请重试。' } } };
  }
}

/** @param {string} filename */
function isSafeDownloadFilename(filename) {
  return filename !== '' && filename.length <= 240
    && !/[<>:"/\\|?*\u0000-\u001f\u007f]/u.test(filename)
    && filename !== '.' && filename !== '..' && !/[. ]$/u.test(filename);
}

/** @param {string} content @returns {{ ok: true, payload: BlobPart } | { ok: false, error: string }} */
function decodeDownloadPayload(content) {
  if (!content.startsWith('data:')) return { ok: true, payload: content };
  const comma = content.indexOf(',');
  if (comma < 0) return { ok: false, error: '下载数据格式无效。' };
  const header = content.slice(0, comma);
  const rawPayload = content.slice(comma + 1);
  const payload = /;base64$/u.test(header)
    ? Uint8Array.from(atob(rawPayload), (character) => character.charCodeAt(0))
    : decodeURIComponent(rawPayload);
  return { ok: true, payload };
}

/** @param {Record<string, any>} data */
function handleWhaleUiDownloadAction(data) {
  try {
    const filename = typeof data.filename === 'string' ? data.filename : '';
    if (!isSafeDownloadFilename(filename)) return { ok: false, error: '下载文件名无效。' };
    const mime = typeof data.mime === 'string' ? data.mime : '';
    if (!/^[\w.+-]+\/[\w.+-]+(?:;[\w=.+ -]+)*$/u.test(mime)) {
      return { ok: false, error: '下载文件类型无效。' };
    }
    const decoded = decodeDownloadPayload(typeof data.content === 'string' ? data.content : '');
    if (!decoded.ok) return decoded;
    const blob = new Blob([decoded.payload], { type: mime });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.append(link);
    try {
      link.click();
    } finally {
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    setToast(`已下载 ${filename}`, { tone: 'success' });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error?.message || '下载失败，请重试。' };
  }
}

/** @param {Record<string, any>} data */
function formatAssistantActionText(data) {
  const parts = [];
  const base = String(data.message || '').trim();
  if (base) parts.push(base);
  if (data.formState !== undefined && data.formState !== null) {
    const serialized = JSON.stringify(data.formState);
    if (serialized && serialized !== '{}') parts.push(`Whale UI form state:\n${serialized}`);
  }
  if (data.context !== undefined && data.context !== null && data.context !== '') {
    const serialized = typeof data.context === 'string' ? data.context : JSON.stringify(data.context);
    if (serialized && serialized !== '{}') parts.push(`Whale UI context:\n${serialized}`);
  }
  return parts.join('\n\n');
}

/** @param {any} entry @param {Record<string, any>} data */
async function handleWhaleUiAssistantAction(entry, data) {
  const text = formatAssistantActionText(data);
  if (!text) return { ok: false, error: '请输入消息内容。' };
  try {
    const result = await invoke(AppCommands.SESSION_SEND_PROMPT, {
      sessionId: entry.sessionId, epoch: entry.epoch, text,
    });
    return result ?? { ok: false, error: '当前会话不可发送消息' };
  } catch (error) {
    return { ok: false, error: error?.message || '发送失败，请重试。' };
  }
}
/** @param {{ sessionId: string, epoch: number }} entry @param {Record<string, any>} data */
async function handleWhaleUiAction(entry, data) {
  const action = data.action;
  if (action === 'clipboard') {
    const ok = await copyText(String(data.text ?? ''), { done: '已复制' });
    return ok ? { ok: true } : { ok: false, error: '无法访问剪贴板，请手动复制。' };
  }
  if (action === 'open-url') {
    try {
      const url = new URL(String(data.url || ''));
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return { ok: false, error: '仅支持打开 HTTP 或 HTTPS 链接。' };
      }
      window.open(url.href, '_blank', 'noopener,noreferrer');
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error?.message || '链接无效，请检查后重试。' };
    }
  }
  if (action === 'download') return handleWhaleUiDownloadAction(data);
  if (action === 'assistant') return handleWhaleUiAssistantAction(entry, data);
  console.warn('[mobile/web/app/whale-ui.js] unsupported interactive component action', String(action));
  return { ok: false, error: '暂不支持此操作' };
}

/** @param {string} instanceId @param {Record<string, any> | undefined} [fallback] */
function initialWhaleUiState(instanceId, fallback = undefined) {
  return readPersistedWhaleUiState(instanceId) ?? whaleUiStateStore.get(instanceId) ?? fallback ?? {};
}

/**
 * @param {any} entry
 * @param {Record<string, any>} data
 */
function handleWhaleUiViewerRequest(entry, data) {
  const requestId = data.requestId;
  if (typeof requestId !== 'string') return;
  if (data.type === 'bundle') {
    const name = String(data.name || '');
    whaleUiHibernation.trackPending(entry, loadWhaleUiBundleBase64(name)
      .then((base64) => { postWhaleUiMessage(entry, { type: 'bundle-response', requestId, name, base64 }); })
      .catch((error) => {
        console.warn('[mobile/web/app/whale-ui.js] interactive component bundle failed', name, error);
        postWhaleUiMessage(entry, {
          type: 'bundle-response',
          requestId,
          name,
          error: '无法加载交互组件，请刷新重试。',
        });
      }));
    return;
  }
  if (data.type === 'resource') {
    const query = data.query && typeof data.query === 'object' ? data.query : {};
    whaleUiHibernation.trackPending(entry, resolveWhaleUiResource(String(data.path || ''), query)
      .then(({ status, body }) => { postWhaleUiMessage(entry, { type: 'resource-response', requestId, status, body }); }));
    return;
  }
  if (data.type === 'action') {
    touchWhaleUiEntry(entry);
    whaleUiHibernation.trackPending(entry, handleWhaleUiAction(entry, data)
      .then((result) => { postWhaleUiMessage(entry, { type: 'action-response', requestId, result }); }));
  }
}

/**
 * @param {any} entry
 * @param {string} instanceId
 * @param {Record<string, any>} data
 */
function applyWhaleUiViewerEvent(entry, instanceId, data) {
  if (data.type === 'ready') {
    entry.state = initialWhaleUiState(instanceId, entry.state);
    entry.ready = true;
    postWhaleUiRender(entry);
    whaleUiHibernation.finishReadyFocus(entry);
    return;
  }
  if (data.type === 'height') {
    whaleUiHibernation.recordHeight(entry, data.height);
    return;
  }
  if (data.type === 'title') {
    const title = typeof data.title === 'string' ? data.title.trim() : '';
    if (title) {
      entry.viewerTitle = title;
      if (!entry.explicitTitle) {
        entry.titleEl.textContent = title;
        whaleUiHibernation.syncTitle(entry);
      }
    }
    return;
  }
  if (data.type === 'state') {
    if (data.state && typeof data.state === 'object' && !Array.isArray(data.state)) {
      entry.state = data.state;
      whaleUiStateStore.set(instanceId, data.state);
      savePersistedWhaleUiState(instanceId, data.state);
      touchWhaleUiEntry(entry);
    }
    return;
  }
  handleWhaleUiViewerRequest(entry, data);
}

/** @param {MessageEvent} event */
function handleWhaleUiWindowMessage(event) {
  const data = event?.data;
  if (!data || typeof data !== 'object' || data.channel !== WHALE_CHANNEL || data.version !== WHALE_VERSION) return;
  const instanceId = typeof data.instanceId === 'string' ? data.instanceId : '';
  const entry = whaleUiInstances.get(instanceId);
  if (!entry || !entry.iframe || event.source !== entry.iframe.contentWindow) return;
  applyWhaleUiViewerEvent(entry, instanceId, data);
}

window.addEventListener('message', handleWhaleUiWindowMessage);

window.addEventListener('online', broadcastWhaleUiContext);
window.addEventListener('offline', broadcastWhaleUiContext);

/**
 * Interactive Whale UI card widget with Preview / Source toggle, copy action,
 * and sandboxed viewer.html iframe that survives live streaming updates.
 */
export function whaleUiCardNode({ cardKey, language = 'whale-ui', program = '', title = '', streaming = false }) {
  const sessionId = state.sessionId || 'local';
  const instanceId = `${sessionId}:${cardKey}`;
  const normalizedLang = normalizeUiLanguage(language);
  const explicitTitle = String(title || UI_FENCE_TITLE.exec(program || '')?.[1] || '').trim();
  const existing = whaleUiInstances.get(instanceId);
  if (existing) {
    const changed = existing.program !== program
      || existing.language !== normalizedLang
      || existing.streaming !== Boolean(streaming);
    existing.program = program;
    existing.language = normalizedLang;
    existing.streaming = Boolean(streaming);
    existing.explicitTitle = explicitTitle;
    existing.cardEl.dataset.streaming = existing.streaming ? 'true' : 'false';
    existing.titleEl.textContent = explicitTitle || existing.viewerTitle || (existing.streaming ? '正在生成交互界面…' : '交互界面');
    existing.sourceCode.textContent = program;
    if (whaleUiHibernation.onCardUpdated(existing, changed) && changed) postWhaleUiRender(existing);
    return existing.cardEl;
  }

  const cardEl = document.createElement('div');
  cardEl.className = 'whale-ui-card md-ui-card';
  cardEl.dataset.mode = 'preview';
  cardEl.dataset.streaming = streaming ? 'true' : 'false';

  const head = document.createElement('div');
  head.className = 'whale-ui-head';

  const titleEl = document.createElement('span');
  titleEl.className = 'whale-ui-title';
  titleEl.textContent = explicitTitle || (streaming ? '正在生成交互界面…' : '交互界面');

  const controls = document.createElement('div');
  controls.className = 'whale-ui-controls';

  const modes = [{ id: 'preview', label: '预览' }, { id: 'source', label: '源码' }];
  const tabs = tabListNode({
    tabs: modes, activeId: 'preview', className: 'whale-ui-tabs', tabClassName: 'whale-ui-tab',
    label: '交互卡片视图', onSelect: (/** @type {string} */ mode) => setMode(mode),
  });

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'whale-ui-copy md-code-copy hidden';
  copyBtn.textContent = '复制';
  copyBtn.setAttribute('aria-label', '复制交互界面源码');

  controls.append(tabs, copyBtn);
  head.append(titleEl, controls);

  const previewWrap = document.createElement('div');
  previewWrap.className = 'whale-ui-preview';

  const sourcePre = document.createElement('pre');
  sourcePre.className = 'whale-ui-source md-code hidden';
  const sourceCode = document.createElement('code');
  sourceCode.textContent = program;
  sourcePre.append(sourceCode);

  cardEl.append(head, previewWrap, sourcePre);

  const entry = {
    sessionId,
    epoch: state.sessionEpoch,
    instanceId,
    cardKey,
    cardEl,
    titleEl,
    iframe: null,
    sourcePre,
    sourceCode,
    previewWrap,
    copyBtn,
    mode: 'preview',
    language: normalizedLang,
    program,
    streaming: Boolean(streaming),
    explicitTitle,
    viewerTitle: '',
    state: initialWhaleUiState(instanceId),
    ready: false,
    hibernated: false,
    lastHeight: DEFAULT_WHALE_UI_HEIGHT,
  };

  const setMode = (mode) => {
    entry.mode = mode;
    const isSource = mode === 'source';
    cardEl.dataset.mode = mode;
    modes.forEach(({ id }, index) => {
      const button = tabs.children[index];
      button.setAttribute('aria-selected', String(id === mode));
      button.tabIndex = id === mode ? 0 : -1;
    });
    previewWrap.classList.toggle('hidden', isSource);
    sourcePre.classList.toggle('hidden', !isSource);
    copyBtn.classList.toggle('hidden', !isSource);
  };

  copyBtn.addEventListener('click', () => {
    void copyText(entry.program, { done: '源码已复制' });
  });
  cardEl.addEventListener('pointerdown', () => {
    if (!entry.hibernated) touchWhaleUiEntry(entry);
  });

  whaleUiInstances.set(instanceId, entry);
  whaleUiHibernation.register(entry);
  return cardEl;
}

export function markdownUiCardNode(block, { cardKey = '', streaming = false } = {}) {
  const title = UI_FENCE_TITLE.exec(block.text || '')?.[1] || '';
  return whaleUiCardNode({
    cardKey: cardKey || `fence:${block.lang}:${(block.text || '').slice(0, 32)}`,
    language: normalizeUiLanguage(block.lang),
    program: block.text || '',
    title,
    streaming: Boolean(block.streaming || streaming),
  });
}
