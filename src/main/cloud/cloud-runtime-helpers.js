'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteFileSync } = require('../../shared/fs-safe');
const { DAY_MS, RUN_DEFAULT_ALLOWLIST, resolveStandingGrantScope } = require('./cloud-handoff');
const { createCloudError, errorMessageOf, isPlainObject, normalizeNonEmptyId, normalizeServerOrigin } = require('./crypto-envelope');
const { resolveSessionServerMode } = require('./official-origin');
const { MAX_STANDING_GRANT_TTL_MS, READ_ONLY_METHODS } = require('./trust-policy');

const hasOwn = (/** @type {object} */ obj, /** @type {string} */ key) => Object.prototype.hasOwnProperty.call(obj, key);

/**
 * Normalize optional non-negative millisecond timestamp.
 * @param {unknown} value
 * @returns {number | null}
 */
function optionalFiniteTimestampMs(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : null;
}

const LEGACY_PLACEHOLDER_OFFICIAL_ORIGINS = new Set(['https://cloud.wisle.ai', 'https://cloud.wisle.dev']);
const SERVER_PREF_FILENAME = 'cloud-server.json';
const TUNNEL_CAPABILITIES = Object.freeze(['worktree', 'handoff', 'dev-loop', 'ports', 'fs', 'subprocess']);

/**
 * Resolve user avatar path/URL against the server origin.
 * @param {string} serverOrigin
 * @param {unknown} rawAvatarUrl
 * @returns {string | null}
 */
function resolveUserAvatarUrl(serverOrigin, rawAvatarUrl) {
  if (typeof rawAvatarUrl !== 'string') return null;
  const trimmed = rawAvatarUrl.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith('/') && serverOrigin) {
    try {
      return new URL(trimmed, serverOrigin).toString();
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Persist server preference atomically (best-effort during legacy migrations).
 * @param {string} serverPrefPath
 * @param {'official' | 'self-hosted'} mode
 * @param {string} serverOrigin
 */
function persistServerPrefBestEffort(serverPrefPath, mode, serverOrigin) {
  try {
    atomicWriteFileSync(serverPrefPath, JSON.stringify({ mode, serverOrigin }, null, 2), { encoding: 'utf8', mode: 0o600 });
  } catch {
    /* Best-effort migration cleanup. */
  }
}

/**
 * Load and migrate persisted server preference from `userDataDir/cloud-server.json`.
 * @param {string} userDataDir
 * @param {string} officialOrigin
 * @returns {{ mode: 'official' | 'self-hosted', serverOrigin: string }}
 */
function loadServerPreference(userDataDir, officialOrigin) {
  const serverPrefPath = path.join(userDataDir, SERVER_PREF_FILENAME);
  try {
    const parsed = JSON.parse(fs.readFileSync(serverPrefPath, 'utf8'));
    if (isPlainObject(parsed)) {
      const rawMode = parsed.mode === 'self-hosted' ? 'self-hosted' : 'official';
      const rawOrigin = typeof parsed.serverOrigin === 'string' ? parsed.serverOrigin.trim() : '';
      const cleanedRaw = rawOrigin.replace(/\/+$/, '');
      if (rawMode === 'official') {
        const nextMode = /** @type {'official' | 'self-hosted'} */ (officialOrigin ? 'official' : 'self-hosted');
        const nextOrigin = officialOrigin || '';
        if (!officialOrigin || cleanedRaw !== officialOrigin.replace(/\/+$/, '')) {
          persistServerPrefBestEffort(serverPrefPath, nextMode, nextOrigin);
        }
        return { mode: nextMode, serverOrigin: nextOrigin };
      }
      if (!rawOrigin || LEGACY_PLACEHOLDER_OFFICIAL_ORIGINS.has(cleanedRaw)) {
        if (officialOrigin) {
          persistServerPrefBestEffort(serverPrefPath, 'official', officialOrigin);
          return { mode: 'official', serverOrigin: officialOrigin };
        }
        return { mode: 'self-hosted', serverOrigin: '' };
      }
      return { mode: 'self-hosted', serverOrigin: normalizeServerOrigin(rawOrigin) };
    }
  } catch {
    // Missing, corrupt, or policy-rejected (e.g. legacy public http://) server preference safely falls back to configured default.
  }
  return officialOrigin
    ? { mode: 'official', serverOrigin: officialOrigin }
    : { mode: 'self-hosted', serverOrigin: '' };
}

/**
 * Save server mode and origin preference to disk.
 * @param {string} userDataDir
 * @param {'official' | 'self-hosted'} mode
 * @param {string} serverOrigin
 * @returns {{ mode: 'official' | 'self-hosted', serverOrigin: string }}
 */
function saveServerPreference(userDataDir, mode, serverOrigin) {
  const serverPrefPath = path.join(userDataDir, SERVER_PREF_FILENAME);
  fs.mkdirSync(path.dirname(serverPrefPath), { recursive: true });
  atomicWriteFileSync(serverPrefPath, JSON.stringify({ mode, serverOrigin }, null, 2), { encoding: 'utf8', mode: 0o600 });
  return { mode, serverOrigin };
}

/**
 * Normalize optional non-empty space/user identifier without control characters.
 * @param {unknown} value
 * @returns {string | null}
 */
function normalizeOptionalSpaceId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= 256 && !/[\0\r\n]/.test(trimmed) ? trimmed : null;
}

/**
 * Verify and resolve the signed-in user's single-owner personal Account Hub space ID.
 * Fails closed (`null`) whenever `session.accountHubSpaceId` is missing, not found in
 * `spaces`, is not `kind === 'personal'`, has a non-owner role, or fails ownership
 * verification against `session.userId`. NEVER falls back to `spaces[0]`.
 * @param {Record<string, any> | null | undefined} session
 * @param {Array<Record<string, any>> | null | undefined} spaces
 * @returns {string | null}
 */
function resolveVerifiedAccountHubSpaceId(session, spaces) {
  if (!isPlainObject(session) || !Array.isArray(spaces) || spaces.length === 0) return null;
  const hubId = normalizeOptionalSpaceId(session.accountHubSpaceId);
  const sessionUserId = normalizeOptionalSpaceId(session.userId);
  if (!hubId || !sessionUserId) return null;
  const matched = spaces.find((sp) => (
    isPlainObject(sp)
    && (normalizeOptionalSpaceId(sp.id) === hubId || normalizeOptionalSpaceId(sp.spaceId) === hubId)
  ));
  if (!matched || matched.kind !== 'personal') return null;
  if (hasOwn(matched, 'role') && matched.role !== undefined && matched.role !== 'owner') return null;
  if (hasOwn(matched, 'ownerUserId') && matched.ownerUserId !== undefined) {
    return normalizeOptionalSpaceId(matched.ownerUserId) === sessionUserId ? hubId : null;
  }
  return matched.role === 'owner' ? hubId : null;
}

/**
 * Normalize a SpaceSummary entry while preserving fields and defaulting `sandboxMachineSize`.
 * @param {any} space
 */
function normalizeSpaceSummary(space) {
  if (!isPlainObject(space)) return space;
  const rawSize = typeof space.sandboxMachineSize === 'string' ? space.sandboxMachineSize.trim() : '';
  const sandboxMachineSize = rawSize === 'm_2c4g' || rawSize === 's_2c2g' ? rawSize : 's_1c2g';
  return {
    ...space,
    sandboxMachineSize,
    sandboxConfigAllowed: typeof space.sandboxConfigAllowed === 'boolean' ? space.sandboxConfigAllowed : null,
  };
}

/**
 * Upsert an updated SpaceSummary into `spaces` preserving existing metadata.
 * @param {Array<Record<string, any>>} spaces
 * @param {unknown} updatedSpace
 * @returns {Array<Record<string, any>>}
 */
function mergeUpdatedSpace(spaces, updatedSpace) {
  if (!isPlainObject(updatedSpace)) return spaces;
  const normalized = normalizeSpaceSummary(updatedSpace);
  const targetId = normalized.id || normalized.spaceId;
  if (!targetId) return spaces;
  let found = false;
  const next = spaces.map((sp) => {
    const spId = sp?.id || sp?.spaceId;
    if (spId === targetId) {
      found = true;
      return normalizeSpaceSummary({ ...sp, ...normalized });
    }
    return sp;
  });
  return found ? next : [...next, normalized];
}

/**
 * Format public Wisle Cloud runtime state snapshot for IPC & listeners.
 * @param {{
 *   activeSession: import('./session-store').CloudSessionRecord | null,
 *   signInPending: boolean,
 *   pendingAuthorizeUrl: string | null,
 *   officialOrigin: string,
 *   serverConfig: { mode: 'official' | 'self-hosted', serverOrigin: string },
 *   serverInfo: Record<string, any> | null,
 *   spaces: Array<Record<string, any>>,
 *   activeSpaceId: string | null,
 *   deviceState: Record<string, any>,
 *   trust: Record<string, any>,
 *   tunnelConnected: boolean,
 *   activeTunnelTasks: Array<Record<string, any>>,
 *   proxyBaseUrl: string | null,
 *   sessionExpired?: boolean,
 *   sessionExpiredReason?: string,
 *   subscriptionSyncVersion?: number,
 * }} snapshotInput
 */
function formatCloudRuntimeState({
  activeSession,
  signInPending,
  pendingAuthorizeUrl,
  officialOrigin,
  serverConfig,
  serverInfo,
  spaces,
  activeSpaceId,
  deviceState,
  trust,
  tunnelConnected,
  activeTunnelTasks,
  proxyBaseUrl,
  sessionExpired = false,
  sessionExpiredReason = '',
  subscriptionSyncVersion = 0,
}) {
  const normalizedSpaces = spaces.map((s) => normalizeSpaceSummary(s));
  const accountHubSpaceId = resolveVerifiedAccountHubSpaceId(activeSession, normalizedSpaces);
  return {
    signedIn: Boolean(activeSession && activeSession.accessToken),
    signInPending,
    authorizeUrl: signInPending ? pendingAuthorizeUrl : null,
    officialAvailable: Boolean(officialOrigin),
    serverOrigin: activeSession ? activeSession.serverOrigin : serverConfig.serverOrigin,
    serverMode: serverConfig.mode,
    serverInfo,
    user: activeSession
      ? {
        id: activeSession.userId,
        email: activeSession.email || null,
        username: activeSession.username || null,
        displayName: activeSession.displayName || null,
        avatarUrl: resolveUserAvatarUrl(activeSession.serverOrigin, activeSession.avatarUrl) || null,
        hasPassword: typeof activeSession.hasPassword === 'boolean' ? activeSession.hasPassword : null,
        updatedAtMs: activeSession.profileUpdatedAtMs ?? null,
      }
      : null,
    activeSpaceId,
    accountHubSpaceId,
    spaces: normalizedSpaces,
    deviceState,
    trustMode: {
      mode: trust.mode,
      effectiveMode: trust.effectiveMode,
      sealIntact: trust.sealIntact,
      tamperDetected: trust.tamperDetected,
      keychainUnavailable: trust.keychainUnavailable,
      lockedToEnforce: trust.lockedToEnforce,
      canDowngrade: trust.canDowngrade,
      canIssueStandingGrant: trust.canIssueStandingGrant,
      reason: trust.reason,
    },
    standingGrants: trust.standingGrants.filter((/** @type {any} */ g) => activeSession && g.spaceId === activeSpaceId).map((/** @type {Record<string, any>} */ g) => ({ ...g })),
    tunnelConnected,
    activeTunnelTasks,
    proxyBaseUrl: activeSession ? proxyBaseUrl : null,
    sessionExpired: Boolean(!activeSession && sessionExpired),
    sessionExpiredReason: !activeSession && sessionExpired ? String(sessionExpiredReason || '') : '',
    subscriptionSyncVersion: Number.isFinite(subscriptionSyncVersion) ? subscriptionSyncVersion : 0,
  };
}

/** @param {Record<string, any> | null} user */
function hasCompleteSignInUser(user) {
  return Boolean(user && hasOwn(user, 'avatarUrl') && hasOwn(user, 'username'));
}

/**
 * Merge `/api/v1/auth/me` response fields into sign-in profile state.
 * @param {{ user: Record<string, any> | null, resolvedSpaces: Array<Record<string, any>>, defaultSpace: Record<string, any> | null, accountHubSpaceId: string | null }} state
 * @param {any} me
 */
function mergeAuthMeIntoSignInProfile(state, me) {
  if (isPlainObject(me?.user)) state.user = me.user;
  if (Array.isArray(me?.spaces) && me.spaces.length > 0) state.resolvedSpaces = me.spaces;
  if (!state.defaultSpace && isPlainObject(me?.activeSpace) && state.resolvedSpaces.length === 0) {
    state.resolvedSpaces = [me.activeSpace];
  }
  const meHub = normalizeOptionalSpaceId(me?.accountHubSpaceId);
  if (meHub) state.accountHubSpaceId = meHub;
}

/**
 * Hydrate missing user profile fields (`avatarUrl`, `username`) or space list from `/api/v1/auth/me`.
 * @param {{ fetchCurrentUser: (origin: string, token: string) => Promise<any> }} apiClient
 * @param {string} cleanOrigin
 * @param {string} accessToken
 * @param {Record<string, any>} authPayload
 */
async function resolveSignInProfile(apiClient, cleanOrigin, accessToken, authPayload) {
  const defaultSpace = isPlainObject(authPayload.defaultSpace) ? authPayload.defaultSpace : null;
  const initialSpaces = Array.isArray(authPayload.spaces) ? authPayload.spaces : [];
  const state = {
    user: isPlainObject(authPayload.user) ? authPayload.user : null,
    resolvedSpaces: defaultSpace && initialSpaces.length === 0 ? [defaultSpace] : initialSpaces,
    defaultSpace,
    accountHubSpaceId: normalizeOptionalSpaceId(authPayload.accountHubSpaceId),
  };
  if (hasCompleteSignInUser(state.user) && state.resolvedSpaces.length > 0 && state.accountHubSpaceId) return state;
  try {
    mergeAuthMeIntoSignInProfile(state, await apiClient.fetchCurrentUser(cleanOrigin, accessToken));
  } catch (error) {
    if (!state.user) throw error;
  }
  return state;
}

/**
 * @param {Record<string, any>} authPayload
 * @param {() => number} now
 */
function resolveTokenExpiresAtMs(authPayload, now) {
  if (Number.isFinite(authPayload.expiresInSec)) return now() + Number(authPayload.expiresInSec) * 1000;
  return Number.isFinite(authPayload.expiresAtMs) ? Number(authPayload.expiresAtMs) : null;
}

/**
 * @param {string | null} preferredSpaceId
 * @param {Record<string, any> | null} defaultSpace
 * @param {Array<Record<string, any>>} resolvedSpaces
 */
function pickInitialSpaceId(preferredSpaceId, defaultSpace, resolvedSpaces) {
  if (typeof preferredSpaceId === 'string' && preferredSpaceId.trim()) return preferredSpaceId.trim();
  if (defaultSpace && typeof defaultSpace.id === 'string') return defaultSpace.id;
  return resolvedSpaces[0] && typeof resolvedSpaces[0].id === 'string' ? resolvedSpaces[0].id : null;
}

/**
 * Resolve an optional string profile field distinguishing explicit null (clear) from omitted undefined (preserve).
 * @param {Record<string, any>} user
 * @param {string} key
 * @param {string | undefined} fallback
 */
function pickOptionalProfileString(user, key, fallback) {
  if (!hasOwn(user, key)) return fallback || '';
  return typeof user[key] === 'string' ? user[key].trim() : '';
}

/**
 * Resolve merged profile values from incoming user payload against existing activeSession.
 * @param {import('./session-store').CloudSessionRecord} activeSession
 * @param {Record<string, any>} user
 * @param {number | null} nextProfileUpdatedAtMs
 */
function resolveMergedProfileFields(activeSession, user, nextProfileUpdatedAtMs) {
  const prevAuthFlag = typeof activeSession.hasPassword === 'boolean' ? activeSession.hasPassword : null;
  const nextAuthFlag = hasOwn(user, 'hasPassword') && typeof user.hasPassword === 'boolean'
    ? user.hasPassword
    : prevAuthFlag;
  const nextAvatarUrl = hasOwn(user, 'avatarUrl')
    ? (resolveUserAvatarUrl(activeSession.serverOrigin, user.avatarUrl) || '')
    : (activeSession.avatarUrl || '');
  return {
    email: pickOptionalProfileString(user, 'email', activeSession.email),
    username: pickOptionalProfileString(user, 'username', activeSession.username),
    displayName: pickOptionalProfileString(user, 'displayName', activeSession.displayName),
    avatarUrl: nextAvatarUrl,
    authFlag: nextAuthFlag,
    profileUpdatedAtMs: nextProfileUpdatedAtMs,
    prevAuthFlag,
  };
}

/**
 * Compute updated session record when `/auth/me`, refresh response, or tunnel push carries changed profile fields.
 * Uses `hasOwnProperty` to distinguish explicit `null` (clear field) from omitted `undefined` (preserve existing),
 * and guards against out-of-order stale updates via `updatedAtMs`.
 * @param {import('./session-store').CloudSessionRecord} activeSession
 * @param {unknown} user
 * @param {string | null} activeSpaceId
 * @returns {{ changed: boolean, nextSession: import('./session-store').CloudSessionRecord }}
 */
function computeNextUserProfile(activeSession, user, activeSpaceId) {
  if (!isPlainObject(user)) {
    return { changed: false, nextSession: activeSession };
  }
  const prevUpdatedAt = optionalFiniteTimestampMs(activeSession.profileUpdatedAtMs);
  const incomingUpdatedAt = hasOwn(user, 'updatedAtMs') ? optionalFiniteTimestampMs(user.updatedAtMs) : null;
  if (prevUpdatedAt !== null && incomingUpdatedAt !== null && incomingUpdatedAt < prevUpdatedAt) {
    return { changed: false, nextSession: activeSession };
  }
  const nextUpdatedAt = incomingUpdatedAt !== null ? incomingUpdatedAt : prevUpdatedAt;
  const merged = resolveMergedProfileFields(activeSession, user, nextUpdatedAt);
  const changed = merged.email !== (activeSession.email || '')
    || merged.username !== (activeSession.username || '')
    || merged.displayName !== (activeSession.displayName || '')
    || merged.avatarUrl !== (activeSession.avatarUrl || '')
    || merged.authFlag !== merged.prevAuthFlag
    || merged.profileUpdatedAtMs !== prevUpdatedAt;

  if (!changed) {
    return { changed: false, nextSession: activeSession };
  }
  return {
    changed: true,
    nextSession: {
      ...activeSession,
      email: merged.email,
      username: merged.username,
      displayName: merged.displayName,
      avatarUrl: merged.avatarUrl,
      hasPassword: merged.authFlag,
      profileUpdatedAtMs: merged.profileUpdatedAtMs,
      activeSpaceId: activeSpaceId || activeSession.activeSpaceId || '',
    },
  };
}

/**
 * Validate and build a standing-grant payload for local issuance and remote sync.
 * @param {Record<string, any>} payload
 * @param {string | null} activeSpaceId
 * @param {any} authority
 */
function buildStandingGrantPayload(payload, activeSpaceId, authority) {
  const spaceId = normalizeNonEmptyId(payload.spaceId || activeSpaceId, 'spaceId', 256);
  const rawScope = payload.scope || payload.allowedTier;
  if (rawScope !== 'read-only' && rawScope !== 'run') {
    throw createCloudError('FORBIDDEN_STANDING_GRANT_TOOL', "standing-grant scope must be 'read-only' or 'run'");
  }
  const ttlDays = payload.ttlDays !== undefined ? Number(payload.ttlDays) : 7;
  if (!Number.isFinite(ttlDays) || ttlDays <= 0 || ttlDays * DAY_MS > MAX_STANDING_GRANT_TTL_MS) {
    throw createCloudError('VALIDATION_ERROR', 'standing-grant ttlDays must be between 1 and 30 days');
  }
  const toolAllowlist = Array.isArray(payload.toolAllowlist) && payload.toolAllowlist.length > 0
    ? payload.toolAllowlist
    : (rawScope === 'read-only' ? Array.from(READ_ONLY_METHODS) : [...RUN_DEFAULT_ALLOWLIST]);
  const { workspacePath, pathPrefixes } = resolveStandingGrantScope(authority, payload, rawScope);
  return {
    ttlDays,
    input: {
      spaceId,
      botId: typeof payload.botId === 'string' && payload.botId.trim() ? payload.botId.trim() : 'space-actor',
      deviceId: typeof payload.deviceId === 'string' && payload.deviceId.trim() ? payload.deviceId.trim() : null,
      logicalRepoKey: typeof payload.logicalRepoKey === 'string' ? payload.logicalRepoKey.trim() : '',
      allowedTier: /** @type {'read-only' | 'run'} */ (rawScope),
      toolAllowlist,
      pathPrefixes,
      workspacePath,
      commandPrefixes: Array.isArray(payload.commandPrefixes) ? payload.commandPrefixes : [],
      ttlMs: Math.trunc(ttlDays * DAY_MS),
      label: typeof payload.label === 'string' ? payload.label : '',
    },
  };
}

/**
 * Capture minimal session identity before an async operation using `sessionEpoch + (serverOrigin, userId)`.
 * @param {import('./session-store').CloudSessionRecord | null | undefined} session
 * @param {number} [sessionEpoch]
 * @returns {{ serverOrigin: string, userId: string, sessionEpoch?: number } | null}
 */
function captureExpectedSession(session, sessionEpoch) {
  if (!session) return null;
  return {
    serverOrigin: session.serverOrigin,
    userId: session.userId,
    ...(typeof sessionEpoch === 'number' ? { sessionEpoch } : {}),
  };
}

/**
 * Single owner of in-flight auth attempt generation, browser-wait state, and PKCE disposal.
 * @param {{
 *   oauthPkce: ReturnType<import('./oauth-pkce').createOAuthPkceManager>,
 *   emitStateChanged: () => void,
 * }} deps
 */
function createAuthAttemptController({ oauthPkce, emitStateChanged }) {
  let seq = 0;
  /** @type {{ gen: number, kind: 'browser' | 'password', pendingBrowser: boolean, authorizeUrl: string | null } | null} */
  let active = null;
  /** @param {number} gen */
  const isCurrent = (gen) => active?.gen === gen;
  /** @param {number} gen */
  const assertCurrent = (gen) => { if (!isCurrent(gen)) throw createCloudError('OAUTH_CANCELLED', 'OAuth sign-in cancelled'); };
  const getPendingState = () => {
    const pendingBrowser = Boolean(active?.pendingBrowser);
    return { signInPending: pendingBrowser, pendingAuthorizeUrl: pendingBrowser ? active?.authorizeUrl || null : null };
  };
  /** @param {'browser' | 'password'} kind */
  async function begin(kind) {
    const gen = ++seq;
    const hadPending = Boolean(active && (active.pendingBrowser || active.authorizeUrl));
    active = { gen, kind, pendingBrowser: false, authorizeUrl: null };
    if (hadPending) emitStateChanged();
    await oauthPkce.dispose();
    assertCurrent(gen);
    return gen;
  }
  /** @param {number} gen */
  function enterBrowserWait(gen) {
    assertCurrent(gen);
    if (!active) return;
    active.pendingBrowser = true;
    active.authorizeUrl = null;
    emitStateChanged();
  }
  /** @param {number} gen @param {import('./oauth-pkce').OAuthPkceFlowHandle} flow */
  function onFlowReady(gen, flow) {
    if (!isCurrent(gen) || !active) { void flow.cancel('OAuth sign-in cancelled').catch(() => undefined); return; }
    active.authorizeUrl = typeof flow.authorizationUrl === 'string' ? flow.authorizationUrl : null;
    emitStateChanged();
  }
  /** @param {number} gen */
  const commitIfCurrent = (gen) => { assertCurrent(gen); active = null; };
  /** @param {number} gen */
  function clearIfCurrent(gen) {
    if (!isCurrent(gen)) return;
    const hadPending = Boolean(active && (active.pendingBrowser || active.authorizeUrl));
    active = null;
    if (hadPending) emitStateChanged();
  }
  async function invalidate() {
    seq += 1;
    const hadPending = Boolean(active && (active.pendingBrowser || active.authorizeUrl));
    active = null;
    await oauthPkce.dispose();
    return hadPending;
  }
  return { getPendingState, isCurrent, assertCurrent, begin, enterBrowserWait, onFlowReady, commitIfCurrent, clearIfCurrent, invalidate };
}

/**
 * Check whether `activeSession` still matches an async-captured session identity
 * by `sessionEpoch + (serverOrigin, userId)` so silent accessToken rotations never conflict.
 * @param {import('./session-store').CloudSessionRecord | null | undefined} activeSession
 * @param {{ serverOrigin: string, userId?: string | null, sessionEpoch?: number } | null | undefined} expectedSession
 * @param {number} [currentSessionEpoch]
 * @returns {boolean}
 */
function matchesExpectedSession(activeSession, expectedSession, currentSessionEpoch) {
  if (!expectedSession) return Boolean(activeSession);
  if (
    expectedSession.sessionEpoch !== undefined
    && currentSessionEpoch !== undefined
    && currentSessionEpoch !== expectedSession.sessionEpoch
  ) {
    return false;
  }
  return Boolean(
    activeSession
    && activeSession.serverOrigin === expectedSession.serverOrigin
    && (!expectedSession.userId || activeSession.userId === expectedSession.userId),
  );
}

/**
 * Serialize Space summaries with sorted object keys to avoid key-order false diffs.
 * @param {Array<Record<string, any>>} list
 * @returns {string}
 */
function canonicalSpacesJson(list) {
  return JSON.stringify((list || []).map((item) => {
    if (!isPlainObject(item)) return item;
    /** @type {Record<string, any>} */
    const sorted = {};
    for (const key of Object.keys(item).sort()) sorted[key] = item[key];
    return sorted;
  }));
}

/**
 * Compute updated `spaces` and `activeSpaceId` from `/api/v1/auth/me` and whether either changed.
 * @param {Array<Record<string, any>>} prevSpaces
 * @param {string | null} prevActiveSpaceId
 * @param {Record<string, any> | null | undefined} me
 */
function computeNextSpacesSync(prevSpaces, prevActiveSpaceId, me) {
  let spaces = prevSpaces;
  let spacesChanged = false;
  if (Array.isArray(me?.spaces)) {
    const prevNormalized = (prevSpaces || []).map(normalizeSpaceSummary);
    const nextSpaces = me.spaces.map(normalizeSpaceSummary);
    spacesChanged = canonicalSpacesJson(nextSpaces) !== canonicalSpacesJson(prevNormalized);
    spaces = nextSpaces;
  }
  let activeSpaceId = prevActiveSpaceId;
  const current = typeof me?.activeSpace?.id === 'string' ? me.activeSpace.id.trim() : '';
  if (Array.isArray(me?.spaces) && !spaces.some(space => space.id === prevActiveSpaceId)) {
    activeSpaceId = spaces.find(space => space.id === current)?.id || spaces[0]?.id || null;
  } else if (!prevActiveSpaceId && current) {
    activeSpaceId = current;
  }
  const spaceIdChanged = activeSpaceId !== prevActiveSpaceId;
  const accountHubSpaceId = normalizeOptionalSpaceId(me?.accountHubSpaceId);
  return {
    spaces,
    activeSpaceId,
    accountHubSpaceId,
    changed: spacesChanged || spaceIdChanged,
  };
}

/**
 * @param {unknown} payload
 * @param {string} officialOrigin
 * @returns {{ mode: 'official' | 'self-hosted', targetOrigin: string, verify: boolean }}
 */
function resolveServerTargetOrigin(payload, officialOrigin) {
  if (!isPlainObject(payload) || (payload.mode !== 'official' && payload.mode !== 'self-hosted')) {
    throw createCloudError('VALIDATION_ERROR', "mode must be 'official' or 'self-hosted'");
  }
  if (payload.mode === 'official') {
    if (!officialOrigin) {
      throw createCloudError('OFFICIAL_CLOUD_UNAVAILABLE', '当前未配置官方云服务，请使用自建服务器');
    }
    return { mode: 'official', targetOrigin: officialOrigin, verify: Boolean(payload.verify) };
  }
  const rawOrigin = typeof payload.serverOrigin === 'string' ? payload.serverOrigin.trim() : '';
  if (!rawOrigin) {
    throw createCloudError('SERVER_ORIGIN_REQUIRED', '请填写服务器地址');
  }
  return { mode: 'self-hosted', targetOrigin: normalizeServerOrigin(rawOrigin), verify: Boolean(payload.verify) };
}

/**
 * @param {{ getServerInfo: (origin: string) => Promise<any> }} apiClient
 * @param {string} targetOrigin
 * @param {() => void} [onBeforeThrow]
 */
async function probeServerInfoForAuth(apiClient, targetOrigin, onBeforeThrow) {
  try {
    return await apiClient.getServerInfo(targetOrigin);
  } catch (error) {
    if (error && /** @type {any} */ (error).code === 'SERVER_UNREACHABLE') {
      onBeforeThrow?.();
      throw error;
    }
    return null;
  }
}

/**
 * Resolve requested vs configured server origin for auth flows, updating stored preference if switched.
 * @param {string | undefined} requestedOrigin
 * @param {{ mode: 'official' | 'self-hosted', serverOrigin: string }} currentConfig
 * @param {string} userDataDir
 * @param {string} officialOrigin
 * @returns {{ targetOrigin: string, nextServerConfig: { mode: 'official' | 'self-hosted', serverOrigin: string } }}
 */
function resolveTargetOriginAndPersist(requestedOrigin, currentConfig, userDataDir, officialOrigin) {
  const candidate = typeof requestedOrigin === 'string' && requestedOrigin.trim()
    ? requestedOrigin.trim()
    : currentConfig.serverOrigin;
  if (!candidate) {
    throw createCloudError('SERVER_ORIGIN_REQUIRED', '请先填写服务器地址');
  }
  const targetOrigin = normalizeServerOrigin(candidate);
  let nextServerConfig = currentConfig;
  if (targetOrigin !== currentConfig.serverOrigin) {
    const nextMode = resolveSessionServerMode(targetOrigin, officialOrigin);
    nextServerConfig = saveServerPreference(userDataDir, nextMode, targetOrigin);
  }
  return { targetOrigin, nextServerConfig };
}

/**
 * Format public desktop cloud status payload for `getDesktopCloudStatus`.
 * @param {Record<string, any>} snapshot
 */
function formatDesktopCloudStatus(snapshot) {
  return {
    ok: true,
    signedIn: snapshot.signedIn,
    serverOrigin: snapshot.serverOrigin || null,
    activeSpaceId: snapshot.activeSpaceId || null,
    deviceId: snapshot.deviceState?.deviceId || null,
  };
}

/**
 * Create trust mode, tamper reset, and standing-grant operations for cloud runtime.
 * @param {{
 *   deviceTrust: any,
 *   tunnelPool: any,
 *   apiClient: any,
 *   refreshManager: { withFreshAuth: (fn: (auth: { serverOrigin: string, accessToken: string }) => Promise<any>) => Promise<any> },
 *   getActiveSession: () => any,
 *   getActiveSpaceId: () => string | null,
 *   authority: () => any,
 *   emitStateChanged: () => void,
 *   getState: () => any,
 *   log: (line: string) => void,
 * }} deps
 */
function createCloudTrustOps(deps) {
  const { deviceTrust, tunnelPool, apiClient, refreshManager, getActiveSession, getActiveSpaceId, authority, emitStateChanged, getState, log } = deps;

  /** @param {{ mode: 'enforce' | 'observe' | 'off', reason?: string }} payload */
  async function setTrustMode(payload) {
    if (!isPlainObject(payload)) {
      throw createCloudError('VALIDATION_ERROR', 'setTrustMode payload must be an object');
    }
    await deviceTrust.setMode(payload.mode, { reason: payload.reason || '' });
    tunnelPool.notifyTrustStateChanged();
    emitStateChanged();
    return getState();
  }

  /** @param {{ reason?: string }} [payload] */
  async function resetTrustAfterTamper(payload = {}) {
    const reason = isPlainObject(payload) && typeof payload.reason === 'string' && payload.reason.trim()
      ? payload.reason.trim()
      : undefined;
    await deviceTrust.resetAfterTamper(reason ? { reason } : {});
    tunnelPool.notifyTrustStateChanged();
    emitStateChanged();
    return getState();
  }

  /** @param {Record<string, any>} payload */
  async function grantStanding(payload) {
    if (!isPlainObject(payload)) {
      throw createCloudError('VALIDATION_ERROR', 'grantStanding payload must be an object');
    }
    const { ttlDays, input } = buildStandingGrantPayload(payload, getActiveSpaceId(), authority());
    const { grant } = await deviceTrust.issueStandingGrant(input);
    if (getActiveSession()) {
      try {
        const receipt = await refreshManager.withFreshAuth(({ serverOrigin, accessToken }) => apiClient.createStandingGrantRemote(serverOrigin, accessToken, input.spaceId, {
          botId: grant.botId,
          deviceId: grant.deviceId,
          logicalRepoKey: grant.logicalRepoKey || null,
          allowedTier: grant.allowedTier,
          toolAllowlist: grant.toolAllowlist,
          pathPrefixes: grant.pathPrefixes,
          commandPrefixes: grant.commandPrefixes,
          ttlDays: Math.max(1, Math.round(ttlDays)),
          localAttestation: JSON.stringify(grant.localAttestation),
        }));
        const remoteId = receipt?.grantId || receipt?.id;
        if (remoteId) deviceTrust.linkRemoteGrant(grant.grantId, remoteId);
      } catch (error) {
        log(`remote standing-grant sync skipped: ${errorMessageOf(error)}`);
      }
    }
    emitStateChanged();
    return { grant, state: getState() };
  }

  /** @param {{ grantId: string }} payload */
  async function revokeStanding(payload) {
    if (!isPlainObject(payload)) {
      throw createCloudError('VALIDATION_ERROR', 'revokeStanding payload must be an object');
    }
    const grantId = normalizeNonEmptyId(payload.grantId, 'grantId', 256);
    const grant = deviceTrust.load().standingGrants.find((/** @type {any} */ row) => row.grantId === grantId);
    if (grant?.remoteGrantId) {
      await refreshManager.withFreshAuth(({ serverOrigin, accessToken }) =>
        apiClient.revokeStandingGrantRemote(serverOrigin, accessToken, grant.spaceId, grant.remoteGrantId));
    }
    deviceTrust.revokeStandingGrant(grantId);
    emitStateChanged();
    return getState();
  }

  return { setTrustMode, resetTrustAfterTamper, grantStanding, revokeStanding };
}

module.exports = {
  TUNNEL_CAPABILITIES,
  optionalFiniteTimestampMs,
  resolveUserAvatarUrl,
  loadServerPreference,
  saveServerPreference,
  formatCloudRuntimeState,
  resolveVerifiedAccountHubSpaceId,
  normalizeSpaceSummary,
  mergeUpdatedSpace,
  resolveSignInProfile,
  resolveTokenExpiresAtMs,
  pickInitialSpaceId,
  computeNextUserProfile,
  captureExpectedSession,
  matchesExpectedSession,
  computeNextSpacesSync,
  createCloudTrustOps,
  createAuthAttemptController,
  resolveServerTargetOrigin,
  probeServerInfoForAuth,
  resolveTargetOriginAndPersist,
  formatDesktopCloudStatus,
};
