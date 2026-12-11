'use strict';

const { normalizeNonEmptyId } = require('./crypto-envelope');

const PROXY_PREFIX = '/cloud-proxy/';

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
 * Determine safe loopback CORS `Access-Control-Allow-Origin` value if the request
 * comes from the desktop Harness loopback renderer.
 * @param {string | undefined} originHeader
 * @param {string | null} allowedOrigin
 * @returns {string | null}
 */
function resolveLoopbackCorsOrigin(originHeader, allowedOrigin) {
  if (typeof originHeader !== 'string' || !originHeader.trim()) return null;
  if (allowedOrigin) {
    try {
      const normalized = new URL(originHeader).origin;
      return normalized === new URL(allowedOrigin).origin ? normalized : null;
    } catch {
      return null;
    }
  }
  try {
    const parsed = new URL(originHeader);
    const isLoopbackHost = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]';
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && isLoopbackHost) {
      return parsed.origin;
    }
  } catch {
    return null;
  }
  return null;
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
    if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
      return null;
    }
  }
  const normalizedPath = segments.length > 0 ? `/${segments.join('/')}` : '/';
  return {
    spaceId,
    upstreamPath: `${normalizedPath}${query}`,
  };
}

/**
 * Write JSON error response without leaking session tokens.
 * @param {import('http').ServerResponse} res
 * @param {number} statusCode
 * @param {string} code
 * @param {string} message
 * @param {Record<string, string>} extraHeaders
 */
function sendJsonError(res, statusCode, code, message, extraHeaders) {
  if (res.headersSent || res.writableEnded) return;
  const body = Buffer.from(JSON.stringify({ ok: false, error: { code, message } }), 'utf8');
  res.writeHead(statusCode, {
    ...extraHeaders,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.byteLength),
    'Cache-Control': 'no-store',
  });
  res.end(body);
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
    'Access-Control-Allow-Headers': 'Content-Type, Accept, X-Request-Id, X-Wisle-Space-Id',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

module.exports = {
  isLoopbackAddress,
  resolveLoopbackCorsOrigin,
  parseProxyTarget,
  sendJsonError,
  buildCorsHeaders,
};
