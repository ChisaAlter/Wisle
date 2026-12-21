'use strict';

/**
 * Stable per-machine Cloud Share identity (`mch_<32-hex>`) and lossless
 * `peer~<machineId>~<localRawId>` / `peer~<machineId>~ws~<localWorkspaceId>`
 * wire ID codecs + strict live-peer self-echo predicate.
 *
 * Lossless invariant: parsing splits ONLY on the first two `~` delimiters and
 * strictly validates `^mch_[0-9a-f]{32}$`, preserving arbitrary `<localRawId>`
 * strings containing `~`, `:`, or `/` without corruption.
 */

const crypto = require('node:crypto');
const path = require('node:path');
const { atomicWriteFileSync } = require('../../shared/fs-safe');
const {
  assertRegularWriteTarget,
  createCloudError,
  isPlainObject,
  readFileNoFollowSync,
} = require('./crypto-envelope');

const MACHINE_ID_FILENAME = 'cloud-share-machine-id.json';
const MACHINE_ID_RE = /^mch_[0-9a-f]{32}$/;
const PEER_PREFIX = 'peer~';
const WORKSPACE_SCOPE_INFIX = 'ws~';

/**
 * True when `value` matches the strict `mch_<32-hex>` machineId format.
 * @param {unknown} value
 * @returns {value is string}
 */
function isValidMachineId(value) {
  return typeof value === 'string' && MACHINE_ID_RE.test(value);
}

/**
 * Generate a fresh `mch_<32-hex>` machine identifier matching
 * `device-store-codec.js`'s `dev_<32-hex>` convention.
 * @returns {string}
 */
function generateMachineId() {
  return `mch_${crypto.randomUUID().replaceAll('-', '').toLowerCase()}`;
}

/**
 * Load the persisted `mch_<32-hex>` machineId from
 * `<userDataDir>/cloud-share-machine-id.json`, or atomically create and persist
 * a new one (`0600`) when missing. Refuses symlinks / non-regular files.
 * @param {string} userDataDir
 * @param {{ now?: () => number }} [options]
 * @returns {string}
 */
function loadOrCreateMachineId(userDataDir, options = {}) {
  if (typeof userDataDir !== 'string' || !userDataDir.trim()) {
    throw createCloudError('VALIDATION_ERROR', 'loadOrCreateMachineId requires userDataDir');
  }
  const filePath = path.join(path.resolve(userDataDir.trim()), MACHINE_ID_FILENAME);
  const read = readFileNoFollowSync(filePath);
  if (read.status === 'unsafe-file') {
    throw read.error || createCloudError('UNSAFE_FILE_TYPE', `Refusing unsafe machineId file: ${filePath}`);
  }
  if (read.status === 'unreadable') {
    throw createCloudError('MACHINE_ID_UNREADABLE', `Unable to read ${MACHINE_ID_FILENAME}`, { cause: read.error });
  }
  if (read.status === 'ok') {
    try {
      const parsed = JSON.parse(read.text);
      if (isPlainObject(parsed) && isValidMachineId(parsed.machineId)) {
        return parsed.machineId;
      }
    } catch {
      // Corrupt JSON falls through to atomic regeneration of a fresh machineId.
    }
  }
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const machineId = generateMachineId();
  const doc = {
    version: 1,
    machineId,
    createdAtMs: now(),
  };
  assertRegularWriteTarget(filePath);
  atomicWriteFileSync(filePath, `${JSON.stringify(doc, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  return machineId;
}

/**
 * Assert a valid lossless raw local identifier (non-empty, non-whitespace-only,
 * no NUL/CR/LF control characters; preserves exact characters including `~`).
 * @param {unknown} rawId
 * @param {string} fieldName
 * @returns {string}
 */
function assertRawLocalId(rawId, fieldName) {
  if (typeof rawId !== 'string' || rawId.trim().length === 0 || /[\0\r\n]/.test(rawId)) {
    throw createCloudError('VALIDATION_ERROR', `${fieldName} must be a non-empty string without control characters`);
  }
  return rawId;
}

/**
 * Encode a local entity ID (session, workspace, bot, group, item, automation, work)
 * into a collision-free peer wire ID: `peer~<machineId>~<localRawId>`.
 * @param {string} machineId
 * @param {string} localRawId
 * @returns {string}
 */
function encodePeerId(machineId, localRawId) {
  if (!isValidMachineId(machineId)) {
    throw createCloudError('VALIDATION_ERROR', `Invalid machineId format: ${String(machineId)}`);
  }
  const safeLocalId = assertRawLocalId(localRawId, 'localRawId');
  return `${PEER_PREFIX}${machineId}~${safeLocalId}`;
}

/**
 * Parse `peer~<machineId>~<localRawId>` by splitting ONLY on the first two `~`
 * delimiters and strictly validating `^mch_[0-9a-f]{32}$`.
 * Arbitrary `<localRawId>` values containing `~` are returned 100% losslessly.
 * @param {unknown} id
 * @returns {{ machineId: string, localRawId: string } | null}
 */
function parsePeerId(id) {
  if (typeof id !== 'string' || !id.startsWith(PEER_PREFIX)) return null;
  const secondDelim = id.indexOf('~', PEER_PREFIX.length);
  if (secondDelim <= PEER_PREFIX.length) return null;
  const machineId = id.slice(PEER_PREFIX.length, secondDelim);
  if (!MACHINE_ID_RE.test(machineId)) return null;
  const localRawId = id.slice(secondDelim + 1);
  if (!localRawId || localRawId.trim().length === 0 || /[\0\r\n]/.test(localRawId)) return null;
  return { machineId, localRawId };
}

/**
 * Encode a zero-session directory file-tree scope ID strictly for
 * `workspaceFileScopeId` / `workspaceFiles.*`: `peer~<machineId>~ws~<localWorkspaceId>`.
 * @param {string} machineId
 * @param {string} localWorkspaceId
 * @returns {string}
 */
function encodePeerWorkspaceFileScopeId(machineId, localWorkspaceId) {
  if (!isValidMachineId(machineId)) {
    throw createCloudError('VALIDATION_ERROR', `Invalid machineId format: ${String(machineId)}`);
  }
  const safeWorkspaceId = assertRawLocalId(localWorkspaceId, 'localWorkspaceId');
  return `${PEER_PREFIX}${machineId}~${WORKSPACE_SCOPE_INFIX}${safeWorkspaceId}`;
}

/**
 * Parse `peer~<machineId>~ws~<localWorkspaceId>` strictly for `workspaceFileScopeId`
 * and `workspaceFiles.*` directory-scope parameters. Never use on ordinary `sessionId`
 * fields (a session whose local ID happens to start with `ws~` must remain a session).
 * @param {unknown} scopeId
 * @returns {{ machineId: string, localWorkspaceId: string } | null}
 */
function parsePeerWorkspaceFileScopeId(scopeId) {
  const parsed = parsePeerId(scopeId);
  if (!parsed || !parsed.localRawId.startsWith(WORKSPACE_SCOPE_INFIX)) return null;
  const localWorkspaceId = parsed.localRawId.slice(WORKSPACE_SCOPE_INFIX.length);
  if (!localWorkspaceId || localWorkspaceId.trim().length === 0 || /[\0\r\n]/.test(localWorkspaceId)) {
    return null;
  }
  return {
    machineId: parsed.machineId,
    localWorkspaceId,
  };
}

/**
 * Strict self-echo predicate across all 6 multiplexer surfaces + Whale Bots list.
 * Returns `true` ONLY when `item?.shareSource === 'live-peer' && item?.originMachineId === selfMachineId`.
 * Never suppresses migrated `cloud-sandbox` assets that merely carry the same `originMachineId`.
 * @param {unknown} item
 * @param {unknown} selfMachineId
 * @returns {boolean}
 */
function isLivePeerSelfEcho(item, selfMachineId) {
  if (!isValidMachineId(selfMachineId)) return false;
  if (!item || typeof item !== 'object') return false;
  const rec = /** @type {Record<string, unknown>} */ (item);
  return rec.shareSource === 'live-peer' && rec.originMachineId === selfMachineId;
}

module.exports = {
  MACHINE_ID_FILENAME,
  MACHINE_ID_RE,
  isValidMachineId,
  generateMachineId,
  loadOrCreateMachineId,
  encodePeerId,
  parsePeerId,
  encodePeerWorkspaceFileScopeId,
  parsePeerWorkspaceFileScopeId,
  isLivePeerSelfEcho,
};
