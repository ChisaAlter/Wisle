'use strict';

/**
 * macOS-only startup migration for legacy Electron `safeStorage` secrets.
 *
 * When Wisle upgraded from legacy product names (`Deepseek-Harness-Desktop`,
 * `Whale Isle`, `WhaleIsle`), `userData` remained pinned to the legacy folder
 * while `app.setName('Wisle')` changed Chromium's macOS Keychain service name
 * to `"Wisle Safe Storage"`. This module detects encrypted stores that fail
 * decryption under the current `safeStorage` key, retrieves the legacy OSCrypt
 * password from macOS Keychain, decrypts Chromium `v10` payloads strictly in
 * memory, and atomically re-encrypts them under the current `safeStorage` key.
 *
 * Security invariants:
 * - Runs ONLY on macOS (`process.platform === 'darwin'`) and ONLY when at least
 *   one encrypted store fails decryption under the current `safeStorage` key.
 * - Never writes decrypted credentials, cloud tokens, or trust seals to disk
 *   in plaintext.
 * - Preserves strict 3-step atomic write ordering for `device-trust.json` and
 *   `device-trust.json.seal`, and refuses to re-seal tampered trust files.
 * - Records a non-sensitive completion marker in `userData` only after every
 *   undecryptable store is migrated so subsequent launches skip legacy lookups.
 */

const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { PRODUCT_NAME, LEGACY_PRODUCT_NAMES } = require('../shared/product-identity');
const { atomicWriteFileSync, renameWithRetrySync, safeRemoveSync } = require('../shared/fs-safe');
const { constantTimeEqual } = require('../shared/secret');
const {
  DEFAULT_ENVELOPE_SCHEME,
  assertRegularWriteTarget,
  canUseSafeStorage,
  decryptEnvelope,
  encryptPayload,
  isPlainObject,
  readFileNoFollowSync,
  sha256Base64Url,
} = require('./cloud/crypto-envelope');

const MIGRATION_MARKER_FILENAME = 'macos-keychain-migration.json';
const MIGRATION_MARKER_VERSION = 1;
const CREDENTIALS_FILENAME = 'credentials.json';
const CREDENTIALS_ENVELOPE_VERSION = 'safeStorage-v1';
const SESSION_FILENAME = 'cloud-session.json';
const DEVICES_FILENAME = 'cloud-devices.json';
const TRUST_FILENAME = 'device-trust.json';
const TRUST_SEAL_FILENAME = 'device-trust.json.seal';
const TRUST_NEXT_FILENAME = 'device-trust.json.next';
const TRUST_MODES = new Set(['enforce', 'observe', 'off']);

// Chromium macOS OSCrypt v10 parameters (components/os_crypt/sync/os_crypt_mac.mm).
const V10_PREFIX = Buffer.from('v10', 'utf8');
const OSCRYPT_SALT = Buffer.from('saltysalt', 'utf8');
const OSCRYPT_MAC_ITERATIONS = 1003;
const OSCRYPT_KEY_LENGTH = 16;
const OSCRYPT_IV = Buffer.alloc(16, 0x20);
const KEYCHAIN_TIMEOUT_MS = 60_000;

/**
 * @typedef {import('./cloud/crypto-envelope').SafeStorageLike} SafeStorageLike
 */

/**
 * @typedef {{ status: 'ok', password: string } | { status: 'not-found' | 'denied' | 'error', error?: string }} KeychainLookupResult
 */

/**
 * @typedef {object} MigrationResult
 * @property {'not-applicable' | 'keychain-unavailable' | 'already-migrated' | 'not-needed' | 'migrated' | 'partial' | 'denied' | 'failed'} status
 * @property {string[]} migratedFiles
 * @property {string[]} failedFiles
 * @property {string[]} deniedServices
 * @property {boolean} credentialsMigrationFailed
 * @property {boolean} trustSealMigrationFailed
 */

/**
 * Check whether a raw ciphertext buffer carries Chromium's `v10` prefix.
 * @param {Buffer} cipherBuf
 * @returns {boolean}
 */
function hasV10Prefix(cipherBuf) {
  return Buffer.isBuffer(cipherBuf)
    && cipherBuf.length > V10_PREFIX.length
    && cipherBuf.subarray(0, V10_PREFIX.length).equals(V10_PREFIX);
}

/**
 * Decrypt a Chromium macOS `v10` OSCrypt ciphertext strictly in memory.
 * @param {Buffer} cipherBuf
 * @param {string} password
 * @returns {string}
 */
function decryptLegacyMacosV10(cipherBuf, password) {
  if (!hasV10Prefix(cipherBuf)) {
    throw new Error('Ciphertext does not carry macOS OSCrypt v10 prefix');
  }
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('Legacy Keychain password must be a non-empty string');
  }
  const key = crypto.pbkdf2Sync(
    Buffer.from(password, 'utf8'),
    OSCRYPT_SALT,
    OSCRYPT_MAC_ITERATIONS,
    OSCRYPT_KEY_LENGTH,
    'sha1',
  );
  try {
    const decipher = crypto.createDecipheriv('aes-128-cbc', key, OSCRYPT_IV);
    decipher.setAutoPadding(true);
    const decrypted = Buffer.concat([
      decipher.update(cipherBuf.subarray(V10_PREFIX.length)),
      decipher.final(),
    ]);
    return decrypted.toString('utf8');
  } finally {
    key.fill(0);
  }
}

/**
 * Classify a macOS `security find-generic-password` failure into `not-found`,
 * `denied` (user clicked Deny / interaction disallowed), or `error`.
 * @param {unknown} error
 * @returns {KeychainLookupResult}
 */
function classifySecurityError(error) {
  const errObj = /** @type {{ status?: number, stderr?: string | Buffer, message?: string }} */ (error || {});
  const status = typeof errObj.status === 'number' ? errObj.status : -1;
  const stderr = Buffer.isBuffer(errObj.stderr)
    ? errObj.stderr.toString('utf8')
    : String(errObj.stderr || errObj.message || '');
  const lower = stderr.toLowerCase();
  if (status === 44 || lower.includes('could not be found')) {
    return { status: 'not-found' };
  }
  if (
    status === 128
    || status === 36
    || lower.includes('user canceled')
    || lower.includes('user interaction is not allowed')
    || lower.includes('errsecusercanceled')
    || lower.includes('errsecauthfailed')
    || lower.includes('denied')
  ) {
    return { status: 'denied', error: stderr.trim() || 'Keychain access denied' };
  }
  return { status: 'error', error: stderr.trim() || 'Keychain lookup failed' };
}

/**
 * Default macOS Keychain password reader using `/usr/bin/security`.
 * Tries service + account first (Chromium's exact entry shape), falling back to
 * service-only lookup only when the account-qualified query returns not-found.
 * @param {string} serviceName
 * @param {string} accountName
 * @returns {KeychainLookupResult}
 */
function readMacosKeychainPassword(serviceName, accountName) {
  const attempts = [
    ['find-generic-password', '-w', '-s', serviceName, '-a', accountName],
    ['find-generic-password', '-w', '-s', serviceName],
  ];
  /** @type {KeychainLookupResult} */
  let lastResult = { status: 'not-found' };
  for (const args of attempts) {
    try {
      const stdout = execFileSync('security', args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: KEYCHAIN_TIMEOUT_MS,
      });
      const password = String(stdout).replace(/\r?\n$/, '');
      if (password.length > 0) {
        return { status: 'ok', password };
      }
      lastResult = { status: 'not-found' };
    } catch (error) {
      lastResult = classifySecurityError(error);
      if (lastResult.status !== 'not-found') {
        return lastResult;
      }
    }
  }
  return lastResult;
}

/**
 * Read and validate the completion marker in `userData`.
 * @param {string} markerPath
 * @returns {boolean}
 */
function isMigrationCompleted(markerPath) {
  const read = readFileNoFollowSync(markerPath);
  if (read.status !== 'ok') return false;
  try {
    const parsed = JSON.parse(read.text);
    return isPlainObject(parsed)
      && parsed.version === MIGRATION_MARKER_VERSION
      && parsed.targetService === `${PRODUCT_NAME} Safe Storage`;
  } catch {
    return false;
  }
}

/**
 * Write the non-sensitive completion marker atomically.
 * @param {string} markerPath
 * @param {string[]} migratedFiles
 * @param {() => number} now
 */
function writeMigrationMarker(markerPath, migratedFiles, now) {
  assertRegularWriteTarget(markerPath);
  const doc = {
    version: MIGRATION_MARKER_VERSION,
    targetService: `${PRODUCT_NAME} Safe Storage`,
    migratedAt: new Date(now()).toISOString(),
    migratedFiles,
  };
  atomicWriteFileSync(markerPath, `${JSON.stringify(doc, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
}

/**
 * Decode a base64 payload field into a Buffer if it carries the `v10` prefix.
 * @param {unknown} payload
 * @returns {Buffer | null}
 */
function decodeV10Payload(payload) {
  if (typeof payload !== 'string' || payload.length === 0) return null;
  const buf = Buffer.from(payload, 'base64');
  return hasV10Prefix(buf) ? buf : null;
}

/**
 * Parse a JSON file safely without following symlinks.
 * @param {string} filePath
 * @returns {{ ok: true, text: string, json: Record<string, unknown> } | { ok: false }}
 */
function readJsonFileNoFollow(filePath) {
  const read = readFileNoFollowSync(filePath);
  if (read.status !== 'ok') return { ok: false };
  try {
    const parsed = JSON.parse(read.text);
    if (!isPlainObject(parsed)) return { ok: false };
    return { ok: true, text: read.text, json: parsed };
  } catch {
    return { ok: false };
  }
}

/**
 * Try decrypting a `v10` ciphertext with a password and validating the parsed JSON.
 * @template T
 * @param {Buffer} cipherBuf
 * @param {string} password
 * @param {(parsed: unknown) => T | null} validator
 * @returns {T | null}
 */
function tryDecryptWithPassword(cipherBuf, password, validator) {
  try {
    const plain = decryptLegacyMacosV10(cipherBuf, password);
    const parsed = JSON.parse(plain);
    return validator(parsed);
  } catch {
    return null;
  }
}

/**
 * Inspect `credentials.json` to see if it needs legacy migration.
 * @param {string} userDataDir
 * @param {SafeStorageLike} safeStorage
 */
function inspectCredentialsStore(userDataDir, safeStorage) {
  const filePath = path.join(userDataDir, CREDENTIALS_FILENAME);
  const file = readJsonFileNoFollow(filePath);
  if (!file.ok) return null;
  if (file.json.version !== CREDENTIALS_ENVELOPE_VERSION || typeof file.json.payload !== 'string') {
    return null;
  }
  const cipherBuf = decodeV10Payload(file.json.payload);
  if (!cipherBuf) return null;
  try {
    const plain = safeStorage.decryptString(cipherBuf);
    const parsed = JSON.parse(plain);
    if (isPlainObject(parsed)) return null;
  } catch {
    // Failed with current key -> eligible for legacy Keychain migration.
  }
  return {
    name: CREDENTIALS_FILENAME,
    filePath,
    cipherBuf,
    /** @param {string} password */
    tryDecrypt: (password) => tryDecryptWithPassword(cipherBuf, password, (parsed) => (
      isPlainObject(parsed) ? parsed : null
    )),
    /** @param {Record<string, unknown>} data */
    writeMigrated: (data) => {
      const encrypted = safeStorage.encryptString(JSON.stringify(data));
      if (!Buffer.isBuffer(encrypted) || encrypted.length === 0) {
        throw new Error('safeStorage.encryptString returned empty ciphertext');
      }
      assertRegularWriteTarget(filePath);
      atomicWriteFileSync(
        filePath,
        JSON.stringify({ version: CREDENTIALS_ENVELOPE_VERSION, payload: encrypted.toString('base64') }, null, 2),
        { encoding: 'utf8', mode: 0o600 },
      );
    },
  };
}

/**
 * Inspect `cloud-session.json` to see if it needs legacy migration.
 * @param {string} userDataDir
 * @param {SafeStorageLike} safeStorage
 */
function inspectCloudSessionStore(userDataDir, safeStorage) {
  const filePath = path.join(userDataDir, SESSION_FILENAME);
  const file = readJsonFileNoFollow(filePath);
  if (!file.ok) return null;
  if (file.json.version !== 1 || file.json.scheme !== DEFAULT_ENVELOPE_SCHEME) return null;
  const current = decryptEnvelope(safeStorage, file.json, DEFAULT_ENVELOPE_SCHEME);
  if (current.ok) return null;
  const cipherBuf = decodeV10Payload(file.json.payload);
  if (!cipherBuf) return null;
  return {
    name: SESSION_FILENAME,
    filePath,
    cipherBuf,
    /** @param {string} password */
    tryDecrypt: (password) => tryDecryptWithPassword(cipherBuf, password, (parsed) => {
      if (!isPlainObject(parsed)) return null;
      if (
        typeof parsed.serverOrigin !== 'string' || !parsed.serverOrigin.trim()
        || typeof parsed.userId !== 'string' || !parsed.userId.trim()
        || typeof parsed.accessToken !== 'string' || !parsed.accessToken.trim()
      ) {
        return null;
      }
      return parsed;
    }),
    /** @param {Record<string, unknown>} data */
    writeMigrated: (data) => {
      const envelope = encryptPayload(safeStorage, data, DEFAULT_ENVELOPE_SCHEME);
      assertRegularWriteTarget(filePath);
      atomicWriteFileSync(filePath, `${JSON.stringify(envelope, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
    },
  };
}

/**
 * Inspect `cloud-devices.json` for slots whose ciphertext fails current safeStorage.
 * @param {string} userDataDir
 * @param {SafeStorageLike} safeStorage
 */
function inspectCloudDevicesStore(userDataDir, safeStorage) {
  const filePath = path.join(userDataDir, DEVICES_FILENAME);
  const file = readJsonFileNoFollow(filePath);
  if (!file.ok) return null;
  if (file.json.version !== 1 || !isPlainObject(file.json.slots)) return null;
  const slots = /** @type {Record<string, Record<string, unknown>>} */ (file.json.slots);
  /** @type {Array<{ key: string, slot: Record<string, unknown>, cipherBuf: Buffer }>} */
  const pendingSlots = [];
  for (const [key, slot] of Object.entries(slots)) {
    if (!isPlainObject(slot) || !isPlainObject(slot.ciphertext)) continue;
    const envelope = slot.ciphertext;
    if (envelope.version !== 1 || envelope.scheme !== DEFAULT_ENVELOPE_SCHEME) continue;
    const current = decryptEnvelope(safeStorage, envelope, DEFAULT_ENVELOPE_SCHEME);
    if (current.ok) continue;
    const cipherBuf = decodeV10Payload(envelope.payload);
    if (!cipherBuf) continue;
    pendingSlots.push({ key, slot, cipherBuf });
  }
  if (pendingSlots.length === 0) return null;
  return {
    name: DEVICES_FILENAME,
    filePath,
    doc: file.json,
    pendingSlots,
  };
}

/**
 * Inspect `device-trust.json.seal` + `device-trust.json` for legacy migration.
 * Preserves fail-closed tamper protection: the decrypted legacy seal must match
 * `device-trust.json`'s exact SHA-256 digest and mode before re-sealing.
 * @param {string} userDataDir
 * @param {SafeStorageLike} safeStorage
 */
function inspectDeviceTrustSeal(userDataDir, safeStorage) {
  const trustFilePath = path.join(userDataDir, TRUST_FILENAME);
  const sealFilePath = path.join(userDataDir, TRUST_SEAL_FILENAME);
  const nextFilePath = path.join(userDataDir, TRUST_NEXT_FILENAME);

  const sealFile = readJsonFileNoFollow(sealFilePath);
  if (!sealFile.ok) return null;
  if (sealFile.json.version !== 1 || sealFile.json.scheme !== DEFAULT_ENVELOPE_SCHEME) return null;
  const current = decryptEnvelope(safeStorage, sealFile.json, DEFAULT_ENVELOPE_SCHEME);
  if (current.ok) return null;
  const cipherBuf = decodeV10Payload(sealFile.json.payload);
  if (!cipherBuf) return null;

  const trustRead = readFileNoFollowSync(trustFilePath);
  if (trustRead.status !== 'ok') {
    // Missing or unreadable trust file alongside an undecryptable seal cannot
    // be migrated safely; report it as a failed trust seal migration.
    return {
      name: TRUST_SEAL_FILENAME,
      filePath: sealFilePath,
      cipherBuf,
      tryDecrypt: () => null,
      writeMigrated: () => {},
    };
  }
  const trustText = trustRead.text;
  /** @type {unknown} */
  let parsedTrust;
  try {
    parsedTrust = JSON.parse(trustText);
  } catch {
    parsedTrust = null;
  }
  const trustMode = isPlainObject(parsedTrust) && TRUST_MODES.has(String(parsedTrust.mode))
    ? String(parsedTrust.mode)
    : null;
  const trustDigest = sha256Base64Url(trustText);

  return {
    name: TRUST_SEAL_FILENAME,
    filePath: sealFilePath,
    cipherBuf,
    /** @param {string} password */
    tryDecrypt: (password) => {
      if (!trustMode) return null;
      return tryDecryptWithPassword(cipherBuf, password, (parsed) => {
        if (!isPlainObject(parsed)) return null;
        if (typeof parsed.digest !== 'string' || !TRUST_MODES.has(String(parsed.mode))) return null;
        if (parsed.mode !== trustMode) return null;
        if (!constantTimeEqual(trustDigest, parsed.digest)) return null;
        return { version: 1, mode: parsed.mode, digest: parsed.digest };
      });
    },
    /** @param {{ version: number, mode: string, digest: string }} sealData */
    writeMigrated: (sealData) => {
      // Preserve strict 3-step write order from device-trust.js:
      // 1) `.next`, 2) DPAPI `.seal`, 3) atomic rename `.next` -> `device-trust.json`.
      const sealEnvelope = encryptPayload(safeStorage, sealData, DEFAULT_ENVELOPE_SCHEME);
      const sealText = `${JSON.stringify(sealEnvelope, null, 2)}\n`;
      assertRegularWriteTarget(nextFilePath);
      assertRegularWriteTarget(sealFilePath);
      assertRegularWriteTarget(trustFilePath);
      try {
        atomicWriteFileSync(nextFilePath, trustText, { encoding: 'utf8', mode: 0o600 });
        atomicWriteFileSync(sealFilePath, sealText, { encoding: 'utf8', mode: 0o600 });
        renameWithRetrySync(nextFilePath, trustFilePath);
      } catch (error) {
        safeRemoveSync(nextFilePath);
        throw error;
      }
    },
  };
}

/**
 * Create a lazy per-run Keychain password cache that queries each legacy
 * service at most once across all 4 stores.
 * @param {readonly string[]} legacyNames
 * @param {(serviceName: string, accountName: string) => KeychainLookupResult} readKeychain
 * @param {(line: string) => void} log
 */
function createLegacyKeychainSession(legacyNames, readKeychain, log) {
  /** @type {Array<{ serviceName: string, password: string }>} */
  const fetchedPasswords = [];
  /** @type {string[]} */
  const deniedServices = [];
  let nextLegacyIndex = 0;

  /** @returns {{ serviceName: string, password: string } | null} */
  function fetchNext() {
    while (nextLegacyIndex < legacyNames.length) {
      const legacyName = legacyNames[nextLegacyIndex];
      nextLegacyIndex += 1;
      const serviceName = `${legacyName} Safe Storage`;
      const lookup = readKeychain(serviceName, legacyName);
      if (lookup.status === 'ok' && lookup.password) {
        const entry = { serviceName, password: lookup.password };
        fetchedPasswords.push(entry);
        return entry;
      }
      if (lookup.status === 'denied') {
        deniedServices.push(serviceName);
        log(`[macos-keychain-migration] Keychain access denied for "${serviceName}"`);
      }
    }
    return null;
  }

  /**
   * @template T
   * @param {(password: string) => T | null} tryDecrypt
   * @returns {T | null}
   */
  function decrypt(tryDecrypt) {
    for (const cached of fetchedPasswords) {
      const hit = tryDecrypt(cached.password);
      if (hit !== null) return hit;
    }
    while (true) {
      const nextEntry = fetchNext();
      if (!nextEntry) return null;
      const hit = tryDecrypt(nextEntry.password);
      if (hit !== null) return hit;
    }
  }

  return { decrypt, deniedServices };
}

/**
 * Validate a decrypted cloud-devices slot payload against its slot metadata.
 * @param {unknown} parsed
 * @param {Record<string, unknown>} slot
 * @returns {Record<string, unknown> | null}
 */
function validateDeviceSlotPayload(parsed, slot) {
  if (!isPlainObject(parsed)) return null;
  const matches = parsed.serverOrigin === slot.serverOrigin
    && parsed.spaceId === slot.spaceId
    && parsed.userId === slot.userId
    && parsed.deviceId === slot.deviceId;
  return matches ? parsed : null;
}

/**
 * Migrate all pending encrypted slots in `cloud-devices.json`.
 * @param {NonNullable<ReturnType<typeof inspectCloudDevicesStore>>} devicesTask
 * @param {SafeStorageLike} storage
 * @param {ReturnType<typeof createLegacyKeychainSession>} keychain
 * @param {(line: string) => void} log
 * @returns {boolean}
 */
function migrateDevicesStore(devicesTask, storage, keychain, log) {
  const updatedSlots = /** @type {Record<string, Record<string, unknown>>} */ ({
    .../** @type {Record<string, Record<string, unknown>>} */ (devicesTask.doc.slots),
  });
  let migratedSlotCount = 0;
  let failedSlotCount = 0;
  for (const { key, slot, cipherBuf } of devicesTask.pendingSlots) {
    const decrypted = keychain.decrypt((pw) => tryDecryptWithPassword(
      cipherBuf,
      pw,
      (parsed) => validateDeviceSlotPayload(parsed, slot),
    ));
    if (decrypted !== null) {
      updatedSlots[key] = { ...slot, ciphertext: encryptPayload(storage, decrypted, DEFAULT_ENVELOPE_SCHEME) };
      migratedSlotCount += 1;
    } else {
      failedSlotCount += 1;
    }
  }
  if (migratedSlotCount === 0) return false;
  try {
    assertRegularWriteTarget(devicesTask.filePath);
    atomicWriteFileSync(
      devicesTask.filePath,
      `${JSON.stringify({ ...devicesTask.doc, slots: updatedSlots }, null, 2)}\n`,
      { encoding: 'utf8', mode: 0o600 },
    );
    if (failedSlotCount === 0) {
      log(`[macos-keychain-migration] Migrated ${DEVICES_FILENAME} (${migratedSlotCount} slot(s))`);
      return true;
    }
    return false;
  } catch (error) {
    log(`[macos-keychain-migration] Failed to write migrated ${DEVICES_FILENAME}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/**
 * Build a no-op MigrationResult for early-exit states.
 * @param {'not-applicable' | 'keychain-unavailable' | 'already-migrated' | 'not-needed'} status
 * @returns {MigrationResult}
 */
function emptyMigrationResult(status) {
  return {
    status,
    migratedFiles: [],
    failedFiles: [],
    deniedServices: [],
    credentialsMigrationFailed: false,
    trustSealMigrationFailed: false,
  };
}

/**
 * Run single-file store migrations and classify each into migrated vs failed.
 * @param {Array<{ name: string, tryDecrypt: (pw: string) => unknown, writeMigrated: (data: any) => void }>} tasks
 * @param {ReturnType<typeof createLegacyKeychainSession>} keychain
 * @param {(line: string) => void} log
 * @returns {{ migratedFiles: string[], failedFiles: string[] }}
 */
function runSingleFileTasks(tasks, keychain, log) {
  /** @type {string[]} */
  const migratedFiles = [];
  /** @type {string[]} */
  const failedFiles = [];
  for (const task of tasks) {
    const decrypted = keychain.decrypt((pw) => task.tryDecrypt(pw));
    if (decrypted === null) {
      failedFiles.push(task.name);
      continue;
    }
    try {
      task.writeMigrated(decrypted);
      migratedFiles.push(task.name);
      log(`[macos-keychain-migration] Migrated ${task.name} to "${PRODUCT_NAME} Safe Storage"`);
    } catch (error) {
      failedFiles.push(task.name);
      log(`[macos-keychain-migration] Failed to write migrated ${task.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { migratedFiles, failedFiles };
}

/**
 * Finalize migration status and write the completion marker when all stores succeeded.
 * @param {{
 *   markerPath: string,
 *   migratedFiles: string[],
 *   failedFiles: string[],
 *   deniedServices: string[],
 *   now: () => number,
 *   log: (line: string) => void,
 * }} params
 * @returns {MigrationResult}
 */
function finalizeMigrationResult({ markerPath, migratedFiles, failedFiles, deniedServices, now, log }) {
  if (failedFiles.length === 0 && migratedFiles.length > 0) {
    try {
      writeMigrationMarker(markerPath, migratedFiles, now);
    } catch (error) {
      log(`[macos-keychain-migration] Failed to write completion marker: ${error instanceof Error ? error.message : String(error)}`);
    }
    return {
      status: 'migrated',
      migratedFiles,
      failedFiles,
      deniedServices,
      credentialsMigrationFailed: false,
      trustSealMigrationFailed: false,
    };
  }
  const status = migratedFiles.length > 0
    ? 'partial'
    : (deniedServices.length > 0 ? 'denied' : 'failed');
  return {
    status,
    migratedFiles,
    failedFiles,
    deniedServices,
    credentialsMigrationFailed: failedFiles.includes(CREDENTIALS_FILENAME),
    trustSealMigrationFailed: failedFiles.includes(TRUST_SEAL_FILENAME),
  };
}

/**
 * Migrate legacy macOS Keychain-encrypted stores to the current `safeStorage` key.
 *
 * @param {{
 *   userDataDir: string,
 *   safeStorage?: SafeStorageLike | null,
 *   platform?: string,
 *   legacyProductNames?: readonly string[],
 *   readKeychainPassword?: (serviceName: string, accountName: string) => KeychainLookupResult,
 *   now?: () => number,
 *   log?: (line: string) => void,
 * }} options
 * @returns {MigrationResult}
 */
function migrateMacosKeychainSecrets(options) {
  if ((options?.platform ?? process.platform) !== 'darwin') return emptyMigrationResult('not-applicable');
  const storage = options?.safeStorage || null;
  if (!canUseSafeStorage(storage) || !storage) return emptyMigrationResult('keychain-unavailable');
  const userDataDir = path.resolve(options.userDataDir);
  const markerPath = path.join(userDataDir, MIGRATION_MARKER_FILENAME);
  if (isMigrationCompleted(markerPath)) return emptyMigrationResult('already-migrated');

  const log = typeof options.log === 'function' ? options.log : () => {};
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const readKeychain = typeof options.readKeychainPassword === 'function'
    ? options.readKeychainPassword
    : readMacosKeychainPassword;
  const legacyNames = Array.isArray(options.legacyProductNames) ? options.legacyProductNames : LEGACY_PRODUCT_NAMES;

  const singleFileTasks = [
    inspectCredentialsStore(userDataDir, storage),
    inspectCloudSessionStore(userDataDir, storage),
    inspectDeviceTrustSeal(userDataDir, storage),
  ].filter((task) => task !== null);
  const devicesTask = inspectCloudDevicesStore(userDataDir, storage);
  if (singleFileTasks.length === 0 && !devicesTask) return emptyMigrationResult('not-needed');

  const keychain = createLegacyKeychainSession(legacyNames, readKeychain, log);
  const { migratedFiles, failedFiles } = runSingleFileTasks(singleFileTasks, keychain, log);
  if (devicesTask) {
    (migrateDevicesStore(devicesTask, storage, keychain, log) ? migratedFiles : failedFiles).push(DEVICES_FILENAME);
  }
  return finalizeMigrationResult({
    markerPath,
    migratedFiles,
    failedFiles,
    deniedServices: keychain.deniedServices,
    now,
    log,
  });
}

module.exports = {
  MIGRATION_MARKER_FILENAME,
  decryptLegacyMacosV10,
  migrateMacosKeychainSecrets,
};
