'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const test = require('node:test');
const { URL } = require('node:url');
const { WebSocket, WebSocketServer } = require('ws');
const {
  CONNECTION_STATES,
  computeBackoffMs,
  createConnectionFsm,
} = require('./connection-fsm');
const {
  probeEnvironment,
  decideProbeAction,
} = require('./readiness-probe');
const {
  WS_PROTOCOL_V2,
  WS_AUTH_PREFIX,
  getActiveLoopbackOrigins,
  createEnvironmentGateway,
} = require('./environment-gateway');
const { isBlockedControlUrl } = require('../../guest-network-policy');
const { readBodyLimited } = require('../../../shared/secret');
const { openFetchSse } = require('../../../shared/env-client/fetch-sse');

/**
 * Send a raw HTTP/1.1 request directly over TCP so we can forge arbitrary
 * `Host` / `Origin` headers that Node's `fetch` refuses to let callers override.
 * @param {{ port: number, method: string, path: string, headers: Record<string, string>, body?: string }} req
 * @returns {Promise<{ status: number, headers: Record<string, string>, body: string }>}
 */
function rawHttpRequest({ port, method, path, headers, body = '' }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      const lines = [`${method} ${path} HTTP/1.1`];
      for (const [k, v] of Object.entries(headers)) {
        lines.push(`${k}: ${v}`);
      }
      if (body) {
        lines.push(`Content-Length: ${Buffer.byteLength(body)}`);
      }
      lines.push('Connection: close', '', body);
      socket.write(lines.join('\r\n'));
    });
    /** @type {Buffer[]} */
    const chunks = [];
    socket.on('data', (c) => chunks.push(c));
    socket.on('error', reject);
    socket.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const sepIdx = raw.indexOf('\r\n\r\n');
      const head = sepIdx >= 0 ? raw.slice(0, sepIdx) : raw;
      const resBody = sepIdx >= 0 ? raw.slice(sepIdx + 4) : '';
      const headerLines = head.split('\r\n');
      const statusMatch = /^HTTP\/1\.\d\s+(\d+)/.exec(headerLines[0] || '');
      const status = statusMatch ? Number.parseInt(statusMatch[1], 10) : 0;
      /** @type {Record<string, string>} */
      const resHeaders = {};
      for (let i = 1; i < headerLines.length; i += 1) {
        const idx = headerLines[i].indexOf(':');
        if (idx > 0) {
          resHeaders[headerLines[i].slice(0, idx).toLowerCase()] = headerLines[i].slice(idx + 1).trim();
        }
      }
      resolve({ status, headers: resHeaders, body: resBody });
    });
  });
}

/**
 * Start a mock upstream HTTP + WS + SSE server on `127.0.0.1:0` that records
 * every incoming request header/path for security assertions.
 */
async function startMockUpstream() {
  /** @type {Array<{ method: string, url: string, headers: http.IncomingHttpHeaders, body: string }>} */
  const receivedHttp = [];
  /** @type {Array<{ url: string, headers: http.IncomingHttpHeaders }>} */
  const receivedWs = [];
  /** @type {Array<{ aborted: boolean, res: http.ServerResponse }>} */
  const activeSseClients = [];

  const wss = new WebSocketServer({ noServer: true });
  const server = http.createServer((req, res) => {
    const url = req.url || '/';
    if (url.includes('/dsh-bots/events')) {
      receivedHttp.push({ method: req.method || 'GET', url, headers: { ...req.headers }, body: '' });
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        'set-cookie': 'upstream_secret=leak; HttpOnly',
      });
      res.flushHeaders?.();
      const tracker = { aborted: false, res };
      activeSseClients.push(tracker);
      req.on('close', () => {
        tracker.aborted = true;
      });
      res.write('id: evt-1\nevent: bot.status\ndata: {"bot":"yuyu","status":"online"}\n\n');
      setTimeout(() => {
        if (!tracker.aborted && !res.writableEnded) {
          res.write('id: evt-2\ndata: line-a\ndata: line-b\n\n');
        }
      }, 25);
      return;
    }

    if (url.includes('/api/slow-post')) {
      const tracker = { aborted: false, res };
      activeSseClients.push(tracker);
      req.on('close', () => {
        if (!res.writableFinished) tracker.aborted = true;
      });
      res.on('close', () => {
        if (!res.writableFinished) tracker.aborted = true;
      });
      readBodyLimited(req, 1024 * 1024, { res }).then(() => {
        // Deliberately delay headers so client can abort mid-flight after POST body ended.
        setTimeout(() => {
          if (!tracker.aborted && !res.writableEnded) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ slow: true }));
          }
        }, 500);
      }).catch(() => { tracker.aborted = true; });
      return;
    }

    if (url.includes('/api/redirect-trap')) {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
      return;
    }

    readBodyLimited(req, 1024 * 1024, { res }).then((rawBody) => {
      const body = String(rawBody);
      receivedHttp.push({ method: req.method || 'GET', url, headers: { ...req.headers }, body });
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': 'session=should_be_scrubbed',
        'www-authenticate': 'Bearer realm="secret"',
        location: 'https://evil-redirect.example/leak',
        'x-upstream-ok': '1',
      });
      res.end(JSON.stringify({ ok: true, echoedUrl: url, echoedBody: body ? JSON.parse(body) : null }));
    }).catch(() => {
      if (!res.writableEnded) {
        res.writeHead(400);
        res.end();
      }
    });
  });

  server.on('upgrade', (req, socket, head) => {
    receivedWs.push({ url: req.url || '/', headers: { ...req.headers } });
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (data, isBinary) => {
        ws.send(`echo:${data.toString()}`, { binary: isBinary });
      });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = /** @type {net.AddressInfo} */ (server.address());
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    receivedHttp,
    receivedWs,
    activeSseClients,
    close: async () => {
      for (const client of activeSseClients) {
        try { client.res.end(); } catch { /* ignore */ }
      }
      for (const ws of wss.clients) {
        ws.terminate();
      }
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    },
  };
}

test('EnvironmentGateway enforces DNS-rebinding Host, Origin, token, query-token, WS subprotocol, and header scrubbing', async () => {
  const upstream = await startMockUpstream();
  const trustedOrigin = 'http://127.0.0.1:4190';
  const gateway = createEnvironmentGateway({ trustedOrigins: [trustedOrigin] });
  const { origin, port, gatewayToken } = await gateway.start();

  try {
    // 1. Registered in guest-network-policy active loopback origins
    assert.ok(getActiveLoopbackOrigins().includes(origin));
    assert.equal(isBlockedControlUrl(new URL(`${origin}/env/t1/api/ping`)), true);
    assert.equal(isBlockedControlUrl(new URL(`http://localhost:${port}/env/t1/api/ping`)), true);

    const targetKey = 'tgt_cloud_space_1';
    const reg = gateway.registerTarget(targetKey, {
      upstreamOrigin: upstream.origin,
      spaceId: 'spc_real_42',
      tenantId: 'ten_real_99',
      kind: 'primary-cloud',
      ssrfPolicy: { allowLoopbackDev: true, allowHttp: true },
      getUpstreamAuth: () => ({ token: 'upstream_scoped_dp_token_v2', tokenType: 'Bearer' }),
    });
    assert.equal(reg.generationId, 1);

    // 2. DNS-rebinding Host: evil.com:PORT -> 403
    const evilHostRes = await rawHttpRequest({
      port,
      method: 'POST',
      path: `/env/${targetKey}/api/models/catalog`,
      headers: {
        Host: `evil.com:${port}`,
        'X-Wisle-Gateway-Token': gatewayToken,
      },
      body: '{}',
    });
    assert.equal(evilHostRes.status, 403);
    assert.equal(JSON.parse(evilHostRes.body).error.code, 'HOST_MISMATCH');

    // Also reject localhost:<port> (must be literal 127.0.0.1:<port>)
    const localhostHostRes = await rawHttpRequest({
      port,
      method: 'POST',
      path: `/env/${targetKey}/api/models/catalog`,
      headers: {
        Host: `localhost:${port}`,
        'X-Wisle-Gateway-Token': gatewayToken,
      },
      body: '{}',
    });
    assert.equal(localhostHostRes.status, 403);

    // 3. Missing or wrong X-Wisle-Gateway-Token -> 401
    const missingTok = await rawHttpRequest({
      port,
      method: 'POST',
      path: `/env/${targetKey}/api/models/catalog`,
      headers: { Host: `127.0.0.1:${port}` },
      body: '{}',
    });
    assert.equal(missingTok.status, 401);

    const wrongTok = await rawHttpRequest({
      port,
      method: 'POST',
      path: `/env/${targetKey}/api/models/catalog`,
      headers: {
        Host: `127.0.0.1:${port}`,
        'X-Wisle-Gateway-Token': 'wrong-token-value',
      },
      body: '{}',
    });
    assert.equal(wrongTok.status, 401);

    // 4. Cross-origin Origin: https://evil.com -> 403 + NO ACAO header
    const evilOrigin = await rawHttpRequest({
      port,
      method: 'POST',
      path: `/env/${targetKey}/api/models/catalog`,
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: 'https://evil.com',
        'X-Wisle-Gateway-Token': gatewayToken,
      },
      body: '{}',
    });
    assert.equal(evilOrigin.status, 403);
    assert.equal(evilOrigin.headers['access-control-allow-origin'], undefined);
    assert.equal(evilOrigin.headers['access-control-allow-credentials'], undefined);

    // 5. Query-string token -> 401 even when valid header token is also passed
    const queryTok = await rawHttpRequest({
      port,
      method: 'GET',
      path: `/env/${targetKey}/api/ping?token=${encodeURIComponent(gatewayToken)}`,
      headers: {
        Host: `127.0.0.1:${port}`,
        'X-Wisle-Gateway-Token': gatewayToken,
      },
    });
    assert.equal(queryTok.status, 401);
    assert.equal(JSON.parse(queryTok.body).error.code, 'TOKEN_IN_QUERY_FORBIDDEN');

    // 6. Authenticated request with trusted Origin + incoming/outgoing header scrubbing + authoritative tenant/space
    const goodRes = await rawHttpRequest({
      port,
      method: 'POST',
      path: `/env/${targetKey}/dsh-bots/rpc`,
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: trustedOrigin,
        'Content-Type': 'application/json',
        'X-Wisle-Gateway-Token': gatewayToken,
        Cookie: 'renderer_secret=do_not_forward',
        Authorization: 'Bearer renderer_spoof',
        Referer: 'http://127.0.0.1:4190/secret-page',
        'X-Wisle-Trusted-Role': 'superadmin',
        'X-Wisle-Internal-Bypass': 'true',
        'X-Wisle-Tenant-Id': 'ten_spoofed_evil',
        'X-Wisle-Space-Id': 'spc_spoofed_evil',
      },
      body: JSON.stringify({ method: 'bots.list', params: {} }),
    });
    assert.equal(goodRes.status, 200);
    assert.equal(goodRes.headers['access-control-allow-origin'], trustedOrigin);
    assert.notEqual(goodRes.headers['access-control-allow-origin'], '*');
    assert.equal(goodRes.headers['access-control-allow-credentials'], undefined);
    // Outgoing scrubbed headers must be absent
    assert.equal(goodRes.headers['set-cookie'], undefined);
    assert.equal(goodRes.headers['www-authenticate'], undefined);
    assert.equal(goodRes.headers.location, undefined);
    assert.equal(goodRes.headers['x-upstream-ok'], '1');

    // Verify upstream received scrubbed headers + authoritative tenant/space + upstream scoped token
    const seen = upstream.receivedHttp[upstream.receivedHttp.length - 1];
    assert.equal(seen.url, '/spaces/spc_real_42/dsh-bots/rpc');
    assert.equal(seen.headers.cookie, undefined);
    assert.equal(seen.headers.origin, undefined);
    assert.equal(seen.headers.referer, undefined);
    assert.equal(seen.headers['x-wisle-gateway-token'], undefined);
    assert.equal(seen.headers['x-wisle-trusted-role'], undefined);
    assert.equal(seen.headers['x-wisle-internal-bypass'], undefined);
    assert.equal(seen.headers['x-wisle-tenant-id'], 'ten_real_99');
    assert.equal(seen.headers['x-wisle-space-id'], 'spc_real_42');
    assert.equal(seen.headers.authorization, 'Bearer upstream_scoped_dp_token_v2');

    // 7. Upstream 3xx redirect blocked by SSRF guard & path traversal blocked
    const redirectRes = await rawHttpRequest({
      port,
      method: 'GET',
      path: `/env/${targetKey}/api/redirect-trap`,
      headers: {
        Host: `127.0.0.1:${port}`,
        'X-Wisle-Gateway-Token': gatewayToken,
      },
    });
    assert.equal(redirectRes.status, 502);
    assert.equal(JSON.parse(redirectRes.body).error.code, 'SSRF_REDIRECT_BLOCKED');

    const traversalRes = await rawHttpRequest({
      port,
      method: 'GET',
      path: `/env/${targetKey}/api/..%2f..%2fsecret`,
      headers: {
        Host: `127.0.0.1:${port}`,
        'X-Wisle-Gateway-Token': gatewayToken,
      },
    });
    assert.equal(traversalRes.status, 400);
    assert.equal(JSON.parse(traversalRes.body).error.code, 'PATH_TRAVERSAL_BLOCKED');

    // Encoded backslash (%5c) and encoded NUL/CRLF (%00/%0d%0a) rejected with 400
    const backslashRes = await rawHttpRequest({
      port,
      method: 'GET',
      path: `/env/${targetKey}/api/..%5c..%5csecret`,
      headers: {
        Host: `127.0.0.1:${port}`,
        'X-Wisle-Gateway-Token': gatewayToken,
      },
    });
    assert.equal(backslashRes.status, 400);
    assert.equal(JSON.parse(backslashRes.body).error.code, 'INVALID_PATH');

    const nulRes = await rawHttpRequest({
      port,
      method: 'GET',
      path: `/env/${targetKey}/api/foo%00bar`,
      headers: {
        Host: `127.0.0.1:${port}`,
        'X-Wisle-Gateway-Token': gatewayToken,
      },
    });
    assert.equal(nulRes.status, 400);
    assert.equal(JSON.parse(nulRes.body).error.code, 'INVALID_PATH');

    // Explicit empty Origin: header rejected 403 without ACAO
    const emptyOriginRes = await rawHttpRequest({
      port,
      method: 'GET',
      path: `/env/${targetKey}/api/ping`,
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: '',
        'X-Wisle-Gateway-Token': gatewayToken,
      },
    });
    assert.equal(emptyOriginRes.status, 403);
    assert.equal(emptyOriginRes.headers['access-control-allow-origin'], undefined);

    // Trusted Origin receives exact ACAO + Vary on 401/404 gateway errors (never '*' or ACAC)
    const trusted401 = await rawHttpRequest({
      port,
      method: 'GET',
      path: `/env/${targetKey}/api/ping`,
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: trustedOrigin,
        'X-Wisle-Gateway-Token': 'bad-token',
      },
    });
    assert.equal(trusted401.status, 401);
    assert.equal(trusted401.headers['access-control-allow-origin'], trustedOrigin);
    assert.equal(trusted401.headers.vary, 'Origin');
    assert.equal(trusted401.headers['access-control-allow-credentials'], undefined);

    // 7b. WebSocket with wrong auth token -> 401; untrusted Origin -> 403
    const wsBadTokenStatus = await new Promise((resolve) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/env/${targetKey}/api/remote.mux`,
        [WS_PROTOCOL_V2, `${WS_AUTH_PREFIX}wrong_token`],
        { headers: { Origin: trustedOrigin } },
      );
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
      ws.on('error', () => {});
    });
    assert.equal(wsBadTokenStatus, 401);

    const wsEvilOriginStatus = await new Promise((resolve) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/env/${targetKey}/api/remote.mux`,
        [WS_PROTOCOL_V2, `${WS_AUTH_PREFIX}${gatewayToken}`],
        { headers: { Origin: 'https://evil.com' } },
      );
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
      ws.on('error', () => {});
    });
    assert.equal(wsEvilOriginStatus, 403);

    // 8. WebSocket query-string token -> WS close code 4001 (never echoes token)
    const wsQueryClose = await new Promise((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/env/${targetKey}/api/remote.mux?token=${encodeURIComponent(gatewayToken)}`,
        [WS_PROTOCOL_V2, `${WS_AUTH_PREFIX}${gatewayToken}`],
        { headers: { Origin: trustedOrigin } },
      );
      let upgradeProtoHeader = '';
      ws.on('upgrade', (res) => {
        upgradeProtoHeader = String(res.headers['sec-websocket-protocol'] || '');
      });
      ws.on('close', (code, reason) => {
        resolve({ code, reason: reason.toString('utf8'), upgradeProtoHeader });
      });
      ws.on('error', reject);
    });
    assert.equal(wsQueryClose.code, 4001);
    assert.equal(wsQueryClose.upgradeProtoHeader.includes(gatewayToken), false);

    // 9. WebSocket valid subprotocol auth echoes ONLY 'wisle.v2' (NEVER token!) and relays frames
    const wsOk = await new Promise((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/env/${targetKey}/api/remote.mux`,
        [WS_PROTOCOL_V2, `${WS_AUTH_PREFIX}${gatewayToken}`],
        { headers: { Origin: trustedOrigin, Cookie: 'ws_cookie=scrub_me' } },
      );
      let echoedProtocol = '';
      ws.on('upgrade', (res) => {
        echoedProtocol = String(res.headers['sec-websocket-protocol'] || '');
      });
      ws.on('open', () => {
        ws.send('hello-mux');
      });
      ws.on('message', (data) => {
        ws.close(1000);
        resolve({ echoedProtocol, reply: data.toString('utf8') });
      });
      ws.on('error', reject);
    });
    assert.equal(wsOk.echoedProtocol, WS_PROTOCOL_V2);
    assert.equal(wsOk.echoedProtocol.includes(gatewayToken), false);
    assert.equal(wsOk.reply, 'echo:hello-mux');
    const seenWs = upstream.receivedWs[upstream.receivedWs.length - 1];
    assert.equal(seenWs.url, '/spaces/spc_real_42/api/remote.mux');
    assert.equal(seenWs.headers.cookie, undefined);
    assert.equal(seenWs.headers['sec-websocket-protocol'], undefined);
    assert.equal(seenWs.headers.authorization, 'Bearer upstream_scoped_dp_token_v2');
    assert.equal(seenWs.headers['x-wisle-tenant-id'], 'ten_real_99');

    // 10. Authenticated fetch SSE proxying + AbortSignal propagation
    const ac = new AbortController();
    /** @type {import('../../../shared/env-client/fetch-sse').SseEventMessage[]} */
    const sseEvents = [];
    const sseHandle = openFetchSse({
      url: `${origin}/env/${targetKey}/dsh-bots/events`,
      gatewayToken,
      lastEventId: 'evt-0',
      signal: ac.signal,
      onEvent: (ev) => {
        sseEvents.push(ev);
        if (sseEvents.length >= 2) {
          ac.abort();
        }
      },
    });
    await sseHandle.done;
    assert.equal(sseEvents.length, 2);
    assert.equal(sseEvents[0].id, 'evt-1');
    assert.equal(sseEvents[0].event, 'bot.status');
    assert.deepEqual(JSON.parse(sseEvents[0].data), { bot: 'yuyu', status: 'online' });
    assert.equal(sseEvents[1].id, 'evt-2');
    assert.equal(sseEvents[1].data, 'line-a\nline-b');

    // Wait briefly for upstream abort propagation
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(upstream.activeSseClients[0].aborted, true);
  } finally {
    await gateway.stop();
    await upstream.close();
  }

  // After stop(), loopback origin is removed from active set
  assert.equal(getActiveLoopbackOrigins().includes(origin), false);
});

test('EnvironmentGateway generation-tagged stale teardown NEVER evicts newer live gateway route', async () => {
  const upstream = await startMockUpstream();
  const gateway = createEnvironmentGateway();
  const { origin, gatewayToken } = await gateway.start();

  try {
    const targetKey = 'tgt_gen_race';
    const gen1 = gateway.registerTarget(targetKey, {
      upstreamOrigin: upstream.origin,
      spaceId: 'spc_old',
      ssrfPolicy: { allowLoopbackDev: true, allowHttp: true },
    });
    const gen2 = gateway.registerTarget(targetKey, {
      upstreamOrigin: upstream.origin,
      spaceId: 'spc_new',
      ssrfPolicy: { allowLoopbackDev: true, allowHttp: true },
    });
    assert.ok(gen2.generationId > gen1.generationId);

    // Stale teardown for gen1 MUST be a no-op
    const staleResult = gateway.unregisterTarget(targetKey, gen1.generationId);
    assert.equal(staleResult.removed, false);
    assert.equal(staleResult.stale, true);
    assert.equal(staleResult.currentGenId, gen2.generationId);

    // gen2 remains live and serves requests
    const liveRes = await fetch(`${origin}/env/${targetKey}/api/ping`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Wisle-Gateway-Token': gatewayToken,
      },
      body: '{}',
    });
    assert.equal(liveRes.status, 200);
    const body = /** @type {{ echoedUrl: string }} */ (await liveRes.json());
    assert.equal(body.echoedUrl, '/spaces/spc_new/api/ping');

    // Matching gen2 teardown removes the route cleanly
    const currentResult = gateway.unregisterTarget(targetKey, gen2.generationId);
    assert.equal(currentResult.removed, true);
    assert.equal(currentResult.stale, false);
    assert.equal(gateway.getTargetInfo(targetKey), null);
  } finally {
    await gateway.stop();
    await upstream.close();
  }
});

test('ConnectionState 6-state FSM enforces monotonic generationId, stale teardown immunity, and bounded backoff', () => {
  /** @type {Array<{ id: number, fn: () => void, delayMs: number, cleared: boolean }>} */
  const timers = [];
  let timerSeq = 0;
  let clock = 1000;

  const fsm = createConnectionFsm({
    targetKey: 'tgt_fsm_1',
    now: () => { clock += 10; return clock; },
    backoff: { baseMs: 500, maxMs: 4000, factor: 2, jitterRatio: 0.2, random: () => 0.5 },
    setTimer: (fn, delayMs) => {
      const entry = { id: ++timerSeq, fn, delayMs, cleared: false };
      timers.push(entry);
      return /** @type {any} */ (entry);
    },
    clearTimer: (handle) => {
      /** @type {{ cleared: boolean }} */ (/** @type {unknown} */ (handle)).cleared = true;
    },
  });

  /** @type {import('./connection-fsm').ConnectionTransitionEvent[]} */
  const events = [];
  fsm.onTransition((ev) => events.push(ev));

  assert.equal(fsm.getState(), CONNECTION_STATES.IDLE);

  // Start generation 1: Idle -> Probing -> Connected -> Degraded -> Reconnecting
  const s1 = fsm.beginSession({ reason: 'initial_connect' });
  assert.equal(s1.generationId, 1);
  assert.equal(fsm.getState(), CONNECTION_STATES.PROBING);

  assert.equal(fsm.markConnected(1, 'probe_ok').applied, true);
  assert.equal(fsm.getState(), CONNECTION_STATES.CONNECTED);

  assert.equal(fsm.markDegraded(1, 'heartbeat_slow', 'HEARTBEAT_LATE').applied, true);
  assert.equal(fsm.getState(), CONNECTION_STATES.DEGRADED);

  let staleRetryFired = false;
  const r1 = fsm.scheduleReconnect(1, () => { staleRetryFired = true; }, { reason: 'socket_drop' });
  assert.equal(r1.applied, true);
  assert.equal(fsm.getState(), CONNECTION_STATES.RECONNECTING);
  assert.equal(r1.backoffMs, 450); // 500 * (0.8 + 0.5*0.2)

  // Start generation 2 before gen 1 timer fires
  const s2 = fsm.beginSession({ reason: 'manual_reconnect' });
  assert.equal(s2.generationId, 2);
  assert.equal(timers[0].cleared, true);

  // Even if the stale timer callback somehow runs, it must be ignored
  timers[0].fn();
  assert.equal(staleRetryFired, false);

  // Gen 2 connects
  assert.equal(fsm.markConnected(2, 'probe_ok_v2').applied, true);
  assert.equal(fsm.getState(), CONNECTION_STATES.CONNECTED);

  // Stale teardown for gen 1 MUST NOT evict gen 2
  const staleTeardown = fsm.teardown(1, 'old_socket_close');
  assert.equal(staleTeardown.applied, false);
  assert.equal(staleTeardown.stale, true);
  assert.equal(fsm.getState(), CONNECTION_STATES.CONNECTED);

  // Stale callback guard rejects gen 1, accepts gen 2
  assert.equal(fsm.guardCallback(1, () => 'bad').applied, false);
  const okGuard = fsm.guardCallback(2, () => 'good');
  assert.equal(okGuard.applied, true);
  assert.equal(okGuard.value, 'good');

  // Matching teardown transitions Connected -> Disconnected -> Idle
  assert.equal(fsm.teardown(2, 'user_disconnect').applied, true);
  assert.equal(fsm.getState(), CONNECTION_STATES.DISCONNECTED);

  // Superseding Probing -> Probing via beginSession() works cleanly without deadlock
  const s3 = fsm.beginSession({ reason: 'probe_gen3' });
  assert.equal(s3.generationId, 3);
  assert.equal(fsm.getState(), CONNECTION_STATES.PROBING);
  const s4 = fsm.beginSession({ reason: 'supersede_slow_probe' });
  assert.equal(s4.generationId, 4);
  assert.equal(fsm.getState(), CONNECTION_STATES.PROBING);
  assert.equal(fsm.markConnected(3).applied, false);
  assert.equal(fsm.markConnected(4).applied, true);
  assert.equal(fsm.teardown(4, 'cleanup_for_idle').applied, true);

  // Invalid transition from Disconnected -> Connected throws coded error
  assert.throws(
    () => fsm.transition(CONNECTION_STATES.CONNECTED, { genId: 4 }),
    (err) => err && typeof err === 'object' && /** @type {{ code?: string }} */ (err).code === 'FSM_INVALID_TRANSITION',
  );

  // P1 #2: Disconnected -> Reconnecting is allowed (e.g. transient restore retry after detach)
  assert.equal(fsm.transition(CONNECTION_STATES.RECONNECTING, { genId: 4, reason: 'retry_after_disconnect' }).applied, true);
  assert.equal(fsm.getState(), CONNECTION_STATES.RECONNECTING);
  assert.equal(fsm.teardown(4, 'cleanup_back_to_disconnected').applied, true);

  assert.equal(fsm.resetToIdle('cleanup').applied, true);
  assert.equal(fsm.getState(), CONNECTION_STATES.IDLE);

  // Invalid scheduleReconnect from Idle must NOT mutate attempt counter or timers
  const snapBefore = fsm.getSnapshot();
  const timersBefore = timers.length;
  assert.throws(
    () => fsm.scheduleReconnect(snapBefore.generationId, () => {}),
    (err) => err && typeof err === 'object' && /** @type {{ code?: string }} */ (err).code === 'FSM_INVALID_TRANSITION',
  );
  assert.equal(fsm.getSnapshot().attempt, snapBefore.attempt);
  assert.equal(timers.length, timersBefore);

  // Verify bounded jittered backoff clamps at maxMs
  assert.equal(computeBackoffMs(0, { baseMs: 500, maxMs: 4000, jitterRatio: 0.25, random: () => 0 }), 375);
  assert.equal(computeBackoffMs(0, { baseMs: 500, maxMs: 4000, jitterRatio: 0.25, random: () => 1 }), 500);
  assert.equal(computeBackoffMs(10, { baseMs: 500, maxMs: 4000, jitterRatio: 0.25, random: () => 1 }), 4000);
  assert.ok(events.length >= 6);
  fsm.dispose();
});

test('ReadinessProbe supports v2 probe+session ready, v1 fallback, and decideProbeAction', async () => {
  // 1. v2 probe ready + session ready -> reuse
  const v2Provider = /** @type {any} */ ({
    origin: 'https://cloud.wisle.ai',
    probeSpace: async () => ({
      state: 'ready',
      compatible: true,
      protocolVersion: 2,
      sessionReadMode: 'readOpen',
      modelCatalogReady: true,
      defaultModelId: 'deepseek-reasoner',
      reasonCode: 'OK',
    }),
  });
  const v2Ready = await probeEnvironment({
    provider: v2Provider,
    spaceId: 'spc_1',
    sessionId: 'sess_1',
    requestContext: { accessToken: 'tok_v2', tenantId: 'ten_1' },
    checkSessionReady: async () => ({ ready: true }),
  });
  assert.equal(v2Ready.state, 'ready');
  assert.equal(v2Ready.mode, 'v2');
  assert.equal(v2Ready.capabilities.sessionReadMode, 'readOpen');
  assert.equal(v2Ready.defaultModelId, 'deepseek-reasoner');
  assert.equal(decideProbeAction(v2Ready), 'reuse');

  // 2. v2 runtime ready but session not ready yet -> wait
  const v2SessionWaiting = await probeEnvironment({
    provider: v2Provider,
    spaceId: 'spc_1',
    sessionId: 'sess_1',
    requestContext: { accessToken: 'tok_v2' },
    checkSessionReady: async () => ({ ready: false, reasonCode: 'SESSION_HYDRATING' }),
  });
  assert.equal(v2SessionWaiting.state, 'waiting');
  assert.equal(v2SessionWaiting.reasonCode, 'SESSION_HYDRATING');
  assert.equal(decideProbeAction(v2SessionWaiting), 'wait');

  // 3. v2 incompatible protocol -> replace
  const v2Incompatible = await probeEnvironment({
    provider: /** @type {any} */ ({
      probeSpace: async () => ({
        state: 'ready',
        compatible: false,
        protocolVersion: 99,
        modelCatalogReady: true,
        reasonCode: 'PROTOCOL_INCOMPATIBLE',
      }),
    }),
    spaceId: 'spc_1',
    requestContext: { accessToken: 'tok_v2' },
  });
  assert.equal(v2Incompatible.compatible, false);
  assert.equal(decideProbeAction(v2Incompatible), 'replace');

  // 4. v1 fallback when /runtime/probe returns 404 -> uses getRuntimeStatus + models/catalog
  const v1Provider = /** @type {any} */ ({
    origin: 'https://v1.wisle.ai',
    probeSpace: async () => {
      const err = Object.assign(new Error('Not Found'), { status: 404 });
      throw err;
    },
    getRuntimeStatus: async () => ({ spaceId: 'spc_v1', state: 'running' }),
  });
  const v1Ready = await probeEnvironment({
    provider: v1Provider,
    spaceId: 'spc_v1',
    requestContext: { accessToken: 'tok_v1' },
    probeModelCatalog: async () => ({
      ready: true,
      models: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }],
      defaultModelId: 'deepseek-chat',
    }),
  });
  assert.equal(v1Ready.mode, 'v1-fallback');
  assert.equal(v1Ready.state, 'ready');
  assert.equal(v1Ready.protocolVersion, 1);
  assert.equal(v1Ready.capabilities.sessionReadMode, 'legacyFollow');
  assert.equal(v1Ready.defaultModelId, 'deepseek-chat');
  assert.equal(decideProbeAction(v1Ready), 'reuse');

  // 5. v1 frozen runtime -> fail
  const v1Frozen = await probeEnvironment({
    provider: /** @type {any} */ ({
      probeSpace: async () => { throw Object.assign(new Error('Not Found'), { status: 404 }); },
      getRuntimeStatus: async () => ({ spaceId: 'spc_v1', state: 'frozen' }),
    }),
    spaceId: 'spc_v1',
    requestContext: { accessToken: 'tok_v1' },
  });
  assert.equal(v1Frozen.state, 'failed');
  assert.equal(v1Frozen.reasonCode, 'RUNTIME_FROZEN');
  assert.equal(decideProbeAction(v1Frozen), 'fail');
});

test('EnvironmentGateway enforces allowedLoopbackOrigins, scrubs spoofed DPoP, prevents async WS teardown leak, and aborts slow POST', async () => {
  const upstream = await startMockUpstream();
  const gateway = createEnvironmentGateway({ trustedOrigins: ['http://127.0.0.1:4190'] });
  const { origin, port, gatewayToken } = await gateway.start();

  try {
    // 1. allowedLoopbackOrigins enforced by resolvePinnedUpstream
    gateway.registerTarget('tgt_loopback_denied', {
      upstreamOrigin: upstream.origin,
      spaceId: 'spc_lb',
      ssrfPolicy: {
        allowLoopbackDev: true,
        allowHttp: true,
        allowedLoopbackOrigins: ['http://127.0.0.1:65500'],
      },
    });
    const deniedRes = await rawHttpRequest({
      port,
      method: 'GET',
      path: '/env/tgt_loopback_denied/api/ping',
      headers: {
        Host: `127.0.0.1:${port}`,
        'X-Wisle-Gateway-Token': gatewayToken,
      },
    });
    assert.equal(deniedRes.status, 403);
    assert.equal(JSON.parse(deniedRes.body).error.code, 'SSRF_LOOPBACK_ORIGIN_DENIED');

    // 1b. P1 #1: allowedLoopbackOrigins enforced even when explicit policy.proxyUrl is configured
    gateway.registerTarget('tgt_loopback_proxy_denied', {
      upstreamOrigin: upstream.origin,
      spaceId: 'spc_lb_proxy',
      ssrfPolicy: {
        allowLoopbackDev: true,
        allowHttp: true,
        allowedLoopbackOrigins: ['http://127.0.0.1:65500'],
        proxyUrl: 'http://127.0.0.1:7890',
      },
    });
    const proxyDeniedRes = await rawHttpRequest({
      port,
      method: 'GET',
      path: '/env/tgt_loopback_proxy_denied/api/ping',
      headers: {
        Host: `127.0.0.1:${port}`,
        'X-Wisle-Gateway-Token': gatewayToken,
      },
    });
    assert.equal(proxyDeniedRes.status, 403);
    assert.equal(JSON.parse(proxyDeniedRes.body).error.code, 'SSRF_LOOPBACK_ORIGIN_DENIED');

    // 2. Spoofed client DPoP header is scrubbed and getUpstreamAuth receives per-request context
    /** @type {Array<{ method: string, url: string, targetKey: string }>} */
    const authContexts = [];
    gateway.registerTarget('tgt_dpop', {
      upstreamOrigin: upstream.origin,
      spaceId: 'spc_dpop',
      tenantId: 'ten_dpop',
      ssrfPolicy: { allowLoopbackDev: true, allowHttp: true },
      getUpstreamAuth: (ctx) => {
        authContexts.push({ method: ctx.method, url: ctx.url, targetKey: ctx.targetKey });
        return { token: 'dpop_bound_tok', tokenType: 'DPoP', dpopProof: `proof:${ctx.method}:${ctx.url}` };
      },
    });
    const dpopRes = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/env/tgt_dpop/api/session/open',
      headers: {
        Host: `127.0.0.1:${port}`,
        'Content-Type': 'application/json',
        'X-Wisle-Gateway-Token': gatewayToken,
        DPoP: 'forged_client_dpop_proof',
      },
      body: '{"id":"s1"}',
    });
    assert.equal(dpopRes.status, 200);
    assert.equal(authContexts.length, 1);
    assert.equal(authContexts[0].method, 'POST');
    assert.equal(authContexts[0].targetKey, 'tgt_dpop');
    const lastHttp = upstream.receivedHttp[upstream.receivedHttp.length - 1];
    assert.equal(lastHttp.headers.authorization, 'DPoP dpop_bound_tok');
    assert.equal(lastHttp.headers.dpop, `proof:POST:${upstream.origin}/spaces/spc_dpop/api/session/open`);

    // 3. Async teardown race during bridgeWebSocket never opens a dangling upstream WS
    /** @type {() => void} */
    let releaseAuth = () => {};
    const authGate = new Promise((resolve) => { releaseAuth = () => resolve(undefined); });
    const wsBefore = upstream.receivedWs.length;
    const raceReg = gateway.registerTarget('tgt_ws_race', {
      upstreamOrigin: upstream.origin,
      spaceId: 'spc_ws_race',
      ssrfPolicy: { allowLoopbackDev: true, allowHttp: true },
      getUpstreamAuth: async () => {
        await authGate;
        return { token: 'late_tok', tokenType: 'Bearer' };
      },
    });
    const wsClosedPromise = new Promise((resolve) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/env/tgt_ws_race/api/remote.mux`,
        [WS_PROTOCOL_V2, `${WS_AUTH_PREFIX}${gatewayToken}`],
      );
      ws.on('open', () => {
        // Unregister route while bridgeWebSocket is still awaiting getUpstreamAuth
        gateway.unregisterTarget('tgt_ws_race', raceReg.generationId);
        releaseAuth();
      });
      ws.on('close', (code) => resolve(code));
      ws.on('error', () => {});
    });
    await wsClosedPromise;
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(upstream.receivedWs.length, wsBefore, 'torn-down route must not open dangling upstream WS');

    // 4. POST client abort after request body ended immediately aborts slow upstream request
    const postAc = new AbortController();
    const slowFetch = fetch(`${origin}/env/tgt_dpop/api/slow-post`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Wisle-Gateway-Token': gatewayToken,
      },
      body: JSON.stringify({ prompt: 'hi' }),
      signal: postAc.signal,
    }).catch((err) => err);
    await new Promise((r) => setTimeout(r, 35));
    postAc.abort();
    await slowFetch;
    await new Promise((r) => setTimeout(r, 40));
    const slowTracker = upstream.activeSseClients[upstream.activeSseClients.length - 1];
    assert.equal(slowTracker.aborted, true, 'aborting POST client must abort upstream request');
  } finally {
    await gateway.stop();
    await upstream.close();
  }
});

test('ConnectionFsm supports Warming and Sleeping readiness states and transitions cleanly to Connected', () => {
  const fsm = createConnectionFsm({ targetKey: 'tgt_warm' });
  const { generationId } = fsm.beginSession({ reason: 'probe' });
  assert.equal(fsm.markSleeping(generationId, 'RUNTIME_NOT_RUNNING').applied, true);
  assert.equal(fsm.getState(), CONNECTION_STATES.SLEEPING);
  assert.equal(fsm.markWarming(generationId, 'RUNTIME_STARTING').applied, true);
  assert.equal(fsm.getState(), CONNECTION_STATES.WARMING);
  assert.equal(fsm.markConnected(generationId, 'ready').applied, true);
  assert.equal(fsm.getState(), CONNECTION_STATES.CONNECTED);
  assert.equal(fsm.markSleeping(generationId, 'idle_suspend').applied, true);
  assert.equal(fsm.getState(), CONNECTION_STATES.SLEEPING);
  fsm.dispose();
});

test('EnvironmentGateway enforces WS backpressure limit and ping/pong heartbeat watchdog', async () => {
  // 1. WS backpressure closes client with 1008 WS_BACKPRESSURE_LIMIT when pending queue overflows
  const upstream = await startMockUpstream();
  let releaseAuth = () => {};
  const authGate = new Promise((r) => { releaseAuth = () => r(undefined); });
  const gateway = createEnvironmentGateway({
    trustedOrigins: ['http://127.0.0.1:4190'],
    maxPendingWsMessages: 2,
    wsHeartbeatIntervalMs: 35,
    wsHeartbeatTimeoutMs: 25,
  });
  const { port, gatewayToken } = await gateway.start();

  try {
    gateway.registerTarget('tgt_bp', {
      upstreamOrigin: upstream.origin,
      spaceId: 'spc_bp',
      ssrfPolicy: { allowLoopbackDev: true, allowHttp: true },
      getUpstreamAuth: async () => {
        await authGate;
        return { token: 'tok', tokenType: 'Bearer' };
      },
    });
    const bpClosed = await new Promise((resolve) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/env/tgt_bp/api/remote.mux`,
        [WS_PROTOCOL_V2, `${WS_AUTH_PREFIX}${gatewayToken}`],
      );
      ws.on('open', () => {
        ws.send('m1');
        ws.send('m2');
        ws.send('m3');
      });
      ws.on('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
      ws.on('error', () => {});
    });
    releaseAuth();
    assert.equal(bpClosed.code, 1008);
    assert.equal(bpClosed.reason, 'WS_BACKPRESSURE_LIMIT');

    // 2. Heartbeat closes stalled upstream WS when upstream ignores ping frames
    const silentServer = http.createServer();
    const silentWss = new WebSocketServer({ noServer: true });
    silentServer.on('upgrade', (req, socket, head) => {
      silentWss.handleUpgrade(req, socket, head, (ws) => {
        // Intercept raw socket so ws never sends automatic pong replies
        ws._socket.pause();
      });
    });
    await new Promise((r) => silentServer.listen(0, '127.0.0.1', r));
    const silentPort = /** @type {import('node:net').AddressInfo} */ (silentServer.address()).port;
    try {
      gateway.registerTarget('tgt_silent', {
        upstreamOrigin: `http://127.0.0.1:${silentPort}`,
        spaceId: 'spc_silent',
        ssrfPolicy: { allowLoopbackDev: true, allowHttp: true },
      });
      const hbClosed = await new Promise((resolve) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/env/tgt_silent/api/remote.mux`,
          [WS_PROTOCOL_V2, `${WS_AUTH_PREFIX}${gatewayToken}`],
        );
        ws.on('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
        ws.on('error', () => {});
      });
      assert.equal(hbClosed.code, 1011);
      assert.equal(hbClosed.reason, 'WS_HEARTBEAT_TIMEOUT');
    } finally {
      for (const c of silentWss.clients) c.terminate();
      silentWss.close();
      silentServer.closeAllConnections?.();
      await new Promise((r) => silentServer.close(r));
    }
  } finally {
    await gateway.stop();
    await upstream.close();
  }
});
