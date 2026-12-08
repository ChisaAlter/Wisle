/**
 * Persistent store for Wisle-Cloud connection settings and JWT session.
 * Mirrors the localStorage durability contract used by `chisacode/session.js`
 * while keeping cloud credentials strictly isolated from local device secrets.
 */

import { constantTimeEqual } from './cloud-secret.js';
import {
  WEB_ACCESS_TOKEN_KEY,
  WEB_EPOCH_KEY,
  WEB_REFRESH_TOKEN_KEY,
  WEB_SESSION_RECORD_KEY,
  WEB_USER_KEY,
  clearWebSessionRecord,
  readWebSessionRecord,
  subscribeWebSessionStorageSync,
  writeWebSessionRecord,
} from './cloud-storage-sync.js';

export {
  WEB_ACCESS_TOKEN_KEY,
  WEB_EPOCH_KEY,
  WEB_REFRESH_TOKEN_KEY,
  WEB_SESSION_RECORD_KEY,
  WEB_USER_KEY,
  readWebSessionRecord,
  subscribeWebSessionStorageSync,
};

export const OFFICIAL_CLOUD_URL = 'https://whaleisle.net';
const LEGACY_PLACEHOLDER_OFFICIAL_ORIGINS = new Set([
  'https://cloud.wisle.ai',
  'https://cloud.wisle.dev',
]);
export const CLOUD_SESSION_KEY = 'dsh-wisle-cloud-session';
export const CLOUD_LINKED_SERVERS_KEY = 'dsh-wisle-linked-servers';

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
 *   sessionEpoch: number,
 * }} CloudSessionState
 */

let monotonicSessionEpochSeed = 0;

/**
 * Parse a non-negative integer login epoch (`0` when absent).
 * @param {unknown} raw
 * @returns {number}
 */
function parseEpochValue(raw) {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

/**
 * Allocate a strictly increasing login epoch so same-account re-logins
 * (including passwordless Wisle Token logins without a refresh token)
 * invalidate any earlier in-flight refresh rejection.
 * @param {unknown} currentEpoch
 * @returns {number}
 */
function allocateNextSessionEpoch(currentEpoch) {
  const next = Math.max(parseEpochValue(currentEpoch) + 1, monotonicSessionEpochSeed + 1);
  monotonicSessionEpochSeed = next;
  return next;
}

/** @param {Storage | null | undefined} storage @param {CloudSessionState} state @returns {CloudSessionState} */
function ensurePositiveSessionEpoch(storage, state) {
  if (!state.accessToken || state.sessionEpoch > 0) return state;
  const upgraded = { ...state, sessionEpoch: allocateNextSessionEpoch(0) };
  try { storage?.setItem?.(CLOUD_SESSION_KEY, JSON.stringify(upgraded)); } catch { /* ignore */ }
  return upgraded;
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
export function pickTrimmed(value, fallback = '') {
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
    sessionEpoch: parseEpochValue(parsed.sessionEpoch),
  };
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
    user: null,
    spaces: [],
    savedAt: 0,
    sessionEpoch: allocateNextSessionEpoch(state.sessionEpoch),
  };
  try {
    storage?.removeItem?.(CLOUD_LINKED_SERVERS_KEY);
    storage?.setItem?.(CLOUD_SESSION_KEY, JSON.stringify(cleaned));
  } catch { /* ignore */ }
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
    ...(accountSwitched ? { expiresAtMs: null, activeSpaceId: '', spaces: [] } : {}),
    user: nextUser,
    savedAt: Date.now(),
    sessionEpoch: resolveSyncedEpoch(state, webRec, accountSwitched),
  };
  try { storage?.setItem?.(CLOUD_SESSION_KEY, JSON.stringify(merged)); } catch { /* ignore */ }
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
    const raw = storage.getItem(CLOUD_SESSION_KEY);
    const parsed = ensurePositiveSessionEpoch(storage, raw ? parseCloudSessionJson(raw) : emptyCloudState());
    return bootstrapWebSession ? reconcileSameOriginWebSession(storage, locationLike, raw, parsed) : parsed;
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
    activeSpaceId: nextActive || spaces[0]?.id || '',
    user: nextUser,
    spaces,
    savedAt: typeof safePatch.savedAt === 'number' && Number.isFinite(safePatch.savedAt) ? safePatch.savedAt : Date.now(),
    sessionEpoch,
  };
  return { next, sameServer, isNewAuthSession };
}

/**
 * Persist/merge Wisle-Cloud session fields.
 * @param {Record<string, unknown>} patch
 * @param {Storage | null | undefined} [storage]
 * @param {{ syncWebSession?: boolean, newSession?: boolean, location?: { origin?: string } | null }} [options]
 * @returns {CloudSessionState}
 */
export function saveCloudSession(patch, storage = globalThis.localStorage, options = {}) {
  const { syncWebSession = true, location: locationLike = globalThis.location } = options;
  const safePatch = patch && typeof patch === 'object' ? patch : {};
  const current = loadCloudState(storage, { bootstrapWebSession: false, location: locationLike });
  const { next, sameServer, isNewAuthSession } = buildNextCloudSession(safePatch, current, options);
  if (storage && typeof storage.setItem === 'function') {
    storage.setItem(CLOUD_SESSION_KEY, JSON.stringify(next));
    if (syncWebSession && next.accessToken && isSameOriginCloudServer(next.serverOrigin, locationLike)) {
      const accountChanged = Boolean(
        !current.accessToken || !sameServer || (current.user?.id && next.user?.id && current.user.id !== next.user.id),
      );
      writeWebSessionRecord(storage, next, { newSession: accountChanged || isNewAuthSession });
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
 * Clear stored Wisle-Cloud JWT and user credentials on logout.
 * @param {Storage | null | undefined} [storage]
 * @param {{ keepServer?: boolean, syncWebSession?: boolean, location?: { origin?: string } | null }} [options]
 * @returns {CloudSessionState | null}
 */
export function clearCloudSession(storage = globalThis.localStorage, options = {}) {
  const { keepServer = false, syncWebSession = true, location: locationLike = globalThis.location } = options;
  if (!storage) return null;
  const current = loadCloudState(storage, { bootstrapWebSession: false, location: locationLike });
  if (typeof storage.removeItem === 'function') storage.removeItem(CLOUD_LINKED_SERVERS_KEY);
  if (syncWebSession && isSameOriginCloudServer(current.serverOrigin, locationLike)) clearWebSessionRecord(storage);
  if (!keepServer) {
    if (typeof storage.removeItem === 'function') storage.removeItem(CLOUD_SESSION_KEY);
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
  if (typeof storage.setItem === 'function') storage.setItem(CLOUD_SESSION_KEY, JSON.stringify(cleaned));
  return cleaned;
}
