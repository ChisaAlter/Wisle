'use strict';

/**
 * Unified Data-Plane Loopback Gateway (`EnvironmentGateway`).
 *
 * Security defenses (master-plan §2.4 & Opus 5.6 P1-2):
 * 1. Strictly binds to literal `127.0.0.1:0` (never `localhost` / `0.0.0.0` / `::`).
 * 2. Fail-closed `socket.remoteAddress` verification (`127.0.0.1`, `::1`, `::ffff:127.0.0.1`).
 * 3. Exact literal `Host: 127.0.0.1:<boundPort>` verification -> `403` (blocks DNS rebinding).
 * 4. Per-boot 256-bit CSPRNG `X-Wisle-Gateway-Token` verified via constant-time compare -> `401`.
 * 5. Query-string tokens are strictly forbidden (`401` HTTP / WS close `4001`).
 * 6. Strict `Origin` validation against explicit trusted origins; NEVER emits
 *    `Access-Control-Allow-Origin: *` or `Access-Control-Allow-Credentials: true`.
 * 7. WebSocket upgrade auth via `Sec-WebSocket-Protocol: wisle.v2, wisle-auth.<token>`
 *    echoing ONLY `wisle.v2` in response `Sec-WebSocket-Protocol`.
 * 8. Incoming & outgoing header scrubbing; outer `targetKey`'s `(tenantId, spaceId)`
 *    strictly enforced; all upstream calls use Stage 1 `ssrf-guard` IP-pinned connector.
 * 9. Generation-tagged route table (Vibe Kanban invariant): stale `unregisterTarget`
 *    never evicts a newer live generation.
 */

const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const { URL } = require('node:url');
const { WebSocket, WebSocketServer } = require('ws');
const { canonicalizeOrigin } = require('../../../shared/env-contract/target-ref');
const { constantTimeEqual, readBodyLimited } = require('../../../shared/secret');
const { createCloudError, errorCodeOf } = require('../../crypto-envelope');
const { createScopedAgentPool } = require('../security/ssrf-guard');
const {
  WS_PROTOCOL_V2,
  WS_AUTH_PREFIX,
  RUNTIME_SIGNAL_CODES,
  isExactLoopbackRemote,
  hasForbiddenTokenQuery,
  parseGatewayRoute,
  buildUpstreamUrl,
  scrubIncomingHeaders,
  verifyWsSubprotocolAuth,
  sendJsonError,
  rejectUpgradeSocket,
  resolveGatewayErrorStatus,
  detectRuntimeStateFromResponse,
  trackMuxStreamFrame,
  notifyRuntimeState,
  hasFreshUpstreamAuth,
  buildUpstreamHeadersWithAuth,
  attachWsHeartbeat,
  resolvePinnedUpstream,
  handleUnexpectedWsResponse,
  dispatchPinnedHttp,
} = require('./gateway-http-helpers');

const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 30000;
const MAX_PENDING_WS_MESSAGES = 64;
const DEFAULT_WS_HEARTBEAT_INTERVAL_MS = 25_000;
const DEFAULT_WS_HEARTBEAT_TIMEOUT_MS = 10_000;

/** Process-wide registry of running gateway origins for `guest-network-policy.js`. */
/** @type {Set<string>} */
const activeGatewayOrigins = new Set();

/**
 * Return all currently listening `EnvironmentGateway` loopback origins.
 * Used by `src/main/guest-network-policy.js` to block guest webviews from
 * reaching internal data-plane loopback ports.
 * @returns {string[]}
 */
function getActiveLoopbackOrigins() {
  return [...activeGatewayOrigins];
}

/**
 * @typedef {object} UpstreamAuthRequestContext
 * @property {string} method
 * @property {string} url
 * @property {string} targetKey
 * @property {string} spaceId
 * @property {string | null} tenantId
 * @property {boolean} [forceRefresh]
 * @property {string | null} [rejectedToken]
 *
 * @typedef {object} RuntimeStateNotice
 * @property {string} targetKey
 * @property {number} generationId
 * @property {string} spaceId
 * @property {string} reasonCode
 * @property {'Warming' | 'Sleeping'} connectionState
 *
 * @typedef {object} UpstreamAuthResult
 * @property {string} token
 * @property {'Bearer' | 'DPoP'} [tokenType]
 * @property {string} [dpopProof]
 *
 * @typedef {object} GatewayRouteConfig
 * @property {string} upstreamOrigin
 * @property {string} spaceId
 * @property {string | null} [tenantId]
 * @property {'local' | 'primary-cloud' | 'other-cloud' | 'peer-device'} [kind]
 * @property {number} [protocolVersion]
 * @property {import('../security/ssrf-guard').SsrfPolicy} [ssrfPolicy]
 * @property {import('../security/ssrf-guard').DnsLookupFn} [dnsLookup]
 * @property {(ctx: UpstreamAuthRequestContext) => Promise<UpstreamAuthResult | null> | UpstreamAuthResult | null} [getUpstreamAuth]
 * @property {(ctx: UpstreamAuthRequestContext & { status: number, rejectedToken?: string | null }) => Promise<void> | void} [onAuthRejected]
 * @property {(notice: RuntimeStateNotice) => void} [onRuntimeState]
 * @property {UpstreamAuthResult | null} [upstreamAuth]
 * @property {(subPath: string, search: string, route: InternalRouteEntry) => string} [mapUpstreamPath]
 *
 * @typedef {object} InternalRouteEntry
 * @property {string} targetKey
 * @property {number} generationId
 * @property {string} upstreamOrigin
 * @property {string} spaceId
 * @property {string | null} tenantId
 * @property {'local' | 'primary-cloud' | 'other-cloud' | 'peer-device'} kind
 * @property {number} protocolVersion
 * @property {import('../security/ssrf-guard').SsrfPolicy} ssrfPolicy
 * @property {import('../security/ssrf-guard').DnsLookupFn | undefined} dnsLookup
 * @property {((ctx: UpstreamAuthRequestContext) => Promise<UpstreamAuthResult | null> | UpstreamAuthResult | null) | undefined} getUpstreamAuth
 * @property {((ctx: UpstreamAuthRequestContext & { status: number, rejectedToken?: string | null }) => Promise<void> | void) | undefined} onAuthRejected
 * @property {((notice: RuntimeStateNotice) => void) | undefined} onRuntimeState
 * @property {UpstreamAuthResult | null} upstreamAuth
 * @property {((subPath: string, search: string, route: InternalRouteEntry) => string) | undefined} mapUpstreamPath
 * @property {Set<WebSocket>} activeSockets
 * @property {Set<AbortController>} activeAbortControllers
 * @property {ReturnType<typeof createScopedAgentPool>} agentPool
 *
 * @typedef {object} EnvironmentGatewayOptions
 * @property {string[]} [trustedOrigins]
 * @property {() => string[]} [getTrustedOrigins]
 * @property {number} [maxBodyBytes]
 * @property {number} [upstreamTimeoutMs]
 * @property {number} [wsHeartbeatIntervalMs]
 * @property {number} [wsHeartbeatTimeoutMs]
 * @property {number} [maxPendingWsMessages]
 * @property {(line: string, category?: string) => void} [log]
 */

/**
 * Create a unified `EnvironmentGateway` loopback server.
 * Inert on construction: does not bind any port until `start()` is invoked.
 * @param {EnvironmentGatewayOptions} [options]
 */
function createEnvironmentGateway(options = {}) {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const upstreamTimeoutMs = options.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
  const wsHeartbeatIntervalMs = options.wsHeartbeatIntervalMs ?? DEFAULT_WS_HEARTBEAT_INTERVAL_MS;
  const wsHeartbeatTimeoutMs = options.wsHeartbeatTimeoutMs ?? DEFAULT_WS_HEARTBEAT_TIMEOUT_MS;
  const maxPendingWsMessages = options.maxPendingWsMessages ?? MAX_PENDING_WS_MESSAGES;

  /** @type {Set<string>} */
  const staticTrustedOrigins = new Set();
  for (const raw of options.trustedOrigins || []) {
    try {
      staticTrustedOrigins.add(canonicalizeOrigin(raw));
    } catch {
      // Ignore invalid static origin entries.
    }
  }

  /** @type {Map<string, InternalRouteEntry>} */
  const routes = new Map();
  let nextGenerationId = 0;

  /** @type {http.Server | null} */
  let server = null;
  /** @type {number | null} */
  let boundPort = null;
  /** @type {string | null} */
  let boundOrigin = null;
  /** @type {string} */
  let gatewayToken = crypto.randomBytes(32).toString('base64url');

  // Strictly echo ONLY 'wisle.v2' (never echo any 'wisle-auth.<token>' subprotocol).
  const selectProtocol = (/** @type {Set<string>} */ protocols) => (protocols.has(WS_PROTOCOL_V2) ? WS_PROTOCOL_V2 : false);
  const authWss = new WebSocketServer({ noServer: true, handleProtocols: selectProtocol });
  const rejectQueryTokenWss = new WebSocketServer({ noServer: true, handleProtocols: selectProtocol });

  /** @returns {Set<string>} */
  function getAllowedOrigins() {
    const out = new Set(staticTrustedOrigins);
    if (typeof options.getTrustedOrigins === 'function') {
      for (const item of options.getTrustedOrigins() || []) {
        try {
          out.add(canonicalizeOrigin(item));
        } catch {
          // Ignore malformed dynamic origin.
        }
      }
    }
    return out;
  }

  /**
   * Validate Origin header: absent (`undefined`) is allowed for non-browser callers;
   * an explicitly sent empty `Origin:` (`''`) or untrusted origin is rejected (`403`).
   * @param {string | undefined} rawOrigin
   * @returns {{ ok: true, matchedOrigin: string | null } | { ok: false }}
   */
  function validateOriginHeader(rawOrigin) {
    if (rawOrigin === undefined) {
      return { ok: true, matchedOrigin: null };
    }
    if (rawOrigin.trim() === '') {
      return { ok: false };
    }
    let normalized;
    try {
      normalized = canonicalizeOrigin(rawOrigin);
    } catch {
      return { ok: false };
    }
    if (!getAllowedOrigins().has(normalized)) {
      return { ok: false };
    }
    return { ok: true, matchedOrigin: normalized };
  }

  /**
   * True only while `entry` is still the live generation in `routes` and server is open.
   * @param {InternalRouteEntry} entry
   * @returns {boolean}
   */
  function isRouteEntryLive(entry) {
    return server !== null && routes.get(entry.targetKey) === entry;
  }

  /** @param {InternalRouteEntry} entry */
  function teardownEntryResources(entry) {
    for (const ac of [...entry.activeAbortControllers]) {
      ac.abort();
    }
    entry.activeAbortControllers.clear();
    for (const sock of [...entry.activeSockets]) {
      try { sock.close(1001, 'GATEWAY_ROUTE_CLOSED'); } catch { /* already closed */ }
      try { sock.terminate(); } catch { /* already terminated */ }
    }
    entry.activeSockets.clear();
    entry.agentPool?.destroyAll();
  }

  /**
   * Read optional HTTP request body with bounded limit; returns `undefined` on error
   * (after writing error response) or `null` for bodyless methods.
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   * @param {string} method
   * @param {string | null} allowedOrigin
   * @returns {Promise<Buffer | null | undefined>}
   */
  async function readOptionalRequestBody(req, res, method, allowedOrigin) {
    if (method === 'GET' || method === 'HEAD') return null;
    try {
      return /** @type {Buffer} */ (await readBodyLimited(req, maxBodyBytes, { buffer: true, res }));
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? String(/** @type {{ code?: unknown }} */ (err).code) : '';
      sendJsonError(res, code === 'BODY_TOO_LARGE' ? 413 : 400, code || 'BODY_READ_FAILED', 'Invalid request body', allowedOrigin);
      return undefined;
    }
  }

  /**
   * Handle a single 401 grant eviction & retry for `proxyHttpRequest`.
   * @param {object} ctx
   * @param {http.ServerResponse} ctx.res
   * @param {InternalRouteEntry} ctx.entry
   * @param {Awaited<ReturnType<typeof resolvePinnedUpstream>>} ctx.pinned
   * @param {string} ctx.method
   * @param {Record<string, string>} ctx.baseHeaders
   * @param {{ token: string | null, dpopProof: string | null }} ctx.authInfo
   * @param {Buffer | null} ctx.requestBody
   * @param {boolean} ctx.isSse
   * @param {string | null} ctx.allowedOrigin
   * @param {AbortController} ctx.ac
   * @param {(hdrs: Record<string, string>) => Record<string, string>} ctx.finalizeHeaders
   * @param {() => boolean} ctx.isCancelled
   * @param {() => void} ctx.replay401
   */
  async function retryProxyAfter401(ctx) {
    if (ctx.isCancelled()) {
      sendJsonError(ctx.res, 503, 'GATEWAY_ROUTE_CLOSED', 'Route closed before auth retry', ctx.allowedOrigin);
      return;
    }
    await ctx.entry.onAuthRejected?.({
      method: ctx.method, url: ctx.pinned.parsedUrl.toString(), targetKey: ctx.entry.targetKey,
      spaceId: ctx.entry.spaceId, tenantId: ctx.entry.tenantId, status: 401, rejectedToken: ctx.authInfo.token,
    });
    const nextAuth = await buildUpstreamHeadersWithAuth(
      ctx.entry, ctx.baseHeaders, ctx.pinned.parsedUrl, ctx.method,
      { forceRefresh: true, rejectedToken: ctx.authInfo.token },
    );
    if (!hasFreshUpstreamAuth(ctx.authInfo, nextAuth)) {
      ctx.replay401();
      return;
    }
    if (ctx.isCancelled()) {
      sendJsonError(ctx.res, 503, 'GATEWAY_ROUTE_CLOSED', 'Route closed before auth retry', ctx.allowedOrigin);
      return;
    }
    await dispatchPinnedHttp({
      res: ctx.res, entry: ctx.entry, pinned: ctx.pinned, method: ctx.method,
      upstreamHeaders: ctx.finalizeHeaders(nextAuth.headers), requestBody: ctx.requestBody,
      isSse: ctx.isSse, allowedOrigin: ctx.allowedOrigin, upstreamTimeoutMs, canRetry401: false, ac: ctx.ac,
    });
  }

  /**
   * Forward an authenticated HTTP or SSE request to the pinned upstream target.
   * Retries ONCE on HTTP `401` after evicting/refreshing the data-plane grant,
   * preserves authoritative error statuses, and reports `RUNTIME_*` signals.
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   * @param {InternalRouteEntry} entry
   * @param {string} subPath
   * @param {string} search
   * @param {boolean} isSse
   * @param {string | null} allowedOrigin
   */
  async function proxyHttpRequest(req, res, entry, subPath, search, isSse, allowedOrigin) {
    const method = (req.method || 'GET').toUpperCase();
    const requestBody = await readOptionalRequestBody(req, res, method, allowedOrigin);
    if (requestBody === undefined) return;
    const ac = new AbortController();
    entry.activeAbortControllers.add(ac);
    const onClientClose = () => { if (!res.writableFinished) ac.abort(); };
    res.on('close', onClientClose);
    /** @type {http.Agent | https.Agent | null} */
    let agent = null;
    let agentPooled = false;
    const isCancelled = () => ac.signal.aborted || !isRouteEntryLive(entry) || res.writableEnded;
    const baseHeaders = scrubIncomingHeaders(req.headers);
    const finalizeHeaders = (/** @type {Record<string, string>} */ hdrs) => {
      if (isSse) hdrs.accept = 'text/event-stream';
      if (requestBody && requestBody.length > 0) hdrs['content-length'] = String(requestBody.length);
      else delete hdrs['content-length'];
      return hdrs;
    };
    try {
      const pinned = await resolvePinnedUpstream(buildUpstreamUrl(entry, subPath, search), entry, { pooled: !isSse });
      agent = pinned.agent;
      agentPooled = pinned.pooled;
      if (isCancelled()) {
        sendJsonError(res, 503, 'GATEWAY_ROUTE_CLOSED', 'Route closed before upstream connect', allowedOrigin);
        return;
      }
      const authInfo = await buildUpstreamHeadersWithAuth(entry, baseHeaders, pinned.parsedUrl, method);
      if (isCancelled()) {
        sendJsonError(res, 503, 'GATEWAY_ROUTE_CLOSED', 'Route closed before upstream request', allowedOrigin);
        return;
      }
      const first = await dispatchPinnedHttp({
        res, entry, pinned, method, upstreamHeaders: finalizeHeaders(authInfo.headers), requestBody,
        isSse, allowedOrigin, upstreamTimeoutMs, canRetry401: Boolean(entry.getUpstreamAuth || entry.onAuthRejected), ac,
      });
      if (first.retry401) {
        await retryProxyAfter401({
          res, entry, pinned, method, baseHeaders, authInfo, requestBody,
          isSse, allowedOrigin, ac, finalizeHeaders, isCancelled, replay401: first.replay401,
        });
      }
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? String(/** @type {{ code?: unknown }} */ (err).code) : 'UPSTREAM_CONNECT_FAILED';
      if (RUNTIME_SIGNAL_CODES.has(code)) {
        notifyRuntimeState(entry, { reasonCode: code, connectionState: code === 'RUNTIME_STARTING' ? 'Warming' : 'Sleeping' });
      }
      sendJsonError(res, resolveGatewayErrorStatus(err, code), code, err instanceof Error ? err.message : 'Upstream connect failed', allowedOrigin);
    } finally {
      res.off('close', onClientClose);
      entry.activeAbortControllers.delete(ac);
      if (agent && !agentPooled) agent.destroy();
    }
  }

  /**
   * Handle an incoming HTTP request with strict host, origin, token, and route checks.
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async function handleHttpRequest(req, res) {
    if (!isExactLoopbackRemote(req.socket?.remoteAddress)) {
      sendJsonError(res, 403, 'LOOPBACK_ONLY', 'Non-loopback client address rejected');
      req.socket?.destroy();
      return;
    }
    if (req.headers.host !== `127.0.0.1:${boundPort}`) {
      sendJsonError(res, 403, 'HOST_MISMATCH', 'DNS rebinding protection: Host header must match literal loopback bind');
      return;
    }
    const originCheck = validateOriginHeader(req.headers.origin);
    if (!originCheck.ok) {
      sendJsonError(res, 403, 'ORIGIN_FORBIDDEN', 'Untrusted Origin header rejected');
      return;
    }

    const trustedOrigin = originCheck.matchedOrigin;

    /** @type {URL} */
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', boundOrigin || 'http://127.0.0.1');
    } catch {
      sendJsonError(res, 400, 'INVALID_URL', 'Malformed request URL', trustedOrigin);
      return;
    }
    if (hasForbiddenTokenQuery(parsedUrl)) {
      sendJsonError(res, 401, 'TOKEN_IN_QUERY_FORBIDDEN', 'Gateway tokens are forbidden in query strings', trustedOrigin);
      return;
    }

    if ((req.method || '').toUpperCase() === 'OPTIONS') {
      /** @type {Record<string, string>} */
      const preflight = {
        'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
        'access-control-allow-headers': 'Content-Type, X-Wisle-Gateway-Token, Last-Event-ID',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      };
      if (trustedOrigin) {
        preflight['access-control-allow-origin'] = trustedOrigin;
        preflight.vary = 'Origin';
      }
      res.writeHead(204, preflight);
      res.end();
      return;
    }

    const headerToken = typeof req.headers['x-wisle-gateway-token'] === 'string'
      ? req.headers['x-wisle-gateway-token']
      : '';
    if (!headerToken || !constantTimeEqual(headerToken, gatewayToken)) {
      sendJsonError(res, 401, 'UNAUTHORIZED', 'Missing or invalid X-Wisle-Gateway-Token', trustedOrigin);
      return;
    }

    const routeCheck = parseGatewayRoute(parsedUrl.pathname);
    if (!routeCheck.ok) {
      sendJsonError(res, routeCheck.status, routeCheck.code, 'Invalid gateway route', trustedOrigin);
      return;
    }
    if (routeCheck.routeKind === 'harness-ws') {
      sendJsonError(res, 426, 'UPGRADE_REQUIRED', 'WebSocket upgrade required for remote.mux', trustedOrigin);
      return;
    }

    const entry = routes.get(routeCheck.targetKey);
    if (!entry) {
      sendJsonError(res, 404, 'TARGET_NOT_REGISTERED', `Unknown targetKey: ${routeCheck.targetKey}`, trustedOrigin);
      return;
    }

    await proxyHttpRequest(
      req,
      res,
      entry,
      routeCheck.subPath,
      parsedUrl.search,
      routeCheck.routeKind === 'bots-sse',
      trustedOrigin,
    );
  }

  /**
   * Bridge an authenticated client WebSocket to the SSRF-pinned upstream WebSocket.
   * @param {WebSocket} clientWs
   * @param {http.IncomingMessage} req
   * @param {InternalRouteEntry} entry
   * @param {string} subPath
   * @param {string} search
   */
  async function bridgeWebSocket(clientWs, req, entry, subPath, search) {
    entry.activeSockets.add(clientWs);
    /** @type {Array<{ data: import('ws').RawData, isBinary: boolean }>} */
    const pending = [];
    /** @type {Set<string>} */
    const activeStreamIds = new Set();
    /** @type {WebSocket | null} */
    let upstreamWs = null;
    /** @type {http.Agent | https.Agent | null} */
    let agent = null;
    /** @type {(() => void) | null} */
    let stopHeartbeat = null;

    const cleanup = () => {
      stopHeartbeat?.();
      stopHeartbeat = null;
      activeStreamIds.clear();
      entry.activeSockets.delete(clientWs);
      if (upstreamWs) {
        entry.activeSockets.delete(upstreamWs);
        if (upstreamWs.readyState === WebSocket.OPEN || upstreamWs.readyState === WebSocket.CONNECTING) {
          upstreamWs.close(1000);
        }
      }
      if (agent) {
        agent.destroy();
        agent = null;
      }
    };

    clientWs.on('message', (data, isBinary) => {
      trackMuxStreamFrame(activeStreamIds, data, isBinary, 'client');
      if (upstreamWs && upstreamWs.readyState === WebSocket.OPEN) {
        upstreamWs.send(data, { binary: isBinary });
      } else if (pending.length < maxPendingWsMessages) {
        pending.push({ data, isBinary });
      } else {
        options.log?.(`cloud-v2 WS backpressure limit (${maxPendingWsMessages}) exceeded for ${entry.targetKey}`, 'app');
        if (clientWs.readyState === WebSocket.OPEN) clientWs.close(1008, 'WS_BACKPRESSURE_LIMIT');
        cleanup();
      }
    });
    clientWs.on('close', cleanup);
    clientWs.on('error', cleanup);

    try {
      const pinned = await resolvePinnedUpstream(buildUpstreamUrl(entry, subPath, search), entry, { pooled: false });
      agent = pinned.agent;
      if (!isRouteEntryLive(entry) || clientWs.readyState !== WebSocket.OPEN) {
        if (clientWs.readyState === WebSocket.OPEN) clientWs.close(1001, 'GATEWAY_ROUTE_CLOSED');
        cleanup();
        return;
      }
      const scrubbed = scrubIncomingHeaders(req.headers);
      for (const h of ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-protocol']) delete scrubbed[h];
      const wsAuth = await buildUpstreamHeadersWithAuth(entry, scrubbed, pinned.parsedUrl, 'GET');
      if (!isRouteEntryLive(entry) || clientWs.readyState !== WebSocket.OPEN) {
        if (clientWs.readyState === WebSocket.OPEN) clientWs.close(1001, 'GATEWAY_ROUTE_CLOSED');
        cleanup();
        return;
      }
      const upstreamWsUrl = `${pinned.isHttps ? 'wss:' : 'ws:'}//${pinned.parsedUrl.host}${pinned.parsedUrl.pathname}${pinned.parsedUrl.search}`;
      const ws = new WebSocket(upstreamWsUrl, { agent: pinned.agent, headers: wsAuth.headers, followRedirects: false });
      upstreamWs = ws;
      entry.activeSockets.add(ws);

      ws.on('open', () => {
        for (const frame of pending) if (ws.readyState === WebSocket.OPEN) ws.send(frame.data, { binary: frame.isBinary });
        pending.length = 0;
        stopHeartbeat = attachWsHeartbeat(ws, {
          intervalMs: wsHeartbeatIntervalMs,
          timeoutMs: wsHeartbeatTimeoutMs,
          shouldPing: () => activeStreamIds.size > 0,
          onTimeout: () => {
            options.log?.(`cloud-v2 WS heartbeat timeout for ${entry.targetKey}`, 'app');
            if (clientWs.readyState === WebSocket.OPEN) clientWs.close(1011, 'WS_HEARTBEAT_TIMEOUT');
            try { ws.terminate(); } catch { /* already terminated */ }
            cleanup();
          },
        });
      });
      ws.on('unexpected-response', (_wsReq, wsRes) => {
        handleUnexpectedWsResponse({ ws, wsRes, clientWs, entry, upstreamWsUrl, rejectedToken: wsAuth.token, cleanup });
      });
      ws.on('message', (data, isBinary) => {
        trackMuxStreamFrame(activeStreamIds, data, isBinary, 'upstream');
        if (clientWs.readyState === WebSocket.OPEN) clientWs.send(data, { binary: isBinary });
      });
      ws.on('close', (code, reason) => {
        const reasonStr = reason.toString('utf8').slice(0, 120);
        if (RUNTIME_SIGNAL_CODES.has(reasonStr)) {
          notifyRuntimeState(entry, { reasonCode: reasonStr, connectionState: reasonStr === 'RUNTIME_STARTING' ? 'Warming' : 'Sleeping' });
        }
        const safeCode = code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 ? code : 1000;
        if (clientWs.readyState === WebSocket.OPEN) clientWs.close(safeCode, reasonStr);
        cleanup();
      });
      ws.on('error', (err) => {
        const code = errorCodeOf(err) || 'UPSTREAM_WS_ERROR';
        options.log?.(`cloud-v2 upstream WS error (${code}) for ${entry.targetKey}: ${err instanceof Error ? err.message : String(err)}`, 'app');
        if (clientWs.readyState === WebSocket.OPEN) clientWs.close(1011, code.slice(0, 120));
        cleanup();
      });
    } catch (err) {
      const code = errorCodeOf(err) || 'UPSTREAM_CONNECT_FAILED';
      options.log?.(`cloud-v2 WS bridge connect failed (${code}) for ${entry.targetKey}: ${err instanceof Error ? err.message : String(err)}`, 'app');
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close(1011, code.slice(0, 120));
      cleanup();
    }
  }

  /**
   * Handle HTTP `upgrade` events for WebSocket `/env/:targetKey/api/remote.mux`.
   * @param {http.IncomingMessage} req
   * @param {import('node:stream').Duplex} socket
   * @param {Buffer} head
   */
  function handleUpgrade(req, socket, head) {
    if (!isExactLoopbackRemote(req.socket?.remoteAddress) || req.headers.host !== `127.0.0.1:${boundPort}`) {
      rejectUpgradeSocket(socket, 403, 'Forbidden');
      return;
    }
    if (!validateOriginHeader(req.headers.origin).ok) {
      rejectUpgradeSocket(socket, 403, 'Forbidden');
      return;
    }

    /** @type {URL} */
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', boundOrigin || 'http://127.0.0.1');
    } catch {
      rejectUpgradeSocket(socket, 400, 'Bad Request');
      return;
    }

    if (hasForbiddenTokenQuery(parsedUrl)) {
      rejectQueryTokenWss.handleUpgrade(req, socket, head, (ws) => {
        ws.close(4001, 'TOKEN_IN_QUERY_FORBIDDEN');
      });
      return;
    }

    const routeCheck = parseGatewayRoute(parsedUrl.pathname);
    if (!routeCheck.ok || routeCheck.routeKind !== 'harness-ws') {
      rejectUpgradeSocket(socket, 404, 'Not Found');
      return;
    }
    if (!verifyWsSubprotocolAuth(req.headers['sec-websocket-protocol'], gatewayToken)) {
      rejectUpgradeSocket(socket, 401, 'Unauthorized');
      return;
    }
    const entry = routes.get(routeCheck.targetKey);
    if (!entry) {
      rejectUpgradeSocket(socket, 404, 'Not Found');
      return;
    }

    authWss.handleUpgrade(req, socket, head, (ws) => {
      bridgeWebSocket(ws, req, entry, routeCheck.subPath, parsedUrl.search).catch(() => {
        try { ws.close(1011, 'UPSTREAM_ERROR'); } catch { /* socket already closed */ }
      });
    });
  }

  /**
   * Bind strictly to `127.0.0.1:0` and rotate a fresh 256-bit per-boot gateway token.
   * @returns {Promise<{ origin: string, port: number, gatewayToken: string }>}
   */
  async function start() {
    if (server && boundPort !== null && boundOrigin) {
      return { origin: boundOrigin, port: boundPort, gatewayToken };
    }
    gatewayToken = crypto.randomBytes(32).toString('base64url');
    const srv = http.createServer((req, res) => {
      handleHttpRequest(req, res).catch((err) => {
        sendJsonError(res, 500, 'GATEWAY_INTERNAL_ERROR', err instanceof Error ? err.message : 'Internal error');
      });
    });
    srv.on('upgrade', handleUpgrade);

    await new Promise((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        srv.off('error', reject);
        resolve(undefined);
      });
    });

    const addr = srv.address();
    if (!addr || typeof addr === 'string' || addr.address !== '127.0.0.1') {
      srv.close();
      throw createCloudError('GATEWAY_BIND_FAILED', 'EnvironmentGateway failed to bind strictly to 127.0.0.1');
    }
    server = srv;
    boundPort = addr.port;
    boundOrigin = `http://127.0.0.1:${addr.port}`;
    activeGatewayOrigins.add(boundOrigin);
    options.log?.(`cloud-v2 EnvironmentGateway listening on ${boundOrigin}`, 'app');
    return { origin: boundOrigin, port: boundPort, gatewayToken };
  }

  /** Stop the loopback gateway and tear down all active target connections. */
  async function stop() {
    for (const entry of routes.values()) {
      teardownEntryResources(entry);
    }
    routes.clear();
    if (boundOrigin) activeGatewayOrigins.delete(boundOrigin);
    const srv = server;
    server = null;
    boundPort = null;
    boundOrigin = null;
    if (srv) {
      await new Promise((resolve) => {
        srv.close(() => resolve(undefined));
      });
    }
  }

  /**
   * Register or atomically replace a target route with a monotonically increasing `generationId`.
   * @param {string} targetKey
   * @param {GatewayRouteConfig} cfg
   */
  function registerTarget(targetKey, cfg) {
    if (typeof targetKey !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(targetKey)) {
      throw createCloudError('VALIDATION_ERROR', 'targetKey must be a valid route identifier');
    }
    if (!cfg || typeof cfg.upstreamOrigin !== 'string' || !cfg.spaceId) {
      throw createCloudError('VALIDATION_ERROR', 'registerTarget requires upstreamOrigin and spaceId');
    }
    const upstreamOrigin = canonicalizeOrigin(cfg.upstreamOrigin);
    if (upstreamOrigin === 'local') {
      throw createCloudError('VALIDATION_ERROR', 'upstreamOrigin must be an http(s) URL');
    }

    const previous = routes.get(targetKey);
    const generationId = ++nextGenerationId;
    /** @type {InternalRouteEntry} */
    const entry = {
      targetKey,
      generationId,
      upstreamOrigin,
      spaceId: cfg.spaceId.trim(),
      tenantId: cfg.tenantId === undefined ? null : cfg.tenantId,
      kind: cfg.kind || 'primary-cloud',
      protocolVersion: cfg.protocolVersion ?? 2,
      ssrfPolicy: cfg.ssrfPolicy || {},
      dnsLookup: cfg.dnsLookup,
      getUpstreamAuth: cfg.getUpstreamAuth,
      onAuthRejected: cfg.onAuthRejected,
      onRuntimeState: cfg.onRuntimeState,
      upstreamAuth: cfg.upstreamAuth ?? null,
      mapUpstreamPath: cfg.mapUpstreamPath,
      activeSockets: new Set(),
      activeAbortControllers: new Set(),
      agentPool: createScopedAgentPool(),
    };
    routes.set(targetKey, entry);
    if (previous) teardownEntryResources(previous);
    return {
      targetKey,
      generationId,
      baseUrl: boundOrigin ? `${boundOrigin}/env/${targetKey}` : null,
      wsUrl: boundPort !== null ? `ws://127.0.0.1:${boundPort}/env/${targetKey}/api/remote.mux` : null,
    };
  }

  /**
   * Unregister a target route ONLY if `generationId` matches the current live entry.
   * Vibe Kanban invariant: stale teardown NEVER evicts a newer active generation.
   * @param {string} targetKey
   * @param {number} generationId
   * @returns {{ removed: boolean, stale: boolean, currentGenId: number | null }}
   */
  function unregisterTarget(targetKey, generationId) {
    const existing = routes.get(targetKey);
    if (!existing) return { removed: false, stale: true, currentGenId: null };
    if (existing.generationId !== generationId) {
      return { removed: false, stale: true, currentGenId: existing.generationId };
    }
    routes.delete(targetKey);
    teardownEntryResources(existing);
    return { removed: true, stale: false, currentGenId: null };
  }

  /** @param {string} targetKey */
  function getTargetInfo(targetKey) {
    const entry = routes.get(targetKey);
    if (!entry) return null;
    return {
      targetKey: entry.targetKey,
      generationId: entry.generationId,
      upstreamOrigin: entry.upstreamOrigin,
      spaceId: entry.spaceId,
      tenantId: entry.tenantId,
      kind: entry.kind,
      protocolVersion: entry.protocolVersion,
    };
  }

  return {
    start,
    stop,
    registerTarget,
    unregisterTarget,
    getTargetInfo,
    getOrigin: () => boundOrigin,
    getPort: () => boundPort,
    getGatewayToken: () => gatewayToken,
    getActiveLoopbackOrigins: () => (boundOrigin ? [boundOrigin] : []),
    listTargets: () => [...routes.keys()],
  };
}

module.exports = {
  WS_PROTOCOL_V2,
  WS_AUTH_PREFIX,
  getActiveLoopbackOrigins,
  createEnvironmentGateway,
};
