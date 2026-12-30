'use strict';

/**
 * Authoritative Main-Process Model Sync Orchestrator (`createModelSyncService`).
 *
 * Responsibilities:
 * 1. Authoritative target & space isolation check (fail-closed on team/shared
 *    spaces, non-owner spaces, non-owner/revoked peer devices, and missing peer
 *    `models:sync` capability).
 * 2. Composite-key grant lifecycle (`prepare`, `grant`, `revoke`, `listGrants`,
 *    cascade cleanup on logout / removeOtherCloud / revokeDevice).
 * 3. Incremental, non-destructive remote writes via Harness `settings/*` +
 *    `credentials/set` over scoped `EnvironmentRegistry` (cloud) or allowlisted
 *    `host.models.sync` device-tunnel RPC (peer device).
 * 4. Independent fail-closed receiver `applyIncomingPeerSync` enforcing
 *    `actorUserId === currentUserId` and re-validating SSRF/whitelist before
 *    applying to the receiving peer's local Harness daemon.
 */

const {
  TARGET_KINDS,
  TRUST_TIERS,
  computeTargetKey,
} = require('../../../shared/env-contract/target-ref');
const { createCloudError, errorCodeOf } = require('../../crypto-envelope');
const { isStrictOwnerMatch, requireOwnerOnlinePeer } = require('../ipc/peer-ipc-helpers');
const {
  buildCloudGrantKey,
  buildPeerGrantKey,
  createModelSyncGrantStore,
} = require('./model-sync-grants');
const {
  extractLocalPortableModels,
  validateIncomingSyncPayload,
} = require('./local-model-extractor');

/** @param {{ groups?: unknown } | null} catalog @param {string} provider @param {string} model */
function catalogHasRoute(catalog, provider, model) {
  if (!Array.isArray(catalog?.groups)) return false;
  const group = catalog.groups.find(g => g?.id === provider);
  return Array.isArray(group?.models) && group.models.some((/** @type {{ id?: string }} */ m) => m?.id === model);
}

/** @param {{ routableProviders?: unknown } | null} catalog @param {string[]} expectedProviders */
function catalogCoversProviders(catalog, expectedProviders) {
  const routes = catalog?.routableProviders;
  if (!Array.isArray(routes) || !expectedProviders.length) return false;
  const available = new Set(routes);
  return expectedProviders.every(id => available.has(id));
}

/** @param {any} settings @param {string} ns */
function revisionOf(settings, ns) {
  const namespaces = settings?.namespaces;
  return Array.isArray(namespaces) ? namespaces.find(item => item?.ns === ns)?.revision : undefined;
}

function syncTargetChangedError() {
  return createCloudError('MODEL_SYNC_TARGET_CHANGED', 'Model sync authorization or target changed');
}

/**
 * @param {Record<string, string>} credentials
 * @param {(method: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<any>} callRpc
 * @param {AbortSignal | undefined} signal
 */
async function syncCredentialsToHarness(credentials, callRpc, signal) {
  for (const [ref, value] of Object.entries(credentials)) {
    signal?.throwIfAborted();
    let setRes;
    try {
      setRes = await callRpc('credentials/set', { ref, value }, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (errorCodeOf(error) === 'MODEL_SYNC_TARGET_CHANGED') throw syncTargetChangedError();
      throw createCloudError('MODEL_SYNC_CREDENTIAL_FAILED', `Failed to sync credential reference ${ref}`);
    }
    if (!setRes?.ok) throw createCloudError('MODEL_SYNC_CREDENTIAL_FAILED', `Target rejected credential reference ${ref}`);
  }
}

/**
 * @param {Record<string, Record<string, unknown>>} piAiProviders
 * @param {number | undefined} revision
 * @param {(method: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<any>} callRpc
 * @param {AbortSignal | undefined} signal
 */
async function syncPiAiProvidersToHarness(piAiProviders, revision, callRpc, signal) {
  const entries = Object.entries(piAiProviders);
  if (entries.length === 0) return;
  const ops = entries.map(([routeKey, profile]) => ({ op: 'set', path: ['providers', routeKey], value: profile }));
  let res = await callRpc('settings/mutate', { ns: 'llm-pi-ai', ops, expectedRevision: revision }, signal);
  if (!res?.ok && res?.error?.code === 'settings/conflict') {
    const fresh = await callRpc('settings/describe', {}, signal);
    const freshRev = revisionOf(fresh?.value, 'llm-pi-ai');
    res = await callRpc('settings/mutate', { ns: 'llm-pi-ai', ops, expectedRevision: freshRev }, signal);
  }
  if (!res?.ok) throw createCloudError('MODEL_SYNC_SETTINGS_FAILED', 'Target rejected llm-pi-ai provider configuration');
}

/**
 * @param {any} catalog @param {string[]} syncedIds
 * @param {{ provider: string, model: string, reasoningEffort?: string } | null} preferred
 */
function pickFallbackDefaultModel(catalog, syncedIds, preferred) {
  if (preferred && catalogHasRoute(catalog, preferred.provider, preferred.model)) return preferred;
  const groups = Array.isArray(catalog?.groups) ? catalog.groups : [];
  const firstGroup = groups.find((/** @type {any} */ g) => g && syncedIds.includes(g.id) && Array.isArray(g.models) && g.models.length > 0);
  const firstModel = firstGroup?.models?.[0];
  return firstGroup?.id && firstModel?.id ? { provider: firstGroup.id, model: firstModel.id } : null;
}

/**
 * @param {any} payload @param {string[]} syncedIds @param {number | undefined} defRev
 * @param {(method: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<any>} callRpc
 * @param {AbortSignal | undefined} signal
 */
async function syncDefaultModelIfNeeded(payload, syncedIds, defRev, callRpc, signal) {
  const catalogRes = await callRpc('models/catalog', {}, signal);
  const catalog = catalogRes?.ok ? catalogRes.value : null;
  const curDef = catalog?.default;
  if (curDef?.provider && curDef?.model && catalogHasRoute(catalog, curDef.provider, curDef.model)) return;
  const nextDefault = pickFallbackDefaultModel(catalog, syncedIds, payload.defaultModel);
  if (!nextDefault) return;
  await callRpc('settings/update', { ns: 'agent-default-model', patch: nextDefault, expectedRevision: defRev }, signal)
    .catch(() => { /* best-effort default update */ });
}

/**
 * Apply a validated sync payload incrementally to a Harness RPC target (`callRpc(method, args)`).
 * Never overwrites or removes untouched remote providers; only updates `agent-default-model`
 * when the target's current default is missing or non-routable.
 * @param {ReturnType<typeof validateIncomingSyncPayload>} payload
 * @param {(method: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<{ ok?: boolean, value?: any, error?: { code?: string, message?: string } }>} callRpc
 * @param {AbortSignal | undefined} [signal]
 */
async function applyValidatedSyncToHarness(payload, callRpc, signal) {
  const describeRes = await callRpc('settings/describe', {}, signal);
  if (!describeRes?.ok || !describeRes.value || describeRes.value.writable === false) {
    throw createCloudError('MODEL_SYNC_UNSUPPORTED', 'Target environment settings are not writable');
  }
  /** @param {string} ns */
  const revOf = (ns) => revisionOf(describeRes.value, ns);

  await syncCredentialsToHarness(payload.credentials, callRpc, signal);
  await syncPiAiProvidersToHarness(payload.piAiProviders, revOf('llm-pi-ai'), callRpc, signal);
  if (payload.deepseek) {
    const dsRes = await callRpc('settings/update', { ns: 'llm-deepseek', patch: payload.deepseek, expectedRevision: revOf('llm-deepseek') }, signal);
    if (!dsRes?.ok) throw createCloudError('MODEL_SYNC_SETTINGS_FAILED', 'Target rejected DeepSeek provider configuration');
  }
  const syncedIds = [...(payload.deepseek ? ['deepseek-official'] : []), ...Object.keys(payload.piAiProviders)];
  await syncDefaultModelIfNeeded(payload, syncedIds, revOf('agent-default-model'), callRpc, signal);
  return { ok: true, syncedProviders: syncedIds };
}

/**
 * Independent fail-closed receiver handler for incoming `host.models.sync` peer RPCs.
 * @param {unknown} rawParams
 * @param {{
 *   actorUserId?: string,
 *   currentUserId?: string | null,
 *   callLocalRpc: (method: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<any>,
 *   signal?: AbortSignal,
 * }} ctx
 */
async function applyIncomingPeerSync(rawParams, ctx) {
  if (!isStrictOwnerMatch(ctx.actorUserId, ctx.currentUserId)) {
    throw createCloudError('DEVICE_TRUST_DENIED', 'Model sync is only permitted between devices owned by the same user');
  }
  const envelope = rawParams && typeof rawParams === 'object' && 'payload' in rawParams
    ? /** @type {{ payload?: unknown }} */ (rawParams).payload
    : rawParams;
  const validated = validateIncomingSyncPayload(envelope);
  return await applyValidatedSyncToHarness(validated, ctx.callLocalRpc, ctx.signal);
}

/** @param {any} conn @param {any} space */
function ownsPersonalSpace(conn, space) {
  const userId = typeof conn?.userId === 'string' ? conn.userId.trim() : '';
  return userId !== '' && space?.kind === 'personal' && space.role === 'owner'
    && (typeof space.ownerUserId !== 'string' || space.ownerUserId.trim() === userId);
}

/** @param {ReturnType<typeof extractLocalPortableModels>['summary']} summary */
function providerCounts(summary) {
  return summary.portableProviders.map(({ id, name, modelCount }) => ({ id, name, modelCount }));
}

/** @param {any} session @param {any} space @param {string} spaceId */
function buildCloudResolvedTarget(session, space, spaceId) {
  const { conn, target } = session;
  const targetKey = target?.targetKey || computeTargetKey({ connectionId: conn.connectionId, spaceId, endpointId: spaceId });
  const trustTier = target?.trustTier || (conn.kind === TARGET_KINDS.PRIMARY_CLOUD ? TRUST_TIERS.T1_MANAGED_CLOUD : TRUST_TIERS.T2_EXTERNAL_UNTRUSTED);
  const identity = {
    connectionId: conn.connectionId, origin: conn.origin, userId: conn.userId, tenantId: conn.tenantId ?? null, spaceId, targetKey,
  };
  const grantKey = buildCloudGrantKey(identity);
  const spaceName = space?.name || null;
  const primaryLabel = spaceName ? `Wisle 云端 · ${spaceName}` : 'Wisle 云端';
  return {
    eligible: /** @type {const} */ (true),
    grantKey,
    recordMeta: {
      ...identity, grantKey, targetKind: conn.kind, spaceName, deviceId: null,
      nodeId: target?.nodeId || spaceId, trustTier, displayName: spaceName || conn.displayName || conn.origin,
    },
    targetView: {
      kind: conn.kind,
      displayName: conn.kind === TARGET_KINDS.PRIMARY_CLOUD ? primaryLabel : (conn.displayName || conn.origin),
      accountLabel: conn.displayName || conn.userId,
      ...(spaceName ? { spaceName } : {}),
      origin: conn.origin,
      trustTier,
    },
  };
}

/** @param {any} client @param {string[]} providerIds @param {AbortSignal | undefined} signal */
async function isRemoteCatalogAlreadySynced(client, providerIds, signal) {
  try {
    const catRes = await client.rpc.call('/api', 'models/catalog', { args: {} }, signal);
    return Boolean(catRes?.ok && catalogCoversProviders(catRes.value, providerIds));
  } catch (err) {
    if (signal?.aborted) throw err;
    return false;
  }
}

/**
 * Create the canonical Cloud v2 Model Sync service.
 * @param {object} deps
 * @param {string} deps.userDataDir
 * @param {string} deps.dshHome
 * @param {any} deps.vault
 * @param {any} deps.multiOriginStore
 * @param {any} deps.accounts
 * @param {any} deps.envRegistry
 * @param {() => number} [deps.now]
 * @param {NodeJS.ProcessEnv} [deps.env]
 */
function createModelSyncService(deps) {
  const grantStore = createModelSyncGrantStore(deps);
  const { dshHome, env } = deps;
  const localModels = () => extractLocalPortableModels({ dshHome, env });

  /** @param {{ connectionId?: string, spaceId?: string, deviceId?: string }} selector */
  function resolveCloudTarget(selector) {
    const conn = selector.connectionId ? deps.multiOriginStore.getConnection(selector.connectionId) : null;
    if (!conn) return null;
    const session = deps.accounts.requireSession(conn.connectionId, selector.spaceId);
    const spaceId = selector.spaceId || session.conn.spaceId;
    const space = Array.isArray(session.spaces) ? session.spaces.find((/** @type {any} */ s) => s.id === spaceId) : null;
    if (!ownsPersonalSpace(session.conn, space)) {
      return { eligible: /** @type {const} */ (false), decision: 'blocked', reason: 'TEAM_SPACE_BLOCKED' };
    }
    return buildCloudResolvedTarget(session, space, spaceId);
  }

  /** @param {{ connectionId?: string, spaceId?: string, deviceId?: string }} selector */
  function resolvePeerTarget(selector) {
    const deviceId = selector.deviceId || selector.connectionId || '';
    const { account, device } = requireOwnerOnlinePeer(deps, deviceId, selector.spaceId);
    const caps = Array.isArray(device.capabilities) ? device.capabilities : [];
    if (!caps.includes('models:sync')) {
      return { eligible: /** @type {const} */ (false), decision: /** @type {const} */ ('blocked'), reason: /** @type {const} */ ('PEER_CAPABILITY_UNAVAILABLE') };
    }
    const spaceId = String(device.spaceId || account.conn.spaceId);
    const nodeId = typeof device.machineId === 'string' && device.machineId.trim() ? device.machineId.trim() : deviceId;
    const targetKey = computeTargetKey({ connectionId: deviceId, spaceId, endpointId: deviceId });
    const displayName = String(device.alias || device.name || deviceId);
    const { connectionId, origin, userId, tenantId = null } = account.conn;
    const identity = { connectionId, origin, userId, tenantId, deviceId, nodeId, targetKey };
    const grantKey = buildPeerGrantKey(identity);
    return {
      eligible: /** @type {const} */ (true),
      account,
      grantKey,
      recordMeta: {
        ...identity, grantKey, targetKind: TARGET_KINDS.PEER_DEVICE,
        spaceId, spaceName: null, trustTier: TRUST_TIERS.T1_OWNER_PEER, displayName,
      },
      targetView: {
        kind: TARGET_KINDS.PEER_DEVICE,
        displayName,
        accountLabel: account.conn.displayName || account.conn.userId,
        trustTier: TRUST_TIERS.T1_OWNER_PEER,
      },
    };
  }

  /** @param {{ connectionId?: string, spaceId?: string, deviceId?: string }} selector */
  function resolveTarget(selector) {
    if (!selector || (selector.connectionId === 'local' && !selector.deviceId)) {
      return { eligible: /** @type {const} */ (false), decision: /** @type {const} */ ('skip'), reason: /** @type {const} */ ('LOCAL_TARGET') };
    }
    if (selector.deviceId) return resolvePeerTarget(selector);
    if (selector.connectionId) return resolveCloudTarget(selector) ?? resolvePeerTarget(selector);
    return { eligible: /** @type {const} */ (false), decision: /** @type {const} */ ('skip'), reason: /** @type {const} */ ('TARGET_UNAVAILABLE') };
  }

  /** Build the currently authenticated scope for strict multi-account grant isolation. */
  function currentActiveScope() {
    const connections = deps.multiOriginStore.listConnections()
      .filter((/** @type {any} */ conn) => deps.accounts.view(conn).authState === 'authenticated');
    const current = deps.accounts.current();
    const ownedDevices = Array.isArray(current?.devices)
      ? current.devices.map((/** @type {any} */ d) => ({
        connectionId: current.conn.connectionId,
        deviceId: String(d.deviceId || d.id || ''),
        ownerUserId: typeof d.ownerUserId === 'string' ? d.ownerUserId : undefined,
        revoked: d.revoked === true,
        state: typeof d.state === 'string' ? d.state : undefined,
      }))
      : [];
    return { connections, ownedDevices };
  }

  /** @param {{ connectionId?: string, spaceId?: string, deviceId?: string }} selector */
  function prepare(selector) {
    const resolved = resolveTarget(selector);
    const { hasPortableModels, summary } = localModels();
    if (!resolved.eligible) return { ok: true, decision: resolved.decision, reason: resolved.reason, summary };

    const preview = { ok: true, grantKey: resolved.grantKey, target: resolved.targetView, summary };
    if (!hasPortableModels) return { ...preview, decision: 'skip', reason: 'NO_PORTABLE_MODELS' };
    const decision = grantStore.getGrant(resolved.grantKey) ? 'auto-sync' : 'prompt';
    return { ...preview, decision, allowRemember: true };
  }

  /** @param {{ connectionId?: string, spaceId?: string, deviceId?: string, grantKey: string }} selector */
  function grant(selector) {
    const resolved = resolveTarget(selector);
    if (!resolved.eligible) {
      throw createCloudError(resolved.reason, 'Target is not eligible for local model sync');
    }
    // The active account, space or peer may have changed while the dialog was open.
    if (selector.grantKey !== resolved.grantKey) {
      throw createCloudError('MODEL_SYNC_TARGET_CHANGED', '同步目标已更改，请取消后重新选择目标');
    }
    const extracted = localModels();
    if (!extracted.hasPortableModels) {
      throw createCloudError('NO_PORTABLE_MODELS', 'No portable local models are available to sync');
    }
    const record = grantStore.upsertGrant({ ...resolved.recordMeta, syncedProviders: providerCounts(extracted.summary) });
    return { ok: true, grant: record };
  }

  /** @param {string} grantKey */
  function revoke(grantKey) {
    const allowedKeys = new Set(listGrants().map(g => g.grantKey));
    const revoked = grantStore.revokeGrant(grantKey, allowedKeys);
    return { ok: true, revoked };
  }

  function listGrants() {
    return grantStore.listGrantsForScope(currentActiveScope());
  }

  /** @param {string} grantKey */
  function grantedModels(grantKey) {
    const grant = grantStore.getGrant(grantKey);
    if (!grant) return { reason: 'NOT_GRANTED' };
    const { hasPortableModels, payload, summary } = localModels();
    if (!hasPortableModels) return { reason: 'NO_PORTABLE_MODELS' };

    // The record identity distinguishes re-granting the same key during an async write.
    const fingerprint = grantStore.computeFingerprint(payload);
    const providers = providerCounts(summary);
    return {
      payload,
      providers,
      unchanged: grant.lastSyncFingerprint === fingerprint,
      stillGranted: () => grantStore.getGrant(grantKey) === grant,
      complete() {
        grantStore.recordSyncResult(grantKey, { lastSyncFingerprint: fingerprint, syncedProviders: providers });
        return { synced: true, providerCount: providers.length, modelCount: summary.totalModels };
      },
    };
  }

  /**
   * Synchronize local portable models to a granted cloud space if needed.
   * Safe to call repeatedly: short-circuits when fingerprint is unchanged and
   * remote catalog already exposes the synced providers.
   * @param {{ connectionId: string, spaceId?: string, targetKey?: string, forceIfEmpty?: boolean, signal?: AbortSignal, onProgress?: (reasonCode: string) => void }} opts
   */
  async function syncCloudTargetIfGranted(opts) {
    const resolved = resolveCloudTarget(opts);
    if (!resolved?.eligible) return { synced: false, reason: resolved?.reason || 'NOT_ELIGIBLE' };
    const models = grantedModels(resolved.grantKey);
    if (models.reason !== undefined) return { synced: false, reason: models.reason };

    const targetKey = resolved.recordMeta.targetKey;
    if (opts.targetKey != null && opts.targetKey !== targetKey) {
      return { synced: false, reason: 'MODEL_SYNC_TARGET_CHANGED' };
    }
    const client = deps.envRegistry?.get?.(targetKey);
    if (!client?.rpc?.call) return { synced: false, reason: 'CLIENT_UNAVAILABLE' };

    // Both the authenticated space and the registry can change between RPCs.
    // A replacement grant for the same key belongs to a new consent decision.
    const assertCurrentTarget = () => {
      opts.signal?.throwIfAborted();
      const current = resolveCloudTarget(opts);
      if (!current?.eligible || current.grantKey !== resolved.grantKey
          || !models.stillGranted() || deps.envRegistry.get(targetKey) !== client) {
        throw syncTargetChangedError();
      }
    };

    if (models.unchanged && await isRemoteCatalogAlreadySynced(client, models.providers.map(p => p.id), opts.signal)) {
      assertCurrentTarget();
      return { synced: false, skippedUnchanged: true };
    }

    opts.onProgress?.('SYNCING_MODELS');
    const validated = validateIncomingSyncPayload(models.payload);
    await applyValidatedSyncToHarness(
      validated,
      (method, args, signal) => {
        assertCurrentTarget();
        return client.rpc.call('/api', method, { args }, signal);
      },
      opts.signal,
    );
    assertCurrentTarget();
    return models.complete();
  }

  /**
   * Synchronize local portable models to a granted owner peer device via `host.models.sync`.
   * @param {{ deviceId: string, spaceId?: string, signal?: AbortSignal }} opts
   */
  async function syncPeerDeviceIfGranted(opts) {
    let resolved;
    try {
      resolved = resolvePeerTarget(opts);
    } catch {
      return { synced: false, reason: 'TARGET_UNAVAILABLE' };
    }
    if (!resolved.eligible) return { synced: false, reason: resolved.reason };
    const models = grantedModels(resolved.grantKey);
    if (models.reason !== undefined) return { synced: false, reason: models.reason };
    if (models.unchanged) return { synced: false, skippedUnchanged: true };

    const { account } = resolved;
    const provider = deps.accounts.getRefreshingProvider?.(account) ?? account.provider;
    const reqCtx = await deps.accounts.requestContext(account);
    opts.signal?.throwIfAborted();
    const stillGranted = () => {
      const current = resolvePeerTarget(opts);
      return current.eligible && current.grantKey === resolved.grantKey && models.stillGranted();
    };
    if (!stillGranted()) {
      return { synced: false, reason: 'MODEL_SYNC_TARGET_CHANGED' };
    }
    const validated = validateIncomingSyncPayload(models.payload);
    await provider.dispatchDeviceRpc(
      { ...reqCtx, signal: opts.signal ?? reqCtx.signal },
      opts.deviceId,
      { method: 'host.models.sync', params: { version: 1, payload: validated } },
    );
    opts.signal?.throwIfAborted();
    if (!stillGranted()) return { synced: false, reason: 'MODEL_SYNC_TARGET_CHANGED' };
    return models.complete();
  }

  return {
    grantStore,
    prepare,
    grant,
    revoke,
    listGrants,
    syncCloudTargetIfGranted,
    syncPeerDeviceIfGranted,
    revokeByConnection: grantStore.revokeByConnection,
    revokeByDevice: grantStore.revokeByDevice,
    subscribe: grantStore.subscribe,
  };
}

module.exports = {
  applyIncomingPeerSync,
  createModelSyncService,
};
