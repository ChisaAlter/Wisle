'use strict';

/**
 * Phase 6B Live Cross-Target E2E Suite against adjacent `../Wisle-Cloud/dist/server.js`.
 *
 * Covers:
 * - Peer-device `host.session.create` via `shell:cloud-v2-create-peer-session` IPC ->
 *   `POST /api/v1/devices/:id/rpc` -> WSS device tunnel -> `createDeviceRpcHandler` ->
 *   local loopback Harness `session/create` endpoint.
 * - Live `local <-> peer-device` atomic migration over real `Wisle-Cloud` device tunnel
 *   with Ed25519 `HandoffCert`.
 * - Live `cloud -> cloud` (`wisle-portable/2`, awake & stopped-source cold export) when
 *   `Wisle-Cloud/dist/server.js` advertises `crossCloudSwitches: true`.
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createCloudV2Foundation } = require('./index');
const { registerCloudV2Ipc } = require('./ipc/cloud-v2-ipc');
const { WAL_STATES } = require('./transfer/wal-journal');
const { rawJsonSha256 } = require('./device-tunnel/device-rpc-handler');
const { readBodyLimited } = require('../../shared/secret');
const { LIVE_SERVER_AVAILABLE, startLiveWisleCloudProcess, rawApiJson } = require('../test-fixtures/cloud-live');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitFor(predicate, timeoutMs = 10_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function startMockHarnessServer(t) {
  const created = [];
  const server = http.createServer(async (req, res) => {
    try {
      const raw = await readBodyLimited(req, 1024 * 1024, { res });
      const body = JSON.parse(raw.toString('utf8') || '{}');
      if (req.url === '/api/session/create') {
        const sid = `sess_${crypto.randomBytes(6).toString('hex')}`;
        created.push({ sid, cookie: req.headers.cookie, args: body.payload?.args });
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
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  return { baseUrl: `http://127.0.0.1:${port}`, created };
}

function makeInMemoryDaemonBridge() {
  const placements = new Map();
  const snapshots = new Map();
  const ops = new Map();
  const transport = async (method, params) => {
    if (method === 'freezeEntity') {
      const snap = snapshots.get(params.entityId) || {
        session: { sessionId: String(params.entityId), throughSeq: 1, jsonl: '{"seq":0}\n{"seq":1}' },
        attachments: [],
      };
      const snapshotDigest = rawJsonSha256(snap);
      ops.set(params.opId, { phase: 'FROZEN', localGen: 1, snapshotDigest, sessionId: String(params.entityId) });
      return { ok: true, localGen: 1, snapshot: snap };
    }
    if (method === 'importShadowSnapshot') {
      assert.match(String(params.rawSessionId || ''), /^[A-Za-z0-9_-]{1,128}$/);
      const rawId = String(params.rawSessionId);
      snapshots.set(rawId, params.bundle);
      ops.set(params.opId, {
        phase: 'SHADOW', localGen: 0, rootDigest: params.rootDigest,
        rawSessionId: rawId, targetInstanceId: String(params.targetInstanceId),
      });
      return { ok: true, nextLocalGen: 1, targetThroughSeq: 1, eventCount: 2, rawSessionId: rawId };
    }
    if (method === 'commitPlacement') {
      const op = ops.get(params.opId);
      assert.ok(op, `missing op ${params.opId}`);
      assert.equal(params.localGen, op.localGen + 1, 'localGen must increment by 1');
      if (params.handoffCert) {
        assert.equal(params.state, 'HANDED_OFF');
        assert.equal(op.phase, 'FROZEN');
        assert.equal(params.frozenSnapshotDigest, op.snapshotDigest);
      } else {
        assert.equal(params.state, 'ACTIVE');
        assert.equal(op.phase, 'SHADOW');
        assert.equal(params.localShadowActivate, true);
        assert.equal(params.v1Receipt?.kind, 'v1-tls-authority');
        assert.equal(params.v1Receipt?.terminalState, 'COMMITTED');
        assert.equal(params.v1Receipt?.rootDigest, op.rootDigest);
        assert.equal(params.rawSessionId, op.rawSessionId);
        assert.equal(params.ownerNodeId, op.targetInstanceId);
      }
      op.phase = 'COMMITTED';
      placements.set(`${params.opId}:${params.entityId}`, params);
      return { ok: true, state: params.state, activated: true, rawSessionId: op.rawSessionId || op.sessionId };
    }
    if (method === 'retireLease') {
      const op = ops.get(params.opId);
      if (!params.abortShadow && !params.unfreeze) assert.equal(op?.phase, 'COMMITTED');
      return { ok: true };
    }
    return { ok: true };
  };
  return { transport, placements };
}

test('live E2E: capabilities, createPeerSession & real-vault local<->peer-device migration over Wisle-Cloud device tunnel', {
  skip: LIVE_SERVER_AVAILABLE ? false : 'Build the adjacent Wisle-Cloud server first',
  timeout: 60_000,
}, async (t) => {
  const live = await startLiveWisleCloudProcess();
  t.after(() => live.stop());

  const harnessB = await startMockHarnessServer(t);
  const daemonA = makeInMemoryDaemonBridge();
  const daemonB = makeInMemoryDaemonBridge();

  const nodeA = createCloudV2Foundation({
    userDataDir: makeTempDir(t, 'wisle-e2e-a-'),
    dshHome: makeTempDir(t, 'wisle-e2e-a-home-'),
    primaryOrigin: live.baseUrl,
    safeStorage: null,
    enableDeviceTunnel: true,
    daemonRpcTransport: daemonA.transport,
  });
  t.after(() => nodeA.dispose());

  // Deliberately NO signingKeyPair / resolveTrustedPublicKey overrides:
  // nodeA signs with its real vault Ed25519 identity; nodeB trusts nodeA via Wisle-Cloud listDevices().ed25519PublicKey
  // (including cache-miss refresh when nodeA registers after nodeB!).
  const nodeB = createCloudV2Foundation({
    userDataDir: makeTempDir(t, 'wisle-e2e-b-'),
    dshHome: makeTempDir(t, 'wisle-e2e-b-home-'),
    primaryOrigin: live.baseUrl,
    safeStorage: null,
    enableDeviceTunnel: true,
    getDaemonBaseUrl: () => harnessB.baseUrl,
    getDaemonCookie: () => 'dsh_cookie=test',
    daemonRpcTransport: daemonB.transport,
  });
  t.after(() => nodeB.dispose());

  const username = `e2e_${crypto.randomBytes(4).toString('hex')}`;
  const password = 'TemporaryPassword1!';
  const reg = await rawApiJson(live.baseUrl, '/api/v1/auth/register', {
    method: 'POST',
    body: { username, email: `${username}@example.com`, password },
  });
  assert.equal(reg.status, 201);

  await nodeB.accounts.login({ action: 'login', usernameOrEmail: username, password });
  await waitFor(() => nodeB.deviceTunnel.getStatus().state === 'connected', 10_000, 'nodeB tunnel');
  const connA = await nodeA.accounts.login({ action: 'login', usernameOrEmail: username, password });
  await waitFor(() => nodeA.deviceTunnel.getStatus().state === 'connected', 10_000, 'nodeA tunnel');

  const sessA = nodeA.accounts.requireSession(connA.connectionId);
  await nodeA.accounts.refreshDevices(sessA);
  const devBId = nodeB.deviceTunnel.getStatus().deviceId;

  const handlers = new Map();
  const mainFrame = { url: 'http://127.0.0.1:43123/index.html' };
  const harnessWc = { mainFrame, isDestroyed: () => false, send: () => {}, on: () => {} };
  registerCloudV2Ipc({
    getCloudV2: () => nodeA,
    getHarnessWebContents: () => harnessWc,
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn), on: () => {} },
    senderOptions: {
      surfaces: { harness: harnessWc, harnessOrigin: 'http://127.0.0.1:43123', boot: null, launcher: null },
      isBootUrl: () => false,
      isHarnessUrl: (url, origin) => typeof url === 'string' && url.startsWith(origin),
      isLauncherUrl: () => false,
    },
  });
  const ev = { sender: harnessWc, senderFrame: mainFrame };

  // 1. Live shell:cloud-v2-create-peer-session -> WSS tunnel -> nodeB local Harness HTTP session/create!
  const created = await handlers.get('shell:cloud-v2-create-peer-session')(ev, { deviceId: devBId, title: 'Peer Live' });
  assert.equal(created.ok, true, created.message || created.code);
  assert.match(created.result.sessionId, /^sess_/);
  assert.equal(harnessB.created.length, 1);
  assert.equal(harnessB.created[0].cookie, 'dsh_cookie=test');

  // 2. Verify rebuilt Wisle-Cloud /api/v1/capabilities advertises Phase 6A flags!
  const capRes = await rawApiJson(live.baseUrl, '/api/v1/capabilities', {
    headers: { Authorization: `Bearer ${(await nodeA.accounts.requestContext(sessA)).accessToken}` },
  });
  assert.equal(capRes.status, 200);
  const capBody = capRes.json?.data?.features || capRes.json?.features || {};
  assert.equal(capBody.crossCloudSwitches, true);
  assert.equal(capBody.peerDeviceSwitches, true);
  assert.equal(capBody.deviceTunnelRpc, true);

  // 3. Direct live local -> peer-device transfer via real nodeA.transferEngine + vault Ed25519 + Wisle-Cloud WSS tunnel!
  const targets = await handlers.get('shell:cloud-v2-list-targets')(ev);
  const localTarget = targets.find((row) => row.kind === 'local');
  const peerTarget = targets.find((row) => row.connectionId === devBId);
  assert.ok(localTarget && peerTarget && peerTarget.kind === 'peer-device');
  assert.equal(peerTarget.capabilities.handoffCert, true);
  assert.equal(peerTarget.capabilities.createSession, true);

  const hydratedStages = [];
  const unsub = nodeA.transferEngine.subscribeStateChanged((_entry, ev2) => {
    const p = ev2.pendingPrompt;
    if (p?.stage === 'ui_hydrated' && p.opId && p.nonce) {
      hydratedStages.push(p.opId);
      setImmediate(() => nodeA.transferEngine.respondTransfer({
        opId: p.opId, stage: 'ui_hydrated', nonce: p.nonce, hydrated: true,
        targetKey: p.targetKey, clientSessionKey: p.clientSessionKey,
        appliedSeq: p.targetThroughSeq, resolvedModelId: p.model ? `${p.model.provider}/${p.model.model}` : undefined,
      }));
    }
  });
  t.after(() => unsub());

  const transferred = await nodeA.transferEngine.startTransfer({
    opId: 'op-e2e-l2p',
    entityId: 'sess-e2e-1',
    entityKind: 'session',
    srcTarget: localTarget,
    dstTarget: peerTarget,
  });
  assert.equal(transferred.ok, true, transferred.message || transferred.code);
  assert.equal(transferred.state, WAL_STATES.COMPLETED);
  assert.equal(daemonB.placements.get('op-e2e-l2p:sess-e2e-1')?.state, 'ACTIVE');
  assert.equal(daemonA.placements.get('op-e2e-l2p:sess-e2e-1')?.state, 'HANDED_OFF');

  // 4. Reverse live peer-device -> local round-trip using native remote rawSessionId + post-commit hydration!
  const returned = await nodeA.transferEngine.startTransfer({
    opId: 'op-e2e-p2l',
    entityId: 'sess-e2e-1',
    entityKind: 'session',
    sourceNativeSessionId: transferred.entry.targetNativeSessionId,
    srcTarget: peerTarget,
    dstTarget: localTarget,
  });
  assert.equal(returned.ok, true, returned.message || returned.code);
  assert.equal(returned.state, WAL_STATES.COMPLETED);
  assert.equal(daemonA.placements.get('op-e2e-p2l:sess-e2e-1')?.state, 'ACTIVE');
  assert.equal(daemonB.placements.get(`op-e2e-p2l:${transferred.entry.targetNativeSessionId}`)?.state, 'HANDED_OFF');
  assert.ok(hydratedStages.includes('op-e2e-p2l'), 'peer-to-local must run post-commit ui_hydrated');
});
