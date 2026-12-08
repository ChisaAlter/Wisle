/**
 * Persistent store for Wisle-Cloud connection settings and JWT session.
 * Mirrors the localStorage durability contract used by `chisacode/session.js`
 * while keeping cloud credentials strictly isolated from local device secrets.
 */

export const OFFICIAL_CLOUD_URL = 'https://whaleisle.net';
const LEGACY_PLACEHOLDER_OFFICIAL_ORIGINS = new Set([
  'https://cloud.wisle.ai',
  'https://cloud.wisle.dev',
]);
export const CLOUD_SESSION_KEY = 'dsh-wisle-cloud-session';
export const CLOUD_LINKED_SERVERS_KEY = 'dsh-wisle-linked-servers';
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
 * @typedef {{
 *   id: string,
 *   username: string,
 *   email: string,
 *   displayName: string,
 *   authProvider: string,
 *   avatarUrl?: string | null,
 *   hasPassword?: boolean,
 *   updatedAtMs?: number | null,
 * }} CloudUserSummary
 * @typedef {{
 *   id: string,
 *   name: string,
 *   kind: string,
 *   role: string,
 *   ownerUserId: string,
 *   blockServerFallback: boolean,
 *   sandboxMachineSize: string,
 *   sandboxMachineSizeExplicit?: boolean | null,
 *   sandboxConfigAllowed?: boolean | null,
 * }} CloudSpaceSummary
 * @typedef {{
 *   serverOrigin: string,
 *   serverMode: 'official' | 'self-hosted',
 *   serverDisplayName: string,
 *   serverId: string,
 *   accessToken: string,
 *   refreshToken: string,
 *   expiresAtMs: number | null,
 *   activeSpaceId: string,
 *   user: CloudUserSummary | null,
 *   spaces: CloudSpaceSummary[],
 *   savedAt: number,
 * }} CloudSessionState
 */

/**
 * Normalize a Wisle-Cloud HTTP(S) origin URL.
 * Rejects non-HTTP(S) schemes and credentials embedded in the URL.
 * @param {string} rawUrl
 * @returns {string}
 */
export function normalizeServerUrl(rawUrl) {
  const text = String(rawUrl || '').trim();
  if (!text) {
    throw new Error('请输入 Wisle 服务器地址');
  }
  const candidate = withDefaultScheme(text);
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('Wisle 服务器地址格式无效');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Wisle 服务器地址仅支持 http 或 https');
  }
  if (parsed.username || parsed.password) {
    throw new Error('服务器地址不可包含内嵌账号密码');
  }
  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${pathname}`;
}

/** @param {string} text */
function withDefaultScheme(text) {
  if (/^wss:\/\//i.test(text)) return `https://${text.slice(6)}`;
  if (/^ws:\/\//i.test(text)) return `http://${text.slice(5)}`;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(text)) return text;
  const isLocal = /^(?:localhost|127\.0\.0\.1|\[::1\]|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/i.test(text);
  return `${isLocal ? 'http' : 'https'}://${text}`;
}

/**
 * Build the `WSS /mobile/v2/ws` endpoint URL for a Wisle-Cloud origin.
 * Never places tokens/JWT into the URL query string (mobile-gateway-v1 §1.1).
 * @param {string} serverUrl
 * @param {string} [spaceId]
 * @returns {string}
 */
export function buildMobileWsUrl(serverUrl, spaceId = '') {
  const normalized = normalizeServerUrl(serverUrl);
  const parsed = new URL(normalized);
  parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  const basePath = parsed.pathname.replace(/\/+$/, '');
  parsed.pathname = `${basePath}/mobile/v2/ws`;
  parsed.search = '';
  parsed.hash = '';
  const trimmedSpace = String(spaceId || '').trim();
  if (trimmedSpace) {
    parsed.searchParams.set('spaceId', trimmedSpace);
  }
  return parsed.toString();
}

/**
 * @param {unknown} user
 * @returns {CloudUserSummary | null}
 */
export function normalizeUserSummary(user) {
  if (!user || typeof user !== 'object') return null;
  const raw = /** @type {Record<string, unknown>} */ (user);
  const id = pickTrimmed(raw.id);
  const username = pickTrimmed(raw.username);
  const email = pickTrimmed(raw.email);
  const displayName = pickTrimmed(raw.displayName);
  const authProvider = pickTrimmed(raw.authProvider);
  if (!id && !username && !email && !displayName) return null;
  const hasAvatarProp = Object.prototype.hasOwnProperty.call(raw, 'avatarUrl');
  const avatarUrl = hasAvatarProp
    ? (typeof raw.avatarUrl === 'string' ? (raw.avatarUrl.trim() || null) : null)
    : undefined;
  const hasPassword = typeof raw.hasPassword === 'boolean' ? raw.hasPassword : undefined;
  const hasUpdatedAtProp = Object.prototype.hasOwnProperty.call(raw, 'updatedAtMs');
  const updatedAtMs = hasUpdatedAtProp
    ? (typeof raw.updatedAtMs === 'number' && Number.isFinite(raw.updatedAtMs)
      ? Math.trunc(raw.updatedAtMs)
      : null)
    : undefined;
  return {
    id,
    username,
    email,
    displayName: displayName || username || email || id,
    authProvider,
    ...(avatarUrl !== undefined ? { avatarUrl } : {}),
    ...(hasPassword !== undefined ? { hasPassword } : {}),
    ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
  };
}

/**
 * Merge an incoming user profile into an existing same-user summary, preserving
 * omitted fields, honoring explicit `null` clears (such as removing `avatarUrl`),
 * and rejecting out-of-order stale snapshots based on `updatedAtMs`.
 *
 * @param {CloudUserSummary | null | undefined} currentUser
 * @param {unknown} incomingUser
 * @returns {CloudUserSummary | null}
 */
export function mergeCloudUserSummary(currentUser, incomingUser) {
  if (incomingUser === null) return null;
  const normalized = normalizeUserSummary(incomingUser);
  if (!normalized) return currentUser ?? null;
  if (!currentUser || (currentUser.id && normalized.id && currentUser.id !== normalized.id)) {
    return normalized;
  }
  if (
    typeof currentUser.updatedAtMs === 'number' &&
    typeof normalized.updatedAtMs === 'number' &&
    normalized.updatedAtMs < currentUser.updatedAtMs
  ) {
    return currentUser;
  }
  const raw = /** @type {Record<string, unknown>} */ (incomingUser);
  const hasDisplayNameProp = Object.prototype.hasOwnProperty.call(raw, 'displayName');
  const nextUsername = normalized.username || currentUser.username;
  const nextEmail = normalized.email || currentUser.email;
  const nextId = normalized.id || currentUser.id;
  const nextDisplayName = hasDisplayNameProp
    ? (pickTrimmed(raw.displayName) || nextUsername || nextEmail || nextId)
    : (currentUser.displayName || normalized.displayName);
  const nextAvatarUrl = Object.prototype.hasOwnProperty.call(normalized, 'avatarUrl')
    ? normalized.avatarUrl
    : currentUser.avatarUrl;
  const nextHasPassword = Object.prototype.hasOwnProperty.call(normalized, 'hasPassword')
    ? normalized.hasPassword
    : currentUser.hasPassword;
  const nextUpdatedAtMs = Object.prototype.hasOwnProperty.call(normalized, 'updatedAtMs')
    ? normalized.updatedAtMs
    : currentUser.updatedAtMs;
  return {
    id: nextId,
    username: nextUsername,
    email: nextEmail,
    displayName: nextDisplayName,
    authProvider: normalized.authProvider || currentUser.authProvider,
    ...(nextAvatarUrl !== undefined ? { avatarUrl: nextAvatarUrl } : {}),
    ...(nextHasPassword !== undefined ? { hasPassword: nextHasPassword } : {}),
    ...(nextUpdatedAtMs !== undefined ? { updatedAtMs: nextUpdatedAtMs } : {}),
  };
}

/**
 * @param {CloudUserSummary | null | undefined} a
 * @param {CloudUserSummary | null | undefined} b
 * @returns {boolean}
 */
function isSameUserSummary(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.id === b.id &&
    a.username === b.username &&
    a.email === b.email &&
    a.displayName === b.displayName &&
    a.authProvider === b.authProvider &&
    (a.avatarUrl ?? null) === (b.avatarUrl ?? null) &&
    a.hasPassword === b.hasPassword &&
    (a.updatedAtMs ?? null) === (b.updatedAtMs ?? null)
  );
}

/**
 * @param {{ origin?: string } | null | undefined} [locationLike]
 * @returns {string}
 */
export function getCurrentPageOrigin(locationLike = globalThis.location) {
  const raw = typeof locationLike?.origin === 'string' ? locationLike.origin.trim() : '';
  if (!/^https?:\/\//i.test(raw)) return '';
  try {
    return normalizeServerUrl(raw);
  } catch {
    return '';
  }
}

/**
 * @param {string} serverOrigin
 * @param {{ origin?: string } | null | undefined} [locationLike]
 * @returns {boolean}
 */
export function isSameOriginCloudServer(serverOrigin, locationLike = globalThis.location) {
  const pageOrigin = getCurrentPageOrigin(locationLike);
  if (!pageOrigin || !serverOrigin) return false;
  try {
    return normalizeServerUrl(serverOrigin) === pageOrigin;
  } catch {
    return false;
  }
}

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
function writeWebSessionRecord(storage, state, { newSession = false } = {}) {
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
function clearWebSessionRecord(storage) {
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
 * @param {unknown} space
 * @returns {CloudSpaceSummary | null}
 */
export function normalizeCloudSpaceSummary(space) {
  if (!space || typeof space !== 'object') return null;
  const raw = /** @type {Record<string, unknown>} */ (space);
  const id = pickTrimmed(raw.id);
  if (!id) return null;
  const name = pickTrimmed(raw.name) || id;
  const rawSize = pickTrimmed(raw.sandboxMachineSize);
  return {
    id,
    name,
    kind: pickTrimmed(raw.kind, 'personal') || 'personal',
    role: pickTrimmed(raw.role, 'member') || 'member',
    ownerUserId: pickTrimmed(raw.ownerUserId),
    blockServerFallback: raw.blockServerFallback === true,
    sandboxMachineSize: rawSize || 's_1c2g',
    ...(typeof raw.sandboxMachineSizeExplicit === 'boolean'
      ? { sandboxMachineSizeExplicit: raw.sandboxMachineSizeExplicit }
      : {}),
    ...(typeof raw.sandboxConfigAllowed === 'boolean'
      ? { sandboxConfigAllowed: raw.sandboxConfigAllowed }
      : {}),
  };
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
 * @param {string} [fallback]
 * @returns {string}
 */
function pickTrimmed(value, fallback = '') {
  return typeof value === 'string' ? value.trim() : fallback;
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
    user: null,
    spaces: [],
    savedAt: 0,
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
  const parsed = /** @type {Record<string, unknown> | null} */ (JSON.parse(raw));
  if (!parsed || typeof parsed !== 'object') return emptyCloudState();
  const { serverOrigin, serverMode } = resolveStoredServer(parsed.serverOrigin, parsed.serverMode);
  const spaces = normalizeSpaces(parsed.spaces);
  const activeSpaceId = pickTrimmed(parsed.activeSpaceId) || (spaces[0]?.id || '');
  return {
    serverOrigin,
    serverMode,
    serverDisplayName: pickTrimmed(parsed.serverDisplayName),
    serverId: pickTrimmed(parsed.serverId),
    accessToken: pickTrimmed(parsed.accessToken),
    refreshToken: pickTrimmed(parsed.refreshToken),
    expiresAtMs: resolveExpiresAt(parsed.expiresAtMs, null),
    activeSpaceId,
    user: normalizeUserSummary(parsed.user),
    spaces,
    savedAt: Number(parsed.savedAt) || 0,
  };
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
    // Do not hijack an explicit self-hosted config pointing to another origin.
    if (rawStored && !isSameOriginCloudServer(state.serverOrigin, locationLike)) {
      return state;
    }
    if (!webRec.accessToken) return state;
    const serverMode = pageOrigin === OFFICIAL_CLOUD_URL ? 'official' : 'self-hosted';
    const bootstrapped = {
      ...state,
      serverOrigin: pageOrigin,
      serverMode,
      serverDisplayName: (rawStored && isSameOriginCloudServer(state.serverOrigin, locationLike) && state.serverDisplayName)
        ? state.serverDisplayName
        : (serverMode === 'official' ? 'Wisle Cloud' : pageOrigin),
      accessToken: webRec.accessToken,
      refreshToken: webRec.refreshToken,
      user: webRec.user,
      savedAt: state.savedAt || Date.now(),
    };
    try {
      storage?.setItem?.(CLOUD_SESSION_KEY, JSON.stringify(bootstrapped));
    } catch { /* ignore storage write errors during read bootstrap */ }
    return bootstrapped;
  }

  if (!isSameOriginCloudServer(state.serverOrigin, locationLike)) {
    return state;
  }

  // If website explicitly recorded a logged-out session record, mirror logout to same-origin mobile session.
  if (webRec.hasRecord && !webRec.accessToken && !webRec.refreshToken) {
    const cleaned = {
      ...state,
      accessToken: '',
      refreshToken: '',
      expiresAtMs: null,
      activeSpaceId: '',
      user: null,
      spaces: [],
      savedAt: 0,
    };
    try {
      storage?.removeItem?.(CLOUD_LINKED_SERVERS_KEY);
      storage?.setItem?.(CLOUD_SESSION_KEY, JSON.stringify(cleaned));
    } catch { /* ignore */ }
    return cleaned;
  }

  if (!webRec.accessToken) return state;

  const accountSwitched = Boolean(webRec.user?.id && state.user?.id && webRec.user.id !== state.user.id);
  const nextUser = accountSwitched
    ? webRec.user
    : (webRec.user ? mergeCloudUserSummary(state.user, webRec.user) : state.user);
  const nextRefresh = webRec.refreshToken || (accountSwitched ? '' : state.refreshToken);
  const changed =
    accountSwitched ||
    webRec.accessToken !== state.accessToken ||
    nextRefresh !== state.refreshToken ||
    !isSameUserSummary(state.user, nextUser);

  if (!changed) return state;

  const merged = {
    ...state,
    accessToken: webRec.accessToken,
    refreshToken: nextRefresh,
    ...(accountSwitched ? { expiresAtMs: null, activeSpaceId: '', spaces: [] } : {}),
    user: nextUser,
    savedAt: Date.now(),
  };
  try {
    storage?.setItem?.(CLOUD_SESSION_KEY, JSON.stringify(merged));
  } catch { /* ignore */ }
  return merged;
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
    const raw = storage.getItem(CLOUD_SESSION_KEY);
    const parsed = raw ? parseCloudSessionJson(raw) : emptyCloudState();
    return bootstrapWebSession
      ? reconcileSameOriginWebSession(storage, locationLike, raw, parsed)
      : parsed;
  } catch {
    return emptyCloudState();
  }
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
 * Persist/merge Wisle-Cloud session fields.
 * @param {Record<string, unknown>} patch
 * @param {Storage | null | undefined} [storage]
 * @param {{ syncWebSession?: boolean, location?: { origin?: string } | null }} [options]
 * @returns {CloudSessionState}
 */
export function saveCloudSession(patch, storage = globalThis.localStorage, options = {}) {
  const { syncWebSession = true, location: locationLike = globalThis.location } = options;
  const safePatch = patch && typeof patch === 'object' ? patch : {};
  const current = loadCloudState(storage, { bootstrapWebSession: false, location: locationLike });
  const { serverOrigin, serverMode } = resolveMergedServer(safePatch, current);
  const spaces = safePatch.spaces !== undefined ? normalizeSpaces(safePatch.spaces) : current.spaces;
  const nextActive = typeof safePatch.activeSpaceId === 'string'
    ? safePatch.activeSpaceId.trim()
    : current.activeSpaceId;
  const sameServer = serverOrigin === current.serverOrigin;
  const nextUser = safePatch.user !== undefined
    ? (sameServer ? mergeCloudUserSummary(current.user, safePatch.user) : normalizeUserSummary(safePatch.user))
    : current.user;
  const next = {
    serverOrigin,
    serverMode,
    serverDisplayName: pickTrimmed(safePatch.serverDisplayName, current.serverDisplayName),
    serverId: pickTrimmed(safePatch.serverId, current.serverId),
    accessToken: pickTrimmed(safePatch.accessToken, current.accessToken),
    refreshToken: pickTrimmed(safePatch.refreshToken, current.refreshToken),
    expiresAtMs: resolveExpiresAt(safePatch.expiresAtMs, current.expiresAtMs),
    activeSpaceId: nextActive || spaces[0]?.id || '',
    user: nextUser,
    spaces,
    savedAt: typeof safePatch.savedAt === 'number' && Number.isFinite(safePatch.savedAt)
      ? safePatch.savedAt
      : Date.now(),
  };

  if (storage && typeof storage.setItem === 'function') {
    storage.setItem(CLOUD_SESSION_KEY, JSON.stringify(next));
    if (syncWebSession && next.accessToken && isSameOriginCloudServer(next.serverOrigin, locationLike)) {
      const accountChanged = Boolean(
        !current.accessToken ||
        !sameServer ||
        (current.user?.id && next.user?.id && current.user.id !== next.user.id),
      );
      writeWebSessionRecord(storage, next, { newSession: accountChanged });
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
    return {
      ...item,
      ...normalized,
      name: normalized.name || item.name,
      role: normalized.role || item.role,
    };
  });
  if (!found) nextSpaces.push(normalized);
  return saveCloudSession({ spaces: nextSpaces }, storage, { syncWebSession: false });
}

/**
 * Clear stored Wisle-Cloud JWT and user credentials on logout.
 * @param {Storage | null | undefined} [storage]
 * @param {{ keepServer?: boolean, syncWebSession?: boolean, location?: { origin?: string } | null }} [options]
 * @returns {CloudSessionState | null}
 */
export function clearCloudSession(
  storage = globalThis.localStorage,
  { keepServer = false, syncWebSession = true, location: locationLike = globalThis.location } = {},
) {
  if (!storage) return null;
  const current = loadCloudState(storage, { bootstrapWebSession: false, location: locationLike });
  const shouldSyncWeb = Boolean(syncWebSession && isSameOriginCloudServer(current.serverOrigin, locationLike));
  if (typeof storage.removeItem === 'function') {
    storage.removeItem(CLOUD_LINKED_SERVERS_KEY);
  }
  if (shouldSyncWeb) {
    clearWebSessionRecord(storage);
  }
  if (!keepServer) {
    if (typeof storage.removeItem === 'function') {
      storage.removeItem(CLOUD_SESSION_KEY);
    }
    return null;
  }
  /** @type {CloudSessionState} */
  const cleaned = {
    serverOrigin: current.serverOrigin,
    serverMode: current.serverMode,
    serverDisplayName: current.serverDisplayName,
    serverId: current.serverId,
    accessToken: '',
    refreshToken: '',
    expiresAtMs: null,
    activeSpaceId: '',
    user: null,
    spaces: [],
    savedAt: 0,
  };
  if (typeof storage.setItem === 'function') {
    storage.setItem(CLOUD_SESSION_KEY, JSON.stringify(cleaned));
  }
  return cleaned;
}

/**
 * Subscribe to cross-tab `storage` events from same-origin Wisle-Site (`/account`, `/admin`)
 * and sibling `/mobile/` tabs so logout, token rotation, and profile updates (`avatarUrl`,
 * `displayName`, `updatedAtMs`) propagate immediately without disturbing cross-origin sessions.
 *
 * @param {{
 *   onLogout?: (info: { reason: string, previousSession: CloudSessionState | null }) => void,
 *   onSessionUpdated?: (session: CloudSessionState, info: {
 *     source: 'web-storage' | 'cloud-storage',
 *     userChanged: boolean,
 *     tokenChanged: boolean,
 *     accountChanged: boolean,
 *   }) => void,
 * }} [handlers]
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
      const pageOrigin = getCurrentPageOrigin(locationLike);
      if (pageOrigin) {
        // Ignore website storage updates when mobile is actively signed into a different origin.
        const activeDifferentOrigin = Boolean(
          previousSession?.accessToken && !isSameOriginCloudServer(previousSession.serverOrigin, locationLike),
        );
        if (!activeDifferentOrigin) {
          const webRec = readWebSessionRecord(storage);
          if (!webRec.accessToken) {
            const hadSameOrigin = Boolean(
              previousSession?.accessToken && isSameOriginCloudServer(previousSession.serverOrigin, locationLike),
            );
            if (hadSameOrigin || (rawBefore.accessToken && isSameOriginCloudServer(rawBefore.serverOrigin, locationLike))) {
              clearCloudSession(storage, { keepServer: true, syncWebSession: false, location: locationLike });
              lastKnownSession = null;
              handlers.onLogout?.({ reason: 'web_session_cleared', previousSession });
              return;
            }
          } else {
            const accountChanged = Boolean(
              previousSession?.user?.id && webRec.user?.id && previousSession.user.id !== webRec.user.id,
            );
            const mergedUser = accountChanged
              ? webRec.user
              : (webRec.user ? mergeCloudUserSummary(previousSession?.user ?? null, webRec.user) : (previousSession?.user ?? null));
            const serverMode = pageOrigin === OFFICIAL_CLOUD_URL ? 'official' : 'self-hosted';
            const nextSession = saveCloudSession({
              serverOrigin: pageOrigin,
              serverMode,
              serverDisplayName: (previousSession && isSameOriginCloudServer(previousSession.serverOrigin, locationLike) && previousSession.serverDisplayName)
                ? previousSession.serverDisplayName
                : (serverMode === 'official' ? 'Wisle Cloud' : pageOrigin),
              accessToken: webRec.accessToken,
              refreshToken: webRec.refreshToken || (accountChanged ? '' : (previousSession?.refreshToken || '')),
              ...(accountChanged ? { expiresAtMs: null, activeSpaceId: '', spaces: [] } : {}),
              user: mergedUser,
            }, storage, { syncWebSession: false, location: locationLike });
            const tokenChanged = (previousSession?.accessToken || '') !== nextSession.accessToken;
            const userChanged = !isSameUserSummary(previousSession?.user ?? null, nextSession.user);
            lastKnownSession = nextSession;
            if (tokenChanged || userChanged || accountChanged) {
              handlers.onSessionUpdated?.(nextSession, {
                source: 'web-storage',
                userChanged,
                tokenChanged,
                accountChanged,
              });
            }
            return;
          }
        }
      }
    }

    if (isCloudKey) {
      const nextCloud = loadCloudSession(storage, { bootstrapWebSession: false, location: locationLike });
      if (!nextCloud) {
        if (previousSession?.accessToken) {
          lastKnownSession = null;
          handlers.onLogout?.({ reason: 'cloud_session_cleared', previousSession });
        }
        return;
      }
      const accountChanged = Boolean(
        previousSession &&
        (previousSession.serverOrigin !== nextCloud.serverOrigin ||
          (previousSession.user?.id && nextCloud.user?.id && previousSession.user.id !== nextCloud.user.id)),
      );
      const tokenChanged = (previousSession?.accessToken || '') !== nextCloud.accessToken;
      const userChanged = !isSameUserSummary(previousSession?.user ?? null, nextCloud.user);
      lastKnownSession = nextCloud;
      if (tokenChanged || userChanged || accountChanged) {
        handlers.onSessionUpdated?.(nextCloud, {
          source: 'cloud-storage',
          userChanged,
          tokenChanged,
          accountChanged,
        });
      }
    }
  };

  win.addEventListener('storage', onStorage);
  return () => {
    win.removeEventListener?.('storage', onStorage);
  };
}
