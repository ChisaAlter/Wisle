'use strict';

/**
 * Pure HTTP/WS security, header-scrubbing, route-parsing, and pinned-upstream
 * helpers for `EnvironmentGateway`.
 */

const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const { URL } = require('node:url');
const { constantTimeEqual } = require('../../../shared/secret');
const { createCloudError } = require('../../crypto-envelope');
const {
  classifyIpAddress,
  assertAllowedIp,
  isLoopbackHostname,
  assertLoopbackOriginAllowed,
  parseAndValidateTargetUrl,
  resolvePinnedAddress,
  resolveProxyUrl,
  createPinnedAgent,
  createProxiedAgent,
} = require('../security/ssrf-guard');
const { assertProxyTargetAllowed } = require('../security/proxy-agent');

const WS_PROTOCOL_V2 = 'wisle.v2';
const WS_AUTH_PREFIX = 'wisle-auth.';

const FORBIDDEN_TOKEN_QUERY_KEYS = new Set([
  'token', 'access_token', 'gateway_token', 'auth', 'auth_token',
  'authorization', 'x-wisle-gateway-token', 'wisle_token', 'api_key',
]);

const SCRUB_INCOMING_HEADERS = new Set([
  'cookie', 'authorization', 'dpop', 'origin', 'referer', 'host',
  'x-wisle-gateway-token', 'x-wisle-runtime-wake', 'x-wisle-tenant-id', 'x-wisle-space-id',
  'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto',
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailers', 'transfer-encoding', 'upgrade',
]);

const SCRUB_OUTGOING_HEADERS = new Set([
  'set-cookie', 'www-authenticate', 'location',
  'access-control-allow-origin', 'access-control-allow-credentials', 'access-control-allow-headers', 'access-control-allow-methods',
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailers', 'transfer-encoding', 'upgrade',
]);

const LOOPBACK_REMOTE_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1', '0:0:0:0:0:0:0:1']);

/**
 * Fail-closed check that `socket.remoteAddress` is a literal loopback address.
 * @param {string | undefined | null} remoteAddress
 * @returns {boolean}
 */
function isExactLoopbackRemote(remoteAddress) {
  if (typeof remoteAddress !== 'string') return false;
  return LOOPBACK_REMOTE_ADDRESSES.has(remoteAddress.trim().toLowerCase());
}

/**
 * True when any query parameter carries a forbidden token/auth key.
 * @param {URL} parsedUrl
 * @returns {boolean}
 */
function hasForbiddenTokenQuery(parsedUrl) {
  for (const key of parsedUrl.searchParams.keys()) {
    if (FORBIDDEN_TOKEN_QUERY_KEYS.has(key.toLowerCase())) {
      return true;
    }
  }
  return false;
}

/**
 * Parse and validate `/env/:targetKey/<subPath>`.
 * Strictly allows ONLY `/api/...`, `/dsh-bots/rpc`, and `/dsh-bots/events`.
 * Rejects path traversal (`..`, NUL, CR/LF).
 * @param {string} pathname
 * @returns {{ ok: true, targetKey: string, subPath: string, routeKind: 'harness-http' | 'harness-ws' | 'bots-rpc' | 'bots-sse' } | { ok: false, status: number, code: string }}
 */
function parseGatewayRoute(pathname) {
  if (/[\0\r\n\\]/.test(pathname)) {
    return { ok: false, status: 400, code: 'INVALID_PATH' };
  }
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return { ok: false, status: 400, code: 'INVALID_PATH_ENCODING' };
  }
  if (/[\0\r\n\\]/.test(decoded)) {
    return { ok: false, status: 400, code: 'INVALID_PATH' };
  }
  if (decoded.split(/[/\\]/).some((seg) => seg === '..' || seg === '.')) {
    return { ok: false, status: 400, code: 'PATH_TRAVERSAL_BLOCKED' };
  }
  const match = /^\/env\/([A-Za-z0-9._-]{1,128})(\/.*)$/.exec(pathname);
  if (!match) {
    return { ok: false, status: 404, code: 'ROUTE_NOT_FOUND' };
  }
  const targetKey = match[1];
  const subPath = match[2];

  if (subPath === '/api/remote.mux') {
    return { ok: true, targetKey, subPath, routeKind: 'harness-ws' };
  }
  if (subPath.startsWith('/api/')) {
    return { ok: true, targetKey, subPath, routeKind: 'harness-http' };
  }
  if (subPath === '/dsh-bots/rpc') {
    return { ok: true, targetKey, subPath, routeKind: 'bots-rpc' };
  }
  if (subPath === '/dsh-bots/events') {
    return { ok: true, targetKey, subPath, routeKind: 'bots-sse' };
  }
  return { ok: false, status: 404, code: 'ROUTE_NOT_ALLOWED' };
}

/**
 * Resolve upstream path for a validated gateway subPath.
 * @param {import('./environment-gateway').InternalRouteEntry} entry
 * @param {string} subPath
 * @param {string} search
 * @returns {string}
 */
function buildUpstreamUrl(entry, subPath, search) {
  if (typeof entry.mapUpstreamPath === 'function') {
    const mapped = entry.mapUpstreamPath(subPath, search, entry);
    return `${entry.upstreamOrigin}${mapped}`;
  }
  if (entry.kind === 'local') {
    return `${entry.upstreamOrigin}${subPath}${search}`;
  }
  return `${entry.upstreamOrigin}/spaces/${encodeURIComponent(entry.spaceId)}${subPath}${search}`;
}

/**
 * Scrub forbidden incoming client headers before forwarding to upstream.
 * @param {import('node:http').IncomingHttpHeaders} incoming
 * @returns {Record<string, string>}
 */
function scrubIncomingHeaders(incoming) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [rawKey, rawVal] of Object.entries(incoming || {})) {
    const key = rawKey.toLowerCase();
    if (SCRUB_INCOMING_HEADERS.has(key)) continue;
    if (key.startsWith('x-wisle-trusted-') || key.startsWith('x-wisle-internal-')) continue;
    if (Array.isArray(rawVal)) out[key] = rawVal.join(', ');
    else if (typeof rawVal === 'string') out[key] = rawVal;
  }
  return out;
}

/**
 * Scrub sensitive or hop-by-hop headers from upstream response before writing to renderer.
 * @param {import('node:http').IncomingHttpHeaders} upstream
 * @param {{ isSse: boolean, allowedOrigin: string | null }} opts
 * @returns {Record<string, string>}
 */
function buildSafeResponseHeaders(upstream, { isSse, allowedOrigin }) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [rawKey, rawVal] of Object.entries(upstream || {})) {
    const key = rawKey.toLowerCase();
    if (SCRUB_OUTGOING_HEADERS.has(key)) continue;
    if (Array.isArray(rawVal)) out[key] = rawVal.join(', ');
    else if (typeof rawVal === 'string') out[key] = rawVal;
  }
  out['x-content-type-options'] = 'nosniff';
  out['cache-control'] = isSse ? 'no-cache, no-transform' : 'no-store';
  if (isSse) {
    out['content-type'] = 'text/event-stream; charset=utf-8';
    out['x-accel-buffering'] = 'no';
  }
  if (allowedOrigin) {
    // Never emit '*' and never emit Access-Control-Allow-Credentials: true.
    out['access-control-allow-origin'] = allowedOrigin;
    out.vary = 'Origin';
  }
  return out;
}

/**
 * Parse `Sec-WebSocket-Protocol` header into trimmed non-empty entries.
 * @param {string | string[] | undefined} header
 * @returns {string[]}
 */
function parseWsProtocols(header) {
  const raw = Array.isArray(header) ? header.join(',') : (typeof header === 'string' ? header : '');
  return raw
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

/**
 * Verify WebSocket upgrade subprotocols require `wisle.v2` and valid `wisle-auth.<token>`.
 * @param {string | string[] | undefined} header
 * @param {string} gatewayToken
 * @returns {boolean}
 */
function verifyWsSubprotocolAuth(header, gatewayToken) {
  const protocols = parseWsProtocols(header);
  if (!protocols.includes(WS_PROTOCOL_V2)) return false;
  const authEntry = protocols.find((p) => p.startsWith(WS_AUTH_PREFIX));
  if (!authEntry) return false;
  const candidateToken = authEntry.slice(WS_AUTH_PREFIX.length);
  return candidateToken.length > 0 && constantTimeEqual(candidateToken, gatewayToken);
}

/**
 * Write a minimal JSON error response without leaking CORS wildcards or credentials.
 * Emits `Access-Control-Allow-Origin` ONLY when `allowedOrigin` is a verified trusted
 * origin (never on 403 ORIGIN_FORBIDDEN, never '*', never ACAC: true).
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {string} code
 * @param {string} message
 * @param {string | null} [allowedOrigin]
 */
function sendJsonError(res, status, code, message, allowedOrigin = null) {
  if (res.headersSent || res.writableEnded) return;
  const payload = JSON.stringify({ error: { code, message } });
  /** @type {Record<string, string>} */
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(payload)),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  };
  if (allowedOrigin) {
    headers['access-control-allow-origin'] = allowedOrigin;
    headers.vary = 'Origin';
  }
  res.writeHead(status, headers);
  res.end(payload);
}

/**
 * Reject a raw HTTP upgrade socket with a plain HTTP status response.
 * @param {import('node:stream').Duplex} socket
 * @param {number} status
 * @param {string} reason
 */
function rejectUpgradeSocket(socket, status, reason) {
  if (!socket.destroyed && socket.writable) {
    socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }
  socket.destroy();
}

const RUNTIME_SIGNAL_CODES = new Set([
  'RUNTIME_NOT_RUNNING',
  'RUNTIME_STOPPED',
  'RUNTIME_STARTING',
  'RUNTIME_SLEEPING',
]);

/**
 * Map a pre-header gateway error to its authoritative HTTP status instead of
 * collapsing auth, scope, and readiness errors to `502`.
 * @param {unknown} err
 * @param {string} code
 * @returns {number}
 */
function resolveGatewayErrorStatus(err, code) {
  if (err && typeof err === 'object' && 'status' in err) {
    const raw = /** @type {{ status?: unknown }} */ (err).status;
    if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 400 && raw <= 599) return raw;
  }
  if (code.startsWith('SSRF_')) return 403;
  if (['UNAUTHORIZED', 'AUTH_REQUIRED', 'AUTH_EXPIRED', 'INVALID_GRANT', 'DEVICE_REVOKED', 'AUTH_REVOKED', 'TOKEN_EXPIRED'].includes(code)) return 401;
  if (['FORBIDDEN', 'SPACE_ACCESS_DENIED', 'TOKEN_SCOPE_MISMATCH', 'ORIGIN_FORBIDDEN', 'INSUFFICIENT_CREDITS'].includes(code)) return 403;
  if (['RUNTIME_NOT_RUNNING', 'RUNTIME_STOPPED', 'RUNTIME_STARTING', 'RUNTIME_SLEEPING', 'MODEL_CATALOG_NOT_READY', 'SESSION_NOT_READY', 'GATEWAY_ROUTE_CLOSED', 'SERVICE_UNAVAILABLE'].includes(code)) return 503;
  if (['UPSTREAM_TIMEOUT', 'SSRF_TIMEOUT', 'SSRF_CONNECT_TIMEOUT', 'ETIMEDOUT'].includes(code)) return 504;
  return 502;
}

/**
 * @param {string} raw
 * @returns {{ reasonCode: string, connectionState: 'Warming' | 'Sleeping' } | null}
 */
function parseRuntimeStateHeaderValue(raw) {
  const upper = raw.trim().toUpperCase();
  if (RUNTIME_SIGNAL_CODES.has(upper)) {
    return { reasonCode: upper, connectionState: upper === 'RUNTIME_STARTING' ? 'Warming' : 'Sleeping' };
  }
  if (upper === 'SLEEPING' || upper === 'STOPPED') {
    return { reasonCode: upper === 'SLEEPING' ? 'RUNTIME_SLEEPING' : 'RUNTIME_STOPPED', connectionState: 'Sleeping' };
  }
  if (upper === 'STARTING' || upper === 'WARMING') {
    return { reasonCode: 'RUNTIME_STARTING', connectionState: 'Warming' };
  }
  return null;
}

/**
 * @param {Buffer} body
 * @returns {{ reasonCode: string, connectionState: 'Warming' | 'Sleeping' } | null}
 */
function parseRuntimeStateBody(body) {
  try {
    const parsed = /** @type {Record<string, unknown>} */ (JSON.parse(body.toString('utf8')));
    const nested = parsed?.error && typeof parsed.error === 'object'
      ? /** @type {Record<string, unknown>} */ (parsed.error)
      : null;
    const code = typeof nested?.code === 'string'
      ? nested.code
      : (typeof parsed?.code === 'string' ? parsed.code : '');
    if (RUNTIME_SIGNAL_CODES.has(code)) {
      return { reasonCode: code, connectionState: code === 'RUNTIME_STARTING' ? 'Warming' : 'Sleeping' };
    }
  } catch {
    // Non-JSON error body.
  }
  return null;
}

/**
 * Extract an upstream runtime state code (`RUNTIME_NOT_RUNNING` / `STOPPED` /
 * `STARTING` / `SLEEPING`) from response headers or a small JSON error body.
 * @param {import('node:http').IncomingHttpHeaders | Record<string, unknown>} headers
 * @param {Buffer | null} [body]
 * @returns {{ reasonCode: string, connectionState: 'Warming' | 'Sleeping' } | null}
 */
function detectRuntimeStateFromResponse(headers, body = null) {
  const headerCode = headers['x-wisle-reason-code'] ?? headers['x-wisle-runtime-state'];
  const rawHeader = Array.isArray(headerCode) ? headerCode[0] : headerCode;
  if (typeof rawHeader === 'string') {
    const fromHeader = parseRuntimeStateHeaderValue(rawHeader);
    if (fromHeader) return fromHeader;
  }
  return body && body.length > 0 ? parseRuntimeStateBody(body) : null;
}

/**
 * Convert `ws` `RawData` (`Buffer | ArrayBuffer | Buffer[] | ArrayBufferView`) to UTF-8 text.
 * @param {import('ws').RawData} data
 * @returns {string}
 */
function rawDataToUtf8(data) {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return String(data);
}

/**
 * Track open multiplexed stream IDs on a bridged `/api/remote.mux` WebSocket so
 * the 25s ping/pong heartbeat only runs while at least one stream is active.
 * @param {Set<string>} activeStreamIds
 * @param {import('ws').RawData} data
 * @param {boolean} isBinary
 * @param {'client' | 'upstream'} direction
 */
function trackMuxStreamFrame(activeStreamIds, data, isBinary, direction) {
  if (isBinary) return;
  const text = rawDataToUtf8(data);
  if (!text.startsWith('{')) return;
  try {
    const frame = /** @type {Record<string, unknown>} */ (JSON.parse(text));
    const streamId = typeof frame.streamId === 'string' ? frame.streamId : '';
    if (!streamId) return;
    if (direction === 'client') {
      if (frame.type === 'open') activeStreamIds.add(streamId);
      else if (frame.type === 'cancel') activeStreamIds.delete(streamId);
    } else if (frame.type === 'end' || frame.type === 'error') {
      activeStreamIds.delete(streamId);
    }
  } catch {
    // Non-JSON frame.
  }
}

/**
 * Emit optional `entry.onRuntimeState` signal for runtime sleep/warming codes.
 * @param {import('./environment-gateway').InternalRouteEntry} entry
 * @param {{ reasonCode: string, connectionState: 'Warming' | 'Sleeping' } | null} signal
 */
function notifyRuntimeState(entry, signal) {
  if (!signal || typeof entry.onRuntimeState !== 'function') return;
  try {
    entry.onRuntimeState({
      targetKey: entry.targetKey,
      generationId: entry.generationId,
      spaceId: entry.spaceId,
      reasonCode: signal.reasonCode,
      connectionState: signal.connectionState,
    });
  } catch {
    // Never let observer callbacks interrupt gateway forwarding.
  }
}

/**
 * Resolve upstream auth (supplying per-request `{ method, url, targetKey, spaceId, tenantId, forceRefresh }`
 * for DPoP proofs and 401 grant eviction) and attach authoritative `(tenantId, spaceId)` headers.
 * @param {import('./environment-gateway').InternalRouteEntry} entry
 * @param {Record<string, string>} baseHeaders
 * @param {URL} upstreamUrl
 * @param {string} [method]
 * @param {{ forceRefresh?: boolean, rejectedToken?: string | null }} [opts]
 * @returns {Promise<{ headers: Record<string, string>, token: string | null, dpopProof: string | null }>}
 */
async function buildUpstreamHeadersWithAuth(entry, baseHeaders, upstreamUrl, method = 'GET', opts = {}) {
  /** @type {Record<string, string>} */
  const headers = { ...baseHeaders, host: upstreamUrl.host };
  headers['x-wisle-space-id'] = entry.spaceId;
  // V2 wakes via the explicit, scoped control-plane operation. A background
  // catalog refresh or a reconnect must never restart a stopped runtime.
  if (entry.protocolVersion >= 2) headers['x-wisle-runtime-wake'] = 'never';
  if (typeof entry.tenantId === 'string' && entry.tenantId.length > 0) {
    headers['x-wisle-tenant-id'] = entry.tenantId;
  }
  const auth = typeof entry.getUpstreamAuth === 'function'
    ? await entry.getUpstreamAuth({
      method,
      url: upstreamUrl.toString(),
      targetKey: entry.targetKey,
      spaceId: entry.spaceId,
      tenantId: entry.tenantId,
      ...(opts.forceRefresh ? { forceRefresh: true } : {}),
      ...(opts.rejectedToken ? { rejectedToken: opts.rejectedToken } : {}),
    })
    : entry.upstreamAuth;
  let token = null;
  let dpopProof = null;
  if (auth && typeof auth.token === 'string' && auth.token.length > 0) {
    token = auth.token;
    const scheme = auth.tokenType === 'DPoP' ? 'DPoP' : 'Bearer';
    headers.authorization = `${scheme} ${auth.token}`;
    if (auth.dpopProof) {
      dpopProof = auth.dpopProof;
      headers.dpop = auth.dpopProof;
    }
  }
  return { headers, token, dpopProof };
}

/**
 * Check whether a refreshed auth credential differs from the rejected one
 * using constant-time comparisons to satisfy secret-timing hygiene.
 * @param {{ token: string | null, dpopProof: string | null }} prev
 * @param {{ token: string | null, dpopProof: string | null }} next
 */
function hasFreshUpstreamAuth(prev, next) {
  if (!next.token) return false;
  const sameToken = Boolean(prev.token && constantTimeEqual(next.token, prev.token));
  const sameProof = prev.dpopProof === next.dpopProof
    || Boolean(prev.dpopProof && next.dpopProof && constantTimeEqual(next.dpopProof, prev.dpopProof));
  return !(sameToken && sameProof);
}

/**
 * Backward-compatible wrapper returning headers only.
 * @param {import('./environment-gateway').InternalRouteEntry} entry
 * @param {Record<string, string>} baseHeaders
 * @param {URL} upstreamUrl
 * @param {string} [method]
 * @returns {Promise<Record<string, string>>}
 */
async function buildUpstreamHeaders(entry, baseHeaders, upstreamUrl, method = 'GET') {
  return (await buildUpstreamHeadersWithAuth(entry, baseHeaders, upstreamUrl, method)).headers;
}

/**
 * Attach ping/pong heartbeat watchdog to an open upstream WebSocket.
 * Skips pings when `shouldPing()` returns `false` so idle sockets with zero
 * active streams do not keep sleeping-eligible cloud sandboxes awake.
 * @param {import('ws').WebSocket} ws
 * @param {{ intervalMs: number, timeoutMs: number, onTimeout: () => void, shouldPing?: () => boolean }} opts
 * @returns {() => void}
 */
function attachWsHeartbeat(ws, { intervalMs, timeoutMs, onTimeout, shouldPing }) {
  /** @type {ReturnType<typeof setInterval> | null} */
  let interval = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timeout = null;

  const clearTimeoutOnly = () => {
    if (timeout !== null) { clearTimeout(timeout); timeout = null; }
  };
  const clear = () => {
    if (interval !== null) { clearInterval(interval); interval = null; }
    clearTimeoutOnly();
  };

  ws.on('pong', clearTimeoutOnly);

  if (intervalMs > 0) {
    interval = setInterval(() => {
      if (ws.readyState !== 1) return;
      if (typeof shouldPing === 'function' && !shouldPing()) {
        clearTimeoutOnly();
        return;
      }
      try { ws.ping(); } catch { return; }
      if (timeout === null && timeoutMs > 0) {
        timeout = setTimeout(() => {
          timeout = null;
          onTimeout();
        }, timeoutMs);
        timeout.unref?.();
      }
    }, intervalMs);
    interval.unref?.();
  }
  return clear;
}

/**
 * Create (or reuse from `entry.agentPool`) a pinned/proxied upstream HTTP/HTTPS connector.
 * Enforces `ssrfPolicy.allowedLoopbackOrigins` identically to `pinnedFetch`.
 * @param {string} rawUrl
 * @param {import('./environment-gateway').InternalRouteEntry} entry
 * @param {{ pooled?: boolean }} [opts]
 * @returns {Promise<{ parsedUrl: URL, isHttps: boolean, port: number, pinnedIp: string, agent: import('node:http').Agent | import('node:https').Agent, pooled: boolean }>}
 */
async function resolvePinnedUpstream(rawUrl, entry, opts = {}) {
  const policy = entry.ssrfPolicy || {};
  const parsedUrl = parseAndValidateTargetUrl(rawUrl, policy);
  const isHttps = parsedUrl.protocol === 'https:';
  const port = parsedUrl.port ? Number.parseInt(parsedUrl.port, 10) : (isHttps ? 443 : 80);
  const originalHostname = parsedUrl.hostname.replace(/^\[/, '').replace(/\]$/, '');
  const proxyUrl = resolveProxyUrl(parsedUrl, policy);
  const usePool = opts.pooled === true && Boolean(entry.agentPool);

  if (proxyUrl) {
    assertProxyTargetAllowed(originalHostname, isHttps, policy, { classifyIpAddress, assertAllowedIp });
    if (isLoopbackHostname(originalHostname)) {
      assertLoopbackOriginAllowed(parsedUrl, policy);
    }
    const factory = () => createProxiedAgent({ isHttps, proxyUrl, originalHostname, port, policy, keepAlive: usePool });
    const agent = usePool ? entry.agentPool.getOrCreate(`${parsedUrl.origin}|proxy:${proxyUrl.host}`, factory) : factory();
    return { parsedUrl, isHttps, port, pinnedIp: originalHostname, agent, pooled: usePool };
  }

  const dnsLookup = entry.dnsLookup || ((host, dnsOpts) => dns.promises.lookup(host, dnsOpts));
  const pinned = await resolvePinnedAddress(originalHostname, policy, dnsLookup, { isHttps });
  if (pinned.category === 'loopback') {
    assertLoopbackOriginAllowed(parsedUrl, policy);
  }
  if (!isHttps && policy.allowHttp !== true && pinned.category === 'public') {
    throw createCloudError('SSRF_INSECURE_HTTP_BLOCKED', 'Cleartext http: is forbidden for public IP targets');
  }
  const factory = () => createPinnedAgent({ isHttps, pinnedIp: pinned.address, family: pinned.family, originalHostname, port, policy, keepAlive: usePool });
  const agent = usePool ? entry.agentPool.getOrCreate(`${parsedUrl.origin}|${pinned.address}`, factory) : factory();
  return { parsedUrl, isHttps, port, pinnedIp: pinned.address, agent, pooled: usePool };
}

const MAX_WS_UNEXPECTED_BODY_BYTES = 8 * 1024;
const WS_UNEXPECTED_BODY_TIMEOUT_MS = 150;

/**
 * Handle `ws` `unexpected-response` so the handshake never hangs (attaching a
 * listener suppresses `ws`'s built-in `abortHandshake`). Always drains/destroys
 * `wsRes`, emits `onAuthRejected` / `onRuntimeState`, closes `clientWs`, and
 * invokes `cleanup()`.
 * @param {object} ctx
 * @param {import('ws').WebSocket} ctx.ws
 * @param {import('node:http').IncomingMessage} ctx.wsRes
 * @param {import('ws').WebSocket} ctx.clientWs
 * @param {import('./environment-gateway').InternalRouteEntry} ctx.entry
 * @param {string} ctx.upstreamWsUrl
 * @param {string | null} ctx.rejectedToken
 * @param {() => void} ctx.cleanup
 */
function handleUnexpectedWsResponse({ ws, wsRes, clientWs, entry, upstreamWsUrl, rejectedToken, cleanup }) {
  const status = wsRes.statusCode ?? 502;
  let settled = false;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let bodyTimer = null;
  const finish = (/** @type {{ reasonCode: string, connectionState: 'Warming' | 'Sleeping' } | null} */ notice) => {
    if (settled) return;
    settled = true;
    if (bodyTimer !== null) { clearTimeout(bodyTimer); bodyTimer = null; }
    notifyRuntimeState(entry, notice);
    wsRes.resume();
    wsRes.destroy();
    if (status === 401) {
      void entry.onAuthRejected?.({
        method: 'GET', url: upstreamWsUrl, targetKey: entry.targetKey,
        spaceId: entry.spaceId, tenantId: entry.tenantId, status: 401, rejectedToken,
      });
      if (clientWs.readyState === 1) clientWs.close(4001, 'UNAUTHORIZED');
    } else if (notice || status === 503) {
      if (clientWs.readyState === 1) clientWs.close(1013, (notice?.reasonCode || 'SERVICE_UNAVAILABLE').slice(0, 120));
    } else if (clientWs.readyState === 1) {
      clientWs.close(1011, `UPSTREAM_WS_HTTP_${status}`.slice(0, 120));
    }
    try { ws.terminate(); } catch { /* already terminated */ }
    cleanup();
  };

  const headerNotice = detectRuntimeStateFromResponse(wsRes.headers);
  if (headerNotice || !(status === 503 || status === 502 || status === 409 || status === 423)) {
    finish(headerNotice);
    return;
  }
  /** @type {Buffer[]} */
  const chunks = [];
  let bytes = 0;
  bodyTimer = setTimeout(() => finish(detectRuntimeStateFromResponse(wsRes.headers, Buffer.concat(chunks))), WS_UNEXPECTED_BODY_TIMEOUT_MS);
  bodyTimer.unref?.();
  wsRes.on('data', (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buf.length;
    if (bytes <= MAX_WS_UNEXPECTED_BODY_BYTES) chunks.push(buf);
    else finish(null);
  });
  wsRes.on('end', () => finish(detectRuntimeStateFromResponse(wsRes.headers, Buffer.concat(chunks))));
  wsRes.on('error', () => finish(null));
}

const MAX_RUNTIME_INSPECT_BYTES = 64 * 1024;

/**
 * Forward a buffered/streaming upstream response while inspecting small non-SSE
 * error responses for `RUNTIME_*` sleep/warming signals.
 * @param {import('node:http').IncomingMessage} upstreamRes
 * @param {import('node:http').ServerResponse} res
 * @param {import('./environment-gateway').InternalRouteEntry} entry
 * @param {number} status
 * @param {{ isSse: boolean, allowedOrigin: string | null }} hdrOpts
 * @param {() => void} done
 */
function forwardUpstreamResponse(upstreamRes, res, entry, status, hdrOpts, done) {
  const safeHeaders = buildSafeResponseHeaders(upstreamRes.headers, hdrOpts);
  const headerSignal = detectRuntimeStateFromResponse(upstreamRes.headers);
  if (headerSignal) notifyRuntimeState(entry, headerSignal);

  const shouldInspectBody = !hdrOpts.isSse && !headerSignal &&
    typeof entry.onRuntimeState === 'function' &&
    (status === 503 || status === 502 || status === 409 || status === 423);
  if (!shouldInspectBody) {
    res.writeHead(status, safeHeaders);
    if (hdrOpts.isSse && typeof res.flushHeaders === 'function') res.flushHeaders();
    upstreamRes.on('error', () => { if (!res.writableEnded) res.end(); done(); });
    upstreamRes.on('end', done);
    res.on('close', () => { upstreamRes.destroy(); done(); });
    upstreamRes.pipe(res);
    return;
  }

  /** @type {Buffer[]} */
  const chunks = [];
  let totalBytes = 0;
  let flushed = false;
  const flushBuffered = () => {
    if (flushed) return;
    flushed = true;
    res.writeHead(status, safeHeaders);
    for (const c of chunks) res.write(c);
    chunks.length = 0;
  };
  upstreamRes.on('data', (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (flushed) { res.write(buf); return; }
    totalBytes += buf.length;
    chunks.push(buf);
    if (totalBytes > MAX_RUNTIME_INSPECT_BYTES) flushBuffered();
  });
  upstreamRes.on('end', () => {
    if (!flushed) {
      notifyRuntimeState(entry, detectRuntimeStateFromResponse(upstreamRes.headers, Buffer.concat(chunks)));
      flushBuffered();
    }
    if (!res.writableEnded) res.end();
    done();
  });
  upstreamRes.on('error', () => { if (!res.writableEnded) res.end(); done(); });
  res.on('close', () => { upstreamRes.destroy(); done(); });
}

/**
 * Capture a 401 response up to `MAX_RUNTIME_INSPECT_BYTES` for single retry;
 * if larger, stream it directly to `res` without truncation or retry.
 * @param {http.IncomingMessage} upstreamRes @param {http.ServerResponse} res
 * @param {string | null} allowedOrigin
 * @param {(result: { retry401: true, replay401: () => void } | { retry401: false }) => void} settle
 */
function capture401Response(upstreamRes, res, allowedOrigin, settle) {
  /** @type {Buffer[]} */
  const chunks = [];
  let bytes = 0;
  let overflow = false;
  upstreamRes.on('data', (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (overflow) { res.write(buf); return; }
    bytes += buf.length;
    chunks.push(buf);
    if (bytes > MAX_RUNTIME_INSPECT_BYTES) {
      overflow = true;
      res.writeHead(401, buildSafeResponseHeaders(upstreamRes.headers, { isSse: false, allowedOrigin }));
      for (const c of chunks) res.write(c);
      chunks.length = 0;
    }
  });
  upstreamRes.on('end', () => {
    if (overflow) { if (!res.writableEnded) res.end(); settle({ retry401: false }); return; }
    const safeHeaders = buildSafeResponseHeaders(upstreamRes.headers, { isSse: false, allowedOrigin });
    const captured = Buffer.concat(chunks);
    settle({
      retry401: true,
      replay401: () => {
        if (res.headersSent || res.writableEnded) return;
        safeHeaders['content-length'] = String(captured.length);
        res.writeHead(401, safeHeaders);
        res.end(captured);
      },
    });
  });
  upstreamRes.on('error', () => {
    if (overflow) { if (!res.writableEnded) res.end(); settle({ retry401: false }); return; }
    settle({ retry401: true, replay401: () => sendJsonError(res, 401, 'UNAUTHORIZED', 'Upstream rejected authorization', allowedOrigin) });
  });
}

/**
 * Pipe an already-resolved pinned upstream HTTP/SSE request to `res`.
 * Returns `{ retry401: true, replay401 }` on retryable HTTP `401`.
 * @param {{ res: http.ServerResponse, entry: import('./environment-gateway').InternalRouteEntry, pinned: { parsedUrl: URL, isHttps: boolean, port: number, pinnedIp: string, agent: http.Agent | https.Agent }, method: string, upstreamHeaders: Record<string, string>, requestBody: Buffer | null, isSse: boolean, allowedOrigin: string | null, upstreamTimeoutMs: number, canRetry401: boolean, ac: AbortController }} params
 * @returns {Promise<{ retry401: true, replay401: () => void } | { retry401: false }>}
 */
function dispatchPinnedHttp({ res, entry, pinned, method, upstreamHeaders, requestBody, isSse, allowedOrigin, upstreamTimeoutMs, canRetry401, ac }) {
  return new Promise((resolve) => {
    let finished = false;
    /** @type {http.ClientRequest | null} */
    let upstreamReq = null;
    const onAbort = () => { upstreamReq?.destroy(); };
    const settle = (/** @type {{ retry401: true, replay401: () => void } | { retry401: false }} */ result) => {
      if (finished) return;
      finished = true;
      ac.signal.removeEventListener('abort', onAbort);
      resolve(result);
    };
    ac.signal.addEventListener('abort', onAbort, { once: true });
    const reqOpts = {
      host: pinned.pinnedIp, port: pinned.port, method,
      path: `${pinned.parsedUrl.pathname}${pinned.parsedUrl.search}`,
      headers: upstreamHeaders, agent: pinned.agent, timeout: isSse ? 0 : upstreamTimeoutMs, signal: ac.signal,
    };
    const onUpstreamResponse = (/** @type {http.IncomingMessage} */ upstreamRes) => {
      const status = upstreamRes.statusCode ?? 502;
      if (status >= 300 && status < 400) {
        upstreamRes.resume();
        upstreamRes.destroy();
        sendJsonError(res, 502, 'SSRF_REDIRECT_BLOCKED', 'Upstream HTTP redirect is forbidden', allowedOrigin);
        settle({ retry401: false });
        return;
      }
      if (status === 401 && canRetry401 && !res.headersSent) {
        capture401Response(upstreamRes, res, allowedOrigin, settle);
        return;
      }
      forwardUpstreamResponse(upstreamRes, res, entry, status, { isSse, allowedOrigin }, () => settle({ retry401: false }));
    };
    upstreamReq = pinned.isHttps ? https.request(reqOpts, onUpstreamResponse) : http.request(reqOpts, onUpstreamResponse);
    upstreamReq.on('timeout', () => { upstreamReq?.destroy(createCloudError('UPSTREAM_TIMEOUT', 'Upstream request timed out')); });
    upstreamReq.on('error', (err) => {
      const code = err && typeof err === 'object' && 'code' in err ? String(/** @type {{ code?: unknown }} */ (err).code) : 'UPSTREAM_ERROR';
      if (RUNTIME_SIGNAL_CODES.has(code)) notifyRuntimeState(entry, { reasonCode: code, connectionState: code === 'RUNTIME_STARTING' ? 'Warming' : 'Sleeping' });
      if (!res.headersSent) sendJsonError(res, resolveGatewayErrorStatus(err, code), code, err instanceof Error ? err.message : 'Upstream error', allowedOrigin);
      else if (!res.writableEnded) res.end();
      settle({ retry401: false });
    });
    if (requestBody && requestBody.length > 0) upstreamReq.write(requestBody);
    upstreamReq.end();
  });
}

module.exports = {
  WS_PROTOCOL_V2,
  WS_AUTH_PREFIX,
  isExactLoopbackRemote,
  hasForbiddenTokenQuery,
  parseGatewayRoute,
  buildUpstreamUrl,
  scrubIncomingHeaders,
  verifyWsSubprotocolAuth,
  sendJsonError,
  rejectUpgradeSocket,
  RUNTIME_SIGNAL_CODES,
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
};
