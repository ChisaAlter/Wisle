'use strict';

/**
 * Pure HTTP/WS security, header-scrubbing, route-parsing, and pinned-upstream
 * helpers for `EnvironmentGateway`.
 */

const dns = require('node:dns');
const { URL } = require('node:url');
const { constantTimeEqual } = require('../../../shared/secret');
const { createCloudError } = require('../../crypto-envelope');
const {
  classifyIpAddress,
  assertAllowedIp,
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
  'token',
  'access_token',
  'gateway_token',
  'auth',
  'auth_token',
  'authorization',
  'x-wisle-gateway-token',
  'wisle_token',
  'api_key',
]);

const SCRUB_INCOMING_HEADERS = new Set([
  'cookie',
  'authorization',
  'dpop',
  'origin',
  'referer',
  'host',
  'x-wisle-gateway-token',
  'x-wisle-runtime-wake',
  'x-wisle-tenant-id',
  'x-wisle-space-id',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
]);

const SCRUB_OUTGOING_HEADERS = new Set([
  'set-cookie',
  'www-authenticate',
  'location',
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'access-control-allow-headers',
  'access-control-allow-methods',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
]);

const LOOPBACK_REMOTE_ADDRESSES = new Set([
  '127.0.0.1',
  '::1',
  '::ffff:127.0.0.1',
  '0:0:0:0:0:0:0:1',
]);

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

/**
 * Resolve upstream auth (supplying per-request `{ method, url, targetKey, spaceId, tenantId }`
 * for DPoP proofs) and attach authoritative `(tenantId, spaceId)` headers.
 * @param {import('./environment-gateway').InternalRouteEntry} entry
 * @param {Record<string, string>} baseHeaders
 * @param {URL} upstreamUrl
 * @param {string} [method]
 * @returns {Promise<Record<string, string>>}
 */
async function buildUpstreamHeaders(entry, baseHeaders, upstreamUrl, method = 'GET') {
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
    })
    : entry.upstreamAuth;
  if (auth && typeof auth.token === 'string' && auth.token.length > 0) {
    const scheme = auth.tokenType === 'DPoP' ? 'DPoP' : 'Bearer';
    headers.authorization = `${scheme} ${auth.token}`;
    if (auth.dpopProof) {
      headers.dpop = auth.dpopProof;
    }
  }
  return headers;
}

/**
 * Attach ping/pong heartbeat watchdog to an open upstream WebSocket.
 * @param {import('ws').WebSocket} ws
 * @param {{ intervalMs: number, timeoutMs: number, onTimeout: () => void }} opts
 * @returns {() => void}
 */
function attachWsHeartbeat(ws, { intervalMs, timeoutMs, onTimeout }) {
  /** @type {ReturnType<typeof setInterval> | null} */
  let interval = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timeout = null;

  const clear = () => {
    if (interval !== null) { clearInterval(interval); interval = null; }
    if (timeout !== null) { clearTimeout(timeout); timeout = null; }
  };

  ws.on('pong', () => {
    if (timeout !== null) { clearTimeout(timeout); timeout = null; }
  });

  if (intervalMs > 0) {
    interval = setInterval(() => {
      if (ws.readyState !== 1) return;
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
    const factory = () => createProxiedAgent({ isHttps, proxyUrl, originalHostname, port, policy, keepAlive: usePool });
    const agent = usePool ? entry.agentPool.getOrCreate(`${parsedUrl.origin}|proxy:${proxyUrl.host}`, factory) : factory();
    return { parsedUrl, isHttps, port, pinnedIp: originalHostname, agent, pooled: usePool };
  }

  const dnsLookup = entry.dnsLookup || ((host, dnsOpts) => dns.promises.lookup(host, dnsOpts));
  const pinned = await resolvePinnedAddress(originalHostname, policy, dnsLookup, { isHttps });
  if (pinned.category === 'loopback' && Array.isArray(policy.allowedLoopbackOrigins)) {
    const normOrigin = parsedUrl.origin.toLowerCase();
    const allowedSet = new Set(policy.allowedLoopbackOrigins.map((o) => String(o).toLowerCase()));
    if (!allowedSet.has(normOrigin)) {
      throw createCloudError('SSRF_LOOPBACK_ORIGIN_DENIED', `Loopback origin not allowlisted: ${normOrigin}`);
    }
  }
  if (!isHttps && policy.allowHttp !== true && pinned.category === 'public') {
    throw createCloudError('SSRF_INSECURE_HTTP_BLOCKED', 'Cleartext http: is forbidden for public IP targets');
  }
  const factory = () => createPinnedAgent({ isHttps, pinnedIp: pinned.address, family: pinned.family, originalHostname, port, policy, keepAlive: usePool });
  const agent = usePool ? entry.agentPool.getOrCreate(`${parsedUrl.origin}|${pinned.address}`, factory) : factory();
  return { parsedUrl, isHttps, port, pinnedIp: pinned.address, agent, pooled: usePool };
}

module.exports = {
  WS_PROTOCOL_V2,
  WS_AUTH_PREFIX,
  isExactLoopbackRemote,
  hasForbiddenTokenQuery,
  parseGatewayRoute,
  buildUpstreamUrl,
  scrubIncomingHeaders,
  buildSafeResponseHeaders,
  verifyWsSubprotocolAuth,
  sendJsonError,
  rejectUpgradeSocket,
  buildUpstreamHeaders,
  attachWsHeartbeat,
  resolvePinnedUpstream,
};
