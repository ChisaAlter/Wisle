/**
 * Persistent store for Wisle-Cloud connection settings and JWT session.
 * Mirrors the localStorage durability contract used by `chisacode/session.js`
 * while keeping cloud credentials strictly isolated from local device secrets.
 */

import { constantTimeEqual } from './cloud-secret.js';
import {
  CLOUD_LINKED_SERVERS_KEY,
  CLOUD_SESSION_KEY,
  CLOUD_SESSIONS_MAP_KEY,
  OFFICIAL_CLOUD_URL,
  WEB_ACCESS_TOKEN_KEY,
  WEB_EPOCH_KEY,
  WEB_REFRESH_TOKEN_KEY,
  WEB_SESSION_RECORD_KEY,
  WEB_USER_KEY,
  buildMobileWsUrl,
  clearWebSessionRecord,
  getCurrentPageOrigin,
  isSameOriginCloudServer,
  isSameUserSummary,
  mergeCloudUserSummary,
  normalizeCloudSpaceSummary,
  normalizeServerUrl,
  normalizeUserSummary,
  pickTrimmed,
  readWebSessionRecord,
  writeWebSessionRecord,
} from './cloud-storage-primitives.js';
import { createWebSessionStorageSync } from './cloud-storage-sync.js';

export {
  CLOUD_LINKED_SERVERS_KEY,
  CLOUD_SESSION_KEY,
  CLOUD_SESSIONS_MAP_KEY,
  OFFICIAL_CLOUD_URL,
  WEB_ACCESS_TOKEN_KEY,
  WEB_EPOCH_KEY,
  WEB_REFRESH_TOKEN_KEY,
  WEB_SESSION_RECORD_KEY,
  WEB_USER_KEY,
  buildMobileWsUrl,
  isSameOriginCloudServer,
  mergeCloudUserSummary,
  normalizeCloudSpaceSummary,
  normalizeServerUrl,
  normalizeUserSummary,
  readWebSessionRecord,
};

const LEGACY_PLACEHOLDER_OFFICIAL_ORIGINS = new Set([
  'https://cloud.wisle.ai',
  'https://cloud.wisle.dev',
]);

/**
 * @typedef {import('./cloud-storage-primitives.js').CloudUserSummary} CloudUserSummary
 * @typedef {import('./cloud-storage-primitives.js').CloudSpaceSummary} CloudSpaceSummary
 * @typedef {import('./cloud-storage-primitives.js').CloudSessionState} CloudSessionState
 */

let monotonicSessionEpochSeed = 0;

/** @param {unknown} raw @returns {number} */
function parseEpochValue(raw) {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

/** @param {unknown} currentEpoch @returns {number} */
function allocateNextSessionEpoch(currentEpoch) {
  const next = Math.max(parseEpochValue(currentEpoch) + 1, monotonicSessionEpochSeed + 1);
  monotonicSessionEpochSeed = next;
  return next;
}

/** @param {unknown} rawOrigin @returns {string} */
function normalizeOriginMapKey(rawOrigin) {
  const candidate = pickTrimmed(rawOrigin);
  if (!candidate) return '';
  try {
    const normalized = normalizeServerUrl(candidate);
    return LEGACY_PLACEHOLDER_OFFICIAL_ORIGINS.has(normalized) ? OFFICIAL_CLOUD_URL : normalized;
  } catch {
    return '';
  }
}

/**
 * @typedef {{
 *   version: 1,
 *   activeOrigin: string,
 *   sessions: Record<string, CloudSessionState>,
 * }} MultiOriginCloudStore
 */

/** @param {unknown} raw @returns {CloudSessionState | null} */
function parseCloudSessionObject(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const parsed = /** @type {Record<string, unknown>} */ (raw);
  const { serverOrigin, serverMode } = resolveStoredServer(parsed.serverOrigin, parsed.serverMode);
  const spaces = normalizeSpaces(parsed.spaces);
  const accountHubSpaceId = pickTrimmed(parsed.accountHubSpaceId);
  const activeSpaceId = pickTrimmed(parsed.activeSpaceId) || accountHubSpaceId || (spaces[0]?.id || '');
  return {
    serverOrigin,
    serverMode,
    serverDisplayName: pickTrimmed(parsed.serverDisplayName),
    serverId: pickTrimmed(parsed.serverId),
    accessToken: pickTrimmed(parsed.accessToken),
    refreshToken: pickTrimmed(parsed.refreshToken),
    expiresAtMs: resolveExpiresAt(parsed.expiresAtMs, null),
    activeSpaceId,
    ...(accountHubSpaceId ? { accountHubSpaceId } : {}),
    user: normalizeUserSummary(parsed.user),
    spaces,
    serverCapabilities: parsed.serverCapabilities && typeof parsed.serverCapabilities === 'object' && !Array.isArray(parsed.serverCapabilities)
      ? /** @type {Record<string, boolean>} */ (parsed.serverCapabilities)
      : null,
    savedAt: Number(parsed.savedAt) || 0,
    sessionEpoch: parseEpochValue(parsed.sessionEpoch),
  };
}

/**
 * @param {Storage | null | undefined} storage
 * @param {MultiOriginCloudStore} mapStore
 */
function writeMultiOriginStore(storage, mapStore) {
  if (!storage || typeof storage.setItem !== 'function') return;
  try {
    storage.setItem(CLOUD_SESSIONS_MAP_KEY, JSON.stringify(mapStore));
  } catch { /* ignore storage quota/write errors */ }
}

/** @param {string} rawMap @returns {MultiOriginCloudStore | null} */
function parseStoredSessionsMap(rawMap) {
  const parsed = JSON.parse(rawMap);
  if (!parsed || typeof parsed !== 'object' || !parsed.sessions || typeof parsed.sessions !== 'object') return null;
  /** @type {Record<string, CloudSessionState>} */
  const sessions = {};
  for (const [rawKey, rawVal] of Object.entries(parsed.sessions)) {
    const entry = parseCloudSessionObject(rawVal);
    const key = normalizeOriginMapKey(entry?.serverOrigin || rawKey);
    if (entry && key) sessions[key] = { ...entry, serverOrigin: key };
  }
  return { version: 1, activeOrigin: normalizeOriginMapKey(parsed.activeOrigin), sessions };
}

/** @param {Storage} storage @param {boolean} migrate @returns {{ store: MultiOriginCloudStore, migrated: boolean }} */
function readLegacySingleSessionStore(storage, migrate) {
  /** @type {MultiOriginCloudStore} */
  const empty = { version: 1, activeOrigin: '', sessions: {} };
  const legacyRaw = storage.getItem(CLOUD_SESSION_KEY);
  if (!legacyRaw) return { store: empty, migrated: false };
  const legacy = parseCloudSessionJson(legacyRaw);
  const key = normalizeOriginMapKey(legacy.serverOrigin);
  if (!key) return { store: empty, migrated: false };
  const hasToken = Boolean(legacy.accessToken);
  /** @type {MultiOriginCloudStore} */
  const migratedStore = { version: 1, activeOrigin: hasToken ? key : '', sessions: hasToken ? { [key]: legacy } : {} };
  if (migrate && hasToken) writeMultiOriginStore(storage, migratedStore);
  return { store: migratedStore, migrated: Boolean(migrate && hasToken) };
}

/** @param {Storage | null | undefined} storage @param {{ migrate?: boolean }} [opts] @returns {{ store: MultiOriginCloudStore, migrated: boolean }} */
function readMultiOriginStore(storage, { migrate = true } = {}) {
  /** @type {MultiOriginCloudStore} */
  const empty = { version: 1, activeOrigin: '', sessions: {} };
  if (!storage || typeof storage.getItem !== 'function') return { store: empty, migrated: false };
  try {
    const rawMap = storage.getItem(CLOUD_SESSIONS_MAP_KEY);
    const mapStore = rawMap ? parseStoredSessionsMap(rawMap) : null;
    if (mapStore) return { store: mapStore, migrated: false };
  } catch { /* fall back to legacy migration */ }
  try {
    return readLegacySingleSessionStore(storage, migrate);
  } catch {
    return { store: empty, migrated: false };
  }
}

/**
 * Sync one session entry into the multi-origin map without touching other origins.
 * @param {Storage | null | undefined} storage
 * @param {CloudSessionState} state
 * @param {{ setActive?: boolean }} [opts]
 */
function upsertMultiOriginSession(storage, state, { setActive = true } = {}) {
  if (!storage || typeof storage.setItem !== 'function') return;
  const key = normalizeOriginMapKey(state.serverOrigin);
  if (!key) return;
  const { store } = readMultiOriginStore(storage);
  if (state.accessToken) {
    store.sessions[key] = { ...state, serverOrigin: key };
    if (setActive) store.activeOrigin = key;
  } else {
    delete store.sessions[key];
    if (setActive && store.activeOrigin === key) store.activeOrigin = '';
  }
  writeMultiOriginStore(storage, store);
}

/** @param {Storage | null | undefined} storage @param {CloudSessionState} state @returns {CloudSessionState} */
function ensurePositiveSessionEpoch(storage, state) {
  if (!state.accessToken || state.sessionEpoch > 0) return state;
  const upgraded = { ...state, sessionEpoch: allocateNextSessionEpoch(0) };
  try { storage?.setItem?.(CLOUD_SESSION_KEY, JSON.stringify(upgraded)); } catch { /* ignore */ }
  upsertMultiOriginSession(storage, upgraded, { setActive: true });
  return upgraded;
}

/**
 * @param {unknown} spaces
 * @returns {CloudSpaceSummary[]}
 */
function normalizeSpaces(spaces) {
  if (!Array.isArray(spaces)) return [];
  const seen = new Set();
  /** @type {CloudSpaceSummary[]} */
  const out = [];
  for (const item of spaces) {
    const normalized = normalizeCloudSpaceSummary(item);
    if (!normalized || seen.has(normalized.id)) continue;
    seen.add(normalized.id);
    out.push(normalized);
  }
  return out;
}

/**
 * @param {unknown} value
 * @param {number | null} fallback
 * @returns {number | null}
 */
function resolveExpiresAt(value, fallback) {
  if (value === null) return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return fallback;
}

/** @returns {CloudSessionState} */
function emptyCloudState() {
  return {
    serverOrigin: OFFICIAL_CLOUD_URL,
    serverMode: 'official',
    serverDisplayName: 'Wisle Cloud',
    serverId: '',
    accessToken: '',
    refreshToken: '',
    expiresAtMs: null,
    activeSpaceId: '',
    accountHubSpaceId: '',
    user: null,
    spaces: [],
    serverCapabilities: null,
    savedAt: 0,
    sessionEpoch: 0,
  };
}

/**
 * @param {unknown} rawOrigin
 * @param {unknown} rawMode
 * @returns {{ serverOrigin: string, serverMode: 'official' | 'self-hosted' }}
 */
function resolveStoredServer(rawOrigin, rawMode) {
  let serverOrigin = OFFICIAL_CLOUD_URL;
  let migratedLegacy = false;
  const candidate = pickTrimmed(rawOrigin);
  if (candidate) {
    try {
      const normalized = normalizeServerUrl(candidate);
      if (LEGACY_PLACEHOLDER_OFFICIAL_ORIGINS.has(normalized)) {
        serverOrigin = OFFICIAL_CLOUD_URL;
        migratedLegacy = true;
      } else {
        serverOrigin = normalized;
      }
    } catch {
      serverOrigin = OFFICIAL_CLOUD_URL;
    }
  }
  if (migratedLegacy) {
    return { serverOrigin: OFFICIAL_CLOUD_URL, serverMode: 'official' };
  }
  if (rawMode === 'official' || rawMode === 'self-hosted') {
    return { serverOrigin, serverMode: rawMode };
  }
  return {
    serverOrigin,
    serverMode: serverOrigin === OFFICIAL_CLOUD_URL ? 'official' : 'self-hosted',
  };
}

/**
 * @param {string} raw
 * @returns {CloudSessionState}
 */
function parseCloudSessionJson(raw) {
  return parseCloudSessionObject(JSON.parse(raw)) || emptyCloudState();
}

/**
 * @param {Storage | null | undefined} storage
 * @param {string} pageOrigin
 * @param {{ origin?: string } | null | undefined} locationLike
 * @param {string | null} rawStored
 * @param {CloudSessionState} state
 * @param {ReturnType<typeof readWebSessionRecord>} webRec
 * @returns {CloudSessionState}
 */
function bootstrapSameOriginWebSession(storage, pageOrigin, locationLike, rawStored, state, webRec) {
  // Do not hijack an explicit self-hosted config pointing to another origin.
  if (rawStored && !isSameOriginCloudServer(state.serverOrigin, locationLike)) {
    return state;
  }
  if (!webRec.accessToken) return state;
  /** @type {'official' | 'self-hosted'} */
  const serverMode = pageOrigin === OFFICIAL_CLOUD_URL ? 'official' : 'self-hosted';
  const keepDisplayName = Boolean(
    rawStored && isSameOriginCloudServer(state.serverOrigin, locationLike) && state.serverDisplayName,
  );
  /** @type {CloudSessionState} */
  const bootstrapped = {
    ...state,
    serverOrigin: pageOrigin,
    serverMode,
    serverDisplayName: keepDisplayName ? state.serverDisplayName : (serverMode === 'official' ? 'Wisle Cloud' : pageOrigin),
    accessToken: webRec.accessToken,
    refreshToken: webRec.refreshToken,
    user: webRec.user,
    savedAt: state.savedAt || Date.now(),
    sessionEpoch: allocateNextSessionEpoch(state.sessionEpoch),
  };
  try { storage?.setItem?.(CLOUD_SESSION_KEY, JSON.stringify(bootstrapped)); } catch { /* ignore storage write errors during read bootstrap */ }
  upsertMultiOriginSession(storage, bootstrapped, { setActive: true });
  return bootstrapped;
}

/**
 * @param {Storage | null | undefined} storage
 * @param {CloudSessionState} state
 * @returns {CloudSessionState}
 */
function clearReconciledWebSession(storage, state) {
  /** @type {CloudSessionState} */
  const cleaned = {
    ...state,
    accessToken: '',
    refreshToken: '',
    expiresAtMs: null,
    activeSpaceId: '',
    accountHubSpaceId: '',
    user: null,
    spaces: [],
    serverCapabilities: null,
    savedAt: 0,
    sessionEpoch: allocateNextSessionEpoch(state.sessionEpoch),
  };
  try {
    storage?.removeItem?.(CLOUD_LINKED_SERVERS_KEY);
    storage?.setItem?.(CLOUD_SESSION_KEY, JSON.stringify(cleaned));
  } catch { /* ignore */ }
  upsertMultiOriginSession(storage, cleaned, { setActive: true });
  return cleaned;
}

/**
 * @param {CloudSessionState} state
 * @param {ReturnType<typeof readWebSessionRecord>} webRec
 * @param {string} nextRefresh
 * @returns {boolean}
 */
function hasSameWebTokens(state, webRec, nextRefresh) {
  return constantTimeEqual(webRec.accessToken, state.accessToken)
    && constantTimeEqual(nextRefresh, state.refreshToken);
}

/** @param {CloudSessionState} state @param {{ refreshToken: string }} webRec @param {boolean} accountSwitched @returns {number} */
function resolveSyncedEpoch(state, webRec, accountSwitched) {
  const shouldBump = accountSwitched || state.sessionEpoch <= 0 || (!webRec.refreshToken && Boolean(state.refreshToken));
  return shouldBump ? allocateNextSessionEpoch(state.sessionEpoch) : state.sessionEpoch;
}

/**
 * @param {Storage | null | undefined} storage
 * @param {CloudSessionState} state
 * @param {ReturnType<typeof readWebSessionRecord>} webRec
 * @returns {CloudSessionState}
 */
function syncExistingSameOriginWebSession(storage, state, webRec) {
  if (!webRec.accessToken) return state;
  const accountSwitched = Boolean(webRec.user?.id && state.user?.id && webRec.user.id !== state.user.id);
  const nextUser = accountSwitched ? webRec.user : (webRec.user ? mergeCloudUserSummary(state.user, webRec.user) : state.user);
  const nextRefresh = webRec.refreshToken || (accountSwitched ? '' : state.refreshToken);
  if (!accountSwitched && state.sessionEpoch > 0 && hasSameWebTokens(state, webRec, nextRefresh) && isSameUserSummary(state.user, nextUser)) return state;
  /** @type {CloudSessionState} */
  const merged = {
    ...state,
    accessToken: webRec.accessToken,
    refreshToken: nextRefresh,
    ...(accountSwitched ? { expiresAtMs: null, activeSpaceId: '', accountHubSpaceId: '', spaces: [] } : {}),
    user: nextUser,
    savedAt: Date.now(),
    sessionEpoch: resolveSyncedEpoch(state, webRec, accountSwitched),
  };
  try { storage?.setItem?.(CLOUD_SESSION_KEY, JSON.stringify(merged)); } catch { /* ignore */ }
  upsertMultiOriginSession(storage, merged, { setActive: true });
  return merged;
}

/**
 * @param {Storage | null | undefined} storage
 * @param {{ origin?: string } | null | undefined} locationLike
 * @param {string | null} rawStored
 * @param {CloudSessionState} state
 * @returns {CloudSessionState}
 */
function reconcileSameOriginWebSession(storage, locationLike, rawStored, state) {
  const pageOrigin = getCurrentPageOrigin(locationLike);
  if (!pageOrigin) return state;
  const webRec = readWebSessionRecord(storage);

  if (!state.accessToken) {
    return bootstrapSameOriginWebSession(storage, pageOrigin, locationLike, rawStored, state, webRec);
  }
  if (!isSameOriginCloudServer(state.serverOrigin, locationLike)) {
    return state;
  }
  // If website explicitly recorded a logged-out session record, mirror logout to same-origin mobile session.
  if (webRec.hasRecord && !webRec.accessToken && !webRec.refreshToken) {
    return clearReconciledWebSession(storage, state);
  }
  return syncExistingSameOriginWebSession(storage, state, webRec);
}

/**
 * @param {Storage | null | undefined} [storage]
 * @param {{ bootstrapWebSession?: boolean, location?: { origin?: string } | null }} [options]
 * @returns {CloudSessionState}
 */
export function loadCloudState(storage = globalThis.localStorage, options = {}) {
  if (!storage || typeof storage.getItem !== 'function') return emptyCloudState();
  const { bootstrapWebSession = true, location: locationLike = globalThis.location } = options;
  try {
    const { store: mapStore } = readMultiOriginStore(storage);
    const raw = storage.getItem(CLOUD_SESSION_KEY);
    const activeFromMap = mapStore.activeOrigin ? mapStore.sessions[mapStore.activeOrigin] : null;
    const baseState = activeFromMap || (raw ? parseCloudSessionJson(raw) : emptyCloudState());
    const parsed = ensurePositiveSessionEpoch(storage, baseState);
    const hasExplicitRecord = Boolean(raw || activeFromMap);
    return bootstrapWebSession ? reconcileSameOriginWebSession(storage, locationLike, hasExplicitRecord ? (raw || '{}') : null, parsed) : parsed;
  } catch { return emptyCloudState(); }
}

/**
 * Load an authenticated Wisle-Cloud session, or null when signed out.
 * @param {Storage | null | undefined} [storage]
 * @param {{ bootstrapWebSession?: boolean, location?: { origin?: string } | null }} [options]
 * @returns {CloudSessionState | null}
 */
export function loadCloudSession(storage = globalThis.localStorage, options = {}) {
  const state = loadCloudState(storage, options);
  if (!state.serverOrigin || !state.accessToken) return null;
  return state;
}

/**
 * Load all authenticated saved Wisle-Cloud sessions across origins (active origin first,
 * then most recently saved). Automatically migrates legacy single-session storage.
 * @param {Storage | null | undefined} [storage]
 * @param {{ bootstrapWebSession?: boolean, location?: { origin?: string } | null }} [options]
 * @returns {CloudSessionState[]}
 */
export function loadAllCloudSessions(storage = globalThis.localStorage, options = {}) {
  if (!storage || typeof storage.getItem !== 'function') return [];
  if (options.bootstrapWebSession !== false) {
    loadCloudState(storage, options);
  }
  const { store } = readMultiOriginStore(storage);
  return Object.values(store.sessions)
    .filter((entry) => Boolean(entry?.serverOrigin && entry?.accessToken))
    .sort((a, b) => {
      if (a.serverOrigin === store.activeOrigin) return -1;
      if (b.serverOrigin === store.activeOrigin) return 1;
      return (Number(b.savedAt) || 0) - (Number(a.savedAt) || 0);
    });
}

/**
 * Pure read-only lookup of a saved authenticated session by normalized origin.
 * Never mutates storage or activates epoch-0 entries.
 * @param {string} origin
 * @param {Storage | null | undefined} [storage]
 * @returns {CloudSessionState | null}
 */
export function loadCloudSessionForOrigin(origin, storage = globalThis.localStorage) {
  const key = normalizeOriginMapKey(origin);
  if (!key || !storage || typeof storage.getItem !== 'function') return null;
  const { store } = readMultiOriginStore(storage, { migrate: false });
  const found = store.sessions[key];
  if (!found || !found.accessToken) return null;
  return found;
}

/**
 * Switch the active cloud origin to an already-saved session WITHOUT overwriting or
 * discarding credentials for any other saved origin.
 * @param {string} origin
 * @param {Storage | null | undefined} [storage]
 * @param {{ syncWebSession?: boolean, location?: { origin?: string } | null }} [options]
 * @returns {CloudSessionState | null}
 */
export function switchActiveCloudOrigin(origin, storage = globalThis.localStorage, options = {}) {
  const key = normalizeOriginMapKey(origin);
  if (!key || !storage || typeof storage.getItem !== 'function') return null;
  const { store } = readMultiOriginStore(storage);
  const target = store.sessions[key];
  if (!target || !target.accessToken) return null;
  const activated = ensurePositiveSessionEpoch(storage, { ...target, serverOrigin: key, savedAt: Date.now() });
  store.activeOrigin = key;
  store.sessions[key] = activated;
  writeMultiOriginStore(storage, store);
  if (typeof storage.setItem === 'function') {
    storage.setItem(CLOUD_SESSION_KEY, JSON.stringify(activated));
    const { syncWebSession = true, location: locationLike = globalThis.location } = options;
    if (syncWebSession && isSameOriginCloudServer(activated.serverOrigin, locationLike)) {
      writeWebSessionRecord(storage, activated, { newSession: false });
    }
  }
  return activated;
}

/**
 * @param {Record<string, unknown>} patch
 * @param {CloudSessionState} current
 * @returns {{ serverOrigin: string, serverMode: 'official' | 'self-hosted' }}
 */
function resolveMergedServer(patch, current) {
  const rawOrigin = typeof patch.serverOrigin === 'string' ? patch.serverOrigin : current.serverOrigin;
  const normalized = normalizeServerUrl(rawOrigin || OFFICIAL_CLOUD_URL);
  const migratedLegacy = LEGACY_PLACEHOLDER_OFFICIAL_ORIGINS.has(normalized);
  const serverOrigin = migratedLegacy ? OFFICIAL_CLOUD_URL : normalized;
  const rawMode = patch.serverMode;
  const serverMode = migratedLegacy
    ? 'official'
    : (rawMode === 'official' || rawMode === 'self-hosted'
      ? rawMode
      : (serverOrigin === OFFICIAL_CLOUD_URL ? 'official' : 'self-hosted'));
  return { serverOrigin, serverMode };
}

/**
 * @param {{
 *   safePatch: Record<string, unknown>,
 *   current: CloudSessionState,
 *   sameServer: boolean,
 *   nextUser: CloudUserSummary | null,
 *   nextAccess: string,
 *   nextRefresh: string,
 *   options: { newSession?: boolean },
 * }} ctx
 * @returns {{ sessionEpoch: number, isNewAuthSession: boolean }}
 */
function resolveNextSessionEpoch({ safePatch, current, sameServer, nextUser, nextAccess, nextRefresh, options }) {
  if (!nextAccess) return { sessionEpoch: 0, isNewAuthSession: false };
  const sameUser = !current.user?.id || !nextUser?.id || current.user.id === nextUser.id;
  const clearedRefreshOnLogin = Object.prototype.hasOwnProperty.call(safePatch, 'refreshToken')
    && nextRefresh === ''
    && (!current.accessToken || !constantTimeEqual(nextAccess, current.accessToken) || Boolean(current.refreshToken));
  const explicitNewSession = Boolean(options?.newSession || safePatch.newSession);
  const isNewAuthSession = explicitNewSession || !current.accessToken || !sameServer || !sameUser || clearedRefreshOnLogin;
  const explicitEpoch = parseEpochValue(safePatch.sessionEpoch);
  const sessionEpoch = isNewAuthSession
    ? allocateNextSessionEpoch(current.sessionEpoch)
    : (explicitEpoch || current.sessionEpoch || allocateNextSessionEpoch(0));
  return { sessionEpoch, isNewAuthSession };
}

/** @param {Record<string, unknown>} safePatch @param {CloudSessionState} current @param {boolean} sameServer */
function resolveNextCapabilities(safePatch, current, sameServer) {
  if (safePatch.serverCapabilities === undefined) return sameServer ? (current.serverCapabilities ?? null) : null;
  const raw = safePatch.serverCapabilities;
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? /** @type {Record<string, boolean>} */ (raw) : null;
}

/**
 * @param {Record<string, unknown>} safePatch
 * @param {CloudSessionState} current
 * @param {{ newSession?: boolean }} [options]
 * @returns {{ next: CloudSessionState, sameServer: boolean, isNewAuthSession: boolean }}
 */
function buildNextCloudSession(safePatch, current, options = {}) {
  const { serverOrigin, serverMode } = resolveMergedServer(safePatch, current);
  const spaces = safePatch.spaces !== undefined ? normalizeSpaces(safePatch.spaces) : current.spaces;
  const nextActive = typeof safePatch.activeSpaceId === 'string' ? safePatch.activeSpaceId.trim() : current.activeSpaceId;
  const sameServer = serverOrigin === current.serverOrigin;
  const nextHubSpaceId = typeof safePatch.accountHubSpaceId === 'string'
    ? safePatch.accountHubSpaceId.trim()
    : (sameServer ? pickTrimmed(current.accountHubSpaceId) : '');
  const nextUser = safePatch.user !== undefined
    ? (sameServer ? mergeCloudUserSummary(current.user, safePatch.user) : normalizeUserSummary(safePatch.user))
    : current.user;
  const nextAccess = pickTrimmed(safePatch.accessToken, current.accessToken);
  const nextRefresh = pickTrimmed(safePatch.refreshToken, current.refreshToken);
  const { sessionEpoch, isNewAuthSession } = resolveNextSessionEpoch({
    safePatch, current, sameServer, nextUser, nextAccess, nextRefresh, options,
  });
  /** @type {CloudSessionState} */
  const next = {
    serverOrigin,
    serverMode,
    serverDisplayName: pickTrimmed(safePatch.serverDisplayName, current.serverDisplayName),
    serverId: pickTrimmed(safePatch.serverId, current.serverId),
    accessToken: nextAccess,
    refreshToken: nextRefresh,
    expiresAtMs: resolveExpiresAt(safePatch.expiresAtMs, current.expiresAtMs),
    activeSpaceId: nextActive || nextHubSpaceId || spaces[0]?.id || '',
    ...(nextHubSpaceId ? { accountHubSpaceId: nextHubSpaceId } : {}),
    user: nextUser,
    spaces,
    serverCapabilities: resolveNextCapabilities(safePatch, current, sameServer),
    savedAt: typeof safePatch.savedAt === 'number' && Number.isFinite(safePatch.savedAt) ? safePatch.savedAt : Date.now(),
    sessionEpoch,
  };
  return { next, sameServer, isNewAuthSession };
}

/**
 * @param {Storage} storage
 * @param {CloudSessionState} activeCurrent
 * @param {CloudSessionState} next
 * @param {boolean} sameServer
 * @param {boolean} isNewAuthSession
 * @param {{ origin?: string } | null | undefined} locationLike
 */
function mirrorSavedWebSession(storage, activeCurrent, next, sameServer, isNewAuthSession, locationLike) {
  if (!next.accessToken || !isSameOriginCloudServer(next.serverOrigin, locationLike)) return;
  const userChanged = Boolean(activeCurrent.user?.id && next.user?.id && activeCurrent.user.id !== next.user.id);
  const accountChanged = !activeCurrent.accessToken || !sameServer || userChanged;
  writeWebSessionRecord(storage, next, { newSession: accountChanged || isNewAuthSession });
}

/**
 * Persist/merge Wisle-Cloud session fields into the multi-origin map (keyed by
 * normalized `serverOrigin`) without overwriting sessions belonging to other origins.
 * Pass `{ setActive: false }` to update an inactive origin's map entry in place
 * without changing `activeOrigin` or overwriting `CLOUD_SESSION_KEY`.
 * @param {Record<string, unknown>} patch
 * @param {Storage | null | undefined} [storage]
 * @param {{ syncWebSession?: boolean, newSession?: boolean, setActive?: boolean, location?: { origin?: string } | null }} [options]
 * @returns {CloudSessionState}
 */
export function saveCloudSession(patch, storage = globalThis.localStorage, options = {}) {
  const { syncWebSession = true, setActive = true, location: locationLike = globalThis.location } = options;
  const safePatch = patch && typeof patch === 'object' ? patch : {};
  const activeCurrent = loadCloudState(storage, { bootstrapWebSession: false, location: locationLike });
  const targetOriginKey = typeof safePatch.serverOrigin === 'string' ? normalizeOriginMapKey(safePatch.serverOrigin) : '';
  const current = (targetOriginKey && loadCloudSessionForOrigin(targetOriginKey, storage)) || activeCurrent;
  const { next, sameServer, isNewAuthSession } = buildNextCloudSession(safePatch, current, options);
  if (storage && typeof storage.setItem === 'function') {
    const activeKey = normalizeOriginMapKey(activeCurrent.serverOrigin);
    const nextKey = normalizeOriginMapKey(next.serverOrigin);
    const touchesActive = Boolean(setActive || (activeCurrent.accessToken && activeKey && activeKey === nextKey));
    upsertMultiOriginSession(storage, next, { setActive: Boolean(setActive) });
    if (touchesActive) {
      storage.setItem(CLOUD_SESSION_KEY, JSON.stringify(next));
      if (syncWebSession) mirrorSavedWebSession(storage, activeCurrent, next, sameServer, isNewAuthSession, locationLike);
    }
  }
  return next;
}

/**
 * Update the persisted active Space ID for an existing cloud session.
 * @param {string} spaceId
 * @param {Storage | null | undefined} [storage]
 * @returns {CloudSessionState}
 */
export function setActiveCloudSpace(spaceId, storage = globalThis.localStorage) {
  const trimmed = String(spaceId || '').trim();
  if (!trimmed) return loadCloudState(storage);
  return saveCloudSession({ activeSpaceId: trimmed }, storage, { syncWebSession: false });
}

/**
 * Merge an updated Space summary (for example after changing sandboxMachineSize)
 * into the persisted cloud session when present.
 * @param {unknown} space
 * @param {Storage | null | undefined} [storage]
 * @returns {CloudSessionState | null}
 */
export function updateStoredCloudSpace(space, storage = globalThis.localStorage) {
  const normalized = normalizeCloudSpaceSummary(space);
  const current = loadCloudSession(storage);
  if (!normalized || !current) return current;
  let found = false;
  const nextSpaces = current.spaces.map((item) => {
    if (item.id !== normalized.id) return item;
    found = true;
    return { ...item, ...normalized, name: normalized.name || item.name, role: normalized.role || item.role };
  });
  if (!found) nextSpaces.push(normalized);
  return saveCloudSession({ spaces: nextSpaces }, storage, { syncWebSession: false });
}

/**
 * @param {Storage} storage
 * @param {CloudSessionState} current
 * @param {boolean} syncWebSession
 * @param {{ origin?: string } | null | undefined} locationLike
 */
function clearAllCloudSessions(storage, current, syncWebSession, locationLike) {
  if (typeof storage.removeItem === 'function') {
    storage.removeItem(CLOUD_SESSIONS_MAP_KEY);
    storage.removeItem(CLOUD_LINKED_SERVERS_KEY);
    storage.removeItem(CLOUD_SESSION_KEY);
  }
  if (syncWebSession && isSameOriginCloudServer(current.serverOrigin, locationLike)) clearWebSessionRecord(storage);
}

/**
 * @param {Storage} storage
 * @param {CloudSessionState} current
 * @param {boolean} keepServer
 * @returns {CloudSessionState | null}
 */
function finalizeClearedActiveSession(storage, current, keepServer) {
  if (!keepServer) {
    storage.removeItem?.(CLOUD_SESSION_KEY);
    return null;
  }
  const cleaned = {
    ...emptyCloudState(),
    serverOrigin: current.serverOrigin,
    serverMode: current.serverMode,
    serverDisplayName: current.serverDisplayName,
    serverId: current.serverId,
    sessionEpoch: allocateNextSessionEpoch(current.sessionEpoch),
  };
  storage.setItem?.(CLOUD_SESSION_KEY, JSON.stringify(cleaned));
  return cleaned;
}

/** @param {Storage} storage @param {string} targetKey */
function removeOriginFromMap(storage, targetKey) {
  if (!targetKey) return;
  const { store } = readMultiOriginStore(storage);
  delete store.sessions[targetKey];
  if (store.activeOrigin === targetKey) store.activeOrigin = '';
  writeMultiOriginStore(storage, store);
}

/** @param {Storage} storage @param {string} targetKey @param {string} origin @param {CloudSessionState} current */
function shouldClearLinkedServersCache(storage, targetKey, origin, current) {
  if (targetKey === OFFICIAL_CLOUD_URL) return true;
  const targetSession = targetKey ? loadCloudSessionForOrigin(targetKey, storage) : null;
  if (targetSession?.serverMode === 'official') return true;
  return !origin && current.serverMode === 'official';
}

/**
 * Clear stored Wisle-Cloud JWT and user credentials on logout.
 * @param {Storage | null | undefined} [storage]
 * @param {{ keepServer?: boolean, syncWebSession?: boolean, origin?: string, all?: boolean, location?: { origin?: string } | null }} [options]
 * @returns {CloudSessionState | null}
 */
export function clearCloudSession(storage = globalThis.localStorage, options = {}) {
  const { keepServer = false, syncWebSession = true, origin = '', all = false, location: locationLike = globalThis.location } = options;
  if (!storage) return null;
  const current = loadCloudState(storage, { bootstrapWebSession: false, location: locationLike });
  if (all) {
    clearAllCloudSessions(storage, current, syncWebSession, locationLike);
    return null;
  }
  const activeKey = normalizeOriginMapKey(current.serverOrigin);
  const targetKey = normalizeOriginMapKey(origin) || activeKey;
  const clearLinkedCache = shouldClearLinkedServersCache(storage, targetKey, origin, current);
  removeOriginFromMap(storage, targetKey);
  if (clearLinkedCache) storage.removeItem?.(CLOUD_LINKED_SERVERS_KEY);
  if (syncWebSession && targetKey && isSameOriginCloudServer(targetKey, locationLike)) clearWebSessionRecord(storage);
  if (origin && targetKey !== activeKey) return current;
  return finalizeClearedActiveSession(storage, current, keepServer);
}

export const subscribeWebSessionStorageSync = createWebSessionStorageSync({
  loadCloudState,
  loadCloudSession,
  saveCloudSession,
  clearCloudSession,
});
