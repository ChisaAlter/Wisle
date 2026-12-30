'use strict';

/**
 * Multi-tenant / multi-origin `safeStorage` Keychain Vault & Ed25519 Device Identity Manager.
 *
 * Security invariants:
 * 1. Strict partition isolation: `<userData>/vault/<sha256(origin\0tenantId\0userId)>.seal`
 *    with inner authenticated `partitionKey` binding (copying Tenant A's seal over Tenant B's
 *    fails closed with `VAULT_PARTITION_MISMATCH`).
 * 2. Disk writes use `mode 0600`, refuse symlinks (`lstatSync` + `O_NOFOLLOW`), and commit via
 *    `atomicWriteFileSync` (same-dir temp + fsync + bounded rename).
 * 3. Linux `basic_text` backend (or unavailable `safeStorage`) degrades fail-closed to strict
 *    RAM-only mode — NEVER persists plaintext or weakly encrypted seals to disk.
 * 4. Ed25519 device identity: `dev_` + base32(sha256(pubKeyDer)[0..16]).
 * 5. Immediate buffer zeroization (`buf.fill(0)`) and zero-overwrite seal wipe on sign-out
 *    or `DEVICE_REVOKED`.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { z } = require('zod');
const { atomicWriteFileSync, safeRemoveSync } = require('../../../shared/fs-safe');
const {
  computeSecurityPartitionKey,
  validateSecurityPartition,
} = require('../../../shared/env-contract/target-ref');
const {
  createCloudError,
  errorCodeOf,
  resolveSafeStorage,
  canUseSafeStorage,
} = require('../../crypto-envelope');

const SEAL_VERSION = 2;
const SEAL_SCHEME = 'wisle-vault-seal-v2';
const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const LINUX_SAFE_KEYRING_BACKENDS = Object.freeze(new Set([
  'gnome_libsecret',
  'kwallet',
  'kwallet5',
  'kwallet6',
]));

const SealEnvelopeSchema = z.object({
  version: z.literal(SEAL_VERSION),
  scheme: z.literal(SEAL_SCHEME),
  partitionKey: z.string().regex(/^[0-9a-f]{64}$/),
  origin: z.string().min(1),
  tenantId: z.string().min(1).nullable(),
  userId: z.string().min(1),
  payload: z.string().min(1),
});

const InnerPayloadSchema = z.object({
  partitionKey: z.string().regex(/^[0-9a-f]{64}$/),
  updatedAtMs: z.number().int().nonnegative(),
  secrets: z.record(z.string(), z.string()),
  deviceIdentity: z.object({
    deviceId: z.string().regex(/^dev_[a-z2-7]{26}$/),
    publicKeyPem: z.string().min(1),
    privateKeyPem: z.string().min(1),
    createdAtMs: z.number().int().nonnegative(),
  }).nullable(),
});

/**
 * @typedef {import('../../crypto-envelope').SafeStorageLike & { getSelectedStorageBackend?: () => string }} ExtendedSafeStorage
 * @typedef {import('../../../shared/env-contract/target-ref').SecurityPartition} SecurityPartition
 *
 * @typedef {object} DeviceIdentityRecord
 * @property {string} deviceId
 * @property {string} publicKeyPem
 * @property {string} privateKeyPem
 * @property {number} createdAtMs
 *
 * @typedef {object} VaultPartitionState
 * @property {string} partitionKey
 * @property {number} updatedAtMs
 * @property {Record<string, string>} secrets
 * @property {DeviceIdentityRecord | null} deviceIdentity
 */

/**
 * RFC 4648 lowercase base32 encoder without padding.
 * @param {Buffer} bytes
 * @returns {string}
 */
function encodeBase32Lower(bytes) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

/**
 * Derive canonical Ed25519 deviceId: `'dev_' + base32(sha256(pubKeyDer)[0..16])`.
 * @param {string | Buffer | crypto.KeyObject} publicKey
 * @returns {string}
 */
function deriveDeviceIdFromPublicKey(publicKey) {
  const keyObj = typeof publicKey === 'string' || Buffer.isBuffer(publicKey)
    ? crypto.createPublicKey(publicKey)
    : publicKey;
  if (keyObj.asymmetricKeyType !== 'ed25519') {
    throw createCloudError('INVALID_DEVICE_KEY', 'Device identity public key must be Ed25519');
  }
  const der = keyObj.export({ type: 'spki', format: 'der' });
  const digest = crypto.createHash('sha256').update(der).digest();
  return `dev_${encodeBase32Lower(digest.subarray(0, 16))}`;
}

/**
 * Constant-time UTF-8 string comparison for partition keys / digests.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function timingSafeEqualString(a, b) {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  try {
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  } finally {
    bufA.fill(0);
    bufB.fill(0);
  }
}

/**
 * Zeroize a Buffer in place if valid.
 * @param {Buffer | null | undefined} buf
 */
function zeroizeBuffer(buf) {
  if (Buffer.isBuffer(buf) && buf.length > 0) {
    buf.fill(0);
  }
}

/**
 * Detect whether the vault must degrade to strict RAM-only mode.
 * On Linux, ONLY verified OS keyring backends (`gnome_libsecret`, `kwallet*`) are
 * allowed for disk persistence; `basic_text`, `unknown`, or missing backend probe
 * degrade fail-closed to strict RAM-only mode.
 * @param {ExtendedSafeStorage | null} storage
 * @param {string} platform
 * @returns {{ mode: 'keychain' | 'ram-only', reason: 'ok' | 'linux_basic_text' | 'linux_backend_unverified' | 'keychain_unavailable' }}
 */
function evaluateStorageMode(storage, platform) {
  if (!canUseSafeStorage(storage) || !storage) {
    return { mode: 'ram-only', reason: 'keychain_unavailable' };
  }
  if (platform === 'linux') {
    if (typeof storage.getSelectedStorageBackend !== 'function') {
      return { mode: 'ram-only', reason: 'linux_backend_unverified' };
    }
    try {
      const backend = storage.getSelectedStorageBackend();
      if (backend === 'basic_text') {
        return { mode: 'ram-only', reason: 'linux_basic_text' };
      }
      if (!LINUX_SAFE_KEYRING_BACKENDS.has(backend)) {
        return { mode: 'ram-only', reason: 'linux_backend_unverified' };
      }
    } catch {
      return { mode: 'ram-only', reason: 'keychain_unavailable' };
    }
  }
  return { mode: 'keychain', reason: 'ok' };
}

/**
 * Read a seal file with `O_NOFOLLOW` (on POSIX) and `lstatSync` symlink rejection.
 * Never swallows `EACCES`/`EPERM`.
 * @param {string} filePath
 * @returns {Buffer | null}
 */
function readSealFileNoFollow(filePath) {
  /** @type {import('node:fs').Stats} */
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return null;
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw createCloudError('VAULT_UNSAFE_SEAL_FILE', `Refusing non-regular or symlink vault seal: ${filePath}`);
  }
  const noFollowFlag = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollowFlag);
  try {
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) {
      throw createCloudError('VAULT_UNSAFE_SEAL_FILE', `Opened vault seal is not a regular file: ${filePath}`);
    }
    const buf = Buffer.alloc(fstat.size);
    let offset = 0;
    while (offset < fstat.size) {
      const n = fs.readSync(fd, buf, offset, fstat.size - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    return offset === fstat.size ? buf : buf.subarray(0, offset);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Overwrite an existing regular seal file with zeros and remove it safely.
 * @param {string} filePath
 */
function shredSealFile(filePath) {
  /** @type {import('node:fs').Stats | null} */
  let stat = null;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return;
    throw error;
  }
  if (stat && stat.isFile() && !stat.isSymbolicLink() && stat.size > 0) {
    const noFollowFlag = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
    const fd = fs.openSync(filePath, fs.constants.O_WRONLY | noFollowFlag);
    try {
      const zeros = Buffer.alloc(Math.min(stat.size, 65536), 0);
      let written = 0;
      while (written < stat.size) {
        const chunkLen = Math.min(zeros.length, stat.size - written);
        fs.writeSync(fd, zeros, 0, chunkLen, written);
        written += chunkLen;
      }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
  safeRemoveSync(filePath);
}

/**
 * Create a tenant/origin-partitioned `KeychainVault`.
 * @param {object} options
 * @param {string} options.userDataDir
 * @param {ExtendedSafeStorage | null} [options.safeStorage]
 * @param {NodeJS.Platform | string} [options.platform]
 * @param {() => number} [options.now]
 */
function createKeychainVault(options) {
  if (!options || typeof options.userDataDir !== 'string' || !options.userDataDir.trim()) {
    throw createCloudError('VALIDATION_ERROR', 'userDataDir is required for KeychainVault');
  }
  const vaultDir = path.join(path.resolve(options.userDataDir), 'vault');
  const storage = /** @type {ExtendedSafeStorage | null} */ (resolveSafeStorage(options.safeStorage));
  const platform = options.platform ?? process.platform;
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  // On macOS the first availability probe can itself prompt for Keychain
  // access. Local boot and empty-account recovery must not perform a probe.
  // Never permanently memoize `ram-only`: `safeStorage.isEncryptionAvailable()`
  // can transiently return `false` early at boot before the OS keyring is ready.
  /** @type {ReturnType<typeof evaluateStorageMode> | undefined} */
  let modeInfo;
  function storageMode() {
    if (modeInfo?.mode === 'keychain') return modeInfo;
    const evaluated = evaluateStorageMode(storage, platform);
    if (evaluated.mode === 'keychain') {
      modeInfo = evaluated;
    }
    return evaluated;
  }

  /**
   * Volatile in-memory secret buffers keyed by `partitionKey`.
   * Stored as raw UTF-8 JSON Buffers so every wipe/sign-out can `.fill(0)` immediately.
   * @type {Map<string, Buffer>}
   */
  const ramCache = new Map();

  /**
   * @param {SecurityPartition} partition
   * @returns {{ partition: SecurityPartition, partitionKey: string, sealPath: string }}
   */
  function resolvePartition(partition) {
    const checked = validateSecurityPartition(partition);
    if (!checked.ok) {
      throw createCloudError('VAULT_INVALID_PARTITION', checked.errors.join('; '));
    }
    const partitionKey = computeSecurityPartitionKey(checked.value);
    const sealPath = path.join(vaultDir, `${partitionKey}.seal`);
    return { partition: checked.value, partitionKey, sealPath };
  }

  /**
   * @param {string} partitionKey
   * @param {VaultPartitionState} state
   */
  function writeRamBuffer(partitionKey, state) {
    const prev = ramCache.get(partitionKey);
    if (prev) zeroizeBuffer(prev);
    const nextBuf = Buffer.from(JSON.stringify(state), 'utf8');
    ramCache.set(partitionKey, nextBuf);
  }

  /**
   * @param {string} partitionKey
   * @returns {VaultPartitionState | null}
   */
  function readRamBuffer(partitionKey) {
    const buf = ramCache.get(partitionKey);
    if (!buf) return null;
    const parsed = InnerPayloadSchema.safeParse(JSON.parse(buf.toString('utf8')));
    if (!parsed.success || !timingSafeEqualString(parsed.data.partitionKey, partitionKey)) {
      throw createCloudError('VAULT_PARTITION_MISMATCH', 'In-memory vault partition binding mismatch');
    }
    return parsed.data;
  }

  /**
   * @param {SecurityPartition} partition
   * @returns {VaultPartitionState}
   */
  function loadPartitionState(partition) {
    const { partitionKey, sealPath } = resolvePartition(partition);
    const cached = readRamBuffer(partitionKey);
    if (cached) return cached;

    if (storageMode().mode === 'ram-only') {
      return { partitionKey, updatedAtMs: nowFn(), secrets: {}, deviceIdentity: null };
    }

    const rawBytes = readSealFileNoFollow(sealPath);
    if (!rawBytes) {
      return { partitionKey, updatedAtMs: nowFn(), secrets: {}, deviceIdentity: null };
    }

    /** @type {unknown} */
    let envelopeJson;
    try {
      envelopeJson = JSON.parse(rawBytes.toString('utf8'));
    } catch {
      throw createCloudError('VAULT_SEAL_CORRUPT', 'Vault seal file is not valid JSON');
    } finally {
      zeroizeBuffer(rawBytes);
    }

    const envCheck = SealEnvelopeSchema.safeParse(envelopeJson);
    if (!envCheck.success) {
      throw createCloudError('VAULT_SEAL_INVALID', 'Vault seal envelope failed schema validation');
    }
    if (!timingSafeEqualString(envCheck.data.partitionKey, partitionKey)) {
      throw createCloudError('VAULT_PARTITION_MISMATCH', 'Vault seal envelope belongs to a different partition');
    }

    const cipherBuf = Buffer.from(envCheck.data.payload, 'base64');
    /** @type {string} */
    let plainJson;
    try {
      plainJson = /** @type {ExtendedSafeStorage} */ (storage).decryptString(cipherBuf);
    } catch {
      throw createCloudError('VAULT_DECRYPT_FAILED', 'Failed to decrypt vault seal');
    } finally {
      zeroizeBuffer(cipherBuf);
    }

    /** @type {unknown} */
    let innerObj;
    try {
      innerObj = JSON.parse(plainJson);
    } catch {
      throw createCloudError('VAULT_SEAL_CORRUPT', 'Decrypted vault payload is not valid JSON');
    }
    const innerCheck = InnerPayloadSchema.safeParse(innerObj);
    if (!innerCheck.success) {
      throw createCloudError('VAULT_SEAL_INVALID', 'Decrypted vault payload failed schema validation');
    }
    if (!timingSafeEqualString(innerCheck.data.partitionKey, partitionKey)) {
      throw createCloudError('VAULT_PARTITION_MISMATCH', 'Inner vault partition key mismatch');
    }
    writeRamBuffer(partitionKey, innerCheck.data);
    return innerCheck.data;
  }

  /**
   * @param {SecurityPartition} partition
   * @param {VaultPartitionState} state
   */
  function persistPartitionState(partition, state) {
    const { partition: norm, partitionKey, sealPath } = resolvePartition(partition);
    const nextState = {
      partitionKey,
      updatedAtMs: nowFn(),
      secrets: { ...state.secrets },
      deviceIdentity: state.deviceIdentity ? { ...state.deviceIdentity } : null,
    };
    writeRamBuffer(partitionKey, nextState);

    if (storageMode().mode === 'ram-only') {
      return;
    }

    fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
    const dirStat = fs.lstatSync(vaultDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw createCloudError('VAULT_UNSAFE_SEAL_FILE', `Refusing symlink or non-directory vault dir: ${vaultDir}`);
    }
    try {
      const existing = fs.lstatSync(sealPath);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw createCloudError('VAULT_UNSAFE_SEAL_FILE', `Refusing to overwrite symlink or non-file seal: ${sealPath}`);
      }
    } catch (error) {
      if (errorCodeOf(error) !== 'ENOENT') throw error;
    }

    const serialized = JSON.stringify(nextState);
    const cipherBuf = /** @type {ExtendedSafeStorage} */ (storage).encryptString(serialized);
    try {
      if (!Buffer.isBuffer(cipherBuf) || cipherBuf.length === 0) {
        throw createCloudError('VAULT_ENCRYPT_FAILED', 'safeStorage returned empty ciphertext');
      }
      const envelope = {
        version: SEAL_VERSION,
        scheme: SEAL_SCHEME,
        partitionKey,
        origin: norm.origin,
        tenantId: norm.tenantId,
        userId: norm.userId,
        payload: cipherBuf.toString('base64'),
      };
      atomicWriteFileSync(sealPath, JSON.stringify(envelope), { mode: 0o600, fsync: true });
    } finally {
      zeroizeBuffer(cipherBuf);
    }
  }

  /**
   * Store a named secret under a specific tenant/origin partition.
   * @param {SecurityPartition} partition
   * @param {string} key
   * @param {string} value
   */
  function setSecret(partition, key, value) {
    if (typeof key !== 'string' || !key.trim()) {
      throw createCloudError('VALIDATION_ERROR', 'Secret key must be a non-empty string');
    }
    if (typeof value !== 'string') {
      throw createCloudError('VALIDATION_ERROR', 'Secret value must be a string');
    }
    const state = loadPartitionState(partition);
    state.secrets[key] = value;
    persistPartitionState(partition, state);
  }

  /**
   * Retrieve a named secret from a specific tenant/origin partition.
   * @param {SecurityPartition} partition
   * @param {string} key
   * @returns {string | null}
   */
  function getSecret(partition, key) {
    const state = loadPartitionState(partition);
    return Object.hasOwn(state.secrets, key) ? state.secrets[key] : null;
  }

  /**
   * Delete a single named secret from a partition.
   * @param {SecurityPartition} partition
   * @param {string} key
   */
  function deleteSecret(partition, key) {
    const state = loadPartitionState(partition);
    if (Object.hasOwn(state.secrets, key)) {
      delete state.secrets[key];
      persistPartitionState(partition, state);
    }
  }

  /**
   * Return or generate the Ed25519 device identity bound to `partition`.
   * @param {SecurityPartition} partition
   * @returns {{ deviceId: string, publicKeyPem: string, createdAtMs: number }}
   */
  function getOrCreateDeviceIdentity(partition) {
    const state = loadPartitionState(partition);
    if (state.deviceIdentity) {
      return {
        deviceId: state.deviceIdentity.deviceId,
        publicKeyPem: state.deviceIdentity.publicKeyPem,
        createdAtMs: state.deviceIdentity.createdAtMs,
      };
    }
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const publicKeyPem = /** @type {string} */ (publicKey.export({ type: 'spki', format: 'pem' }));
    const privateKeyPem = /** @type {string} */ (privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const deviceId = deriveDeviceIdFromPublicKey(publicKey);
    const createdAtMs = nowFn();
    state.deviceIdentity = { deviceId, publicKeyPem, privateKeyPem, createdAtMs };
    persistPartitionState(partition, state);
    return { deviceId, publicKeyPem, createdAtMs };
  }

  /**
   * Sign a buffer with the partition's Ed25519 device private key, zeroizing key buffers after use.
   * @param {SecurityPartition} partition
   * @param {Buffer} payload
   * @returns {{ deviceId: string, publicKeyPem: string, signature: Buffer }}
   */
  function signWithDeviceKey(partition, payload) {
    if (!Buffer.isBuffer(payload)) {
      throw createCloudError('VALIDATION_ERROR', 'payload must be a Buffer');
    }
    getOrCreateDeviceIdentity(partition);
    const state = loadPartitionState(partition);
    if (!state.deviceIdentity) {
      throw createCloudError('VAULT_DEVICE_IDENTITY_MISSING', 'Device identity unavailable');
    }
    const privBuf = Buffer.from(state.deviceIdentity.privateKeyPem, 'utf8');
    try {
      const privKey = crypto.createPrivateKey({ key: privBuf, format: 'pem', type: 'pkcs8' });
      const signature = crypto.sign(null, payload, privKey);
      return {
        deviceId: state.deviceIdentity.deviceId,
        publicKeyPem: state.deviceIdentity.publicKeyPem,
        signature,
      };
    } finally {
      zeroizeBuffer(privBuf);
    }
  }

  /**
   * Invoke a callback with the partition's Ed25519 private key object (e.g., for DPoP signing),
   * zeroizing intermediate PEM buffers immediately on return.
   * @template T
   * @param {SecurityPartition} partition
   * @param {(ctx: { deviceId: string, publicKey: crypto.KeyObject, privateKey: crypto.KeyObject }) => T} fn
   * @returns {T}
   */
  function withDeviceKeyPair(partition, fn) {
    getOrCreateDeviceIdentity(partition);
    const state = loadPartitionState(partition);
    if (!state.deviceIdentity) {
      throw createCloudError('VAULT_DEVICE_IDENTITY_MISSING', 'Device identity unavailable');
    }
    const privBuf = Buffer.from(state.deviceIdentity.privateKeyPem, 'utf8');
    try {
      const privateKey = crypto.createPrivateKey({ key: privBuf, format: 'pem', type: 'pkcs8' });
      const publicKey = crypto.createPublicKey(state.deviceIdentity.publicKeyPem);
      return fn({ deviceId: state.deviceIdentity.deviceId, publicKey, privateKey });
    } finally {
      zeroizeBuffer(privBuf);
    }
  }

  /**
   * Atomically re-key a partition (e.g. v1 `tenantId: null` -> v2 `tenantId: <uuid>`),
   * preserving secrets and device identity while wiping the old seal.
   * @param {SecurityPartition} fromPartition
   * @param {SecurityPartition} toPartition
   */
  function rekeyPartition(fromPartition, toPartition) {
    const oldState = loadPartitionState(fromPartition);
    const { partitionKey: newKey } = resolvePartition(toPartition);
    const { partitionKey: oldKey } = resolvePartition(fromPartition);
    if (timingSafeEqualString(oldKey, newKey)) return;
    persistPartitionState(toPartition, {
      partitionKey: newKey,
      updatedAtMs: nowFn(),
      secrets: oldState.secrets,
      deviceIdentity: oldState.deviceIdentity,
    });
    wipePartition(fromPartition, { reason: 'tenant_rekey' });
  }

  /**
   * Immediately zeroize all RAM buffers and shred/remove the seal file for a partition
   * (called on sign-out or `DEVICE_REVOKED`).
   * @param {SecurityPartition} partition
   * @param {{ reason?: string }} [meta]
   * @returns {{ wiped: boolean, partitionKey: string, reason: string }}
   */
  function wipePartition(partition, meta = {}) {
    const { partitionKey, sealPath } = resolvePartition(partition);
    const buf = ramCache.get(partitionKey);
    if (buf) {
      zeroizeBuffer(buf);
      ramCache.delete(partitionKey);
    }
    // Sign-out must also invalidate a seal from a previous run when the
    // keychain is temporarily unavailable. Removing it needs no keychain.
    shredSealFile(sealPath);
    return { wiped: true, partitionKey, reason: meta.reason || 'sign_out' };
  }

  /**
   * Zeroize every cached in-memory buffer on process shutdown (leaves persisted seals intact).
   */
  function zeroizeMemoryCache() {
    for (const buf of ramCache.values()) {
      zeroizeBuffer(buf);
    }
    ramCache.clear();
  }

  /**
   * Return vault seal path for a partition (deterministic `<userData>/vault/<sha256>.seal`).
   * @param {SecurityPartition} partition
   * @returns {string}
   */
  function getSealPath(partition) {
    return resolvePartition(partition).sealPath;
  }

  return {
    getStatus: () => ({ ...storageMode(), vaultDir }),
    getSealPath,
    setSecret,
    getSecret,
    deleteSecret,
    getOrCreateDeviceIdentity,
    signWithDeviceKey,
    withDeviceKeyPair,
    rekeyPartition,
    wipePartition,
    zeroizeMemoryCache,
  };
}

module.exports = {
  createKeychainVault,
  deriveDeviceIdFromPublicKey,
  zeroizeBuffer,
};
