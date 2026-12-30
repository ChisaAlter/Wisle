'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { WebSocketServer } = require('ws');

const {
  MACHINE_ID_RE,
  resolveMachineIdPath,
  loadOrCreateMachineId,
} = require('../security/machine-identity');
const { createKeychainVault } = require('../security/keychain-vault');
const { createCloudV2Foundation } = require('../index');
const {
  REQUIRED_DEVICE_CAPABILITIES,
  ALLOWED_DEVICE_RPC_METHODS,
  createDeviceTunnelClient,
} = require('./device-tunnel-client');
const { LIVE_SERVER_AVAILABLE, startLiveWisleCloudProcess, rawApiJson } = require('../../test-fixtures/cloud-live');

function makeTempDir(t, prefix = 'wisle-tunnel-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function spkiFingerprintHex(publicKeyPem) {
  const der = crypto.createPublicKey(publicKeyPem).export({ format: 'der', type: 'spki' });
  return crypto.createHash('sha256').update(der).digest('hex');
}

async function waitFor(predicate, timeoutMs = 5_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe('security/machine-identity', () => {
  it('persists mch_<32hex> across restarts with mode 0600 and regenerates on corrupt or invalid files', (t) => {
    const dir = makeTempDir(t, 'wisle-mch-');
    const filePath = resolveMachineIdPath(dir);

    const first = loadOrCreateMachineId(dir);
    assert.match(first, MACHINE_ID_RE);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
    }

    // Corrupt JSON regenerates cleanly
    fs.writeFileSync(filePath, '{not-json', 'utf8');
    const regenerated1 = loadOrCreateMachineId(dir);
    assert.match(regenerated1, MACHINE_ID_RE);
    assert.notEqual(regenerated1, first);

    // Invalid machineId shape regenerates cleanly
    fs.writeFileSync(filePath, JSON.stringify({ machineId: 'mch_UPPERCASE_INVALID' }), 'utf8');
    const regenerated2 = loadOrCreateMachineId(dir);
    assert.match(regenerated2, MACHINE_ID_RE);
    assert.notEqual(regenerated2, regenerated1);
    assert.equal(JSON.parse(fs.readFileSync(filePath, 'utf8')).machineId, regenerated2);
  });

  it('wires persistent selfMachineId into createCloudV2Foundation and keeps deviceTunnel inert by default', (t) => {
    const dir = makeTempDir(t, 'wisle-found-mch-');
    const f1 = createCloudV2Foundation({ userDataDir: dir, safeStorage: null });
    assert.match(f1.selfMachineId, MACHINE_ID_RE);
    assert.equal(f1.deviceTunnel, null);
    f1.dispose();

    const f2 = createCloudV2Foundation({ userDataDir: dir, safeStorage: null });
    assert.equal(f2.selfMachineId, f1.selfMachineId);
    f2.dispose();

    const fExplicit = createCloudV2Foundation({ userDataDir: dir, safeStorage: null, selfMachineId: 'mch_' + 'a'.repeat(32) });
    assert.equal(fExplicit.selfMachineId, 'mch_' + 'a'.repeat(32));
    fExplicit.dispose();
  });
});

describe('device-tunnel/device-tunnel-client (unit)', () => {
  it('skips redundant re-registration when matching, handles ping/pong, allowlisted RPCs, unknown method fail-closed, reconnect, and dispose', async (t) => {
    const dir = makeTempDir(t, 'wisle-tunnel-unit-');
    const vault = createKeychainVault({ userDataDir: dir, safeStorage: null });
    const machineId = loadOrCreateMachineId(dir);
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
    const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
    const origin = `http://127.0.0.1:${port}`;
    const partition = { origin, userId: 'u-1', tenantId: 't-1' };
    const identity = vault.getOrCreateDeviceIdentity(partition);
    const fingerprint = spkiFingerprintHex(identity.publicKeyPem);

    let lastHello = null;
    let pongs = 0;
    let clientPings = 0;
    let serverConnCount = 0;
    /** @type {import('ws').WebSocket | null} */
    let activeWs = null;
    /** @type {Map<string, (frame: any) => void>} */
    const rpcWaiters = new Map();

    wss.on('connection', (ws) => {
      serverConnCount += 1;
      activeWs = ws;
      ws.on('message', (raw) => {
        const frame = JSON.parse(raw.toString('utf8'));
        if (frame.type === 'device.hello') {
          lastHello = frame;
          ws.send(JSON.stringify({
            type: 'device.hello_ack',
            deviceId: frame.deviceId,
            spaceId: 'sp-1',
            protocolVersion: '1.0',
            heartbeatIntervalMs: 60_000,
          }));
        } else if (frame.type === 'device.pong') {
          pongs += 1;
        } else if (frame.type === 'device.ping') {
          clientPings += 1;
          ws.send(JSON.stringify({ type: 'device.pong', seq: frame.seq, tsMs: Date.now() }));
        } else if (frame.type === 'rpc.response') {
          rpcWaiters.get(frame.rpcId)?.(frame);
          rpcWaiters.delete(frame.rpcId);
        }
      });
    });

    t.after(async () => {
      wss.close();
      await new Promise((resolve) => server.close(resolve));
      vault.zeroizeMemoryCache();
    });

    /** @type {string[]} */
    const invokedMethods = [];
    let registerCalls = 0;
    /** @type {Array<Record<string, unknown>>} */
    let serverDevices = [{
      id: identity.deviceId,
      deviceId: identity.deviceId,
      spaceId: 'sp-1',
      ownerUserId: 'u-1',
      name: 'Desktop',
      alias: null,
      platform: process.platform,
      online: false,
      state: 'active',
      lastSeenAtMs: null,
      status: 'paired_offline',
      capabilities: [...REQUIRED_DEVICE_CAPABILITIES],
      machineId,
      keyFingerprint: fingerprint,
    }];

    const fakeProvider = /** @type {any} */ ({
      listDevices: async () => serverDevices,
      registerDevice: async (_ctx, payload) => {
        registerCalls += 1;
        const rec = {
          ...payload,
          id: payload.deviceId,
          ownerUserId: 'u-1',
          alias: null,
          online: false,
          state: 'active',
          lastSeenAtMs: null,
          status: 'paired_offline',
          keyFingerprint: fingerprint,
        };
        serverDevices = [rec];
        return rec;
      },
      createDeviceChallenge: async (_ctx, deviceId) => ({
        challengeId: `dch_${serverConnCount}`,
        deviceId,
        nonce: 'nonce',
        messageToSign: `wisle-device-auth-v2:${deviceId}:dch_${serverConnCount}:nonce`,
        expiresAtMs: Date.now() + 60_000,
        keyFingerprint: fingerprint,
      }),
    });

    const client = createDeviceTunnelClient({
      vault,
      machineId,
      heartbeatIntervalMs: 80,
      reconnectBaseMs: 50,
      reconnectMaxMs: 200,
      onRpcRequest: async ({ method, params }) => {
        invokedMethods.push(method);
        return { echoed: method, params };
      },
    });
    t.after(() => client.dispose());

    const res = await client.connect({
      origin,
      spaceId: 'sp-1',
      userId: 'u-1',
      tenantId: 't-1',
      ssrfPolicy: { allowLoopbackDev: true },
      provider: fakeProvider,
      getRequestContext: async () => ({ accessToken: 'tok', userId: 'u-1', spaceId: 'sp-1', tenantId: 't-1' }),
    });
    assert.equal(res.connected, true);
    assert.equal(registerCalls, 0, 'must NOT re-register when machineId, capabilities, and fingerprint already match');
    assert.equal(lastHello.machineId, machineId);
    assert.equal(lastHello.protocolVersion, '1.0');
    assert.deepEqual(lastHello.capabilities, [...REQUIRED_DEVICE_CAPABILITIES]);

    // Heartbeat bidirectionality
    activeWs.send(JSON.stringify({ type: 'device.ping', seq: 7, tsMs: Date.now() }));
    await waitFor(() => pongs >= 1 && clientPings >= 1, 2_000, 'ping/pong heartbeats');

    // Allowlisted RPCs succeed, unknown method fails closed with DEVICE_TRUST_DENIED
    const sendRpc = (rpcId, method, params = {}) => new Promise((resolve) => {
      rpcWaiters.set(rpcId, resolve);
      activeWs.send(JSON.stringify({ type: 'rpc.request', rpcId, method, params, actorUserId: 'u-1' }));
    });
    for (const method of ALLOWED_DEVICE_RPC_METHODS) {
      const reply = await sendRpc(`rpc_${method}`, method, { probe: true });
      assert.equal(reply.ok, true);
      assert.deepEqual(reply.result, { echoed: method, params: { probe: true } });
    }
    const denied = await sendRpc('rpc_evil', 'subprocess.exec', { cmd: 'whoami' });
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, 'DEVICE_TRUST_DENIED');
    assert.deepEqual(invokedMethods, [...ALLOWED_DEVICE_RPC_METHODS]);

    // Unexpected close triggers reconnect without re-registration
    activeWs.close(1011, 'TRANSIENT');
    await waitFor(() => serverConnCount >= 2 && client.getStatus().state === 'connected', 3_000, 'reconnect');
    assert.equal(registerCalls, 0);

    // Drift in machineId triggers a single registerDevice on next connect
    serverDevices = [{ ...serverDevices[0], machineId: 'mch_' + '0'.repeat(32) }];
    await client.connect({
      origin,
      spaceId: 'sp-1',
      userId: 'u-1',
      tenantId: 't-1',
      ssrfPolicy: { allowLoopbackDev: true },
      provider: fakeProvider,
      getRequestContext: async () => ({ accessToken: 'tok', userId: 'u-1', spaceId: 'sp-1', tenantId: 't-1' }),
    });
    assert.equal(registerCalls, 1);

    // DEVICE_REVOKED close stops permanently without reconnecting
    const countBeforeRevoke = serverConnCount;
    activeWs.close(4003, 'DEVICE_REVOKED');
    await waitFor(() => client.getStatus().state === 'revoked', 2_000, 'revoked state');
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(serverConnCount, countBeforeRevoke, 'must NOT reconnect after DEVICE_REVOKED');
  });

  it('stops permanently on HTTP 403 DEVICE_REVOKED during registration', async (t) => {
    const dir = makeTempDir(t, 'wisle-tunnel-revoked-');
    const vault = createKeychainVault({ userDataDir: dir, safeStorage: null });
    const machineId = loadOrCreateMachineId(dir);
    let attempts = 0;
    const client = createDeviceTunnelClient({
      vault,
      machineId,
      reconnectBaseMs: 30,
    });
    t.after(() => {
      client.dispose();
      vault.zeroizeMemoryCache();
    });

    const out = await client.connect({
      origin: 'http://127.0.0.1:9',
      spaceId: 'sp-1',
      userId: 'u-1',
      tenantId: 't-1',
      ssrfPolicy: { allowLoopbackDev: true },
      provider: /** @type {any} */ ({
        listDevices: async () => [],
        registerDevice: async () => {
          attempts += 1;
          const err = new Error('Device revoked');
          Object.assign(err, { code: 'DEVICE_REVOKED', status: 403 });
          throw err;
        },
        createDeviceChallenge: async () => { throw new Error('unreachable'); },
      }),
      getRequestContext: async () => ({ accessToken: 'tok', userId: 'u-1', spaceId: 'sp-1', tenantId: 't-1' }),
    });
    assert.equal(out.connected, false);
    assert.equal(out.stopped, true);
    assert.equal(out.reason, 'DEVICE_REVOKED');
    assert.equal(client.getStatus().state, 'revoked');
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(attempts, 1);
  });

  it('does not mask same-chunk device.hello_ack + close as connected and preserves backoff on transient drops', async (t) => {
    const dir = makeTempDir(t, 'wisle-tunnel-ack-close-');
    const vault = createKeychainVault({ userDataDir: dir, safeStorage: null });
    const machineId = loadOrCreateMachineId(dir);
    let closeMode = 'revoked';
    /** @type {number[]} */
    const connectTimes = [];

    const encodeServerText = (obj) => {
      const payload = Buffer.from(JSON.stringify(obj), 'utf8');
      const header = payload.length < 126
        ? Buffer.from([0x81, payload.length])
        : Buffer.from([0x81, 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
      return Buffer.concat([header, payload]);
    };
    const encodeServerClose = (code, reason) => {
      const reasonBuf = Buffer.from(reason, 'utf8');
      const payload = Buffer.alloc(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      return Buffer.concat([Buffer.from([0x88, payload.length]), payload]);
    };
    const decodeClientText = (chunk) => {
      const masked = (chunk[1] & 0x80) !== 0;
      let len = chunk[1] & 0x7f;
      let offset = 2;
      if (len === 126) { len = chunk.readUInt16BE(2); offset = 4; }
      const mask = masked ? chunk.subarray(offset, offset + 4) : null;
      if (masked) offset += 4;
      const out = Buffer.from(chunk.subarray(offset, offset + len));
      if (mask) for (let i = 0; i < out.length; i += 1) out[i] ^= mask[i % 4];
      return JSON.parse(out.toString('utf8'));
    };

    const server = http.createServer();
    /** @type {Set<import('node:stream').Duplex>} */
    const rawSockets = new Set();
    server.on('upgrade', (req, sock) => {
      if (req.url !== '/api/v1/devices/tunnel') { sock.destroy(); return; }
      rawSockets.add(sock);
      sock.on('close', () => rawSockets.delete(sock));
      const accept = crypto.createHash('sha1')
        .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      sock.write([
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n',
      ].join('\r\n'));
      let replied = false;
      sock.on('data', (chunk) => {
        if (replied) return;
        let frame;
        try { frame = decodeClientText(chunk); } catch { return; }
        if (frame?.type !== 'device.hello') return;
        replied = true;
        connectTimes.push(Date.now());
        const ackBuf = encodeServerText({
          type: 'device.hello_ack',
          deviceId: frame.deviceId,
          spaceId: 'sp-1',
          protocolVersion: '1.0',
          heartbeatIntervalMs: 60_000,
        });
        const closeBuf = closeMode === 'revoked'
          ? encodeServerClose(4003, 'DEVICE_REVOKED')
          : encodeServerClose(1011, 'TRANSIENT_DROP');
        // Write BOTH frames in one coalesced TCP chunk to deterministically hit the race.
        sock.end(Buffer.concat([ackBuf, closeBuf]));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
    const origin = `http://127.0.0.1:${port}`;
    const partition = { origin, userId: 'u-1', tenantId: 't-1' };
    const identity = vault.getOrCreateDeviceIdentity(partition);
    const fingerprint = spkiFingerprintHex(identity.publicKeyPem);

    /** @type {string[]} */
    const statusHistory = [];
    const client = createDeviceTunnelClient({
      vault,
      machineId,
      reconnectBaseMs: 80,
      reconnectMaxMs: 400,
      onStatusChange: (s) => statusHistory.push(s.state),
    });
    t.after(async () => {
      client.dispose();
      for (const s of rawSockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
      vault.zeroizeMemoryCache();
    });

    const target = {
      origin: `${origin}/`,
      spaceId: 'sp-1',
      userId: 'u-1',
      tenantId: 't-1',
      ssrfPolicy: { allowLoopbackDev: true },
      provider: /** @type {any} */ ({
        listDevices: async () => [{
          id: identity.deviceId,
          deviceId: identity.deviceId,
          spaceId: 'sp-1',
          ownerUserId: 'u-1',
          name: 'Desktop',
          alias: null,
          platform: process.platform,
          online: false,
          state: 'active',
          lastSeenAtMs: null,
          status: 'paired_offline',
          capabilities: [...REQUIRED_DEVICE_CAPABILITIES],
          machineId,
          keyFingerprint: fingerprint,
        }],
        registerDevice: async () => { throw new Error('must not re-register'); },
        createDeviceChallenge: async (_ctx, deviceId) => ({
          challengeId: `dch_${connectTimes.length}`,
          deviceId,
          nonce: 'n',
          messageToSign: `wisle-device-auth-v2:${deviceId}:dch_${connectTimes.length}:n`,
          expiresAtMs: Date.now() + 60_000,
          keyFingerprint: fingerprint,
        }),
      }),
      getRequestContext: async () => ({ accessToken: 'tok', userId: 'u-1', spaceId: 'sp-1', tenantId: 't-1' }),
    };

    // 1. Same-chunk hello_ack + 4003 DEVICE_REVOKED must end in 'revoked', never 'connected'.
    const revokedRes = await client.connect(target);
    assert.equal(revokedRes.connected, false);
    assert.equal(revokedRes.stopped, true);
    assert.equal(client.getStatus().state, 'revoked');
    assert.equal(statusHistory.includes('connected'), false, 'must never emit connected after same-chunk 4003 close');

    // 2. Same-chunk hello_ack + 1011 must end in 'reconnecting' (never 'connected') and keep exponential backoff.
    closeMode = 'transient';
    statusHistory.length = 0;
    connectTimes.length = 0;
    const transientRes = await client.connect(target);
    assert.equal(transientRes.connected, false);
    assert.equal(transientRes.stopped, false);
    assert.equal(client.getStatus().state, 'reconnecting');
    await waitFor(() => connectTimes.length >= 3, 2_000, '3 immediate-drop attempts');
    assert.equal(statusHistory.includes('connected'), false, 'must never emit connected after same-chunk 1011 close');
    const secondGapMs = connectTimes[2] - connectTimes[1];
    assert.ok(secondGapMs >= 130, `expected exponential backoff >= 130ms (attempt not reset to 0), got ${secondGapMs}ms`);
  });
});

describe('device-tunnel/device-tunnel-client (live Wisle-Cloud)', () => {
  it('registers Ed25519 identity with persistent machineId, connects WSS tunnel, dispatches allowlisted RPC, fails closed on unknown method, and skips redundant re-register', {
    skip: LIVE_SERVER_AVAILABLE ? false : 'Build the adjacent Wisle-Cloud server first',
    timeout: 45_000,
  }, async (t) => {
    const live = await startLiveWisleCloudProcess();
    t.after(() => live.stop());

    const userDir = makeTempDir(t, 'wisle-tunnel-live-');
    /** @type {Array<{ method: string, params: unknown }>} */
    const rpcCalls = [];
    const foundation = createCloudV2Foundation({
      userDataDir: userDir,
      dshHome: userDir,
      primaryOrigin: live.baseUrl,
      safeStorage: null,
      enableDeviceTunnel: true,
      onDeviceRpcRequest: async ({ method, params }) => {
        rpcCalls.push({ method, params });
        return { created: true, method, params };
      },
    });
    t.after(() => foundation.dispose());

    const username = `tunnel_${crypto.randomBytes(4).toString('hex')}`;
    const password = 'TemporaryPassword1!';
    const reg = await rawApiJson(live.baseUrl, '/api/v1/auth/register', {
      method: 'POST',
      body: { username, email: `${username}@example.com`, password },
    });
    assert.equal(reg.status, 201);

    const conn = await foundation.accounts.login({ action: 'login', usernameOrEmail: username, password });
    assert.ok(foundation.deviceTunnel);
    await waitFor(
      () => foundation.deviceTunnel.getStatus().state === 'connected',
      10_000,
      'live device tunnel connected',
    );
    const deviceId = foundation.deviceTunnel.getStatus().deviceId;
    assert.match(deviceId, /^dev_[a-z2-7]{26}$/);

    const session = foundation.accounts.requireSession(conn.connectionId);
    const provider = foundation.accounts.getRefreshingProvider(session);
    const ctx = await foundation.accounts.requestContext(session);

    const devices = await provider.listDevices(ctx);
    const self = devices.find((d) => d.deviceId === deviceId);
    assert.ok(self, 'registered device must appear in listDevices()');
    assert.equal(self.machineId, foundation.selfMachineId);
    assert.equal(self.online, true);
    assert.equal('deviceSecret' in self, false, 'deviceSecret must never be returned');

    // Allowlisted host.session.create succeeds over live tunnel RPC
    const okRpc = await provider.dispatchDeviceRpc(ctx, deviceId, {
      method: 'host.session.create',
      params: { title: 'Tunnel E2E Session' },
    });
    assert.deepEqual(okRpc, {
      result: { created: true, method: 'host.session.create', params: { title: 'Tunnel E2E Session' } },
    });
    assert.equal(rpcCalls.length, 1);

    // Non-allowlisted method fails closed with DEVICE_TRUST_DENIED without calling handler
    await assert.rejects(
      () => provider.dispatchDeviceRpc(ctx, deviceId, { method: 'not.allowed.method', params: {} }),
      (err) => err && (err.code === 'DEVICE_TRUST_DENIED' || err.serverCode === 'DEVICE_TRUST_DENIED'),
    );
    assert.equal(rpcCalls.length, 1);

    // Second ensureDeviceRegistered skips redundant re-registration
    const regCheck = await foundation.deviceTunnel.ensureDeviceRegistered({
      origin: session.conn.origin,
      spaceId: session.conn.spaceId,
      userId: session.conn.userId,
      tenantId: session.conn.tenantId ?? null,
      provider,
      getRequestContext: () => foundation.accounts.requestContext(session),
    });
    assert.equal(regCheck.registered, false);
  });
});
