'use strict';

/**
 * Minimal self-contained v1 reconciler client for Stage 0.5a.
 *
 * Intentionally has ZERO imports from legacy cloud modules so it continues to work
 * after Commit 0b deletes the legacy cloud stack (covering multi-version upgrades).
 *
 * Reconciles every in-flight/pending legacy switch and bot placement into one of:
 * - `LOCAL_OWNED`
 * - `REMOTE_OWNED` (including legacy `retired` bots with frozen snapshot metadata)
 * - `PENDING_MANUAL_RECOVERY` (fail-closed whenever authority cannot be confirmed)
 */

const { MIGRATION_DISPOSITIONS } = require('../../../shared/env-contract/migration-manifest');

const TERMINAL_V1_STATES = new Set(['COMMITTED', 'ABORTED']);
const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * @typedef {import('./legacy-inventory').LegacyInventoryResult} LegacyInventoryResult
 * @typedef {import('./legacy-inventory').LegacyBotInventoryEntry} LegacyBotInventoryEntry
 * @typedef {import('../../../shared/env-contract/migration-manifest').MigrationEntityDisposition} MigrationEntityDisposition
 *
 * @typedef {{ serverOrigin: string, accessToken: string, userId?: string | null }} ReconcilerAuthContext
 *
 * @typedef {object} ReconcilerOptions
 * @property {typeof fetch} [fetchImpl]
 * @property {(op: Record<string, unknown>) => (ReconcilerAuthContext | null | Promise<ReconcilerAuthContext | null>)} [authProvider]
 * @property {number} [timeoutMs]
 * @property {() => number} [now]
 */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value @returns {string} */
function trimStr(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** @param {unknown} raw @returns {Record<string, unknown>} */
function unwrapV1SwitchEnvelope(raw) {
  if (!isRecord(raw)) return {};
  const body = isRecord(raw.data) && !isRecord(raw.switch) ? raw.data : raw;
  if (isRecord(body.switch)) {
    return {
      ...body.switch,
      ...(isRecord(body.placement) && !isRecord(body.switch.placement) ? { placement: body.placement } : {}),
      ...(isRecord(body.activation) && !isRecord(body.switch.activation) ? { activation: body.activation } : {}),
    };
  }
  return body;
}

/**
 * Query the v1 Wisle-Cloud switch operation endpoint without touching any legacy module.
 * @param {ReconcilerAuthContext} auth
 * @param {string} spaceId
 * @param {string} operationId
 * @param {{ fetchImpl: typeof fetch, timeoutMs: number }} transport
 * @returns {Promise<{ ok: true, remote: Record<string, unknown> } | { ok: false, reason: string, status: number | null }>}
 */
async function fetchV1SwitchOperation(auth, spaceId, operationId, transport) {
  const origin = trimStr(auth.serverOrigin).replace(/\/+$/, '');
  const token = trimStr(auth.accessToken);
  if (!origin || !token) {
    return { ok: false, reason: 'auth_unavailable', status: null };
  }
  const url = `${origin}/api/v1/spaces/${encodeURIComponent(spaceId)}/switches/${encodeURIComponent(operationId)}`;
  try {
    const res = await transport.fetchImpl(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(transport.timeoutMs),
    });
    if (!res.ok) {
      return { ok: false, reason: `http_${res.status}`, status: res.status };
    }
    const parsed = await res.json();
    return { ok: true, remote: unwrapV1SwitchEnvelope(parsed) };
  } catch (err) {
    const code = err && typeof err === 'object' && 'name' in err && err.name === 'TimeoutError'
      ? 'remote_timeout'
      : 'remote_unreachable';
    return { ok: false, reason: code, status: null };
  }
}

/**
 * Build frozen snapshot metadata for a legacy bot so Stage 4.5 / recovery UI can
 * present read-only placeholders or restore from snapshot without mutating `bots.db`.
 * @param {LegacyBotInventoryEntry} bot
 * @param {Record<string, unknown> | null} [remote]
 * @returns {Record<string, unknown>}
 */
function buildBotFrozenSnapshotMeta(bot, remote = null) {
  const placement = remote && isRecord(remote.placement) ? remote.placement : null;
  const activation = remote && isRecord(remote.activation) ? remote.activation : null;
  return {
    name: bot.name,
    folder: bot.folder,
    homeSessionId: bot.homeSessionId,
    activeHostKind: trimStr(placement?.activeHostKind) || bot.activeHostKind,
    activeHostId: trimStr(placement?.activeHostId) || bot.activeHostId,
    targetInstanceId: trimStr(placement?.targetInstanceId) || bot.targetInstanceId,
    leaseEpoch: Number(placement?.leaseEpoch ?? bot.leaseEpoch),
    currentRootDigest: trimStr(remote?.rootDigest) || bot.currentRootDigest,
    snapshotRevision: bot.snapshotRevision,
    cronWatermark: bot.cronWatermark,
    legacyRetired: bot.retired,
    ...(activation ? {
      v1ActivationStatus: trimStr(activation.status) || null,
      v1BotStateStatus: trimStr(activation.botStateStatus) || null,
    } : {}),
  };
}

/**
 * Determine whether a local switch record requires remote reconciliation.
 * @param {Record<string, unknown>} op
 */
function operationNeedsReconciliation(op) {
  const state = trimStr(op.state);
  if (!TERMINAL_V1_STATES.has(state)) return true;
  if (state === 'COMMITTED' && trimStr(op.direction) === 'cloud-to-local' && op.activated !== true) return true;
  return false;
}

/**
 * Query remote v1 control plane if the operation is non-terminal or unactivated.
 * @param {Record<string, unknown>} op
 * @param {{ spaceId: string | null, operationId: string | null, localState: string }} meta
 * @param {{ fetchImpl: typeof fetch, authProvider?: ReconcilerOptions['authProvider'], timeoutMs: number }} ctx
 * @returns {Promise<{ authoritativeState: string, remote: Record<string, unknown> | null, queriedRemote: boolean, remoteFailureReason: string | null }>}
 */
async function resolveAuthoritativeState(op, meta, ctx) {
  if (!operationNeedsReconciliation(op)) {
    return { authoritativeState: meta.localState, remote: null, queriedRemote: false, remoteFailureReason: null };
  }
  const auth = typeof ctx.authProvider === 'function' ? await ctx.authProvider(op) : null;
  if (!auth || !meta.spaceId || !meta.operationId) {
    return { authoritativeState: meta.localState, remote: null, queriedRemote: false, remoteFailureReason: 'auth_unavailable' };
  }
  const fetched = await fetchV1SwitchOperation(auth, meta.spaceId, meta.operationId, {
    fetchImpl: ctx.fetchImpl,
    timeoutMs: ctx.timeoutMs,
  });
  if (!fetched.ok) {
    return { authoritativeState: meta.localState, remote: null, queriedRemote: true, remoteFailureReason: fetched.reason };
  }
  return {
    authoritativeState: trimStr(fetched.remote.state) || meta.localState,
    remote: fetched.remote,
    queriedRemote: true,
    remoteFailureReason: null,
  };
}

/**
 * Resolve final disposition for a `COMMITTED` operation across both switch directions.
 * @param {{ entityKind: 'bot' | 'session', entityId: string, direction: string, localActivated: boolean, queriedRemote: boolean, operationId: string | null, spaceId: string | null, resolvedEpoch: number | null, resolvedRootDigest: string | null, frozenSnapshotMeta: Record<string, unknown> }} ctx
 * @returns {MigrationEntityDisposition}
 */
function buildCommittedDisposition(ctx) {
  if (ctx.direction === 'local-to-cloud') {
    return {
      entityKind: ctx.entityKind,
      entityId: ctx.entityId,
      disposition: MIGRATION_DISPOSITIONS.REMOTE_OWNED,
      reason: ctx.queriedRemote ? 'reconciled_committed_local_to_cloud' : 'terminal_committed_local_to_cloud',
      operationId: ctx.operationId,
      spaceId: ctx.spaceId,
      leaseEpoch: ctx.resolvedEpoch,
      rootDigest: ctx.resolvedRootDigest,
      unfreezeRequired: false,
      recoveryAction: null,
      frozenSnapshotMeta: ctx.frozenSnapshotMeta,
    };
  }
  if (ctx.localActivated) {
    return {
      entityKind: ctx.entityKind,
      entityId: ctx.entityId,
      disposition: MIGRATION_DISPOSITIONS.LOCAL_OWNED,
      reason: 'terminal_committed_cloud_to_local_activated',
      operationId: ctx.operationId,
      spaceId: ctx.spaceId,
      leaseEpoch: ctx.resolvedEpoch,
      rootDigest: ctx.resolvedRootDigest,
      unfreezeRequired: false,
      recoveryAction: null,
      frozenSnapshotMeta: null,
    };
  }
  return {
    entityKind: ctx.entityKind,
    entityId: ctx.entityId,
    disposition: MIGRATION_DISPOSITIONS.PENDING_MANUAL_RECOVERY,
    reason: 'committed_cloud_to_local_unactivated',
    operationId: ctx.operationId,
    spaceId: ctx.spaceId,
    leaseEpoch: ctx.resolvedEpoch,
    rootDigest: ctx.resolvedRootDigest,
    unfreezeRequired: false,
    recoveryAction: 'replay_local_activation',
    frozenSnapshotMeta: ctx.frozenSnapshotMeta,
  };
}

/**
 * Resolve final disposition for an `ABORTED` operation across both switch directions.
 * @param {{ entityKind: 'bot' | 'session', entityId: string, direction: string, queriedRemote: boolean, operationId: string | null, spaceId: string | null, sourceEpoch: number | null, resolvedRootDigest: string | null, botFrozenOpId: string | null, frozenSnapshotMeta: Record<string, unknown> }} ctx
 * @returns {MigrationEntityDisposition}
 */
function buildAbortedDisposition(ctx) {
  if (ctx.direction === 'local-to-cloud') {
    return {
      entityKind: ctx.entityKind,
      entityId: ctx.entityId,
      disposition: MIGRATION_DISPOSITIONS.LOCAL_OWNED,
      reason: ctx.queriedRemote ? 'reconciled_aborted_local_to_cloud' : 'terminal_aborted_local_to_cloud',
      operationId: ctx.operationId,
      spaceId: ctx.spaceId,
      leaseEpoch: ctx.sourceEpoch,
      rootDigest: ctx.resolvedRootDigest,
      unfreezeRequired: Boolean(ctx.botFrozenOpId && ctx.botFrozenOpId === ctx.operationId),
      recoveryAction: null,
      frozenSnapshotMeta: null,
    };
  }
  return {
    entityKind: ctx.entityKind,
    entityId: ctx.entityId,
    disposition: MIGRATION_DISPOSITIONS.REMOTE_OWNED,
    reason: ctx.queriedRemote ? 'reconciled_aborted_cloud_to_local' : 'terminal_aborted_cloud_to_local',
    operationId: ctx.operationId,
    spaceId: ctx.spaceId,
    leaseEpoch: ctx.sourceEpoch,
    rootDigest: ctx.resolvedRootDigest,
    unfreezeRequired: false,
    recoveryAction: null,
    frozenSnapshotMeta: ctx.frozenSnapshotMeta,
  };
}

/** @param {Record<string, unknown> | null} remote @param {number | null} fallbackEpoch */
function pickResolvedEpoch(remote, fallbackEpoch) {
  if (remote && Number.isInteger(remote.nextEpoch)) return Number(remote.nextEpoch);
  const placement = remote && isRecord(remote.placement) ? remote.placement : null;
  if (placement && Number.isInteger(placement.leaseEpoch)) return Number(placement.leaseEpoch);
  return fallbackEpoch;
}

/**
 * Extract normalized identity & baseline fields from a legacy switch operation.
 * @param {Record<string, unknown>} op
 * @param {LegacyBotInventoryEntry | null} bot
 */
function parseOperationDescriptor(op, bot) {
  const entityKind = /** @type {'bot' | 'session'} */ (trimStr(op.resourceKind) === 'bot' ? 'bot' : 'session');
  const entityId = trimStr(op.resourceId) || trimStr(op.sourceRawSessionId) || trimStr(op.operationId);
  const sourceEpoch = Number.isInteger(op.sourceEpoch) ? Number(op.sourceEpoch) : (bot ? bot.leaseEpoch : null);
  const localRootDigest = trimStr(op.rootDigest) || (bot ? bot.currentRootDigest : null) || null;
  return {
    entityKind,
    entityId,
    operationId: trimStr(op.operationId) || null,
    spaceId: trimStr(op.spaceId) || null,
    direction: trimStr(op.direction) === 'cloud-to-local' ? 'cloud-to-local' : 'local-to-cloud',
    localState: trimStr(op.state) || 'UNKNOWN',
    localActivated: op.activated === true,
    sourceEpoch,
    localRootDigest,
  };
}

/**
 * Build snapshot metadata for either a bot or a plain session switch operation.
 * @param {Record<string, unknown>} op
 * @param {LegacyBotInventoryEntry | null} bot
 * @param {{ direction: string, localState: string }} desc
 * @param {{ remote: Record<string, unknown> | null, authoritativeState: string }} authRes
 * @returns {Record<string, unknown>}
 */
function buildOperationSnapshotMeta(op, bot, desc, authRes) {
  if (bot) return buildBotFrozenSnapshotMeta(bot, authRes.remote);
  return {
    direction: desc.direction,
    lastKnownState: desc.localState,
    remoteState: authRes.remote ? authRes.authoritativeState : null,
    sourceRawSessionId: trimStr(op.sourceRawSessionId) || null,
    targetHost: isRecord(op.targetHost) ? op.targetHost : null,
  };
}

/**
 * Authoritatively reconcile an operation-derived disposition against `bots.db` fencing state.
 * Prevents stale switch records in `state.json` from overriding a locally `retired = 1` bot
 * or silently dropping an active `frozen_operation_id` fence in `bots.db`.
 * @param {MigrationEntityDisposition} disposition
 * @param {LegacyBotInventoryEntry | null} bot
 * @returns {MigrationEntityDisposition}
 */
function reconcileDispositionWithBotFence(disposition, bot) {
  if (!bot) return disposition;
  const botMeta = buildBotFrozenSnapshotMeta(bot);

  // 1a. A locally retired bot MUST NEVER be downgraded to LOCAL_OWNED by a stale switch record.
  if (bot.retired) {
    if (disposition.disposition === MIGRATION_DISPOSITIONS.LOCAL_OWNED) {
      return {
        entityKind: 'bot',
        entityId: bot.botId,
        disposition: MIGRATION_DISPOSITIONS.REMOTE_OWNED,
        reason: 'legacy_retired_bot_overrides_stale_switch',
        operationId: bot.frozenOperationId || disposition.operationId,
        spaceId: disposition.spaceId,
        leaseEpoch: bot.leaseEpoch,
        rootDigest: bot.currentRootDigest || disposition.rootDigest,
        unfreezeRequired: false,
        recoveryAction: null,
        frozenSnapshotMeta: botMeta,
      };
    }
    return {
      ...disposition,
      leaseEpoch: Math.max(Number(disposition.leaseEpoch ?? 0), bot.leaseEpoch),
      rootDigest: disposition.rootDigest || bot.currentRootDigest,
      frozenSnapshotMeta: disposition.frozenSnapshotMeta || botMeta,
    };
  }

  // 1b. An active DB freeze whose operationId differs from the reconciled terminal op must fail closed.
  if (bot.frozenOperationId && disposition.disposition === MIGRATION_DISPOSITIONS.LOCAL_OWNED) {
    const matchesFrozenOp = disposition.operationId === bot.frozenOperationId;
    const supersededByNewerActivation = disposition.reason === 'terminal_committed_cloud_to_local_activated'
      && Number(disposition.leaseEpoch ?? 0) > bot.leaseEpoch;
    if (!matchesFrozenOp && !supersededByNewerActivation) {
      return {
        entityKind: 'bot',
        entityId: bot.botId,
        disposition: MIGRATION_DISPOSITIONS.PENDING_MANUAL_RECOVERY,
        reason: 'active_db_freeze_mismatch',
        operationId: bot.frozenOperationId,
        spaceId: disposition.spaceId,
        leaseEpoch: bot.leaseEpoch,
        rootDigest: bot.currentRootDigest || disposition.rootDigest,
        unfreezeRequired: false,
        recoveryAction: 'reconcile_or_force_takeover',
        frozenSnapshotMeta: botMeta,
      };
    }
  }

  return disposition;
}

/**
 * Map a single switch operation (possibly after querying v1 control plane) into a terminal disposition.
 * @param {Record<string, unknown>} op
 * @param {LegacyBotInventoryEntry | null} bot
 * @param {{ fetchImpl: typeof fetch, authProvider?: ReconcilerOptions['authProvider'], timeoutMs: number }} ctx
 * @returns {Promise<{ disposition: MigrationEntityDisposition, queriedRemote: boolean, remoteState: string | null }>}
 */
async function reconcileOperation(op, bot, ctx) {
  const desc = parseOperationDescriptor(op, bot);
  const authRes = await resolveAuthoritativeState(op, {
    spaceId: desc.spaceId,
    operationId: desc.operationId,
    localState: desc.localState,
  }, ctx);
  const resolvedEpoch = pickResolvedEpoch(authRes.remote, desc.sourceEpoch);
  const resolvedRootDigest = trimStr(authRes.remote?.rootDigest) || desc.localRootDigest;
  const frozenSnapshotMeta = buildOperationSnapshotMeta(op, bot, desc, authRes);

  /** @type {MigrationEntityDisposition} */
  let rawDisposition;
  if (authRes.authoritativeState === 'COMMITTED') {
    rawDisposition = buildCommittedDisposition({
      ...desc,
      queriedRemote: authRes.queriedRemote,
      resolvedEpoch,
      resolvedRootDigest,
      frozenSnapshotMeta,
    });
  } else if (authRes.authoritativeState === 'ABORTED') {
    rawDisposition = buildAbortedDisposition({
      ...desc,
      queriedRemote: authRes.queriedRemote,
      resolvedRootDigest,
      botFrozenOpId: bot ? bot.frozenOperationId : null,
      frozenSnapshotMeta,
    });
  } else {
    rawDisposition = {
      entityKind: desc.entityKind,
      entityId: desc.entityId,
      disposition: MIGRATION_DISPOSITIONS.PENDING_MANUAL_RECOVERY,
      reason: authRes.remoteFailureReason || 'remote_non_terminal',
      operationId: desc.operationId,
      spaceId: desc.spaceId,
      leaseEpoch: desc.sourceEpoch,
      rootDigest: resolvedRootDigest,
      unfreezeRequired: false,
      recoveryAction: 'reconcile_or_force_takeover',
      frozenSnapshotMeta,
    };
  }

  return {
    queriedRemote: authRes.queriedRemote,
    remoteState: authRes.remote ? authRes.authoritativeState : null,
    disposition: reconcileDispositionWithBotFence(rawDisposition, bot),
  };
}

/**
 * Compute authoritative recency rank for an operation:
 * higher epoch wins first, then newer timestamp; pending breaks ties only on equal epoch & timestamp.
 * @param {Record<string, unknown>} op
 * @returns {{ epoch: number, timestampMs: number, pending: boolean }}
 */
function operationRecencyRank(op) {
  const state = trimStr(op.state);
  const placement = isRecord(op.placement) ? op.placement : null;
  let epoch = 0;
  if (state === 'COMMITTED') {
    if (placement && Number.isInteger(placement.leaseEpoch)) epoch = Number(placement.leaseEpoch);
    else if (Number.isInteger(op.nextEpoch)) epoch = Number(op.nextEpoch);
    else if (Number.isInteger(op.sourceEpoch)) epoch = Number(op.sourceEpoch) + 1;
  } else if (Number.isInteger(op.sourceEpoch)) {
    epoch = Number(op.sourceEpoch);
  }
  const timestampMs = Math.max(Number(op.updatedAtMs ?? 0), Number(op.createdAtMs ?? 0));
  return { epoch, timestampMs, pending: operationNeedsReconciliation(op) };
}

/**
 * Return true if candidate operation `cur` is strictly more authoritative than `prev`.
 * @param {Record<string, unknown>} cur
 * @param {Record<string, unknown>} prev
 */
function isMoreRecentOperation(cur, prev) {
  const a = operationRecencyRank(cur);
  const b = operationRecencyRank(prev);
  if (a.epoch !== b.epoch) return a.epoch > b.epoch;
  if (a.timestampMs !== b.timestampMs) return a.timestampMs > b.timestampMs;
  return a.pending && !b.pending;
}

/**
 * Pick the most authoritative switch operation per entity using epoch -> timestamp -> pending tie-break.
 * @param {Record<string, Record<string, unknown>>} operations
 * @returns {Map<string, Record<string, unknown>>}
 */
function selectLatestOperationsByEntity(operations) {
  /** @type {Map<string, Record<string, unknown>>} */
  const map = new Map();
  for (const op of Object.values(operations || {})) {
    if (!isRecord(op)) continue;
    const kind = trimStr(op.resourceKind) === 'bot' ? 'bot' : 'session';
    const id = trimStr(op.resourceId) || trimStr(op.sourceRawSessionId) || trimStr(op.operationId);
    if (!id) continue;
    const key = `${kind}:${id}`;
    const prev = map.get(key);
    if (!prev || isMoreRecentOperation(op, prev)) {
      map.set(key, op);
    }
  }
  return map;
}

/**
 * Map an orphan freeze entry (with no operation record) to a disposition.
 * @param {Record<string, unknown>} freeze
 * @param {'bot' | 'session'} kind
 * @param {string} id
 * @param {LegacyBotInventoryEntry | null} bot
 * @returns {MigrationEntityDisposition}
 */
function buildOrphanFreezeDisposition(freeze, kind, id, bot) {
  const retired = freeze.retired === true || bot?.retired === true;
  return {
    entityKind: kind,
    entityId: id,
    disposition: retired ? MIGRATION_DISPOSITIONS.REMOTE_OWNED : MIGRATION_DISPOSITIONS.PENDING_MANUAL_RECOVERY,
    reason: retired ? 'legacy_retired_freeze' : 'orphan_local_freeze',
    operationId: trimStr(freeze.operationId) || bot?.frozenOperationId || null,
    spaceId: null,
    leaseEpoch: Number.isInteger(freeze.sourceEpoch) ? Number(freeze.sourceEpoch) : (bot?.leaseEpoch ?? null),
    rootDigest: bot?.currentRootDigest ?? null,
    unfreezeRequired: false,
    recoveryAction: retired ? null : 'reconcile_or_force_takeover',
    frozenSnapshotMeta: bot ? buildBotFrozenSnapshotMeta(bot) : { legacyFreeze: freeze },
  };
}

/**
 * Map a bot from `bots.db` without a matching switch operation/freeze to a disposition.
 * @param {LegacyBotInventoryEntry} bot
 * @returns {MigrationEntityDisposition}
 */
function buildStandaloneBotDisposition(bot) {
  if (bot.retired) {
    return {
      entityKind: 'bot',
      entityId: bot.botId,
      disposition: MIGRATION_DISPOSITIONS.REMOTE_OWNED,
      reason: 'legacy_retired_bot',
      operationId: bot.frozenOperationId,
      spaceId: null,
      leaseEpoch: bot.leaseEpoch,
      rootDigest: bot.currentRootDigest,
      unfreezeRequired: false,
      recoveryAction: null,
      frozenSnapshotMeta: buildBotFrozenSnapshotMeta(bot),
    };
  }
  if (bot.frozenOperationId) {
    return {
      entityKind: 'bot',
      entityId: bot.botId,
      disposition: MIGRATION_DISPOSITIONS.PENDING_MANUAL_RECOVERY,
      reason: 'frozen_bot_without_switch_record',
      operationId: bot.frozenOperationId,
      spaceId: null,
      leaseEpoch: bot.leaseEpoch,
      rootDigest: bot.currentRootDigest,
      unfreezeRequired: false,
      recoveryAction: 'reconcile_or_force_takeover',
      frozenSnapshotMeta: buildBotFrozenSnapshotMeta(bot),
    };
  }
  return {
    entityKind: 'bot',
    entityId: bot.botId,
    disposition: MIGRATION_DISPOSITIONS.LOCAL_OWNED,
    reason: 'local_active_bot',
    operationId: null,
    spaceId: null,
    leaseEpoch: bot.leaseEpoch,
    rootDigest: bot.currentRootDigest,
    unfreezeRequired: false,
    recoveryAction: null,
    frozenSnapshotMeta: null,
  };
}

/**
 * Append dispositions for orphan freezes and bots not covered by switch operations.
 * @param {LegacyInventoryResult} inventory
 * @param {Map<string, LegacyBotInventoryEntry>} botsById
 * @param {Set<string>} handledEntityKeys
 * @param {MigrationEntityDisposition[]} dispositions
 */
function appendRemainingDispositions(inventory, botsById, handledEntityKeys, dispositions) {
  for (const freeze of Object.values(inventory.switchState.freezes || {})) {
    if (!isRecord(freeze)) continue;
    const kind = /** @type {'bot' | 'session'} */ (trimStr(freeze.resourceKind) === 'bot' ? 'bot' : 'session');
    const id = trimStr(freeze.resourceId);
    const key = `${kind}:${id}`;
    if (!id || handledEntityKeys.has(key)) continue;
    const bot = kind === 'bot' ? (botsById.get(id) || null) : null;
    dispositions.push(buildOrphanFreezeDisposition(freeze, kind, id, bot));
    handledEntityKeys.add(key);
  }
  for (const bot of inventory.bots) {
    const key = `bot:${bot.botId}`;
    if (handledEntityKeys.has(key)) continue;
    dispositions.push(buildStandaloneBotDisposition(bot));
    handledEntityKeys.add(key);
  }
}

/**
 * Reconcile all inventoried legacy switches, freezes, and bots into terminal dispositions.
 * Strictly side-effect free against local legacy files and `bots.db`.
 * @param {LegacyInventoryResult} inventory
 * @param {ReconcilerOptions} [options]
 */
async function reconcileLegacyState(inventory, options = {}) {
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch;
  const timeoutMs = typeof options.timeoutMs === 'number' && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_TIMEOUT_MS;
  const nowMs = typeof options.now === 'function' ? options.now() : Date.now();

  /** @type {Map<string, LegacyBotInventoryEntry>} */
  const botsById = new Map(inventory.bots.map((b) => [b.botId, b]));
  const latestOpByEntityKey = selectLatestOperationsByEntity(inventory.switchState.operations || {});

  /** @type {MigrationEntityDisposition[]} */
  const dispositions = [];
  /** @type {Set<string>} */
  const handledEntityKeys = new Set();
  let queriedRemoteCount = 0;

  for (const [entityKey, op] of latestOpByEntityKey.entries()) {
    const kind = trimStr(op.resourceKind) === 'bot' ? 'bot' : 'session';
    const id = trimStr(op.resourceId) || trimStr(op.sourceRawSessionId) || trimStr(op.operationId);
    const bot = kind === 'bot' ? (botsById.get(id) || null) : null;
    const res = await reconcileOperation(op, bot, { fetchImpl, authProvider: options.authProvider, timeoutMs });
    if (res.queriedRemote) queriedRemoteCount += 1;
    dispositions.push(res.disposition);
    handledEntityKeys.add(entityKey);
  }

  appendRemainingDispositions(inventory, botsById, handledEntityKeys, dispositions);
  dispositions.sort((a, b) => `${a.entityKind}:${a.entityId}`.localeCompare(`${b.entityKind}:${b.entityId}`));

  const counts = {
    total: dispositions.length,
    localOwned: dispositions.filter((d) => d.disposition === MIGRATION_DISPOSITIONS.LOCAL_OWNED).length,
    remoteOwned: dispositions.filter((d) => d.disposition === MIGRATION_DISPOSITIONS.REMOTE_OWNED).length,
    pendingManualRecovery: dispositions.filter((d) => d.disposition === MIGRATION_DISPOSITIONS.PENDING_MANUAL_RECOVERY).length,
  };

  return {
    reconciledAt: new Date(nowMs).toISOString(),
    queriedRemoteCount,
    counts,
    dispositions,
  };
}

module.exports = {
  reconcileLegacyState,
};
