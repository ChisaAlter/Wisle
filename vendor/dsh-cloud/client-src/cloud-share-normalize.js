/**
 * Cloud Sharing normalization, Account Hub Space verification, read-only consumption gating,
 * and space-partitioned context-switch cache reset helpers.
 */

const HARD_BLOCKED_CLOUD_SHARE_STATES = new Set(['tombstone', 'foreign', 'stopped', 'signed-out']);

const DEFAULT_CLOUD_SHARE = Object.freeze({
  enabled: false,
  preventSleep: false,
  status: 'disabled',
  corrupt: false,
  error: '',
  machineId: '',
  excludedWorkspaceIds: [],
  excludedWorkspaceRealpaths: [],
  excludedBotIds: [],
  excludedSessionIds: [],
});

/** @param {unknown} val @param {string[]} fallback */
function toNonEmptyStringList(val, fallback) {
  if (!Array.isArray(val)) return fallback;
  return val.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim());
}

/** @param {unknown} val @param {string} fallback */
function toTrimmedOrFallback(val, fallback) {
  return typeof val === 'string' && val.trim() ? val.trim() : fallback;
}

/** @param {Record<string, any>} rec @param {Record<string, any>} exclusions @param {Record<string, any>} base */
function resolveCloudShareCorrupt(rec, exclusions, base) {
  if (typeof rec.corrupt === 'boolean') return rec.corrupt;
  if (typeof exclusions.corrupt === 'boolean') return exclusions.corrupt;
  return Boolean(base.corrupt);
}

/** @param {Record<string, any>} rec @param {Record<string, any>} base */
function resolveCloudShareError(rec, base) {
  if (typeof rec.error === 'string') return rec.error;
  if (rec.error === null) return '';
  return String(base.error || '');
}

/** @param {Record<string, any>} rec @param {Record<string, any>} base */
function resolvePreventSleep(rec, base) {
  if (typeof rec.preventSleep === 'boolean') return rec.preventSleep;
  if (typeof rec.preventSuspendWhenSharing === 'boolean') return rec.preventSuspendWhenSharing;
  return Boolean(base.preventSleep);
}

/** @param {Record<string, any>} rec @param {boolean} enabled */
function resolveCloudShareStatus(rec, enabled) {
  if (typeof rec.status === 'string' && rec.status.trim()) return rec.status.trim();
  if (typeof rec.online === 'boolean') return rec.online ? 'online' : (enabled ? 'enabled' : 'disabled');
  return enabled ? 'enabled' : 'disabled';
}

/**
 * Extract the nested `cloudShare` or `cloudShareState` payload from a state patch / IPC result.
 * @param {unknown} raw
 * @returns {Record<string, any> | null}
 */
export function pickRawCloudShare(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rec = /** @type {Record<string, any>} */ (raw);
  if (rec.cloudShare && typeof rec.cloudShare === 'object') return rec.cloudShare;
  if (rec.cloudShareState && typeof rec.cloudShareState === 'object') return rec.cloudShareState;
  return null;
}

/**
 * Normalize Cloud Sharing host status / exclusions snapshot.
 * @param {unknown} raw
 * @param {Record<string, any>} [prev]
 */
export function normalizeCloudShareState(raw, prev) {
  const base = prev && typeof prev === 'object' ? prev : DEFAULT_CLOUD_SHARE;
  if (!raw || typeof raw !== 'object') return { ...base };
  const rec = /** @type {Record<string, any>} */ (raw);
  const exclusions = rec.exclusions && typeof rec.exclusions === 'object' ? rec.exclusions : rec;
  const enabled = typeof rec.enabled === 'boolean' ? rec.enabled : Boolean(base.enabled);
  return {
    enabled,
    preventSleep: resolvePreventSleep(rec, base),
    status: resolveCloudShareStatus(rec, enabled),
    corrupt: resolveCloudShareCorrupt(rec, exclusions, base),
    error: resolveCloudShareError(rec, base),
    machineId: toTrimmedOrFallback(rec.machineId, String(base.machineId || '')),
    excludedWorkspaceIds: toNonEmptyStringList(exclusions.excludedWorkspaceIds, base.excludedWorkspaceIds || []),
    excludedWorkspaceRealpaths: toNonEmptyStringList(exclusions.excludedWorkspaceRealpaths, base.excludedWorkspaceRealpaths || []),
    excludedBotIds: toNonEmptyStringList(exclusions.excludedBotIds, base.excludedBotIds || []),
    excludedSessionIds: toNonEmptyStringList(exclusions.excludedSessionIds, base.excludedSessionIds || []),
  };
}

/**
 * Determine whether the signed-in client is allowed to consume Account Hub live-share reads.
 * Allows read-only consumption on `broken`, `unpaired`, or `orphaned` when signed in,
 * while STRICTLY keeping `tombstone`, `foreign`, and `stopped` fail-closed.
 * @param {Record<string, any>} state
 * @param {(s: Record<string, any>) => string} readDeviceStateName
 * @returns {boolean}
 */
export function canConsumeCloudShareState(state, readDeviceStateName) {
  if (!state || !state.signedIn) return false;
  return !HARD_BLOCKED_CLOUD_SHARE_STATES.has(readDeviceStateName(state));
}

/** @param {Record<string, any>} space */
function normalizedSpaceKind(space) {
  const raw = typeof space.kind === 'string' ? space.kind : (typeof space.type === 'string' ? space.type : '');
  return raw.trim().toLowerCase();
}

/** @param {Record<string, any>} state */
function readRawAccountHubSpaceId(state) {
  if (typeof state.accountHubSpaceId === 'string' && state.accountHubSpaceId.trim()) {
    return state.accountHubSpaceId.trim();
  }
  if (typeof state.user?.accountHubSpaceId === 'string' && state.user.accountHubSpaceId.trim()) {
    return state.user.accountHubSpaceId.trim();
  }
  return '';
}

/**
 * Resolve verified personal Account Hub Space ID from state without EVER falling back to `spaces[0]`.
 * Returns empty string if missing or if the referenced Space is not personal / owned by current user.
 * @param {Record<string, any> | null | undefined} state
 * @returns {string}
 */
export function resolveVerifiedAccountHubSpaceId(state) {
  if (!state || !state.signedIn) return '';
  const raw = readRawAccountHubSpaceId(state);
  if (!raw) return '';
  const spaces = Array.isArray(state.spaces) ? state.spaces : [];
  if (spaces.length === 0) return raw;
  const matched = spaces.find((sp) => sp && String(sp.spaceId || sp.id || '').trim() === raw);
  if (!matched) return '';
  const kind = normalizedSpaceKind(matched);
  if (kind && kind !== 'personal') return '';
  const userId = String(state.user?.id || state.user?.userId || '').trim();
  const ownerUserId = typeof matched.ownerUserId === 'string' ? matched.ownerUserId.trim() : '';
  if (userId && ownerUserId && ownerUserId !== userId) return '';
  return raw;
}

/**
 * Partition space-scoped caches on Space switch so Account Hub `sessionTargets` & `devices`
 * survive switching into/out of a Team Space, while wiping completely on sign-out,
 * account switch, or server origin switch.
 * @param {Record<string, any>} next
 * @param {{ preserveSpaceId?: string, buildRoutingPolicy?: (preset: string) => any }} [opts]
 */
export function partitionContextSwitchCaches(next, { preserveSpaceId = '', buildRoutingPolicy } = {}) {
  next.billingSummary = null;
  next.billingStatus = 'unknown';
  if (typeof buildRoutingPolicy === 'function') {
    next.routingPolicy = buildRoutingPolicy('personal-first');
  }
  next.lastBundleMigration = null;
  next.notice = '';
  next.syncedCredentials = [];
  next.executionTarget = 'local';
  next.targetDeviceId = '';

  if (!preserveSpaceId) {
    next.sessionTargets = {};
    next.sessionTargetMeta = {};
    next.localDevices = [];
    next.serverDevices = [];
    next.devices = [];
    return;
  }

  const prefix = `cloud:${preserveSpaceId}:`;
  /** @type {Record<string, any>} */
  const keptTargets = {};
  /** @type {Record<string, any>} */
  const keptMeta = {};
  for (const [sid, mode] of Object.entries(next.sessionTargets || {})) {
    const meta = next.sessionTargetMeta?.[sid];
    if (meta?.spaceId === preserveSpaceId || sid.startsWith(prefix)) {
      keptTargets[sid] = mode;
      if (meta) keptMeta[sid] = meta;
    }
  }
  next.sessionTargets = keptTargets;
  next.sessionTargetMeta = keptMeta;
  const keepDev = (/** @type {any} */ dev) => Boolean(dev && dev.spaceId === preserveSpaceId);
  next.localDevices = (Array.isArray(next.localDevices) ? next.localDevices : []).filter(keepDev);
  next.serverDevices = (Array.isArray(next.serverDevices) ? next.serverDevices : []).filter(keepDev);
  next.devices = (Array.isArray(next.devices) ? next.devices : []).filter(keepDev);
}

/** @param {Record<string, any>} next */
export function resetAccountSwitchFields(next) {
  Object.assign(next, {
    linkedServers: [],
    linkedServersEnabled: false,
    linkedServersCached: false,
    linkedServersIssuer: '',
    lastLinkedServerSecret: null,
    cloudShare: normalizeCloudShareState(null),
    profileSync: null,
  });
}

/** @param {Record<string, any>} next @param {(preset: string) => any} buildRoutingPolicy */
export function resetSignedOutStateFields(next, buildRoutingPolicy) {
  partitionContextSwitchCaches(next, { buildRoutingPolicy });
  resetAccountSwitchFields(next);
  Object.assign(next, {
    standingGrants: [],
    tunnelConnected: false,
    tunnelState: 'disconnected',
    tunnelError: '',
    tunnelReconnectAttempt: 0,
  });
}
