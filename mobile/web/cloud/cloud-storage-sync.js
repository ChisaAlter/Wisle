import {
  CLOUD_SESSION_KEY,
  OFFICIAL_CLOUD_URL,
  WEB_ACCESS_TOKEN_KEY,
  WEB_EPOCH_KEY,
  WEB_REFRESH_TOKEN_KEY,
  WEB_SESSION_KEYS,
  WEB_SESSION_RECORD_KEY,
  WEB_USER_KEY,
  clearWebSessionRecord,
  getCurrentPageOrigin,
  isSameOriginCloudServer,
  isSameUserSummary,
  mergeCloudUserSummary,
  readWebSessionRecord,
  writeWebSessionRecord,
} from './cloud-storage-primitives.js';
import { constantTimeEqual } from './cloud-secret.js';

/**
 * @typedef {import('./cloud-storage-primitives.js').CloudSessionState} CloudSessionState
 * @typedef {import('./cloud-storage-primitives.js').CloudUserSummary} CloudUserSummary
 * @typedef {{
 *   onLogout?: (info: { reason: string, previousSession: CloudSessionState | null }) => void,
 *   onSessionUpdated?: (session: CloudSessionState, info: {
 *     source: 'web-storage' | 'cloud-storage',
 *     userChanged: boolean,
 *     tokenChanged: boolean,
 *     accountChanged: boolean,
 *   }) => void,
 * }} StorageSyncHandlers
 * @typedef {{
 *   loadCloudState: (storage?: Storage | null, options?: Record<string, any>) => CloudSessionState,
 *   loadCloudSession: (storage?: Storage | null, options?: Record<string, any>) => CloudSessionState | null,
 *   saveCloudSession: (patch: Record<string, any>, storage?: Storage | null, options?: Record<string, any>) => CloudSessionState,
 *   clearCloudSession: (storage?: Storage | null, options?: Record<string, any>) => void,
 * }} CloudStoreSyncOps
 */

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
 *   storeOps: CloudStoreSyncOps,
 *   storage: Storage,
 *   locationLike: { origin?: string } | null | undefined,
 *   pageOrigin: string,
 *   previousSession: CloudSessionState | null,
 *   webRec: ReturnType<typeof readWebSessionRecord>,
 * }} ctx
 * @returns {{ nextSession: CloudSessionState, accountChanged: boolean }}
 */
function buildSyncedWebSession({ storeOps, storage, locationLike, pageOrigin, previousSession, webRec }) {
  const accountChanged = Boolean(
    previousSession?.user?.id && webRec.user?.id && previousSession.user.id !== webRec.user.id,
  );
  const mergedUser = accountChanged
    ? webRec.user
    : (webRec.user ? mergeCloudUserSummary(previousSession?.user ?? null, webRec.user) : (previousSession?.user ?? null));
  /** @type {'official' | 'self-hosted'} */
  const serverMode = pageOrigin === OFFICIAL_CLOUD_URL ? 'official' : 'self-hosted';
  const nextSession = storeOps.saveCloudSession({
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
 *   storeOps: CloudStoreSyncOps,
 *   storage: Storage,
 *   locationLike: { origin?: string } | null | undefined,
 *   pageOrigin: string,
 *   previousSession: CloudSessionState | null,
 *   webRec: ReturnType<typeof readWebSessionRecord>,
 *   handlers: StorageSyncHandlers,
 * }} ctx
 * @returns {CloudSessionState}
 */
function syncFromActiveWebRecord({ storeOps, storage, locationLike, pageOrigin, previousSession, webRec, handlers }) {
  const { nextSession, accountChanged } = buildSyncedWebSession({
    storeOps,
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
 *   storeOps: CloudStoreSyncOps,
 *   storage: Storage,
 *   locationLike: { origin?: string } | null | undefined,
 *   rawBefore: CloudSessionState,
 *   previousSession: CloudSessionState | null,
 *   handlers: StorageSyncHandlers,
 * }} ctx
 * @returns {{ handled: boolean, nextKnownSession: CloudSessionState | null }}
 */
function processWebStorageSync({ storeOps, storage, locationLike, rawBefore, previousSession, handlers }) {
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
    storeOps.clearCloudSession(storage, { keepServer: true, syncWebSession: false, location: locationLike });
    handlers.onLogout?.({ reason: 'web_session_cleared', previousSession });
    return { handled: true, nextKnownSession: null };
  }

  const nextSession = syncFromActiveWebRecord({
    storeOps,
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
 *   storeOps: CloudStoreSyncOps,
 *   storage: Storage,
 *   locationLike: { origin?: string } | null | undefined,
 *   previousSession: CloudSessionState | null,
 *   handlers: StorageSyncHandlers,
 * }} ctx
 * @returns {CloudSessionState | null}
 */
function processCloudStorageSync({ storeOps, storage, locationLike, previousSession, handlers }) {
  const nextCloud = storeOps.loadCloudSession(storage, { bootstrapWebSession: false, location: locationLike });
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
 * Bind cross-tab `storage` sync to concrete cloud store operations without
 * creating a circular import back to `cloud-store.js`.
 *
 * @param {CloudStoreSyncOps} storeOps
 */
export function createWebSessionStorageSync(storeOps) {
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
  return function subscribeWebSessionStorageSync(handlers = {}, options = {}) {
    const win = options.windowObj !== undefined ? options.windowObj : globalThis.window;
    const storage = options.storage !== undefined ? options.storage : globalThis.localStorage;
    const locationLike = options.location !== undefined ? options.location : globalThis.location;
    if (!win || typeof win.addEventListener !== 'function' || !storage) {
      return () => {};
    }

    /** @type {CloudSessionState | null} */
    let lastKnownSession = storeOps.loadCloudSession(storage, { bootstrapWebSession: true, location: locationLike });

    /** @param {StorageEvent | { key?: string | null }} event */
    const onStorage = (event) => {
      const key = event?.key ?? null;
      const isWebKey = key === null || WEB_SESSION_KEYS.has(key);
      const isCloudKey = key === null || key === CLOUD_SESSION_KEY;
      if (!isWebKey && !isCloudKey) return;

      const rawBefore = storeOps.loadCloudState(storage, { bootstrapWebSession: false, location: locationLike });
      const previousSession = rawBefore.accessToken ? rawBefore : lastKnownSession;

      if (isWebKey) {
        const outcome = processWebStorageSync({ storeOps, storage, locationLike, rawBefore, previousSession, handlers });
        if (outcome.handled) {
          lastKnownSession = outcome.nextKnownSession;
          return;
        }
      }

      if (isCloudKey) {
        lastKnownSession = processCloudStorageSync({ storeOps, storage, locationLike, previousSession, handlers });
      }
    };

    win.addEventListener('storage', onStorage);
    return () => {
      win.removeEventListener?.('storage', onStorage);
    };
  };
}
