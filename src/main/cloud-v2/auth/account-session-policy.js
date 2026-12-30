'use strict';

/**
 * Pure policy, error classification, and 3-axis view projection helpers for `account-sessions.js`.
 */

const { createCloudError, errorCodeOf } = require('../../crypto-envelope');
const {
  TARGET_KINDS,
  deriveCloudEndpointId,
  deriveCloudNodeId,
  computeTargetKey,
} = require('../../../shared/env-contract/target-ref');
const {
  AUTH_STATES,
  RUNTIME_STATES,
  LINK_STATES,
  isAuthRevocationErrorCode,
  normalizeLinkState,
  deriveTargetAccessGates,
} = require('../../../shared/env-contract/target-state');
const { deriveTrustTier, classifyBilling } = require('../security/target-policy');
const { CONNECTION_STATES } = require('../gateway/connection-fsm');

/**
 * @typedef {import('./multi-origin-store').OriginConnectionRecord} Connection
 * @typedef {import('./multi-origin-store').OriginTokenBundle} Credentials
 * @typedef {ReturnType<typeof import('../provider/wisle-cloud-provider').createWisleCloudProvider>} Provider
 * @typedef {Awaited<ReturnType<Provider['listSpaces']>>['spaces']} Spaces
 * @typedef {import('../../../shared/env-contract/target-state').AuthState} AuthState
 * @typedef {import('../../../shared/env-contract/target-state').RuntimeState} RuntimeState
 * @typedef {import('../../../shared/env-contract/target-state').LinkState} LinkState
 * @typedef {import('../gateway/connection-fsm').ConnectionState} ConnectionState
 */

/**
 * Local identity/origin mismatches that make a saved connection unusable until re-sign-in.
 * Distinct from server-confirmed token revocation, and NEVER includes generic HTTP 403.
 */
const IDENTITY_MISMATCH_CODES = new Set([
  'PRIMARY_ORIGIN_MISMATCH',
  'ACCOUNT_MISMATCH',
  'TENANT_MISMATCH',
]);

/**
 * Error codes that should not retry automatically in non-forced `restore(false)`.
 * Note: `SPACE_ID_REQUIRED` and `SPACE_ACCESS_DENIED` stop auto-retry loops without
 * erasing credentials or falsely reporting `auth_expired`.
 */
const NON_RETRYABLE_RESTORE_CODES = new Set([
  'AUTH_REQUIRED',
  'INVALID_CREDENTIALS',
  'DEVICE_REVOKED',
  'OAUTH_REFRESH_REVOKED',
  'INVALID_GRANT',
  'AUTH_REVOKED',
  'ACCOUNT_MISMATCH',
  'TENANT_MISMATCH',
  'SPACE_ACCESS_DENIED',
  'SPACE_ID_REQUIRED',
  'PRIMARY_ORIGIN_MISMATCH',
]);

const AUTHORITATIVE_AUTH_CODES = new Set([
  'AUTH_REQUIRED',
  'INVALID_CREDENTIALS',
  'UNAUTHORIZED',
  'AUTH_EXPIRED',
]);

/** @param {unknown} err */
function httpStatusOf(err) {
  if (err && typeof err === 'object' && 'status' in err) {
    const raw = /** @type {{ status?: unknown }} */ (err).status;
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  }
  return 0;
}

/**
 * Tag errors thrown by authoritative auth endpoints (`getAuthStatus`, `refresh`) so
 * downstream catch blocks distinguish auth-endpoint 401 from generic data/RBAC 401/403.
 * @param {unknown} err
 */
function markAuthEndpointError(err) {
  if (err && typeof err === 'object') {
    try {
      Object.defineProperty(err, '__authoritativeAuth', { value: true, enumerable: false, configurable: true });
    } catch {
      // Ignore frozen error objects.
    }
  }
  return err;
}

/** @param {unknown} err */
function isFromAuthoritativeAuth(err) {
  return Boolean(err && typeof err === 'object' && /** @type {{ __authoritativeAuth?: unknown }} */ (err).__authoritativeAuth === true);
}

/**
 * Only explicit server-confirmed revocation (`DEVICE_REVOKED`, `OAUTH_REFRESH_REVOKED`,
 * `INVALID_GRANT`, `AUTH_REVOKED`), local identity mismatch, or a 401 from an
 * authoritative auth/refresh endpoint terminates authentication (`auth_expired`).
 * Generic HTTP 403 (WAF/CDN/RBAC/billing/`SPACE_ACCESS_DENIED`) NEVER detaches a session.
 * @param {unknown} err
 * @param {{ fromAuthoritativeAuth?: boolean }} [opts]
 */
function isAuthTerminalError(err, opts = {}) {
  const code = errorCodeOf(err);
  if (code.startsWith('PROXY_') || code.startsWith('SSRF_')) return false;
  if (isAuthRevocationErrorCode(code) || IDENTITY_MISMATCH_CODES.has(code)) return true;
  if (opts.fromAuthoritativeAuth !== true) return false;
  return AUTHORITATIVE_AUTH_CODES.has(code) || httpStatusOf(err) === 401;
}

/** @param {unknown} err */
function isRetryableAuthStatus(err) {
  const code = errorCodeOf(err);
  if (code.startsWith('PROXY_') || code.startsWith('SSRF_')) return false;
  if (isAuthRevocationErrorCode(code)) return false;
  return httpStatusOf(err) === 401 || code === 'UNAUTHORIZED' || code === 'AUTH_EXPIRED';
}

/** @param {{kind:string,origin:string,allowPrivateNetwork?:boolean,allowLoopbackDev?:boolean}} conn */
function providerKey(conn) {
  if (conn.kind === TARGET_KINDS.PRIMARY_CLOUD) return 'wisle-cloud';
  // Network consent belongs to a connection. Never widen another account's policy.
  const suffix = (conn.allowPrivateNetwork ? ':private' : '') + (conn.allowLoopbackDev ? ':dev' : '');
  return `self-hosted:${conn.origin}${suffix}`;
}

/** @param {Connection} conn @param {string} primaryOrigin */
function describeTarget(conn, primaryOrigin) {
  const spaceId = conn.spaceId || 'default';
  const endpointId = deriveCloudEndpointId(spaceId);
  const kind = conn.kind;
  return {
    targetKey: computeTargetKey({ connectionId: conn.connectionId, spaceId, endpointId }),
    connectionId: conn.connectionId, spaceId, endpointId, kind, origin: conn.origin,
    partition: { origin: conn.origin, userId: conn.userId, tenantId: conn.tenantId },
    providerId: providerKey(conn),
    nodeId: deriveCloudNodeId(conn.origin, spaceId),
    trustTier: deriveTrustTier({ kind, origin: conn.origin, primaryOrigin }),
    ...classifyBilling({ kind, modelSource: kind === TARGET_KINDS.PRIMARY_CLOUD ? 'official-proxy' : 'byok' }),
    displayName: conn.displayName,
  };
}

/** @param {Spaces} spaces @param {string|null|undefined} id */
function selectMemberSpace(spaces, id) {
  if (!id && spaces.length !== 1) throw createCloudError('SPACE_ID_REQUIRED', 'Select a space for this account');
  const space = id ? spaces.find((item) => item.id === id) : spaces[0];
  if (!space?.tenantId) throw createCloudError('SPACE_ACCESS_DENIED', 'Cannot verify membership of this space');
  return space;
}

/**
 * Build scoped refresh metadata so `revokeScopedConnection` never revokes a sibling same-origin account.
 * @param {Pick<Connection,'connectionId'|'userId'|'tenantId'|'spaceId'>} conn
 * @param {AbortSignal} [signal]
 */
function refreshMetaFor(conn, signal) {
  return {
    connectionId: conn.connectionId,
    userId: conn.userId,
    tenantId: conn.tenantId ?? null,
    spaceId: conn.spaceId ?? null,
    signal,
  };
}

/** @param {Provider} provider @param {Parameters<Provider['getAuthStatus']>[0]} ctx */
async function readAuthStatus(provider, ctx) {
  try {
    return await provider.getAuthStatus(ctx);
  } catch (err) {
    throw markAuthEndpointError(err);
  }
}

/**
 * @param {Provider} provider
 * @param {Credentials} credentials
 * @param {string} [expectedUser]
 * @param {{ connectionId?: string, userId?: string, tenantId?: string | null, spaceId?: string | null, signal?: AbortSignal }} [meta]
 */
async function verifyAccount(provider, credentials, expectedUser, meta = {}) {
  const ctx = {
    accessToken: credentials.accessToken,
    connectionId: meta.connectionId,
    userId: meta.userId ?? expectedUser,
    tenantId: meta.tenantId ?? null,
    spaceId: meta.spaceId ?? null,
    signal: meta.signal,
  };
  const account = await readAuthStatus(provider, ctx);
  if (expectedUser && expectedUser !== account.userId) {
    throw createCloudError('ACCOUNT_MISMATCH', 'Credentials belong to another account');
  }
  const { spaces } = await provider.listSpaces({ ...ctx, userId: account.userId });
  return { account, spaces };
}

/** @param {Connection} conn @param {string} accessToken @param {AbortSignal} [signal] */
function context(conn, accessToken, signal) {
  return {
    accessToken, connectionId: conn.connectionId, userId: conn.userId, spaceId: conn.spaceId,
    tenantId: conn.tenantId, signal,
  };
}

/**
 * @param {{ hasLiveSession: boolean, isAuthExpired: boolean, isVerified: boolean, isNonRetryableNonAuth: boolean }} flags
 * @returns {AuthState}
 */
function resolveViewAuthState(flags) {
  if (flags.hasLiveSession) return AUTH_STATES.AUTHENTICATED;
  if (flags.isAuthExpired) return AUTH_STATES.AUTH_EXPIRED;
  if (flags.isVerified && flags.isNonRetryableNonAuth) return AUTH_STATES.AUTHENTICATED;
  return AUTH_STATES.RESTORING;
}

/**
 * @param {{ fsmState: ConnectionState | undefined, hasLiveSession: boolean, isAuthExpired: boolean, isNonRetryableNonAuth: boolean, failCode: string | null }} info
 * @returns {ConnectionState}
 */
function resolveViewConnectionState(info) {
  if (info.fsmState) return info.fsmState;
  if (info.hasLiveSession) return CONNECTION_STATES.PROBING;
  if (info.isAuthExpired) return CONNECTION_STATES.DISCONNECTED;
  if (info.isNonRetryableNonAuth) return CONNECTION_STATES.DEGRADED;
  return info.failCode ? CONNECTION_STATES.RECONNECTING : CONNECTION_STATES.PROBING;
}

/**
 * @param {{ hasLiveSession: boolean, isAuthExpired: boolean, isNonRetryableNonAuth: boolean, failCode: string | null, connectionState: ConnectionState }} info
 * @returns {LinkState}
 */
function resolveViewLinkState(info) {
  if (info.isAuthExpired) return LINK_STATES.OFFLINE;
  if (info.hasLiveSession) return normalizeLinkState(info.connectionState, LINK_STATES.ONLINE);
  if (info.isNonRetryableNonAuth) return normalizeLinkState(info.connectionState, LINK_STATES.RECONNECTING);
  if (info.failCode) return LINK_STATES.RECONNECTING;
  return LINK_STATES.ONLINE;
}

/**
 * @param {{ hasLiveSession: boolean, failCode: string | null, authState: AuthState, spaceId: string | null | undefined }} info
 * @returns {string | null}
 */
function resolveViewDisabledReason(info) {
  if (info.hasLiveSession || info.failCode) return info.failCode;
  if (info.authState === AUTH_STATES.RESTORING) return null;
  return info.spaceId ? 'AUTH_REQUIRED' : 'SPACE_NOT_SELECTED';
}

/**
 * Project a stored connection record and optional live session into the canonical 3-axis view.
 * @param {object} params
 * @param {Connection} params.conn
 * @param {string} params.primaryOrigin
 * @param {{ generationId: number, runtimeState: RuntimeState, spaces: Spaces, avatarUrl?: string|null } | undefined} params.session
 * @param {ConnectionState | undefined} params.fsmState
 * @param {string | null} params.failCode
 * @param {boolean} params.isAuthExpired
 * @param {boolean} params.isVerified
 */
function buildAccountView({ conn, primaryOrigin, session, fsmState, failCode, isAuthExpired, isVerified }) {
  const hasLiveSession = Boolean(session?.generationId);
  const expired = !hasLiveSession && isAuthExpired;
  const isNonRetryableNonAuth = !hasLiveSession && !expired && Boolean(failCode && NON_RETRYABLE_RESTORE_CODES.has(failCode));
  const authState = resolveViewAuthState({ hasLiveSession, isAuthExpired: expired, isVerified, isNonRetryableNonAuth });
  const runtimeState = hasLiveSession && session ? session.runtimeState : RUNTIME_STATES.UNKNOWN;
  const connectionState = resolveViewConnectionState({ fsmState, hasLiveSession, isAuthExpired: expired, isNonRetryableNonAuth, failCode });
  const linkState = resolveViewLinkState({ hasLiveSession, isAuthExpired: expired, isNonRetryableNonAuth, failCode, connectionState });
  const rawGates = deriveTargetAccessGates({ authState, runtimeState, linkState, liveGenerationValid: hasLiveSession });
  const accessGates = {
    known: rawGates.known,
    canControl: rawGates.canControl && hasLiveSession,
    canDispatch: rawGates.canDispatch && hasLiveSession,
  };
  return {
    ...describeTarget(conn, primaryOrigin),
    spaceId: conn.spaceId,
    userId: conn.userId,
    tenantId: conn.tenantId,
    updatedAtMs: conn.updatedAtMs,
    allowPrivateNetwork: conn.allowPrivateNetwork,
    spaces: session?.spaces ?? [],
    ...(session?.avatarUrl ? { avatarUrl: new URL(session.avatarUrl, conn.origin).href } : {}),
    authState,
    runtimeState,
    linkState,
    accessGates,
    authenticated: authState === AUTH_STATES.AUTHENTICATED,
    available: accessGates.canControl,
    generationId: session?.generationId ?? 0,
    state: connectionState,
    connectionState,
    disabledReason: resolveViewDisabledReason({ hasLiveSession, failCode, authState, spaceId: conn.spaceId }),
  };
}

/**
 * Resolve normalized login target config and tokens for `login` / `addOtherCloud`.
 * @param {{action:'login'|'addOtherCloud', origin?:string, allowPrivateNetwork?:boolean, allowLoopbackDev?:boolean,
 * usernameOrEmail?:string,password?:string,accessToken?:string,refreshToken?:string|null,expiresAtMs?:number|null,
 * userId?:string,tenantId?:string|null,spaceId?:string|null,displayName?:string}} input
 * @param {string} primaryOrigin
 */
function resolveLoginTarget(input, primaryOrigin) {
  const { canonicalizeOrigin } = require('../../../shared/env-contract/target-ref');
  const primary = input.action === 'login';
  const origin = canonicalizeOrigin(input.origin || primaryOrigin);
  if (primary !== (origin === primaryOrigin)) {
    throw createCloudError('PRIMARY_ORIGIN_MISMATCH', 'Use the configured origin for your primary account');
  }
  const isLoopback = ['127.0.0.1', '[::1]', 'localhost'].includes(new URL(origin).hostname);
  return {
    primary,
    origin,
    config: {
      kind: primary ? TARGET_KINDS.PRIMARY_CLOUD : TARGET_KINDS.OTHER_CLOUD,
      origin,
      allowLoopbackDev: primary ? isLoopback : input.allowLoopbackDev === true,
      allowPrivateNetwork: !primary && input.allowPrivateNetwork === true,
    },
  };
}

/**
 * Resolve login display name with safe fallback.
 * @param {{ displayName?: string }} input
 * @param {{ displayName?: string }} account
 * @param {boolean} primary
 * @param {string} origin
 */
function resolveLoginDisplayName(input, account, primary, origin) {
  return input.displayName || account.displayName || (primary ? 'Wisle Cloud' : new URL(origin).host);
}

/**
 * Transition an active session's FSM back out of `Degraded`/`Reconnecting`/`Probing`
 * without falsely claiming `Connected` when `runtimeState` is still `unknown`.
 * @param {ReturnType<typeof import('../gateway/connection-fsm').createConnectionFsm> | undefined} fsm
 * @param {{ fsmGenId: number, runtimeState: RuntimeState }} session
 * @param {string} reason
 * @param {(nextState: ConnectionState, reason: string) => void} fallbackTransition
 */
function restoreFsmForRuntimeState(fsm, session, reason, fallbackTransition) {
  if (!fsm) return;
  if (session.runtimeState === RUNTIME_STATES.ACTIVE || session.runtimeState === RUNTIME_STATES.ONLINE) {
    fsm.markConnected(session.fsmGenId, reason);
  } else if (session.runtimeState === RUNTIME_STATES.SLEEPING) {
    fsm.markSleeping(session.fsmGenId, reason);
  } else if (session.runtimeState === RUNTIME_STATES.WARMING) {
    fsm.markWarming(session.fsmGenId, reason);
  } else {
    fallbackTransition(CONNECTION_STATES.PROBING, reason);
  }
}

/**
 * Tag the device matching this partition's real vault `deviceId` as `current: true`
 * (preserving any server-supplied `current`/`isCurrent`) and derive `selfMachineId`
 * strictly from that matched device's real `machineId`, falling back to the
 * persisted desktop `fallbackMachineId` so `refreshDevices()` never clobbers it to `null`.
 * @template {Record<string, unknown>} T
 * @param {T[]} rawDevices
 * @param {{ getOrCreateDeviceIdentity?: (partition: { origin: string, userId: string, tenantId: string | null }) => { deviceId?: string } } | null | undefined} vault
 * @param {Pick<Connection, 'origin' | 'userId' | 'tenantId'>} conn
 * @param {string | null} [fallbackMachineId]
 * @returns {{ devices: T[], selfMachineId: string | null }}
 */
function tagCurrentDeviceAndMachineId(rawDevices, vault, conn, fallbackMachineId = null) {
  let localDeviceId = null;
  if (vault && typeof vault.getOrCreateDeviceIdentity === 'function') {
    try {
      const id = vault.getOrCreateDeviceIdentity({
        origin: conn.origin,
        userId: conn.userId,
        tenantId: conn.tenantId ?? null,
      })?.deviceId;
      if (typeof id === 'string' && id.trim()) localDeviceId = id.trim();
    } catch {
      // Read-only or unavailable vault: leave current device untagged.
    }
  }
  const devices = (Array.isArray(rawDevices) ? rawDevices : []).map((dev) => {
    const isServerCurrent = dev.current === true || dev.isCurrent === true;
    const isVaultMatch = Boolean(localDeviceId && (dev.deviceId === localDeviceId || dev.id === localDeviceId));
    return (isServerCurrent || isVaultMatch) ? { ...dev, current: true } : dev;
  });
  const currentDevice = devices.find((dev) => dev.current === true || dev.isCurrent === true) ?? null;
  const fallback = typeof fallbackMachineId === 'string' && fallbackMachineId.trim()
    ? fallbackMachineId.trim()
    : null;
  const rawMachineId = currentDevice && typeof currentDevice.machineId === 'string' && currentDevice.machineId.trim()
    ? currentDevice.machineId.trim()
    : fallback;
  return { devices, selfMachineId: rawMachineId };
}

module.exports = {
  NON_RETRYABLE_RESTORE_CODES,
  markAuthEndpointError,
  isFromAuthoritativeAuth,
  isAuthTerminalError,
  isRetryableAuthStatus,
  providerKey,
  describeTarget,
  selectMemberSpace,
  refreshMetaFor,
  readAuthStatus,
  verifyAccount,
  context,
  buildAccountView,
  resolveLoginTarget,
  resolveLoginDisplayName,
  restoreFsmForRuntimeState,
  tagCurrentDeviceAndMachineId,
};
