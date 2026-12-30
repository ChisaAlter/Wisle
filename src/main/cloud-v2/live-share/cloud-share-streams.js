'use strict';

/**
 * Source-side Live Federation catalog builder (<= 512 KiB deterministic caps),
 * single loopback `/dsh-bots/events?client=external` SSE bridge, and bounded
 * on-demand `stream.{open,item,end,error,cancel}` multiplexer (32-stream cap,
 * 80ms `createChunkCoalescer`, 1 MiB `BACKPRESSURE_OVERFLOW` enforcement).
 */

const { createChunkCoalescer } = require('../../../shared/dshd-mux-sse');
const {
  assertLoopbackHarnessOrigin,
  forwardDshBotsRpc,
  forwardHostRpc,
  sanitizeHarnessCookie,
  slimHostRpcValue,
} = require('../../../shared/dshd-host-tunnel');
const { atomicWriteFileSync } = require('../../../shared/fs-safe');
const {
  assertRegularWriteTarget,
  isPlainObject,
  normalizeServerOrigin,
  readFileNoFollowSync,
} = require('../../crypto-envelope');
const { EXCLUDED_LOCAL_ONLY_CODE } = require('./cloud-share-exclusions');
const {
  buildCatalogBotSummary,
  extractBotsSnapshot,
  rebuildBotSessionsIndex,
} = require('./cloud-share-bot-summary');
const { resolveGitRemoteKeyForDir } = require('./git-remote-key');
const {
  TUNNEL_FRAME_TYPES,
  buildCatalogSyncFrame,
  buildStreamEndFrame,
  buildStreamErrorFrame,
  buildStreamItemFrame,
} = require('./tunnel-protocol');

const MAX_CATALOG_SYNC_BYTES = 512 * 1024;
const MAX_CATALOG_WORKSPACES = 200;
const MAX_CATALOG_SESSIONS = 2000;
const MAX_CATALOG_BOTS = 200;
const MAX_CONCURRENT_STREAMS = 32;
const MAX_STREAM_OUTBOX_BYTES = 1024 * 1024;
const MAX_SINGLE_SNAPSHOT_FRAME_BYTES = 8 * 1024 * 1024;
const DEFAULT_COALESCE_INTERVAL_MS = 80;

const ALLOWED_STREAM_ENDPOINTS = Object.freeze(new Set([
  'session/follow',
  '$events',
  '/dsh-bots/events',
  'workspace/follow',
  'session/control',
  'sessionStatus/follow',
]));

/** @param {unknown} value @returns {value is Record<string, any>} */
function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value @returns {string} */
function cleanStr(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** @param {Record<string, any>} session @returns {number} */
function sessionUpdatedAtMs(session) {
  for (const raw of [session.updatedAtMs, session.updatedAt, session.lastActivityAtMs, session.createdAtMs, session.createdAt]) {
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string' && raw.trim()) {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return 0;
}

/** @param {Record<string, any>} session @returns {Record<string, any>} */
function slimCatalogSessionItem(session) {
  const slimmed = /** @type {{ items: Record<string, any>[] }} */ (
    slimHostRpcValue('session.list', { items: [session] })
  );
  return slimmed?.items?.[0] || session;
}

/**
 * Normalize an ISO timestamp string or epoch ms into a valid ISO 8601 string so
 * `Date.parse(ws.createdAt)` / `Date.parse(ws.updatedAt)` is never `NaN` (BUG-07).
 * @param {unknown} value
 * @param {string} fallbackIso
 * @returns {string}
 */
function normalizeIsoTimestamp(value, fallbackIso) {
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return value.trim();
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  return fallbackIso;
}

/**
 * Extract compact workspace metadata for ephemeral gateway RAM catalog,
 * preserving valid ISO `createdAt`/`updatedAt` (BUG-07) and attaching `gitRemoteKey` (Scheme A).
 * @param {Record<string, any>} ws
 * @param {Set<string>} allowedSessionIds
 * @param {Record<string, unknown>} provenance
 * @param {() => number} [now]
 */
function buildCatalogWorkspaceSummary(ws, allowedSessionIds, provenance, now = () => Date.now()) {
  const workspaceId = cleanStr(ws.workspaceId || ws.id);
  const wsPath = typeof ws.path === 'string' ? ws.path : '';
  const sessionIds = Array.isArray(ws.sessionIds)
    ? ws.sessionIds.filter((id) => typeof id === 'string' && allowedSessionIds.has(id))
    : [];
  const fallbackIso = new Date(now()).toISOString();
  const createdAt = normalizeIsoTimestamp(ws.createdAt ?? ws.createdAtMs ?? ws.updatedAt ?? ws.updatedAtMs, fallbackIso);
  const updatedAt = normalizeIsoTimestamp(ws.updatedAt ?? ws.updatedAtMs ?? createdAt, fallbackIso);
  const explicitKey = cleanStr(ws.gitRemoteKey);
  const gitRemoteKey = explicitKey || (wsPath ? resolveGitRemoteKeyForDir(wsPath) : null);
  return {
    workspaceId,
    title: typeof ws.title === 'string' ? ws.title : (typeof ws.name === 'string' ? ws.name : ''),
    path: wsPath,
    sessionIds,
    createdAt,
    updatedAt,
    ...(gitRemoteKey ? { gitRemoteKey } : {}),
    ...provenance,
  };
}

/**
 * Trim catalog arrays deterministically until JSON byte length <= `maxBytes`.
 * @param {Record<string, any>} frame
 * @param {number} maxBytes
 */
function enforceCatalogByteBudget(frame, maxBytes) {
  let bytes = Buffer.byteLength(JSON.stringify(frame), 'utf8');
  if (bytes <= maxBytes) return frame;
  /** @type {Record<string, any>} */
  const next = {
    ...frame,
    workspaces: frame.workspaces.slice(),
    sessions: frame.sessions.slice(),
    bots: frame.bots.slice(),
    truncated: true,
  };
  while (bytes > maxBytes && next.sessions.length > 0) {
    const dropCount = Math.max(1, Math.ceil(next.sessions.length * 0.2));
    next.sessions.splice(Math.max(0, next.sessions.length - dropCount));
    bytes = Buffer.byteLength(JSON.stringify(next), 'utf8');
  }
  while (bytes > maxBytes && next.bots.length > 0) {
    const dropCount = Math.max(1, Math.ceil(next.bots.length * 0.25));
    next.bots.splice(Math.max(0, next.bots.length - dropCount));
    bytes = Buffer.byteLength(JSON.stringify(next), 'utf8');
  }
  while (bytes > maxBytes && next.workspaces.length > 0) {
    const dropCount = Math.max(1, Math.ceil(next.workspaces.length * 0.25));
    next.workspaces.splice(Math.max(0, next.workspaces.length - dropCount));
    bytes = Buffer.byteLength(JSON.stringify(next), 'utf8');
  }
  const keptSessionIds = new Set(next.sessions.map((/** @type {any} */ s) => cleanStr(s.sessionId || s.id)));
  next.workspaces = next.workspaces.map((/** @type {any} */ w) => ({
    ...w,
    sessionIds: Array.isArray(w.sessionIds) ? w.sessionIds.filter((/** @type {string} */ id) => keptSessionIds.has(id)) : [],
  }));
  next.pinnedSessionIds = (next.pinnedSessionIds || []).filter((/** @type {string} */ id) => keptSessionIds.has(id));
  next.archivedSessionIds = (next.archivedSessionIds || []).filter((/** @type {string} */ id) => keptSessionIds.has(id));
  return next;
}

/** @param {any} exclusionsStore @param {Array<Record<string, any>>} workspaces @param {Array<Record<string, any>>} sessions @param {Array<Record<string, any>>} bots */
function filterVisibleCatalogEntries(exclusionsStore, workspaces, sessions, bots) {
  /** @type {Map<string, Record<string, any>>} */
  const sessionById = new Map();
  for (const s of sessions || []) {
    const sid = cleanStr(s?.sessionId || s?.id);
    if (sid) sessionById.set(sid, s);
  }
  const resolveParentSession = (/** @type {string} */ parentId) => sessionById.get(parentId) || null;
  const visibleWorkspaces = (workspaces || []).filter(
    (w) => isRecord(w) && cleanStr(w.workspaceId || w.id) && !exclusionsStore.isWorkspaceExcluded(w),
  );
  const visibleSessions = (sessions || []).filter((s) => {
    const sid = isRecord(s) ? cleanStr(s.sessionId || s.id) : '';
    return Boolean(sid) && !exclusionsStore.isSessionExcluded({
      sessionId: sid,
      workspaceId: cleanStr(s.workspaceId) || undefined,
      cwd: cleanStr(s.cwd || s.workspacePath || s.path) || undefined,
      botId: cleanStr(s.botId) || undefined,
      parentSessionId: cleanStr(s.parentSessionId) || undefined,
      resolveParentSession,
    });
  }).sort((a, b) => (sessionUpdatedAtMs(b) - sessionUpdatedAtMs(a))
    || cleanStr(a.sessionId || a.id).localeCompare(cleanStr(b.sessionId || b.id)));
  const visibleBots = (bots || []).filter((b) => {
    const bid = isRecord(b) ? cleanStr(b.id || b.botId) : '';
    return Boolean(bid && !exclusionsStore.isBotExcluded(bid));
  });
  return { visibleWorkspaces, visibleSessions, visibleBots };
}

/**
 * Collect all sessionIds claimed by any workspace's `sessionIds` list (BUG-16).
 * @param {Array<Record<string, any>>} workspaces
 * @returns {Set<string>}
 */
function collectClaimedWorkspaceSessionIds(workspaces) {
  /** @type {Set<string>} */
  const claimed = new Set();
  for (const ws of workspaces || []) {
    if (!isRecord(ws) || !Array.isArray(ws.sessionIds)) continue;
    for (const sid of ws.sessionIds) {
      const clean = cleanStr(sid);
      if (clean) claimed.add(clean);
    }
  }
  return claimed;
}

/**
 * Format a session entry for catalog sync/delta.
 * BUG-16: a session is scratch ONLY if it is NOT claimed by any workspace (`claimedSessionIds`
 * or visible `workspaceId`) AND (`!cwd || cwd === scratchCwd`).
 * @param {Record<string, any>} session
 * @param {Set<string>} visibleWorkspaceIds
 * @param {Set<string>} claimedSessionIds
 * @param {string} scratchCwd
 * @param {Record<string, unknown>} provenance
 * @returns {Record<string, any>}
 */
function formatCatalogSession(session, visibleWorkspaceIds, claimedSessionIds, scratchCwd, provenance) {
  const slim = slimCatalogSessionItem(session);
  const sid = cleanStr(slim.sessionId || slim.id);
  const cwd = cleanStr(slim.cwd);
  const wid = cleanStr(slim.workspaceId);
  const isClaimedByWorkspace = Boolean(
    (sid && claimedSessionIds.has(sid))
    || (wid && visibleWorkspaceIds.has(wid)),
  );
  const isScratch = !isClaimedByWorkspace && Boolean(
    !cwd || (scratchCwd && cwd === scratchCwd),
  );
  return {
    ...slim,
    ...(wid && !visibleWorkspaceIds.has(wid) ? { workspaceId: '' } : {}),
    ...(isScratch ? { isScratch: true, ...(scratchCwd ? { scratchCwd } : {}) } : {}),
    ...provenance,
  };
}

/**
 * Filter local workspaces/sessions/bots through `exclusionsStore` and build a bounded
 * `share.catalog_sync` frame (`<= 512 KiB`, max 200 workspaces / 2000 sessions / 200 bots).
 * @param {{
 *   machineId: string,
 *   deviceId?: string | null,
 *   hostName: string,
 *   platform: string,
 *   exclusionsStore: any,
 *   workspaces: Array<Record<string, any>>,
 *   sessions: Array<Record<string, any>>,
 *   bots: Array<Record<string, any>>,
 *   pinnedSessionIds?: string[],
 *   archivedSessionIds?: string[],
 *   scratchCwd?: string,
 *   maxBytes?: number,
 *   maxWorkspaces?: number,
 *   maxSessions?: number,
 *   maxBots?: number,
 *   now?: () => number,
 * }} input
 */
function buildBoundedCatalogSyncFrame(input) {
  const maxBytes = input.maxBytes ?? MAX_CATALOG_SYNC_BYTES;
  const maxWorkspaces = input.maxWorkspaces ?? MAX_CATALOG_WORKSPACES;
  const maxSessions = input.maxSessions ?? MAX_CATALOG_SESSIONS;
  const maxBots = input.maxBots ?? MAX_CATALOG_BOTS;
  const now = typeof input.now === 'function' ? input.now : () => Date.now();
  const scratchCwd = cleanStr(input.scratchCwd);
  const provenance = {
    shareSource: 'live-peer',
    originMachineId: input.machineId,
    ...(cleanStr(input.deviceId) ? { originDeviceId: cleanStr(input.deviceId) } : {}),
    originHostName: input.hostName,
    originPlatform: input.platform,
  };

  const { visibleWorkspaces, visibleSessions, visibleBots } = filterVisibleCatalogEntries(
    input.exclusionsStore, input.workspaces, input.sessions, input.bots,
  );
  const visibleWorkspaceIds = new Set(visibleWorkspaces.map((w) => cleanStr(w.workspaceId || w.id)));
  const claimedSessionIds = collectClaimedWorkspaceSessionIds(input.workspaces);
  const truncated = visibleWorkspaces.length > maxWorkspaces
    || visibleSessions.length > maxSessions
    || visibleBots.length > maxBots;

  const cappedSessions = visibleSessions.slice(0, maxSessions)
    .map((s) => formatCatalogSession(s, visibleWorkspaceIds, claimedSessionIds, scratchCwd, provenance));
  const allowedSessionIds = new Set(cappedSessions.map((s) => cleanStr(s.sessionId || s.id)));
  const cappedWorkspaces = visibleWorkspaces.slice(0, maxWorkspaces)
    .map((w) => buildCatalogWorkspaceSummary(w, allowedSessionIds, provenance, now));
  const cappedBots = visibleBots.slice(0, maxBots).map((b) => buildCatalogBotSummary(b, provenance));

  const frame = buildCatalogSyncFrame({
    machineId: input.machineId,
    ...(cleanStr(input.deviceId) ? { deviceId: cleanStr(input.deviceId) } : {}),
    hostName: input.hostName, platform: input.platform, scratchCwd, generatedAtMs: now(), truncated,
    workspaces: cappedWorkspaces, sessions: cappedSessions, bots: cappedBots,
    pinnedSessionIds: (input.pinnedSessionIds || []).filter((id) => allowedSessionIds.has(id)),
    archivedSessionIds: (input.archivedSessionIds || []).filter((id) => allowedSessionIds.has(id)),
  });
  return enforceCatalogByteBudget(frame, maxBytes);
}

/**
 * Parse SSE chunks from `GET /dsh-bots/events?client=external` into JSON event payloads.
 * @param {string} buffer
 * @returns {{ events: Record<string, any>[], rest: string }}
 */
function parseDshBotsSseBuffer(buffer) {
  let rest = buffer.replace(/\r\n/g, '\n');
  /** @type {Record<string, any>[]} */
  const events = [];
  let boundary = rest.indexOf('\n\n');
  while (boundary !== -1) {
    const block = rest.slice(0, boundary);
    rest = rest.slice(boundary + 2);
    const data = block
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n');
    if (data) {
      try {
        const parsed = JSON.parse(data);
        if (isRecord(parsed)) events.push(parsed);
      } catch {
        /* ignore malformed/heartbeat SSE comment frame */
      }
    }
    boundary = rest.indexOf('\n\n');
  }
  return { events, rest };
}

/**
 * Filter a `/dsh-bots/events` event against `exclusionsStore`.
 * Returns `null` when all referenced bots are excluded or store is corrupt.
 * @param {any} exclusionsStore
 * @param {Record<string, any>} event
 * @returns {Record<string, any> | null}
 */
function filterDshBotsEvent(exclusionsStore, event) {
  if (!isRecord(event) || exclusionsStore.isCorrupt()) return null;
  if (typeof event.botId === 'string' && event.botId.trim() && exclusionsStore.isBotExcluded(event.botId.trim())) {
    return null;
  }
  if (Array.isArray(event.botIds) && event.botIds.length > 0) {
    const kept = event.botIds.filter((id) => typeof id === 'string' && id.trim() && !exclusionsStore.isBotExcluded(id.trim()));
    if (kept.length === 0) return null;
    return { ...event, botIds: kept };
  }
  return event;
}

/**
 * Open a single loopback `GET /dsh-bots/events?client=external` SSE consumer until `signal` aborts.
 * @param {{
 *   origin: string,
 *   cookie?: string | null,
 *   fetchImpl?: typeof fetch,
 *   signal: AbortSignal,
 *   onEvent: (event: Record<string, any>) => void,
 *   onError?: (err: unknown) => void,
 * }} opts
 */
async function consumeDshBotsEventsSse({ origin, cookie, fetchImpl = fetch, signal, onEvent, onError }) {
  const cleanOrigin = assertLoopbackHarnessOrigin(origin);
  const url = new URL('/dsh-bots/events?client=external', `${cleanOrigin}/`);
  /** @type {Record<string, string>} */
  const headers = { Accept: 'text/event-stream', 'Accept-Encoding': 'identity' };
  const pair = sanitizeHarnessCookie(cookie);
  if (pair) headers.Cookie = pair;
  try {
    const res = await fetchImpl(url.href, { method: 'GET', headers, signal, redirect: 'manual' });
    if (!res.ok || !res.body) return;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parsed = parseDshBotsSseBuffer(buffer);
        buffer = parsed.rest;
        for (const ev of parsed.events) onEvent(ev);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  } catch (err) {
    if (!signal.aborted) onError?.(err);
  }
}

/**
 * Extract target `sessionId` from a `session/follow` stream open payload.
 * @param {unknown} payload
 * @returns {string}
 */
function extractFollowSessionId(payload) {
  if (!isRecord(payload)) return '';
  const args = isRecord(payload.args) ? payload.args : payload;
  const req = isRecord(args.request) ? args.request : args;
  const addr = isRecord(req.address) ? req.address : null;
  return cleanStr(
    addr?.childSessionId || addr?.sessionId || req.sessionId || args.sessionId || payload.sessionId,
  );
}

/**
 * Create the on-demand `stream.{open,item,end,error,cancel}` multiplexer over
 * Electron Main's shared loopback `/api/remote.mux` WS and `/dsh-bots/events` SSE.
 * @param {{
 *   exclusionsStore: any,
 *   sharedMux: ReturnType<import('../../approval-monitor/shared-mux').createSharedLoopbackMux>,
 *   sendTunnelFrame: (frame: Record<string, any>) => boolean,
 *   getTunnelBufferedAmount: () => number,
 *   isSharingActive: () => boolean,
 *   resolveSessionContext: (sessionId: string) => Record<string, any> | null,
 *   resolveParentSession: (parentSessionId: string) => Record<string, any> | null,
 *   subscribeBotEvents: (listener: (event: Record<string, any>) => void) => () => void,
 *   maxConcurrentStreams?: number,
 *   maxOutboxBytes?: number,
 *   coalesceIntervalMs?: number,
 *   onPendingApprovalDisconnect?: (sessionIds: string[]) => void,
 * }} deps
 */
function createCloudShareStreamMultiplexer(deps) {
  const maxConcurrentStreams = deps.maxConcurrentStreams ?? MAX_CONCURRENT_STREAMS;
  const maxOutboxBytes = deps.maxOutboxBytes ?? MAX_STREAM_OUTBOX_BYTES;
  const coalesceIntervalMs = deps.coalesceIntervalMs ?? DEFAULT_COALESCE_INTERVAL_MS;

  /**
   * @type {Map<string, {
   *   streamId: string,
   *   endpoint: string,
   *   sessionId: string | null,
   *   seq: number,
   *   coalescer: ReturnType<typeof createChunkCoalescer> | null,
   *   cancelUpstream: () => void,
   * }>}
   */
  const activeStreams = new Map();

  /** @param {string} streamId @param {string} code @param {string} message */
  function failAndRemoveStream(streamId, code, message) {
    const entry = activeStreams.get(streamId);
    if (entry) {
      activeStreams.delete(streamId);
      entry.coalescer?.clear();
      try { entry.cancelUpstream(); } catch { /* ignore */ }
    }
    deps.sendTunnelFrame(buildStreamErrorFrame(streamId, code, message));
  }

  /** @param {unknown} value */
  function sanitizeSessionFollowSnapshot(value) {
    if (!isRecord(value) || !Array.isArray(value.records)) return value;
    const filtered = value.records.filter((r) => !(isRecord(r) && isRecord(r.event) && r.event.type === 'assistant/chunk'));
    return filtered.length === value.records.length ? value : { ...value, records: filtered };
  }

  /** @param {string} streamId @param {unknown} value */
  function emitStreamItemWithBackpressure(streamId, value) {
    const entry = activeStreams.get(streamId);
    if (!entry) return;
    const isSnapshot = entry.endpoint === 'session/follow'
      && isRecord(value)
      && (value.type === 'snapshot' || value.type === 'baseline');
    const outboundValue = isSnapshot ? sanitizeSessionFollowSnapshot(value) : value;
    const frame = buildStreamItemFrame(streamId, outboundValue, ++entry.seq);
    const frameBytes = Buffer.byteLength(JSON.stringify(frame), 'utf8');
    const buffered = deps.getTunnelBufferedAmount();
    const effectiveCap = isSnapshot && buffered === 0
      ? Math.max(maxOutboxBytes, MAX_SINGLE_SNAPSHOT_FRAME_BYTES)
      : maxOutboxBytes;
    if (buffered + frameBytes > effectiveCap) {
      failAndRemoveStream(streamId, 'BACKPRESSURE_OVERFLOW', `Tunnel outbox exceeded ${effectiveCap} bytes`);
      return;
    }
    if (!deps.sendTunnelFrame(frame)) {
      cancelStream(streamId, 'tunnel-send-failed');
    }
  }

  /** @param {Record<string, any>} value @returns {boolean} */
  function shouldForwardEventsStreamItem(value) {
    if (!isRecord(value) || deps.exclusionsStore.isCorrupt()) return false;
    const sessionId = cleanStr(value.agentId || value.sessionId || (Array.isArray(value.args) && isRecord(value.args[0]) ? value.args[0].sessionId : (Array.isArray(value.args) ? value.args[0] : '')));
    if (!sessionId) return true;
    const ctx = deps.resolveSessionContext(sessionId) || { sessionId };
    return !deps.exclusionsStore.isSessionExcluded({ ...ctx, resolveParentSession: deps.resolveParentSession });
  }

  /** @param {string} streamId @param {Record<string, any>} frame */
  function openUpstreamStream(streamId, frame) {
    const endpoint = cleanStr(frame.endpoint);
    if (endpoint === '/dsh-bots/events') {
      const unsub = deps.subscribeBotEvents((ev) => emitStreamItemWithBackpressure(streamId, ev));
      activeStreams.set(streamId, { streamId, endpoint, sessionId: null, seq: 0, coalescer: null, cancelUpstream: unsub });
      return;
    }
    const payload = isRecord(frame.payload)
      ? frame.payload
      : (isRecord(frame.params) ? { args: frame.params } : { args: {} });
    if (endpoint === 'session/follow') {
      const sessionId = extractFollowSessionId(payload);
      if (!sessionId) {
        deps.sendTunnelFrame(buildStreamErrorFrame(streamId, 'VALIDATION_ERROR', 'session/follow requires sessionId'));
        return;
      }
      const ctx = deps.resolveSessionContext(sessionId);
      const excluded = ctx
        ? deps.exclusionsStore.isSessionExcluded({ ...ctx, resolveParentSession: deps.resolveParentSession })
        : (deps.exclusionsStore.isSessionExcluded({ sessionId, resolveParentSession: deps.resolveParentSession })
          || deps.exclusionsStore.load().excludedWorkspaceRealpaths.length > 0
          || deps.exclusionsStore.load().excludedWorkspaceIds.length > 0);
      if (excluded) {
        deps.sendTunnelFrame(buildStreamErrorFrame(streamId, EXCLUDED_LOCAL_ONLY_CODE, 'Session is excluded (local-only)'));
        return;
      }
      const coalescer = createChunkCoalescer({
        intervalMs: coalesceIntervalMs,
        onEmit: (env) => emitStreamItemWithBackpressure(
          streamId,
          env?.payload?.event ? { type: 'event', event: env.payload.event } : (env?.payload?.rawValue ?? env?.payload),
        ),
      });
      const handle = deps.sharedMux.openStream({
        endpoint,
        payload,
        onItem: (value) => {
          if (isRecord(value) && value.type === 'event' && isRecord(value.event) && value.event.type === 'assistant/chunk') {
            coalescer.push({ payload: { type: 'session/event', sessionId, event: value.event } });
          } else {
            coalescer.flush();
            emitStreamItemWithBackpressure(streamId, value);
          }
        },
        onError: (err) => failAndRemoveStream(streamId, cleanStr(err?.code) || 'STREAM_ERROR', cleanStr(err?.message) || 'Upstream stream error'),
        onEnd: () => {
          coalescer.flush();
          activeStreams.delete(streamId);
          deps.sendTunnelFrame(buildStreamEndFrame(streamId, 'upstream-end'));
        },
        onClose: () => failAndRemoveStream(streamId, 'peer/offline', 'Upstream loopback mux closed'),
      });
      activeStreams.set(streamId, { streamId, endpoint, sessionId, seq: 0, coalescer, cancelUpstream: handle.cancel });
      return;
    }

    const unsub = deps.sharedMux.subscribeSharedStream(endpoint, {
      payload,
      onItem: (value) => {
        if (endpoint === '$events' && !shouldForwardEventsStreamItem(value)) return;
        emitStreamItemWithBackpressure(streamId, value);
      },
      onError: (err) => failAndRemoveStream(streamId, cleanStr(err?.code) || 'STREAM_ERROR', cleanStr(err?.message) || 'Shared stream error'),
      onEnd: () => {
        activeStreams.delete(streamId);
        deps.sendTunnelFrame(buildStreamEndFrame(streamId, 'upstream-end'));
      },
    });
    activeStreams.set(streamId, { streamId, endpoint, sessionId: null, seq: 0, coalescer: null, cancelUpstream: unsub });
  }

  /** @param {Record<string, any>} frame */
  function handleStreamFrame(frame) {
    const type = cleanStr(frame?.type);
    const streamId = cleanStr(frame?.streamId);
    if (!streamId) return false;
    if (type === TUNNEL_FRAME_TYPES.STREAM_CANCEL) {
      return cancelStream(streamId, 'peer-cancelled');
    }
    if (type !== TUNNEL_FRAME_TYPES.STREAM_OPEN) return false;
    if (!deps.isSharingActive() || deps.exclusionsStore.isCorrupt()) {
      deps.sendTunnelFrame(buildStreamErrorFrame(streamId, 'CLOUD_SHARE_DISABLED', 'Cloud sharing is disabled or halted'));
      return true;
    }
    const endpoint = cleanStr(frame.endpoint);
    if (!ALLOWED_STREAM_ENDPOINTS.has(endpoint)) {
      deps.sendTunnelFrame(buildStreamErrorFrame(streamId, 'STREAM_ENDPOINT_FORBIDDEN', `Stream endpoint not permitted: ${endpoint || '(empty)'}`));
      return true;
    }
    if (activeStreams.has(streamId)) {
      cancelStream(streamId, 'replaced');
    }
    if (activeStreams.size >= maxConcurrentStreams) {
      deps.sendTunnelFrame(buildStreamErrorFrame(streamId, 'STREAM_LIMIT_EXCEEDED', `Concurrent stream cap (${maxConcurrentStreams}) exceeded`));
      return true;
    }
    try {
      openUpstreamStream(streamId, frame);
    } catch (err) {
      deps.sendTunnelFrame(buildStreamErrorFrame(streamId, 'STREAM_OPEN_FAILED', err instanceof Error ? err.message : String(err)));
    }
    return true;
  }

  /** @param {string} streamId @param {string} [_reason] */
  function cancelStream(streamId, _reason = 'cancelled') {
    const entry = activeStreams.get(streamId);
    if (!entry) return false;
    activeStreams.delete(streamId);
    entry.coalescer?.clear();
    try { entry.cancelUpstream(); } catch { /* ignore */ }
    if (entry.sessionId) deps.onPendingApprovalDisconnect?.([entry.sessionId]);
    return true;
  }

  /** @param {Set<string>} sessionIds */
  function evictSessionStreams(sessionIds) {
    if (!sessionIds || sessionIds.size === 0) return 0;
    let evicted = 0;
    for (const [streamId, entry] of [...activeStreams.entries()]) {
      if (entry.sessionId && sessionIds.has(entry.sessionId)) {
        failAndRemoveStream(streamId, EXCLUDED_LOCAL_ONLY_CODE, 'Session excluded (local-only)');
        evicted += 1;
      }
    }
    return evicted;
  }

  /** @param {string} reason @param {{ notify?: boolean, code?: string, message?: string }} opts */
  function resolveAbortNotification(reason, opts) {
    const defaultNotify = reason === 'cloud-share-disabled' || reason === 'exclusions-corrupt' || reason === 'account-changed';
    const shouldNotify = opts?.notify === true || (opts?.notify !== false && defaultNotify);
    const code = cleanStr(opts?.code) || 'CLOUD_SHARE_DISABLED';
    const fallbackMsg = reason === 'cloud-share-disabled'
      ? 'Cloud sharing has been disabled on this device'
      : `Cloud share stream aborted (${reason})`;
    return { shouldNotify, code, message: cleanStr(opts?.message) || fallbackMsg };
  }

  /**
   * Abort all active streams, emitting explicit `stream.error` frames over an open Account Hub
   * tunnel before tearing down local stream handles when requested or when sharing is disabled/halted.
   * @param {string} [reason]
   * @param {{ notify?: boolean, code?: string, message?: string }} [opts]
   */
  function abortAll(reason = 'disconnected', opts = {}) {
    const entries = [...activeStreams.values()];
    activeStreams.clear();
    const { shouldNotify, code, message } = resolveAbortNotification(reason, opts);
    /** @type {string[]} */
    const activeSessions = [];
    for (const entry of entries) {
      entry.coalescer?.clear();
      if (shouldNotify) {
        try { deps.sendTunnelFrame(buildStreamErrorFrame(entry.streamId, code, message)); } catch { /* ignore closed tunnel */ }
      }
      try { entry.cancelUpstream(); } catch { /* ignore */ }
      if (entry.sessionId) activeSessions.push(entry.sessionId);
    }
    if (activeSessions.length > 0) deps.onPendingApprovalDisconnect?.(activeSessions);
    return { aborted: entries.length, reason, notified: shouldNotify ? entries.length : 0 };
  }

  return {
    handleStreamFrame,
    cancelStream,
    evictSessionStreams,
    abortAll,
    getActiveCount: () => activeStreams.size,
    getActiveSessionIds: () => Array.from(activeStreams.values()).map((e) => e.sessionId).filter(/** @returns {id is string} */ (id) => Boolean(id)),
  };
}

/** @param {string | null | undefined} serverOrigin @param {string | null | undefined} userId @returns {string | null} */
function computeCloudShareOwnerKey(serverOrigin, userId) {
  const cleanUser = cleanStr(userId);
  const rawOrigin = cleanStr(serverOrigin);
  if (!cleanUser || !rawOrigin) return null;
  try { return JSON.stringify([normalizeServerOrigin(rawOrigin), cleanUser]); } catch { return null; }
}

/** Resolve optional Electron `powerSaveBlocker` without hard-requiring Electron in Node tests. @param {any} injected */
function resolvePowerSaveBlocker(injected) {
  if (injected && typeof injected.start === 'function' && typeof injected.stop === 'function') return injected;
  try {
    const electron = require('electron');
    if (electron?.powerSaveBlocker && typeof electron.powerSaveBlocker.start === 'function') return electron.powerSaveBlocker;
  } catch { /* headless / test environment */ }
  return null;
}

/** @param {string} configFilePath */
function loadPersistedCloudShareConfig(configFilePath) {
  const read = readFileNoFollowSync(configFilePath);
  if (read.status === 'ok') {
    try {
      const parsed = JSON.parse(read.text);
      if (isPlainObject(parsed)) {
        return {
          enabled: parsed.enabled === true,
          preventSuspendWhenSharing: parsed.preventSuspendWhenSharing === true,
          cloudShareOwnerKey: cleanStr(parsed.cloudShareOwnerKey) || null,
          updatedAtMs: typeof parsed.updatedAtMs === 'number' && Number.isFinite(parsed.updatedAtMs) ? Math.trunc(parsed.updatedAtMs) : 0,
        };
      }
    } catch { /* Corrupt config falls back safely to default OFF */ }
  }
  return { enabled: false, preventSuspendWhenSharing: false, cloudShareOwnerKey: null, updatedAtMs: 0 };
}

/** @param {string} configFilePath @param {{ enabled: boolean, preventSuspendWhenSharing: boolean, cloudShareOwnerKey: string | null }} next @param {() => number} now */
function savePersistedCloudShareConfig(configFilePath, next, now) {
  const doc = {
    version: 1,
    enabled: Boolean(next.enabled),
    preventSuspendWhenSharing: Boolean(next.preventSuspendWhenSharing),
    cloudShareOwnerKey: next.cloudShareOwnerKey || null,
    updatedAtMs: now(),
  };
  assertRegularWriteTarget(configFilePath);
  atomicWriteFileSync(configFilePath, `${JSON.stringify(doc, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  return doc;
}

/** Fetch fresh workspace/session/bot lists from local loopback Harness. @param {{ origin: string, cookie?: string, fetchImpl?: typeof fetch, WebSocketImpl?: any }} opts */
async function fetchLoopbackCatalogSnapshot({ origin, cookie = '', fetchImpl = fetch, WebSocketImpl }) {
  const [wsRes, sessRes, botsRes] = await Promise.allSettled([
    forwardHostRpc({ origin, method: 'workspace.list', payload: {}, cookie, fetchImpl, WebSocketImpl, wireMode: 'harness' }),
    forwardHostRpc({ origin, method: 'session.list', payload: {}, cookie, fetchImpl, wireMode: 'harness' }),
    forwardDshBotsRpc({ origin, payload: { method: 'bots.list', params: {} }, cookie, fetchImpl, accessMode: 'read' }),
  ]);
  const wsVal = wsRes.status === 'fulfilled' && isPlainObject(wsRes.value) && wsRes.value.ok === true && isPlainObject(wsRes.value.value) ? wsRes.value.value : null;
  const sessVal = sessRes.status === 'fulfilled' && isPlainObject(sessRes.value) && sessRes.value.ok === true && isPlainObject(sessRes.value.value) ? sessRes.value.value : null;
  const { bots, chatsByBot } = extractBotsSnapshot(botsRes.status === 'fulfilled' ? botsRes.value : null);
  return { wsVal, sessVal, bots, chatsByBot };
}

module.exports = {
  MAX_CATALOG_SYNC_BYTES,
  MAX_CATALOG_WORKSPACES,
  MAX_CATALOG_SESSIONS,
  MAX_CATALOG_BOTS,
  buildBoundedCatalogSyncFrame,
  buildCatalogBotSummary,
  buildCatalogWorkspaceSummary,
  collectClaimedWorkspaceSessionIds,
  extractBotsSnapshot,
  rebuildBotSessionsIndex,
  formatCatalogSession,
  filterDshBotsEvent,
  consumeDshBotsEventsSse,
  createCloudShareStreamMultiplexer,
  computeCloudShareOwnerKey,
  resolvePowerSaveBlocker,
  loadPersistedCloudShareConfig,
  savePersistedCloudShareConfig,
  fetchLoopbackCatalogSnapshot,
};
