'use strict';

const { constantTimeEqual } = require('../../shared/secret');
const { normalizeNonEmptyId } = require('./crypto-envelope');

const PROXY_PREFIX = '/cloud-proxy/';
const PROXY_TOKEN_HEADER = 'x-wisle-proxy-token';

const STRIPPED_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-length',
  'cookie',
  'authorization',
  'origin',
  'referer',
  'x-wisle-internal-token',
  'x-wisle-trusted-actor-id',
  'x-wisle-trusted-owner-id',
  PROXY_TOKEN_HEADER,
]);

const ALLOWED_BOT_PROXY_SUBPATHS = new Set(['rpc', 'events']);
const ALLOWED_API_V1_NON_SPACE_PATHS = new Set([
  '/api/v1/auth/me',
  '/api/v1/server-info',
  '/api/v1/test',
]);
const ALLOWED_DIRECT_API_SEGMENTS = new Set([
  'health',
  'remote.mux',
]);

const STRIPPED_RESPONSE_HEADERS = new Set([
  'set-cookie',
  'set-cookie2',
  'www-authenticate',
  'authorization',
  'location',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-encoding',
  'content-length',
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'access-control-allow-headers',
  'access-control-allow-methods',
]);

/**
 * Verify TCP peer is loopback (`127.0.0.1` or `::1` or IPv4-mapped `::ffff:127.0.0.1`).
 * @param {string | undefined} remoteAddress
 * @returns {boolean}
 */
function isLoopbackAddress(remoteAddress) {
  return remoteAddress === '127.0.0.1'
    || remoteAddress === '::1'
    || remoteAddress === '::ffff:127.0.0.1';
}

/**
 * Verify HTTP `Host` header strictly matches the exact bound loopback address (`127.0.0.1:<port>`).
 * Rejects DNS-rebound hostnames, mismatched ports, and missing/malformed Host headers.
 * @param {string | string[] | undefined} hostHeader
 * @param {number} boundPort
 * @returns {boolean}
 */
function isAllowedProxyHost(hostHeader, boundPort) {
  if (!Number.isInteger(boundPort) || boundPort <= 0) return false;
  if (typeof hostHeader !== 'string' || !hostHeader) return false;
  return hostHeader.toLowerCase() === `127.0.0.1:${boundPort}`;
}

/**
 * Determine safe loopback CORS `Access-Control-Allow-Origin` value if the request
 * comes from the configured desktop Harness renderer. Fails closed when `allowedOrigin`
 * is unset or does not match.
 * @param {string | undefined} originHeader
 * @param {string | null} allowedOrigin
 * @returns {string | null}
 */
function resolveLoopbackCorsOrigin(originHeader, allowedOrigin) {
  if (typeof originHeader !== 'string' || !originHeader.trim()) return null;
  if (typeof allowedOrigin !== 'string' || !allowedOrigin.trim()) return null;
  try {
    const normalized = new URL(originHeader).origin;
    const expected = new URL(allowedOrigin).origin;
    if (normalized === 'null' || expected === 'null') return null;
    return normalized === expected ? normalized : null;
  } catch {
    return null;
  }
}

/**
 * Parse `/cloud-proxy/<spaceId>/<upstreamPathAndQuery>` strictly rejecting path traversal.
 * @param {string | undefined} rawUrl
 * @returns {{ spaceId: string, upstreamPath: string } | null}
 */
function parseProxyTarget(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith(PROXY_PREFIX)) return null;
  const qIndex = rawUrl.indexOf('?');
  const pathOnly = qIndex >= 0 ? rawUrl.slice(0, qIndex) : rawUrl;
  const query = qIndex >= 0 ? rawUrl.slice(qIndex) : '';
  const rest = pathOnly.slice(PROXY_PREFIX.length);
  const slashIdx = rest.indexOf('/');
  if (slashIdx <= 0) return null;
  const rawSpaceId = rest.slice(0, slashIdx);
  const rawUpstreamPath = rest.slice(slashIdx);

  let spaceId;
  try {
    spaceId = normalizeNonEmptyId(decodeURIComponent(rawSpaceId), 'spaceId', 256);
  } catch {
    return null;
  }
  if (/[/\\]/.test(spaceId) || spaceId === '.' || spaceId === '..') return null;

  const segments = rawUpstreamPath.split('/').filter(Boolean);
  for (const seg of segments) {
    let decoded = seg;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return null;
    }
    if (
      decoded === '.'
      || decoded === '..'
      || decoded.includes('/')
      || decoded.includes('\\')
      || /[\0\r\n]/.test(decoded)
    ) {
      return null;
    }
  }
  const normalizedPath = segments.length > 0 ? `/${segments.join('/')}` : '/';
  if (!isAllowedProxyRoute(normalizedPath, spaceId)) return null;
  return {
    spaceId,
    upstreamPath: `${normalizedPath}${query}`,
  };
}

/**
 * Decode a single path segment safely.
 * @param {string | undefined} segment
 * @returns {string | null}
 */
function decodePathSegment(segment) {
  if (typeof segment !== 'string' || !segment) return null;
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/**
 * Strict loopback proxy path allowlist enforcing `outerSpaceId === innerSpaceId`
 * across all `/spaces/:spaceId/*` and `/api/v1/spaces/:spaceId/*` routes.
 *
 * Permitted routes:
 * - `/spaces/:spaceId/api/<subpath...>` (exact spaceId match)
 * - `/spaces/:spaceId/dsh-bots/(rpc|events)` (exact spaceId match)
 * - `/api/v1/spaces/:spaceId/<subpath...>` (exact spaceId match)
 * - `/api/v1/auth/me`, `/api/v1/server-info`, `/api/v1/test`
 * - `/api/health`, `/api/remote.mux`, `/ws`
 *
 * All other routes (cross-space requests, `/dsh-bots/*`, `/spaces/:spaceId/admin`,
 * `/api/v1/credentials/*`, `/api/v1/devices/*`, arbitrary paths) are denied fail-closed.
 * @param {string} normalizedPath
 * @param {string} expectedSpaceId
 * @returns {boolean}
 */
function isAllowedProxyRoute(normalizedPath, expectedSpaceId) {
  const segs = normalizedPath.split('/').filter(Boolean);
  if (segs.length === 0) return false;

  if (segs[0] === 'spaces') {
    if (segs.length < 4) return false;
    const innerSpaceId = decodePathSegment(segs[1]);
    if (!innerSpaceId || innerSpaceId !== expectedSpaceId) return false;
    if (segs[2] === 'api') return true;
    if (segs[2] === 'dsh-bots') {
      return segs.length === 4 && ALLOWED_BOT_PROXY_SUBPATHS.has(segs[3]);
    }
    return false;
  }

  if (segs[0] === 'dsh-bots') return false;

  if (segs[0] === 'api' && segs[1] === 'v1') {
    if (segs[2] === 'spaces') {
      if (segs.length < 5) return false;
      const innerSpaceId = decodePathSegment(segs[3]);
      return Boolean(innerSpaceId && innerSpaceId === expectedSpaceId);
    }
    return ALLOWED_API_V1_NON_SPACE_PATHS.has(normalizedPath);
  }

  if (segs[0] === 'api' && segs.length === 2) {
    return ALLOWED_DIRECT_API_SEGMENTS.has(segs[1]);
  }

  return normalizedPath === '/ws';
}

/**
 * Validate the per-boot proxy caller token (via tokenized path segment `/cloud-proxy/<token>/<spaceId>/*`
 * or `X-Wisle-Proxy-Token` header) using constant-time comparison, strip the token segment,
 * and parse the upstream target path.
 * @param {import('node:http').IncomingMessage} req
 * @param {string} proxyToken
 * @returns {{ ok: true, target: { spaceId: string, upstreamPath: string } } | { ok: false, status: number, code: string, reason: string, message: string }}
 */
function authenticateAndParseProxyTarget(req, proxyToken) {
  const rawUrl = typeof req.url === 'string' ? req.url : '';
  const qIndex = rawUrl.indexOf('?');
  const pathOnly = qIndex >= 0 ? rawUrl.slice(0, qIndex) : rawUrl;
  const query = qIndex >= 0 ? rawUrl.slice(qIndex) : '';

  if (pathOnly.startsWith(PROXY_PREFIX)) {
    const rest = pathOnly.slice(PROXY_PREFIX.length);
    const firstSlash = rest.indexOf('/');
    const firstSeg = firstSlash >= 0 ? rest.slice(0, firstSlash) : rest;
    if (firstSeg && constantTimeEqual(firstSeg, proxyToken)) {
      const remainder = firstSlash >= 0 ? rest.slice(firstSlash + 1) : '';
      const target = parseProxyTarget(`${PROXY_PREFIX}${remainder}${query}`);
      if (!target) {
        return {
          ok: false,
          status: 404,
          code: 'PROXY_ROUTE_NOT_FOUND',
          reason: 'Not Found',
          message: 'Expected /cloud-proxy/<token>/<spaceId>/*',
        };
      }
      return { ok: true, target };
    }
  }

  const headerToken = typeof req.headers?.[PROXY_TOKEN_HEADER] === 'string'
    ? req.headers[PROXY_TOKEN_HEADER]
    : '';
  if (headerToken && constantTimeEqual(headerToken, proxyToken)) {
    const target = parseProxyTarget(rawUrl);
    if (!target) {
      return {
        ok: false,
        status: 404,
        code: 'PROXY_ROUTE_NOT_FOUND',
        reason: 'Not Found',
        message: 'Expected /cloud-proxy/<spaceId>/*',
      };
    }
    return { ok: true, target };
  }

  return {
    ok: false,
    status: 401,
    code: 'PROXY_UNAUTHORIZED',
    reason: 'Unauthorized',
    message: 'Missing or invalid local cloud proxy token',
  };
}

/**
 * Build loopback CORS headers for a validated request origin.
 * @param {string | null} corsOrigin
 * @returns {Record<string, string>}
 */
function buildCorsHeaders(corsOrigin) {
  if (!corsOrigin) return {};
  return {
    'Access-Control-Allow-Origin': corsOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Accept, Cache-Control, Last-Event-ID, X-Request-Id, X-Wisle-Space-Id, X-Wisle-Proxy-Token, X-Wisle-Placement-Epoch, X-Wisle-Snapshot-Revision, X-Wisle-Target-Device-Id, X-Wisle-Origin-Machine-Id',
    'Access-Control-Expose-Headers': 'X-Wisle-Placement-Epoch, X-Wisle-Snapshot-Revision, X-Wisle-Target-Device-Id, X-Wisle-Origin-Machine-Id',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

/**
 * Copy safe request headers while stripping cookies/auth/proxy-token/hop-by-hop headers and
 * injecting the main-process Wisle Bearer JWT + `X-Wisle-Space-Id`.
 * @param {import('http').IncomingMessage} req
 * @param {string} accessToken
 * @param {string} spaceId
 * @returns {Record<string, string>}
 */
function buildUpstreamHeaders(req, accessToken, spaceId) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [key, value] of Object.entries(req.headers || {})) {
    const lower = key.toLowerCase();
    if (STRIPPED_REQUEST_HEADERS.has(lower)) continue;
    if (typeof value === 'string') out[key] = value;
    else if (Array.isArray(value)) out[key] = value.join(', ');
  }
  out.authorization = `Bearer ${accessToken}`;
  out['x-wisle-space-id'] = spaceId;
  return out;
}

/**
 * Copy safe upstream response headers while hiding auth/cookie headers from renderer.
 * @param {Headers} upstreamHeaders
 * @param {Record<string, string>} corsHeaders
 * @returns {Record<string, string>}
 */
function buildClientResponseHeaders(upstreamHeaders, corsHeaders) {
  /** @type {Record<string, string>} */
  const out = { ...corsHeaders, 'Cache-Control': 'no-store' };
  upstreamHeaders.forEach((value, key) => {
    if (STRIPPED_RESPONSE_HEADERS.has(key.toLowerCase())) return;
    out[key] = value;
  });
  const contentLength = upstreamHeaders.get('content-length');
  if (
    contentLength
    && !upstreamHeaders.has('content-encoding')
    && !upstreamHeaders.has('transfer-encoding')
  ) {
    out['Content-Length'] = contentLength;
  }
  return out;
}

/**
 * Serialize safe HTTP 101 Switching Protocols response headers without leaking auth/cookies.
 * @param {import('node:http').IncomingHttpHeaders} upstreamHeaders
 * @returns {string}
 */
function buildClientUpgradeResponse(upstreamHeaders) {
  const lines = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
  ];
  for (const [key, value] of Object.entries(upstreamHeaders || {})) {
    const lower = key.toLowerCase();
    if (lower === 'upgrade' || STRIPPED_RESPONSE_HEADERS.has(lower)) continue;
    const values = Array.isArray(value) ? value : (typeof value === 'string' ? [value] : []);
    for (const item of values) {
      const clean = String(item).replace(/[\r\n]+/g, ' ');
      lines.push(`${key}: ${clean}`);
    }
  }
  return `${lines.join('\r\n')}\r\n\r\n`;
}

module.exports = {
  isLoopbackAddress,
  isAllowedProxyHost,
  resolveLoopbackCorsOrigin,
  authenticateAndParseProxyTarget,
  buildCorsHeaders,
  buildUpstreamHeaders,
  buildClientResponseHeaders,
  buildClientUpgradeResponse,
};
