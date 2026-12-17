'use strict';

/**
 * Pure Harness v4 lineage extraction, `inheritedEventCount` calculation,
 * `subagent/catalog` edge remapping, and restored session header construction
 * for `portable-bundle.js`.
 */

const { createCloudError } = require('./crypto-envelope');

const SAFE_ID_RE = /^[A-Za-z0-9._:@-]{1,128}$/;
const MAX_DELEGATION_DEPTH = 64;
const FORBIDDEN_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const HEADER_ALLOWED_KEYS = new Set([
  'type', 'version', 'id', 'parentSession', 'createdAt', 'cwd',
  'isSeeded', 'origin', 'delegationDepth', 'agentPreset',
]);

/**
 * Validate and copy a `sessionIdMap` into a null-prototype dictionary,
 * blocking prototype pollution keys and non-string or unsafe target IDs.
 * @param {unknown} rawMap
 * @returns {Record<string, string>}
 */
function normalizeSessionIdMap(rawMap) {
  /** @type {Record<string, string>} */
  const safeMap = Object.create(null);
  if (rawMap === undefined || rawMap === null) return safeMap;
  if (typeof rawMap !== 'object' || Array.isArray(rawMap)) {
    throw createCloudError('VALIDATION_ERROR', 'sessionIdMap must be a plain object');
  }
  for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (rawMap))) {
    if (!Object.hasOwn(rawMap, k) || FORBIDDEN_MAP_KEYS.has(k)) continue;
    if (typeof v !== 'string') {
      throw createCloudError('VALIDATION_ERROR', `sessionIdMap[${k}] must be a string`);
    }
    const clean = v.trim();
    if (!clean || !SAFE_ID_RE.test(clean) || clean.includes('..')) {
      throw createCloudError('VALIDATION_ERROR', `sessionIdMap[${k}] contains forbidden characters`);
    }
    safeMap[k] = clean;
  }
  return safeMap;
}

/**
 * Normalize `delegationDepth` within `[0, 64]`. Import uses `strict: true` to reject
 * negative, fractional, or out-of-range depths fail-closed; export clamps non-negative integers.
 * @param {unknown} raw
 * @param {{ strict?: boolean }} [opts]
 * @returns {number}
 */
function normalizeDelegationDepth(raw, opts = {}) {
  if (raw === undefined || raw === null) return 0;
  if (opts.strict) {
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0 || raw > MAX_DELEGATION_DEPTH) {
      throw createCloudError('VALIDATION_ERROR', `Invalid delegationDepth: must be an integer in 0..${MAX_DELEGATION_DEPTH}`);
    }
    return raw;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  return Math.min(MAX_DELEGATION_DEPTH, Math.max(0, Math.trunc(n)));
}

/** @param {Record<string, any>} evt */
function isInheritedSeedMarker(evt) {
  return Boolean(evt && evt.type === 'session/end-seed' && evt.data && evt.data.inherited === true);
}

/**
 * Compute Harness v4's authoritative `inheritedEventCount` from the event stream & header.
 * @param {Array<Record<string, any>>} events
 * @param {boolean} headerIsSeeded
 * @returns {{ inheritedEventCount: number, hasInheritedMarker: boolean }}
 */
function computeInheritedEventCount(events, headerIsSeeded) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (isInheritedSeedMarker(events[i])) {
      return { inheritedEventCount: i, hasInheritedMarker: true };
    }
  }
  const inheritedEventCount = headerIsSeeded && events.length > 0 ? events.length : 0;
  return { inheritedEventCount, hasInheritedMarker: false };
}

/** @param {Record<string, any>} entry */
function extractCatalogChildRecord(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const raw = typeof entry.sessionId === 'string'
    ? entry.sessionId
    : (typeof entry.childSessionId === 'string' ? entry.childSessionId : (typeof entry.id === 'string' ? entry.id : ''));
  const childId = raw.trim();
  if (!childId) return null;
  return {
    sessionId: childId,
    ...(typeof entry.agentId === 'string' && entry.agentId ? { agentId: entry.agentId } : {}),
    ...(typeof entry.name === 'string' && entry.name ? { name: entry.name } : {}),
    ...(typeof entry.status === 'string' && entry.status ? { status: entry.status } : {}),
  };
}

/**
 * Record any subagent catalog child references carried by a single event.
 * @param {Record<string, any>} evt
 * @param {Map<string, Record<string, any>>} byChildId
 */
function collectSubagentCatalogEvent(evt, byChildId) {
  const type = typeof evt?.type === 'string' ? evt.type : '';
  if (type !== 'subagent/catalog' && type !== 'subagent/spawn' && type !== 'subagent/register') return;
  const data = evt.data && typeof evt.data === 'object' ? evt.data : null;
  if (!data) return;
  const entries = Array.isArray(data.entries)
    ? data.entries
    : (Array.isArray(data.children) ? data.children : [data]);
  for (const entry of entries) {
    const rec = extractCatalogChildRecord(entry);
    if (rec) byChildId.set(rec.sessionId, rec);
  }
}

/**
 * Extract subagent catalog child session references from session events.
 * @param {Array<Record<string, any>>} events
 * @returns {Array<Record<string, any>>}
 */
function extractSubagentCatalog(events) {
  /** @type {Map<string, Record<string, any>>} */
  const byChildId = new Map();
  for (const evt of events) {
    collectSubagentCatalogEvent(evt, byChildId);
  }
  return Array.from(byChildId.values());
}

/** @param {any} entry @param {(id: unknown) => any} remapId */
function remapSubagentEntry(entry, remapId) {
  if (!entry || typeof entry !== 'object') return entry;
  return {
    ...entry,
    ...(typeof entry.id === 'string' ? { id: remapId(entry.id) } : {}),
    ...(typeof entry.sessionId === 'string' ? { sessionId: remapId(entry.sessionId) } : {}),
    ...(typeof entry.childSessionId === 'string' ? { childSessionId: remapId(entry.childSessionId) } : {}),
    ...(typeof entry.parentSessionId === 'string' ? { parentSessionId: remapId(entry.parentSessionId) } : {}),
  };
}

/**
 * Remap child & parent session IDs inside `subagent/*` events when `sessionIdMap` is supplied,
 * simultaneously extracting the remapped `subagentCatalog` in a single pass.
 * @param {Array<Record<string, any>>} parsedEvents
 * @param {Record<string, string> | undefined} sessionIdMap
 * @returns {{ serializedLines: string[], subagentCatalog: Array<Record<string, any>> }}
 */
function serializeEventsWithRemap(parsedEvents, sessionIdMap) {
  const safeMap = normalizeSessionIdMap(sessionIdMap);
  const hasRemap = Object.keys(safeMap).length > 0;
  const remapId = (/** @type {unknown} */ id) => (
    typeof id === 'string' && Object.hasOwn(safeMap, id) ? safeMap[id] : id
  );
  /** @type {Map<string, Record<string, any>>} */
  const byChildId = new Map();
  /** @type {string[]} */
  const serializedLines = new Array(parsedEvents.length);
  for (let i = 0; i < parsedEvents.length; i += 1) {
    const evt = parsedEvents[i];
    if (hasRemap && typeof evt.type === 'string' && evt.type.startsWith('subagent/') && evt.data && typeof evt.data === 'object') {
      const nextData = remapSubagentEntry(evt.data, remapId);
      if (Array.isArray(nextData.entries)) nextData.entries = nextData.entries.map((/** @type {any} */ e) => remapSubagentEntry(e, remapId));
      if (Array.isArray(nextData.children)) nextData.children = nextData.children.map((/** @type {any} */ e) => remapSubagentEntry(e, remapId));
      const remappedEvt = { ...evt, data: nextData };
      collectSubagentCatalogEvent(remappedEvt, byChildId);
      serializedLines[i] = JSON.stringify(remappedEvt);
    } else {
      collectSubagentCatalogEvent(evt, byChildId);
      serializedLines[i] = JSON.stringify(evt);
    }
  }
  return { serializedLines, subagentCatalog: Array.from(byChildId.values()) };
}

/** @param {Record<string, any>} lineage @param {{ parentSessionId?: string, sessionIdMap?: Record<string, string> }} lineageOpts */
function resolveRemappedParentSession(lineage, lineageOpts) {
  const safeMap = normalizeSessionIdMap(lineageOpts?.sessionIdMap);
  const rawParent = typeof lineageOpts?.parentSessionId === 'string' && lineageOpts.parentSessionId.trim()
    ? lineageOpts.parentSessionId.trim()
    : (typeof lineage.parentSessionId === 'string' && lineage.parentSessionId.trim()
      ? lineage.parentSessionId.trim()
      : null);
  if (!rawParent) return null;
  const mapped = Object.hasOwn(safeMap, rawParent) ? safeMap[rawParent] : rawParent;
  if (!SAFE_ID_RE.test(mapped) || mapped.includes('..')) {
    throw createCloudError('VALIDATION_ERROR', 'Remapped parentSession contains forbidden characters');
  }
  return mapped;
}

/**
 * Build a Harness v4 compliant restored session header preserving `parentSession`,
 * `isSeeded`, `origin`, `delegationDepth`, and `agentPreset`.
 * @param {Record<string, any>} manifest
 * @param {Array<Record<string, any>>} parsedEvents
 * @param {string} localSessionId
 * @param {string | undefined} resolvedCwd
 * @param {{ parentSessionId?: string, sessionIdMap?: Record<string, string> }} lineageOpts
 * @param {() => number} nowFn
 */
function buildRestoredSessionHeader(manifest, parsedEvents, localSessionId, resolvedCwd, lineageOpts, nowFn) {
  const lineage = manifest.lineage || {};
  const remappedParent = resolveRemappedParentSession(lineage, lineageOpts);
  const seedInfo = computeInheritedEventCount(parsedEvents, Boolean(lineage.isSeeded));
  const restoredIsSeeded = Boolean(lineage.isSeeded)
    && (seedInfo.hasInheritedMarker || (seedInfo.inheritedEventCount === parsedEvents.length && parsedEvents.length > 0));

  /** @type {Record<string, unknown>} */
  const header = {
    type: 'session',
    version: 4,
    id: localSessionId,
    createdAt: Number.isFinite(manifest.createdAtMs) ? Math.trunc(Number(manifest.createdAtMs)) : nowFn(),
    ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
    ...(remappedParent ? { parentSession: remappedParent } : {}),
    isSeeded: restoredIsSeeded,
    ...(lineage.origin === 'subagent' ? { origin: 'subagent' } : {}),
    delegationDepth: normalizeDelegationDepth(lineage.delegationDepth, { strict: true }),
    ...(typeof lineage.agentPreset === 'string' && lineage.agentPreset ? { agentPreset: lineage.agentPreset } : {}),
  };
  for (const key of Object.keys(header)) {
    if (!HEADER_ALLOWED_KEYS.has(key)) throw createCloudError('VALIDATION_ERROR', `Unsupported header key ${key}`);
  }
  return {
    header,
    inheritedEventCount: restoredIsSeeded ? seedInfo.inheritedEventCount : 0,
  };
}

/** @param {Record<string, any>} sanitizedEvt */
function extractEventTitleCandidate(sanitizedEvt) {
  const raw = typeof sanitizedEvt?.data?.title === 'string' ? sanitizedEvt.data.title.trim() : '';
  if (!raw) return null;
  if (sanitizedEvt.type === 'session/title') return { kind: 'title', value: raw };
  if (sanitizedEvt.type === 'session/presentation') return { kind: 'presentation', value: raw };
  return null;
}

module.exports = {
  normalizeSessionIdMap,
  normalizeDelegationDepth,
  computeInheritedEventCount,
  extractSubagentCatalog,
  serializeEventsWithRemap,
  buildRestoredSessionHeader,
  extractEventTitleCandidate,
};
