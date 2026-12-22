/**
 * Pure normalization, validation, and error-formatting helpers for `cloud-store.js`.
 */

import { decodeDevicePresence, enrichDeviceWithPresence } from '../../../src/shared/cloud-multiplexer/device-status.js';
import { getActiveCloudLocale, translateCloud } from './locales.js';
import {
  canConsumeCloudShareState, normalizeCloudShareState, partitionContextSwitchCaches,
  pickRawCloudShare, resetAccountSwitchFields, resetSignedOutStateFields, resolveVerifiedAccountHubSpaceId,
} from './cloud-share-normalize.js';

export { normalizeCloudShareState, pickRawCloudShare, resolveVerifiedAccountHubSpaceId };

const EXECUTION_TARGETS = Object.freeze([
  'local',
  'cloud-sandbox',
  'cloud-local-target',
]);

const VALID_PLAN_IDS = new Set(['free', 'pro', 'max']);
const VALID_MACHINE_SIZES = new Set(['s_1c2g', 's_2c2g', 'm_2c4g']);
const OIDC_PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const TRUST_MODES = Object.freeze(['enforce', 'observe', 'off']);

const DEFAULT_ROUTING_POLICY = Object.freeze({
  tierOrder: Object.freeze(['personal', 'space', 'server_default']),
  blockServerFallback: false,
});

const BLOCKED_DEVICE_STATES = new Set(['tombstone', 'foreign', 'broken', 'orphaned', 'stopped']);
const VALID_TUNNEL_STATES = new Set(['connected', 'connecting', 'reconnecting', 'disconnected']);

/**
 * Normalize optional tunnel connection state enum with backward-compatible boolean fallback.
 * @param {unknown} raw
 * @param {boolean} [tunnelConnected]
 * @param {unknown} [prev]
 * @returns {'connected' | 'connecting' | 'reconnecting' | 'disconnected'}
 */
function normalizeTunnelState(raw, tunnelConnected, prev) {
  if (typeof raw === 'string') {
    const clean = raw.trim().toLowerCase();
    if (VALID_TUNNEL_STATES.has(clean)) {
      return /** @type {'connected' | 'connecting' | 'reconnecting' | 'disconnected'} */ (clean);
    }
  }
  if (typeof tunnelConnected === 'boolean') {
    return tunnelConnected ? 'connected' : 'disconnected';
  }
  if (typeof prev === 'string') {
    const cleanPrev = prev.trim().toLowerCase();
    if (VALID_TUNNEL_STATES.has(cleanPrev)) {
      return /** @type {'connected' | 'connecting' | 'reconnecting' | 'disconnected'} */ (cleanPrev);
    }
  }
  return 'disconnected';
}

/**
 * Normalize `deviceState` from either `cloud-runtime.js` object or string fallback.
 * @param {unknown} raw
 * @param {Record<string, any>} [prev]
 */
export function normalizeDeviceState(raw, prev) {
  if (typeof raw === 'string' && raw) {
    return {
      state: raw,
      reason: null,
      canConnect: raw === 'active',
      deviceId: prev?.deviceId || null,
      foreignUserId: null,
      minClientVersion: null,
    };
  }
  if (raw && typeof raw === 'object') {
    const rec = /** @type {Record<string, any>} */ (raw);
    const name = typeof rec.state === 'string' && rec.state ? rec.state : 'unpaired';
    return {
      state: name,
      reason: typeof rec.reason === 'string' ? rec.reason : null,
      canConnect: typeof rec.canConnect === 'boolean' ? rec.canConnect : name === 'active',
      deviceId: typeof rec.deviceId === 'string' ? rec.deviceId : null,
      foreignUserId: typeof rec.foreignUserId === 'string' ? rec.foreignUserId : null,
      minClientVersion: typeof rec.minClientVersion === 'string' ? rec.minClientVersion : null,
    };
  }
  return prev || {
    state: 'unpaired',
    reason: null,
    canConnect: false,
    deviceId: null,
    foreignUserId: null,
    minClientVersion: null,
  };
}

/**
 * Normalize `trustMode` from either `cloud-runtime.js` object or string fallback.
 * @param {unknown} raw
 * @param {Record<string, any>} [prev]
 */
export function normalizeTrustMode(raw, prev) {
  if (typeof raw === 'string' && raw) {
    return {
      mode: raw,
      effectiveMode: raw,
      sealIntact: true,
      tamperDetected: false,
      keychainUnavailable: false,
      lockedToEnforce: false,
      canDowngrade: true,
      canIssueStandingGrant: true,
      reason: null,
    };
  }
  if (raw && typeof raw === 'object') {
    const rec = /** @type {Record<string, any>} */ (raw);
    const mode = typeof rec.mode === 'string' && rec.mode ? rec.mode : 'enforce';
    const effectiveMode = typeof rec.effectiveMode === 'string' && rec.effectiveMode ? rec.effectiveMode : mode;
    const lockedToEnforce = Boolean(rec.lockedToEnforce);
    return {
      mode,
      effectiveMode,
      sealIntact: typeof rec.sealIntact === 'boolean' ? rec.sealIntact : true,
      tamperDetected: Boolean(rec.tamperDetected),
      keychainUnavailable: Boolean(rec.keychainUnavailable),
      lockedToEnforce,
      canDowngrade: typeof rec.canDowngrade === 'boolean' ? rec.canDowngrade : !lockedToEnforce,
      canIssueStandingGrant: typeof rec.canIssueStandingGrant === 'boolean' ? rec.canIssueStandingGrant : !lockedToEnforce,
      reason: typeof rec.reason === 'string' ? rec.reason : null,
    };
  }
  return prev || {
    mode: 'enforce',
    effectiveMode: 'enforce',
    sealIntact: true,
    tamperDetected: false,
    keychainUnavailable: false,
    lockedToEnforce: false,
    canDowngrade: true,
    canIssueStandingGrant: true,
    reason: null,
  };
}

/**
 * Extract state string name from normalized or raw `deviceState`.
 * @param {Record<string, any>} state
 * @returns {string}
 */
export function deviceStateNameOf(state) {
  const ds = state?.deviceState;
  if (typeof ds === 'string' && ds) return ds;
  if (ds && typeof ds.state === 'string' && ds.state) return ds.state;
  return 'unpaired';
}

/**
 * Determine whether the device state must block cloud backend routing/connections
 * (for publishing / paired-device execution).
 * @param {Record<string, any>} state
 * @returns {boolean}
 */
export function isDeviceBlocked(state) {
  const name = deviceStateNameOf(state);
  if (BLOCKED_DEVICE_STATES.has(name)) return true;
  if (state?.deviceState && typeof state.deviceState === 'object' && state.deviceState.canConnect === false) {
    return true;
  }
  return false;
}

/**
 * Determine whether the signed-in client is allowed to consume Account Hub live-share reads.
 * @param {Record<string, any>} state
 * @returns {boolean}
 */
export function canConsumeCloudShare(state) {
  return canConsumeCloudShareState(state, deviceStateNameOf);
}

function normalizeProviderEntry(item) {
  if (typeof item === 'string') {
    const id = item.trim();
    return id ? { id, name: id, kind: id } : null;
  }
  if (!item || typeof item !== 'object') return null;
  const id = String(item.id || item.provider || '').trim();
  if (!id) return null;
  const kind = item.kind ? String(item.kind) : id;
  const name = item.name ? String(item.name) : id;
  const startUrl = typeof item.startUrl === 'string' ? item.startUrl : undefined;
  return { id, name, kind, ...(startUrl ? { startUrl } : {}) };
}

/**
 * Normalize third-party OAuth providers returned by `window.shell.cloud.listAuthProviders`.
 * @param {unknown} raw
 * @returns {Array<{ id: string, name: string, kind: string, startUrl?: string }>}
 */
export function extractAuthProviders(raw) {
  if (!raw) return [];
  const root = typeof raw === 'object' && !Array.isArray(raw) && 'data' in /** @type {any} */ (raw)
    ? /** @type {any} */ (raw).data
    : raw;
  const list = Array.isArray(root) ? root : (root?.providers || root?.items || []);
  if (!Array.isArray(list)) return [];
  /** @type {Array<{ id: string, name: string, kind: string, startUrl?: string }>} */
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const entry = normalizeProviderEntry(item);
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    out.push(entry);
  }
  return out;
}

function firstNonEmptyString(values, fallback) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return fallback;
}

function normalizeLedgerEntry(entry, idx) {
  const rec = entry && typeof entry === 'object' ? entry : {};
  const id = firstNonEmptyString([String(rec.id || ''), String(rec.entryId || '')], String(idx));
  const kind = firstNonEmptyString([rec.kind, rec.type], 'usage');
  const description = firstNonEmptyString([rec.description, rec.note, rec.reason, kind], '');
  const amountCents = nullableFiniteNum(rec.amountCents);
  const createdAtMs = Number.isFinite(Number(rec.createdAtMs)) ? Number(rec.createdAtMs) : null;
  return { id, kind, amountCents, description, createdAtMs };
}

function pickLedgerList(root) {
  for (const cand of [root.ledger, root.items, root.ledgerItems, root.entries]) {
    if (Array.isArray(cand)) return cand;
  }
  return [];
}

function nullableFiniteNum(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function nonNegNum(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback;
  const num = Number(value);
  return Number.isFinite(num) ? Math.max(0, num) : fallback;
}

/**
 * Normalize a SpaceSummary record while preserving `sandboxMachineSize` and `sandboxConfigAllowed`.
 * @param {unknown} space
 */
export function normalizeSpaceEntry(space) {
  if (!space || typeof space !== 'object') return space;
  const rec = /** @type {Record<string, any>} */ (space);
  const rawSize = typeof rec.sandboxMachineSize === 'string' ? rec.sandboxMachineSize.trim() : '';
  const sandboxMachineSize = rawSize === 'm_2c4g' || rawSize === 's_2c2g' ? rawSize : 's_1c2g';
  return {
    ...rec,
    sandboxMachineSize,
    sandboxConfigAllowed: typeof rec.sandboxConfigAllowed === 'boolean' ? rec.sandboxConfigAllowed : null,
  };
}

/**
 * Extract auth/space context fingerprint used to detect cross-session or cross-space transitions.
 * @param {Record<string, any>} s
 */
export function authContextOf(s) {
  const userId = s?.user?.id || s?.user?.userId || s?.user?.email || '';
  return {
    signedIn: Boolean(s?.signedIn),
    serverOrigin: String(s?.serverOrigin || ''),
    userId: String(userId),
    activeSpaceId: String(s?.activeSpaceId || ''),
  };
}

/**
 * Compare two auth/space context fingerprints.
 * @param {ReturnType<typeof authContextOf>} a
 * @param {ReturnType<typeof authContextOf>} b
 * @param {{ checkSpace?: boolean }} [opts]
 */
export function sameAuthContext(a, b, { checkSpace = true } = {}) {
  if (a.signedIn !== b.signedIn) return false;
  if (a.serverOrigin !== b.serverOrigin) return false;
  if (a.userId !== b.userId) return false;
  if (checkSpace && a.activeSpaceId !== b.activeSpaceId) return false;
  return true;
}

function resolveSubscriptionDefaults(rec, planId) {
  const defaultPlanName = planId === 'max' ? 'Max' : (planId === 'pro' ? 'Pro' : 'Free');
  const allowedMachineSizes = Array.isArray(rec.allowedMachineSizes)
    ? rec.allowedMachineSizes.filter((s) => typeof s === 'string' && VALID_MACHINE_SIZES.has(s))
    : (planId === 'free' ? [] : ['s_1c2g', 'm_2c4g']);
  const rawDefaultSize = typeof rec.defaultMachineSize === 'string' ? rec.defaultMachineSize.trim() : '';
  const defaultMachineSize = VALID_MACHINE_SIZES.has(rawDefaultSize)
    ? rawDefaultSize
    : (allowedMachineSizes[0] || null);
  const defaultMaxCreds = planId === 'max' ? 500 : (planId === 'pro' ? 100 : 10);
  return { defaultPlanName, allowedMachineSizes, defaultMachineSize, defaultMaxCreds };
}

/**
 * Normalize optional subscription summary payload returned on billing account / redeem calls.
 * Returns `null` when absent so older servers remain fully backward compatible.
 * @param {unknown} raw
 * @returns {Record<string, any> | null}
 */
export function normalizeSubscriptionSummary(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rec = /** @type {Record<string, any>} */ (raw);
  const rawPlan = typeof rec.planId === 'string' ? rec.planId.trim().toLowerCase() : 'free';
  const planId = VALID_PLAN_IDS.has(rawPlan) ? rawPlan : 'free';
  const includedComputeMinutes = nonNegNum(rec.includedComputeMinutes, 0);
  const usedComputeMinutes = nonNegNum(rec.usedComputeMinutes, 0);
  const remainingComputeMinutes = rec.remainingComputeMinutes !== undefined && rec.remainingComputeMinutes !== null
    ? nonNegNum(rec.remainingComputeMinutes, 0)
    : Math.max(0, includedComputeMinutes - usedComputeMinutes);
  const { defaultPlanName, allowedMachineSizes, defaultMachineSize, defaultMaxCreds } = resolveSubscriptionDefaults(rec, planId);
  const paidFallback = planId !== 'free';

  return {
    subscriptionId: typeof rec.subscriptionId === 'string' ? rec.subscriptionId : null,
    ownerUserId: typeof rec.ownerUserId === 'string' ? rec.ownerUserId : null,
    planId,
    planName: firstNonEmptyString([rec.planName], defaultPlanName),
    status: firstNonEmptyString([rec.status], 'active'),
    billingCycle: firstNonEmptyString([rec.billingCycle], 'monthly'),
    source: firstNonEmptyString([rec.source], 'default'),
    includedComputeMinutes,
    usedComputeMinutes,
    remainingComputeMinutes,
    currentPeriodStartMs: nullableFiniteNum(rec.currentPeriodStartMs),
    currentPeriodEndMs: nullableFiniteNum(rec.currentPeriodEndMs),
    activeSandboxes: nonNegNum(rec.activeSandboxes, 0),
    maxConcurrentSandboxes: nonNegNum(rec.maxConcurrentSandboxes, 0),
    allowedMachineSizes,
    defaultMachineSize,
    sandboxDiskGb: nonNegNum(rec.sandboxDiskGb, 0),
    bundleStorageGb: nonNegNum(rec.bundleStorageGb, 0),
    allowCloudSandbox: typeof rec.allowCloudSandbox === 'boolean' ? rec.allowCloudSandbox : paidFallback,
    allowHandoff: typeof rec.allowHandoff === 'boolean' ? rec.allowHandoff : paidFallback,
    allowBundleSync: typeof rec.allowBundleSync === 'boolean' ? rec.allowBundleSync : paidFallback,
    maxSyncedCredentials: nonNegNum(rec.maxSyncedCredentials, defaultMaxCreds),
    enforcementEnabled: Boolean(rec.enforcementEnabled),
    paidBillingEnabled: typeof rec.paidBillingEnabled === 'boolean' ? rec.paidBillingEnabled : true,
  };
}

/** @param {Record<string, any>} root */
function billingAccount(root) {
  if (root.ok === false || root.enabled === false || root.account === null) return null;
  const account = root.account && typeof root.account === 'object' ? root.account : root;
  return account.balanceCents == null && account.balance == null && !root.subscription && !account.subscription ? null : account;
}
/**
 * Normalize billing summary returned by `window.shell.cloud.getBillingSummary`.
 * @param {unknown} raw
 * @returns {Record<string, any> | null}
 */
export function normalizeBillingSummary(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const root = /** @type {Record<string, any>} */ ('data' in raw && raw.data && typeof raw.data === 'object' ? raw.data : raw);
  const account = billingAccount(root);
  if (!account) return null;
  const currency = firstNonEmptyString([account.currency], 'USD').toUpperCase();
  const status = firstNonEmptyString([account.status], '');
  const subscription = normalizeSubscriptionSummary(root.subscription ?? account.subscription ?? null);
  return {
    loaded: true,
    ownerUserId: account.ownerUserId || subscription?.ownerUserId || null,
    balanceCents: nullableFiniteNum(account.balanceCents ?? account.balance),
    currency,
    quotaLimitCents: account.quotaLimitCents === null ? null : (nullableFiniteNum(account.quotaLimitCents ?? account.quotaCents) ?? undefined),
    usedThisPeriodCents: nullableFiniteNum(account.usedThisPeriodCents ?? account.usedCents),
    status,
    subscription,
    ledger: pickLedgerList(root).map(normalizeLedgerEntry),
  };
}

/**
 * Normalize a federated linked-server entry while stripping any secret fields.
 * @param {unknown} raw
 * @returns {Record<string, any> | null}
 */
export function normalizeLinkedServerEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rec = /** @type {Record<string, any>} */ (raw);
  const id = typeof rec.id === 'string' ? rec.id.trim() : '';
  const name = typeof rec.name === 'string' ? rec.name.trim() : '';
  const serverOrigin = typeof rec.serverOrigin === 'string' ? rec.serverOrigin.trim().replace(/\/+$/, '') : '';
  const oidcClientId = typeof rec.oidcClientId === 'string' ? rec.oidcClientId.trim() : '';
  const redirectUri = typeof rec.redirectUri === 'string' ? rec.redirectUri.trim() : '';
  if (!id || !name || !serverOrigin || !oidcClientId || !redirectUri) return null;
  const rawProvider = typeof rec.oidcProviderId === 'string' && rec.oidcProviderId.trim() ? rec.oidcProviderId.trim() : 'wisle';
  const oidcProviderId = OIDC_PROVIDER_ID_RE.test(rawProvider) ? rawProvider : 'wisle';
  return {
    id,
    name,
    serverOrigin,
    serverId: typeof rec.serverId === 'string' && rec.serverId.trim() ? rec.serverId.trim() : null,
    oidcProviderId,
    oidcClientId,
    redirectUri,
    allowAnyWisleUser: Boolean(rec.allowAnyWisleUser),
    createdAtMs: nonNegNum(rec.createdAtMs, 0),
    updatedAtMs: nonNegNum(rec.updatedAtMs, 0),
    lastUsedAtMs: nullableFiniteNum(rec.lastUsedAtMs),
  };
}

/**
 * Normalize `{ enabled, oidcIssuer, cached, servers }` payload from `listLinkedServers`.
 * @param {unknown} raw
 * @returns {{ enabled: boolean, oidcIssuer: string, cached: boolean, servers: Array<Record<string, any>> } | null}
 */
export function normalizeLinkedServersPayload(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const root = /** @type {Record<string, any>} */ ('data' in raw && raw.data && typeof raw.data === 'object' ? raw.data : raw);
  if (root.ok === false) return null;
  if (!Array.isArray(root.servers)) return null;
  return {
    enabled: Boolean(root.enabled),
    oidcIssuer: typeof root.oidcIssuer === 'string' ? root.oidcIssuer.trim().replace(/\/+$/, '') : '',
    cached: Boolean(root.cached),
    servers: root.servers.map(normalizeLinkedServerEntry).filter(Boolean),
  };
}

/**
 * Create a baseline empty cloud UI state (zero side effects for signed-out / web).
 * @returns {Record<string, any>}
 */
export function createEmptyCloudState() {
  return {
    available: false,
    loaded: false,
    signedIn: false,
    signInPending: false,
    authorizeUrl: null,
    officialAvailable: false,
    serverOrigin: '',
    serverMode: 'self-hosted',
    serverInfo: null,
    authProviders: [],
    user: null,
    activeSpaceId: '',
    accountHubSpaceId: '',
    machineId: '',
    spaces: [],
    deviceState: normalizeDeviceState('unpaired'),
    cloudShare: normalizeCloudShareState(null),
    profileSync: null,
    trustMode: normalizeTrustMode('enforce'),
    standingGrants: [],
    tunnelConnected: false,
    tunnelState: 'disconnected',
    tunnelError: '',
    tunnelReconnectAttempt: 0,
    activeTunnelTasks: [],
    proxyBaseUrl: null,
    localDevices: [],
    serverDevices: [],
    devices: [],
    syncedCredentials: [],
    routingPolicy: { tierOrder: [...DEFAULT_ROUTING_POLICY.tierOrder], blockServerFallback: false },
    billingSummary: null,
    billingStatus: 'unknown',
    linkedServers: [],
    linkedServersEnabled: false,
    linkedServersCached: false,
    linkedServersIssuer: '',
    lastLinkedServerSecret: null,
    lastBundleMigration: null,
    sessionExpired: false,
    sessionExpiredReason: '',
    subscriptionSyncVersion: 0,
    executionTarget: 'local',
    targetDeviceId: '',
    sessionTargets: {},
    sessionTargetMeta: {},
    busy: false,
    error: '',
    notice: '',
  };
}

const CLOUD_ERROR_PATTERNS = [
  [/SPACE_NOT_FOUND|selected space is no longer available/i, 'error.spaceNotFound'],
  [/SERVER_ORIGIN_REQUIRED|Please.*serverOrigin|填写服务器地址/i, 'error.serverOriginRequired'],
  [/OAUTH_CANCELLED|OAuth PKCE (manager disposed|flow cancelled)|OAuth sign-in cancelled|Sign-in superseded/i, ''],
  [/OAUTH_TIMEOUT|OAuth PKCE login timed out/i, 'error.oauthTimeout'],
  [/OAUTH_UNAVAILABLE/i, 'error.oauthUnavailable'],
  [/OFFICIAL_CLOUD_UNAVAILABLE/i, 'error.officialCloudUnavailable'],
  [/SERVER_UNREACHABLE|fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|timeout|aborted/i, 'error.serverUnreachable'],
  [/AUTH_INVALID_CREDENTIALS|Invalid credentials/i, 'error.invalidCredentials'],
  [/AUTH_SESSION_EXPIRED|INVALID_REFRESH_TOKEN|REFRESH_TOKEN_REVOKED|AUTH_REFRESH_TOKEN_INVALID|AUTH_REFRESH_TOKEN_EXPIRED/i, 'error.sessionExpired'],
  [/USER_ALREADY_EXISTS|already exists|already registered/i, 'error.userAlreadyExists'],
  [/VALIDATION_ERROR.*(http|origin|url)/i, 'error.invalidServerUrl'],
  [/^SUBSCRIPTION_REQUIRED(?::\s*)?$/i, 'error.subscriptionRequired'],
  [/^PLAN_LIMIT_EXCEEDED(?::\s*)?$/i, 'error.planLimitExceeded'],
  [/KEYCHAIN_UNAVAILABLE/i, 'error.keychainUnavailable'],
  [/CONFIRMATION_REQUIRED/i, 'error.confirmationRequired'],
  [/DEVICE_FOREIGN/i, 'error.deviceForeign'],
];

/**
 * Translate raw backend/IPC error codes into concise user-facing text.
 * @param {unknown} raw
 * @param {string} [locale]
 * @returns {string}
 */
export function formatCloudErrorMessage(raw, locale) {
  if (raw && typeof raw === 'object' && 'code' in raw && /** @type {any} */ (raw).code === 'OAUTH_CANCELLED') {
    return '';
  }
  const msg = raw instanceof Error ? raw.message : String(raw || '').trim();
  if (!msg) return '';
  const activeLocale = locale || getActiveCloudLocale();
  for (const [pattern, key] of CLOUD_ERROR_PATTERNS) {
    if (/** @type {RegExp} */ (pattern).test(msg)) {
      return key ? translateCloud(activeLocale, /** @type {string} */ (key)) : '';
    }
  }
  return msg.replace(/^[A-Z][A-Z0-9_]+:\s*/, '');
}

/**
 * Resolve `window.shell.cloud` without throwing in headless or browser-only runs.
 * @param {any} [explicitBridge]
 * @returns {any | null}
 */
export function resolveCloudBridge(explicitBridge) {
  if (explicitBridge && typeof explicitBridge.getState === 'function') {
    return explicitBridge;
  }
  const win = typeof globalThis !== 'undefined' ? /** @type {any} */ (globalThis).window || globalThis : null;
  const candidate = win?.shell?.cloud || win?.dshDesktop?.shell?.cloud || null;
  if (candidate && typeof candidate.getState === 'function') {
    return candidate;
  }
  return null;
}

/**
 * Normalize a routing policy object (`tierOrder`, `blockServerFallback`) into a UI preset key.
 * @param {unknown} policy
 * @returns {string}
 */
export function routingPresetOf(policy) {
  if (policy && typeof policy === 'object') {
    const rec = /** @type {{ tierOrder?: unknown, order?: unknown, blockServerFallback?: unknown }} */ (policy);
    const list = Array.isArray(rec.tierOrder) ? rec.tierOrder : (Array.isArray(rec.order) ? rec.order : null);
    if (list) {
      if (list[0] === 'personal' && rec.blockServerFallback === true) return 'personal-no-fallback';
      if (list[0] === 'space') return 'space-first';
      if (list[0] === 'server_default' || list[0] === 'server-default') return 'server-first';
    }
  }
  return 'personal-first';
}

/**
 * Build structured 3-tier routing policy aligned with `credential-broker.js` (`normalizeRoutingPolicy`).
 * @param {string} preset
 * @returns {{ tierOrder: Array<'personal' | 'space' | 'server_default'>, blockServerFallback: boolean }}
 */
export function buildRoutingPolicy(preset) {
  if (preset === 'space-first') {
    return { tierOrder: ['space', 'personal', 'server_default'], blockServerFallback: false };
  }
  if (preset === 'server-first') {
    return { tierOrder: ['server_default', 'personal', 'space'], blockServerFallback: false };
  }
  if (preset === 'personal-no-fallback') {
    return { tierOrder: ['personal', 'space', 'server_default'], blockServerFallback: true };
  }
  return { tierOrder: ['personal', 'space', 'server_default'], blockServerFallback: false };
}

/** @param {string} target */
export function normalizeExecutionTarget(target) {
  return EXECUTION_TARGETS.includes(target) ? target : 'local';
}

function deviceKeyOf(dev) {
  if (!dev || typeof dev !== 'object') return '';
  return dev.deviceId || dev.id || '';
}

function mergeDeviceEntry(prev, loc, id) {
  return {
    ...(prev || {}),
    ...loc,
    ...(prev?.status !== undefined ? { status: prev.status } : {}),
    ...(prev?.online !== undefined ? { online: prev.online } : {}),
    ...(prev?.activeJobs !== undefined ? { activeJobs: prev.activeJobs } : {}),
    ...(Array.isArray(prev?.capabilities) && prev.capabilities.length > 0 ? { capabilities: prev.capabilities } : {}),
    name: prev?.name || loc.name || id,
    platform: prev?.platform || loc.platform,
  };
}

/**
 * Merge `{ localDevices, serverDevices }` into one normalized deduplicated device list.
 * @param {any} devRes
 * @returns {{ localDevices: any[], serverDevices: any[], merged: any[] }}
 */
export function mergeDevicesResponse(devRes) {
  if (Array.isArray(devRes)) {
    const normalized = devRes.map((dev) => (dev && typeof dev === 'object' ? enrichDeviceWithPresence(dev) : dev));
    return { localDevices: [], serverDevices: normalized, merged: normalized };
  }
  if (!devRes || typeof devRes !== 'object') {
    return { localDevices: [], serverDevices: [], merged: [] };
  }
  const rawLocal = Array.isArray(devRes.localDevices) ? devRes.localDevices : [];
  const serverDevices = (Array.isArray(devRes.serverDevices)
    ? devRes.serverDevices
    : (Array.isArray(devRes.devices) ? devRes.devices : []))
    .map((dev) => (dev && typeof dev === 'object' ? enrichDeviceWithPresence(dev) : dev));
  const localDevices = rawLocal.map((dev) => (dev && typeof dev === 'object' ? enrichDeviceWithPresence(dev) : dev));
  const byId = new Map();
  for (const srv of serverDevices) {
    const id = deviceKeyOf(srv);
    if (id) byId.set(id, { ...srv });
  }
  for (const loc of rawLocal) {
    const id = deviceKeyOf(loc);
    if (id) byId.set(id, enrichDeviceWithPresence(mergeDeviceEntry(byId.get(id), loc, id)));
  }
  const merged = byId.size > 0 ? Array.from(byId.values()) : [...serverDevices, ...localDevices];
  return { localDevices, serverDevices, merged };
}

/**
 * List remote devices routable for the active signed-in Space (`serverDevices` only,
 * excluding current device and historical `localDevices` pairings).
 * @param {Record<string, any> | null | undefined} state
 * @returns {any[]}
 */
export function getRoutableRemoteDevices(state) {
  if (!state || !state.signedIn) return [];
  const currentDeviceId = String(state.deviceState?.deviceId || '').trim();
  const serverDevices = Array.isArray(state.serverDevices) ? state.serverDevices : [];
  return serverDevices.filter((dev) => {
    if (!dev || dev.isCurrent || dev.current || (dev.spaceId && dev.spaceId !== state.activeSpaceId)) return false;
    if (decodeDevicePresence(dev).revoked) return false;
    const devId = deviceKeyOf(dev);
    if (!devId) return false;
    if (currentDeviceId && devId === currentDeviceId) return false;
    return true;
  });
}

function resolvePendingAuthPatch(prev, src, signedIn) {
  const signInPending = typeof src.signInPending === 'boolean'
    ? src.signInPending
    : (signedIn ? false : prev.signInPending);
  let authorizeUrl = null;
  if (signInPending) {
    if (typeof src.authorizeUrl === 'string' && src.authorizeUrl.trim()) {
      authorizeUrl = src.authorizeUrl.trim();
    } else if (src.authorizeUrl !== null) {
      authorizeUrl = prev.authorizeUrl;
    }
  }
  return { signInPending, authorizeUrl };
}

function resolveTunnelPatch(prev, src, signedIn) {
  const tunnelConnected = typeof src.tunnelConnected === 'boolean'
    ? src.tunnelConnected
    : (signedIn ? Boolean(prev.tunnelConnected) : false);
  if (!signedIn) {
    return { tunnelConnected: false, tunnelState: 'disconnected', tunnelError: '', tunnelReconnectAttempt: 0 };
  }
  const tunnelState = src.tunnelState !== undefined
    ? normalizeTunnelState(src.tunnelState, tunnelConnected, prev.tunnelState)
    : (typeof src.tunnelConnected === 'boolean'
      ? (src.tunnelConnected ? 'connected' : 'disconnected')
      : normalizeTunnelState(prev.tunnelState, tunnelConnected, 'disconnected'));
  const tunnelError = typeof src.tunnelError === 'string'
    ? src.tunnelError.trim()
    : (src.tunnelError === null || tunnelState === 'connected' ? '' : String(prev.tunnelError || ''));
  const prevAttempt = Number.isFinite(prev.tunnelReconnectAttempt) ? Math.max(0, Math.floor(prev.tunnelReconnectAttempt)) : 0;
  const tunnelReconnectAttempt = typeof src.tunnelReconnectAttempt === 'number' && Number.isFinite(src.tunnelReconnectAttempt)
    ? Math.max(0, Math.floor(src.tunnelReconnectAttempt))
    : (tunnelState === 'connected' ? 0 : prevAttempt);
  return { tunnelConnected, tunnelState, tunnelError, tunnelReconnectAttempt };
}

function resolveIdentityMachineId(/** @type {any} */ prev, /** @type {any} */ src, /** @type {boolean} */ signedIn) {
  const share = pickRawCloudShare(src);
  const fromSrc = firstNonEmptyString([src.machineId, share?.machineId, src.deviceState?.machineId], '');
  return fromSrc || (signedIn ? String(prev.machineId || '') : '');
}

function resolveSignedInSpaceIds(/** @type {any} */ prev, /** @type {any} */ src, /** @type {boolean} */ signedIn) {
  if (!signedIn) return { activeSpaceId: '', accountHubSpaceId: '' };
  const activeRaw = src.activeSpaceId === undefined ? prev.activeSpaceId : src.activeSpaceId;
  const hubRaw = src.accountHubSpaceId !== undefined ? src.accountHubSpaceId : (src.user?.accountHubSpaceId ?? prev.accountHubSpaceId);
  return { activeSpaceId: String(activeRaw || ''), accountHubSpaceId: String(hubRaw || '') };
}

function resolveIdentityPatch(/** @type {any} */ prev, /** @type {any} */ src, /** @type {boolean} */ signedIn) {
  const spaces = Array.isArray(src.spaces) ? src.spaces.map(normalizeSpaceEntry) : (signedIn ? (prev.spaces || []).map(normalizeSpaceEntry) : []);
  const { activeSpaceId, accountHubSpaceId } = resolveSignedInSpaceIds(prev, src, signedIn);
  const deviceState = src.deviceState !== undefined ? normalizeDeviceState(src.deviceState, prev.deviceState) : (signedIn ? prev.deviceState : normalizeDeviceState('signed-out'));
  const cloudShare = signedIn ? normalizeCloudShareState(pickRawCloudShare(src), prev.cloudShare) : normalizeCloudShareState(null);
  const allowedTaskSpaces = new Set([activeSpaceId, accountHubSpaceId].filter(Boolean));
  const activeTunnelTasks = signedIn && Array.isArray(src.activeTunnelTasks)
    ? src.activeTunnelTasks.filter((/** @type {any} */ task) => !task?.spaceId || allowedTaskSpaces.has(task.spaceId))
    : [];
  return {
    user: src.user !== undefined ? src.user : (signedIn ? prev.user : null),
    activeSpaceId,
    accountHubSpaceId,
    machineId: resolveIdentityMachineId(prev, src, signedIn),
    spaces,
    deviceState,
    cloudShare,
    ...resolveTunnelPatch(prev, src, signedIn),
    activeTunnelTasks,
  };
}

export function resetContextSwitchCaches(next, { preserveSpaceId = '' } = {}) {
  partitionContextSwitchCaches(next, { preserveSpaceId, buildRoutingPolicy });
}

function resolveSessionExpiryPatch(prev, src, signedIn) {
  const sessionExpired = typeof src.sessionExpired === 'boolean' ? src.sessionExpired : (signedIn ? false : Boolean(prev.sessionExpired));
  const sessionExpiredReason = typeof src.sessionExpiredReason === 'string'
    ? src.sessionExpiredReason
    : (signedIn || src.sessionExpired === false ? '' : String(prev.sessionExpiredReason || ''));
  const subscriptionSyncVersion = Number.isFinite(src.subscriptionSyncVersion)
    ? src.subscriptionSyncVersion : (Number.isFinite(prev.subscriptionSyncVersion) ? prev.subscriptionSyncVersion : 0);
  return { sessionExpired, sessionExpiredReason, subscriptionSyncVersion };
}

function applyContextSwitchIfNeeded(prev, next, src) {
  const prevCtx = authContextOf(prev);
  const nextCtx = authContextOf(next);
  if (!prevCtx.signedIn || sameAuthContext(prevCtx, nextCtx)) return;
  const sameAccount = sameAuthContext(prevCtx, nextCtx, { checkSpace: false });
  resetContextSwitchCaches(next, { preserveSpaceId: sameAccount ? resolveVerifiedAccountHubSpaceId(next) : '' });
  if (!Array.isArray(src.standingGrants)) next.standingGrants = [];
  if (!src.deviceState) next.deviceState = normalizeDeviceState('unpaired');
  if (!sameAccount) resetAccountSwitchFields(next);
}

/**
 * Normalize partial state patches returned by `window.shell.cloud`.
 * @param {Record<string, any>} prev
 * @param {unknown} raw
 * @returns {Record<string, any>}
 */
export function mergeCloudState(prev, raw) {
  if (!raw || typeof raw !== 'object') return prev;
  const src = /** @type {Record<string, any>} */ (raw);
  const signedIn = Boolean(src.signedIn);
  const proxyRaw = typeof src.proxyBaseUrl === 'string' ? src.proxyBaseUrl.trim() : '';
  const serverMode = src.serverMode === 'self-hosted' || src.serverMode === 'official' ? src.serverMode : prev.serverMode;
  const next = {
    ...prev,
    authProviders: src.serverOrigin !== undefined && prev.serverOrigin !== src.serverOrigin ? [] : prev.authProviders,
    available: true,
    loaded: true,
    signedIn,
    ...resolvePendingAuthPatch(prev, src, signedIn),
    officialAvailable: typeof src.officialAvailable === 'boolean' ? src.officialAvailable : prev.officialAvailable,
    serverOrigin: typeof src.serverOrigin === 'string' ? src.serverOrigin : prev.serverOrigin,
    serverMode,
    serverInfo: src.serverInfo !== undefined ? src.serverInfo : prev.serverInfo,
    ...resolveIdentityPatch(prev, src, signedIn),
    trustMode: src.trustMode !== undefined ? normalizeTrustMode(src.trustMode, prev.trustMode) : prev.trustMode,
    standingGrants: Array.isArray(src.standingGrants) ? src.standingGrants : prev.standingGrants,
    proxyBaseUrl: proxyRaw || null,
    ...resolveSessionExpiryPatch(prev, src, signedIn),
  };
  if (!next.signedIn) {
    resetSignedOutStateFields(next, buildRoutingPolicy);
  } else {
    applyContextSwitchIfNeeded(prev, next, src);
  }
  return next;
}
