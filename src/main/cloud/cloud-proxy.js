'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { readBodyLimited } = require('../../shared/secret');
const {
  assertUrlNotBlockedControlOrigin,
  registerControlOrigin,
  unregisterControlOrigin,
} = require('./control-origin-guard');
const { createCloudError, errorCodeOf, errorMessageOf, normalizeServerOrigin } = require('./crypto-envelope');
const {
  isLoopbackAddress,
  isAllowedProxyHost,
  resolveLoopbackCorsOrigin,
  authenticateAndParseProxyTarget,
  buildCorsHeaders,
  buildUpstreamHeaders,
  buildClientResponseHeaders,
  buildClientUpgradeResponse,
} = require('./cloud-proxy-security');

const DEFAULT_MAX_PROXY_BODY_BYTES = 16 * 1024 * 1024;
/** @type {Set<string>} */
const activeProxyOrigins = new Set();

/**
 * Return all currently listening loopback cloud proxy origins (`http://127.0.0.1:<port>`).
 * Used by `guest-network-policy.js` to block guest webviews from reaching the cloud proxy.
 * @returns {string[]}
 */
function getActiveCloudProxyOrigins() {
  return [...activeProxyOrigins];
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

/** @param {Response | null | undefined} res @returns {boolean} */
function isRedirectResponse(res) {
  return Boolean(res && (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)));
}

/**
 * Cancel an unread upstream response body stream without propagating teardown errors.
 * @param {Response | null} upstreamRes
 */
async function cancelResponseBody(upstreamRes) {
  if (!upstreamRes || !upstreamRes.body) return;
  await upstreamRes.body.cancel().catch(() => { /* best-effort discard of unread or already-locked upstream stream */ });
}

/**
 * Write filtered response headers and stream `upstreamRes.body` to `res` with backpressure.
 * @param {Response} upstreamRes
 * @param {import('http').ServerResponse} res
 * @param {string} method
 * @param {Record<string, string>} corsHeaders
 */
async function streamUpstreamResponse(upstreamRes, res, method, corsHeaders) {
  const clientHeaders = buildClientResponseHeaders(upstreamRes.headers, corsHeaders);
  const contentType = upstreamRes.headers.get('content-type') || '';
  const isSse = contentType.toLowerCase().includes('text/event-stream');
  if (isSse) {
    clientHeaders['X-Accel-Buffering'] = 'no';
    clientHeaders['Cache-Control'] = 'no-store';
    delete clientHeaders['Content-Length'];
    delete clientHeaders['content-length'];
    if (res.socket && typeof res.socket.setNoDelay === 'function') {
      res.socket.setNoDelay(true);
    }
  }
  res.writeHead(upstreamRes.status, clientHeaders);
  if (isSse) {
    res.flushHeaders();
  }
  const hasNoBody = !upstreamRes.body
    || method === 'HEAD'
    || upstreamRes.status === 204
    || upstreamRes.status === 304;
  if (hasNoBody) {
    await cancelResponseBody(upstreamRes);
    res.end();
    return;
  }
  const bodyStream = /** @type {import('node:stream/web').ReadableStream} */ (/** @type {unknown} */ (upstreamRes.body));
  await pipeline(Readable.fromWeb(bodyStream), res);
}

/**
 * Write minimal HTTP rejection response on an un-upgraded socket and close cleanly.
 * @param {import('node:stream').Duplex} socket
 * @param {number} statusCode
 * @param {string} reasonPhrase
 */
function writeUpgradeRejection(socket, statusCode, reasonPhrase) {
  if (socket.destroyed) return;
  const safeReason = String(reasonPhrase || 'Error').replace(/[\r\n]+/g, ' ').trim() || 'Error';
  if (socket.writable) {
    socket.end(
      `HTTP/1.1 ${statusCode} ${safeReason}\r\nConnection: close\r\nContent-Length: 0\r\nCache-Control: no-store\r\n\r\n`,
    );
  } else {
    socket.destroy();
  }
}

/**
 * Bridge client and upstream upgraded sockets bidirectionally with mutual teardown.
 * @param {import('node:net').Socket | import('node:stream').Duplex} clientSocket
 * @param {import('node:net').Socket | import('node:stream').Duplex} upstreamSocket
 * @param {Buffer} clientHead
 * @param {Buffer} upstreamHead
 * @param {import('node:http').IncomingHttpHeaders} upstreamHeaders
 * @param {{ add(sock: import('node:stream').Duplex): any, delete(sock: import('node:stream').Duplex): boolean }} activeSockets
 */
function bridgeUpgradedSockets(clientSocket, upstreamSocket, clientHead, upstreamHead, upstreamHeaders, activeSockets) {
  if ('setNoDelay' in clientSocket && typeof clientSocket.setNoDelay === 'function') clientSocket.setNoDelay(true);
  if ('setNoDelay' in upstreamSocket && typeof upstreamSocket.setNoDelay === 'function') upstreamSocket.setNoDelay(true);
  if ('setKeepAlive' in clientSocket && typeof clientSocket.setKeepAlive === 'function') clientSocket.setKeepAlive(true, 30_000);
  if ('setKeepAlive' in upstreamSocket && typeof upstreamSocket.setKeepAlive === 'function') upstreamSocket.setKeepAlive(true, 30_000);
  activeSockets.add(clientSocket);
  activeSockets.add(upstreamSocket);
  clientSocket.write(buildClientUpgradeResponse(upstreamHeaders));
  if (clientHead && clientHead.length > 0) upstreamSocket.write(clientHead);
  if (upstreamHead && upstreamHead.length > 0) clientSocket.write(upstreamHead);
  const destroyPair = () => {
    if (!clientSocket.destroyed) clientSocket.destroy();
    if (!upstreamSocket.destroyed) upstreamSocket.destroy();
  };
  // Sign-out waits for both sockets to close before revoking the session.
  for (const socket of [clientSocket, upstreamSocket]) {
    socket.once('error', destroyPair);
    socket.once('close', () => {
      activeSockets.delete(socket);
      destroyPair();
    });
  }
  clientSocket.pipe(upstreamSocket);
  upstreamSocket.pipe(clientSocket);
}

/**
 * Validate loopback peer, exact Host header, Origin, upgrade header, per-boot proxy token,
 * and target path before async auth lookup.
 * @param {import('node:http').IncomingMessage} req
 * @param {{ getAllowedOrigin?: () => string | null }} options
 * @param {number} boundPort
 * @param {string} proxyToken
 * @returns {{ ok: true, target: { spaceId: string, upstreamPath: string } } | { ok: false, status: number, reason: string }}
 */
function validateProxyUpgradeTarget(req, options, boundPort, proxyToken) {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) {
    return { ok: false, status: 403, reason: 'Forbidden' };
  }
  if (!isAllowedProxyHost(req.headers?.host, boundPort)) {
    return { ok: false, status: 403, reason: 'Forbidden' };
  }
  const allowedOrigin = typeof options.getAllowedOrigin === 'function' ? options.getAllowedOrigin() : null;
  const hasAllowedOrigin = typeof allowedOrigin === 'string' && allowedOrigin.trim().length > 0;
  const rawOrigin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
  if ((hasAllowedOrigin || rawOrigin !== undefined) && !resolveLoopbackCorsOrigin(rawOrigin, allowedOrigin)) {
    return { ok: false, status: 403, reason: 'Forbidden' };
  }
  if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
    return { ok: false, status: 400, reason: 'Bad Request' };
  }
  const parsed = authenticateAndParseProxyTarget(req, proxyToken);
  if (!parsed.ok) {
    return { ok: false, status: parsed.status, reason: parsed.reason };
  }
  return { ok: true, target: parsed.target };
}

/**
 * Verify a candidate refreshed/live session still matches the bound origin, epoch, and userId.
 * @param {{ serverOrigin?: string, accessToken?: string, sessionEpoch?: number, userId?: string } | null | undefined} candidate
 * @param {{ serverOrigin: string, sessionEpoch?: number, userId?: string }} bound
 * @returns {boolean}
 */
function isSameProxySession(candidate, bound) {
  if (!candidate || typeof candidate.accessToken !== 'string' || !candidate.accessToken.trim()) {
    return false;
  }
  if (
    bound.sessionEpoch !== undefined
    && candidate.sessionEpoch !== undefined
    && candidate.sessionEpoch !== bound.sessionEpoch
  ) {
    return false;
  }
  let candidateOrigin;
  let boundOrigin;
  try {
    candidateOrigin = normalizeServerOrigin(String(candidate.serverOrigin || ''));
    boundOrigin = normalizeServerOrigin(bound.serverOrigin);
  } catch {
    return false;
  }
  if (candidateOrigin !== boundOrigin) {
    return false;
  }
  if (bound.userId && candidate.userId && candidate.userId !== bound.userId) {
    return false;
  }
  return true;
}

/**
 * Map a session-resolution failure into an HTTP status/code/reason tuple without falling back to stale auth.
 * @param {unknown} err
 * @returns {{ status: number, reason: string, code: string }}
 */
function classifyProxyAuthError(err) {
  const code = errorCodeOf(err);
  if (code === 'CLOUD_SESSION_CHANGED') {
    return { status: 409, reason: 'Conflict', code };
  }
  const status = err && typeof err === 'object' && typeof (/** @type {any} */ (err)).status === 'number'
    ? Number((/** @type {any} */ (err)).status)
    : 0;
  if (code === 'SERVER_UNREACHABLE' || status >= 500) {
    return { status: 502, reason: 'Bad Gateway', code: code || 'PROXY_UPSTREAM_ERROR' };
  }
  return { status: 401, reason: 'Unauthorized', code: code || 'CLOUD_NOT_SIGNED_IN' };
}

/**
 * Open an authenticated upstream WebSocket upgrade request and pipe it back to the loopback client.
 * Supports single-flight retry once on upstream HTTP 401 before writing rejection to the client socket.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:stream').Duplex} socket
 * @param {Buffer} head
 * @param {{ target: { spaceId: string, upstreamPath: string }, accessToken: string, upstreamOrigin: string, sessionEpoch?: number, userId?: string }} validated
 * @param {{ add(sock: import('node:stream').Duplex): any, delete(sock: import('node:stream').Duplex): boolean }} activeSockets
 * @param {{
 *   refreshAfterUnauthorized?: (failedAccessToken: string, sessionEpoch?: number) => Promise<{ serverOrigin: string, accessToken: string, sessionEpoch?: number, userId?: string } | null>,
 *   getSession?: () => { serverOrigin: string, accessToken: string, sessionEpoch?: number, userId?: string } | null,
 *   blockedControlOrigins?: string[] | (() => string[]),
 *   lookupHost?: (host: string, opts?: any) => Promise<any>,
 *   retried?: boolean,
 * }} [retryOpts]
 */
function forwardUpgradeRequest(req, socket, head, validated, activeSockets, retryOpts = {}) {
  const upstreamUrl = new URL(validated.target.upstreamPath, validated.upstreamOrigin);
  const headers = buildUpstreamHeaders(req, validated.accessToken, validated.target.spaceId);
  headers.connection = 'Upgrade';
  headers.upgrade = 'websocket';
  const transport = upstreamUrl.protocol === 'https:' ? https : http;
  let settled = false;
  activeSockets.add(socket);
  const upReq = transport.request(upstreamUrl, { method: 'GET', headers, agent: false });
  const detachEarly = () => {
    socket.off('close', onClientEarlyEnd);
    socket.off('error', onClientEarlyEnd);
  };
  const onClientEarlyEnd = () => {
    activeSockets.delete(socket);
    if (settled) return;
    settled = true;
    upReq.destroy();
  };
  socket.once('close', onClientEarlyEnd);
  socket.once('error', onClientEarlyEnd);
  upReq.once('upgrade', (upRes, upSocket, upHead) => {
    if (settled || socket.destroyed) {
      activeSockets.delete(socket);
      upSocket.destroy();
      return;
    }
    settled = true;
    detachEarly();
    bridgeUpgradedSockets(socket, upSocket, head, upHead, upRes.headers, activeSockets);
  });
  upReq.once('response', (upRes) => {
    upRes.resume();
    if (settled) return;
    settled = true;
    detachEarly();
    const status = upRes.statusCode && upRes.statusCode >= 400 ? upRes.statusCode : 502;
    const reason = upRes.statusCode && upRes.statusCode >= 400 && upRes.statusMessage ? upRes.statusMessage : 'Bad Gateway';

    if (
      status === 401
      && !retryOpts.retried
      && typeof retryOpts.refreshAfterUnauthorized === 'function'
      && !socket.destroyed
    ) {
      void Promise.resolve(retryOpts.refreshAfterUnauthorized(validated.accessToken, validated.sessionEpoch))
        .then(async (refreshed) => {
          if (socket.destroyed) { activeSockets.delete(socket); return; }
          if (!refreshed || typeof refreshed.accessToken !== 'string' || !refreshed.accessToken.trim()) {
            activeSockets.delete(socket); writeUpgradeRejection(socket, 401, reason); return;
          }
          const bound = { serverOrigin: validated.upstreamOrigin, sessionEpoch: validated.sessionEpoch, userId: validated.userId };
          if (!isSameProxySession(refreshed, bound) || (retryOpts.getSession && !isSameProxySession(retryOpts.getSession(), bound))) {
            activeSockets.delete(socket); writeUpgradeRejection(socket, 409, 'Conflict'); return;
          }
          const retryOrigin = normalizeServerOrigin(refreshed.serverOrigin);
          try {
            await assertUrlNotBlockedControlOrigin(retryOrigin, { blockedOrigins: retryOpts.blockedControlOrigins, lookupImpl: retryOpts.lookupHost });
          } catch {
            activeSockets.delete(socket); writeUpgradeRejection(socket, 403, 'Forbidden'); return;
          }
          forwardUpgradeRequest(req, socket, head, {
            target: validated.target, accessToken: refreshed.accessToken, upstreamOrigin: retryOrigin,
            sessionEpoch: refreshed.sessionEpoch, userId: refreshed.userId ?? validated.userId,
          }, activeSockets, { ...retryOpts, retried: true });
        })
        .catch(() => { activeSockets.delete(socket); writeUpgradeRejection(socket, 401, reason); });
      return;
    }

    activeSockets.delete(socket);
    writeUpgradeRejection(socket, status, reason);
  });
  upReq.once('error', () => {
    activeSockets.delete(socket);
    if (settled) return;
    settled = true;
    detachEarly();
    writeUpgradeRejection(socket, 502, 'Bad Gateway');
  });
  upReq.end();
}

/**
 * Create a main-process loopback reverse proxy (`/cloud-proxy/<spaceId>/*`).
 * Eliminates browser CORS issues for the renderer while keeping Wisle Bearer JWT
 * strictly inside the main process.
 * @param {{
 *   getSession: () => { serverOrigin: string, accessToken: string, sessionEpoch?: number, userId?: string } | null,
 *   ensureFreshSession?: () => Promise<{ serverOrigin: string, accessToken: string, sessionEpoch?: number, userId?: string } | null>,
 *   refreshAfterUnauthorized?: (failedAccessToken: string, sessionEpoch?: number) => Promise<{ serverOrigin: string, accessToken: string, sessionEpoch?: number, userId?: string } | null>,
 *   getAllowedOrigin?: () => string | null,
 *   blockedControlOrigins?: string[] | (() => string[]),
 *   lookupHost?: (host: string, opts?: any) => Promise<any>,
 *   fetchImpl?: typeof fetch,
 *   maxBodyBytes?: number,
 * }} options
 */
function createCloudProxyServer(options) {
  if (!options || typeof options.getSession !== 'function') {
    throw createCloudError('VALIDATION_ERROR', 'createCloudProxyServer requires getSession');
  }
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  const maxBodyBytes = Number.isFinite(options.maxBodyBytes) && Number(options.maxBodyBytes) > 0
    ? Number(options.maxBodyBytes)
    : DEFAULT_MAX_PROXY_BODY_BYTES;

  /** @returns {Promise<{ serverOrigin: string, accessToken: string, sessionEpoch?: number, userId?: string } | null>} */
  async function resolveFreshSession() {
    const before = options.getSession();
    if (!before || typeof before.accessToken !== 'string' || !before.accessToken.trim()) {
      return null;
    }
    if (typeof options.ensureFreshSession !== 'function') {
      return before;
    }
    const fresh = await options.ensureFreshSession();
    if (!fresh) return null;
    if (!isSameProxySession(fresh, before)) {
      throw createCloudError('CLOUD_SESSION_CHANGED', 'Cloud session changed during proxy auth resolution');
    }
    const after = options.getSession();
    if (!after || !isSameProxySession(after, before)) {
      throw createCloudError('CLOUD_SESSION_CHANGED', 'Cloud session changed during proxy auth resolution');
    }
    return fresh;
  }

  const proxyToken = crypto.randomBytes(32).toString('hex');
  /** @type {http.Server | null} */
  let server = null;
  /** @type {string | null} */
  let baseUrl = null;
  let boundPort = 0;
  /** @type {string | null} */
  let boundOrigin = null;

  /**
   * Read optional HTTP request body within size bounds, writing 4xx on failure.
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {string} method
   * @param {Record<string, string>} corsHeaders
   * @returns {Promise<{ ok: true, body: Buffer | undefined } | { ok: false }>}
   */
  async function readOptionalRequestBody(req, res, method, corsHeaders) {
    if (method === 'GET' || method === 'HEAD') return { ok: true, body: undefined };
    try {
      const buf = /** @type {Buffer} */ (await readBodyLimited(req, maxBodyBytes, { buffer: true, res }));
      return { ok: true, body: buf.length > 0 ? buf : undefined };
    } catch (error) {
      const status = /** @type {any} */ (error)?.code === 'BODY_TOO_LARGE' ? 413 : 400;
      sendJsonError(res, status, 'PROXY_BODY_ERROR', errorMessageOf(error), corsHeaders);
      return { ok: false };
    }
  }

  /**
   * Forward authorized proxy request to configured upstream origin with server Bearer JWT.
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {{ spaceId: string, upstreamPath: string }} target
   * @param {{ serverOrigin: string, accessToken: string, sessionEpoch?: number }} session
   * @param {Record<string, string>} corsHeaders
   */
  async function forwardAuthorizedRequest(req, res, target, session, corsHeaders) {
    let upstreamOrigin;
    try {
      upstreamOrigin = normalizeServerOrigin(session.serverOrigin);
    } catch {
      sendJsonError(res, 502, 'INVALID_SERVER_ORIGIN', 'Configured serverOrigin is invalid', corsHeaders);
      return;
    }

    const method = (req.method || 'GET').toUpperCase();
    const bodyOutcome = await readOptionalRequestBody(req, res, method, corsHeaders);
    if (!bodyOutcome.ok) return;

    if (!isSameProxySession(options.getSession(), session)) {
      sendJsonError(res, 409, 'CLOUD_SESSION_CHANGED', 'Cloud session changed before upstream request', corsHeaders);
      return;
    }

    if (res.destroyed || res.writableEnded) return;

    const abortController = new AbortController();
    const onClientClose = () => {
      if (!res.writableFinished) {
        abortController.abort();
      }
    };
    req.once('aborted', onClientClose);
    res.once('close', onClientClose);

    const targetUrl = new URL(target.upstreamPath, upstreamOrigin).toString();
    try {
      await assertUrlNotBlockedControlOrigin(upstreamOrigin, {
        blockedOrigins: options.blockedControlOrigins,
        lookupImpl: options.lookupHost,
      });
    } catch {
      req.off('aborted', onClientClose);
      res.off('close', onClientClose);
      sendJsonError(res, 403, 'SSRF_CONTROL_ORIGIN_BLOCKED', 'Upstream cloud target hits blocked desktop control origin', corsHeaders);
      return;
    }
    const sendUpstream = async (/** @type {string} */ token, /** @type {string} */ origin) => {
      if (origin !== upstreamOrigin) {
        await assertUrlNotBlockedControlOrigin(origin, {
          blockedOrigins: options.blockedControlOrigins,
          lookupImpl: options.lookupHost,
        });
      }
      const url = origin === upstreamOrigin ? targetUrl : new URL(target.upstreamPath, origin).toString();
      const upstreamHeaders = buildUpstreamHeaders(req, token, target.spaceId);
      return await fetchImpl(url, {
        method,
        headers: upstreamHeaders,
        body: bodyOutcome.body ? /** @type {BodyInit} */ (/** @type {unknown} */ (bodyOutcome.body)) : undefined,
        redirect: 'manual',
        signal: abortController.signal,
      });
    };
    /** @type {Response | null} */
    let upstreamRes = null;
    try {
      upstreamRes = await sendUpstream(session.accessToken, upstreamOrigin);
      if (upstreamRes.status === 401 && typeof options.refreshAfterUnauthorized === 'function') {
        const refreshed = await options.refreshAfterUnauthorized(session.accessToken, session.sessionEpoch);
        if (refreshed) {
          await cancelResponseBody(upstreamRes);
          upstreamRes = null;
          if (!isSameProxySession(refreshed, session) || !isSameProxySession(options.getSession(), session)) {
            sendJsonError(res, 409, 'CLOUD_SESSION_CHANGED', 'Cloud session changed during proxy retry', corsHeaders);
            return;
          }
          const retryOrigin = normalizeServerOrigin(refreshed.serverOrigin);
          upstreamRes = await sendUpstream(refreshed.accessToken, retryOrigin);
        }
      }
      if (isRedirectResponse(upstreamRes)) {
        await cancelResponseBody(upstreamRes);
        upstreamRes = null;
        sendJsonError(res, 502, 'PROXY_REDIRECT_BLOCKED', 'Upstream cloud redirect responses are blocked (fail-closed)', corsHeaders);
        return;
      }
      await streamUpstreamResponse(upstreamRes, res, method, corsHeaders);
    } catch {
      await cancelResponseBody(upstreamRes);
      if (res.headersSent || abortController.signal.aborted || res.destroyed) {
        if (!res.destroyed) res.destroy();
      } else {
        sendJsonError(res, 502, 'PROXY_UPSTREAM_ERROR', 'Failed to reach configured cloud server', corsHeaders);
      }
    } finally {
      req.off('aborted', onClientClose);
      res.off('close', onClientClose);
    }
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   */
  async function handleRequest(req, res) {
    if (!isLoopbackAddress(req.socket?.remoteAddress)) {
      sendJsonError(res, 403, 'FORBIDDEN', 'Loopback access only', {});
      return;
    }
    if (!isAllowedProxyHost(req.headers?.host, boundPort)) {
      sendJsonError(res, 403, 'HOST_NOT_ALLOWED', 'Host header is not authorized for local cloud proxy', {});
      return;
    }
    const allowedOrigin = typeof options.getAllowedOrigin === 'function' ? options.getAllowedOrigin() : null;
    const hasAllowedOrigin = typeof allowedOrigin === 'string' && allowedOrigin.trim().length > 0;
    const rawOrigin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const corsOrigin = resolveLoopbackCorsOrigin(rawOrigin, allowedOrigin);
    if ((hasAllowedOrigin || rawOrigin !== undefined) && !corsOrigin) {
      sendJsonError(res, 403, 'CORS_ORIGIN_DENIED', 'Origin is not authorized for local cloud proxy', {});
      return;
    }
    const corsHeaders = buildCorsHeaders(corsOrigin);

    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    const authTarget = authenticateAndParseProxyTarget(req, proxyToken);
    if (!authTarget.ok) {
      sendJsonError(res, authTarget.status, authTarget.code, authTarget.message, corsHeaders);
      return;
    }
    const parsedTarget = authTarget.target;

    let session;
    try {
      session = await resolveFreshSession();
    } catch (err) {
      const mapped = classifyProxyAuthError(err);
      sendJsonError(res, mapped.status, mapped.code, errorMessageOf(err) || 'Cloud authorization failed', corsHeaders);
      return;
    }
    if (!session || typeof session.accessToken !== 'string' || !session.accessToken.trim()) {
      sendJsonError(res, 401, 'CLOUD_NOT_SIGNED_IN', 'Cloud account is not signed in', corsHeaders);
      return;
    }

    await forwardAuthorizedRequest(req, res, parsedTarget, session, corsHeaders);
  }

  /**
   * Bind the loopback proxy HTTP server on `127.0.0.1:0`.
   * @returns {Promise<string>}
   */
  /** @type {Set<import('node:stream').Duplex>} */
  const rawUpgradeSockets = new Set();
  /** @type {Set<() => void>} */
  const drainWaiters = new Set();
  const activeUpgradeSockets = {
    /** @param {import('node:stream').Duplex} sock */
    add(sock) {
      rawUpgradeSockets.add(sock);
      return activeUpgradeSockets;
    },
    /** @param {import('node:stream').Duplex} sock */
    delete(sock) {
      const deleted = rawUpgradeSockets.delete(sock);
      if (deleted && rawUpgradeSockets.size === 0) {
        for (const wake of [...drainWaiters]) wake();
        drainWaiters.clear();
      }
      return deleted;
    },
  };

  /**
   * Async WebSocket upgrade handler supporting proactive token refresh and single-flight 401 retry.
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:stream').Duplex} socket
   * @param {Buffer} head
   */
  async function handleUpgrade(req, socket, head) {
    const validatedTarget = validateProxyUpgradeTarget(req, options, boundPort, proxyToken);
    if (!validatedTarget.ok) {
      writeUpgradeRejection(socket, validatedTarget.status, validatedTarget.reason);
      return;
    }
    let clientGone = false;
    const markGone = () => { clientGone = true; };
    socket.once('close', markGone);
    socket.once('error', markGone);
    let session = null;
    /** @type {unknown} */
    let resolveError = null;
    try {
      session = await resolveFreshSession();
    } catch (err) {
      resolveError = err;
    } finally {
      socket.off('close', markGone);
      socket.off('error', markGone);
    }
    if (clientGone || socket.destroyed) return;
    if (resolveError) {
      const mapped = classifyProxyAuthError(resolveError);
      writeUpgradeRejection(socket, mapped.status, mapped.reason);
      return;
    }
    if (!session || typeof session.accessToken !== 'string' || !session.accessToken.trim() || typeof session.serverOrigin !== 'string') {
      writeUpgradeRejection(socket, 401, 'Unauthorized');
      return;
    }
    let upstreamOrigin;
    try {
      upstreamOrigin = normalizeServerOrigin(session.serverOrigin);
    } catch {
      writeUpgradeRejection(socket, 502, 'Bad Gateway');
      return;
    }
    try {
      await assertUrlNotBlockedControlOrigin(upstreamOrigin, {
        blockedOrigins: options.blockedControlOrigins,
        lookupImpl: options.lookupHost,
      });
    } catch {
      writeUpgradeRejection(socket, 403, 'Forbidden');
      return;
    }
    forwardUpgradeRequest(req, socket, head, {
      target: validatedTarget.target,
      accessToken: session.accessToken,
      upstreamOrigin,
      sessionEpoch: session.sessionEpoch,
      userId: session.userId,
    }, activeUpgradeSockets, {
      refreshAfterUnauthorized: options.refreshAfterUnauthorized,
      getSession: options.getSession,
      blockedControlOrigins: options.blockedControlOrigins,
      lookupHost: options.lookupHost,
      retried: false,
    });
  }

  async function start() {
    if (server && baseUrl) return baseUrl;
    const srv = http.createServer((req, res) => {
      void handleRequest(req, res);
    });
    srv.on('upgrade', (req, socket, head) => {
      void handleUpgrade(req, socket, head);
    });
    await new Promise((resolve, reject) => {
      const onError = (/** @type {Error} */ err) => {
        srv.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        srv.off('error', onError);
        resolve(undefined);
      };
      srv.once('error', onError);
      srv.once('listening', onListening);
      srv.listen(0, '127.0.0.1');
    });
    const addr = srv.address();
    if (!addr || typeof addr === 'string' || !addr.port) {
      srv.close();
      throw createCloudError('PROXY_START_FAILED', 'Failed to bind loopback cloud proxy listener');
    }
    server = srv;
    boundPort = addr.port;
    boundOrigin = `http://127.0.0.1:${addr.port}`;
    activeProxyOrigins.add(boundOrigin);
    registerControlOrigin(boundOrigin);
    baseUrl = `${boundOrigin}/cloud-proxy/${proxyToken}`;
    return baseUrl;
  }

  /**
   * Close the loopback proxy server gracefully.
   * @param {{ drainTimeoutMs?: number }} [stopOpts]
   * @returns {Promise<void>}
   */
  async function stop(stopOpts = {}) {
    const srv = server;
    const drainTimeoutMs = Number.isFinite(stopOpts?.drainTimeoutMs) && Number(stopOpts.drainTimeoutMs) > 0
      ? Number(stopOpts.drainTimeoutMs)
      : 0;
    if (drainTimeoutMs > 0 && rawUpgradeSockets.size > 0) {
      await new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          drainWaiters.delete(finish);
          clearTimeout(timer);
          resolve(undefined);
        };
        const timer = setTimeout(finish, drainTimeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
        drainWaiters.add(finish);
        if (rawUpgradeSockets.size === 0) finish();
      });
    }
    server = null;
    baseUrl = null;
    boundPort = 0;
    if (boundOrigin) {
      activeProxyOrigins.delete(boundOrigin);
      unregisterControlOrigin(boundOrigin);
      boundOrigin = null;
    }
    for (const sock of rawUpgradeSockets) {
      if (!sock.destroyed) sock.destroy();
    }
    rawUpgradeSockets.clear();
    if (!srv) return;
    await new Promise((resolve) => {
      if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
      srv.close(() => resolve(undefined));
    });
  }

  return { start, stop, getBaseUrl: () => baseUrl, isRunning: () => server !== null };
}

module.exports = {
  createCloudProxyServer,
  bridgeUpgradedSockets,
  resolveLoopbackCorsOrigin,
  getActiveCloudProxyOrigins,
};
