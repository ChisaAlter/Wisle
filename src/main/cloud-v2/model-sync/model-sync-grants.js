'use strict';

/**
 * Multi-account / multi-tenant / multi-device composite-key persistent consent
 * store for local-to-remote model syncing (`model-sync-grants.json`).
 *
 * Security invariants:
 * - ZERO plaintext API keys, tokens, or secrets are ever persisted here.
 * - Every grant is bound to a strict composite identity key:
 *   - Cloud: `cloud::<connectionId>::<origin>::<userId>::<tenantId>::<spaceId>::<targetKey>`
 *   - Peer:  `peer::<providerConnectionId>::<origin>::<userId>::<tenantId>::<deviceId>::<nodeId>::<targetKey>`
 * - File writes enforce `mode: 0o600`, refuse symlinks (`lstatSync`), and use
 *   `atomicWriteFileSync` with fsync.
 * - Listing & revocation strictly filter against currently authenticated accounts
 *   and verified owner devices so accounts never bleed across logins.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { z } = require('zod');
const { atomicWriteFileSync } = require('../../../shared/fs-safe');
const { TARGET_KINDS, TRUST_TIERS } = require('../../../shared/env-contract/target-ref');
const { createCloudError } = require('../../crypto-envelope');

const GRANTS_VERSION = 1;
const GRANTS_FILENAME = 'model-sync-grants.json';
const PEPPER_PARTITION = Object.freeze({
  origin: 'https://model-sync-pepper.local.invalid',
  userId: '__local_model_sync_pepper__',
  tenantId: null,
});
const PEPPER_SECRET_KEY = 'model_sync_hmac_pepper_v1';

const SyncedProviderSummarySchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(128),
  modelCount: z.number().int().nonnegative(),
}).strict();

const GrantRecordSchema = z.object({
  grantKey: z.string().min(1).max(512),
  targetKind: z.enum([TARGET_KINDS.PRIMARY_CLOUD, TARGET_KINDS.OTHER_CLOUD, TARGET_KINDS.PEER_DEVICE]),
  connectionId: z.string().min(1).max(128),
  origin: z.string().min(1).max(512),
  userId: z.string().min(1).max(128),
  tenantId: z.string().min(1).max(128).nullable(),
  spaceId: z.string().min(1).max(128).nullable(),
  spaceName: z.string().min(1).max(200).nullable().optional(),
  deviceId: z.string().min(1).max(128).nullable(),
  nodeId: z.string().min(1).max(128),
  targetKey: z.string().min(1).max(128),
  trustTier: z.enum([
    TRUST_TIERS.T1_MANAGED_CLOUD,
    TRUST_TIERS.T1_OWNER_PEER,
    TRUST_TIERS.T1_BYO_ATTESTED,
    TRUST_TIERS.T2_EXTERNAL_UNTRUSTED,
  ]),
  displayName: z.string().min(1).max(200),
  decision: z.literal('allow'),
  grantedAtMs: z.number().int().nonnegative(),
  lastSyncedAtMs: z.number().int().nonnegative().nullable(),
  lastSyncFingerprint: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  syncedProviders: z.array(SyncedProviderSummarySchema).max(64),
}).strict();

const GrantsFileSchema = z.object({
  version: z.literal(GRANTS_VERSION),
  grants: z.array(GrantRecordSchema),
}).strict();

/**
 * @typedef {z.infer<typeof GrantRecordSchema>} ModelSyncGrantRecord
 * @typedef {z.infer<typeof SyncedProviderSummarySchema>} SyncedProviderSummary
 * @typedef {ReturnType<typeof toGrantView>} ModelSyncGrantView
 */

/** @param {string | null | undefined} val */
function part(val) {
  return encodeURIComponent(typeof val === 'string' ? val.trim() : '');
}

/**
 * Build a strict composite grant key for a cloud space target.
 * @param {{ connectionId: string, origin: string, userId: string, tenantId: string | null, spaceId: string, targetKey: string }} id
 */
function buildCloudGrantKey(id) {
  return ['cloud', id.connectionId, id.origin, id.userId, id.tenantId, id.spaceId, id.targetKey].map(part).join('::');
}

/**
 * Build a strict composite grant key for an owner peer-device target.
 * @param {{ connectionId: string, origin: string, userId: string, tenantId: string | null, deviceId: string, nodeId: string, targetKey: string }} id
 */
function buildPeerGrantKey(id) {
  return ['peer', id.connectionId, id.origin, id.userId, id.tenantId, id.deviceId, id.nodeId, id.targetKey].map(part).join('::');
}

/** @param {ModelSyncGrantRecord} rec */
function toGrantView(rec) {
  return {
    grantKey: rec.grantKey,
    targetKind: rec.targetKind,
    connectionId: rec.connectionId,
    spaceId: rec.spaceId,
    spaceName: rec.spaceName ?? null,
    deviceId: rec.deviceId,
    nodeId: rec.nodeId,
    targetKey: rec.targetKey,
    displayName: rec.displayName,
    trustTier: rec.trustTier,
    origin: rec.origin,
    syncedProviders: rec.syncedProviders.map((p) => ({ id: p.id, name: p.name, modelCount: p.modelCount })),
    grantedAtMs: rec.grantedAtMs,
    lastSyncedAtMs: rec.lastSyncedAtMs,
  };
}

/** @param {unknown} value @returns {string} */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Create the persistent per-target model-sync grant store.
 * @param {object} options
 * @param {string} options.userDataDir
 * @param {ReturnType<import('../security/keychain-vault').createKeychainVault> | null} [options.vault]
 * @param {() => number} [options.now]
 */
function createModelSyncGrantStore(options) {
  if (!options || typeof options.userDataDir !== 'string' || !options.userDataDir.trim()) {
    throw createCloudError('VALIDATION_ERROR', 'userDataDir is required for ModelSyncGrantStore');
  }
  const storeDir = path.join(path.resolve(options.userDataDir), 'cloud-v2');
  const filePath = path.join(storeDir, GRANTS_FILENAME);
  const nowFn = options.now ?? Date.now;
  const vault = options.vault ?? null;
  /** @type {Map<string, ModelSyncGrantRecord>} */
  let grants = new Map();
  // A failed revoke must block use immediately while the persisted entry stays
  // visible to its owner for retry. Every subsequent write retries these removals.
  /** @type {Set<string>} */
  const pendingRevocations = new Set();
  /** @type {Set<() => void>} */
  const listeners = new Set();
  /** @type {string | null} */
  let cachedPepper = null;

  function notify() {
    for (const fn of [...listeners]) {
      try { fn(); } catch { /* isolate listener errors */ }
    }
  }

  function loadFromDisk() {
    const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isFile()) {
      throw createCloudError('UNSAFE_GRANTS_PATH', 'Refusing to read symlinked model-sync grants file');
    }
    try {
      const data = GrantsFileSchema.parse(JSON.parse(fs.readFileSync(filePath, 'utf8')));
      for (const rec of data.grants) grants.set(rec.grantKey, rec);
    } catch {
      // Fail closed to empty grant set if corrupted; never crash boot.
    }
  }

  /** @param {ModelSyncGrantRecord} [next] */
  function persistToDisk(next) {
    fs.mkdirSync(storeDir, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(filePath, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw createCloudError('UNSAFE_GRANTS_PATH', 'Refusing to write symlinked model-sync grants file');
    }
    const records = new Map(grants);
    for (const key of pendingRevocations) records.delete(key);
    if (next) records.set(next.grantKey, next);
    const payload = GrantsFileSchema.parse({
      version: GRANTS_VERSION,
      grants: [...records.values()].sort((a, b) => a.grantedAtMs - b.grantedAtMs),
    });
    atomicWriteFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600, fsync: true });
    grants = records;
    pendingRevocations.clear();
    notify();
  }

  /** Resolve a per-install HMAC pepper from KeychainVault (or ephemeral RAM fallback). */
  function getFingerprintPepper() {
    if (cachedPepper) return cachedPepper;
    if (vault && typeof vault.getSecret === 'function' && typeof vault.setSecret === 'function') {
      try {
        const existing = vault.getSecret(PEPPER_PARTITION, PEPPER_SECRET_KEY);
        if (typeof existing === 'string' && existing.length >= 32) {
          cachedPepper = existing;
          return cachedPepper;
        }
        const generated = crypto.randomBytes(32).toString('hex');
        vault.setSecret(PEPPER_PARTITION, PEPPER_SECRET_KEY, generated);
        cachedPepper = generated;
        return cachedPepper;
      } catch {
        // Fall through to ephemeral RAM pepper.
      }
    }
    cachedPepper = crypto.randomBytes(32).toString('hex');
    return cachedPepper;
  }

  /**
   * Compute an irreversible keyed HMAC-SHA256 fingerprint of a sync payload so
   * key rotations or model edits trigger automatic re-sync without storing secrets.
   * @param {unknown} payload
   * @returns {string}
   */
  function computeFingerprint(payload) {
    return crypto
      .createHmac('sha256', getFingerprintPepper())
      .update(canonicalJson(payload), 'utf8')
      .digest('hex');
  }

  /** @param {string} grantKey */
  function getGrant(grantKey) {
    return pendingRevocations.has(grantKey) ? null : grants.get(grantKey) ?? null;
  }

  /**
   * Persist or update an explicit allow grant for a verified composite key.
   * @param {Omit<ModelSyncGrantRecord, 'decision' | 'grantedAtMs' | 'lastSyncedAtMs' | 'lastSyncFingerprint' | 'syncedProviders'> & { syncedProviders?: SyncedProviderSummary[] }} input
   */
  function upsertGrant(input) {
    const existing = getGrant(input.grantKey);
    const next = GrantRecordSchema.parse({
      ...input,
      tenantId: input.tenantId ?? null,
      spaceId: input.spaceId ?? null,
      spaceName: input.spaceName ?? null,
      deviceId: input.deviceId ?? null,
      decision: 'allow',
      grantedAtMs: existing?.grantedAtMs ?? nowFn(),
      lastSyncedAtMs: existing?.lastSyncedAtMs ?? null,
      lastSyncFingerprint: existing?.lastSyncFingerprint ?? null,
      syncedProviders: input.syncedProviders ?? existing?.syncedProviders ?? [],
    });
    persistToDisk(next);
    return toGrantView(next);
  }

  /**
   * Update last sync metadata for an existing grant (never creates an ungranted record).
   * @param {string} grantKey
   * @param {{ lastSyncFingerprint: string, syncedProviders: SyncedProviderSummary[], lastSyncedAtMs?: number }} meta
   */
  function recordSyncResult(grantKey, meta) {
    const existing = getGrant(grantKey);
    if (!existing) return null;
    const next = GrantRecordSchema.parse({
      ...existing,
      lastSyncedAtMs: meta.lastSyncedAtMs ?? nowFn(),
      lastSyncFingerprint: meta.lastSyncFingerprint,
      syncedProviders: meta.syncedProviders,
    });
    persistToDisk(next);
    return toGrantView(next);
  }

  /**
   * Revoke one grant ONLY if its `grantKey` is authorized in `allowedKeys`.
   * @param {string} grantKey
   * @param {Set<string>} [allowedKeys]
   */
  function revokeGrant(grantKey, allowedKeys) {
    if (!grants.has(grantKey)) return false;
    if (allowedKeys && !allowedKeys.has(grantKey)) {
      throw createCloudError('FORBIDDEN', 'Cannot revoke a model-sync grant belonging to another account');
    }
    pendingRevocations.add(grantKey);
    persistToDisk();
    return true;
  }

  /** @param {(record: ModelSyncGrantRecord) => boolean} matches */
  function revokeMatching(matches) {
    let removed = 0;
    for (const [key, rec] of grants) {
      if (!matches(rec)) continue;
      pendingRevocations.add(key);
      removed += 1;
    }
    if (removed > 0) persistToDisk();
    return removed;
  }

  /**
   * Cascade-delete all grants tied to a logged-out / removed connection (including its peer devices).
   * @param {string} connectionId
   * @returns {number}
   */
  function revokeByConnection(connectionId) {
    if (!connectionId) return 0;
    return revokeMatching((rec) => rec.connectionId === connectionId);
  }

  /**
   * Cascade-delete all peer-device grants for a revoked / unbound device.
   * @param {string} connectionId
   * @param {string} deviceId
   * @returns {number}
   */
  function revokeByDevice(connectionId, deviceId) {
    if (!deviceId) return 0;
    return revokeMatching((rec) => rec.targetKind === TARGET_KINDS.PEER_DEVICE
      && rec.deviceId === deviceId && (!connectionId || rec.connectionId === connectionId));
  }

  /**
   * List sanitized grant views strictly scoped to currently authenticated accounts
   * (matching `connectionId` + `origin` + `userId` + `tenantId`) and non-revoked owned devices.
   * @param {{
   *   connections: Array<{ connectionId: string, origin: string, userId: string, tenantId: string | null }>,
   *   ownedDevices?: Array<{ connectionId: string, deviceId: string, ownerUserId?: string, revoked?: boolean, state?: string }>,
   * }} scope
   * @returns {ModelSyncGrantView[]}
   */
  function listGrantsForScope(scope) {
    const connMap = new Map(scope.connections.map((c) => [c.connectionId, c]));
    const activeDeviceMap = new Map(
      (scope.ownedDevices || [])
        .filter((d) => d.revoked !== true && d.state !== 'tombstone')
        .map((d) => [`${d.connectionId}::${d.deviceId}`, d]),
    );
    /** @type {ModelSyncGrantView[]} */
    const out = [];
    for (const rec of grants.values()) {
      const conn = connMap.get(rec.connectionId);
      if (!conn) continue;
      if (conn.origin !== rec.origin || conn.userId !== rec.userId || (conn.tenantId ?? null) !== rec.tenantId) {
        continue;
      }
      if (rec.targetKind === TARGET_KINDS.PEER_DEVICE) {
        const dev = activeDeviceMap.get(`${rec.connectionId}::${rec.deviceId}`);
        if (!dev) continue;
        const devOwner = typeof dev.ownerUserId === 'string' ? dev.ownerUserId.trim() : '';
        if (!devOwner || devOwner !== conn.userId) continue;
      }
      out.push(toGrantView(rec));
    }
    return out;
  }

  loadFromDisk();

  return {
    filePath,
    getGrant,
    upsertGrant,
    recordSyncResult,
    revokeGrant,
    revokeByConnection,
    revokeByDevice,
    listGrantsForScope,
    computeFingerprint,
    /** @param {() => void} listener */
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

module.exports = {
  buildCloudGrantKey,
  buildPeerGrantKey,
  createModelSyncGrantStore,
};
