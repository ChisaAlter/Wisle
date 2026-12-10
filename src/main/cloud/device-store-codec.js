'use strict';

/**
 * Pure codecs, slot isolation keys, SemVer comparison, DPAPI secret binding
 * verification, and Capy six-state slot evaluation for `device-store.js`.
 */

const crypto = require('node:crypto');
const { atomicWriteFileSync } = require('../../shared/fs-safe');
const {
  DEFAULT_ENVELOPE_SCHEME,
  assertRegularWriteTarget,
  canUseSafeStorage,
  createCloudError,
  decryptEnvelope,
  isPlainObject,
  normalizeNonEmptyId,
  normalizeServerOrigin,
  readFileNoFollowSync,
  statFileFingerprintSync,
} = require('./crypto-envelope');

const DEVICES_FILENAME = 'cloud-devices.json';
const DEVICE_IDS_FILENAME = 'cloud-device-ids.json';
const DEVICE_ENVELOPE_SCHEME = DEFAULT_ENVELOPE_SCHEME;

const DEVICE_STATES = Object.freeze({
  UNPAIRED: 'unpaired',
  ACTIVE: 'active',
  SIGNED_OUT: 'signed-out',
  FOREIGN: 'foreign',
  TOMBSTONE: 'tombstone',
  ORPHANED: 'orphaned',
  BROKEN: 'broken',
  STOPPED: 'stopped',
});

/**
 * @typedef {import('./crypto-envelope').SafeStorageLike} SafeStorageLike
 * @typedef {import('./crypto-envelope').EncryptedEnvelope} EncryptedEnvelope
 */

/**
 * @typedef {'unpaired' | 'active' | 'signed-out' | 'foreign' | 'tombstone' | 'orphaned' | 'broken' | 'stopped'} DeviceStateName
 */

/**
 * @typedef {object} DeviceIdSlotRecord
 * @property {string} serverOrigin
 * @property {string} spaceId
 * @property {string} deviceId
 * @property {boolean} tombstoned
 * @property {string | null} tombstoneReason
 * @property {number} createdAtMs
 * @property {number} updatedAtMs
 */

/**
 * @typedef {object} TombstoneIndexEntry
 * @property {string} serverOrigin
 * @property {string} spaceId
 * @property {string} reason
 * @property {number} tombstonedAtMs
 */

/**
 * @typedef {object} DeviceIdsDocument
 * @property {number} version
 * @property {Record<string, DeviceIdSlotRecord>} slots
 * @property {Record<string, TombstoneIndexEntry>} tombstonedDeviceIds
 */

/**
 * @typedef {object} StoredDeviceSlot
 * @property {string} serverOrigin
 * @property {string} spaceId
 * @property {string} userId
 * @property {string | null} foreignUserId
 * @property {string} serverId
 * @property {string} deviceId
 * @property {DeviceStateName} state
 * @property {string | null} reason
 * @property {string | null} minClientVersion
 * @property {EncryptedEnvelope | null} ciphertext
 * @property {number} createdAtMs
 * @property {number} updatedAtMs
 * @property {number | null} tombstonedAtMs
 */

/**
 * @typedef {object} DevicesDocument
 * @property {number} version
 * @property {Record<string, StoredDeviceSlot>} slots
 */

/**
 * @typedef {object} EvaluatedDeviceState
 * @property {DeviceStateName} state
 * @property {string | null} reason
 * @property {boolean} canConnect
 * @property {string} serverOrigin
 * @property {string} spaceId
 * @property {string | null} userId
 * @property {string | null} ownerUserId
 * @property {string | null} foreignUserId
 * @property {string} serverId
 * @property {string | null} deviceId
 * @property {string | null} deviceSecret
 * @property {string | null} minClientVersion
 * @property {boolean} needsTokenHeal
 */

/**
 * Compute collision-free slot key for `(serverOrigin, spaceId)`.
 * @param {unknown} serverOrigin
 * @param {unknown} spaceId
 * @returns {{ serverOrigin: string, spaceId: string, key: string }}
 */
function normalizeSlot(serverOrigin, spaceId) {
  const origin = normalizeServerOrigin(serverOrigin);
  const space = normalizeNonEmptyId(spaceId, 'spaceId', 256);
  return {
    serverOrigin: origin,
    spaceId: space,
    key: `${encodeURIComponent(origin)}|${encodeURIComponent(space)}`,
  };
}

/**
 * Parse a SemVer triple (`major.minor.patch[-prerelease]`).
 * @param {unknown} raw
 * @returns {{ major: number, minor: number, patch: number, pre: string } | null}
 */
function parseSemver(raw) {
  if (typeof raw !== 'string') return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(raw.trim());
  if (!match) return null;
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
    pre: match[4] || '',
  };
}

/**
 * Compare two SemVer strings (`<0`, `0`, `>0`). Returns `null` if invalid.
 * @param {unknown} leftRaw
 * @param {unknown} rightRaw
 * @returns {number | null}
 */
function compareSemver(leftRaw, rightRaw) {
  const left = parseSemver(leftRaw);
  const right = parseSemver(rightRaw);
  if (!left || !right) return null;
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  if (left.patch !== right.patch) return left.patch - right.patch;
  if (!left.pre && right.pre) return 1;
  if (left.pre && !right.pre) return -1;
  return left.pre.localeCompare(right.pre);
}

/**
 * @returns {string}
 */
function generateDeviceId() {
  return `dev_${crypto.randomUUID().replaceAll('-', '')}`;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function optionalString(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return /[\0\r\n]/.test(trimmed) ? '' : trimmed;
}

/**
 * @param {string} filePath
 * @returns {{ status: 'ok', doc: Record<string, unknown> } | { status: 'missing' } | { status: 'corrupt', error: unknown }}
 */
function readJsonObjectSync(filePath) {
  const read = readFileNoFollowSync(filePath);
  if (read.status === 'missing') return { status: 'missing' };
  if (read.status !== 'ok') return { status: 'corrupt', error: read.error };
  try {
    const parsed = JSON.parse(read.text);
    if (!isPlainObject(parsed)) {
      return { status: 'corrupt', error: createCloudError('CORRUPT_STORE', 'Store root must be an object') };
    }
    return { status: 'ok', doc: parsed };
  } catch (error) {
    return { status: 'corrupt', error };
  }
}

/**
 * @param {string} filePath
 * @param {unknown} data
 */
function writeJsonAtomic(filePath, data) {
  assertRegularWriteTarget(filePath);
  atomicWriteFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
}

/**
 * @param {string} filePath
 * @returns {{ ok: true, doc: DeviceIdsDocument } | { ok: false, error: unknown }}
 */
function readDeviceIdsDoc(filePath) {
  const res = readJsonObjectSync(filePath);
  if (res.status === 'missing') {
    return { ok: true, doc: { version: 1, slots: {}, tombstonedDeviceIds: {} } };
  }
  if (res.status === 'corrupt') {
    return { ok: false, error: res.error };
  }
  const raw = res.doc;
  const slots = isPlainObject(raw.slots) ? /** @type {Record<string, DeviceIdSlotRecord>} */ ({ ...raw.slots }) : {};
  const tombstonedDeviceIds = isPlainObject(raw.tombstonedDeviceIds)
    ? /** @type {Record<string, TombstoneIndexEntry>} */ ({ ...raw.tombstonedDeviceIds })
    : {};
  return { ok: true, doc: { version: 1, slots, tombstonedDeviceIds } };
}

/**
 * @param {string} filePath
 * @returns {{ ok: true, doc: DevicesDocument } | { ok: false, error: unknown }}
 */
function readDevicesDoc(filePath) {
  const res = readJsonObjectSync(filePath);
  if (res.status === 'missing') {
    return { ok: true, doc: { version: 1, slots: {} } };
  }
  if (res.status === 'corrupt') {
    return { ok: false, error: res.error };
  }
  const raw = res.doc;
  if (raw.version !== 1 || !isPlainObject(raw.slots)) {
    return { ok: false, error: createCloudError('CORRUPT_STORE', 'Invalid cloud-devices.json schema') };
  }
  return { ok: true, doc: { version: 1, slots: /** @type {Record<string, StoredDeviceSlot>} */ ({ ...raw.slots }) } };
}

/**
 * Build a non-connectable evaluated device state.
 * @param {DeviceStateName} state
 * @param {string} serverOrigin
 * @param {string} spaceId
 * @param {Partial<EvaluatedDeviceState>} [extra]
 * @returns {EvaluatedDeviceState}
 */
function nonActiveResult(state, serverOrigin, spaceId, extra = {}) {
  return {
    state,
    reason: extra.reason ?? null,
    canConnect: false,
    serverOrigin,
    spaceId,
    userId: extra.userId ?? null,
    ownerUserId: extra.ownerUserId ?? extra.userId ?? null,
    foreignUserId: extra.foreignUserId ?? null,
    serverId: extra.serverId ?? '',
    deviceId: extra.deviceId ?? null,
    deviceSecret: null,
    minClientVersion: extra.minClientVersion ?? null,
    needsTokenHeal: Boolean(extra.needsTokenHeal),
  };
}

/**
 * Decrypt and verify binding of a stored slot's DPAPI ciphertext.
 * @param {SafeStorageLike | null} storage
 * @param {StoredDeviceSlot} slot
 * @returns {{ ok: true, deviceSecret: string, serverId: string } | { ok: false, reason: string, needsTokenHeal: boolean }}
 */
function decryptSlotSecret(storage, slot) {
  if (slot.ciphertext === null || slot.ciphertext === undefined) {
    return { ok: false, reason: 'missing-token', needsTokenHeal: true };
  }
  const decrypted = decryptEnvelope(storage, slot.ciphertext, DEVICE_ENVELOPE_SCHEME);
  if (!decrypted.ok) {
    return {
      ok: false,
      reason: decrypted.reason === 'invalid-envelope' ? 'corrupt-envelope' : decrypted.reason,
      needsTokenHeal: false,
    };
  }
  const data = isPlainObject(decrypted.data) ? decrypted.data : null;
  if (!data) {
    return { ok: false, reason: 'corrupt-payload', needsTokenHeal: false };
  }
  const matchesBinding = data.serverOrigin === slot.serverOrigin
    && data.spaceId === slot.spaceId
    && data.userId === slot.userId
    && data.deviceId === slot.deviceId;
  if (!matchesBinding) {
    return { ok: false, reason: 'binding-mismatch', needsTokenHeal: false };
  }
  const secretVal = optionalString(data.deviceSecret);
  if (!secretVal) {
    return { ok: false, reason: 'missing-token', needsTokenHeal: true };
  }
  return {
    ok: true,
    deviceSecret: secretVal,
    serverId: optionalString(data.serverId) || slot.serverId,
  };
}

/**
 * Check if a slot or deviceId carries a tombstone in either store.
 * @param {DevicesDocument} devicesDoc
 * @param {DeviceIdsDocument} idsDoc
 * @param {string} key
 * @returns {{ reason: string, deviceId: string | null, userId: string | null } | null}
 */
function findTombstone(devicesDoc, idsDoc, key) {
  const slot = devicesDoc.slots[key];
  const idSlot = idsDoc.slots[key];
  const candidateDeviceId = slot?.deviceId || idSlot?.deviceId || null;
  if (slot && slot.state === DEVICE_STATES.TOMBSTONE) {
    return { reason: slot.reason || 'revoked', deviceId: candidateDeviceId, userId: slot.userId || null };
  }
  if (idSlot && idSlot.tombstoned === true) {
    return { reason: idSlot.tombstoneReason || 'revoked', deviceId: idSlot.deviceId, userId: slot?.userId || null };
  }
  if (candidateDeviceId && idsDoc.tombstonedDeviceIds[candidateDeviceId]) {
    const tomb = idsDoc.tombstonedDeviceIds[candidateDeviceId];
    return { reason: tomb.reason || 'revoked', deviceId: candidateDeviceId, userId: slot?.userId || null };
  }
  return null;
}

/**
 * True when a stopped slot's `update-required` gate is satisfied by `clientVersion`.
 * @param {StoredDeviceSlot} slot
 * @param {string} clientVersion
 * @returns {boolean}
 */
function isUpdateGateSatisfied(slot, clientVersion) {
  if (slot.state !== DEVICE_STATES.STOPPED || slot.reason !== 'update-required') {
    return false;
  }
  if (!clientVersion || !slot.minClientVersion) return false;
  return (compareSemver(clientVersion, slot.minClientVersion) ?? -1) >= 0;
}

/**
 * Check non-active terminal/hold states (`stopped`, `orphaned`, `broken`, isolation mismatch).
 * @param {StoredDeviceSlot} slot
 * @param {string} serverOrigin
 * @param {string} spaceId
 * @param {string} clientVersion
 * @returns {EvaluatedDeviceState | null}
 */
function evaluateSlotHoldState(slot, serverOrigin, spaceId, clientVersion) {
  if (slot.serverOrigin !== serverOrigin || slot.spaceId !== spaceId) {
    return nonActiveResult(DEVICE_STATES.BROKEN, serverOrigin, spaceId, {
      reason: 'slot-isolation-mismatch',
      deviceId: slot.deviceId,
      userId: slot.userId,
    });
  }
  if (slot.state === DEVICE_STATES.STOPPED && !isUpdateGateSatisfied(slot, clientVersion)) {
    return nonActiveResult(DEVICE_STATES.STOPPED, serverOrigin, spaceId, {
      reason: slot.reason || 'stopped',
      minClientVersion: slot.minClientVersion,
      deviceId: slot.deviceId,
      userId: slot.userId,
    });
  }
  if (slot.state === DEVICE_STATES.ORPHANED) {
    return nonActiveResult(DEVICE_STATES.ORPHANED, serverOrigin, spaceId, {
      reason: slot.reason || 'device-not-found',
      deviceId: slot.deviceId,
      userId: slot.userId,
    });
  }
  if (slot.state === DEVICE_STATES.BROKEN) {
    return nonActiveResult(DEVICE_STATES.BROKEN, serverOrigin, spaceId, {
      reason: slot.reason || 'corrupt-slot',
      deviceId: slot.deviceId,
      userId: slot.userId,
      needsTokenHeal: slot.reason === 'missing-token',
    });
  }
  return null;
}

/**
 * @typedef {object} SecretVerdict
 * @property {boolean} ok
 * @property {string | null} reason
 * @property {boolean} needsTokenHeal
 * @property {string} serverId
 */

/**
 * @typedef {object} SecretVerdictCacheEntry
 * @property {string} payload
 * @property {number} version
 * @property {string} scheme
 * @property {string} serverOrigin
 * @property {string} spaceId
 * @property {string} userId
 * @property {string} deviceId
 * @property {string} slotServerId
 * @property {SecretVerdict} verdict
 */

/**
 * Check whether a cached verification verdict matches the current slot and ciphertext envelope.
 * Never caches plaintext `deviceSecret`.
 * @param {Map<string, SecretVerdictCacheEntry> | undefined} verdictCache
 * @param {string} key
 * @param {StoredDeviceSlot} slot
 * @returns {SecretVerdict | null}
 */
function lookupCachedSecretVerdict(verdictCache, key, slot) {
  if (!verdictCache || !isPlainObject(slot.ciphertext) || typeof slot.ciphertext.payload !== 'string' || !slot.ciphertext.payload) {
    return null;
  }
  const entry = verdictCache.get(key);
  if (!entry) return null;
  if (
    entry.payload !== slot.ciphertext.payload
    || entry.version !== slot.ciphertext.version
    || entry.scheme !== slot.ciphertext.scheme
    || entry.serverOrigin !== slot.serverOrigin
    || entry.spaceId !== slot.spaceId
    || entry.userId !== slot.userId
    || entry.deviceId !== slot.deviceId
    || entry.slotServerId !== slot.serverId
  ) {
    return null;
  }
  return entry.verdict;
}

/**
 * Store a non-secret cryptographic verification verdict in the cache.
 * @param {Map<string, SecretVerdictCacheEntry> | undefined} verdictCache
 * @param {string} key
 * @param {StoredDeviceSlot} slot
 * @param {SecretVerdict} verdict
 */
function storeCachedSecretVerdict(verdictCache, key, slot, verdict) {
  if (!verdictCache || !isPlainObject(slot.ciphertext) || typeof slot.ciphertext.payload !== 'string' || !slot.ciphertext.payload) {
    return;
  }
  if (!verdict.ok && verdict.reason === 'keychain-unavailable') {
    return;
  }
  verdictCache.set(key, {
    payload: slot.ciphertext.payload,
    version: slot.ciphertext.version,
    scheme: slot.ciphertext.scheme,
    serverOrigin: slot.serverOrigin,
    spaceId: slot.spaceId,
    userId: slot.userId,
    deviceId: slot.deviceId,
    slotServerId: slot.serverId,
    verdict,
  });
}

/**
 * Evaluate a single slot against current session user & client version.
 * @param {{
 *   devicesDoc: DevicesDocument,
 *   idsDoc: DeviceIdsDocument,
 *   storage: SafeStorageLike | null,
 *   serverOrigin: string,
 *   spaceId: string,
 *   key: string,
 *   currentUserId: string,
 *   clientVersion: string,
 *   includeSecret?: boolean,
 *   verdictCache?: Map<string, SecretVerdictCacheEntry>,
 * }} ctx
 * @returns {EvaluatedDeviceState}
 */
function evaluateSlot(ctx) {
  const {
    devicesDoc,
    idsDoc,
    storage,
    serverOrigin,
    spaceId,
    key,
    currentUserId,
    clientVersion,
    verdictCache,
  } = ctx;
  const includeSecret = ctx.includeSecret !== false;
  const tomb = findTombstone(devicesDoc, idsDoc, key);
  if (tomb) {
    return nonActiveResult(DEVICE_STATES.TOMBSTONE, serverOrigin, spaceId, {
      reason: tomb.reason,
      deviceId: tomb.deviceId,
      userId: tomb.userId,
    });
  }
  const slot = devicesDoc.slots[key];
  const idSlot = idsDoc.slots[key];
  if (!slot) {
    return nonActiveResult(DEVICE_STATES.UNPAIRED, serverOrigin, spaceId, {
      deviceId: idSlot?.deviceId ?? null,
      needsTokenHeal: Boolean(idSlot?.deviceId),
    });
  }
  const held = evaluateSlotHoldState(slot, serverOrigin, spaceId, clientVersion);
  if (held) return held;
  if (!currentUserId) {
    return nonActiveResult(DEVICE_STATES.SIGNED_OUT, serverOrigin, spaceId, {
      reason: 'signed-out',
      deviceId: slot.deviceId,
      userId: slot.userId,
      serverId: slot.serverId,
    });
  }
  if (currentUserId !== slot.userId) {
    return nonActiveResult(DEVICE_STATES.FOREIGN, serverOrigin, spaceId, {
      reason: 'user-mismatch',
      userId: slot.userId,
      ownerUserId: slot.userId,
      foreignUserId: currentUserId,
      deviceId: slot.deviceId,
      serverId: slot.serverId,
    });
  }

  /** @type {SecretVerdict | null} */
  let verdict = null;
  /** @type {string | null} */
  let deviceSecret = null;

  if (!includeSecret && canUseSafeStorage(storage)) {
    verdict = lookupCachedSecretVerdict(verdictCache, key, slot);
  }

  if (!verdict) {
    const secretResult = decryptSlotSecret(storage, slot);
    if (secretResult.ok) {
      verdict = {
        ok: true,
        reason: null,
        needsTokenHeal: false,
        serverId: secretResult.serverId,
      };
      deviceSecret = includeSecret ? secretResult.deviceSecret : null;
    } else {
      verdict = {
        ok: false,
        reason: secretResult.reason,
        needsTokenHeal: secretResult.needsTokenHeal,
        serverId: slot.serverId,
      };
    }
    if (canUseSafeStorage(storage)) {
      storeCachedSecretVerdict(verdictCache, key, slot, verdict);
    }
  }

  if (!verdict.ok) {
    return nonActiveResult(DEVICE_STATES.BROKEN, serverOrigin, spaceId, {
      reason: verdict.reason,
      userId: slot.userId,
      deviceId: slot.deviceId,
      serverId: slot.serverId,
      needsTokenHeal: verdict.needsTokenHeal,
    });
  }
  if (slot.state === DEVICE_STATES.SIGNED_OUT) {
    return nonActiveResult(DEVICE_STATES.SIGNED_OUT, serverOrigin, spaceId, {
      reason: slot.reason || 'signed-out',
      userId: slot.userId,
      deviceId: slot.deviceId,
      serverId: verdict.serverId,
    });
  }
  return {
    state: DEVICE_STATES.ACTIVE,
    reason: null,
    canConnect: true,
    serverOrigin,
    spaceId,
    userId: slot.userId,
    ownerUserId: slot.userId,
    foreignUserId: null,
    serverId: verdict.serverId,
    deviceId: slot.deviceId,
    deviceSecret,
    minClientVersion: null,
    needsTokenHeal: false,
  };
}

/**
 * Record a tombstoned deviceId inside `cloud-device-ids.json`.
 * @param {DeviceIdsDocument} idsDoc
 * @param {string} serverOrigin
 * @param {string} spaceId
 * @param {string} key
 * @param {string} deviceId
 * @param {string} reason
 * @param {number} timestampMs
 */
function recordTombstoneInIds(idsDoc, serverOrigin, spaceId, key, deviceId, reason, timestampMs) {
  const existing = idsDoc.slots[key];
  idsDoc.slots[key] = {
    serverOrigin,
    spaceId,
    deviceId,
    tombstoned: true,
    tombstoneReason: reason,
    createdAtMs: existing?.createdAtMs ?? timestampMs,
    updatedAtMs: timestampMs,
  };
  idsDoc.tombstonedDeviceIds[deviceId] = {
    serverOrigin,
    spaceId,
    reason,
    tombstonedAtMs: timestampMs,
  };
}

/**
 * Shallow-clone a `DevicesDocument` and each stored slot so write paths never mutate cached state.
 * @param {DevicesDocument} doc
 * @returns {DevicesDocument}
 */
function cloneDevicesDoc(doc) {
  /** @type {DevicesDocument['slots']} */
  const slots = {};
  for (const [k, v] of Object.entries(doc.slots)) {
    slots[k] = { ...v };
  }
  return { version: doc.version, slots };
}

/**
 * Shallow-clone a `DeviceIdsDocument` and its slot/tombstone maps so write paths never mutate cached state.
 * @param {DeviceIdsDocument} doc
 * @returns {DeviceIdsDocument}
 */
function cloneDeviceIdsDoc(doc) {
  /** @type {DeviceIdsDocument['slots']} */
  const slots = {};
  for (const [k, v] of Object.entries(doc.slots)) {
    slots[k] = { ...v };
  }
  /** @type {DeviceIdsDocument['tombstonedDeviceIds']} */
  const tombstonedDeviceIds = {};
  for (const [k, v] of Object.entries(doc.tombstonedDeviceIds)) {
    tombstonedDeviceIds[k] = { ...v };
  }
  return { version: doc.version, slots, tombstonedDeviceIds };
}

/**
 * Create a stat-validated in-memory cache for `cloud-devices.json` and `cloud-device-ids.json`
 * along with a non-secret cryptographic verdict cache.
 * @param {string} devicesFilePath
 * @param {string} deviceIdsFilePath
 */
function createDeviceStoreCache(devicesFilePath, deviceIdsFilePath) {
  /** @type {{ devFp: string, idFp: string, devicesDoc: DevicesDocument, idsDoc: DeviceIdsDocument } | null} */
  let storesCache = null;
  /** @type {Map<string, SecretVerdictCacheEntry>} */
  const verdictCache = new Map();

  function invalidate() {
    storesCache = null;
    verdictCache.clear();
  }

  /**
   * @param {{ mutable?: boolean }} [readOpts]
   * @returns {{ devicesDoc: DevicesDocument, devicesOk: boolean, idsDoc: DeviceIdsDocument, idsOk: boolean }}
   */
  function readStores(readOpts) {
    const mutable = Boolean(readOpts && readOpts.mutable);
    const devFp = statFileFingerprintSync(devicesFilePath);
    const idFp = statFileFingerprintSync(deviceIdsFilePath);
    if (
      storesCache !== null
      && devFp.key !== null
      && idFp.key !== null
      && storesCache.devFp === devFp.key
      && storesCache.idFp === idFp.key
    ) {
      return {
        devicesDoc: mutable ? cloneDevicesDoc(storesCache.devicesDoc) : storesCache.devicesDoc,
        devicesOk: true,
        idsDoc: mutable ? cloneDeviceIdsDoc(storesCache.idsDoc) : storesCache.idsDoc,
        idsOk: true,
      };
    }
    invalidate();
    const devRes = readDevicesDoc(devicesFilePath);
    const idRes = readDeviceIdsDoc(deviceIdsFilePath);
    const devicesDoc = devRes.ok ? devRes.doc : { version: 1, slots: {} };
    const idsDoc = idRes.ok ? idRes.doc : { version: 1, slots: {}, tombstonedDeviceIds: {} };
    if (devRes.ok && idRes.ok && devFp.key !== null && idFp.key !== null) {
      storesCache = { devFp: devFp.key, idFp: idFp.key, devicesDoc, idsDoc };
      return {
        devicesDoc: mutable ? cloneDevicesDoc(devicesDoc) : devicesDoc,
        devicesOk: true,
        idsDoc: mutable ? cloneDeviceIdsDoc(idsDoc) : idsDoc,
        idsOk: true,
      };
    }
    return { devicesDoc, devicesOk: devRes.ok, idsDoc, idsOk: idRes.ok };
  }

  /**
   * @param {string} filePath
   * @param {unknown} data
   */
  function writeStoreJson(filePath, data) {
    invalidate();
    try {
      writeJsonAtomic(filePath, data);
    } finally {
      invalidate();
    }
  }

  return { readStores, writeStoreJson, invalidate, verdictCache };
}

module.exports = {
  DEVICES_FILENAME,
  DEVICE_IDS_FILENAME,
  DEVICE_ENVELOPE_SCHEME,
  DEVICE_STATES,
  normalizeSlot,
  generateDeviceId,
  optionalString,
  writeJsonAtomic,
  readDeviceIdsDoc,
  readDevicesDoc,
  nonActiveResult,
  decryptSlotSecret,
  findTombstone,
  isUpdateGateSatisfied,
  evaluateSlot,
  recordTombstoneInIds,
  createDeviceStoreCache,
};
