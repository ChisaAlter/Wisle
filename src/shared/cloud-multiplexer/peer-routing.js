'use strict';

/**
 * Live-peer virtual ID parsing, peer provenance extraction, and 6-surface
 * self-echo suppression tracker for Wisle's Online-Only Live Federation.
 */

const CLOUD_ID_PREFIX = 'cloud:';
const SPACE_ID_INVALID_RE = /[:/\s\u0000-\u001f\u007f]/;
const PEER_ID_PREFIX = 'peer~';
const PEER_MACHINE_ID_RE = /^mch_[0-9a-f]{32}$/;
const LIVE_PEER_DELETE_SOURCE_ONLY = 'LIVE_PEER_DELETE_SOURCE_ONLY';
const PROVENANCE_KEYS = ['shareSource', 'originMachineId', 'originDeviceId', 'originHostName', 'originPlatform'];

/**
 * @typedef {'session' | 'workspace'} EntityKind
 */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} virtualId */
function decodeCloudIdParts(virtualId) {
  if (typeof virtualId !== 'string' || !virtualId.startsWith(CLOUD_ID_PREFIX)) return null;
  const sep = virtualId.indexOf(':', CLOUD_ID_PREFIX.length);
  if (sep <= CLOUD_ID_PREFIX.length || sep >= virtualId.length - 1) return null;
  const spaceId = virtualId.slice(CLOUD_ID_PREFIX.length, sep);
  const rawId = virtualId.slice(sep + 1);
  if (SPACE_ID_INVALID_RE.test(spaceId) || rawId.length === 0) return null;
  return { backend: /** @type {const} */ ('cloud'), spaceId, rawId };
}

/**
 * Losslessly parse `peer~<machineId>~<localRawId>` by splitting ONLY on the first two `~` delimiters.
 * Validates `<machineId>` against `^mch_[0-9a-f]{32}$` so arbitrary `~` inside `<localRawId>` survives intact.
 * @param {unknown} rawId
 * @returns {{ machineId: string, localRawId: string } | null}
 */
function parsePeerRawId(rawId) {
  if (typeof rawId !== 'string' || !rawId.startsWith(PEER_ID_PREFIX)) return null;
  const sep = rawId.indexOf('~', PEER_ID_PREFIX.length);
  if (sep <= PEER_ID_PREFIX.length || sep >= rawId.length - 1) return null;
  const machineId = rawId.slice(PEER_ID_PREFIX.length, sep);
  const localRawId = rawId.slice(sep + 1);
  if (!PEER_MACHINE_ID_RE.test(machineId) || localRawId.length === 0) return null;
  return { machineId, localRawId };
}

/**
 * Parse a virtualized live-peer ID `cloud:<spaceId>:peer~<machineId>~<localRawId>`.
 * @param {unknown} virtualId
 * @returns {{ backend: 'cloud', spaceId: string, rawId: string, machineId: string, localRawId: string } | null}
 */
function parsePeerVirtualId(virtualId) {
  const decoded = decodeCloudIdParts(virtualId);
  if (!decoded) return null;
  const peer = parsePeerRawId(decoded.rawId);
  if (!peer) return null;
  return {
    backend: 'cloud',
    spaceId: decoded.spaceId,
    rawId: decoded.rawId,
    machineId: peer.machineId,
    localRawId: peer.localRawId,
  };
}

/**
 * Check whether a virtual ID addresses a live-peer entity (`cloud:<spaceId>:peer~<machineId>~<localRawId>`).
 * @param {unknown} virtualId
 * @returns {boolean}
 */
function isPeerVirtualId(virtualId) {
  return parsePeerVirtualId(virtualId) !== null;
}

/** @param {Record<string, unknown>} record */
function extractNestedValues(record) {
  if (isPlainRecord(record.values)) return record.values;
  if (isPlainRecord(record.projections) && isPlainRecord(record.projections.values)) {
    return record.projections.values;
  }
  return null;
}

/**
 * Read peer provenance fields from a session/workspace/projection record.
 * @param {unknown} record
 * @returns {{
 *   shareSource?: string,
 *   originMachineId?: string,
 *   originDeviceId?: string,
 *   originHostName?: string,
 *   originPlatform?: string,
 * }}
 */
function readPeerProvenance(record) {
  if (!isPlainRecord(record)) return {};
  const nested = extractNestedValues(record);
  /** @type {Record<string, string>} */
  const out = {};
  for (const key of PROVENANCE_KEYS) {
    const direct = record[key];
    if (typeof direct === 'string') {
      out[key] = direct;
    } else if (nested && typeof nested[key] === 'string') {
      out[key] = nested[key];
    }
  }
  return out;
}

/**
 * Exact self-echo predicate: returns true ONLY when `shareSource === 'live-peer' && originMachineId === selfMachineId`.
 * NEVER suppresses bare `originMachineId` matches (so promoted `cloud-sandbox` items stay visible).
 * @param {unknown} record
 * @param {unknown} selfMachineId
 * @returns {boolean}
 */
function isLivePeerSelfEcho(record, selfMachineId) {
  if (typeof selfMachineId !== 'string') return false;
  const cleanSelf = selfMachineId.trim();
  if (!cleanSelf) return false;
  const prov = readPeerProvenance(record);
  return prov.shareSource === 'live-peer' && prov.originMachineId === cleanSelf;
}

/**
 * Shared tracker coordinating 6-surface self-echo suppression and live-peer provenance lookup
 * across `workspace/follow`, `session/list`, `session/search`, `session/control`,
 * `sessionStatus/follow`, `$events`, and `transport-mux`.
 * @param {string | (() => string | null | undefined) | null | undefined} [selfMachineIdOption]
 */
function createSelfEchoTracker(selfMachineIdOption) {
  /** @type {Set<string>} */
  const selfEchoSessionIds = new Set();
  /** @type {Set<string>} */
  const selfEchoWorkspaceIds = new Set();
  /** @type {Map<string, { shareSource: 'live-peer', originMachineId?: string, originDeviceId?: string, originHostName?: string, originPlatform?: string, spaceId: string | null }>} */
  const livePeerByKey = new Map();

  const getSelfMachineId = () => {
    const raw = typeof selfMachineIdOption === 'function' ? selfMachineIdOption() : selfMachineIdOption;
    return typeof raw === 'string' ? raw.trim() : '';
  };

  /** @param {EntityKind} kind */
  const echoSetFor = (kind) => (kind === 'workspace' ? selfEchoWorkspaceIds : selfEchoSessionIds);

  /**
   * @param {EntityKind} kind
   * @param {string | undefined} virtualId
   * @param {unknown} record
   */
  const observe = (kind, virtualId, record) => {
    if (!virtualId || !isPlainRecord(record)) return;
    const prov = readPeerProvenance(record);
    const key = `${kind}:${virtualId}`;
    if (prov.shareSource === 'live-peer') {
      livePeerByKey.set(key, {
        shareSource: 'live-peer',
        ...(prov.originMachineId ? { originMachineId: prov.originMachineId } : {}),
        ...(prov.originDeviceId ? { originDeviceId: prov.originDeviceId } : {}),
        ...(prov.originHostName ? { originHostName: prov.originHostName } : {}),
        ...(prov.originPlatform ? { originPlatform: prov.originPlatform } : {}),
        spaceId: decodeCloudIdParts(virtualId)?.spaceId ?? null,
      });
      const selfId = getSelfMachineId();
      if (selfId && prov.originMachineId === selfId) echoSetFor(kind).add(virtualId);
      return;
    }
    if (prov.shareSource !== undefined && prov.shareSource !== 'live-peer') {
      livePeerByKey.delete(key);
      echoSetFor(kind).delete(virtualId);
    }
  };

  /**
   * Decide suppression from explicit provenance on `record` when present.
   * Returns `true`/`false` if conclusive, or `null` to fall back to ID checks.
   * @param {EntityKind} kind
   * @param {string | undefined} virtualId
   * @param {Record<string, unknown>} record
   * @param {string} selfId
   * @returns {boolean | null}
   */
  const decideFromRecord = (kind, virtualId, record, selfId) => {
    const prov = readPeerProvenance(record);
    if (prov.shareSource !== undefined) {
      if (prov.shareSource !== 'live-peer') {
        if (virtualId) {
          livePeerByKey.delete(`${kind}:${virtualId}`);
          echoSetFor(kind).delete(virtualId);
        }
        return false;
      }
      if (virtualId) observe(kind, virtualId, record);
      if (prov.originMachineId === selfId) {
        if (virtualId) echoSetFor(kind).add(virtualId);
        return true;
      }
      return prov.originMachineId ? false : null;
    }
    // Bare `originMachineId` without `shareSource === 'live-peer'` MUST NOT be suppressed.
    return prov.originMachineId ? false : null;
  };

  /**
   * @param {EntityKind} kind
   * @param {string | undefined} virtualId
   * @param {unknown} [record]
   * @returns {boolean}
   */
  const shouldSuppress = (kind, virtualId, record) => {
    const selfId = getSelfMachineId();
    if (!selfId) return false;
    if (isPlainRecord(record)) {
      const decision = decideFromRecord(kind, virtualId, record, selfId);
      if (decision !== null) return decision;
    }
    if (typeof virtualId === 'string' && virtualId.length > 0) {
      if (echoSetFor(kind).has(virtualId)) return true;
      const parsed = parsePeerVirtualId(virtualId);
      if (parsed && parsed.machineId === selfId) {
        echoSetFor(kind).add(virtualId);
        return true;
      }
    }
    return false;
  };

  /** @param {EntityKind} kind @param {string | undefined} virtualId */
  const getLivePeerInfo = (kind, virtualId) => {
    if (typeof virtualId !== 'string' || !virtualId) return null;
    const tracked = livePeerByKey.get(`${kind}:${virtualId}`);
    if (tracked) return tracked;
    const parsed = parsePeerVirtualId(virtualId);
    if (!parsed) return null;
    return {
      shareSource: /** @type {const} */ ('live-peer'),
      originMachineId: parsed.machineId,
      spaceId: parsed.spaceId,
    };
  };

  /** @param {EntityKind} kind @param {string | undefined} virtualId */
  const isLivePeer = (kind, virtualId) => getLivePeerInfo(kind, virtualId) !== null;

  /** @param {EntityKind} kind @param {string} virtualId */
  const remove = (kind, virtualId) => {
    echoSetFor(kind).delete(virtualId);
    livePeerByKey.delete(`${kind}:${virtualId}`);
  };

  /** @param {string} spaceId */
  const clearCloudSpace = (spaceId) => {
    for (const sid of [...selfEchoSessionIds]) {
      if (decodeCloudIdParts(sid)?.spaceId === spaceId) selfEchoSessionIds.delete(sid);
    }
    for (const wid of [...selfEchoWorkspaceIds]) {
      if (decodeCloudIdParts(wid)?.spaceId === spaceId) selfEchoWorkspaceIds.delete(wid);
    }
    for (const [key, info] of [...livePeerByKey.entries()]) {
      if (info.spaceId === spaceId) livePeerByKey.delete(key);
    }
  };

  return {
    getSelfMachineId,
    observe,
    shouldSuppress,
    getLivePeerInfo,
    isLivePeer,
    remove,
    clearCloudSpace,
  };
}

module.exports = {
  LIVE_PEER_DELETE_SOURCE_ONLY,
  createSelfEchoTracker,
  isLivePeerSelfEcho,
  isPeerVirtualId,
  parsePeerRawId,
  parsePeerVirtualId,
};
