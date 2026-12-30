'use strict';

/**
 * Canonical 3-axis Execution Target State Contract.
 *
 * Pure CommonJS leaf module (zero `zod`, zero Node-only dependencies — safe to
 * import from `src/main/`, `src/preload/`, `src/renderer/`, `src/shared/`, and
 * bundled plugin clients such as `vendor/dsh-cloud-v2/`).
 *
 * Decouples the three orthogonal target state axes:
 * - `authState`: persistent account identity (`restoring` | `signed_out` | `authenticated` | `auth_expired`)
 * - `runtimeState`: remote sandbox/host execution readiness (`active` | `warming` | `sleeping` | `unknown` | `online` | `offline`)
 * - `linkState`: local-to-control/data-plane network reachability (`online` | `reconnecting` | `offline`)
 */

/** @type {Readonly<{ RESTORING: 'restoring', SIGNED_OUT: 'signed_out', AUTHENTICATED: 'authenticated', AUTH_EXPIRED: 'auth_expired' }>} */
const AUTH_STATES = Object.freeze({
  RESTORING: 'restoring',
  SIGNED_OUT: 'signed_out',
  AUTHENTICATED: 'authenticated',
  AUTH_EXPIRED: 'auth_expired',
});

/** @type {Readonly<{ ACTIVE: 'active', WARMING: 'warming', SLEEPING: 'sleeping', UNKNOWN: 'unknown', ONLINE: 'online', OFFLINE: 'offline' }>} */
const RUNTIME_STATES = Object.freeze({
  ACTIVE: 'active',
  WARMING: 'warming',
  SLEEPING: 'sleeping',
  UNKNOWN: 'unknown',
  ONLINE: 'online',
  OFFLINE: 'offline',
});

/** @type {Readonly<{ ONLINE: 'online', RECONNECTING: 'reconnecting', OFFLINE: 'offline' }>} */
const LINK_STATES = Object.freeze({
  ONLINE: 'online',
  RECONNECTING: 'reconnecting',
  OFFLINE: 'offline',
});

/** @type {ReadonlySet<string>} */
const VALID_AUTH_STATES = new Set(Object.values(AUTH_STATES));
/** @type {ReadonlySet<string>} */
const VALID_RUNTIME_STATES = new Set(Object.values(RUNTIME_STATES));
/** @type {ReadonlySet<string>} */
const VALID_LINK_STATES = new Set(Object.values(LINK_STATES));

/**
 * Explicit server-confirmed credential revocation codes.
 * Generic HTTP 403 (WAF/CDN/RBAC/billing/SPACE_ACCESS_DENIED) is NEVER in this set.
 * @type {ReadonlySet<string>}
 */
const AUTH_REVOCATION_ERROR_CODES = Object.freeze(new Set([
  'DEVICE_REVOKED',
  'OAUTH_REFRESH_REVOKED',
  'INVALID_GRANT',
  'AUTH_REVOKED',
]));

/**
 * @typedef {'restoring' | 'signed_out' | 'authenticated' | 'auth_expired'} AuthState
 * @typedef {'active' | 'warming' | 'sleeping' | 'unknown' | 'online' | 'offline'} RuntimeState
 * @typedef {'online' | 'reconnecting' | 'offline'} LinkState
 *
 * @typedef {object} TargetAccessGates
 * @property {boolean} known
 * @property {boolean} canControl
 * @property {boolean} canDispatch
 *
 * @typedef {object} TargetUxState
 * @property {'restoring' | 'auth_expired' | 'reconnecting' | 'warming' | 'sleeping' | 'active' | 'unknown'} kind
 * @property {string} label
 * @property {'neutral' | 'warn'} tone
 * @property {boolean} quiet
 */

/**
 * Check whether an error code represents explicit server-confirmed auth revocation.
 * @param {unknown} code
 * @returns {boolean}
 */
function isAuthRevocationErrorCode(code) {
  return typeof code === 'string' && AUTH_REVOCATION_ERROR_CODES.has(code.trim());
}

/**
 * Normalize an arbitrary value into a canonical `AuthState`.
 * @param {unknown} value
 * @param {AuthState} [fallback]
 * @returns {AuthState}
 */
function normalizeAuthState(value, fallback = AUTH_STATES.SIGNED_OUT) {
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (VALID_AUTH_STATES.has(normalized)) {
      return /** @type {AuthState} */ (normalized);
    }
  }
  return fallback;
}

/**
 * Normalize a canonical runtime state or legacy `ConnectionState` / probe alias.
 * @param {unknown} value
 * @param {RuntimeState} [fallback]
 * @returns {RuntimeState}
 */
function normalizeRuntimeState(value, fallback = RUNTIME_STATES.UNKNOWN) {
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (VALID_RUNTIME_STATES.has(normalized)) {
      return /** @type {RuntimeState} */ (normalized);
    }
    if (normalized === 'connected' || normalized === 'ready' || normalized === 'running') {
      return RUNTIME_STATES.ACTIVE;
    }
    if (normalized === 'starting' || normalized === 'waking' || normalized === 'waiting') {
      return RUNTIME_STATES.WARMING;
    }
    if (normalized === 'stopped' || normalized === 'paused' || normalized === 'frozen' || normalized === 'idle_suspend') {
      return RUNTIME_STATES.SLEEPING;
    }
  }
  return fallback;
}

/**
 * Normalize a canonical link state or legacy `ConnectionState` alias.
 * @param {unknown} value
 * @param {LinkState} [fallback]
 * @returns {LinkState}
 */
function normalizeLinkState(value, fallback = LINK_STATES.ONLINE) {
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (VALID_LINK_STATES.has(normalized)) {
      return /** @type {LinkState} */ (normalized);
    }
    if (normalized === 'degraded') {
      return LINK_STATES.RECONNECTING;
    }
    if (normalized === 'disconnected') {
      return LINK_STATES.OFFLINE;
    }
    if (normalized === 'connected' || normalized === 'warming' || normalized === 'sleeping'
        || normalized === 'probing' || normalized === 'idle') {
      return LINK_STATES.ONLINE;
    }
  }
  return fallback;
}

/**
 * Derive capability gates from the 3-axis target state and live route generation validity.
 * @param {{ authState?: unknown, runtimeState?: unknown, linkState?: unknown, liveGenerationValid?: unknown }} input
 * @returns {TargetAccessGates}
 */
function deriveTargetAccessGates(input) {
  const authState = normalizeAuthState(input?.authState);
  const runtimeState = normalizeRuntimeState(input?.runtimeState);
  const linkState = normalizeLinkState(input?.linkState);
  const known = authState === AUTH_STATES.AUTHENTICATED || authState === AUTH_STATES.RESTORING;
  const canControl = authState === AUTH_STATES.AUTHENTICATED && linkState !== LINK_STATES.OFFLINE;
  const canDispatch = canControl
    && (runtimeState === RUNTIME_STATES.ACTIVE || runtimeState === RUNTIME_STATES.ONLINE)
    && Boolean(input?.liveGenerationValid);
  return { known, canControl, canDispatch };
}

/**
 * Derive restrained, user-facing UX state for an execution target (DESIGN.md).
 * Sleeping runtimes stay calm and quiet — never misreported as disconnected/offline.
 * @param {{ authState?: unknown, runtimeState?: unknown, linkState?: unknown } | null | undefined} target
 * @returns {TargetUxState}
 */
function deriveTargetUxState(target) {
  const authState = normalizeAuthState(target?.authState);
  const runtimeState = normalizeRuntimeState(target?.runtimeState);
  const linkState = normalizeLinkState(target?.linkState);

  if (authState === AUTH_STATES.RESTORING) {
    return { kind: 'restoring', label: '', tone: 'neutral', quiet: true };
  }
  if (authState === AUTH_STATES.AUTH_EXPIRED) {
    return { kind: 'auth_expired', label: '需重新登录', tone: 'warn', quiet: false };
  }
  if (linkState === LINK_STATES.RECONNECTING || linkState === LINK_STATES.OFFLINE) {
    return { kind: 'reconnecting', label: '网络重连中', tone: 'neutral', quiet: false };
  }
  if (runtimeState === RUNTIME_STATES.WARMING) {
    return { kind: 'warming', label: '启动中', tone: 'neutral', quiet: false };
  }
  if (runtimeState === RUNTIME_STATES.SLEEPING) {
    return { kind: 'sleeping', label: '休眠中', tone: 'neutral', quiet: true };
  }
  if (runtimeState === RUNTIME_STATES.ACTIVE || runtimeState === RUNTIME_STATES.ONLINE) {
    return { kind: 'active', label: '', tone: 'neutral', quiet: true };
  }
  return { kind: 'unknown', label: '', tone: 'neutral', quiet: true };
}

module.exports = {
  AUTH_STATES,
  RUNTIME_STATES,
  LINK_STATES,
  isAuthRevocationErrorCode,
  normalizeAuthState,
  normalizeRuntimeState,
  normalizeLinkState,
  deriveTargetAccessGates,
  deriveTargetUxState,
};
