'use strict';

/**
 * Canonical Stage 1 Environment & Execution Target Contract.
 *
 * Pure CommonJS leaf module (zero external dependencies — safe to import from
 * `src/main/`, `src/preload/`, `src/renderer/`, and `src/shared/`).
 * Never imports `zod`; deterministic runtime validators live here while
 * main-process modules add strict `zod` validation for network/IPC payloads.
 */

const crypto = require('node:crypto');

/** @type {Readonly<{ LOCAL: 'local', PRIMARY_CLOUD: 'primary-cloud', PEER_DEVICE: 'peer-device', OTHER_CLOUD: 'other-cloud' }>} */
const TARGET_KINDS = Object.freeze({
  LOCAL: 'local',
  PRIMARY_CLOUD: 'primary-cloud',
  PEER_DEVICE: 'peer-device',
  OTHER_CLOUD: 'other-cloud',
});

/** @type {Readonly<{ T0_LOCAL: 'T0_LOCAL', T1_MANAGED_CLOUD: 'T1_MANAGED_CLOUD', T1_OWNER_PEER: 'T1_OWNER_PEER', T1_BYO_ATTESTED: 'T1_BYO_ATTESTED', T2_EXTERNAL_UNTRUSTED: 'T2_EXTERNAL_UNTRUSTED' }>} */
const TRUST_TIERS = Object.freeze({
  T0_LOCAL: 'T0_LOCAL',
  T1_MANAGED_CLOUD: 'T1_MANAGED_CLOUD',
  T1_OWNER_PEER: 'T1_OWNER_PEER',
  T1_BYO_ATTESTED: 'T1_BYO_ATTESTED',
  T2_EXTERNAL_UNTRUSTED: 'T2_EXTERNAL_UNTRUSTED',
});

/** @type {Readonly<{ METERED_OFFICIAL: 'metered-official', UNMETERED_USER: 'unmetered-user' }>} */
const COMPUTE_BILLING = Object.freeze({
  METERED_OFFICIAL: 'metered-official',
  UNMETERED_USER: 'unmetered-user',
});

/** @type {Readonly<{ METERED_OFFICIAL: 'metered-official', BYOK_UNMETERED: 'byok-unmetered', PROVIDER_DIRECT: 'provider-direct' }>} */
const MODEL_BILLING = Object.freeze({
  METERED_OFFICIAL: 'metered-official',
  BYOK_UNMETERED: 'byok-unmetered',
  PROVIDER_DIRECT: 'provider-direct',
});

/** @type {Readonly<{ SESSION: 'session', BOT: 'bot' }>} */
const ENTITY_KINDS = Object.freeze({
  SESSION: 'session',
  BOT: 'bot',
});

/** @type {Readonly<{ ACTIVE: 'ACTIVE', DRAINING: 'DRAINING', FROZEN: 'FROZEN', HANDED_OFF: 'HANDED_OFF', REMOTE_OWNED: 'REMOTE_OWNED', ARCHIVED_FORK: 'ARCHIVED_FORK' }>} */
const PLACEMENT_STATES = Object.freeze({
  ACTIVE: 'ACTIVE',
  DRAINING: 'DRAINING',
  FROZEN: 'FROZEN',
  HANDED_OFF: 'HANDED_OFF',
  REMOTE_OWNED: 'REMOTE_OWNED',
  ARCHIVED_FORK: 'ARCHIVED_FORK',
});

/** @type {ReadonlySet<string>} */
const VALID_TARGET_KINDS = new Set(Object.values(TARGET_KINDS));
/** @type {ReadonlySet<string>} */
const VALID_TRUST_TIERS = new Set(Object.values(TRUST_TIERS));
/** @type {ReadonlySet<string>} */
const VALID_COMPUTE_BILLING = new Set(Object.values(COMPUTE_BILLING));
/** @type {ReadonlySet<string>} */
const VALID_MODEL_BILLING = new Set(Object.values(MODEL_BILLING));
/** @type {ReadonlySet<string>} */
const VALID_ENTITY_KINDS = new Set(Object.values(ENTITY_KINDS));
/** @type {ReadonlySet<string>} */
const VALID_PLACEMENT_STATES = new Set(Object.values(PLACEMENT_STATES));
/** @type {ReadonlySet<string>} */
const VALID_SESSION_READ_MODES = new Set(['readOpen', 'legacyFollow']);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/**
 * @typedef {'local' | 'primary-cloud' | 'peer-device' | 'other-cloud'} TargetKind
 * @typedef {'T0_LOCAL' | 'T1_MANAGED_CLOUD' | 'T1_OWNER_PEER' | 'T1_BYO_ATTESTED' | 'T2_EXTERNAL_UNTRUSTED'} TrustTier
 * @typedef {'metered-official' | 'unmetered-user'} ComputeBilling
 * @typedef {'metered-official' | 'byok-unmetered' | 'provider-direct'} ModelBilling
 * @typedef {'session' | 'bot'} EntityKind
 * @typedef {'ACTIVE' | 'DRAINING' | 'FROZEN' | 'HANDED_OFF' | 'REMOTE_OWNED' | 'ARCHIVED_FORK'} PlacementState
 * @typedef {'readOpen' | 'legacyFollow'} SessionReadMode
 *
 * @typedef {object} SecurityPartition
 * @property {string} origin
 * @property {string} userId
 * @property {string | null} tenantId
 *
 * @typedef {object} TargetRef
 * @property {string} connectionId
 * @property {TargetKind} kind
 * @property {string} providerId
 * @property {string} endpointId
 * @property {string} nodeId
 * @property {string} spaceId
 * @property {SecurityPartition} partition
 * @property {TrustTier} trustTier
 * @property {ComputeBilling} computeBilling
 * @property {ModelBilling} modelBilling
 * @property {string} displayName
 *
 * @typedef {object} CapabilitySet
 * @property {number} protocolVersion
 * @property {SessionReadMode} sessionReadMode
 * @property {boolean} stagedRead
 * @property {boolean} bots
 * @property {boolean} worktrees
 * @property {boolean} streamingTransfer
 * @property {boolean} creditsLedger
 * @property {boolean} coldExport
 * @property {boolean} handoffCert
 * @property {boolean} [executionSwitches]
 * @property {boolean} [crossCloudSwitches]
 * @property {boolean} [peerDeviceSwitches]
 * @property {boolean} [deviceTunnelRpc]
 * @property {boolean} [createSession]
 * @property {boolean} [ensureBlank]
 *
 * @typedef {object} PlacementRecord
 * @property {string} entityId
 * @property {EntityKind} entityKind
 * @property {PlacementState} state
 * @property {number} localGen
 * @property {number | null} serverEpoch
 * @property {string} ownerNodeId
 * @property {string} targetKey
 * @property {string | null} opId
 * @property {number} updatedAtMs
 *
 * @typedef {object} HandoffCert
 * @property {string} entityId
 * @property {EntityKind} entityKind
 * @property {string} opId
 * @property {number} fromGen
 * @property {number} toGen
 * @property {string} srcNodeId
 * @property {string} dstNodeId
 * @property {string} rootDigest
 * @property {string | null} prevCertHash
 * @property {number} issuedAtMs
 * @property {string} signature
 *
 * @typedef {object} V1AuthorityReceipt
 * @property {'v1-tls-authority'} kind
 * @property {string} origin
 * @property {string} spaceId
 * @property {string} opId
 * @property {'COMMITTED' | 'ABORTED'} terminalState
 * @property {number} serverEpoch
 * @property {string} rootDigest
 * @property {number} receivedAtMs
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Non-empty string containing no NUL or CR/LF control characters.
 * @param {unknown} value
 * @returns {value is string}
 */
function isSafeTokenString(value) {
  return typeof value === 'string' && value.trim().length > 0 && !/[\0\r\n]/.test(value);
}

/**
 * @param {unknown} value
 * @returns {value is number}
 */
function isNonNegativeInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * @param {string} input
 * @returns {string}
 */
function sha256Hex(input) {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

/**
 * Normalize an origin string for deterministic hashing (`'local'` or canonical URL origin).
 * @param {string} origin
 * @returns {string}
 */
function canonicalizeOrigin(origin) {
  if (!isSafeTokenString(origin)) {
    throw new TypeError('origin must be a non-empty string without control characters');
  }
  const trimmed = origin.trim();
  if (trimmed === 'local') return 'local';
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new TypeError(`Unsupported origin protocol: ${parsed.protocol}`);
  }
  if (!parsed.origin || parsed.origin === 'null') {
    throw new TypeError(`Invalid origin: ${origin}`);
  }
  return parsed.origin.toLowerCase();
}

/**
 * Compute deterministic SHA-256 hex digest of a canonical origin.
 * @param {string} origin
 * @returns {string}
 */
function canonicalOriginHash(origin) {
  return sha256Hex(canonicalizeOrigin(origin));
}

/**
 * Stable logical cloud endpointId (`cloud-sandbox:<spaceId>`).
 * Must never embed transient sandbox container/VM instance IDs.
 * @param {string} spaceId
 * @returns {string}
 */
function deriveCloudEndpointId(spaceId) {
  if (!isSafeTokenString(spaceId)) {
    throw new TypeError('spaceId must be a non-empty string');
  }
  return `cloud-sandbox:${spaceId.trim()}`;
}

/**
 * Global stable cross-node identity for cloud targets (`cloud:<originHash>:<spaceId>`).
 * Used for `HandoffCert.srcNodeId` / `dstNodeId` verification across devices.
 * @param {string} origin
 * @param {string} spaceId
 * @returns {string}
 */
function deriveCloudNodeId(origin, spaceId) {
  if (!isSafeTokenString(spaceId)) {
    throw new TypeError('spaceId must be a non-empty string');
  }
  return `cloud:${canonicalOriginHash(origin)}:${spaceId.trim()}`;
}

/**
 * Compute local opaque `TargetKey = sha256(connectionId \0 spaceId \0 endpointId)`.
 * Anchored to immutable `connectionId` so v1 -> v2 tenantId upgrades never break routing.
 * @param {{ connectionId: string, spaceId: string, endpointId: string }} parts
 * @returns {string}
 */
function computeTargetKey(parts) {
  if (!isRecord(parts)) {
    throw new TypeError('computeTargetKey requires an object');
  }
  const { connectionId, spaceId, endpointId } = parts;
  if (!isSafeTokenString(connectionId) || !isSafeTokenString(spaceId) || !isSafeTokenString(endpointId)) {
    throw new TypeError('connectionId, spaceId, and endpointId must be non-empty strings without NUL/CRLF');
  }
  return sha256Hex(`${connectionId}\0${spaceId}\0${endpointId}`);
}

/**
 * Compute renderer-unique `ClientSessionKey = sha256(targetKey \0 nativeSessionId)`.
 * Prevents cross-target native session ID collisions in tabs, drafts, and stores.
 * @param {string} targetKey
 * @param {string} nativeSessionId
 * @returns {string}
 */
function computeClientSessionKey(targetKey, nativeSessionId) {
  if (!isSafeTokenString(targetKey) || !isSafeTokenString(nativeSessionId)) {
    throw new TypeError('targetKey and nativeSessionId must be non-empty strings without NUL/CRLF');
  }
  return sha256Hex(`${targetKey}\0${nativeSessionId}`);
}

/**
 * Compute vault partition key `sha256(origin \0 tenantId \0 userId)`.
 * For v1 servers where `tenantId === null`, encodes empty segment (`origin\0\0userId`).
 * @param {SecurityPartition} partition
 * @returns {string}
 */
function computeSecurityPartitionKey(partition) {
  const checked = validateSecurityPartition(partition);
  if (!checked.ok) {
    throw new TypeError(`Invalid SecurityPartition: ${checked.errors.join('; ')}`);
  }
  const normOrigin = canonicalizeOrigin(checked.value.origin);
  const tenantPart = checked.value.tenantId === null ? '' : checked.value.tenantId;
  return sha256Hex(`${normOrigin}\0${tenantPart}\0${checked.value.userId}`);
}

/**
 * Default conservative (v1-safe) capability set.
 * @param {Partial<CapabilitySet>} [overrides]
 * @returns {CapabilitySet}
 */
function createDefaultCapabilities(overrides = {}) {
  return {
    protocolVersion: overrides.protocolVersion ?? 1,
    sessionReadMode: overrides.sessionReadMode ?? 'legacyFollow',
    stagedRead: overrides.stagedRead === true,
    bots: overrides.bots === true,
    worktrees: overrides.worktrees === true,
    streamingTransfer: overrides.streamingTransfer === true,
    creditsLedger: overrides.creditsLedger === true,
    coldExport: overrides.coldExport === true,
    handoffCert: overrides.handoffCert === true,
    executionSwitches: overrides.executionSwitches === true,
    crossCloudSwitches: overrides.crossCloudSwitches === true,
    peerDeviceSwitches: overrides.peerDeviceSwitches === true,
    deviceTunnelRpc: overrides.deviceTunnelRpc === true,
    createSession: overrides.createSession === true,
    ...(typeof overrides.ensureBlank === 'boolean' ? { ensureBlank: overrides.ensureBlank } : {}),
  };
}

/**
 * Default capabilities for the local Harness desktop runtime.
 * @returns {CapabilitySet}
 */
function createLocalCapabilities() {
  return createDefaultCapabilities({
    protocolVersion: 2,
    sessionReadMode: 'readOpen',
    stagedRead: true,
    bots: true,
    worktrees: true,
    streamingTransfer: true,
    creditsLedger: false,
    coldExport: false,
    handoffCert: true,
    createSession: true,
    ensureBlank: true,
  });
}

/**
 * Validate a `SecurityPartition` (`{ origin, userId, tenantId }`, `tenantId: null` for v1).
 * @param {unknown} input
 * @returns {{ ok: true, value: SecurityPartition } | { ok: false, errors: string[] }}
 */
function validateSecurityPartition(input) {
  if (!isRecord(input)) {
    return { ok: false, errors: ['partition must be a plain object'] };
  }
  /** @type {string[]} */
  const errors = [];
  if (!isSafeTokenString(input.origin)) {
    errors.push('partition.origin must be a non-empty string');
  } else {
    try {
      canonicalizeOrigin(input.origin);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : 'partition.origin is invalid');
    }
  }
  if (!isSafeTokenString(input.userId)) {
    errors.push('partition.userId must be a non-empty string');
  }
  if (input.tenantId !== null && !isSafeTokenString(input.tenantId)) {
    errors.push('partition.tenantId must be null (v1) or a non-empty string (v2)');
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      origin: canonicalizeOrigin(/** @type {string} */ (input.origin)),
      userId: /** @type {string} */ (input.userId).trim(),
      tenantId: input.tenantId === null ? null : /** @type {string} */ (input.tenantId).trim(),
    },
  };
}

/**
 * Validate a canonical `TargetRef`.
 * @param {unknown} input
 * @returns {{ ok: true, value: TargetRef } | { ok: false, errors: string[] }}
 */
function validateTargetRef(input) {
  if (!isRecord(input)) {
    return { ok: false, errors: ['targetRef must be a plain object'] };
  }
  /** @type {string[]} */
  const errors = [];
  if (!isSafeTokenString(input.connectionId)) errors.push('connectionId must be a non-empty string');
  if (typeof input.kind !== 'string' || !VALID_TARGET_KINDS.has(input.kind)) {
    errors.push('kind must be one of local | primary-cloud | peer-device | other-cloud');
  }
  if (!isSafeTokenString(input.providerId)) errors.push('providerId must be a non-empty string');
  if (!isSafeTokenString(input.endpointId)) errors.push('endpointId must be a non-empty string');
  if (!isSafeTokenString(input.nodeId)) errors.push('nodeId must be a non-empty string');
  if (!isSafeTokenString(input.spaceId)) errors.push('spaceId must be a non-empty string');
  if (typeof input.trustTier !== 'string' || !VALID_TRUST_TIERS.has(input.trustTier)) {
    errors.push('trustTier is invalid');
  }
  if (typeof input.computeBilling !== 'string' || !VALID_COMPUTE_BILLING.has(input.computeBilling)) {
    errors.push('computeBilling is invalid');
  }
  if (typeof input.modelBilling !== 'string' || !VALID_MODEL_BILLING.has(input.modelBilling)) {
    errors.push('modelBilling is invalid');
  }
  if (!isSafeTokenString(input.displayName)) errors.push('displayName must be a non-empty string');

  const partCheck = validateSecurityPartition(input.partition);
  if (!partCheck.ok) errors.push(...partCheck.errors);

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: /** @type {TargetRef} */ ({
      connectionId: /** @type {string} */ (input.connectionId).trim(),
      kind: /** @type {TargetKind} */ (input.kind),
      providerId: /** @type {string} */ (input.providerId).trim(),
      endpointId: /** @type {string} */ (input.endpointId).trim(),
      nodeId: /** @type {string} */ (input.nodeId).trim(),
      spaceId: /** @type {string} */ (input.spaceId).trim(),
      partition: /** @type {{ ok: true, value: SecurityPartition }} */ (partCheck).value,
      trustTier: /** @type {TrustTier} */ (input.trustTier),
      computeBilling: /** @type {ComputeBilling} */ (input.computeBilling),
      modelBilling: /** @type {ModelBilling} */ (input.modelBilling),
      displayName: /** @type {string} */ (input.displayName).trim(),
    }),
  };
}

/**
 * Validate a `PlacementRecord`.
 * @param {unknown} input
 * @returns {{ ok: true, value: PlacementRecord } | { ok: false, errors: string[] }}
 */
function validatePlacementRecord(input) {
  if (!isRecord(input)) return { ok: false, errors: ['placementRecord must be a plain object'] };
  /** @type {string[]} */
  const errors = [];
  if (!isSafeTokenString(input.entityId)) errors.push('entityId must be a non-empty string');
  if (typeof input.entityKind !== 'string' || !VALID_ENTITY_KINDS.has(input.entityKind)) {
    errors.push('entityKind must be "session" or "bot"');
  }
  if (typeof input.state !== 'string' || !VALID_PLACEMENT_STATES.has(input.state)) {
    errors.push('state is invalid');
  }
  if (!isNonNegativeInt(input.localGen)) errors.push('localGen must be a non-negative integer');
  if (input.serverEpoch !== null && !isNonNegativeInt(input.serverEpoch)) {
    errors.push('serverEpoch must be null or a non-negative integer');
  }
  if (!isSafeTokenString(input.ownerNodeId)) errors.push('ownerNodeId must be a non-empty string');
  if (typeof input.targetKey !== 'string' || !SHA256_HEX_RE.test(input.targetKey)) {
    errors.push('targetKey must be a 64-char lowercase hex sha256');
  }
  if (input.opId !== null && !isSafeTokenString(input.opId)) errors.push('opId must be null or non-empty string');
  if (!isNonNegativeInt(input.updatedAtMs)) errors.push('updatedAtMs must be a non-negative integer');

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: /** @type {PlacementRecord} */ (/** @type {unknown} */ (input)) };
}

/**
 * Validate `fromGen`/`toGen` monotonicity and node/digest fields for `HandoffCert`.
 * @param {Record<string, unknown>} input
 * @param {string[]} errors
 */
function validateHandoffCertCryptoFields(input, errors) {
  const fromOk = isNonNegativeInt(input.fromGen);
  const toOk = isNonNegativeInt(input.toGen);
  if (!fromOk) errors.push('fromGen must be a non-negative integer');
  if (!toOk) errors.push('toGen must be a non-negative integer');
  if (fromOk && toOk && /** @type {number} */ (input.toGen) <= /** @type {number} */ (input.fromGen)) {
    errors.push('toGen must be strictly greater than fromGen');
  }
  if (!isSafeTokenString(input.srcNodeId)) errors.push('srcNodeId must be a non-empty string');
  if (!isSafeTokenString(input.dstNodeId)) errors.push('dstNodeId must be a non-empty string');
  if (typeof input.rootDigest !== 'string' || !SHA256_HEX_RE.test(input.rootDigest)) {
    errors.push('rootDigest must be a 64-char lowercase hex sha256');
  }
  if (input.prevCertHash !== null && (typeof input.prevCertHash !== 'string' || !SHA256_HEX_RE.test(input.prevCertHash))) {
    errors.push('prevCertHash must be null or a 64-char lowercase hex sha256');
  }
}

/**
 * Validate a v2 owner-signed `HandoffCert`.
 * @param {unknown} input
 * @returns {{ ok: true, value: HandoffCert } | { ok: false, errors: string[] }}
 */
function validateHandoffCert(input) {
  if (!isRecord(input)) return { ok: false, errors: ['handoffCert must be a plain object'] };
  /** @type {string[]} */
  const errors = [];
  if (!isSafeTokenString(input.entityId)) errors.push('entityId must be a non-empty string');
  if (typeof input.entityKind !== 'string' || !VALID_ENTITY_KINDS.has(input.entityKind)) {
    errors.push('entityKind must be "session" or "bot"');
  }
  if (!isSafeTokenString(input.opId)) errors.push('opId must be a non-empty string');
  validateHandoffCertCryptoFields(input, errors);
  if (!isNonNegativeInt(input.issuedAtMs)) errors.push('issuedAtMs must be a non-negative integer');
  if (!isSafeTokenString(input.signature)) errors.push('signature must be a non-empty string');

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: /** @type {HandoffCert} */ (/** @type {unknown} */ (input)) };
}

/**
 * Validate a v1 TLS-authenticated server authority receipt (`V1AuthorityReceipt`).
 * @param {unknown} input
 * @returns {{ ok: true, value: V1AuthorityReceipt } | { ok: false, errors: string[] }}
 */
function validateV1AuthorityReceipt(input) {
  if (!isRecord(input)) return { ok: false, errors: ['v1AuthorityReceipt must be a plain object'] };
  /** @type {string[]} */
  const errors = [];
  if (input.kind !== 'v1-tls-authority') errors.push('kind must be "v1-tls-authority"');
  if (!isSafeTokenString(input.origin)) {
    errors.push('origin must be a non-empty string');
  } else {
    try {
      canonicalizeOrigin(input.origin);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : 'origin is invalid');
    }
  }
  if (!isSafeTokenString(input.spaceId)) errors.push('spaceId must be a non-empty string');
  if (!isSafeTokenString(input.opId)) errors.push('opId must be a non-empty string');
  if (input.terminalState !== 'COMMITTED' && input.terminalState !== 'ABORTED') {
    errors.push('terminalState must be "COMMITTED" or "ABORTED"');
  }
  if (!isNonNegativeInt(input.serverEpoch)) errors.push('serverEpoch must be a non-negative integer');
  if (typeof input.rootDigest !== 'string' || !SHA256_HEX_RE.test(input.rootDigest)) {
    errors.push('rootDigest must be a 64-char lowercase hex sha256');
  }
  if (!isNonNegativeInt(input.receivedAtMs)) errors.push('receivedAtMs must be a non-negative integer');

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: /** @type {V1AuthorityReceipt} */ (/** @type {unknown} */ (input)) };
}

/**
 * Validate a `CapabilitySet`.
 * @param {unknown} input
 * @returns {{ ok: true, value: CapabilitySet } | { ok: false, errors: string[] }}
 */
function validateCapabilities(input) {
  if (!isRecord(input)) return { ok: false, errors: ['capabilities must be a plain object'] };
  /** @type {string[]} */
  const errors = [];
  if (!isNonNegativeInt(input.protocolVersion) || input.protocolVersion < 1) {
    errors.push('protocolVersion must be an integer >= 1');
  }
  if (typeof input.sessionReadMode !== 'string' || !VALID_SESSION_READ_MODES.has(input.sessionReadMode)) {
    errors.push('sessionReadMode must be "readOpen" or "legacyFollow"');
  }
  const boolFields = ['stagedRead', 'bots', 'worktrees', 'streamingTransfer', 'creditsLedger', 'coldExport', 'handoffCert'];
  for (const field of boolFields) {
    if (typeof input[field] !== 'boolean') errors.push(`${field} must be boolean`);
  }
  const optionalBoolFields = ['executionSwitches', 'crossCloudSwitches', 'peerDeviceSwitches', 'deviceTunnelRpc', 'createSession'];
  for (const field of optionalBoolFields) {
    if (input[field] !== undefined && typeof input[field] !== 'boolean') {
      errors.push(`${field} must be boolean when provided`);
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: /** @type {CapabilitySet} */ (/** @type {unknown} */ (input)) };
}

/**
 * Canonical v1 activation readiness predicate (master-plan §2.3-B).
 * @param {{ status?: string, botStateStatus?: string } | null | undefined} activation
 * @param {'local-to-cloud' | 'cloud-to-local'} direction
 * @param {EntityKind} entityKind
 * @param {boolean} localActivatedConfirmed
 * @returns {boolean}
 */
function isV1ActivationReady(activation, direction, entityKind, localActivatedConfirmed) {
  if (direction === 'cloud-to-local') {
    return (activation?.status === 'not-required' || activation?.status === 'activated')
      && localActivatedConfirmed === true;
  }
  if (activation?.status !== 'activated') return false;
  if (entityKind === 'bot' && activation?.botStateStatus !== 'activated') return false;
  return true;
}

module.exports = {
  TARGET_KINDS,
  TRUST_TIERS,
  COMPUTE_BILLING,
  MODEL_BILLING,
  ENTITY_KINDS,
  PLACEMENT_STATES,
  canonicalizeOrigin,
  canonicalOriginHash,
  deriveCloudEndpointId,
  deriveCloudNodeId,
  computeTargetKey,
  computeClientSessionKey,
  computeSecurityPartitionKey,
  createDefaultCapabilities,
  createLocalCapabilities,
  validateSecurityPartition,
  validateTargetRef,
  validatePlacementRecord,
  validateHandoffCert,
  validateV1AuthorityReceipt,
  validateCapabilities,
  isV1ActivationReady,
};
