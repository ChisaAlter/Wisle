'use strict';

/**
 * Unified device online-presence decoder shared by the multiplexer and
 * `dsh-cloud` client UI.
 *
 * Canonical states: `online_idle | busy | offline | revoked`.
 * Fully compatible with Wisle-Cloud's `ServerDeviceStatus`
 * (`online_idle | busy | paired_offline | revoked`) as well as local
 * pairing records and legacy `active`/`online` fields — without depending
 * on any stripped server-evolution fields (`legacyStatus`, server-emitted
 * `lastDisconnectedAtMs`, etc.).
 */

const DEVICE_PRESENCE_STATUSES = Object.freeze(['online_idle', 'busy', 'offline', 'revoked']);
const OFFLINE_STATUSES = new Set(['paired_offline', 'offline']);
const OFFLINE_STATES = new Set(['stopped', 'foreign', 'broken', 'orphaned', 'unpaired', 'signed-out']);
const ONLINE_STATUSES = new Set(['online_idle', 'online', 'active']);

/**
 * @param {unknown} raw
 * @returns {number}
 */
function normalizeActiveJobs(raw) {
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

/**
 * @param {unknown} raw
 * @returns {number | null}
 */
function normalizeOptionalTimestampMs(raw) {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : null;
}

/**
 * @param {unknown} raw
 * @returns {readonly string[]}
 */
function normalizeCapabilities(raw) {
  if (!Array.isArray(raw)) return Object.freeze([]);
  const seen = new Set();
  /** @type {string[]} */
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return Object.freeze(out);
}

/**
 * @param {string} rawStatus
 * @param {string} rawState
 * @param {boolean} onlineFlag
 * @param {number} activeJobs
 * @returns {'online_idle' | 'busy' | 'offline' | 'revoked'}
 */
function resolveCanonicalStatus(rawStatus, rawState, onlineFlag, activeJobs) {
  if (rawStatus === 'revoked' || rawState === 'tombstone' || rawState === 'revoked') {
    return 'revoked';
  }
  if (OFFLINE_STATUSES.has(rawStatus) || OFFLINE_STATES.has(rawState)) {
    return 'offline';
  }
  if (rawStatus === 'busy') return 'busy';
  if (ONLINE_STATUSES.has(rawStatus) || onlineFlag) {
    return activeJobs > 0 ? 'busy' : 'online_idle';
  }
  return 'offline';
}

/**
 * Decode any raw Wisle-Cloud server device record or local pairing record into
 * normalized canonical presence metadata.
 * @param {Record<string, any> | null | undefined} dev
 * @returns {{
 *   status: 'online_idle' | 'busy' | 'offline' | 'revoked',
 *   online: boolean,
 *   busy: boolean,
 *   revoked: boolean,
 *   activeJobs: number,
 *   lastDisconnectedAtMs: number | null,
 *   capabilities: readonly string[],
 * }}
 */
function decodeDevicePresence(dev) {
  if (!dev || typeof dev !== 'object') {
    return Object.freeze({
      status: 'offline',
      online: false,
      busy: false,
      revoked: false,
      activeJobs: 0,
      lastDisconnectedAtMs: null,
      capabilities: Object.freeze([]),
    });
  }

  const rawState = typeof dev.state === 'string' ? dev.state.trim().toLowerCase() : '';
  const rawStatus = typeof dev.status === 'string' ? dev.status.trim().toLowerCase() : '';
  const activeJobs = normalizeActiveJobs(dev.activeJobs);
  const status = resolveCanonicalStatus(rawStatus, rawState, dev.online === true, activeJobs);
  const online = status === 'online_idle' || status === 'busy';

  return Object.freeze({
    status,
    online,
    busy: status === 'busy',
    revoked: status === 'revoked',
    activeJobs: online ? activeJobs : 0,
    lastDisconnectedAtMs: normalizeOptionalTimestampMs(dev.lastDisconnectedAtMs),
    capabilities: normalizeCapabilities(dev.capabilities),
  });
}

/**
 * Check whether a paired device record is currently reachable (`online_idle` or `busy`).
 * @param {Record<string, any> | null | undefined} dev
 * @returns {boolean}
 */
function isDeviceOnline(dev) {
  return decodeDevicePresence(dev).online;
}

/**
 * Enrich a device record with normalized canonical presence fields without
 * fabricating absent server fields or dropping original metadata.
 * @param {Record<string, any>} dev
 * @returns {Record<string, any>}
 */
function enrichDeviceWithPresence(dev) {
  const presence = decodeDevicePresence(dev);
  return {
    ...dev,
    status: presence.status,
    online: presence.online,
    activeJobs: presence.activeJobs,
    ...(presence.lastDisconnectedAtMs !== null ? { lastDisconnectedAtMs: presence.lastDisconnectedAtMs } : {}),
    capabilities: [...presence.capabilities],
  };
}

module.exports = {
  DEVICE_PRESENCE_STATUSES,
  decodeDevicePresence,
  isDeviceOnline,
  enrichDeviceWithPresence,
};
