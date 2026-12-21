'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { withOwnedTempDir } = require('../../shared/fs-safe');
const { constantTimeEqual, readBodyLimited } = require('../../shared/secret');
const { createWorkspaceAuthority } = require('../workspace-authority');
const { createCloudDeviceStore } = require('./device-store');
const { createCloudRuntime } = require('./cloud-runtime');

function createFakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (/** @type {string} */ s) => Buffer.from(`dpapi:${s}`, 'utf8'),
    decryptString: (/** @type {Buffer} */ buf) => {
      const text = buf.toString('utf8');
      if (!text.startsWith('dpapi:')) throw new Error('Bad seal ciphertext');
      return text.slice('dpapi:'.length);
    },
  };
}

/**
 * Send a raw HTTP/1.1 WebSocket Upgrade probe via `node:http`.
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

test('single-flight concurrent 401 refresh across all 6 consumers issues exactly one token exchange without CLOUD_SESSION_CHANGED', async () => {
  await withOwnedTempDir('wisle-singleflight-401-', async (tmpDir) => {
    const userDataDir = path.join(tmpDir, 'userdata');
    fs.mkdirSync(userDataDir, { recursive: true });

    let validAccessToken = 'jwt-initial';
    let validRefreshToken = 'ref-initial';
    let refreshCalls = 0;
    /** @type {string[]} */
    const refreshIdempotencyKeys = [];
    let upgradeCount = 0;

    const server = http.createServer(async (req, res) => {
      const raw = req.method === 'POST' || req.method === 'PATCH' || req.method === 'PUT'
        ? /** @type {string} */ (await readBodyLimited(req, 4 * 1024 * 1024, { res }))
        : '';
      const body = raw ? JSON.parse(raw) : {};
      const ok = (/** @type {any} */ data, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data }));
      };
      const fail = (status, code, message) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: { code, message } }));
      };

      if (req.url === '/api/v1/server-info') {
        return ok({ serverId: 'srv_1', serverMode: 'official', displayName: 'Wisle Cloud' });
      }
      if (req.method === 'POST' && req.url === '/api/v1/auth/login') {
        return ok({
          tokenType: 'Bearer',
          accessToken: validAccessToken,
          refreshToken: validRefreshToken,
          expiresInSec: 900,
          user: {
            id: 'usr_1',
            email: 'alice@example.com',
            username: 'alice',
            displayName: 'Alice',
            avatarUrl: '/api/v1/auth/avatars/a1.png',
            hasPassword: true,
            updatedAtMs: 1000,
          },
          defaultSpace: { id: 'sp_1', name: 'Personal', role: 'owner', ownerUserId: 'usr_1' },
        });
      }
      if (req.method === 'POST' && req.url === '/api/v1/auth/oauth/token') {
        refreshCalls += 1;
        refreshIdempotencyKeys.push(String(req.headers['idempotency-key'] || ''));
        assert.equal(body.grant_type, 'refresh_token');
        assert.equal(body.refresh_token, validRefreshToken);
        // Hold briefly so all 6 concurrent 401 callers hit the in-flight lock.
        await new Promise((r) => setTimeout(r, 40));
        validAccessToken = 'jwt-rotated-2';
        validRefreshToken = 'ref-rotated-2';
        return ok({
          tokenType: 'Bearer',
          accessToken: validAccessToken,
          refreshToken: validRefreshToken,
          expiresInSec: 900,
          user: {
            id: 'usr_1',
            email: 'alice@example.com',
            username: 'alice',
            displayName: 'Alice',
            avatarUrl: '/api/v1/auth/avatars/a1.png',
            hasPassword: true,
            updatedAtMs: 1000,
          },
        });
      }

      if (!constantTimeEqual(String(req.headers.authorization || ''), `Bearer ${validAccessToken}`)) {
        return fail(401, 'AUTH_TOKEN_EXPIRED', 'Access token expired');
      }

      if (req.method === 'POST' && req.url === '/api/v1/devices/register') {
        return ok({ deviceId: 'dev_1', deviceSecret: 'dsec_1', serverId: 'srv_1' }, 201);
      }
      if (req.method === 'GET' && req.url === '/api/v1/auth/me') {
        return ok({
          user: {
            id: 'usr_1',
            email: 'alice@example.com',
            username: 'alice',
            displayName: 'Alice',
            avatarUrl: '/api/v1/auth/avatars/a1.png',
            hasPassword: true,
            updatedAtMs: 1000,
          },
          spaces: [{ id: 'sp_1', name: 'Personal', role: 'owner', ownerUserId: 'usr_1' }],
        });
      }
      if (req.method === 'GET' && req.url?.startsWith('/api/v1/devices')) {
        return ok({ items: [{ id: 'dev_1', name: 'Workstation', online: true }] });
      }
      if (req.method === 'GET' && req.url?.startsWith('/api/v1/billing/account')) {
        return ok({ balanceCents: 500, currency: 'USD', quotaLimitCents: null, usedThisPeriodCents: 0, status: 'active' });
      }
      if (req.method === 'GET' && req.url?.startsWith('/api/v1/billing/ledger')) {
        return ok({ items: [], total: 0, limit: 20, offset: 0 });
      }
      if (req.method === 'GET' && req.url?.startsWith('/api/v1/credentials')) {
        return ok({ items: [{ id: 'cred_1', provider: 'deepseek', scope: 'personal', authKind: 'api_key' }] });
      }
      if (req.method === 'GET' && req.url === '/api/v1/linked-servers') {
        return ok({ enabled: true, oidcIssuer: origin, servers: [] });
      }
      if (req.method === 'POST' && req.url === '/spaces/sp_1/api/ping') {
        return ok({ pong: body.msg || 'ok' });
      }
      return fail(404, 'NOT_FOUND', String(req.url));
    });

    server.on('upgrade', (req, socket) => {
      upgradeCount += 1;
      if (!constantTimeEqual(String(req.headers.authorization || ''), `Bearer ${validAccessToken}`)) {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      const key = String(req.headers['sec-websocket-key'] || '');
      const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      socket.once('end', () => { if (!socket.destroyed) socket.destroy(); });
      socket.once('error', () => { if (!socket.destroyed) socket.destroy(); });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
    const origin = `http://127.0.0.1:${addr.port}`;

    let clockMs = 1_750_000_000_000;
    const stateEvents = [];
    const runtime = createCloudRuntime({
      userDataDir,
      officialServerOrigin: origin,
      safeStorage: createFakeSafeStorage(),
      clientVersion: '1.0.0',
      workspaceAuthority: createWorkspaceAuthority({ workspace: tmpDir }),
      now: () => clockMs,
      webSocketFactory: () => {
        const ws = new EventEmitter();
        /** @type {any} */ (ws).readyState = 1;
        /** @type {any} */ (ws).send = () => {};
        /** @type {any} */ (ws).close = () => ws.emit('close', 1000, 'closed');
        setImmediate(() => {
          ws.emit('open');
          ws.emit('message', JSON.stringify({ type: 'device.hello_ack', userProfileUpdatedAtMs: 1000 }));
        });
        return ws;
      },
    });

    try {
      await runtime.start();
      await runtime.signInPassword({ email: 'alice@example.com', password: 'pw' });
      // Allow initial mock tunnel hello_ack (tunnelConnected: true) to settle before measuring silent refresh events.
      await new Promise((r) => setTimeout(r, 15));
      const proxyBaseUrl = runtime.getState().proxyBaseUrl;
      assert.ok(proxyBaseUrl);
      const proxyUrl = new URL(proxyBaseUrl);
      const proxyPort = Number(proxyUrl.port);

      // Expire the server-side accessToken while client still believes token is un-expired (reactive 401 storm).
      validAccessToken = 'jwt-server-invalidated';
      const unsub = runtime.onStateChanged((s) => stateEvents.push(s));

      const [devRes, syncRes, billRes, credRes, linkedRes, proxyHttpRes, proxyWsRes] = await Promise.all([
        runtime.listDevices({ spaceId: 'sp_1' }),
        runtime.syncProfile(),
        runtime.getBillingSummary({ spaceId: 'sp_1' }),
        runtime.listSyncedCredentials({ spaceId: 'sp_1' }),
        runtime.listLinkedServers(),
        fetch(`${proxyBaseUrl}/sp_1/spaces/sp_1/api/ping`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ msg: 'after-refresh' }),
        }).then((r) => r.json()),
        probeUpgrade({ port: proxyPort, path: `${proxyUrl.pathname}/sp_1/spaces/sp_1/api/remote.mux` }),
      ]);
      unsub();

      assert.equal(refreshCalls, 1, 'concurrent 401s across all 6 consumers must coalesce to 1 refresh');
      assert.ok(refreshIdempotencyKeys[0].length >= 16, 'Idempotency-Key must be sent on refresh');
      assert.equal(devRes.serverDevices.length, 1);
      assert.equal(syncRes.ok, true);
      assert.equal(billRes.ok, true);
      assert.equal(billRes.balanceCents, 500);
      assert.equal(credRes.items.length, 1);
      assert.equal(linkedRes.enabled, true);
      assert.equal(proxyHttpRes.data.pong, 'after-refresh');
      assert.equal(proxyWsRes.statusCode, 101);
      assert.equal(upgradeCount, 2, 'WS upgrade should fail once with 401 and transparently succeed on retry');
      assert.equal(stateEvents.length, 0, 'silent token refresh with unchanged profile must not emitStateChanged');

      // Persisted session holds rotated accessToken + refreshToken.
      const saved = runtime.sessionStore.read();
      assert.equal(saved?.accessToken, 'jwt-rotated-2');
      assert.equal(saved?.refreshToken, 'ref-rotated-2');
    } finally {
      await runtime.stop();
      await new Promise((resolve) => {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        server.close(resolve);
      });
    }
  });
});

test('proactive <60s refresh rotates token before expiry and applies updated user profile from refresh response', async () => {
  await withOwnedTempDir('wisle-proactive-refresh-', async (tmpDir) => {
    const userDataDir = path.join(tmpDir, 'userdata');
    fs.mkdirSync(userDataDir, { recursive: true });

    let clockMs = 1_750_000_000_000;
    let refreshCount = 0;
    /** @type {string[]} */
    const seenMeTokens = [];
    let memberships = [{ id: 'sp_1', name: 'P', role: 'owner' }, { id: 'sp_2', name: 'T', role: 'member' }];

    const server = http.createServer(async (req, res) => {
      const raw = req.method === 'POST' ? /** @type {string} */ (await readBodyLimited(req, 1024 * 1024, { res })) : '';
      const body = raw ? JSON.parse(raw) : {};
      const ok = (/** @type {any} */ data, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data }));
      };
      if (req.url === '/api/v1/server-info') return ok({ serverId: 'srv_p', serverMode: 'self-hosted' });
      if (req.method === 'POST' && req.url === '/api/v1/auth/login') {
        return ok({
          accessToken: 'tok-1',
          refreshToken: 'ref-1',
          expiresInSec: 120,
          user: { id: 'u1', email: 'u1@example.com', username: 'u1', displayName: 'Old', avatarUrl: null, updatedAtMs: 100 },
          accountHubSpaceId: 'sp_1',
          defaultSpace: { id: 'sp_1', name: 'P', role: 'owner' },
        });
      }
      if (req.method === 'POST' && req.url === '/api/v1/auth/oauth/token') {
        refreshCount += 1;
        assert.equal(body.refresh_token, 'ref-1');
        return ok({
          accessToken: 'tok-2',
          refreshToken: 'ref-2',
          expiresInSec: 900,
          user: { id: 'u1', email: 'u1@example.com', username: 'u1', displayName: 'New Name', avatarUrl: '/api/v1/auth/avatars/new.png', updatedAtMs: 200 },
        });
      }
      if (req.method === 'POST' && req.url === '/api/v1/devices/register') {
        return ok({ deviceId: 'dev_p', deviceSecret: 'sec_p', serverId: 'srv_p' }, 201);
      }
      if (req.method === 'GET' && req.url === '/api/v1/auth/me') {
        seenMeTokens.push(String(req.headers.authorization || ''));
        return ok({
          user: { id: 'u1', email: 'u1@example.com', username: 'u1', displayName: 'New Name', avatarUrl: '/api/v1/auth/avatars/new.png', updatedAtMs: 200 },
          spaces: memberships,
        });
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;

    const runtime = createCloudRuntime({
      userDataDir,
      safeStorage: createFakeSafeStorage(),
      workspaceAuthority: createWorkspaceAuthority({ workspace: tmpDir }),
      now: () => clockMs,
      webSocketFactory: () => {
        const ws = new EventEmitter();
        /** @type {any} */ (ws).readyState = 1;
        /** @type {any} */ (ws).send = () => {};
        /** @type {any} */ (ws).close = () => {};
        return ws;
      },
    });
    try {
      await runtime.start();
      await runtime.setServer({ mode: 'self-hosted', serverOrigin: origin });
      await runtime.signInPassword({ email: 'u1@example.com', password: 'pw' });

      // Advance clock so remaining TTL is 30s (< 60s proactive refresh window).
      clockMs += 90_000;
      const syncRes = await runtime.syncProfile();
      assert.equal(refreshCount, 1);
      assert.deepEqual(seenMeTokens, ['Bearer tok-2']);
      assert.equal(syncRes.state.user.displayName, 'New Name');
      assert.equal(syncRes.state.user.avatarUrl, `${origin}/api/v1/auth/avatars/new.png`);
      assert.equal(syncRes.state.user.updatedAtMs, 200);

      const switched = await runtime.syncProfile({ spaceId: 'sp_2' });
      assert.equal(switched.state.activeSpaceId, 'sp_2');
      assert.equal(runtime.sessionStore.read()?.activeSpaceId, 'sp_2');
      await assert.rejects(runtime.syncProfile({ spaceId: 'removed' }), { code: 'SPACE_NOT_FOUND' });
      assert.equal(runtime.getState().activeSpaceId, 'sp_2');
      memberships = memberships.slice(0, 1);
      await runtime.syncProfile();
      assert.equal(runtime.sessionStore.read()?.activeSpaceId, 'sp_1');
      memberships = [];
      await runtime.syncProfile();
      assert.equal(runtime.getState().activeSpaceId, null);
      assert.equal(runtime.sessionStore.read()?.activeSpaceId, '');
    } finally {
      await runtime.stop();
      await new Promise((resolve) => {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        server.close(resolve);
      });
    }
  });
});

test('refresh race with signOut discards delayed tokens and refresh error classification separates transient 5xx from terminal 401', async () => {
  await withOwnedTempDir('wisle-refresh-race-', async (tmpDir) => {
    const userDataDir = path.join(tmpDir, 'userdata');
    fs.mkdirSync(userDataDir, { recursive: true });

    let mode = 'hang-refresh';
    /** @type {(() => void) | null} */
    let releaseRefresh = null;
    /** @type {Promise<void>} */
    let refreshEnteredResolve = () => {};
    let refreshEntered = new Promise((r) => { refreshEnteredResolve = r; });

    const server = http.createServer(async (req, res) => {
      const ok = (/** @type {any} */ data, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data }));
      };
      const fail = (status, code, message) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: { code, message } }));
      };
      if (req.url === '/api/v1/server-info') return ok({ serverId: 'srv_r', serverMode: 'self-hosted' });
      if (req.method === 'POST' && req.url === '/api/v1/auth/login') {
        return ok({
          accessToken: 'tok-expired',
          refreshToken: 'ref-keep',
          expiresInSec: 900,
          user: { id: 'u_r', email: 'r@example.com', username: 'ruser', displayName: 'R', avatarUrl: null, updatedAtMs: 10 },
          defaultSpace: { id: 'sp_r', name: 'R', role: 'owner' },
        });
      }
      if (req.method === 'POST' && req.url === '/api/v1/devices/register') {
        return ok({ deviceId: 'dev_r', deviceSecret: 'sec_r', serverId: 'srv_r' }, 201);
      }
      if (req.method === 'POST' && req.url === '/api/v1/auth/logout') {
        return ok({ loggedOut: true });
      }
      if (req.method === 'GET' && req.url === '/api/v1/auth/me') {
        return fail(401, 'AUTH_TOKEN_EXPIRED', 'expired');
      }
      if (req.method === 'POST' && req.url === '/api/v1/auth/oauth/token') {
        if (mode === 'hang-refresh') {
          refreshEnteredResolve();
          await new Promise((resolve) => { releaseRefresh = resolve; });
          return ok({ accessToken: 'tok-zombie', refreshToken: 'ref-zombie', expiresInSec: 900 });
        }
        if (mode === '502') {
          return fail(502, 'BAD_GATEWAY', 'Upstream temporarily down');
        }
        if (mode === '401-invalid') {
          return fail(401, 'INVALID_REFRESH_TOKEN', 'Refresh token revoked');
        }
      }
      return fail(404, 'NOT_FOUND', String(req.url));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;

    const runtime = createCloudRuntime({
      userDataDir,
      safeStorage: createFakeSafeStorage(),
      workspaceAuthority: createWorkspaceAuthority({ workspace: tmpDir }),
      webSocketFactory: () => {
        const ws = new EventEmitter();
        /** @type {any} */ (ws).readyState = 1;
        /** @type {any} */ (ws).send = () => {};
        /** @type {any} */ (ws).close = () => ws.emit('close', 1000, 'closed');
        return ws;
      },
    });

    try {
      await runtime.start();
      await runtime.setServer({ mode: 'self-hosted', serverOrigin: origin });
      await runtime.signInPassword({ email: 'r@example.com', password: 'pw' });

      // 1) Start refresh in-flight, signOut concurrently, then release delayed refresh -> must NOT revive session.
      const pendingSync = runtime.syncProfile();
      await refreshEntered;
      await runtime.signOut();
      assert.equal(runtime.sessionStore.read(), null);
      releaseRefresh?.();
      await assert.rejects(() => pendingSync, { code: 'CLOUD_SESSION_CHANGED' });
      assert.equal(runtime.sessionStore.read(), null, 'delayed refresh must never resurrect cloud-session.json after signOut');
      assert.equal(runtime.getState().signedIn, false);

      // 2) Re-login and test 502 transient error -> must preserve refreshToken on disk.
      await runtime.signInPassword({ email: 'r@example.com', password: 'pw' });
      mode = '502';
      await assert.rejects(() => runtime.syncProfile(), { code: 'BAD_GATEWAY' });
      assert.equal(runtime.getState().signedIn, true);
      assert.equal(runtime.sessionStore.read()?.refreshToken, 'ref-keep');

      // 3) Terminal 401 INVALID_REFRESH_TOKEN -> clears session, marks sessionExpired, notifies UI, stops proxy.
      mode = '401-invalid';
      /** @type {any[]} */
      const pushed = [];
      const off = runtime.onStateChanged((snap) => pushed.push(snap));
      await assert.rejects(() => runtime.syncProfile(), { code: 'INVALID_REFRESH_TOKEN' });
      off();
      const expiredState = runtime.getState();
      assert.equal(expiredState.signedIn, false);
      assert.equal(expiredState.sessionExpired, true);
      assert.equal(expiredState.sessionExpiredReason, 'INVALID_REFRESH_TOKEN');
      assert.equal(runtime.sessionStore.read(), null);
      assert.equal(runtime.cloudProxy.isRunning(), false);
      assert.ok(pushed.some((s) => s.signedIn === false && s.sessionExpired === true));
    } finally {
      await runtime.stop();
      await new Promise((resolve) => {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        server.close(resolve);
      });
    }
  });
});

test('profile sync hydrates missing avatarUrl/username on login, handles explicit null vs undefined, prevents stale updatedAtMs rollback, and handles tunnel push + hello_ack', async () => {
  await withOwnedTempDir('wisle-profile-tunnel-', async (tmpDir) => {
    const userDataDir = path.join(tmpDir, 'userdata');
    fs.mkdirSync(userDataDir, { recursive: true });

    let meUser = {
      id: 'u_prof',
      email: 'prof@example.com',
      username: 'prof_handle',
      displayName: 'Prof Initial',
      avatarUrl: '/api/v1/auth/avatars/v1.png',
      hasPassword: true,
      updatedAtMs: 5000,
    };
    let meCalls = 0;

    const server = http.createServer(async (req, res) => {
      const ok = (/** @type {any} */ data, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data }));
      };
      if (req.url === '/api/v1/server-info') return ok({ serverId: 'srv_prof', serverMode: 'self-hosted' });
      if (req.method === 'POST' && req.url === '/api/v1/auth/login') {
        // Login returns spaces + partial user WITHOUT avatarUrl/username -> must still call /auth/me!
        return ok({
          accessToken: 'tok-prof',
          refreshToken: 'ref-prof',
          expiresInSec: 3600,
          user: { id: 'u_prof', email: 'prof@example.com', displayName: 'Partial' },
          spaces: [{ id: 'sp_p', name: 'Personal', role: 'owner' }],
        });
      }
      if (req.method === 'POST' && req.url === '/api/v1/devices/register') {
        return ok({ deviceId: 'dev_prof', deviceSecret: 'sec_prof', serverId: 'srv_prof' }, 201);
      }
      if (req.method === 'GET' && req.url === '/api/v1/auth/me') {
        meCalls += 1;
        return ok({
          user: meUser,
          spaces: [{ id: 'sp_p', name: 'Personal', role: 'owner' }],
        });
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;

    /** @type {any} */
    let activeSocket = null;
    const runtime = createCloudRuntime({
      userDataDir,
      safeStorage: createFakeSafeStorage(),
      workspaceAuthority: createWorkspaceAuthority({ workspace: tmpDir }),
      webSocketFactory: () => {
        const ws = new EventEmitter();
        activeSocket = ws;
        /** @type {any} */ (ws).readyState = 1;
        /** @type {any} */ (ws).send = () => {};
        /** @type {any} */ (ws).close = () => ws.emit('close', 1000, 'closed');
        setImmediate(() => {
          ws.emit('open');
          ws.emit('message', JSON.stringify({ type: 'device.hello_ack', userProfileUpdatedAtMs: 5000 }));
        });
        return ws;
      },
    });

    try {
      await runtime.start();
      await runtime.setServer({ mode: 'self-hosted', serverOrigin: origin });
      const signedIn = await runtime.signInPassword({ email: 'prof@example.com', password: 'pw' });

      // 1) resolveSignInProfile fetched /auth/me because login omitted avatarUrl/username.
      assert.equal(meCalls, 1);
      assert.equal(signedIn.user.username, 'prof_handle');
      assert.equal(signedIn.user.displayName, 'Prof Initial');
      assert.equal(signedIn.user.avatarUrl, `${origin}/api/v1/auth/avatars/v1.png`);
      assert.equal(signedIn.user.hasPassword, true);
      assert.equal(signedIn.user.updatedAtMs, 5000);

      // 2) Omitting avatarUrl/displayName (undefined) preserves existing values.
      meUser = /** @type {any} */ ({ id: 'u_prof', email: 'prof@example.com', updatedAtMs: 5100 });
      await runtime.syncProfile();
      assert.equal(runtime.getState().user.displayName, 'Prof Initial');
      assert.equal(runtime.getState().user.avatarUrl, `${origin}/api/v1/auth/avatars/v1.png`);

      // 3) Tunnel push account.profile_updated updates avatar immediately.
      await new Promise((r) => setTimeout(r, 20));
      activeSocket.emit('message', JSON.stringify({
        type: 'account.profile_updated',
        userId: 'u_prof',
        updatedAtMs: 6000,
        user: { displayName: 'Web Updated', avatarUrl: '/api/v1/auth/avatars/v2.png', hasPassword: false },
      }));
      assert.equal(runtime.getState().user.displayName, 'Web Updated');
      assert.equal(runtime.getState().user.avatarUrl, `${origin}/api/v1/auth/avatars/v2.png`);
      assert.equal(runtime.getState().user.hasPassword, false);
      assert.equal(runtime.getState().user.updatedAtMs, 6000);

      // 4) Out-of-order older updatedAtMs must NOT overwrite newer local profile.
      activeSocket.emit('message', JSON.stringify({
        type: 'account.profile_updated',
        userId: 'u_prof',
        updatedAtMs: 5500,
        user: { displayName: 'Stale Name', avatarUrl: '/api/v1/auth/avatars/old.png' },
      }));
      assert.equal(runtime.getState().user.displayName, 'Web Updated');
      assert.equal(runtime.getState().user.avatarUrl, `${origin}/api/v1/auth/avatars/v2.png`);

      // 5) Explicit null clears displayName and avatarUrl cleanly.
      activeSocket.emit('message', JSON.stringify({
        type: 'account.profile_updated',
        userId: 'u_prof',
        updatedAtMs: 7000,
        user: { displayName: null, avatarUrl: null },
      }));
      assert.equal(runtime.getState().user.displayName, null);
      assert.equal(runtime.getState().user.avatarUrl, null);

      // 6) Tunnel hello_ack with newer userProfileUpdatedAtMs triggers debounced /auth/me sync.
      meUser = {
        id: 'u_prof',
        email: 'prof@example.com',
        username: 'prof_handle',
        displayName: 'After Reconnect',
        avatarUrl: '/api/v1/auth/avatars/v3.png',
        hasPassword: true,
        updatedAtMs: 8000,
      };
      activeSocket.emit('message', JSON.stringify({ type: 'device.hello_ack', userProfileUpdatedAtMs: 8000 }));
      await new Promise((r) => setTimeout(r, 180));
      assert.equal(runtime.getState().user.displayName, 'After Reconnect');
      assert.equal(runtime.getState().user.avatarUrl, `${origin}/api/v1/auth/avatars/v3.png`);

      // 7) Tunnel account.subscription_updated bumps subscriptionSyncVersion after debounce.
      const prevSubVer = runtime.getState().subscriptionSyncVersion;
      activeSocket.emit('message', JSON.stringify({
        type: 'account.subscription_updated',
        userId: 'u_prof',
        updatedAtMs: 8500,
      }));
      await new Promise((r) => setTimeout(r, 240));
      assert.equal(runtime.getState().subscriptionSyncVersion, prevSubVer + 1);
    } finally {
      await runtime.stop();
      await new Promise((resolve) => {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        server.close(resolve);
      });
    }
  });
});

test('device-store listDevices filters by (serverOrigin, spaceId) and signInExternalOAuth defaults tokenEndpoint to /api/v1/auth/oauth/token', async () => {
  await withOwnedTempDir('wisle-device-filter-oauth-', async (tmpDir) => {
    const store = createCloudDeviceStore({ userDataDir: tmpDir, safeStorage: createFakeSafeStorage() });
    store.savePairing({ serverOrigin: 'https://a.example', spaceId: 'sp_1', userId: 'u1', deviceId: 'dev_a1', deviceSecret: 's1' });
    store.savePairing({ serverOrigin: 'https://a.example', spaceId: 'sp_2', userId: 'u1', deviceId: 'dev_a2', deviceSecret: 's2' });
    store.savePairing({ serverOrigin: 'https://b.example', spaceId: 'sp_1', userId: 'u1', deviceId: 'dev_b1', deviceSecret: 's3' });

    const onlyA1 = store.listDevices({ serverOrigin: 'https://a.example/', spaceId: 'sp_1', currentUserId: 'u1' });
    assert.deepEqual(onlyA1.map((d) => d.deviceId), ['dev_a1']);

    const onlyA = store.listDevices({ serverOrigin: 'https://a.example', currentUserId: 'u1' });
    assert.deepEqual(onlyA.map((d) => d.deviceId).sort(), ['dev_a1', 'dev_a2']);

    // Verify signInExternalOAuth fallback tokenEndpoint when serverInfo is null.
    const { createPhase2CloudOps } = require('./cloud-phase2-ops');
    /** @type {any} */
    let capturedAuthOpts = null;
    const phase2 = createPhase2CloudOps({
      apiClient: {},
      runBrowserSignIn: async ({ buildAuthOptions }) => {
        capturedAuthOpts = buildAuthOptions({ targetOrigin: 'https://self.example', serverInfo: null });
        return { ok: true };
      },
      getServerOrigin: () => 'https://self.example',
      getActiveSession: () => null,
      getActiveSpaceId: () => null,
      getDefaultDshHome: () => null,
      clientVersion: '1.0.0',
      now: () => Date.now(),
    });
    await phase2.signInExternalOAuth({ provider: 'github', serverOrigin: 'https://self.example' });
    assert.equal(capturedAuthOpts.tokenEndpoint, '/api/v1/auth/oauth/token');
  });
});

test('refresh-token-manager reuses Idempotency-Key across transient 5xx retries and rotates after success/401/epoch change', async () => {
  const { createRefreshTokenManager } = require('./refresh-token-manager');
  /** @type {any} */
  let session = {
    serverOrigin: 'https://cloud.example',
    accessToken: 'acc-1',
    refreshToken: 'rt-1',
    expiresAtMs: Date.now() + 300_000,
    userId: 'u1',
  };
  let epoch = 1;
  /** @type {string[]} */
  const seenKeys = [];
  let attempt = 0;
  let expiredCalls = 0;

  const manager = createRefreshTokenManager({
    getActiveSession: () => session,
    getSessionEpoch: () => epoch,
    refreshSession: async (_origin, refreshToken, idempotencyKey) => {
      attempt += 1;
      seenKeys.push(idempotencyKey);
      if (attempt === 1) {
        const err = new Error('Bad Gateway');
        /** @type {any} */ (err).status = 502;
        throw err;
      }
      if (attempt === 2) {
        const err = new Error('Network unreachable');
        /** @type {any} */ (err).code = 'SERVER_UNREACHABLE';
        throw err;
      }
      if (attempt === 3) {
        return { accessToken: 'acc-2', refreshToken: 'rt-2', expiresInSec: 900 };
      }
      const err = new Error('Revoked');
      /** @type {any} */ (err).status = 401;
      /** @type {any} */ (err).code = 'INVALID_GRANT';
      throw err;
    },
    applyRefreshedTokens: (expectedEpoch, tokens) => {
      if (expectedEpoch !== epoch || !session) return null;
      session = { ...session, accessToken: tokens.accessToken, refreshToken: tokens.refreshToken };
      return session;
    },
    onSessionExpired: () => {
      expiredCalls += 1;
    },
  });

  await assert.rejects(() => manager.refresh(), (/** @type {any} */ e) => e?.status === 502);
  await assert.rejects(() => manager.refresh(), (/** @type {any} */ e) => e?.code === 'SERVER_UNREACHABLE');
  assert.equal(seenKeys.length, 2);
  assert.equal(seenKeys[1], seenKeys[0], 'transient 5xx/network retries must reuse exact same Idempotency-Key');

  const okSnap = await manager.refresh();
  assert.equal(seenKeys.length, 3);
  assert.equal(seenKeys[2], seenKeys[0], 'recovery attempt for unrotated rt-1 must reuse same Idempotency-Key');
  assert.equal(okSnap.accessToken, 'acc-2');

  await assert.rejects(() => manager.refresh(), (/** @type {any} */ e) => e?.status === 401);
  assert.equal(expiredCalls, 1);
  assert.equal(seenKeys.length, 4);
  assert.notEqual(seenKeys[3], seenKeys[0], 'new refresh token rt-2 must use a fresh Idempotency-Key');

  // After terminal 401 or epoch change, cached key is cleared.
  epoch += 1;
  await assert.rejects(() => manager.refresh(), (/** @type {any} */ e) => e?.status === 401);
  assert.equal(seenKeys.length, 5);
  assert.notEqual(seenKeys[4], seenKeys[3]);
});

test('handoffToCloud and handoffToLocal abort with CLOUD_SESSION_CHANGED when sessionEpoch switches mid-flight', async () => {
  const { execFileSync } = require('node:child_process');
  const { performHandoffToCloud, performHandoffToLocal } = require('./cloud-handoff');
  await withOwnedTempDir('wisle-handoff-race-', async (tmpDir) => {
    const repoDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'qa@example.com'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'QA'], { cwd: repoDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'hello\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    const authority = createWorkspaceAuthority({ workspace: repoDir });
    let epoch = 1;
    /** @type {any} */
    let liveSession = { serverOrigin: 'https://cloud-a.example', accessToken: 'tok-a', userId: 'u_alice', sessionEpoch: 1 };
    let uploadCalls = 0;

    await assert.rejects(
      () => performHandoffToCloud({
        session: liveSession,
        sessionEpoch: epoch,
        getActiveSession: () => liveSession,
        getSessionEpoch: () => epoch,
        withFreshAuth: async (op) => {
          epoch = 2;
          liveSession = { serverOrigin: 'https://cloud-b.example', accessToken: 'tok-b', userId: 'u_bob', sessionEpoch: 2 };
          return op(liveSession);
        },
        authority,
        apiClient: {
          uploadHandoff: async () => {
            uploadCalls += 1;
            return { handoffId: 'h1' };
          },
        },
        trackTask: () => () => {},
      }, { spaceId: 'sp_1', sessionId: 'ses_1', sourceRepoPath: repoDir }),
      (/** @type {any} */ err) => err?.code === 'CLOUD_SESSION_CHANGED',
    );
    assert.equal(uploadCalls, 0);

    epoch = 1;
    liveSession = { serverOrigin: 'https://cloud-a.example', accessToken: 'tok-a', userId: 'u_alice', sessionEpoch: 1 };
    await assert.rejects(
      () => performHandoffToLocal({
        session: liveSession,
        sessionEpoch: epoch,
        getActiveSession: () => liveSession,
        getSessionEpoch: () => epoch,
        withFreshAuth: async (op) => op(liveSession),
        authority,
        apiClient: {
          fetchHandoff: async () => {
            epoch = 2;
            liveSession = null;
            return { bundleSha256: '00', patchPayload: '{}' };
          },
        },
        trackTask: () => () => {},
      }, { spaceId: 'sp_1', sessionId: 'ses_1', snapshotId: 'snap_1', targetRepoPath: repoDir }),
      (/** @type {any} */ err) => err?.code === 'CLOUD_SESSION_CHANGED',
    );
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});

test('syncProfile automatically connects unpaired or disconnected-tunnel active devices without disturbing healthy tunnels', async () => {
  await withOwnedTempDir('wisle-sync-auto-connect-', async (tmpDir) => {
    const userDataDir = path.join(tmpDir, 'userdata');
    fs.mkdirSync(userDataDir, { recursive: true });

    let registerCalls = 0;
    let failFirstRegister = true;
    const server = http.createServer((req, res) => {
      const ok = (/** @type {any} */ data, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data }));
      };
      if (req.url === '/api/v1/server-info') return ok({ serverId: 'srv_ac', serverMode: 'self-hosted' });
      if (req.method === 'POST' && req.url === '/api/v1/auth/login') {
        return ok({
          accessToken: 'tok_ac',
          refreshToken: 'ref_ac',
          expiresInSec: 3600,
          user: { id: 'u_ac', email: 'ac@example.com', username: 'ac', displayName: 'AC User', avatarUrl: null, updatedAtMs: 100 },
          defaultSpace: { id: 'sp_ac', name: 'AC Space', role: 'owner' },
        });
      }
      if (req.method === 'GET' && req.url === '/api/v1/auth/me') {
        return ok({
          user: { id: 'u_ac', email: 'ac@example.com', username: 'ac', displayName: 'AC User', avatarUrl: null, updatedAtMs: 100 },
          spaces: [{ id: 'sp_ac', name: 'AC Space', role: 'owner' }],
          activeSpace: { id: 'sp_ac', name: 'AC Space', role: 'owner' },
        });
      }
      if (req.method === 'POST' && req.url === '/api/v1/devices/register') {
        registerCalls += 1;
        if (failFirstRegister) {
          failFirstRegister = false;
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: { code: 'BAD_GATEWAY', message: 'transient' } }));
          return;
        }
        return ok({ deviceId: 'dev_ac_1', deviceSecret: 'sec_ac_1', serverId: 'srv_ac' }, 201);
      }
      res.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;

    let wsOpenCount = 0;
    const runtime = createCloudRuntime({
      userDataDir,
      officialServerOrigin: origin,
      safeStorage: createFakeSafeStorage(),
      workspaceAuthority: createWorkspaceAuthority({ workspace: tmpDir }),
      startupRetryBaseMs: 60_000,
      webSocketFactory: () => {
        wsOpenCount += 1;
        const ws = new EventEmitter();
        /** @type {any} */ (ws).readyState = 1;
        /** @type {any} */ (ws).send = () => {};
        /** @type {any} */ (ws).close = () => ws.emit('close', 1000, 'closed');
        setImmediate(() => {
          ws.emit('open');
          ws.emit('message', JSON.stringify({ type: 'device.hello_ack', userProfileUpdatedAtMs: 100 }));
        });
        return ws;
      },
    });

    try {
      await runtime.start();
      const signedIn = await runtime.signInPassword({ email: 'ac@example.com', password: 'pw', serverOrigin: origin });
      assert.equal(signedIn.deviceState.state, 'unpaired');
      assert.equal(wsOpenCount, 0);

      // syncProfile() sees unpaired device with valid activeSpaceId -> auto-calls ensureDeviceConnected().
      const synced = await runtime.syncProfile();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(synced.ok, true);
      assert.equal(runtime.getState().deviceState.state, 'active');
      assert.equal(runtime.getState().tunnelConnected, true);
      assert.equal(wsOpenCount, 1);
      assert.equal(registerCalls, 2);

      // Calling syncProfile() again while tunnel is healthy must NOT recreate the socket.
      await runtime.syncProfile();
      assert.equal(wsOpenCount, 1);

      // If tunnel was stopped while device stays active, syncProfile() auto-restarts it.
      await runtime.tunnelClient.stop({ keepDispatcher: true });
      assert.equal(runtime.getState().tunnelState, 'disconnected');
      await runtime.syncProfile();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(wsOpenCount, 2);
      assert.equal(runtime.getState().tunnelConnected, true);
    } finally {
      await runtime.stop();
      await new Promise((resolve) => {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        server.close(resolve);
      });
    }
  });
});
