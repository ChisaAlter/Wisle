'use strict';

/**
 * Optional Mode B Zero-Knowledge End-to-End Encrypted (E2EE) Vault (`e2ee-vault.js`).
 *
 * Uses strictly Node.js built-in `node:crypto` primitives (zero external npm deps):
 * - Passphrase KDF: `crypto.scryptSync` (`N=32768, r=8, p=1`) + random 16B salt
 * - Key derivation: `HKDF-SHA256` with domain & keyId separation
 * - AEAD: `AES-256-GCM` with canonical AAD bound to `[serverOrigin, userId, domain, recordId, keyId]`
 * - Recovery Key: 256-bit random key with 2-byte SHA-256 checksum (`WRK1-...`)
 * - Device-to-Device Handoff: ephemeral `X25519` ECDH + `HKDF-SHA256` + `AES-256-GCM`
 * - Local rest sealing: `dpapi-safeStorage-v1` (`crypto-envelope.js`), strictly RAM-only
 *   when OS keychain (`safeStorage`) is unavailable (NEVER plaintext disk fallback)
 * - Immediate zeroization + seal removal on sign-out, `tombstone`, or account/origin switch.
 */

const crypto = require('node:crypto');
const path = require('node:path');
const { atomicWriteFileSync, safeRemoveSync } = require('../../shared/fs-safe');
const {
  DEFAULT_ENVELOPE_SCHEME, assertRegularWriteTarget, canUseSafeStorage, createCloudError,
  decryptEnvelope, encryptPayload, isPlainObject, normalizeNonEmptyId, normalizeServerOrigin,
  readFileNoFollowSync, resolveSafeStorage,
} = require('./crypto-envelope');

const VAULT_SCHEMA_VERSION = 1;
const VAULT_KEY_BYTES = 32;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const RECOVERY_KEY_PREFIX = 'WRK1';
const VAULT_SEAL_FILENAME = 'cloud-e2ee-vault.seal';

const DEFAULT_SCRYPT_PARAMS = Object.freeze({ N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
const MIN_SCRYPT_N = 1 << 14;
const MAX_SCRYPT_N = 1 << 18;
const MAX_SCRYPT_R = 16;
const MAX_SCRYPT_P = 8;

/** @param {Buffer | null | undefined} buf */
function zeroize(buf) { if (Buffer.isBuffer(buf)) buf.fill(0); }

/** @param {unknown} raw @param {string} field @param {number} [expectedLength] @returns {Buffer} */
function decodeBase64Buffer(raw, field, expectedLength = 0) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw createCloudError('VALIDATION_ERROR', `${field} must be a non-empty base64 string`);
  }
  const buf = Buffer.from(raw.trim(), 'base64');
  if (buf.length === 0 || (expectedLength > 0 && buf.length !== expectedLength)) {
    throw createCloudError('VALIDATION_ERROR', `${field} has invalid byte length`);
  }
  return buf;
}

/** @param {unknown} key @returns {Buffer} */
function assertVaultKey(key) {
  if (!Buffer.isBuffer(key) || key.length !== VAULT_KEY_BYTES) {
    throw createCloudError('E2EE_VAULT_LOCKED', 'Valid 32-byte Vault Key is required');
  }
  return key;
}

/** @param {unknown} params */
function normalizeScryptParams(params) {
  const src = isPlainObject(params) ? params : {};
  const N = Number.isInteger(src.N) ? Number(src.N) : DEFAULT_SCRYPT_PARAMS.N;
  const r = Number.isInteger(src.r) ? Number(src.r) : DEFAULT_SCRYPT_PARAMS.r;
  const p = Number.isInteger(src.p) ? Number(src.p) : DEFAULT_SCRYPT_PARAMS.p;
  const isPow2 = N > 0 && (N & (N - 1)) === 0;
  if (!isPow2 || N < MIN_SCRYPT_N || N > MAX_SCRYPT_N || r < 8 || r > MAX_SCRYPT_R || p < 1 || p > MAX_SCRYPT_P) {
    throw createCloudError('VALIDATION_ERROR', 'scrypt parameters are outside permitted security bounds');
  }
  return { N, r, p, maxmem: Math.max(DEFAULT_SCRYPT_PARAMS.maxmem, 128 * N * r * 2) };
}

/** @param {Buffer} ikm @param {Buffer} salt @param {string} info @param {number} [length] @returns {Buffer} */
function hkdfSha256(ikm, salt, info, length = VAULT_KEY_BYTES) {
  return Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from(info, 'utf8'), length));
}

/** @param {Buffer} spkiDer @returns {string} */
function spkiFingerprint(spkiDer) {
  return crypto.createHash('sha256').update(spkiDer).digest('base64url');
}

/**
 * Build canonical AAD buffer binding `[serverOrigin, userId, domain, recordId, keyId]`
 * plus optional extra binding elements (e.g. X25519 public key fingerprints).
 * @param {{ serverOrigin: string, userId: string, domain: string, recordId: string, keyId: string, extra?: string[] }} ctx
 * @returns {Buffer}
 */
function buildVaultAad(ctx) {
  const tuple = [
    'wisle-e2ee-vault-v1',
    normalizeServerOrigin(ctx?.serverOrigin),
    normalizeNonEmptyId(ctx?.userId, 'userId', 256),
    normalizeNonEmptyId(ctx?.domain, 'domain', 128),
    normalizeNonEmptyId(ctx?.recordId, 'recordId', 256),
    normalizeNonEmptyId(ctx?.keyId, 'keyId', 128),
  ];
  if (Array.isArray(ctx?.extra)) {
    for (const item of ctx.extra) tuple.push(normalizeNonEmptyId(item, 'aadExtra', 256));
  }
  return Buffer.from(JSON.stringify(tuple), 'utf8');
}

/** @param {Buffer} key @param {Buffer} plaintext @param {Buffer} aad */
function aes256GcmEncrypt(key, plaintext, aad) {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: AUTH_TAG_BYTES });
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { iv, tag: cipher.getAuthTag(), ciphertext };
}

/** @param {Buffer} key @param {{ iv: Buffer, tag: Buffer, ciphertext: Buffer }} box @param {Buffer} aad @returns {Buffer} */
function aes256GcmDecrypt(key, box, aad) {
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, box.iv, { authTagLength: AUTH_TAG_BYTES });
    decipher.setAAD(aad);
    decipher.setAuthTag(box.tag);
    return Buffer.concat([decipher.update(box.ciphertext), decipher.final()]);
  } catch {
    throw createCloudError('E2EE_DECRYPT_FAILED', 'E2EE ciphertext authentication or decryption failed');
  }
}

/** @param {Record<string, any>} envelope */
function decodeAeadBox(envelope) {
  return {
    salt: decodeBase64Buffer(envelope.salt, 'salt', SALT_BYTES),
    iv: decodeBase64Buffer(envelope.iv, 'iv', IV_BYTES),
    tag: decodeBase64Buffer(envelope.tag, 'tag', AUTH_TAG_BYTES),
    ciphertext: decodeBase64Buffer(envelope.ciphertext, 'ciphertext'),
  };
}

/** @param {unknown} wrapped @param {string} kind @param {{ keyId?: string }} context */
function assertWrapEnvelope(wrapped, kind, context) {
  if (!isPlainObject(wrapped) || wrapped.version !== VAULT_SCHEMA_VERSION || wrapped.kind !== kind) {
    throw createCloudError('E2EE_INVALID_ENVELOPE', `Invalid ${kind} vault key envelope`);
  }
  const keyId = normalizeNonEmptyId(context?.keyId || wrapped.keyId, 'keyId', 128);
  if (wrapped.keyId !== keyId) {
    throw createCloudError('E2EE_AAD_MISMATCH', `${kind} envelope keyId mismatch`);
  }
  return { rec: wrapped, keyId, box: decodeAeadBox(wrapped) };
}

/** @param {Record<string, any>} meta @param {Buffer} salt @param {{ iv: Buffer, tag: Buffer, ciphertext: Buffer }} box */
function encodeAeadEnvelope(meta, salt, box) {
  return {
    version: VAULT_SCHEMA_VERSION,
    ...meta,
    salt: salt.toString('base64'),
    iv: box.iv.toString('base64'),
    tag: box.tag.toString('base64'),
    ciphertext: box.ciphertext.toString('base64'),
  };
}

/**
 * Generate a 256-bit Recovery Key encoded with a 2-byte SHA-256 checksum (`WRK1-...`).
 * @returns {{ recoveryKey: string, rawKey: Buffer }}
 */
function generateRecoveryKey() {
  const rawKey = crypto.randomBytes(VAULT_KEY_BYTES);
  const checksum = crypto.createHash('sha256').update(rawKey).digest().subarray(0, 2);
  const groups = Buffer.concat([rawKey, checksum]).toString('hex').toUpperCase().match(/.{1,8}/g) || [];
  return { recoveryKey: `${RECOVERY_KEY_PREFIX}-${groups.join('-')}`, rawKey };
}

/**
 * Parse and checksum-verify a `WRK1-...` Recovery Key back into its 32-byte Buffer.
 * @param {unknown} recoveryKey
 * @returns {Buffer}
 */
function parseRecoveryKey(recoveryKey) {
  if (typeof recoveryKey !== 'string' || !recoveryKey.trim()) {
    throw createCloudError('VALIDATION_ERROR', 'Recovery Key must be a non-empty string');
  }
  const compact = recoveryKey.trim().toUpperCase().replace(/[\s-]+/g, '');
  if (!compact.startsWith(RECOVERY_KEY_PREFIX)) {
    throw createCloudError('VALIDATION_ERROR', 'Recovery Key has unsupported prefix');
  }
  const hex = compact.slice(RECOVERY_KEY_PREFIX.length);
  if (!/^[0-9A-F]{68}$/.test(hex)) {
    throw createCloudError('VALIDATION_ERROR', 'Recovery Key format or length is invalid');
  }
  const full = Buffer.from(hex, 'hex');
  const rawKey = full.subarray(0, VAULT_KEY_BYTES);
  const expectedChecksum = crypto.createHash('sha256').update(rawKey).digest().subarray(0, 2);
  if (!crypto.timingSafeEqual(full.subarray(VAULT_KEY_BYTES, VAULT_KEY_BYTES + 2), expectedChecksum)) {
    throw createCloudError('VALIDATION_ERROR', 'Recovery Key checksum verification failed');
  }
  return Buffer.from(rawKey);
}

/**
 * Encrypt an arbitrary JSON-serializable record with the Vault Key using
 * HKDF-SHA256 + AES-256-GCM bound to `[serverOrigin, userId, domain, recordId, keyId]`.
 * @param {Buffer} vaultKey
 * @param {unknown} payload
 * @param {{ serverOrigin: string, userId: string, domain: string, recordId: string, keyId: string }} context
 */
function encryptVaultRecord(vaultKey, payload, context) {
  assertVaultKey(vaultKey);
  const aad = buildVaultAad(context);
  const salt = crypto.randomBytes(SALT_BYTES);
  const recordKey = hkdfSha256(vaultKey, salt, `wisle-e2ee-vault-v1:record:${context.domain}:${context.keyId}`);
  const plainBuf = Buffer.from(JSON.stringify(payload), 'utf8');
  try {
    return encodeAeadEnvelope({
      alg: 'AES-256-GCM', kdf: 'HKDF-SHA256',
      keyId: context.keyId, domain: context.domain, recordId: context.recordId,
    }, salt, aes256GcmEncrypt(recordKey, plainBuf, aad));
  } finally {
    zeroize(recordKey);
    zeroize(plainBuf);
  }
}

/**
 * Decrypt and AAD-verify an E2EE vault record envelope.
 * @param {Buffer} vaultKey
 * @param {unknown} envelope
 * @param {{ serverOrigin: string, userId: string, domain: string, recordId: string, keyId: string }} context
 * @returns {any}
 */
function decryptVaultRecord(vaultKey, envelope, context) {
  assertVaultKey(vaultKey);
  if (!isPlainObject(envelope) || envelope.version !== VAULT_SCHEMA_VERSION || envelope.alg !== 'AES-256-GCM') {
    throw createCloudError('E2EE_INVALID_ENVELOPE', 'Unsupported or malformed E2EE record envelope');
  }
  if (envelope.keyId !== context.keyId || envelope.domain !== context.domain || envelope.recordId !== context.recordId) {
    throw createCloudError('E2EE_AAD_MISMATCH', 'Envelope metadata does not match expected vault context');
  }
  const aad = buildVaultAad(context);
  const box = decodeAeadBox(envelope);
  const recordKey = hkdfSha256(vaultKey, box.salt, `wisle-e2ee-vault-v1:record:${context.domain}:${context.keyId}`);
  let plainBuf = null;
  try {
    plainBuf = aes256GcmDecrypt(recordKey, box, aad);
    return JSON.parse(plainBuf.toString('utf8'));
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'E2EE_DECRYPT_FAILED') throw error;
    throw createCloudError('E2EE_DECRYPT_FAILED', 'Decrypted vault payload is not valid JSON');
  } finally {
    zeroize(recordKey);
    zeroize(plainBuf);
  }
}

/**
 * Wrap the 256-bit Vault Key using a user passphrase via `scrypt` + `HKDF-SHA256` + `AES-256-GCM`.
 * @param {Buffer} vaultKey
 * @param {string} passphrase
 * @param {{ serverOrigin: string, userId: string, keyId: string, scryptParams?: { N?: number, r?: number, p?: number } }} context
 */
function wrapVaultKeyWithPassphrase(vaultKey, passphrase, context) {
  assertVaultKey(vaultKey);
  if (typeof passphrase !== 'string' || passphrase.length < 8) {
    throw createCloudError('VALIDATION_ERROR', 'Vault passphrase must be at least 8 characters');
  }
  const scrypt = normalizeScryptParams(context?.scryptParams);
  const aad = buildVaultAad({ serverOrigin: context.serverOrigin, userId: context.userId, domain: 'vault-key', recordId: 'passphrase', keyId: context.keyId });
  const salt = crypto.randomBytes(SALT_BYTES);
  const master = crypto.scryptSync(passphrase, salt, VAULT_KEY_BYTES, scrypt);
  const wrapKey = hkdfSha256(master, salt, `wisle-e2ee-vault-v1:passphrase-wrap:${context.keyId}`);
  try {
    return encodeAeadEnvelope({
      kind: 'passphrase', alg: 'AES-256-GCM', kdf: 'scrypt-hkdf-sha256',
      scrypt: { N: scrypt.N, r: scrypt.r, p: scrypt.p }, keyId: context.keyId,
    }, salt, aes256GcmEncrypt(wrapKey, vaultKey, aad));
  } finally {
    zeroize(master);
    zeroize(wrapKey);
  }
}

/**
 * Unwrap the 256-bit Vault Key using a user passphrase.
 * @param {unknown} wrapped
 * @param {string} passphrase
 * @param {{ serverOrigin: string, userId: string, keyId?: string }} context
 * @returns {{ keyId: string, vaultKey: Buffer }}
 */
function unwrapVaultKeyWithPassphrase(wrapped, passphrase, context) {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw createCloudError('VALIDATION_ERROR', 'Passphrase is required to unlock E2EE vault');
  }
  const { rec, keyId, box } = assertWrapEnvelope(wrapped, 'passphrase', context);
  const scrypt = normalizeScryptParams(rec.scrypt);
  const aad = buildVaultAad({ serverOrigin: context.serverOrigin, userId: context.userId, domain: 'vault-key', recordId: 'passphrase', keyId });
  const master = crypto.scryptSync(passphrase, box.salt, VAULT_KEY_BYTES, scrypt);
  const wrapKey = hkdfSha256(master, box.salt, `wisle-e2ee-vault-v1:passphrase-wrap:${keyId}`);
  try {
    return { keyId, vaultKey: assertVaultKey(aes256GcmDecrypt(wrapKey, box, aad)) };
  } finally {
    zeroize(master);
    zeroize(wrapKey);
  }
}

/**
 * Wrap the Vault Key with a `WRK1-...` Recovery Key via HKDF-SHA256 + AES-256-GCM.
 * @param {Buffer} vaultKey
 * @param {string} recoveryKey
 * @param {{ serverOrigin: string, userId: string, keyId: string }} context
 */
function wrapVaultKeyWithRecoveryKey(vaultKey, recoveryKey, context) {
  assertVaultKey(vaultKey);
  const rkBytes = parseRecoveryKey(recoveryKey);
  const salt = crypto.randomBytes(SALT_BYTES);
  const wrapKey = hkdfSha256(rkBytes, salt, `wisle-e2ee-vault-v1:recovery-wrap:${context.keyId}`);
  const aad = buildVaultAad({ serverOrigin: context.serverOrigin, userId: context.userId, domain: 'vault-key', recordId: 'recovery', keyId: context.keyId });
  try {
    return encodeAeadEnvelope({ kind: 'recovery', alg: 'AES-256-GCM', kdf: 'HKDF-SHA256', keyId: context.keyId }, salt, aes256GcmEncrypt(wrapKey, vaultKey, aad));
  } finally {
    zeroize(rkBytes);
    zeroize(wrapKey);
  }
}

/**
 * Unwrap the Vault Key from a Recovery Key envelope.
 * @param {unknown} wrapped
 * @param {string} recoveryKey
 * @param {{ serverOrigin: string, userId: string, keyId?: string }} context
 * @returns {{ keyId: string, vaultKey: Buffer }}
 */
function unwrapVaultKeyWithRecoveryKey(wrapped, recoveryKey, context) {
  const { keyId, box } = assertWrapEnvelope(wrapped, 'recovery', context);
  const rkBytes = parseRecoveryKey(recoveryKey);
  const wrapKey = hkdfSha256(rkBytes, box.salt, `wisle-e2ee-vault-v1:recovery-wrap:${keyId}`);
  const aad = buildVaultAad({ serverOrigin: context.serverOrigin, userId: context.userId, domain: 'vault-key', recordId: 'recovery', keyId });
  try {
    return { keyId, vaultKey: assertVaultKey(aes256GcmDecrypt(wrapKey, box, aad)) };
  } finally {
    zeroize(rkBytes);
    zeroize(wrapKey);
  }
}

/** Generate an X25519 ECDH keypair for device-to-device Vault Key handoff. */
function generateDeviceHandoffKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const pubDer = /** @type {Buffer} */ (publicKey.export({ type: 'spki', format: 'der' }));
  const privDer = /** @type {Buffer} */ (privateKey.export({ type: 'pkcs8', format: 'der' }));
  return { publicKeySpkiBase64: pubDer.toString('base64'), privateKeyPkcs8Base64: privDer.toString('base64'), publicKeyFingerprint: spkiFingerprint(pubDer) };
}

/** @param {Buffer} der @param {'public' | 'private'} kind */
function importX25519Key(der, kind) {
  try {
    const keyObj = kind === 'public'
      ? crypto.createPublicKey({ key: der, format: 'der', type: 'spki' })
      : crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    if (keyObj.asymmetricKeyType !== 'x25519') {
      throw createCloudError('VALIDATION_ERROR', `Device handoff ${kind} key must be X25519`);
    }
    return keyObj;
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'VALIDATION_ERROR') throw error;
    throw createCloudError('VALIDATION_ERROR', `Invalid X25519 device handoff ${kind} key`);
  }
}

/**
 * Wrap the Vault Key for a target device using ephemeral X25519 ECDH + HKDF-SHA256 + AES-256-GCM.
 * @param {Buffer} vaultKey
 * @param {string} recipientPublicKeySpkiBase64
 * @param {{ serverOrigin: string, userId: string, keyId: string }} context
 */
function wrapVaultKeyForDevice(vaultKey, recipientPublicKeySpkiBase64, context) {
  assertVaultKey(vaultKey);
  const recipientSpki = decodeBase64Buffer(recipientPublicKeySpkiBase64, 'recipientPublicKeySpkiBase64');
  const recipientPub = importX25519Key(recipientSpki, 'public');
  const ephemeral = crypto.generateKeyPairSync('x25519');
  const ephPubDer = /** @type {Buffer} */ (ephemeral.publicKey.export({ type: 'spki', format: 'der' }));
  const sharedSecret = crypto.diffieHellman({ privateKey: ephemeral.privateKey, publicKey: recipientPub });
  const salt = crypto.randomBytes(SALT_BYTES);
  const wrapKey = hkdfSha256(sharedSecret, salt, `wisle-e2ee-vault-v1:ecdh-handoff:${context.keyId}`);
  const aad = buildVaultAad({
    serverOrigin: context.serverOrigin, userId: context.userId, domain: 'vault-key',
    recordId: 'device-handoff', keyId: context.keyId, extra: [spkiFingerprint(ephPubDer), spkiFingerprint(recipientSpki)],
  });
  try {
    return encodeAeadEnvelope({
      kind: 'device-handoff', alg: 'X25519-HKDF-AES-256-GCM',
      keyId: context.keyId, ephemeralPublicKey: ephPubDer.toString('base64'),
    }, salt, aes256GcmEncrypt(wrapKey, vaultKey, aad));
  } finally {
    zeroize(sharedSecret);
    zeroize(wrapKey);
  }
}

/**
 * Unwrap a Vault Key handed off from another device via X25519 ECDH.
 * @param {unknown} envelope
 * @param {string} recipientPrivateKeyPkcs8Base64
 * @param {{ serverOrigin: string, userId: string, keyId?: string }} context
 * @returns {{ keyId: string, vaultKey: Buffer }}
 */
function unwrapVaultKeyFromDevice(envelope, recipientPrivateKeyPkcs8Base64, context) {
  const { rec, keyId, box } = assertWrapEnvelope(envelope, 'device-handoff', context);
  const privDer = decodeBase64Buffer(recipientPrivateKeyPkcs8Base64, 'recipientPrivateKeyPkcs8Base64');
  const ephPubDer = decodeBase64Buffer(rec.ephemeralPublicKey, 'ephemeralPublicKey');
  const recipientPriv = importX25519Key(privDer, 'private');
  const ephPub = importX25519Key(ephPubDer, 'public');
  const recipientPubDer = /** @type {Buffer} */ (crypto.createPublicKey(recipientPriv).export({ type: 'spki', format: 'der' }));
  const sharedSecret = crypto.diffieHellman({ privateKey: recipientPriv, publicKey: ephPub });
  const wrapKey = hkdfSha256(sharedSecret, box.salt, `wisle-e2ee-vault-v1:ecdh-handoff:${keyId}`);
  const aad = buildVaultAad({
    serverOrigin: context.serverOrigin, userId: context.userId, domain: 'vault-key',
    recordId: 'device-handoff', keyId, extra: [spkiFingerprint(ephPubDer), spkiFingerprint(recipientPubDer)],
  });
  try {
    return { keyId, vaultKey: assertVaultKey(aes256GcmDecrypt(wrapKey, box, aad)) };
  } finally {
    zeroize(privDer);
    zeroize(sharedSecret);
    zeroize(wrapKey);
  }
}

/**
 * Create the stateful Mode B E2EE Vault manager bound to a Wisle Cloud session.
 * Seals the derived Vault Key into `dpapi-safeStorage-v1` when OS keychain is available,
 * degrades strictly to RAM-only when unavailable, and wipes immediately on sign-out,
 * `tombstone`/`foreign`/`stopped`, or account/origin switch.
 *
 * @param {{
 *   userDataDir: string,
 *   safeStorage?: import('./crypto-envelope').SafeStorageLike | null,
 *   getSession: () => { serverOrigin: string, userId: string } | null,
 *   scryptParams?: { N?: number, r?: number, p?: number },
 *   now?: () => number,
 * }} options
 */
function createE2eeVault(options) {
  if (!options || typeof options.userDataDir !== 'string' || !options.userDataDir.trim()) {
    throw createCloudError('VALIDATION_ERROR', 'createE2eeVault requires userDataDir');
  }
  if (typeof options.getSession !== 'function') {
    throw createCloudError('VALIDATION_ERROR', 'createE2eeVault requires getSession');
  }
  const sealFilePath = path.join(path.resolve(options.userDataDir.trim()), VAULT_SEAL_FILENAME);
  const safeStorage = resolveSafeStorage(options.safeStorage);
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const scryptParams = options.scryptParams ? normalizeScryptParams(options.scryptParams) : undefined;

  /** @type {{ scopeKey: string, serverOrigin: string, userId: string, keyId: string, vaultKey: Buffer, unlockedAtMs: number, persistedInKeychain: boolean } | null} */
  let unlocked = null;
  /** @type {Record<string, any> | null} */
  let activePassphraseWrap = null;

  /** @returns {{ serverOrigin: string, userId: string, scopeKey: string } | null} */
  function readSessionScope() {
    const raw = options.getSession();
    if (!raw || typeof raw.serverOrigin !== 'string' || typeof raw.userId !== 'string' || !raw.serverOrigin.trim() || !raw.userId.trim()) return null;
    const serverOrigin = normalizeServerOrigin(raw.serverOrigin);
    const userId = normalizeNonEmptyId(raw.userId, 'userId', 256);
    return { serverOrigin, userId, scopeKey: JSON.stringify([serverOrigin, userId]) };
  }

  function requireSessionScope() {
    const scope = readSessionScope();
    if (!scope) throw createCloudError('CLOUD_NOT_SIGNED_IN', 'Signed-in Wisle Cloud session is required for E2EE vault');
    return scope;
  }

  /** Immediately zeroize in-memory Vault Key and erase any `safeStorage` seal file. */
  function wipe() {
    if (unlocked) {
      zeroize(unlocked.vaultKey);
      unlocked = null;
    }
    activePassphraseWrap = null;
    safeRemoveSync(sealFilePath);
  }

  /** Ensure active in-memory key belongs to the current `[serverOrigin, userId]` scope. */
  function reconcileSession() {
    const scope = readSessionScope();
    if (!scope || (unlocked && unlocked.scopeKey !== scope.scopeKey)) wipe();
  }

  /** @param {{ serverOrigin: string, userId: string, scopeKey: string }} scope @param {string} keyId @param {Buffer} vaultKey */
  function activateUnlockedKey(scope, keyId, vaultKey) {
    if (unlocked) zeroize(unlocked.vaultKey);
    const keyCopy = Buffer.from(assertVaultKey(vaultKey));
    let persistedInKeychain = false;
    if (canUseSafeStorage(safeStorage)) {
      try {
        assertRegularWriteTarget(sealFilePath);
        const envelope = encryptPayload(safeStorage, {
          version: VAULT_SCHEMA_VERSION, scopeKey: scope.scopeKey, serverOrigin: scope.serverOrigin,
          userId: scope.userId, keyId, vaultKeyBase64: keyCopy.toString('base64'), sealedAtMs: now(),
        }, DEFAULT_ENVELOPE_SCHEME);
        atomicWriteFileSync(sealFilePath, JSON.stringify(envelope), { encoding: 'utf8', mode: 0o600 });
        persistedInKeychain = true;
      } catch {
        // Strict RAM-only degradation if keychain seal fails; never write plaintext to disk.
        safeRemoveSync(sealFilePath);
      }
    } else {
      safeRemoveSync(sealFilePath);
    }
    unlocked = { scopeKey: scope.scopeKey, serverOrigin: scope.serverOrigin, userId: scope.userId, keyId, vaultKey: keyCopy, unlockedAtMs: now(), persistedInKeychain };
  }

  /** Restore Vault Key silently from local `dpapi-safeStorage-v1` seal on restart. */
  function tryRestoreFromKeychain() {
    const scope = readSessionScope();
    if (!scope) { wipe(); return false; }
    if (unlocked && unlocked.scopeKey === scope.scopeKey) return true;
    if (unlocked) wipe();
    if (!canUseSafeStorage(safeStorage)) return false;
    const readRes = readFileNoFollowSync(sealFilePath);
    if (readRes.status !== 'ok') return false;
    let parsedEnvelope;
    try { parsedEnvelope = JSON.parse(readRes.text); } catch { safeRemoveSync(sealFilePath); return false; }
    const dec = decryptEnvelope(safeStorage, parsedEnvelope, DEFAULT_ENVELOPE_SCHEME);
    if (!dec.ok || !isPlainObject(dec.data)) {
      if (dec.reason !== 'keychain-unavailable') safeRemoveSync(sealFilePath);
      return false;
    }
    const rec = dec.data;
    if (rec.scopeKey !== scope.scopeKey || rec.serverOrigin !== scope.serverOrigin || rec.userId !== scope.userId) {
      safeRemoveSync(sealFilePath);
      return false;
    }
    try {
      const keyId = normalizeNonEmptyId(rec.keyId, 'keyId', 128);
      const vaultKey = decodeBase64Buffer(rec.vaultKeyBase64, 'vaultKeyBase64', VAULT_KEY_BYTES);
      unlocked = { scopeKey: scope.scopeKey, serverOrigin: scope.serverOrigin, userId: scope.userId, keyId, vaultKey, unlockedAtMs: now(), persistedInKeychain: true };
      return true;
    } catch {
      safeRemoveSync(sealFilePath);
      return false;
    }
  }

  function requireUnlocked() {
    const scope = requireSessionScope();
    if (unlocked && unlocked.scopeKey !== scope.scopeKey) wipe();
    if (!unlocked) throw createCloudError('E2EE_VAULT_LOCKED', 'E2EE Vault is locked; unlock with passphrase, Recovery Key, or device handoff');
    return unlocked;
  }

  function getStatus() {
    reconcileSession();
    return {
      unlocked: Boolean(unlocked),
      keyId: unlocked ? unlocked.keyId : null,
      persistedInKeychain: unlocked ? unlocked.persistedInKeychain : false,
      keychainAvailable: canUseSafeStorage(safeStorage),
      mode: 'e2ee-vault-v1',
      webAuthnPrfReserved: true,
    };
  }

  /** @param {{ passphrase: string, keyId?: string }} params */
  function initializeWithPassphrase(params) {
    const scope = requireSessionScope();
    const keyId = normalizeNonEmptyId(params?.keyId || `vk_${crypto.randomBytes(8).toString('hex')}`, 'keyId', 128);
    const vaultKey = crypto.randomBytes(VAULT_KEY_BYTES);
    const { recoveryKey, rawKey } = generateRecoveryKey();
    try {
      const passphraseWrap = wrapVaultKeyWithPassphrase(vaultKey, params?.passphrase, { ...scope, keyId, scryptParams });
      const recoveryWrap = wrapVaultKeyWithRecoveryKey(vaultKey, recoveryKey, { ...scope, keyId });
      activateUnlockedKey(scope, keyId, vaultKey);
      activePassphraseWrap = passphraseWrap;
      return { keyId, recoveryKey, passphraseWrap, recoveryWrap, status: getStatus() };
    } finally {
      zeroize(vaultKey);
      zeroize(rawKey);
    }
  }

  /** @param {unknown} passphraseWrap @param {string} passphrase */
  function unlockWithPassphrase(passphraseWrap, passphrase) {
    const scope = requireSessionScope();
    const { keyId, vaultKey } = unwrapVaultKeyWithPassphrase(passphraseWrap, passphrase, scope);
    try {
      activateUnlockedKey(scope, keyId, vaultKey);
      activePassphraseWrap = isPlainObject(passphraseWrap) ? { ...passphraseWrap } : null;
      return getStatus();
    } finally {
      zeroize(vaultKey);
    }
  }

  /** @param {{ serverOrigin: string, userId: string, scopeKey: string }} scope @param {unknown} currentCredential */
  function resolveActiveKeyForRotation(scope, currentCredential) {
    if (typeof currentCredential === 'string') {
      if (!currentCredential) throw createCloudError('VALIDATION_ERROR', 'Current passphrase is required to rotate vault passphrase');
      const active = requireUnlocked();
      if (!activePassphraseWrap) {
        throw createCloudError('VALIDATION_ERROR', 'Current passphraseWrap or recoveryWrap is required to verify credential');
      }
      const unwrapped = unwrapVaultKeyWithPassphrase(activePassphraseWrap, currentCredential, { ...scope, keyId: active.keyId });
      try {
        if (!crypto.timingSafeEqual(unwrapped.vaultKey, active.vaultKey)) {
          throw createCloudError('E2EE_DECRYPT_FAILED', 'Current credential does not match active Vault Key');
        }
        return active;
      } finally {
        zeroize(unwrapped.vaultKey);
      }
    }
    if (!isPlainObject(currentCredential)) {
      throw createCloudError('VALIDATION_ERROR', 'currentCredential must be a passphrase or wrapped credential object');
    }
    const unwrapped = currentCredential.passphraseWrap !== undefined
      ? unwrapVaultKeyWithPassphrase(currentCredential.passphraseWrap, String(currentCredential.passphrase ?? ''), scope)
      : (currentCredential.recoveryWrap !== undefined
        ? unwrapVaultKeyWithRecoveryKey(currentCredential.recoveryWrap, String(currentCredential.recoveryKey ?? ''), scope)
        : null);
    if (!unwrapped) {
      throw createCloudError('VALIDATION_ERROR', 'currentCredential requires passphraseWrap/passphrase or recoveryWrap/recoveryKey');
    }
    try {
      reconcileSession();
      if (unlocked) {
        if (unlocked.keyId !== unwrapped.keyId || !crypto.timingSafeEqual(unwrapped.vaultKey, unlocked.vaultKey)) {
          throw createCloudError('E2EE_DECRYPT_FAILED', 'Current credential does not match active Vault Key');
        }
        return unlocked;
      }
      activateUnlockedKey(scope, unwrapped.keyId, unwrapped.vaultKey);
      return requireUnlocked();
    } finally {
      zeroize(unwrapped.vaultKey);
    }
  }

  /**
   * Re-wrap the Vault Key with a new passphrase while preserving `keyId` and keeping existing records decryptable.
   * Supports `rotatePassphrase(currentCredential, newPassphrase)` and unlocked 1-arg `rotatePassphrase(newPassphrase)`.
   * @param {string | { passphraseWrap?: unknown, passphrase?: string, recoveryWrap?: unknown, recoveryKey?: string }} currentCredential
   * @param {string} [newPassphrase]
   */
  function rotatePassphrase(currentCredential, newPassphrase) {
    const scope = requireSessionScope();
    const isSingleArgNewPass = newPassphrase === undefined && typeof currentCredential === 'string';
    const nextPass = isSingleArgNewPass ? currentCredential : newPassphrase;
    if (typeof nextPass !== 'string' || nextPass.length < 8) {
      throw createCloudError('VALIDATION_ERROR', 'Vault passphrase must be at least 8 characters');
    }
    const active = isSingleArgNewPass
      ? requireUnlocked()
      : resolveActiveKeyForRotation(scope, currentCredential);
    const passphraseWrap = wrapVaultKeyWithPassphrase(active.vaultKey, nextPass, { ...scope, keyId: active.keyId, scryptParams });
    activePassphraseWrap = passphraseWrap;
    return { keyId: active.keyId, passphraseWrap, status: getStatus() };
  }

  /** @param {unknown} recoveryWrap @param {string} recoveryKey */
  function unlockWithRecoveryKey(recoveryWrap, recoveryKey) {
    const scope = requireSessionScope();
    const { keyId, vaultKey } = unwrapVaultKeyWithRecoveryKey(recoveryWrap, recoveryKey, scope);
    try { activateUnlockedKey(scope, keyId, vaultKey); return getStatus(); } finally { zeroize(vaultKey); }
  }

  /** @param {string} recipientPublicKeySpkiBase64 */
  function exportForDevice(recipientPublicKeySpkiBase64) {
    const active = requireUnlocked();
    return wrapVaultKeyForDevice(active.vaultKey, recipientPublicKeySpkiBase64, active);
  }

  /** @param {unknown} handoffEnvelope @param {string} recipientPrivateKeyPkcs8Base64 */
  function unlockFromDeviceHandoff(handoffEnvelope, recipientPrivateKeyPkcs8Base64) {
    const scope = requireSessionScope();
    const { keyId, vaultKey } = unwrapVaultKeyFromDevice(handoffEnvelope, recipientPrivateKeyPkcs8Base64, scope);
    try { activateUnlockedKey(scope, keyId, vaultKey); return getStatus(); } finally { zeroize(vaultKey); }
  }

  /** @param {string} domain @param {string} recordId @param {unknown} payload */
  function encryptRecord(domain, recordId, payload) {
    const active = requireUnlocked();
    return encryptVaultRecord(active.vaultKey, payload, { ...active, domain, recordId });
  }

  /** @param {string} domain @param {string} recordId @param {unknown} envelope */
  function decryptRecord(domain, recordId, envelope) {
    const active = requireUnlocked();
    return decryptVaultRecord(active.vaultKey, envelope, { ...active, domain, recordId });
  }

  return {
    getStatus, initializeWithPassphrase, unlockWithPassphrase, unlockWithRecoveryKey,
    rotatePassphrase, exportForDevice, unlockFromDeviceHandoff, tryRestoreFromKeychain,
    encryptRecord, decryptRecord, reconcileSession, wipe,
  };
}

module.exports = {
  DEFAULT_SCRYPT_PARAMS,
  VAULT_SEAL_FILENAME,
  buildVaultAad,
  generateRecoveryKey,
  parseRecoveryKey,
  encryptVaultRecord,
  decryptVaultRecord,
  wrapVaultKeyWithPassphrase,
  unwrapVaultKeyWithPassphrase,
  wrapVaultKeyWithRecoveryKey,
  unwrapVaultKeyWithRecoveryKey,
  generateDeviceHandoffKeyPair,
  wrapVaultKeyForDevice,
  unwrapVaultKeyFromDevice,
  createE2eeVault,
};
