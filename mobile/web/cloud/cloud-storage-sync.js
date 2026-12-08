import {
  CLOUD_LINKED_SERVERS_KEY,
  CLOUD_SESSION_KEY,
  OFFICIAL_CLOUD_URL,
  clearCloudSession,
  getCurrentPageOrigin,
  isSameOriginCloudServer,
  isSameUserSummary,
  loadCloudSession,
  loadCloudState,
  mergeCloudUserSummary,
  normalizeUserSummary,
  pickTrimmed,
  saveCloudSession,
} from './cloud-store.js';
import { constantTimeEqual } from './cloud-secret.js';

export const WEB_SESSION_RECORD_KEY = 'wisle_web_session_record';
export const WEB_ACCESS_TOKEN_KEY = 'wisle_web_access_token';
export const WEB_REFRESH_TOKEN_KEY = 'wisle_web_refresh_token';
export const WEB_USER_KEY = 'wisle_web_user';
export const WEB_EPOCH_KEY = 'wisle_web_session_epoch';
const WEB_SESSION_KEYS = new Set([
  WEB_SESSION_RECORD_KEY,
  WEB_ACCESS_TOKEN_KEY,
  WEB_REFRESH_TOKEN_KEY,
  WEB_USER_KEY,
  WEB_EPOCH_KEY,
]);

/**
 * @typedef {import('./cloud-store.js').CloudSessionState} CloudSessionState
 * @typedef {import('./cloud-store.js').CloudUserSummary} CloudUserSummary
 * @typedef {{
 *   onLogout?: (info: { reason: string, previousSession: CloudSessionState | null }) => void,
 *   onSessionUpdated?: (session: CloudSessionState, info: {
 *     source: 'web-storage' | 'cloud-storage',
 *     userChanged: boolean,
 *     tokenChanged: boolean,
 *     accountChanged: boolean,
 *   }) => void,
 * }} StorageSyncHandlers
 */

/** @returns {string} */
function generateWebSessionEpoch() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `ep_${globalThis.crypto.randomUUID()}`;
  }
  return `ep_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Read Wisle-Site `WisleSession` storage keys (`wisle_web_session_record` with split-key fallback).
 * @param {Storage | null | undefined} storage
 * @returns {{
 *   exists: boolean,
 *   hasRecord: boolean,
 *   epoch: string,
 *   accessToken: string,
 *   refreshToken: string,
 *   user: CloudUserSummary | null,
 * }}
 */
export function readWebSessionRecord(storage = globalThis.localStorage) {
  if (!storage || typeof storage.getItem !== 'function') {
    return { exists: false, hasRecord: false, epoch: '', accessToken: '', refreshToken: '', user: null };
  }
  try {
    const rawRecord = storage.getItem(WEB_SESSION_RECORD_KEY);
    if (rawRecord) {
      const parsed = JSON.parse(rawRecord);
      if (parsed && typeof parsed === 'object' && parsed.v === 1 && typeof parsed.epoch === 'string') {
        return {
          exists: true,
          hasRecord: true,
          epoch: parsed.epoch,
          accessToken: pickTrimmed(parsed.accessToken),
          refreshToken: pickTrimmed(parsed.refreshToken),
          user: normalizeUserSummary(parsed.user),
        };
      }
    }
  } catch {
    /* Fall back to legacy split keys if primary record is unreadable. */
  }
  const accessToken = pickTrimmed(storage.getItem(WEB_ACCESS_TOKEN_KEY));
  const refreshToken = pickTrimmed(storage.getItem(WEB_REFRESH_TOKEN_KEY));
  const epoch = pickTrimmed(storage.getItem(WEB_EPOCH_KEY));
  let user = null;
  try {
    const rawUser = storage.getItem(WEB_USER_KEY);
    if (rawUser) user = normalizeUserSummary(JSON.parse(rawUser));
  } catch {
    user = null;
  }
  const exists = Boolean(accessToken || refreshToken || user || epoch);
  return {
    exists,
    hasRecord: false,
    epoch: epoch || (accessToken || refreshToken ? 'ep_default' : ''),
    accessToken,
    refreshToken,
    user,
  };
}

/**
 * Mirror a same-origin mobile cloud session into `WisleSession` keys atomically.
 * @param {Storage | null | undefined} storage
 * @param {CloudSessionState} state
 * @param {{ newSession?: boolean }} [opts]
 */
export function writeWebSessionRecord(storage, state, { newSession = false } = {}) {
  if (!storage || typeof storage.setItem !== 'function') return;
  const cur = readWebSessionRecord(storage);
  const epoch = newSession || !cur.epoch ? generateWebSessionEpoch() : cur.epoch;
  const normalized = {
    v: 1,
    epoch,
    accessToken: state.accessToken || '',
    refreshToken: state.refreshToken || '',
    user: state.user ?? null,
  };
  storage.setItem(WEB_SESSION_RECORD_KEY, JSON.stringify(normalized));
  if (normalized.epoch) storage.setItem(WEB_EPOCH_KEY, normalized.epoch);
  else storage.removeItem?.(WEB_EPOCH_KEY);
  if (normalized.accessToken) storage.setItem(WEB_ACCESS_TOKEN_KEY, normalized.accessToken);
  else storage.removeItem?.(WEB_ACCESS_TOKEN_KEY);
  if (normalized.refreshToken) storage.setItem(WEB_REFRESH_TOKEN_KEY, normalized.refreshToken);
  else storage.removeItem?.(WEB_REFRESH_TOKEN_KEY);
  if (normalized.user) storage.setItem(WEB_USER_KEY, JSON.stringify(normalized.user));
  else storage.removeItem?.(WEB_USER_KEY);
}

/**
 * Atomically clear `WisleSession` keys when logging out of a same-origin session.
 * Matches `Wisle-Site/public/session-auth.js#clearSession`.
 * @param {Storage | null | undefined} storage
 */
export function clearWebSessionRecord(storage) {
  if (!storage || typeof storage.setItem !== 'function') return;
  const nextEp = generateWebSessionEpoch();
  storage.setItem(
    WEB_SESSION_RECORD_KEY,
    JSON.stringify({ v: 1, epoch: nextEp, accessToken: '', refreshToken: '', user: null }),
  );
  storage.setItem(WEB_EPOCH_KEY, nextEp);
  storage.removeItem?.(WEB_ACCESS_TOKEN_KEY);
  storage.removeItem?.(WEB_REFRESH_TOKEN_KEY);
  storage.removeItem?.(WEB_USER_KEY);
}

/**
 * @param {string} pageOrigin
 * @param {{ origin?: string } | null | undefined} locationLike
 * @param {CloudSessionState | null} previousSession
 * @returns {string}
 */
function resolveWebSyncDisplayName(pageOrigin, locationLike, previousSession) {
  if (
    previousSession &&
    isSameOriginCloudServer(previousSession.serverOrigin, locationLike) &&
    previousSession.serverDisplayName
  ) {
    return previousSession.serverDisplayName;
  }
  return pageOrigin === OFFICIAL_CLOUD_URL ? 'Wisle Cloud' : pageOrigin;
}

/**
 * @param {{
 *   storage: Storage,
 *   locationLike: { origin?: string } | null | undefined,
 *   pageOrigin: string,
 *   previousSession: CloudSessionState | null,
 *   webRec: ReturnType<typeof readWebSessionRecord>,
 * }} ctx
 * @returns {{ nextSession: CloudSessionState, accountChanged: boolean }}
 */
function buildSyncedWebSession({ storage, locationLike, pageOrigin, previousSession, webRec }) {
  const accountChanged = Boolean(
    previousSession?.user?.id && webRec.user?.id && previousSession.user.id !== webRec.user.id,
  );
  const mergedUser = accountChanged
    ? webRec.user
    : (webRec.user ? mergeCloudUserSummary(previousSession?.user ?? null, webRec.user) : (previousSession?.user ?? null));
  /** @type {'official' | 'self-hosted'} */
  const serverMode = pageOrigin === OFFICIAL_CLOUD_URL ? 'official' : 'self-hosted';
  const nextSession = saveCloudSession({
    serverOrigin: pageOrigin,
    serverMode,
    serverDisplayName: resolveWebSyncDisplayName(pageOrigin, locationLike, previousSession),
    accessToken: webRec.accessToken,
    refreshToken: webRec.refreshToken || (accountChanged ? '' : (previousSession?.refreshToken || '')),
    ...(accountChanged ? { expiresAtMs: null, activeSpaceId: '', spaces: [] } : {}),
    user: mergedUser,
  }, storage, { syncWebSession: false, location: locationLike });
  return { nextSession, accountChanged };
}

/**
 * @param {{
 *   storage: Storage,
 *   locationLike: { origin?: string } | null | undefined,
 *   pageOrigin: string,
 *   previousSession: CloudSessionState | null,
 *   webRec: ReturnType<typeof readWebSessionRecord>,
 *   handlers: StorageSyncHandlers,
 * }} ctx
 * @returns {CloudSessionState}
 */
function syncFromActiveWebRecord({ storage, locationLike, pageOrigin, previousSession, webRec, handlers }) {
  const { nextSession, accountChanged } = buildSyncedWebSession({
    storage,
    locationLike,
    pageOrigin,
    previousSession,
    webRec,
  });
  const tokenChanged = !constantTimeEqual(previousSession?.accessToken || '', nextSession.accessToken);
  const userChanged = !isSameUserSummary(previousSession?.user ?? null, nextSession.user);
  if (tokenChanged || userChanged || accountChanged) {
    handlers.onSessionUpdated?.(nextSession, {
      source: 'web-storage',
      userChanged,
      tokenChanged,
      accountChanged,
    });
  }
  return nextSession;
}

/**
 * @param {{
 *   storage: Storage,
 *   locationLike: { origin?: string } | null | undefined,
 *   rawBefore: CloudSessionState,
 *   previousSession: CloudSessionState | null,
 *   handlers: StorageSyncHandlers,
 * }} ctx
 * @returns {{ handled: boolean, nextKnownSession: CloudSessionState | null }}
 */
function processWebStorageSync({ storage, locationLike, rawBefore, previousSession, handlers }) {
  const pageOrigin = getCurrentPageOrigin(locationLike);
  if (!pageOrigin) return { handled: false, nextKnownSession: previousSession };
  // Ignore website storage updates when mobile is actively signed into a different origin.
  const activeDifferentOrigin = Boolean(
    previousSession?.accessToken && !isSameOriginCloudServer(previousSession.serverOrigin, locationLike),
  );
  if (activeDifferentOrigin) return { handled: false, nextKnownSession: previousSession };

  const webRec = readWebSessionRecord(storage);
  if (!webRec.accessToken) {
    const hadSameOrigin = Boolean(
      previousSession?.accessToken && isSameOriginCloudServer(previousSession.serverOrigin, locationLike),
    );
    const rawSameOrigin = Boolean(
      rawBefore.accessToken && isSameOriginCloudServer(rawBefore.serverOrigin, locationLike),
    );
    if (!hadSameOrigin && !rawSameOrigin) return { handled: false, nextKnownSession: previousSession };
    clearCloudSession(storage, { keepServer: true, syncWebSession: false, location: locationLike });
    handlers.onLogout?.({ reason: 'web_session_cleared', previousSession });
    return { handled: true, nextKnownSession: null };
  }

  const nextSession = syncFromActiveWebRecord({
    storage,
    locationLike,
    pageOrigin,
    previousSession,
    webRec,
    handlers,
  });
  return { handled: true, nextKnownSession: nextSession };
}

/**
 * @param {{
 *   storage: Storage,
 *   locationLike: { origin?: string } | null | undefined,
 *   previousSession: CloudSessionState | null,
 *   handlers: StorageSyncHandlers,
 * }} ctx
 * @returns {CloudSessionState | null}
 */
function processCloudStorageSync({ storage, locationLike, previousSession, handlers }) {
  const nextCloud = loadCloudSession(storage, { bootstrapWebSession: false, location: locationLike });
  if (!nextCloud) {
    if (previousSession?.accessToken) {
      handlers.onLogout?.({ reason: 'cloud_session_cleared', previousSession });
    }
    return null;
  }
  const accountChanged = Boolean(
    previousSession &&
    (previousSession.serverOrigin !== nextCloud.serverOrigin ||
      (previousSession.user?.id && nextCloud.user?.id && previousSession.user.id !== nextCloud.user.id)),
  );
  const tokenChanged = !constantTimeEqual(previousSession?.accessToken || '', nextCloud.accessToken);
  const userChanged = !isSameUserSummary(previousSession?.user ?? null, nextCloud.user);
  if (tokenChanged || userChanged || accountChanged) {
    handlers.onSessionUpdated?.(nextCloud, {
      source: 'cloud-storage',
      userChanged,
      tokenChanged,
      accountChanged,
    });
  }
  return nextCloud;
}

/**
 * Subscribe to cross-tab `storage` events from same-origin Wisle-Site (`/account`, `/admin`)
 * and sibling `/mobile/` tabs so logout, token rotation, and profile updates (`avatarUrl`,
 * `displayName`, `updatedAtMs`) propagate immediately without disturbing cross-origin sessions.
 *
 * @param {StorageSyncHandlers} [handlers]
 * @param {{
 *   windowObj?: { addEventListener?: Function, removeEventListener?: Function } | null,
 *   storage?: Storage | null,
 *   location?: { origin?: string } | null,
 * }} [options]
 * @returns {() => void}
 */
export function subscribeWebSessionStorageSync(handlers = {}, options = {}) {
  const win = options.windowObj !== undefined ? options.windowObj : globalThis.window;
  const storage = options.storage !== undefined ? options.storage : globalThis.localStorage;
  const locationLike = options.location !== undefined ? options.location : globalThis.location;
  if (!win || typeof win.addEventListener !== 'function' || !storage) {
    return () => {};
  }

  /** @type {CloudSessionState | null} */
  let lastKnownSession = loadCloudSession(storage, { bootstrapWebSession: true, location: locationLike });

  /** @param {StorageEvent | { key?: string | null }} event */
  const onStorage = (event) => {
    const key = event?.key ?? null;
    const isWebKey = key === null || WEB_SESSION_KEYS.has(key);
    const isCloudKey = key === null || key === CLOUD_SESSION_KEY;
    if (!isWebKey && !isCloudKey) return;

    const rawBefore = loadCloudState(storage, { bootstrapWebSession: false, location: locationLike });
    const previousSession = rawBefore.accessToken ? rawBefore : lastKnownSession;

    if (isWebKey) {
      const outcome = processWebStorageSync({ storage, locationLike, rawBefore, previousSession, handlers });
      if (outcome.handled) {
        lastKnownSession = outcome.nextKnownSession;
        return;
      }
    }

    if (isCloudKey) {
      lastKnownSession = processCloudStorageSync({ storage, locationLike, previousSession, handlers });
    }
  };

  win.addEventListener('storage', onStorage);
  return () => {
    win.removeEventListener?.('storage', onStorage);
  };
}
