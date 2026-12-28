/**
 * Shared leaf primitives for Wisle-Cloud storage keys, URL/user/space
 * normalization, and Wisle-Site `WisleSession` localStorage record I/O.
 * Kept free of imports from `cloud-store.js` and `cloud-storage-sync.js`
 * so both modules stay acyclic.
 */

export const OFFICIAL_CLOUD_URL = globalThis.location?.origin === 'https://whaleisle.net'
  ? 'https://whaleisle.net'
  : 'https://wisle.net';
export const CLOUD_SESSION_KEY = 'dsh-wisle-cloud-session';
export const CLOUD_SESSIONS_MAP_KEY = 'dsh-wisle-cloud-sessions';
export const CLOUD_LINKED_SERVERS_KEY = 'dsh-wisle-linked-servers';

export const WEB_SESSION_RECORD_KEY = 'wisle_web_session_record';
export const WEB_ACCESS_TOKEN_KEY = 'wisle_web_access_token';
export const WEB_REFRESH_TOKEN_KEY = 'wisle_web_refresh_token';
export const WEB_USER_KEY = 'wisle_web_user';
export const WEB_EPOCH_KEY = 'wisle_web_session_epoch';
export const WEB_SESSION_KEYS = new Set([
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
 *   accountHubSpaceId?: string,
 *   user: CloudUserSummary | null,
 *   spaces: CloudSpaceSummary[],
 *   serverCapabilities?: Record<string, boolean> | null,
 *   savedAt: number,
 *   sessionEpoch: number,
 * }} CloudSessionState
 */

/**
 * @param {unknown} value
 * @param {string} [fallback]
 * @returns {string}
 */
export function pickTrimmed(value, fallback = '') {
  return typeof value === 'string' ? value.trim() : fallback;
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
    throw new Error('Wisle 服务器地址仅支持 HTTP 或 HTTPS');
  }
  if (parsed.username || parsed.password) {
    throw new Error('服务器地址不可包含内嵌账号密码');
  }
  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${pathname}`;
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
 * @param {CloudUserSummary} currentUser
 * @param {CloudUserSummary} normalized
 * @param {Record<string, unknown>} raw
 * @returns {string}
 */
function resolveMergedDisplayName(currentUser, normalized, raw) {
  if (Object.prototype.hasOwnProperty.call(raw, 'displayName')) {
    return pickTrimmed(raw.displayName) || normalized.username || currentUser.username || normalized.email || currentUser.email || normalized.id || currentUser.id;
  }
  return currentUser.displayName || normalized.displayName;
}

/**
 * @param {CloudUserSummary} currentUser
 * @param {CloudUserSummary} normalized
 * @returns {{ avatarUrl?: string | null, hasPassword?: boolean, updatedAtMs?: number | null }}
 */
function resolveMergedOptionalProfile(currentUser, normalized) {
  const avatarUrl = Object.prototype.hasOwnProperty.call(normalized, 'avatarUrl')
    ? normalized.avatarUrl
    : currentUser.avatarUrl;
  const hasPassword = Object.prototype.hasOwnProperty.call(normalized, 'hasPassword')
    ? normalized.hasPassword
    : currentUser.hasPassword;
  const updatedAtMs = Object.prototype.hasOwnProperty.call(normalized, 'updatedAtMs')
    ? normalized.updatedAtMs
    : currentUser.updatedAtMs;
  return {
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
  return {
    id: normalized.id || currentUser.id,
    username: normalized.username || currentUser.username,
    email: normalized.email || currentUser.email,
    displayName: resolveMergedDisplayName(currentUser, normalized, raw),
    authProvider: normalized.authProvider || currentUser.authProvider,
    ...resolveMergedOptionalProfile(currentUser, normalized),
  };
}

/**
 * @param {boolean | undefined} left
 * @param {boolean | undefined} right
 * @returns {boolean}
 */
function sameOptionalFlag(left, right) {
  return left === right;
}

/**
 * @param {CloudUserSummary | null | undefined} a
 * @param {CloudUserSummary | null | undefined} b
 * @returns {boolean}
 */
export function isSameUserSummary(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.id === b.id &&
    a.username === b.username &&
    a.email === b.email &&
    a.displayName === b.displayName &&
    a.authProvider === b.authProvider &&
    (a.avatarUrl ?? null) === (b.avatarUrl ?? null) &&
    sameOptionalFlag(a.hasPassword, b.hasPassword) &&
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
