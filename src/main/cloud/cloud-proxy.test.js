'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');
const zlib = require('node:zlib');
const WsClient = require('ws');
const { readBodyLimited } = require('../../shared/secret');
const { isBlockedControlUrl } = require('../guest-network-policy');
const {
  createCloudProxyServer,
  bridgeUpgradedSockets,
  resolveLoopbackCorsOrigin,
} = require('./cloud-proxy');

/**
 * Send a raw HTTP/1.1 WebSocket Upgrade probe via `node:http` to inspect exact status & headers.
 * @param {{ port: number, path: string, headers?: Record<string, string> }} opts
 * @returns {Promise<{ statusCode: number, headers: http.IncomingHttpHeaders }>}
 */
function probeUpgrade(opts) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: opts.port,
      path: opts.path,
      method: 'GET',
      agent: false,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
        ...(opts.headers || {}),
      },
    });
    req.once('upgrade', (res, socket) => {
      socket.destroy();
      resolve({ statusCode: 101, headers: res.headers });
    });
    req.once('response', (res) => {
      res.resume();
      resolve({ statusCode: res.statusCode || 0, headers: res.headers });
    });
    req.once('error', reject);
    req.end();
  });
}

test('cloud-proxy injects main-process Bearer JWT, adds CORS for loopback harness, and never leaks tokens back', async () => {
  /** @type {Array<{ method: string, url: string, headers: http.IncomingHttpHeaders, body: string }>} */
  const captured = [];
  const upstream = http.createServer(async (req, res) => {
    const body = req.method === 'POST'
      ? /** @type {string} */ (await readBodyLimited(req, 1024 * 1024, { res }))
      : '';
    captured.push({ method: req.method || 'GET', url: req.url || '/', headers: req.headers, body });
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Set-Cookie': 'upstream_secret=should-not-reach-renderer; HttpOnly',
      Authorization: 'Bearer should-be-stripped',
    });
    res.end(JSON.stringify({ ok: true, data: { proxiedPath: req.url, space: req.headers['x-wisle-space-id'] } }));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upAddr = upstream.address();
  const upstreamOrigin = `http://127.0.0.1:${typeof upAddr === 'object' && upAddr ? upAddr.port : 0}`;

  /** @type {{ serverOrigin: string, accessToken: string } | null} */
  let activeSession = { serverOrigin: upstreamOrigin, accessToken: 'top-secret-user-jwt' };
  const proxy = createCloudProxyServer({
    getSession: () => activeSession,
    getAllowedOrigin: () => 'http://127.0.0.1:4173',
  });

  try {
    const proxyBaseUrl = await proxy.start();
    assert.match(proxyBaseUrl, /^http:\/\/127\.0\.0\.1:\d+\/cloud-proxy\/[0-9a-f]{64}$/);
    const proxyUrl = new URL(proxyBaseUrl);
    const proxyToken = proxyUrl.pathname.split('/')[2];

    // Authorized loopback origin gets CORS headers + injected JWT upstream (not in response).
    const postRes = await fetch(`${proxyBaseUrl}/sp_42/api/v1/spaces/sp_42/sessions`, {
      method: 'POST',
      headers: {
        Origin: 'http://127.0.0.1:4173',
        'Content-Type': 'application/json',
        Authorization: 'Bearer renderer-spoof',
        Cookie: 'harness=1',
        'X-Wisle-Proxy-Token': proxyToken,
      },
      body: JSON.stringify({ title: 'hello' }),
    });
    assert.equal(postRes.status, 200);
    assert.equal(postRes.headers.get('access-control-allow-origin'), 'http://127.0.0.1:4173');
    assert.equal(postRes.headers.get('set-cookie'), null);
    assert.equal(postRes.headers.get('authorization'), null);
    const json = await postRes.json();
    assert.equal(json.data.proxiedPath, '/api/v1/spaces/sp_42/sessions');
    assert.equal(json.data.space, 'sp_42');

    assert.equal(captured.length, 1);
    assert.equal(captured[0].headers.authorization, 'Bearer top-secret-user-jwt');
    assert.equal(captured[0].headers['x-wisle-space-id'], 'sp_42');
    assert.equal(captured[0].headers['x-wisle-proxy-token'], undefined);
    assert.equal(captured[0].headers.cookie, undefined);
    assert.equal(captured[0].body, JSON.stringify({ title: 'hello' }));
    assert.equal(captured[0].url.includes(proxyToken), false);

    // Unauthorized external origin is refused.
    const evilOriginRes = await fetch(`${proxyBaseUrl}/sp_42/api/v1/auth/me`, {
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(evilOriginRes.status, 403);

    // Missing Origin is refused when allowedOrigin is configured.
    const missingOriginRes = await fetch(`${proxyBaseUrl}/sp_42/api/v1/auth/me`);
    assert.equal(missingOriginRes.status, 403);

    // Path traversal blocked even when sent raw over HTTP socket without URL normalization.
    const traversalStatus = await new Promise((resolve, reject) => {
      const req = http.get({
        hostname: proxyUrl.hostname,
        port: Number(proxyUrl.port),
        path: `${proxyUrl.pathname}/sp_42/../secret`,
        headers: { Origin: 'http://127.0.0.1:4173' },
      }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.once('error', reject);
    });
    assert.equal(traversalStatus, 404);

    // Also reject normalized missing-subpath URL from fetch.
    const traversalFetchRes = await fetch(`${proxyBaseUrl}/sp_42/%2e%2e/secret`, {
      headers: { Origin: 'http://127.0.0.1:4173' },
    });
    assert.equal(traversalFetchRes.status, 404);

    // Signed-out session returns 401 cleanly.
    activeSession = null;
    const signedOutRes = await fetch(`${proxyBaseUrl}/sp_42/api/v1/auth/me`, {
      headers: { Origin: 'http://127.0.0.1:4173' },
    });
    assert.equal(signedOutRes.status, 401);
  } finally {
    await proxy.stop();
    await new Promise((resolve) => {
      if (typeof upstream.closeAllConnections === 'function') upstream.closeAllConnections();
      upstream.close(resolve);
    });
  }
});

test('cloud-proxy forwards WebSocket upgrades with Bearer JWT, strips sensitive headers, and enforces Origin/traversal/auth', async () => {
  /** @type {Array<{ url: string | undefined, headers: http.IncomingHttpHeaders }>} */
  const upgradeCaptures = [];
  const upstream = http.createServer((_req, res) => {
    res.writeHead(426);
    res.end();
  });
  upstream.on('upgrade', (req, socket) => {
    upgradeCaptures.push({ url: req.url, headers: req.headers });
    const key = String(req.headers['sec-websocket-key'] || '');
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    const rawProto = typeof req.headers['sec-websocket-protocol'] === 'string'
      ? req.headers['sec-websocket-protocol'].split(',')[0].trim()
      : '';
    const extra = rawProto ? `Sec-WebSocket-Protocol: ${rawProto}\r\n` : '';
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${extra}Set-Cookie: leaked=1\r\nAuthorization: Bearer upstream-leak\r\nWWW-Authenticate: Bearer\r\n\r\n`,
    );
    let pending = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 2) {
        const opcode = pending[0] & 0x0f;
        const masked = (pending[1] & 0x80) !== 0;
        const len = pending[1] & 0x7f;
        const frameSize = 2 + (masked ? 4 : 0) + len;
        if (len >= 126 || pending.length < frameSize) break;
        const mask = masked ? pending.subarray(2, 6) : null;
        const payload = Buffer.from(pending.subarray(masked ? 6 : 2, frameSize));
        if (mask) {
          for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
        }
        pending = pending.subarray(frameSize);
        if (opcode === 0x08) {
          socket.end(Buffer.from([0x88, 0x00]));
          return;
        }
        if (opcode === 0x01) {
          const reply = Buffer.from(`echo:${payload.toString('utf8')}`, 'utf8');
          socket.write(Buffer.concat([Buffer.from([0x81, reply.length]), reply]));
        }
      }
    });
    socket.once('end', () => {
      if (!socket.destroyed) socket.end();
    });
    socket.once('error', () => {
      if (!socket.destroyed) socket.destroy();
    });
  });

  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upAddr = /** @type {import('node:net').AddressInfo} */ (upstream.address());
  const upstreamOrigin = `http://127.0.0.1:${upAddr.port}`;
  /** @type {{ serverOrigin: string, accessToken: string } | null} */
  let activeSession = { serverOrigin: upstreamOrigin, accessToken: 'top-secret-ws-jwt' };
  const proxy = createCloudProxyServer({
    getSession: () => activeSession,
    getAllowedOrigin: () => 'http://127.0.0.1:4173',
  });

  try {
    const proxyBaseUrl = await proxy.start();
    const proxyUrl = new URL(proxyBaseUrl);
    const proxyPort = Number(proxyUrl.port);
    const proxyPathPrefix = proxyUrl.pathname;

    // 1. Authorized loopback WebSocket upgrade + header injection/stripping.
    const okProbe = await probeUpgrade({
      port: proxyPort,
      path: `${proxyPathPrefix}/sp_42/api/v1/spaces/sp_42/ws?channel=terminal`,
      headers: {
        Origin: 'http://127.0.0.1:4173',
        Cookie: 'session=spoof',
        Authorization: 'Bearer renderer-spoof',
        'Sec-WebSocket-Protocol': 'wisle.v1',
      },
    });
    assert.equal(okProbe.statusCode, 101);
    assert.equal(okProbe.headers['sec-websocket-protocol'], 'wisle.v1');
    assert.equal(okProbe.headers['set-cookie'], undefined);
    assert.equal(okProbe.headers.authorization, undefined);
    assert.equal(okProbe.headers['www-authenticate'], undefined);
    assert.equal(upgradeCaptures.length, 1);
    assert.equal(upgradeCaptures[0].url, '/api/v1/spaces/sp_42/ws?channel=terminal');
    assert.equal(upgradeCaptures[0].headers.authorization, 'Bearer top-secret-ws-jwt');
    assert.equal(upgradeCaptures[0].headers['x-wisle-space-id'], 'sp_42');
    assert.equal(upgradeCaptures[0].headers['sec-websocket-protocol'], 'wisle.v1');
    assert.equal(upgradeCaptures[0].headers.cookie, undefined);
    assert.equal(upgradeCaptures[0].headers.origin, undefined);

    // 2. Full-duplex WebSocket frame exchange with authorized Origin header.
    const wsUrl = proxyBaseUrl.replace(/^http:/, 'ws:') + '/sp_42/api/v1/spaces/sp_42/ws';
    const echoed = await new Promise((resolve, reject) => {
      const ws = new WsClient(wsUrl, 'wisle.v1', {
        headers: { Origin: 'http://127.0.0.1:4173' },
      });
      ws.once('open', () => ws.send('hello-wisle-ws'));
      ws.once('message', (raw) => {
        const data = String(raw);
        const proto = ws.protocol;
        ws.close();
        resolve({ data, proto });
      });
      ws.once('error', (err) => reject(err));
    });
    assert.deepEqual(echoed, { data: 'echo:hello-wisle-ws', proto: 'wisle.v1' });
    assert.equal(upgradeCaptures.length, 2);

    // 3. Reject unauthorized Origin, missing Origin, path traversal, and signed-out upgrade without reaching upstream.
    const evilOriginProbe = await probeUpgrade({
      port: proxyPort,
      path: `${proxyPathPrefix}/sp_42/api/v1/spaces/sp_42/ws`,
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(evilOriginProbe.statusCode, 403);

    const missingOriginProbe = await probeUpgrade({
      port: proxyPort,
      path: `${proxyPathPrefix}/sp_42/api/v1/spaces/sp_42/ws`,
    });
    assert.equal(missingOriginProbe.statusCode, 403);

    const traversalRawProbe = await probeUpgrade({
      port: proxyPort,
      path: `${proxyPathPrefix}/sp_42/../secret`,
      headers: { Origin: 'http://127.0.0.1:4173' },
    });
    assert.equal(traversalRawProbe.statusCode, 404);

    const traversalEncodedProbe = await probeUpgrade({
      port: proxyPort,
      path: `${proxyPathPrefix}/sp_42/%2e%2e/secret`,
      headers: { Origin: 'http://127.0.0.1:4173' },
    });
    assert.equal(traversalEncodedProbe.statusCode, 404);

    activeSession = null;
    const signedOutProbe = await probeUpgrade({
      port: proxyPort,
      path: `${proxyPathPrefix}/sp_42/api/v1/spaces/sp_42/ws`,
      headers: { Origin: 'http://127.0.0.1:4173' },
    });
    assert.equal(signedOutProbe.statusCode, 401);
    assert.equal(upgradeCaptures.length, 2);
  } finally {
    await proxy.stop();
    await new Promise((resolve) => {
      if (typeof upstream.closeAllConnections === 'function') upstream.closeAllConnections();
      upstream.close(resolve);
    });
  }
});

test('cloud-proxy strips upstream Content-Encoding and Keep-Alive after fetch decompression', async () => {
  const samplePayload = { ok: true, items: [{ id: 'ses_1', title: 'Gzipped session list' }] };
  const compressed = zlib.gzipSync(Buffer.from(JSON.stringify(samplePayload), 'utf8'));
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Encoding': 'gzip',
      'Keep-Alive': 'timeout=99, max=123',
      'Content-Length': String(compressed.byteLength),
    });
    res.end(compressed);
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upAddr = /** @type {import('node:net').AddressInfo} */ (upstream.address());
  const upstreamOrigin = `http://127.0.0.1:${upAddr.port}`;
  const proxy = createCloudProxyServer({
    getSession: () => ({ serverOrigin: upstreamOrigin, accessToken: 'jwt-gzip' }),
  });
  try {
    const proxyBaseUrl = await proxy.start();
    const proxyUrl = new URL(`${proxyBaseUrl}/sp_gzip/spaces/sp_gzip/api/session/list`);
    const rawResp = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: proxyUrl.hostname,
        port: Number(proxyUrl.port),
        path: `${proxyUrl.pathname}${proxyUrl.search}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Connection: 'close',
        },
      }, (res) => {
        /** @type {Buffer[]} */
        const chunks = [];
        res.on('data', (c) => chunks.push(Buffer.from(c)));
        res.on('end', () => resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        }));
      });
      req.once('error', reject);
      req.end('{}');
    });
    assert.equal(rawResp.statusCode, 200);
    assert.equal(rawResp.headers['content-encoding'], undefined);
    assert.equal(rawResp.headers['keep-alive'], undefined);
    assert.equal(rawResp.headers['content-length'], undefined);
    assert.deepEqual(JSON.parse(rawResp.body.toString('utf8')), samplePayload);
  } finally {
    await proxy.stop();
    await new Promise((resolve) => {
      if (typeof upstream.closeAllConnections === 'function') upstream.closeAllConnections();
      upstream.close(resolve);
    });
  }
});

test('cloud-proxy stop({ drainTimeoutMs }) waits for active WebSocket close before closing server', async () => {
  let upstreamSawCleanClose = false;
  const upstream = http.createServer((_req, res) => {
    res.writeHead(426);
    res.end();
  });
  upstream.on('upgrade', (_req, socket) => {
    const key = String(_req.headers['sec-websocket-key'] || '');
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: wisle.v1\r\n\r\n`,
    );
    socket.on('data', (chunk) => {
      if ((chunk[0] & 0x0f) === 0x08) {
        upstreamSawCleanClose = true;
        socket.end(Buffer.from([0x88, 0x02, 0x03, 0xe8]));
      }
    });
    socket.once('error', () => {
      if (!socket.destroyed) socket.destroy();
    });
  });

  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upAddr = /** @type {import('node:net').AddressInfo} */ (upstream.address());
  const proxy = createCloudProxyServer({
    getSession: () => ({ serverOrigin: `http://127.0.0.1:${upAddr.port}`, accessToken: 'jwt-drain' }),
  });
  try {
    const proxyBaseUrl = await proxy.start();
    const ws = new WebSocket(`${proxyBaseUrl.replace(/^http:/, 'ws:')}/sp_drain/spaces/sp_drain/api/remote.mux`, 'wisle.v1');
    /** @type {unknown[]} */
    const wsErrors = [];
    let closeEvt = null;
    const closed = new Promise((resolve) => {
      ws.addEventListener('error', (err) => wsErrors.push(err));
      ws.addEventListener('close', (evt) => {
        closeEvt = { code: evt.code, wasClean: evt.wasClean };
        resolve(undefined);
      });
    });
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', () => resolve(undefined), { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    const stopPromise = proxy.stop({ drainTimeoutMs: 500 });
    await new Promise((r) => setTimeout(r, 20));
    ws.close(1000, 'client-drain');

    await Promise.all([stopPromise, closed]);
    assert.equal(upstreamSawCleanClose, true);
    assert.equal(wsErrors.length, 0);
    assert.deepEqual(closeEvt, { code: 1000, wasClean: true });
  } finally {
    await proxy.stop();
    await new Promise((resolve) => {
      if (typeof upstream.closeAllConnections === 'function') upstream.closeAllConnections();
      upstream.close(resolve);
    });
  }
});

test('cloud-proxy aborts with 409/401 when session switches during ensureFreshSession or 401 retry (never falls back to stale session)', async () => {
  let upstreamHits = 0;
  let forceUnauthorized = false;
  const upstream = http.createServer((req, res) => {
    upstreamHits += 1;
    if (forceUnauthorized || req.headers.authorization !== 'Bearer jwt-epoch1-fresh') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Expired' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  upstream.on('upgrade', (_req, socket) => {
    upstreamHits += 1;
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.end();
  });

  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upAddr = /** @type {import('node:net').AddressInfo} */ (upstream.address());
  const upstreamOrigin = `http://127.0.0.1:${upAddr.port}`;
  /** @type {{ serverOrigin: string, accessToken: string, sessionEpoch: number, userId: string } | null} */
  let activeSession = { serverOrigin: upstreamOrigin, accessToken: 'jwt-epoch1-old', sessionEpoch: 1, userId: 'u_alice' };
  /** @type {'ok' | 'changed' | 'retry_switched'} */
  let mode = 'changed';

  const proxy = createCloudProxyServer({
    getSession: () => activeSession,
    ensureFreshSession: async () => {
      if (mode === 'changed') {
        activeSession = { serverOrigin: upstreamOrigin, accessToken: 'jwt-epoch2-bob', sessionEpoch: 2, userId: 'u_bob' };
        const err = new Error('Session changed');
        /** @type {any} */ (err).code = 'CLOUD_SESSION_CHANGED';
        throw err;
      }
      return activeSession;
    },
    refreshAfterUnauthorized: async () => {
      if (mode === 'retry_switched') {
        return { serverOrigin: upstreamOrigin, accessToken: 'jwt-epoch2-bob', sessionEpoch: 2, userId: 'u_bob' };
      }
      return { serverOrigin: upstreamOrigin, accessToken: 'jwt-epoch1-fresh', sessionEpoch: 1, userId: 'u_alice' };
    },
  });

  try {
    const proxyBaseUrl = await proxy.start();
    const proxyUrl = new URL(proxyBaseUrl);
    const proxyPort = Number(proxyUrl.port);
    const proxyPathPrefix = proxyUrl.pathname;

    // 1. ensureFreshSession throwing CLOUD_SESSION_CHANGED must return 409 (HTTP & WS) without contacting upstream.
    const httpConflict = await fetch(`${proxyBaseUrl}/sp_42/api/v1/auth/me`);
    assert.equal(httpConflict.status, 409);
    const conflictJson = await httpConflict.json();
    assert.equal(conflictJson.error.code, 'CLOUD_SESSION_CHANGED');
    assert.equal(upstreamHits, 0);

    const wsConflict = await probeUpgrade({ port: proxyPort, path: `${proxyPathPrefix}/sp_42/api/v1/spaces/sp_42/ws` });
    assert.equal(wsConflict.statusCode, 409);
    assert.equal(upstreamHits, 0);

    // 2. Upstream 401 whose refresh returns a different sessionEpoch must reject 409 instead of retrying upstream.
    activeSession = { serverOrigin: upstreamOrigin, accessToken: 'jwt-epoch1-old', sessionEpoch: 1, userId: 'u_alice' };
    mode = 'retry_switched';
    forceUnauthorized = true;
    const retryConflict = await fetch(`${proxyBaseUrl}/sp_42/api/v1/auth/me`);
    assert.equal(retryConflict.status, 409);
    assert.equal(upstreamHits, 1);

    const wsRetryConflict = await probeUpgrade({ port: proxyPort, path: `${proxyPathPrefix}/sp_42/api/v1/spaces/sp_42/ws` });
    assert.equal(wsRetryConflict.statusCode, 409);
    assert.equal(upstreamHits, 2);

    // 3. Switching account/session while proxy is still reading request body aborts with 409 before hitting upstream.
    activeSession = { serverOrigin: upstreamOrigin, accessToken: 'jwt-epoch1-fresh', sessionEpoch: 1, userId: 'u_alice' };
    forceUnauthorized = false;
    const hitsBeforeBodyRace = upstreamHits;
    const bodyRaceRes = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: proxyUrl.hostname,
        port: Number(proxyUrl.port),
        path: `${proxyPathPrefix}/sp_42/api/v1/spaces/sp_42/chat`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { text += c; });
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(text) }));
      });
      req.once('error', reject);
      req.write('{"prompt":');
      setTimeout(() => {
        activeSession = { serverOrigin: upstreamOrigin, accessToken: 'jwt-epoch2-bob', sessionEpoch: 2, userId: 'u_bob' };
        req.end('"hello"}');
      }, 25);
    });
    assert.equal(bodyRaceRes.status, 409);
    assert.equal(bodyRaceRes.json.error.code, 'CLOUD_SESSION_CHANGED');
    assert.equal(upstreamHits, hitsBeforeBodyRace);
  } finally {
    await proxy.stop();
    await new Promise((resolve) => {
      if (typeof upstream.closeAllConnections === 'function') upstream.closeAllConnections();
      upstream.close(resolve);
    });
  }
});

test('cloud-proxy streams chunked downloads incrementally, preserves fixed Content-Length, and handles empty-body responses', async () => {
  /** @type {() => void} */
  let releaseSecondChunk = () => {};
  const secondChunkGate = new Promise((resolve) => {
    releaseSecondChunk = () => resolve(undefined);
  });

  const upstream = http.createServer(async (req, res) => {
    if (req.url === '/spaces/sp_stream/api/chunked') {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Transfer-Encoding': 'chunked',
      });
      res.write('chunk-one:');
      await secondChunkGate;
      res.end('chunk-two');
      return;
    }
    if (req.url === '/spaces/sp_stream/api/fixed') {
      const payload = Buffer.from('fixed-length-body', 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': String(payload.byteLength),
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      res.end(payload);
      return;
    }
    if (req.url === '/spaces/sp_stream/api/no-content') {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upAddr = /** @type {import('node:net').AddressInfo} */ (upstream.address());
  const proxy = createCloudProxyServer({
    getSession: () => ({ serverOrigin: `http://127.0.0.1:${upAddr.port}`, accessToken: 'jwt-stream' }),
  });

  try {
    const proxyBaseUrl = await proxy.start();

    // 1. Chunked response must deliver chunk 1 before upstream sends chunk 2.
    const chunkedResult = await new Promise((resolve, reject) => {
      const req = http.get(`${proxyBaseUrl}/sp_stream/spaces/sp_stream/api/chunked`, (res) => {
        let sawFirstBeforeRelease = false;
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
          if (!sawFirstBeforeRelease && body.includes('chunk-one:')) {
            sawFirstBeforeRelease = true;
            releaseSecondChunk();
          }
        });
        res.on('end', () => resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          body,
          sawFirstBeforeRelease,
        }));
        res.on('error', reject);
      });
      req.once('error', reject);
    });
    assert.equal(chunkedResult.statusCode, 200);
    assert.equal(chunkedResult.headers['content-length'], undefined);
    assert.equal(chunkedResult.sawFirstBeforeRelease, true);
    assert.equal(chunkedResult.body, 'chunk-one:chunk-two');

    // 2. Uncompressed fixed-length response preserves Content-Length.
    const fixedRes = await fetch(`${proxyBaseUrl}/sp_stream/spaces/sp_stream/api/fixed`);
    assert.equal(fixedRes.status, 200);
    assert.equal(fixedRes.headers.get('content-length'), String(Buffer.byteLength('fixed-length-body')));
    assert.equal(await fixedRes.text(), 'fixed-length-body');

    // 3. HEAD and 204 responses finish cleanly without hanging.
    const headRes = await fetch(`${proxyBaseUrl}/sp_stream/spaces/sp_stream/api/fixed`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('content-length'), String(Buffer.byteLength('fixed-length-body')));
    assert.equal(await headRes.text(), '');

    const noContentRes = await fetch(`${proxyBaseUrl}/sp_stream/spaces/sp_stream/api/no-content`);
    assert.equal(noContentRes.status, 204);
    assert.equal(await noContentRes.text(), '');
  } finally {
    releaseSecondChunk();
    await proxy.stop();
    await new Promise((resolve) => {
      if (typeof upstream.closeAllConnections === 'function') upstream.closeAllConnections();
      upstream.close(resolve);
    });
  }
});

test('cloud-proxy flushes SSE headers and events immediately before upstream stream closes', async () => {
  /** @type {() => void} */
  let releaseSecondEvent = () => {};
  const secondEventGate = new Promise((resolve) => {
    releaseSecondEvent = () => resolve(undefined);
  });

  const upstream = http.createServer(async (_req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
    });
    res.flushHeaders();
    res.write('data: first-event\n\n');
    await secondEventGate;
    res.write('data: second-event\n\n');
    res.end();
  });

  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upAddr = /** @type {import('node:net').AddressInfo} */ (upstream.address());
  const proxy = createCloudProxyServer({
    getSession: () => ({ serverOrigin: `http://127.0.0.1:${upAddr.port}`, accessToken: 'jwt-sse' }),
  });

  try {
    const proxyBaseUrl = await proxy.start();
    const sseResult = await new Promise((resolve, reject) => {
      const req = http.get(`${proxyBaseUrl}/sp_sse/spaces/sp_sse/api/events`, (res) => {
        let deliveredBeforeClose = false;
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          text += chunk;
          if (!deliveredBeforeClose && text.includes('data: first-event\n\n')) {
            deliveredBeforeClose = true;
            releaseSecondEvent();
          }
        });
        res.on('end', () => resolve({
          statusCode: res.statusCode,
          contentType: res.headers['content-type'],
          contentLength: res.headers['content-length'],
          deliveredBeforeClose,
          text,
        }));
        res.on('error', reject);
      });
      req.once('error', reject);
    });

    assert.equal(sseResult.statusCode, 200);
    assert.equal(sseResult.contentType, 'text/event-stream; charset=utf-8');
    assert.equal(sseResult.contentLength, undefined);
    assert.equal(sseResult.deliveredBeforeClose, true);
    assert.equal(sseResult.text, 'data: first-event\n\ndata: second-event\n\n');
  } finally {
    releaseSecondEvent();
    await proxy.stop();
    await new Promise((resolve) => {
      if (typeof upstream.closeAllConnections === 'function') upstream.closeAllConnections();
      upstream.close(resolve);
    });
  }
});

test('cloud-proxy cancels discarded 401 response body before retry or 409, and streams 401 when refresh returns null', async () => {
  /** @type {'retry_ok' | 'retry_conflict' | 'refresh_null'} */
  let mode = 'retry_ok';
  let firstBodyCancelled = false;
  let fetchCalls = 0;

  /** @type {typeof fetch} */
  const fetchImpl = async (_input, init) => {
    fetchCalls += 1;
    const headers = /** @type {Record<string, string>} */ (init?.headers || {});
    if (headers.authorization === 'Bearer jwt-stale') {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ ok: false, error: 'expired' })));
          controller.close();
        },
        cancel() {
          firstBodyCancelled = true;
        },
      });
      return new Response(stream, {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    assert.equal(firstBodyCancelled, true, '401 body must be cancelled before issuing retry request');
    return new Response(JSON.stringify({ ok: true, retried: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const activeSession = { serverOrigin: 'http://127.0.0.1:9999', accessToken: 'jwt-stale', sessionEpoch: 1, userId: 'u_1' };
  const proxy = createCloudProxyServer({
    getSession: () => activeSession,
    fetchImpl,
    refreshAfterUnauthorized: async () => {
      if (mode === 'refresh_null') return null;
      if (mode === 'retry_conflict') {
        return { serverOrigin: 'http://127.0.0.1:9999', accessToken: 'jwt-other', sessionEpoch: 2, userId: 'u_2' };
      }
      return { serverOrigin: 'http://127.0.0.1:9999', accessToken: 'jwt-fresh', sessionEpoch: 1, userId: 'u_1' };
    },
  });

  try {
    const proxyBaseUrl = await proxy.start();

    // 1. Successful refresh cancels original 401 body before retrying.
    mode = 'retry_ok';
    firstBodyCancelled = false;
    fetchCalls = 0;
    const okRes = await fetch(`${proxyBaseUrl}/sp_401/spaces/sp_401/api/data`);
    assert.equal(okRes.status, 200);
    assert.deepEqual(await okRes.json(), { ok: true, retried: true });
    assert.equal(firstBodyCancelled, true);
    assert.equal(fetchCalls, 2);

    // 2. Epoch conflict cancels original 401 body before returning 409.
    mode = 'retry_conflict';
    firstBodyCancelled = false;
    fetchCalls = 0;
    const conflictRes = await fetch(`${proxyBaseUrl}/sp_401/spaces/sp_401/api/data`);
    assert.equal(conflictRes.status, 409);
    assert.equal(firstBodyCancelled, true);
    assert.equal(fetchCalls, 1);

    // 3. Refresh returning null preserves original 401 body without cancelling it.
    mode = 'refresh_null';
    firstBodyCancelled = false;
    fetchCalls = 0;
    const passthroughRes = await fetch(`${proxyBaseUrl}/sp_401/spaces/sp_401/api/data`);
    assert.equal(passthroughRes.status, 401);
    assert.deepEqual(await passthroughRes.json(), { ok: false, error: 'expired' });
    assert.equal(firstBodyCancelled, false);
    assert.equal(fetchCalls, 1);
  } finally {
    await proxy.stop();
  }
});

test('cloud-proxy propagates client disconnect via AbortSignal and destroys response on mid-stream upstream error', async () => {
  /** @type {AbortSignal | null} */
  let capturedSignal = null;
  /** @type {() => void} */
  let resolveAborted = () => {};
  const abortedPromise = new Promise((resolve) => {
    resolveAborted = () => resolve(undefined);
  });

  /** @type {'hang' | 'midstream_error'} */
  let mode = 'hang';

  /** @type {typeof fetch} */
  const fetchImpl = async (_input, init) => {
    capturedSignal = init?.signal || null;
    if (mode === 'hang') {
      if (capturedSignal) {
        capturedSignal.addEventListener('abort', () => resolveAborted(), { once: true });
      }
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: connected\n\n'));
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('partial-chunk'));
        setTimeout(() => controller.error(new Error('upstream reset')), 15);
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'Content-Type': 'text/plain' },
    });
  };

  const proxy = createCloudProxyServer({
    getSession: () => ({ serverOrigin: 'http://127.0.0.1:9999', accessToken: 'jwt-abort' }),
    fetchImpl,
  });

  try {
    const proxyBaseUrl = await proxy.start();

    // 1. Client disconnect aborts upstream AbortController signal.
    mode = 'hang';
    await new Promise((resolve, reject) => {
      const req = http.get(`${proxyBaseUrl}/sp_abort/spaces/sp_abort/api/stream`, (res) => {
        res.once('data', () => {
          req.destroy();
          resolve(undefined);
        });
      });
      req.once('error', (err) => {
        if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ECONNRESET') reject(err);
      });
    });
    await abortedPromise;
    assert.equal(capturedSignal?.aborted, true);

    // 2. Mid-stream upstream error after headersSent destroys client socket cleanly.
    mode = 'midstream_error';
    const midStreamOutcome = await new Promise((resolve) => {
      let received = '';
      let sawErrorOrPrematureClose = false;
      const req = http.get(`${proxyBaseUrl}/sp_abort/spaces/sp_abort/api/fail`, (res) => {
        res.setEncoding('utf8');
        res.on('data', (chunk) => { received += chunk; });
        res.on('error', () => {
          sawErrorOrPrematureClose = true;
          resolve({ received, sawErrorOrPrematureClose });
        });
        res.on('close', () => {
          if (!res.complete) sawErrorOrPrematureClose = true;
          resolve({ received, sawErrorOrPrematureClose });
        });
      });
      req.on('error', () => {
        sawErrorOrPrematureClose = true;
        resolve({ received, sawErrorOrPrematureClose });
      });
    });
    assert.equal(midStreamOutcome.received, 'partial-chunk');
    assert.equal(midStreamOutcome.sawErrorOrPrematureClose, true);
  } finally {
    await proxy.stop();
  }
});

test('bridgeUpgradedSockets enables setNoDelay and setKeepAlive(true, 30_000) on both client and upstream sockets', () => {
  const { PassThrough } = require('node:stream');
  const makeTrackedSocket = () => {
    const s = new PassThrough();
    /** @type {any[]} */
    const noDelayCalls = [];
    /** @type {any[]} */
    const keepAliveCalls = [];
    /** @type {any} */ (s).setNoDelay = (/** @type {boolean} */ flag) => { noDelayCalls.push(flag); };
    /** @type {any} */ (s).setKeepAlive = (/** @type {boolean} */ enable, /** @type {number} */ delay) => { keepAliveCalls.push([enable, delay]); };
    return { sock: s, noDelayCalls, keepAliveCalls };
  };
  const client = makeTrackedSocket();
  const upstream = makeTrackedSocket();
  const active = new Set();

  bridgeUpgradedSockets(client.sock, upstream.sock, Buffer.alloc(0), Buffer.alloc(0), {}, active);
  assert.deepEqual(client.noDelayCalls, [true]);
  assert.deepEqual(upstream.noDelayCalls, [true]);
  assert.deepEqual(client.keepAliveCalls, [[true, 30_000]]);
  assert.deepEqual(upstream.keepAliveCalls, [[true, 30_000]]);

  client.sock.destroy();
  upstream.sock.destroy();
});

/**
 * Send raw HTTP bytes over a loopback TCP socket and return the HTTP status code.
 * @param {number} port
 * @param {string} rawRequest
 * @returns {Promise<number>}
 */
function sendRawHttp(port, rawRequest) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
      sock.write(rawRequest);
    });
    let data = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => { data += chunk; });
    sock.on('end', () => {
      const match = /^HTTP\/\d+\.\d+\s+(\d{3})/i.exec(data);
      resolve(match ? Number(match[1]) : 0);
    });
    sock.once('error', reject);
  });
}

test('resolveLoopbackCorsOrigin fails closed when allowedOrigin is unset or mismatched', () => {
  assert.equal(resolveLoopbackCorsOrigin('http://127.0.0.1:4173', null), null);
  assert.equal(resolveLoopbackCorsOrigin('http://localhost:4173', null), null);
  assert.equal(resolveLoopbackCorsOrigin('http://127.0.0.1:4173', ''), null);
  assert.equal(resolveLoopbackCorsOrigin('http://127.0.0.1:9999', 'http://127.0.0.1:4173'), null);
  assert.equal(resolveLoopbackCorsOrigin('https://evil.example', 'http://127.0.0.1:4173'), null);
  assert.equal(resolveLoopbackCorsOrigin(undefined, 'http://127.0.0.1:4173'), null);
  assert.equal(resolveLoopbackCorsOrigin('http://127.0.0.1:4173', 'http://127.0.0.1:4173'), 'http://127.0.0.1:4173');
});

test('cloud-proxy enforces per-boot token, strict Host validation, OPTIONS preflight, and guest network blocking', async () => {
  let upstreamHits = 0;
  /** @type {Array<{ url: string | undefined, headers: http.IncomingHttpHeaders }>} */
  const upstreamCalls = [];
  const upstream = http.createServer((req, res) => {
    upstreamHits += 1;
    upstreamCalls.push({ url: req.url, headers: req.headers });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  upstream.on('upgrade', (req, socket) => {
    upstreamHits += 1;
    upstreamCalls.push({ url: req.url, headers: req.headers });
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upAddr = /** @type {import('node:net').AddressInfo} */ (upstream.address());
  const upstreamOrigin = `http://127.0.0.1:${upAddr.port}`;

  const proxy = createCloudProxyServer({
    getSession: () => ({ serverOrigin: upstreamOrigin, accessToken: 'top-secret-jwt' }),
    getAllowedOrigin: () => 'http://127.0.0.1:4173',
  });

  try {
    const proxyBaseUrl = await proxy.start();
    const proxyUrl = new URL(proxyBaseUrl);
    const proxyPort = Number(proxyUrl.port);
    const proxyToken = proxyUrl.pathname.split('/')[2];

    // 1. Active cloud proxy origin is blocked by guest-network-policy across loopback aliases & WS.
    assert.equal(
      isBlockedControlUrl(new URL(`${proxyBaseUrl}/test-space/api/health`), {
        getHarnessOrigin: () => 'http://127.0.0.1:19999',
      }),
      true,
    );
    assert.equal(
      isBlockedControlUrl(new URL(`http://localhost:${proxyPort}/cloud-proxy/test-space/api/health`), {
        getHarnessOrigin: () => 'http://127.0.0.1:19999',
      }),
      true,
    );
    assert.equal(
      isBlockedControlUrl(new URL(`ws://127.0.0.1:${proxyPort}/cloud-proxy/test-space/ws`), {
        getHarnessOrigin: () => 'http://127.0.0.1:19999',
      }),
      true,
    );

    // 2. DNS rebinding / non-loopback Host header is rejected with 403 on HTTP and WS.
    const rebindHttpStatus = await sendRawHttp(
      proxyPort,
      `GET /cloud-proxy/test-space/api/health HTTP/1.1\r\nHost: rebind.example:${proxyPort}\r\nConnection: close\r\n\r\n`,
    );
    assert.equal(rebindHttpStatus, 403);

    const rebindTokenHttpStatus = await sendRawHttp(
      proxyPort,
      `GET ${proxyUrl.pathname}/test-space/api/health HTTP/1.1\r\nHost: rebind.example:${proxyPort}\r\nOrigin: http://127.0.0.1:4173\r\nConnection: close\r\n\r\n`,
    );
    assert.equal(rebindTokenHttpStatus, 403);

    const rebindWsStatus = await sendRawHttp(
      proxyPort,
      `GET ${proxyUrl.pathname}/test-space/ws HTTP/1.1\r\nHost: rebind.example:${proxyPort}\r\nOrigin: http://127.0.0.1:4173\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
    );
    assert.equal(rebindWsStatus, 403);

    // 3. Missing or wrong proxy token is rejected with 401 on HTTP and WS.
    const missingTokenHttp = await fetch(`http://127.0.0.1:${proxyPort}/cloud-proxy/test-space/api/health`, {
      headers: { Origin: 'http://127.0.0.1:4173' },
    });
    assert.equal(missingTokenHttp.status, 401);

    const wrongTokenHttp = await fetch(`http://127.0.0.1:${proxyPort}/cloud-proxy/${'0'.repeat(64)}/test-space/api/health`, {
      headers: { Origin: 'http://127.0.0.1:4173' },
    });
    assert.equal(wrongTokenHttp.status, 401);

    const missingTokenWs = await probeUpgrade({
      port: proxyPort,
      path: '/cloud-proxy/test-space/api/remote.mux',
      headers: { Origin: 'http://127.0.0.1:4173' },
    });
    assert.equal(missingTokenWs.statusCode, 401);

    const wrongTokenWs = await probeUpgrade({
      port: proxyPort,
      path: `/cloud-proxy/${'0'.repeat(64)}/test-space/api/remote.mux`,
      headers: { Origin: 'http://127.0.0.1:4173' },
    });
    assert.equal(wrongTokenWs.statusCode, 401);

    // None of the unauthorized requests ever reached upstream.
    assert.equal(upstreamHits, 0);

    // 4. OPTIONS preflight succeeds for authorized Origin without token, and fails for unauthorized Origin / Host.
    const preflightOk = await fetch(`http://127.0.0.1:${proxyPort}/cloud-proxy/test-space/api/health`, {
      method: 'OPTIONS',
      headers: { Origin: 'http://127.0.0.1:4173' },
    });
    assert.equal(preflightOk.status, 204);
    assert.equal(preflightOk.headers.get('access-control-allow-origin'), 'http://127.0.0.1:4173');

    const preflightEvil = await fetch(`http://127.0.0.1:${proxyPort}/cloud-proxy/test-space/api/health`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(preflightEvil.status, 403);

    // 5. X-Wisle-Proxy-Token header authentication works and is stripped before forwarding upstream.
    const headerAuthRes = await fetch(`http://127.0.0.1:${proxyPort}/cloud-proxy/test-space/api/health`, {
      headers: {
        Origin: 'http://127.0.0.1:4173',
        'X-Wisle-Proxy-Token': proxyToken,
      },
    });
    assert.equal(headerAuthRes.status, 200);
    assert.equal(upstreamCalls.length, 1);
    assert.equal(upstreamCalls[0].url, '/api/health');
    assert.equal(upstreamCalls[0].headers['x-wisle-proxy-token'], undefined);
    assert.equal(upstreamCalls[0].headers.authorization, 'Bearer top-secret-jwt');

    await proxy.stop();
    // After stop, the port is unregistered from guest-network-policy.
    assert.equal(
      isBlockedControlUrl(new URL(`http://127.0.0.1:${proxyPort}/cloud-proxy/test-space/api/health`), {
        getHarnessOrigin: () => 'http://127.0.0.1:19999',
      }),
      false,
    );
  } finally {
    await proxy.stop();
    await new Promise((resolve) => {
      if (typeof upstream.closeAllConnections === 'function') upstream.closeAllConnections();
      upstream.close(resolve);
    });
  }
});

test('cloud-proxy allowlists /spaces/:spaceId/dsh-bots/rpc and /events with unbuffered SSE and strips spoofed internal headers', async () => {
  /** @type {Array<{ method: string, url: string, headers: http.IncomingHttpHeaders, body: string }>} */
  const captured = [];
  let sseAbortedResolve;
  const sseAborted = new Promise((resolve) => { sseAbortedResolve = resolve; });

  const upstream = http.createServer(async (req, res) => {
    const body = req.method === 'POST'
      ? /** @type {string} */ (await readBodyLimited(req, 1024 * 1024, { res }))
      : '';
    captured.push({ method: req.method || 'GET', url: req.url || '/', headers: req.headers, body });

    if (req.url === '/spaces/sp_bot/dsh-bots/rpc') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'X-Wisle-Placement-Epoch': '7',
        'X-Wisle-Snapshot-Revision': '12',
      });
      res.end(JSON.stringify({ ok: true, result: { bots: [] } }));
      return;
    }

    if (req.url === '/spaces/sp_bot/dsh-bots/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
      });
      res.write('event: ready\ndata: {"ok":true,"placementEpoch":7}\n\n');
      req.once('close', () => sseAbortedResolve(true));
      return;
    }

    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upAddr = /** @type {import('node:net').AddressInfo} */ (upstream.address());
  const upstreamOrigin = `http://127.0.0.1:${upAddr.port}`;

  const proxy = createCloudProxyServer({
    getSession: () => ({ serverOrigin: upstreamOrigin, accessToken: 'bot-space-jwt' }),
    getAllowedOrigin: () => 'http://127.0.0.1:4173',
  });

  try {
    const proxyBaseUrl = await proxy.start();

    // 1. Allowed Bot RPC route injects Bearer + X-Wisle-Space-Id and strips Cookie/Auth/spoofed internal headers.
    const rpcRes = await fetch(`${proxyBaseUrl}/sp_bot/spaces/sp_bot/dsh-bots/rpc`, {
      method: 'POST',
      headers: {
        Origin: 'http://127.0.0.1:4173',
        'Content-Type': 'application/json',
        Cookie: 'session=spoof',
        Authorization: 'Bearer renderer-spoof',
        'X-Wisle-Internal-Token': 'spoof-internal',
        'X-Wisle-Trusted-Actor-Id': 'spoof-actor',
        'X-Wisle-Trusted-Owner-Id': 'spoof-owner',
        'X-Wisle-Placement-Epoch': '7',
        'X-Wisle-Snapshot-Revision': '12',
      },
      body: JSON.stringify({ method: 'bots.list', params: {} }),
    });
    assert.equal(rpcRes.status, 200);
    assert.equal(rpcRes.headers.get('x-wisle-placement-epoch'), '7');
    assert.equal(rpcRes.headers.get('x-wisle-snapshot-revision'), '12');
    assert.match(rpcRes.headers.get('access-control-expose-headers') || '', /X-Wisle-Placement-Epoch/i);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].url, '/spaces/sp_bot/dsh-bots/rpc');
    assert.equal(captured[0].headers.authorization, 'Bearer bot-space-jwt');
    assert.equal(captured[0].headers['x-wisle-space-id'], 'sp_bot');
    assert.equal(captured[0].headers.cookie, undefined);
    assert.equal(captured[0].headers['x-wisle-internal-token'], undefined);
    assert.equal(captured[0].headers['x-wisle-trusted-actor-id'], undefined);
    assert.equal(captured[0].headers['x-wisle-trusted-owner-id'], undefined);
    assert.equal(captured[0].headers['x-wisle-placement-epoch'], '7');
    assert.equal(captured[0].headers['x-wisle-snapshot-revision'], '12');

    // 2. Disallowed bot subpaths and cross-space bot routes are rejected before reaching upstream.
    const badSubpath = await fetch(`${proxyBaseUrl}/sp_bot/spaces/sp_bot/dsh-bots/admin`, {
      headers: { Origin: 'http://127.0.0.1:4173' },
    });
    assert.equal(badSubpath.status, 404);

    const crossSpace = await fetch(`${proxyBaseUrl}/sp_bot/spaces/sp_other/dsh-bots/rpc`, {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:4173', 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'bots.list', params: {} }),
    });
    assert.equal(crossSpace.status, 404);
    assert.equal(captured.length, 1);

    // 3. Allowed SSE route streams immediately with X-Accel-Buffering: no + Cache-Control: no-store and aborts upstream on client close.
    const sseController = new AbortController();
    const sseRes = await fetch(`${proxyBaseUrl}/sp_bot/spaces/sp_bot/dsh-bots/events`, {
      headers: { Origin: 'http://127.0.0.1:4173', Accept: 'text/event-stream' },
      signal: sseController.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/i);
    assert.equal(sseRes.headers.get('x-accel-buffering'), 'no');
    assert.equal(sseRes.headers.get('cache-control'), 'no-store');
    const reader = sseRes.body.getReader();
    const firstChunk = await reader.read();
    const text = new TextDecoder().decode(firstChunk.value);
    assert.match(text, /event: ready/);
    sseController.abort();
    await reader.cancel().catch(() => { /* Stream already aborted by sseController.abort(). */ });

    const aborted = await Promise.race([
      sseAborted,
      new Promise((resolve) => setTimeout(() => resolve(false), 1500)),
    ]);
    assert.equal(aborted, true, 'upstream SSE request must abort promptly when client disconnects');
  } finally {
    await proxy.stop();
    await new Promise((resolve) => {
      if (typeof upstream.closeAllConnections === 'function') upstream.closeAllConnections();
      upstream.close(resolve);
    });
  }
});

test('cloud-proxy enforces strict path allowlist (outerSpaceId === innerSpaceId) and exposes Cloud-Share CORS headers', async () => {
  const { buildCorsHeaders } = require('./cloud-proxy-security');
  const cors = buildCorsHeaders('http://127.0.0.1:4173');
  assert.match(cors['Access-Control-Allow-Headers'], /X-Wisle-Target-Device-Id/);
  assert.match(cors['Access-Control-Allow-Headers'], /X-Wisle-Origin-Machine-Id/);
  assert.match(cors['Access-Control-Expose-Headers'], /X-Wisle-Target-Device-Id/);
  assert.match(cors['Access-Control-Expose-Headers'], /X-Wisle-Origin-Machine-Id/);

  let upstreamHits = 0;
  const upstream = http.createServer((req, res) => {
    upstreamHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, url: req.url }));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upAddr = /** @type {import('node:net').AddressInfo} */ (upstream.address());
  const proxy = createCloudProxyServer({
    getSession: () => ({ serverOrigin: `http://127.0.0.1:${upAddr.port}`, accessToken: 'jwt-allowlist' }),
    getAllowedOrigin: () => 'http://127.0.0.1:4173',
  });

  try {
    const proxyBaseUrl = await proxy.start();
    const hdrs = { Origin: 'http://127.0.0.1:4173' };

    // Blocked cross-space & non-allowlisted paths MUST return 404 before touching upstream.
    const forbiddenPaths = [
      '/sp_a/spaces/sp_b/api/session/list',
      '/sp_a/spaces/sp_b/api/remote.mux',
      '/sp_a/api/v1/spaces/sp_b/sessions',
      '/sp_a/api/v1/spaces/sp_b/devices',
      '/sp_a/spaces/sp_a/admin/secret',
      '/sp_a/spaces/sp_a/api',
      '/sp_a/api/v1/spaces/sp_a',
      '/sp_a/api/v1/credentials/cred_1/unseal',
      '/sp_a/api/v1/devices/dev_1/revoke',
      '/sp_a/api/v1/auth/logout',
      '/sp_a/dsh-bots/rpc',
      '/sp_a/%73paces/sp_b/api/session/list',
      '/sp_a/admin/debug',
    ];
    for (const p of forbiddenPaths) {
      const res = await fetch(`${proxyBaseUrl}${p}`, { headers: hdrs });
      assert.equal(res.status, 404, `forbidden proxy path ${p} must be rejected with 404`);
    }
    assert.equal(upstreamHits, 0, 'forbidden routes must never hit upstream');

    // Allowed same-space routes succeed and forward Cloud-Share targeting headers.
    const allowedPaths = [
      '/sp_a/spaces/sp_a/api/session/list',
      '/sp_a/api/v1/spaces/sp_a/devices',
      '/sp_a/api/v1/server-info',
      '/sp_a/api/v1/auth/me',
    ];
    for (const p of allowedPaths) {
      const res = await fetch(`${proxyBaseUrl}${p}`, {
        headers: {
          ...hdrs,
          'X-Wisle-Target-Device-Id': 'dev_abc',
          'X-Wisle-Origin-Machine-Id': 'mch_0123456789abcdef0123456789abcdef',
        },
      });
      assert.equal(res.status, 200, `allowed proxy path ${p} must succeed`);
    }
    assert.equal(upstreamHits, allowedPaths.length);
  } finally {
    await proxy.stop();
    await new Promise((resolve) => {
      if (typeof upstream.closeAllConnections === 'function') upstream.closeAllConnections();
      upstream.close(resolve);
    });
  }
});

test('BUG-PROXY-302-SSRF-PASSTHROUGH regression: cloud-proxy blocks upstream 3xx redirects with 502 PROXY_REDIRECT_BLOCKED and strips Location', async () => {
  const { buildClientResponseHeaders } = require('./cloud-proxy-security');
  const strippedHeaders = buildClientResponseHeaders(
    new Headers({ Location: 'http://127.0.0.1:59999/desktop/secret', 'Content-Type': 'application/json' }),
    {},
  );
  assert.equal(strippedHeaders.location, undefined);
  assert.equal(strippedHeaders.Location, undefined);

  let controlPortHits = 0;
  const controlServer = http.createServer((_req, res) => {
    controlPortHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ secret: 'SHOULD_NEVER_BE_REACHED' }));
  });
  await new Promise((resolve) => controlServer.listen(0, '127.0.0.1', resolve));
  const controlAddr = /** @type {import('node:net').AddressInfo} */ (controlServer.address());
  const controlOrigin = `http://127.0.0.1:${controlAddr.port}`;

  let retryCount = 0;
  const upstream = http.createServer((req, res) => {
    if (req.url === '/spaces/sp_a/api/trigger-302') {
      res.writeHead(302, { Location: `${controlOrigin}/desktop/secret-control-route` });
      res.end('redirecting');
      return;
    }
    if (req.url === '/spaces/sp_a/api/trigger-307') {
      res.writeHead(307, { Location: `${controlOrigin}/desktop/secret-307` });
      res.end();
      return;
    }
    if (req.url === '/spaces/sp_a/api/retry-then-302') {
      retryCount += 1;
      if (retryCount === 1) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      res.writeHead(302, { Location: `${controlOrigin}/desktop/secret-after-retry` });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upAddr = /** @type {import('node:net').AddressInfo} */ (upstream.address());
  const upstreamOrigin = `http://127.0.0.1:${upAddr.port}`;

  const proxy = createCloudProxyServer({
    getSession: () => ({ serverOrigin: upstreamOrigin, accessToken: 'jwt-redirect-test', sessionEpoch: 1, userId: 'u_1' }),
    refreshAfterUnauthorized: async () => ({ serverOrigin: upstreamOrigin, accessToken: 'jwt-redirect-refreshed', sessionEpoch: 1, userId: 'u_1' }),
    getAllowedOrigin: () => 'http://127.0.0.1:4173',
    blockedControlOrigins: [controlOrigin],
  });

  try {
    const proxyBaseUrl = await proxy.start();
    const hdrs = { Origin: 'http://127.0.0.1:4173' };

    for (const p of ['/sp_a/spaces/sp_a/api/trigger-302', '/sp_a/spaces/sp_a/api/trigger-307', '/sp_a/spaces/sp_a/api/retry-then-302']) {
      // Manual redirect inspection
      const manualRes = await fetch(`${proxyBaseUrl}${p}`, { headers: hdrs, redirect: 'manual' });
      assert.equal(manualRes.status, 502, `${p} must fail closed with 502`);
      assert.equal(manualRes.headers.get('location'), null, `${p} must never leak Location header`);
      const manualJson = await manualRes.json();
      assert.equal(manualJson.error?.code, 'PROXY_REDIRECT_BLOCKED');

      // Default browser/renderer fetch (`redirect: 'follow'`) must never reach the control port
      const followRes = await fetch(`${proxyBaseUrl}${p}`, { headers: hdrs });
      assert.equal(followRes.status, 502, `${p} with redirect:follow must stay 502`);
      assert.equal(followRes.headers.get('location'), null);
    }

    assert.equal(controlPortHits, 0, 'blocked loopback control port must receive 0 hits');
  } finally {
    await proxy.stop();
    await new Promise((resolve) => {
      if (typeof upstream.closeAllConnections === 'function') upstream.closeAllConnections();
      upstream.close(resolve);
    });
    await new Promise((resolve) => {
      if (typeof controlServer.closeAllConnections === 'function') controlServer.closeAllConnections();
      controlServer.close(resolve);
    });
  }
});
