'use strict';

/**
 * Unified managed-owner & staging visibility projection for Cloud Multiplexer.
 *
 * Enforces G1 visibility invariants across all aggregated surfaces:
 * - `session/list`
 * - `workspace/follow`
 * - `session/control`
 * - `session/search`
 * - `session/projections`
 * - `sessionStatus/follow`
 * - `$events` (`api-session/added`)
 *
 * Rules:
 * 1. `visibilityState === 'staging'` is ALWAYS hidden (even when `includeManagedOwners: true`).
 * 2. Managed bot sessions (`dsh-bots:*` / `dsh-whale:*` owner tags or `botId`) are hidden from
 *    ordinary conversation surfaces by default unless the request explicitly opts in via
 *    `includeManagedOwners: true` (or `scope: 'managed'`).
 */

const { decodeCloudId, isPlainRecord } = require('./id-routing.js');

const MANAGED_OWNER_PREFIXES = Object.freeze(['dsh-bots:', 'dsh-whale:']);
const MANAGED_OWNER_EXACT = new Set(['dsh-bots', 'dsh-whale']);

/**
 * Determine whether an owner tag identifies a managed Whale/Bot teammate session.
 * @param {unknown} owner
 * @returns {boolean}
 */
function isManagedBotOwnerTag(owner) {
  if (typeof owner !== 'string') return false;
  const clean = owner.trim();
  if (!clean) return false;
  if (MANAGED_OWNER_EXACT.has(clean)) return true;
  return MANAGED_OWNER_PREFIXES.some((prefix) => clean.startsWith(prefix));
}

/**
 * Read normalized presentation/owner tag from a session summary, workspace, or projection record.
 * @param {unknown} record
 * @returns {string}
 */
function readOwnerTagFromRecord(record) {
  if (!isPlainRecord(record)) return '';
  const candidates = [
    isPlainRecord(record.presentation) ? record.presentation.owner : undefined,
    record.ownerTag,
    record.owner_tag,
    record.owner,
    isPlainRecord(record.projections) && isPlainRecord(record.projections.values) && isPlainRecord(record.projections.values.presentation)
      ? record.projections.values.presentation.owner
      : undefined,
    isPlainRecord(record.values) && isPlainRecord(record.values.presentation)
      ? record.values.presentation.owner
      : undefined,
  ];
  for (const cand of candidates) {
    if (typeof cand === 'string' && cand.trim()) return cand.trim();
  }
  return '';
}

/**
 * Determine whether a record represents a hidden `staging` switch artifact.
 * @param {unknown} record
 * @returns {boolean}
 */
function isStagingVisibility(record) {
  if (!isPlainRecord(record)) return false;
  const candidates = [
    record.visibilityState,
    record.visibility_state,
    isPlainRecord(record.presentation) ? record.presentation.visibilityState : undefined,
    isPlainRecord(record.projections) && isPlainRecord(record.projections.values)
      ? record.projections.values.visibilityState
      : undefined,
    isPlainRecord(record.values) ? record.values.visibilityState : undefined,
  ];
  for (const cand of candidates) {
    if (typeof cand === 'string' && cand.trim().toLowerCase() === 'staging') {
      return true;
    }
  }
  return false;
}

/**
 * Determine whether a record belongs to a managed Whale/Bot teammate.
 * @param {unknown} record
 * @returns {boolean}
 */
function isManagedBotRecord(record) {
  if (!isPlainRecord(record)) return false;
  if (isManagedBotOwnerTag(readOwnerTagFromRecord(record))) return true;
  if (typeof record.botId === 'string' && record.botId.trim().length > 0) return true;
  if (typeof record.bot_id === 'string' && record.bot_id.trim().length > 0) return true;
  if (
    isPlainRecord(record.projections)
    && isPlainRecord(record.projections.values)
    && typeof record.projections.values.botId === 'string'
    && record.projections.values.botId.trim().length > 0
  ) {
    return true;
  }
  if (isPlainRecord(record.values) && typeof record.values.botId === 'string' && record.values.botId.trim().length > 0) {
    return true;
  }
  return false;
}

/**
 * Check whether an RPC/stream request explicitly opted into reading managed bot sessions.
 * @param {unknown} payload
 * @returns {boolean}
 */
function requestIncludesManagedOwners(payload) {
  if (!isPlainRecord(payload)) return false;
  const containers = [payload];
  if (isPlainRecord(payload.args)) containers.push(payload.args);
  if (isPlainRecord(payload.options)) containers.push(payload.options);
  if (isPlainRecord(payload.args) && isPlainRecord(payload.args.options)) {
    containers.push(payload.args.options);
  }
  for (const obj of containers) {
    if (obj.includeManagedOwners === true || obj.includeManaged === true) return true;
    if (typeof obj.scope === 'string' && obj.scope.trim().toLowerCase() === 'managed') return true;
  }
  return false;
}

/**
 * Determine whether a single record should be hidden from the caller's view.
 * @param {unknown} record
 * @param {{ includeManagedOwners?: boolean }} [opts]
 * @returns {boolean}
 */
function shouldHideSessionRecord(record, opts = {}) {
  if (isStagingVisibility(record)) return true;
  if (isManagedBotRecord(record)) return opts.includeManagedOwners !== true;
  return false;
}

/**
 * Create a session visibility tracker shared across all Mux surfaces so incremental
 * streams (`session/control`, `sessionStatus/follow`, `workspace/follow`) that only
 * carry `sessionId` still respect previously observed `staging` / managed-bot tags.
 */
function createVisibilityTracker() {
  /** @type {Map<string, 'staging' | 'managed'>} */
  const hiddenById = new Map();

  /**
   * @param {string | undefined} sessionId
   * @param {unknown} record
   */
  function observeSession(sessionId, record) {
    if (typeof sessionId !== 'string' || !sessionId) return;
    if (isStagingVisibility(record)) {
      hiddenById.set(sessionId, 'staging');
      return;
    }
    if (isManagedBotRecord(record)) {
      hiddenById.set(sessionId, 'managed');
      return;
    }
    if (isPlainRecord(record)) {
      const vis = typeof record.visibilityState === 'string'
        ? record.visibilityState.trim().toLowerCase()
        : (typeof record.visibility_state === 'string' ? record.visibility_state.trim().toLowerCase() : '');
      if (vis === 'active' && hiddenById.get(sessionId) === 'staging') {
        hiddenById.delete(sessionId);
      }
    }
  }

  /**
   * @param {string} sessionId
   * @param {readonly unknown[]} changes
   */
  function observeControlChanges(sessionId, changes) {
    if (!sessionId || !Array.isArray(changes)) return;
    for (const change of changes) {
      if (!isPlainRecord(change) || typeof change.key !== 'string') continue;
      if (change.key === 'visibilityState' && typeof change.val === 'string') {
        const lower = change.val.trim().toLowerCase();
        if (lower === 'staging') hiddenById.set(sessionId, 'staging');
        else if (lower === 'active' && hiddenById.get(sessionId) === 'staging') hiddenById.delete(sessionId);
      } else if (change.key === 'presentation' && isPlainRecord(change.val)) {
        if (isManagedBotOwnerTag(change.val.owner)) hiddenById.set(sessionId, 'managed');
      } else if ((change.key === 'ownerTag' || change.key === 'owner') && isManagedBotOwnerTag(change.val)) {
        hiddenById.set(sessionId, 'managed');
      } else if (change.key === 'botId' && typeof change.val === 'string' && change.val.trim()) {
        hiddenById.set(sessionId, 'managed');
      }
    }
  }

  /**
   * @param {string | undefined} sessionId
   * @param {unknown} [record]
   * @param {{ includeManagedOwners?: boolean }} [opts]
   * @returns {boolean}
   */
  function shouldHide(sessionId, record, opts = {}) {
    if (sessionId && record !== undefined) observeSession(sessionId, record);
    if (isStagingVisibility(record)) return true;
    const tracked = sessionId ? hiddenById.get(sessionId) : undefined;
    if (tracked === 'staging') return true;
    if (isManagedBotRecord(record) || tracked === 'managed') {
      return opts.includeManagedOwners !== true;
    }
    return false;
  }

  /**
   * @param {string} sessionId
   */
  function remove(sessionId) {
    hiddenById.delete(sessionId);
  }

  /**
   * @param {string} spaceId
   */
  function clearCloudSpace(spaceId) {
    for (const sid of [...hiddenById.keys()]) {
      if (decodeCloudId(sid)?.spaceId === spaceId) hiddenById.delete(sid);
    }
  }

  return {
    observeSession,
    observeControlChanges,
    shouldHide,
    remove,
    clearCloudSpace,
  };
}

module.exports = {
  createVisibilityTracker,
  isManagedBotOwnerTag,
  isStagingVisibility,
  requestIncludesManagedOwners,
  shouldHideSessionRecord,
};
