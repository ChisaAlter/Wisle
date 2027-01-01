'use strict';

const { describe, it, test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { WebSocketServer } = require('ws');

const { readBodyLimited } = require('../../../shared/secret');
const { createKeychainVault } = require('../security/keychain-vault');
const { loadOrCreateMachineId } = require('../security/machine-identity');
const { createCloudV2Foundation } = require('../index');
const { registerCloudV2Ipc } = require('../ipc/cloud-v2-ipc');
const { createLiveShare } = require('../live-share/runtime');
const { LIVE_SERVER_AVAILABLE, startLiveWisleCloudProcess, rawApiJson } = require('../../test-fixtures/cloud-live');
const { createDeviceRpcHandler } = require('./device-rpc-handler');
const { REQUIRED_DEVICE_CAPABILITIES, createDeviceTunnelClient } = require('./device-tunnel-client');

const OWNER_ID = 'usr_owner_b';
const MEMBER_ID = 'usr_team_member_c';
const ADMIN_ID = 'usr_team_admin_d';

function makeTempDir(t, prefix = 'wisle-rpc-owner-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitFor(predicate, timeoutMs = 10_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function startMockHarnessServer(t) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    try {
      const raw = await readBodyLimited(req, 1024 * 1024, { res });
      const body = JSON.parse(raw.toString('utf8') || '{}');
      calls.push({ url: req.url, cookie: req.headers.cookie, body });
      if (req.url === '/api/session/create') {
        const sid = `sess_${crypto.randomBytes(6).toString('hex')}`;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ result: { ok: true, value: { sessionId: sid } } }));
        return;
      }
      if (req.url === '/api/session/rename') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ result: { ok: true, value: {} } }));
        return;
      }
      res.writeHead(404);
      res.end();
    } catch {
      if (!res.headersSent) { res.writeHead(400); res.end(); }
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const port = server.address().port;
  return { baseUrl: `http://127.0.0.1:${port}`, calls };
}

function createSessionOnlyHandler(harnessBaseUrl, cookie, currentUserId = OWNER_ID, omitGetter = false) {
  const options = {
    daemonBridge: null,
    getDaemonBaseUrl: () => harnessBaseUrl,
    getDaemonCookie: () => cookie,
    getLocalNodeId: () => 'mch_' + 'b'.repeat(32),
  };
  if (!omitGetter) options.getCurrentUserId = () => currentUserId;
  return createDeviceRpcHandler(options);
}

function invocation(actorUserId, params = { title: 'Owner Session' }, extra = {}) {
  return {
    method: 'host.session.create',
    params,
    rpcId: 'rpc_' + crypto.randomBytes(4).toString('hex'),
    sessionId: null,
    actorUserId,
    signal: new AbortController().signal,
    ...extra,
  };
}

describe('device-rpc-handler host.session.create owner gate (unit)', () => {
  it('allows the signed-in device owner (including when device spaceId is a team space)', async (t) => {
    const harness = await startMockHarnessServer(t);
    const handler = createSessionOnlyHandler(harness.baseUrl, 'dsh_cookie=owner-cookie');

    const created = await handler(invocation(OWNER_ID, {
      sessionId: 'sess_requested_1',
      workspaceId: 'ws_alpha',
      cwd: '/tmp',
      title: 'Owner Remote Session',
    }, { spaceId: 'sp_team_42', executionOwnerId: 'usr_team_owner_other' }));

    assert.match(created.sessionId, /^sess_/);
    assert.notEqual(created.sessionId, 'sess_requested_1');
    assert.equal(created.created, true);
    const urls = harness.calls.map((c) => c.url);
    assert.deepEqual(urls, ['/api/session/create', '/api/session/rename']);
    assert.equal(harness.calls[0].cookie, 'dsh_cookie=owner-cookie');
    assert.deepEqual(harness.calls[0].body.payload.args.request, {
      sessionId: 'sess_requested_1',
      workspaceId: 'ws_alpha',
      cwd: '/tmp',
    });
    assert.deepEqual(harness.calls[1].body.payload.args.request, {
      sessionId: created.sessionId,
      title: 'Owner Remote Session',
    });

    const noTitle = await handler(invocation(OWNER_ID, {}, { spaceId: 'sp_personal_a' }));
    assert.equal(noTitle.created, true);
    assert.match(noTitle.sessionId, /^sess_/);
    assert.equal(harness.calls.filter((c) => c.url === '/api/session/create').length, 2);
  });

  it('rejects non-owner, empty, non-string, unauthenticated and spoofed identities before touching harness', async (t) => {
    const harness = await startMockHarnessServer(t);
    const handler = createSessionOnlyHandler(harness.baseUrl, 'dsh_cookie=owner-cookie');

    const deniedCases = [
      ['team member actorUserId', invocation(MEMBER_ID, { title: 'member attempt' })],
      ['team admin actorUserId', invocation(ADMIN_ID, { title: 'admin attempt' })],
      ['team space owner executionOwnerId spoof', invocation(MEMBER_ID, { title: 'exec owner spoof' }, { executionOwnerId: OWNER_ID, spaceId: 'sp_team_42' })],
      ['deviceId spoof extra field', invocation(MEMBER_ID, { title: 'device spoof' }, { deviceId: 'dev_other' })],
      ['standingGrantId spoof extra field', invocation(MEMBER_ID, { title: 'grant spoof' }, { standingGrantId: 'sg_forged' })],
      ['empty actorUserId', invocation('', { title: 'empty actor' })],
      ['whitespace-only actorUserId', invocation('   ', { title: 'blank actor' })],
      ['null actorUserId', invocation(null, { title: 'null actor' })],
      ['undefined actorUserId', invocation(undefined, { title: 'undef actor' })],
      ['numeric actorUserId', invocation(12345, { title: 'num actor' })],
      ['params.actorUserId spoof cannot override frame actorUserId', invocation(MEMBER_ID, { title: 'param spoof', actorUserId: OWNER_ID })],
      ['params.userId spoof cannot override frame actorUserId', invocation(MEMBER_ID, { title: 'param uid spoof', userId: OWNER_ID })],
      ['invalid params still denied as trust error first', invocation(MEMBER_ID, { title: 123, cwd: 456 })],
      ['deviceId field on invocation does not grant access', { ...invocation(MEMBER_ID, {}), deviceId: 'dev_owner' }],
    ];
    for (const [label, inv] of deniedCases) {
      await assert.rejects(
        () => handler(inv),
        (err) => err?.code === 'DEVICE_TRUST_DENIED',
        label,
      );
    }
    assert.equal(harness.calls.length, 0, 'no rejected caller may reach local harness');

    const loggedOutHandler = createSessionOnlyHandler(harness.baseUrl, 'dsh_cookie=owner-cookie', null);
    await assert.rejects(() => loggedOutHandler(invocation(OWNER_ID)), (err) => err?.code === 'DEVICE_TRUST_DENIED');

    const undefinedUserHandler = createSessionOnlyHandler(harness.baseUrl, 'dsh_cookie=owner-cookie', undefined, true);
    await assert.rejects(() => undefinedUserHandler(invocation(OWNER_ID)), (err) => err?.code === 'DEVICE_TRUST_DENIED');

    const noGetterHandler = createSessionOnlyHandler(harness.baseUrl, 'dsh_cookie=owner-cookie', OWNER_ID, true);
    await assert.rejects(() => noGetterHandler(invocation(OWNER_ID)), (err) => err?.code === 'DEVICE_TRUST_DENIED');
    assert.equal(harness.calls.length, 0, 'missing local owner session must fail closed');
  });
});

describe('device-rpc-handler over real loopback WSS device tunnel', () => {
  it('enforces owner gate on rpc.request frames while preserving live-share delegation and method allowlist', async (t) => {
    const dir = makeTempDir(t, 'wisle-tunnel-owner-');
    const vault = createKeychainVault({ userDataDir: dir, safeStorage: null });
    const machineId = loadOrCreateMachineId(dir);
    const harness = await startMockHarnessServer(t);

    const server = http.createServer();
    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
      if (req.url === '/api/v1/devices/tunnel') {
        wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
      } else {
        socket.destroy();
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;

    /** @type {import('ws').WebSocket | null} */
    let activeWs = null;
    const rpcWaiters = new Map();
    wss.on('connection', (ws) => {
      activeWs = ws;
      ws.on('message', (raw) => {
        const frame = JSON.parse(raw.toString('utf8'));
        if (frame.type === 'device.hello') {
          ws.send(JSON.stringify({
            type: 'device.hello_ack',
            deviceId: frame.deviceId,
            spaceId: 'sp_team_42',
            protocolVersion: '1.0',
            heartbeatIntervalMs: 60_000,
          }));
        } else if (frame.type === 'device.ping') {
          ws.send(JSON.stringify({ type: 'device.pong', seq: frame.seq, tsMs: Date.now() }));
        } else if (frame.type === 'rpc.response') {
          rpcWaiters.get(frame.rpcId)?.(frame);
          rpcWaiters.delete(frame.rpcId);
        }
      });
    });
    t.after(async () => {
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      vault.zeroizeMemoryCache();
    });

    const partition = { origin, userId: OWNER_ID, tenantId: null };
    const identity = vault.getOrCreateDeviceIdentity(partition);
    const der = crypto.createPublicKey(identity.publicKeyPem).export({ format: 'der', type: 'spki' });
    const fingerprint = crypto.createHash('sha256').update(der).digest('hex');
    const serverDevices = [{
      id: identity.deviceId,
      deviceId: identity.deviceId,
      spaceId: 'sp_team_42',
      ownerUserId: OWNER_ID,
      machineId,
      capabilities: [...REQUIRED_DEVICE_CAPABILITIES],
      keyFingerprint: fingerprint,
      state: 'active',
    }];
    const fakeProvider = {
      listDevices: async () => serverDevices,
      registerDevice: async () => { throw new Error('unexpected re-register'); },
      createDeviceChallenge: async (_ctx, deviceId) => ({
        challengeId: `dch_${crypto.randomBytes(3).toString('hex')}`,
        deviceId,
        messageToSign: `wisle-device-auth-v2:${deviceId}:challenge:nonce`,
        expiresAtMs: Date.now() + 60_000,
      }),
    };

    const handler = createSessionOnlyHandler(harness.baseUrl, 'dsh_cookie=tunnel-owner');
    const liveShare = createLiveShare({
      userDataDir: dir,
      machineId,
      primaryOrigin: origin,
      getHarnessOrigin: () => harness.baseUrl,
      getHarnessCookie: () => 'dsh_cookie=tunnel-owner',
    });

    const client = createDeviceTunnelClient({
      vault,
      machineId,
      heartbeatIntervalMs: 60_000,
      liveShare,
      onRpcRequest: handler,
    });
    t.after(() => client.dispose());

    const res = await client.connect({
      origin,
      spaceId: 'sp_team_42',
      userId: OWNER_ID,
      tenantId: null,
      ssrfPolicy: { allowLoopbackDev: true },
      provider: /** @type {any} */ (fakeProvider),
      getRequestContext: async () => ({ accessToken: 'tok', userId: OWNER_ID, spaceId: 'sp_team_42', tenantId: null }),
    });
    assert.equal(res.connected, true);

    let rpcSeq = 0;
    const sendRpc = (frame) => new Promise((resolve) => {
      const rpcId = `rpc_ws_${++rpcSeq}`;
      rpcWaiters.set(rpcId, resolve);
      activeWs.send(JSON.stringify({
        type: 'rpc.request',
        rpcId,
        spaceId: 'sp_team_42',
        deviceId: identity.deviceId,
        sessionId: null,
        ...frame,
      }));
    });

    const ownerRes = await sendRpc({
      method: 'host.session.create',
      actorUserId: OWNER_ID,
      executionOwnerId: OWNER_ID,
      params: { title: 'Owner Over WSS' },
    });
    assert.equal(ownerRes.ok, true, JSON.stringify(ownerRes));
    assert.equal(ownerRes.result.created, true);
    assert.equal(harness.calls.filter((c) => c.url === '/api/session/create').length, 1);

    for (const badFrame of [
      { method: 'host.session.create', actorUserId: MEMBER_ID, executionOwnerId: OWNER_ID, params: { title: 'team member over WSS' } },
      { method: 'host.session.create', actorUserId: ADMIN_ID, executionOwnerId: OWNER_ID, params: { title: 'team admin over WSS' } },
      { method: 'host.session.create', executionOwnerId: OWNER_ID, params: { title: 'no actor over WSS' } },
      { method: 'host.session.create', actorUserId: '', params: { title: 'empty actor over WSS' } },
      { method: 'host.session.create', actorUserId: MEMBER_ID, standingGrantId: 'sg_forged', params: { title: 'grant over WSS' } },
    ]) {
      const denied = await sendRpc(badFrame);
      assert.equal(denied.ok, false, JSON.stringify(badFrame));
      assert.equal(denied.error?.code, 'DEVICE_TRUST_DENIED');
    }
    assert.equal(harness.calls.filter((c) => c.url === '/api/session/create').length, 1, 'only owner frame may create a local session');

    // Wrapped live-share params still route to liveShare.handlerFor (never to device-rpc-handler)
    const wrapped = await sendRpc({
      method: 'host.session.create',
      actorUserId: MEMBER_ID,
      params: { request: { title: 'wrapped live share' } },
    });
    assert.equal(wrapped.ok, false);
    assert.equal(wrapped.error?.code, 'CLOUD_SHARE_DISABLED');
    assert.equal(harness.calls.filter((c) => c.url === '/api/session/create').length, 1);

    // Non-allowlisted methods remain rejected at tunnel allowlist
    const notAllowed = await sendRpc({ method: 'fs.write', actorUserId: OWNER_ID, params: {} });
    assert.equal(notAllowed.ok, false);
    assert.equal(notAllowed.error?.code, 'DEVICE_TRUST_DENIED');
  });
});

async function registerAndLoginUser(live, foundation, label) {
  const rand = crypto.randomBytes(4).toString('hex');
  const username = `owner_gate_${label}_${rand}`;
  const password = 'TemporaryPassword1!';
  const reg = await rawApiJson(live.baseUrl, '/api/v1/auth/register', {
    method: 'POST',
    body: { username, email: `${username}@example.com`, password },
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.json));
  const conn = await foundation.accounts.login({ action: 'login', usernameOrEmail: username, password });
  await waitFor(() => foundation.deviceTunnel.getStatus().state === 'connected', 10_000, `${label} tunnel connected`);
  const reqCtx = await foundation.accounts.requestContext(foundation.accounts.current());
  return { conn, reqCtx, username, password };
}

function extractErrorCode(json) {
  return json?.error?.code || json?.code || json?.error?.error?.code || null;
}

test('live Wisle-Cloud team space: only device owner can host.session.create; member/admin/viewer denied', {
  skip: LIVE_SERVER_AVAILABLE ? false : 'Build Wisle-Cloud and set WISLE_CLOUD_DIST_SERVER',
  timeout: 60_000,
}, async (t) => {
  const live = await startLiveWisleCloudProcess();
  t.after(() => live.stop());

  const harnessB = await startMockHarnessServer(t);
  const nodeA = createCloudV2Foundation({
    userDataDir: makeTempDir(t, 'wisle-owner-a-'),
    dshHome: makeTempDir(t, 'wisle-owner-a-home-'),
    primaryOrigin: live.baseUrl,
    safeStorage: null,
    enableDeviceTunnel: true,
  });
  const nodeB = createCloudV2Foundation({
    userDataDir: makeTempDir(t, 'wisle-owner-b-'),
    dshHome: makeTempDir(t, 'wisle-owner-b-home-'),
    primaryOrigin: live.baseUrl,
    safeStorage: null,
    enableDeviceTunnel: true,
    getDaemonBaseUrl: () => harnessB.baseUrl,
    getDaemonCookie: () => 'dsh_cookie=b-local-cookie',
  });
  const nodeC = createCloudV2Foundation({
    userDataDir: makeTempDir(t, 'wisle-owner-c-'),
    dshHome: makeTempDir(t, 'wisle-owner-c-home-'),
    primaryOrigin: live.baseUrl,
    safeStorage: null,
    enableDeviceTunnel: true,
  });
  t.after(() => { nodeA.dispose(); nodeB.dispose(); nodeC.dispose(); });

  const owner = await registerAndLoginUser(live, nodeB, 'owner');
  // A and B are the same owner account on two separate PCs
  const connA = await nodeA.accounts.login({ action: 'login', usernameOrEmail: owner.username, password: owner.password });
  await waitFor(() => nodeA.deviceTunnel.getStatus().state === 'connected', 10_000, 'nodeA tunnel connected');
  const sessionA = nodeA.accounts.current();
  const reqCtxA = await nodeA.accounts.requestContext(sessionA);
  const other = await registerAndLoginUser(live, nodeC, 'other');

  const devBId = nodeB.deviceTunnel.getStatus().deviceId;
  assert.ok(devBId);
  assert.equal(owner.conn.userId, nodeB.accounts.current().conn.userId);

  const createCount = () => harnessB.calls.filter((c) => c.url === '/api/session/create').length;
  const sessionAConn = nodeA.accounts.requireSession(connA.connectionId);
  await nodeA.accounts.refreshDevices(sessionAConn);

  // Real user IPC path: owner A creates a session on own peer B in personal Account Hub
  const handlers = new Map();
  const mainFrame = { url: 'http://127.0.0.1:43125/index.html' };
  const harnessWc = { mainFrame, isDestroyed: () => false, send: () => {}, on: () => {} };
  registerCloudV2Ipc({
    getCloudV2: () => nodeA,
    getHarnessWebContents: () => harnessWc,
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn), on: () => {} },
    senderOptions: {
      surfaces: { harness: harnessWc, harnessOrigin: 'http://127.0.0.1:43125', boot: null, launcher: null },
      isBootUrl: () => false,
      isHarnessUrl: (url, origin) => typeof url === 'string' && url.startsWith(origin),
      isLauncherUrl: () => false,
    },
  });
  const ev = { sender: harnessWc, senderFrame: mainFrame };
  const peerCreated = await handlers.get('shell:cloud-v2-create-peer-session')(ev, { deviceId: devBId, title: 'Owner Personal Create' });
  assert.equal(peerCreated.ok, true, peerCreated.message || peerCreated.code);
  assert.equal(createCount(), 1);
  assert.equal(harnessB.calls[0].cookie, 'dsh_cookie=b-local-cookie');

  const rawOwnerRpc = (params = { title: 'Owner Raw Personal' }) => rawApiJson(live.baseUrl, `/api/v1/devices/${encodeURIComponent(devBId)}/rpc`, {
    method: 'POST', token: reqCtxA.accessToken, body: { method: 'host.session.create', params },
  });
  const ownerRawRes = await rawOwnerRpc();
  assert.equal(ownerRawRes.status, 200, JSON.stringify(ownerRawRes.json));
  assert.equal(createCount(), 2);

  // Team space owned by A: B moves into team space, C added as member/admin/viewer
  const teamRes = await rawApiJson(live.baseUrl, '/api/v1/spaces', {
    method: 'POST', token: reqCtxA.accessToken, body: { name: `OwnerGate Team ${crypto.randomBytes(3).toString('hex')}` },
  });
  assert.equal(teamRes.status, 201, JSON.stringify(teamRes.json));
  const teamSpaceId = teamRes.json?.data?.id || teamRes.json?.data?.spaceId || teamRes.json?.id;
  assert.ok(teamSpaceId);
  assert.notEqual(teamSpaceId, owner.conn.spaceId);

  const sessionB = nodeB.accounts.current();
  await nodeB.accounts.changeSpace(sessionB, teamSpaceId);

  const listBDevices = async () => {
    const cur = nodeB.accounts.current();
    const providerB = nodeB.accounts.getRefreshingProvider(cur);
    return providerB.listDevices(await nodeB.accounts.requestContext(cur));
  };
  await waitFor(() => nodeB.deviceTunnel.getStatus().state === 'connected', 10_000, 'nodeB team tunnel reconnected');
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const rows = await listBDevices();
    const row = rows.find((r) => (r.deviceId || r.id) === devBId);
    if (row && row.spaceId === teamSpaceId && row.online === true) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const bRows = await listBDevices();
  const bRow = bRows.find((r) => (r.deviceId || r.id) === devBId);
  assert.equal(bRow.spaceId, teamSpaceId);

  // Owner A creating on own device still works while B is registered in team space
  const ownerInTeam = await rawOwnerRpc({ title: 'Owner In Team Space' });
  assert.equal(ownerInTeam.status, 200, JSON.stringify(ownerInTeam.json));
  assert.equal(createCount(), 3);

  // C's token for direct HTTP calls
  const cToken = (await nodeC.accounts.requestContext(nodeC.accounts.current())).accessToken;
  const callC = (body) => rawApiJson(live.baseUrl, `/api/v1/devices/${encodeURIComponent(devBId)}/rpc`, {
    method: 'POST', token: cToken, body,
  });

  for (const role of ['member', 'admin', 'viewer']) {
    const upsert = await rawApiJson(live.baseUrl, `/api/v1/spaces/${encodeURIComponent(teamSpaceId)}/members`, {
      method: 'POST', token: reqCtxA.accessToken, body: { userId: other.conn.userId, role },
    });
    assert.equal(upsert.status, 200, `${role} upsert: ${JSON.stringify(upsert.json)}`);

    const before = createCount();
    const res = await callC({ method: 'host.session.create', params: { title: `C_${role}_MUST_NOT_CREATE` } });
    assert.equal(res.status, 403, `${role} must get 403: ${JSON.stringify(res.json)}`);
    assert.equal(extractErrorCode(res.json), role === 'viewer' ? 'RBAC_SPACE_ACCESS_DENIED' : 'DEVICE_TRUST_DENIED');
    assert.equal(createCount(), before, `${role} must not execute session/create on owner PC`);
  }

  // Second team space owned by C: C is space owner (executionOwnerId = C on frame), but B belongs to A.
  // C must be denied; A (device owner, non-space-owner member of C's team space) must succeed.
  const cSpaceRes = await rawApiJson(live.baseUrl, '/api/v1/spaces', {
    method: 'POST', token: cToken, body: { name: `C Team ${crypto.randomBytes(3).toString('hex')}` },
  });
  assert.equal(cSpaceRes.status, 201, JSON.stringify(cSpaceRes.json));
  const cTeamSpaceId = cSpaceRes.json?.data?.id || cSpaceRes.json?.data?.spaceId || cSpaceRes.json?.id;
  assert.ok(cTeamSpaceId);
  const addA = await rawApiJson(live.baseUrl, `/api/v1/spaces/${encodeURIComponent(cTeamSpaceId)}/members`, {
    method: 'POST', token: cToken, body: { userId: owner.conn.userId, role: 'member' },
  });
  assert.equal(addA.status, 200, JSON.stringify(addA.json));

  await nodeB.accounts.changeSpace(nodeB.accounts.current(), cTeamSpaceId);
  const deadline2 = Date.now() + 10_000;
  while (Date.now() < deadline2) {
    const rows = await listBDevices();
    const row = rows.find((r) => (r.deviceId || r.id) === devBId);
    if (row && row.spaceId === cTeamSpaceId && row.online === true && nodeB.deviceTunnel.getStatus().state === 'connected') break;
    await new Promise((r) => setTimeout(r, 50));
  }

  const beforeCOwnedSpace = createCount();
  const cOwnerOfSpaceCreate = await callC({ method: 'host.session.create', params: { title: 'C_SPACE_OWNER_BUT_NOT_DEVICE_OWNER' } });
  assert.equal(cOwnerOfSpaceCreate.status, 403, JSON.stringify(cOwnerOfSpaceCreate.json));
  assert.equal(extractErrorCode(cOwnerOfSpaceCreate.json), 'DEVICE_TRUST_DENIED');
  assert.equal(createCount(), beforeCOwnedSpace, 'team space owner who is not device owner must not create on B');

  const aInCOwnedSpace = await rawOwnerRpc({ title: 'A_DEVICE_OWNER_IN_C_SPACE' });
  assert.equal(aInCOwnedSpace.status, 200, JSON.stringify(aInCOwnedSpace.json));
  assert.equal(createCount(), beforeCOwnedSpace + 1);

  // Non-live-share method allowlist on tunnel stays unchanged (no new methods opened, transfer still rejected by cloud)
  const stageDenied = await callC({ method: 'transfer.stagePortable', params: {} });
  assert.equal(stageDenied.status, 403);
  assert.equal(extractErrorCode(stageDenied.json), 'DEVICE_TRUST_DENIED');
});
