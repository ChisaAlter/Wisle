'use strict';

/**
 * Multi-Origin Credential & Connection Registry.
 *
 * Supports Primary Cloud + N self-hosted / external Other Clouds concurrently
 * active with isolated immutable `connectionId` and isolated `SecurityPartition`
 * seals inside `KeychainVault`.
 *
 * Security invariant: ZERO single-origin teardown — signing into or revoking
 * Origin B NEVER clears, revokes, or interrupts Origin A!
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { z } = require('zod');
const { atomicWriteFileSync } = require('../../../shared/fs-safe');
const {
  TARGET_KINDS,
  canonicalizeOrigin,
  validateSecurityPartition,
} = require('../../../shared/env-contract/target-ref');
const { createCloudError, errorCodeOf } = require('../../crypto-envelope');
const { zeroizeBuffer } = require('../security/keychain-vault');

const REGISTRY_VERSION = 1;
const REGISTRY_FILENAME = 'multi-origin-connections.json';
const CREDENTIAL_VAULT_KEY = 'oauth_tokens_v1';

const ConnectionRecordSchema = z.object({
  connectionId: z.string().min(1),
  kind: z.enum([TARGET_KINDS.PRIMARY_CLOUD, TARGET_KINDS.OTHER_CLOUD]),
  origin: z.string().min(1),
  userId: z.string().min(1),
  tenantId: z.string().min(1).nullable(),
  spaceId: z.string().min(1).nullable(),
  displayName: z.string().min(1),
  allowPrivateNetwork: z.boolean(),
  allowLoopbackDev: z.boolean(),
  createdAtMs: z.number().int().nonnegative(),
  updatedAtMs: z.number().int().nonnegative(),
});

const RegistryFileSchema = z.object({
  version: z.literal(REGISTRY_VERSION),
  namespace: z.string().uuid().optional(),
  selectedConnectionId: z.string().min(1).nullable().optional(),
  connections: z.array(ConnectionRecordSchema),
});

const TokenBundleSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1).nullable().optional(),
  idToken: z.string().min(1).nullable().optional(),
  tokenType: z.enum(['Bearer', 'DPoP']).optional(),
  expiresAtMs: z.number().int().nonnegative().nullable().optional(),
  dpopJkt: z.string().min(1).nullable().optional(),
  scope: z.string().optional(),
});

/**
 * @typedef {z.infer<typeof ConnectionRecordSchema>} OriginConnectionRecord
 * @typedef {z.infer<typeof TokenBundleSchema>} OriginTokenBundle
 * @typedef {import('../../../shared/env-contract/target-ref').SecurityPartition} SecurityPartition
 */

/**
 * Validate origin protocol against connection policy.
 * @param {string} rawOrigin
 * @param {{ allowLoopbackDev?: boolean, allowPrivateNetwork?: boolean }} opts
 * @returns {string}
 */
function normalizeConnectionOrigin(rawOrigin, opts) {
  const norm = canonicalizeOrigin(rawOrigin);
  if (norm === 'local') {
    throw createCloudError('VALIDATION_ERROR', 'Cloud origin cannot be "local"');
  }
  const parsed = new URL(norm);
  if (parsed.protocol === 'http:' && opts.allowLoopbackDev !== true && opts.allowPrivateNetwork !== true) {
    throw createCloudError('INSECURE_ORIGIN', 'Cleartext http: origin requires explicit loopback/private opt-in');
  }
  return norm;
}

/**
 * Create the multi-origin connection & credential store backed by `KeychainVault`.
 * @param {object} options
 * @param {string} options.userDataDir
 * @param {ReturnType<import('../security/keychain-vault').createKeychainVault>} options.vault
 * @param {() => number} [options.now]
 * @param {(identity: Pick<OriginConnectionRecord, 'kind'|'origin'|'userId'|'tenantId'>) => string|undefined} [options.priorConnectionId]
 */
function createMultiOriginStore(options) {
  if (!options || typeof options.userDataDir !== 'string' || !options.userDataDir.trim()) {
    throw createCloudError('VALIDATION_ERROR', 'userDataDir is required for MultiOriginStore');
  }
  if (!options.vault) {
    throw createCloudError('VALIDATION_ERROR', 'vault is required for MultiOriginStore');
  }
  const storeDir = path.join(path.resolve(options.userDataDir), 'cloud-v2');
  const registryPath = path.join(storeDir, REGISTRY_FILENAME);
  let namespace = String(crypto.randomUUID());
  const vault = options.vault;
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();

  /** @type {Map<string, OriginConnectionRecord>} */
  const connections = new Map();
  /** @type {string | null} */
  let selectedConnectionId = null;

  function loadRegistryFromDisk() {
    /** @type {import('node:fs').Stats | null} */
    let stat = null;
    try {
      stat = fs.lstatSync(registryPath);
    } catch (error) {
      if (errorCodeOf(error) === 'ENOENT') return;
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw createCloudError('UNSAFE_REGISTRY_FILE', `Refusing non-regular registry file: ${registryPath}`);
    }
    const raw = fs.readFileSync(registryPath, 'utf8');
    const parsed = RegistryFileSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      throw createCloudError('REGISTRY_CORRUPT', 'Multi-origin registry failed schema validation');
    }
    namespace = parsed.data.namespace ?? namespace;
    connections.clear();
    for (const rec of parsed.data.connections) {
      connections.set(rec.connectionId, rec);
    }
    const savedSelected = parsed.data.selectedConnectionId ?? null;
    selectedConnectionId = savedSelected && connections.has(savedSelected) ? savedSelected : null;
  }

  function persistRegistry() {
    fs.mkdirSync(storeDir, { recursive: true, mode: 0o700 });
    const payload = {
      version: REGISTRY_VERSION,
      namespace,
      selectedConnectionId,
      connections: [...connections.values()],
    };
    atomicWriteFileSync(registryPath, JSON.stringify(payload, null, 2), { mode: 0o600, fsync: true });
  }

  /**
   * @param {OriginConnectionRecord} rec
   * @returns {SecurityPartition}
   */
  function partitionOf(rec) {
    return {
      origin: rec.origin,
      userId: rec.userId,
      tenantId: rec.tenantId,
    };
  }

  /**
   * Add or update a cloud origin connection WITHOUT touching any other origin.
   * Preserves immutable `connectionId` when updating an existing `(origin, userId)`.
   * @param {object} input
   * @param {'primary-cloud' | 'other-cloud'} input.kind
   * @param {string} input.origin
   * @param {string} input.userId
   * @param {string | null} [input.tenantId]
   * @param {string | null} [input.spaceId]
   * @param {string} [input.displayName]
   * @param {boolean} [input.allowPrivateNetwork]
   * @param {boolean} [input.allowLoopbackDev]
   * @param {OriginTokenBundle} [input.tokens]
   * @returns {OriginConnectionRecord}
   */
  function upsertConnection(input) {
    const allowPrivateNetwork = input.allowPrivateNetwork === true;
    const allowLoopbackDev = input.allowLoopbackDev === true;
    const normOrigin = normalizeConnectionOrigin(input.origin, { allowPrivateNetwork, allowLoopbackDev });
    const tenantId = input.tenantId === undefined ? null : input.tenantId;
    const partCheck = validateSecurityPartition({ origin: normOrigin, userId: input.userId, tenantId });
    if (!partCheck.ok) {
      throw createCloudError('VALIDATION_ERROR', partCheck.errors.join('; '));
    }

    const existing = [...connections.values()].find(
      (c) => c.origin === normOrigin && c.userId === partCheck.value.userId,
    );
    // A verified re-login must address the same transfer journal, session
    // keys and placement receipts. Credentials and runtime generations are
    // always new. Only the store may supply a previous account identity.
    const priorId = existing ? undefined : options.priorConnectionId?.({
      kind: input.kind, origin: normOrigin, userId: partCheck.value.userId, tenantId: partCheck.value.tenantId,
    });
    // New conversations can exist before the first migration. Derive their
    // address from the verified account and a profile-local namespace, so
    // signing out can erase all account data without losing that address.
    const accountId = crypto.createHash('sha256').update(JSON.stringify([
      namespace, input.kind, normOrigin, partCheck.value.userId, partCheck.value.tenantId,
    ])).digest('hex');
    const now = nowFn();
    const record = /** @type {OriginConnectionRecord} */ ({
      connectionId: existing?.connectionId ?? (priorId && !connections.has(priorId) ? priorId : accountId),
      kind: input.kind,
      origin: normOrigin,
      userId: partCheck.value.userId,
      tenantId: partCheck.value.tenantId,
      spaceId: input.spaceId !== undefined ? input.spaceId : (existing?.spaceId ?? null),
      displayName: (input.displayName && input.displayName.trim()) || existing?.displayName || new URL(normOrigin).host,
      allowPrivateNetwork,
      allowLoopbackDev,
      createdAtMs: existing ? existing.createdAtMs : now,
      updatedAtMs: now,
    });

    if (existing && existing.tenantId !== record.tenantId) {
      vault.rekeyPartition(partitionOf(existing), partitionOf(record));
    }
    if (input.tokens) {
      const checkedTokens = TokenBundleSchema.parse(input.tokens);
      const serialized = Buffer.from(JSON.stringify(checkedTokens), 'utf8');
      try {
        vault.setSecret(partitionOf(record), CREDENTIAL_VAULT_KEY, serialized.toString('utf8'));
      } finally {
        zeroizeBuffer(serialized);
      }
    }
    connections.set(record.connectionId, record);
    persistRegistry();
    return { ...record };
  }

  /**
   * @param {string} connectionId
   * @returns {OriginConnectionRecord | null}
   */
  function getConnection(connectionId) {
    const rec = connections.get(connectionId);
    return rec ? { ...rec } : null;
  }

  /**
   * @param {string} rawOrigin
   * @param {string} [userId]
   * @returns {OriginConnectionRecord | null}
   */
  function getConnectionByOrigin(rawOrigin, userId) {
    const norm = canonicalizeOrigin(rawOrigin);
    for (const rec of connections.values()) {
      if (rec.origin === norm && (!userId || rec.userId === userId)) {
        return { ...rec };
      }
    }
    return null;
  }

  /**
   * @returns {OriginConnectionRecord[]}
   */
  function listConnections() {
    return [...connections.values()].map((c) => ({ ...c }));
  }

  /**
   * Read the token bundle for a single connection from its isolated vault partition.
   * @param {string} connectionId
   * @returns {OriginTokenBundle | null}
   */
  function getCredentials(connectionId) {
    const rec = connections.get(connectionId);
    if (!rec) return null;
    const raw = vault.getSecret(partitionOf(rec), CREDENTIAL_VAULT_KEY);
    if (!raw) return null;
    const parsed = TokenBundleSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      throw createCloudError('VAULT_CREDENTIALS_INVALID', 'Stored token bundle failed schema validation');
    }
    return parsed.data;
  }

  /**
   * Atomically update tokens for a connection inside its isolated vault partition.
   * @param {string} connectionId
   * @param {OriginTokenBundle} tokens
   */
  function updateTokens(connectionId, tokens) {
    const rec = connections.get(connectionId);
    if (!rec) {
      throw createCloudError('CONNECTION_NOT_FOUND', `Unknown connectionId: ${connectionId}`);
    }
    const checked = TokenBundleSchema.parse(tokens);
    vault.setSecret(partitionOf(rec), CREDENTIAL_VAULT_KEY, JSON.stringify(checked));
    rec.updatedAtMs = nowFn();
    persistRegistry();
  }

  /**
   * Upgrade a connection from v1 (`tenantId: null`) to v2 (`tenantId: <uuid>`),
   * preserving `connectionId` while atomically re-keying its vault partition.
   * @param {string} connectionId
   * @param {string} newTenantId
   * @returns {OriginConnectionRecord}
   */
  function upgradeTenantId(connectionId, newTenantId) {
    const rec = connections.get(connectionId);
    if (!rec) {
      throw createCloudError('CONNECTION_NOT_FOUND', `Unknown connectionId: ${connectionId}`);
    }
    if (typeof newTenantId !== 'string' || !newTenantId.trim()) {
      throw createCloudError('VALIDATION_ERROR', 'newTenantId must be a non-empty string');
    }
    const trimmed = newTenantId.trim();
    if (rec.tenantId === trimmed) return { ...rec };
    const oldPartition = partitionOf(rec);
    const nextPartition = { origin: rec.origin, userId: rec.userId, tenantId: trimmed };
    vault.rekeyPartition(oldPartition, nextPartition);
    rec.tenantId = trimmed;
    rec.updatedAtMs = nowFn();
    persistRegistry();
    return { ...rec };
  }

  /**
   * Revoke / sign-out a single connection, wiping ONLY its vault partition and leaving
   * every other active origin completely untouched.
   * @param {string} connectionId
   * @param {{ reason?: string }} [meta]
   * @returns {{ revoked: boolean, connectionId: string, reason: string }}
   */
  function revokeConnection(connectionId, meta = {}) {
    const rec = connections.get(connectionId);
    const reason = meta.reason || 'sign_out';
    if (!rec) {
      return { revoked: false, connectionId, reason };
    }
    vault.wipePartition(partitionOf(rec), { reason });
    connections.delete(connectionId);
    if (selectedConnectionId === connectionId) selectedConnectionId = null;
    persistRegistry();
    return { revoked: true, connectionId, reason };
  }

  /** @returns {string | null} */
  function getSelectedConnectionId() {
    return selectedConnectionId && connections.has(selectedConnectionId) ? selectedConnectionId : null;
  }

  /** @param {string | null} connectionId */
  function setSelectedConnectionId(connectionId) {
    const next = typeof connectionId === 'string' && connectionId && connections.has(connectionId)
      ? connectionId
      : null;
    if (next === selectedConnectionId) return selectedConnectionId;
    selectedConnectionId = next;
    persistRegistry();
    return selectedConnectionId;
  }

  loadRegistryFromDisk();

  return {
    upsertConnection,
    getConnection,
    getConnectionByOrigin,
    listConnections,
    getCredentials,
    updateTokens,
    upgradeTenantId,
    revokeConnection,
    getSelectedConnectionId,
    setSelectedConnectionId,
  };
}

module.exports = {
  createMultiOriginStore,
};
