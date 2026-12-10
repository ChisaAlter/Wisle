'use strict';

/**
 * Pure Harness v4 lineage extraction, `inheritedEventCount` calculation,
 * `subagent/catalog` edge remapping, and restored session header construction
 * for `portable-bundle.js`.
 */

const { createCloudError } = require('./crypto-envelope');

const SAFE_ID_RE = /^[A-Za-z0-9._:@-]{1,128}$/;
const HEADER_ALLOWED_KEYS = new Set([
  'type', 'version', 'id', 'parentSession', 'createdAt', 'cwd',
  'isSeeded', 'origin', 'delegationDepth', 'agentPreset',
]);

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
 * Extract subagent catalog child session references from session events.
 * @param {Array<Record<string, any>>} events
 * @returns {Array<Record<string, any>>}
 */
function extractSubagentCatalog(events) {
  /** @type {Map<string, Record<string, any>>} */
  const byChildId = new Map();
  for (const evt of events) {
    const type = typeof evt?.type === 'string' ? evt.type : '';
    if (type !== 'subagent/catalog' && type !== 'subagent/spawn' && type !== 'subagent/register') continue;
    const data = evt.data && typeof evt.data === 'object' ? evt.data : null;
    if (!data) continue;
    const entries = Array.isArray(data.entries)
      ? data.entries
      : (Array.isArray(data.children) ? data.children : [data]);
    for (const entry of entries) {
      const rec = extractCatalogChildRecord(entry);
      if (rec) byChildId.set(rec.sessionId, rec);
    }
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
 * Remap child & parent session IDs inside `subagent/*` events when `sessionIdMap` is supplied.
 * @param {Array<Record<string, any>>} parsedEvents
 * @param {Record<string, string> | undefined} sessionIdMap
 * @returns {string[]}
 */
function serializeEventsWithRemap(parsedEvents, sessionIdMap) {
  if (!sessionIdMap || typeof sessionIdMap !== 'object' || Object.keys(sessionIdMap).length === 0) {
    return parsedEvents.map((evt) => JSON.stringify(evt));
  }
  const remapId = (/** @type {unknown} */ id) => (typeof id === 'string' && sessionIdMap[id] ? sessionIdMap[id] : id);
  return parsedEvents.map((evt) => {
    if (typeof evt.type !== 'string' || !evt.type.startsWith('subagent/') || !evt.data || typeof evt.data !== 'object') {
      return JSON.stringify(evt);
    }
    const nextData = remapSubagentEntry(evt.data, remapId);
    if (Array.isArray(nextData.entries)) nextData.entries = nextData.entries.map((/** @type {any} */ e) => remapSubagentEntry(e, remapId));
    if (Array.isArray(nextData.children)) nextData.children = nextData.children.map((/** @type {any} */ e) => remapSubagentEntry(e, remapId));
    return JSON.stringify({ ...evt, data: nextData });
  });
}

/** @param {Record<string, any>} lineage @param {{ parentSessionId?: string, sessionIdMap?: Record<string, string> }} lineageOpts */
function resolveRemappedParentSession(lineage, lineageOpts) {
  const rawParent = typeof lineageOpts?.parentSessionId === 'string' && lineageOpts.parentSessionId.trim()
    ? lineageOpts.parentSessionId.trim()
    : (typeof lineage.parentSessionId === 'string' && lineage.parentSessionId.trim()
      ? lineage.parentSessionId.trim()
      : null);
  if (!rawParent) return null;
  const mapped = lineageOpts?.sessionIdMap && typeof lineageOpts.sessionIdMap[rawParent] === 'string'
    ? lineageOpts.sessionIdMap[rawParent].trim()
    : rawParent;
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
    delegationDepth: Number.isFinite(lineage.delegationDepth) ? Math.trunc(Number(lineage.delegationDepth)) : 0,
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

module.exports = {
  computeInheritedEventCount,
  extractSubagentCatalog,
  serializeEventsWithRemap,
  buildRestoredSessionHeader,
};
