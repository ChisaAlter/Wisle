'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { withOwnedTempDir } = require('../../shared/fs-safe');
const { createWorkspaceAuthority } = require('../workspace-authority');
const { createCloudDeviceStore, DEVICE_STATES } = require('./device-store');
const { createDeviceTrustManager } = require('./device-trust');
const { getHandoffPackStagingDir } = require('./handoff-git');
const { createTunnelDispatcher } = require('./tunnel-dispatch');
const { createTunnelClient, defaultWebSocketFactory } = require('./tunnel-client');

function createMockSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (/** @type {string} */ s) => Buffer.from(s, 'utf8'),
    decryptString: (/** @type {Buffer} */ b) => b.toString('utf8'),
  };
}

class FakeWebSocket extends EventEmitter {
  /** @param {string} url @param {any} wsOptions */
  constructor(url, wsOptions) {
    super();
    this.url = url;
    this.wsOptions = wsOptions;
    this.readyState = 0;
    /** @type {any[]} */
    this.sent = [];
    this.pingCount = 0;
    this.terminated = false;
  }

  openNow() {
    this.readyState = 1;
    this.emit('open');
  }

  /** @param {string} raw */
  send(raw) {
    this.sent.push(JSON.parse(raw));
  }

  ping() {
    this.pingCount += 1;
  }

  pongFromServer() {
    this.emit('pong');
  }

  terminate() {
    this.terminated = true;
    this.readyState = 3;
  }

  /** @param {any} obj */
  receiveFromServer(obj) {
    this.emit('message', JSON.stringify(obj));
  }

  /** @param {number} code @param {string} reason */
  close(code = 1000, reason = '') {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close', code, Buffer.from(reason, 'utf8'));
  }
}

test('tunnel dispatcher enforces deviceTrust gate, workspace-authority, audit redaction, fs/ports/dev_loop, and shellWork', async () => {
  await withOwnedTempDir('wisle-tunnel-dispatch-', async (tmpDir) => {
    const userDataDir = path.join(tmpDir, 'userdata');
    const workspaceDir = path.join(tmpDir, 'repo');
    const outsideDir = path.join(tmpDir, 'outside');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, 'hello.txt'), 'hello-wisle', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'nope', 'utf8');

    const safeStorage = createMockSafeStorage();
    const authority = createWorkspaceAuthority({ workspace: workspaceDir });
    const deviceTrust = createDeviceTrustManager({
      userDataDir,
      safeStorage,
      workspaceAuthority: authority,
      confirmNative: async () => true,
    });
    deviceTrust.ensureInitialized();

    /** @type {any[]} */
    const audits = [];
    /** @type {any[][]} */
    const taskSnapshots = [];
    const dispatcher = createTunnelDispatcher({
      deviceTrust,
      workspaceAuthority: authority,
      auditLog: (entry) => audits.push(entry),
      onTasksChanged: (tasks) => taskSnapshots.push(tasks),
    });

    try {
      // 1. Read-only allowed with secret redaction in audit logs.
      const readRes = await dispatcher.dispatch({
        rpcId: 'rpc-read-1',
        spaceId: 'sp_1',
        method: 'fs.read',
        params: {
          workspacePath: workspaceDir,
          targetPath: 'hello.txt',
          accessToken: 'super-secret-jwt-value',
        },
      });
      assert.equal(readRes.content, 'hello-wisle');
      assert.ok(audits.some((e) => e.rpcId === 'rpc-read-1' && e.params?.accessToken === '[REDACTED]'));

      // 2. Outside workspace blocked by deviceTrust + workspace-authority.
      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-escape',
          spaceId: 'sp_1',
          method: 'fs.read',
          params: { workspacePath: outsideDir, targetPath: 'secret.txt' },
        }),
        { code: 'DEVICE_TRUST_DENIED' },
      );

      // 3. Run-tier blocked until 30-day standing grant is issued.
      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-write-denied',
          spaceId: 'sp_1',
          botId: 'bot_1',
          method: 'fs.write',
          params: { workspacePath: workspaceDir, targetPath: 'out.txt', content: 'hi' },
        }),
        { code: 'DEVICE_TRUST_DENIED' },
      );

      await deviceTrust.issueStandingGrant({
        allowedTier: 'run',
        spaceId: 'sp_1',
        botId: 'bot_1',
        toolAllowlist: ['fs.write', 'dev_loop_start', 'dev_loop_stop', 'ports.forward', 'ports.list', 'ports.close'],
        pathPrefixes: ['.'],
        ttlMs: 86400_000,
      });

      const writeRes = await dispatcher.dispatch({
        rpcId: 'rpc-write-ok',
        spaceId: 'sp_1',
        botId: 'bot_1',
        method: 'fs.write',
        params: { workspacePath: workspaceDir, targetPath: 'out.txt', content: 'written-by-tunnel' },
      });
      assert.equal(writeRes.ok, true);
      assert.equal(fs.readFileSync(path.join(workspaceDir, 'out.txt'), 'utf8'), 'written-by-tunnel');

      // 3b. Default/UI standing-grant uses botId='space-actor'; inbound rpc.request from Wisle-Cloud carries
      // actorUserId='usr_real_123' without botId and must match 'space-actor', while explicit wrong botId stays blocked.
      await deviceTrust.issueStandingGrant({
        allowedTier: 'run',
        spaceId: 'sp_1',
        botId: 'space-actor',
        toolAllowlist: ['fs.write'],
        pathPrefixes: ['.'],
        ttlMs: 86400_000,
      });
      const defaultGrantRes = await dispatcher.dispatch({
        rpcId: 'rpc-write-space-actor',
        spaceId: 'sp_1',
        actorUserId: 'usr_real_123',
        method: 'fs.write',
        params: { workspacePath: workspaceDir, targetPath: 'space-actor.txt', content: 'via-space-actor' },
      });
      assert.equal(defaultGrantRes.ok, true);
      assert.equal(fs.readFileSync(path.join(workspaceDir, 'space-actor.txt'), 'utf8'), 'via-space-actor');
      assert.ok(audits.some((e) => e.rpcId === 'rpc-write-space-actor' && e.actorUserId === 'usr_real_123'));

      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-write-wrong-bot',
          spaceId: 'sp_1',
          actorUserId: 'usr_real_123',
          botId: 'bot_other',
          method: 'fs.write',
          params: { workspacePath: workspaceDir, targetPath: 'blocked.txt', content: 'nope' },
        }),
        { code: 'DEVICE_TRUST_DENIED' },
      );

      // 4. Dev loop updates shellWork dynamically.
      const loopStart = await dispatcher.dispatch({
        rpcId: 'rpc-loop-start',
        spaceId: 'sp_1',
        botId: 'bot_1',
        method: 'dev_loop_start',
        params: {
          workspacePath: workspaceDir,
          loopId: 'loop-1',
          command: process.execPath,
          args: ['-e', 'setInterval(() => {}, 1000)'],
        },
      });
      assert.equal(loopStart.status, 'running');
      assert.ok(dispatcher.activeShellWork().some((t) => t.kind === 'cloud-dev-loop' && t.id === 'loop-1'));

      // Query status without workspacePath/cwd inside same space succeeds.
      const loopStatusById = await dispatcher.dispatch({
        rpcId: 'rpc-loop-status-id',
        spaceId: 'sp_1',
        method: 'dev_loop_status',
        params: { loopId: 'loop-1' },
      });
      assert.equal(loopStatusById.loopId, 'loop-1');
      assert.equal(loopStatusById.status, 'running');

      const loopStatusList = await dispatcher.dispatch({
        rpcId: 'rpc-loop-status-list',
        spaceId: 'sp_1',
        method: 'dev_loop_status',
        params: {},
      });
      assert.deepEqual(loopStatusList.loops.map((l) => l.loopId), ['loop-1']);

      // Explicit unauthorized workspacePath on dev_loop_status stays blocked.
      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-loop-status-outside',
          spaceId: 'sp_1',
          method: 'dev_loop_status',
          params: { workspacePath: outsideDir, loopId: 'loop-1' },
        }),
        { code: 'DEVICE_TRUST_DENIED' },
      );

      // Cross-space isolation: sp_2 and spaceless callers cannot inspect, list, or stop sp_1 dev loops.
      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-loop-status-cross',
          spaceId: 'sp_2',
          method: 'dev_loop_status',
          params: { loopId: 'loop-1' },
        }),
        { code: 'DEV_LOOP_FORBIDDEN' },
      );
      const crossSpaceList = await dispatcher.dispatch({
        rpcId: 'rpc-loop-list-cross',
        spaceId: 'sp_2',
        method: 'dev_loop_status',
        params: {},
      });
      assert.deepEqual(crossSpaceList.loops, []);

      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-loop-status-nospace',
          method: 'dev_loop_status',
          params: { loopId: 'loop-1' },
        }),
        { code: 'DEV_LOOP_FORBIDDEN' },
      );
      const noSpaceList = await dispatcher.dispatch({
        rpcId: 'rpc-loop-list-nospace',
        method: 'dev_loop_status',
        params: {},
      });
      assert.deepEqual(noSpaceList.loops, []);

      await deviceTrust.issueStandingGrant({
        allowedTier: 'run',
        spaceId: 'sp_2',
        botId: 'bot_1',
        toolAllowlist: ['dev_loop_stop'],
        pathPrefixes: ['.'],
        ttlMs: 86400_000,
      });
      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-loop-stop-cross',
          spaceId: 'sp_2',
          botId: 'bot_1',
          method: 'dev_loop_stop',
          params: { loopId: 'loop-1' },
        }),
        { code: 'DEV_LOOP_FORBIDDEN' },
      );
      assert.ok(dispatcher.activeShellWork().some((t) => t.id === 'loop-1'));

      // Stop inside sp_1 works without requiring workspacePath/cwd.
      const loopStop = await dispatcher.dispatch({
        rpcId: 'rpc-loop-stop',
        spaceId: 'sp_1',
        botId: 'bot_1',
        method: 'dev_loop_stop',
        params: { loopId: 'loop-1' },
      });
      assert.equal(loopStop.stopped, true);
      assert.equal(dispatcher.activeShellWork().length, 0);

      // 5. Port forward over 127.0.0.1 loopback works cleanly and closes on dispose.
      const echoServer = net.createServer((sock) => sock.pipe(sock));
      await new Promise((resolve) => echoServer.listen(0, '127.0.0.1', resolve));
      const echoAddr = /** @type {net.AddressInfo} */ (echoServer.address());
      try {
        const fwd = await dispatcher.dispatch({
          rpcId: 'rpc-port-fwd',
          spaceId: 'sp_1',
          botId: 'bot_1',
          method: 'ports.forward',
          params: { workspacePath: workspaceDir, targetPort: echoAddr.port },
        });
        assert.equal(fwd.listenHost, '127.0.0.1');
        const list = await dispatcher.dispatch({ rpcId: 'rpc-port-list', spaceId: 'sp_1', method: 'ports.list', params: {} });
        assert.equal(list.forwards.length, 1);
        await dispatcher.dispatch({ rpcId: 'rpc-port-close', spaceId: 'sp_1', botId: 'bot_1', method: 'ports.close', params: { forwardId: fwd.forwardId } });
      } finally {
        await new Promise((resolve) => echoServer.close(resolve));
      }
      assert.ok(taskSnapshots.length >= 2);
    } finally {
      await dispatcher.dispose();
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});

test('tunnel client reconnects with backoff and persists terminal tombstone and update-required stopped states', async () => {
  await withOwnedTempDir('wisle-tunnel-client-', async (tmpDir) => {
    const safeStorage = createMockSafeStorage();
    const deviceStore = createCloudDeviceStore({ userDataDir: tmpDir, safeStorage });
    const deviceTrust = createDeviceTrustManager({
      userDataDir: tmpDir,
      safeStorage,
      workspaceAuthority: createWorkspaceAuthority({ workspace: tmpDir }),
    });
    deviceTrust.ensureInitialized();
    const paired = deviceStore.savePairing({
      serverOrigin: 'https://cloud.wisle.example',
      spaceId: 'sp_1',
      userId: 'user_1',
      deviceId: 'dev_1',
      deviceSecret: 'dev-secret-1',
    });
    assert.equal(paired.state, DEVICE_STATES.ACTIVE);

    /** @type {FakeWebSocket[]} */
    const sockets = [];
    const dispatcher = {
      dispatch: async (/** @type {any} */ req) => ({ echo: req.method }),
      activeShellWork: () => [{ kind: 'cloud-dev-loop', id: 'l1' }],
      dispose: async () => undefined,
    };
    const client = createTunnelClient({
      dispatcher,
      deviceStore,
      deviceTrust,
      baseReconnectMs: 20,
      maxReconnectMs: 40,
      randomFn: () => 0,
      webSocketFactory: (url, wsOpts) => {
        const ws = new FakeWebSocket(url, wsOpts);
        sockets.push(ws);
        return ws;
      },
    });

    try {
      await client.connect({
        serverOrigin: 'https://cloud.wisle.example',
        spaceId: 'sp_1',
        deviceId: 'dev_1',
        deviceSecret: 'dev-secret-1',
        clientVersion: '1.2.3',
      });
      assert.equal(sockets.length, 1);
      assert.equal(sockets[0].url, 'wss://cloud.wisle.example/api/v1/devices/tunnel');
      sockets[0].openNow();
      assert.equal(sockets[0].sent[0].type, 'device.hello');
      sockets[0].receiveFromServer({ type: 'device.hello_ack' });
      assert.equal(client.getState().connected, true);

      // Ping returns pong matching Wisle-Cloud TunnelFrameSchema (integer activeJobs + tsMs + seq).
      sockets[0].receiveFromServer({ type: 'device.ping', seq: 7, tsMs: 42 });
      assert.deepEqual(sockets[0].sent[1], {
        type: 'device.pong',
        seq: 7,
        tsMs: 42,
        activeJobs: 1,
      });

      // RPC request replies with rpc.response.
      sockets[0].receiveFromServer({ type: 'rpc.request', rpcId: 'r1', method: 'fs.read' });
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(sockets[0].sent[2], { type: 'rpc.response', rpcId: 'r1', ok: true, result: { echo: 'fs.read' } });

      // Transient network drop triggers reconnect.
      sockets[0].close(1006, 'network-drop');
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(sockets.length, 2);

      // 4009 version gate transitions device to stopped(update-required) and stops reconnecting.
      sockets[1].receiveFromServer({ type: 'device.hello_error', code: 'DEVICE_VERSION_TOO_OLD', minClientVersion: '2.0.0' });
      sockets[1].close(4009, '2.0.0');
      const stoppedState = deviceStore.getDeviceState({
        serverOrigin: 'https://cloud.wisle.example',
        spaceId: 'sp_1',
        currentUserId: 'user_1',
        clientVersion: '1.2.3',
      });
      assert.equal(stoppedState.state, DEVICE_STATES.STOPPED);
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(sockets.length, 2);

      // 4003 second-factor revocation writes tombstone without reconnect.
      await client.connect({
        serverOrigin: 'https://cloud.wisle.example',
        spaceId: 'sp_1',
        deviceId: 'dev_1',
        deviceSecret: 'dev-secret-1',
        clientVersion: '2.1.0',
      });
      assert.equal(sockets.length, 3);
      sockets[2].close(4003, 'second-factor revoked');
      const tomb = deviceStore.getDeviceState({
        serverOrigin: 'https://cloud.wisle.example',
        spaceId: 'sp_1',
        currentUserId: 'user_1',
        clientVersion: '2.1.0',
      });
      assert.equal(tomb.state, DEVICE_STATES.TOMBSTONE);
      assert.equal(tomb.reason, 'second-factor');
    } finally {
      await client.stop();
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});

test('createTunnelDispatcher generates a safe snap_* snapshotId when handoff_capture omits it', async () => {
  await withOwnedTempDir('wisle-dispatcher-snapid-', async (dir) => {
    const repoDir = path.join(dir, 'repo');
    const userDataDir = path.join(dir, 'user-data');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(userDataDir, { recursive: true });

    const authority = createWorkspaceAuthority({ workspace: repoDir });
    const fakeSafeStorage = createMockSafeStorage();
    const deviceTrust = createDeviceTrustManager({
      userDataDir,
      safeStorage: fakeSafeStorage,
      workspaceAuthority: authority,
      confirmNative: async () => true,
    });
    deviceTrust.trustWorkspace(repoDir);
    await deviceTrust.issueStandingGrant({
      allowedTier: 'run',
      spaceId: 'sp_1',
      botId: 'space-actor',
      toolAllowlist: ['handoff_capture'],
      pathPrefixes: ['.'],
      ttlMs: 60_000,
    });

    const capturedArgs = [];
    const dispatcher = createTunnelDispatcher({
      deviceTrust,
      workspaceAuthority: authority,
      handoffApi: {
        captureSnapshot: async (opts) => {
          capturedArgs.push(opts);
          return {
            snapshotId: opts.snapshotId,
            refName: `refs/wisle/handoff/${opts.snapshotId}`,
            packBuffer: Buffer.from('PACK-DATA'),
          };
        },
      },
    });

    try {
      const res = await dispatcher.dispatch({
        rpcId: 'rpc-handoff-auto-id',
        spaceId: 'sp_1',
        method: 'handoff_capture',
        params: { repoPath: repoDir },
      });
      assert.match(res.snapshotId, /^snap_[a-f0-9]{12}$/);
      assert.equal(capturedArgs.length, 1);
      assert.equal(capturedArgs[0].snapshotId, res.snapshotId);
      assert.equal(res.packBase64, Buffer.from('PACK-DATA').toString('base64'));
    } finally {
      await dispatcher.dispose();
    }
  });
});

test('tunnel client backs off on 4008 SESSION_REPLACED, enforces hello_ack/liveness watchdogs, two-strike 4001/4004, and forceReconnect', async () => {
  await withOwnedTempDir('wisle-tunnel-resilience-', async (tmpDir) => {
    const safeStorage = createMockSafeStorage();
    const deviceStore = createCloudDeviceStore({ userDataDir: tmpDir, safeStorage });
    const deviceTrust = createDeviceTrustManager({
      userDataDir: tmpDir,
      safeStorage,
      workspaceAuthority: createWorkspaceAuthority({ workspace: tmpDir }),
    });
    deviceTrust.ensureInitialized();
    deviceStore.savePairing({
      serverOrigin: 'https://cloud.wisle.example',
      spaceId: 'sp_1',
      userId: 'user_1',
      deviceId: 'dev_1',
      deviceSecret: 'dev-secret-1',
    });

    /** @type {FakeWebSocket[]} */
    const sockets = [];
    /** @type {any[]} */
    const stateSnapshots = [];
    const dispatcher = {
      dispatch: async () => ({ ok: true }),
      activeShellWork: () => [],
      dispose: async () => undefined,
    };
    const client = createTunnelClient({
      dispatcher,
      deviceStore,
      deviceTrust,
      baseReconnectMs: 15,
      sessionReplacedBaseReconnectMs: 20,
      maxReconnectMs: 60,
      helloAckTimeoutMs: 35,
      livenessIdleMs: 40,
      pongTimeoutMs: 30,
      randomFn: () => 0.5,
      onStateChanged: (snap) => stateSnapshots.push(snap),
      webSocketFactory: (url, wsOpts) => {
        const ws = new FakeWebSocket(url, wsOpts);
        sockets.push(ws);
        return ws;
      },
    });

    try {
      await client.connect({
        serverOrigin: 'https://cloud.wisle.example',
        spaceId: 'sp_1',
        deviceId: 'dev_1',
        deviceSecret: 'dev-secret-1',
        clientVersion: '1.2.3',
      });
      assert.equal(sockets.length, 1);
      assert.equal(sockets[0].wsOptions.handshakeTimeout, 10_000);
      assert.equal(client.getState().tunnelState, 'connecting');
      assert.equal(client.getState().tunnelConnected, false);

      sockets[0].openNow();
      sockets[0].receiveFromServer({ type: 'device.hello_ack' });
      assert.equal(client.getState().tunnelState, 'connected');
      assert.equal(client.getState().tunnelConnected, true);
      assert.equal(client.getState().tunnelError, '');
      assert.equal(client.getState().tunnelReconnectAttempt, 0);

      // 1) 4008 SESSION_REPLACED must NOT become terminal; it enters reconnecting backoff and recovers.
      sockets[0].close(4008, 'session replaced');
      assert.equal(client.getState().tunnelState, 'reconnecting');
      assert.equal(client.getState().tunnelError, 'session-replaced');
      assert.equal(client.getState().tunnelReconnectAttempt, 1);
      assert.equal(client.getState().terminalState, null);
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(sockets.length, 2, '4008 SESSION_REPLACED must auto-reconnect after backoff');
      sockets[1].openNow();
      sockets[1].receiveFromServer({ type: 'device.hello_ack' });
      assert.equal(client.getState().tunnelState, 'connected');
      assert.equal(client.getState().tunnelReconnectAttempt, 0);

      // 2) Liveness watchdog sends ping after idle threshold; pong keeps socket alive; missing pong terminates & reconnects.
      await new Promise((r) => setTimeout(r, 55));
      assert.ok(sockets[1].pingCount >= 1, 'liveness watchdog should send WS ping after idle threshold');
      sockets[1].pongFromServer();
      assert.equal(sockets[1].terminated, false);
      assert.equal(client.getState().tunnelState, 'connected');

      // Now let pong time out -> socket terminated and reconnect scheduled.
      await new Promise((r) => setTimeout(r, 110));
      assert.equal(sockets[1].terminated, true, 'missed pong must terminate half-open socket');
      assert.ok(sockets.length >= 3, 'liveness pong timeout must trigger reconnect');
      const liveSock = sockets[sockets.length - 1];

      // 3) device.hello_ack handshake timeout terminates stalled handshake and reconnects.
      liveSock.openNow();
      // Do NOT send hello_ack; wait for helloAckTimeoutMs (35ms) + backoff (15-20ms).
      await new Promise((r) => setTimeout(r, 85));
      assert.equal(liveSock.terminated, true, 'stalled device.hello handshake must terminate');
      assert.ok(sockets.length >= 4, 'hello_ack timeout must schedule reconnect');

      // 4) forceReconnect immediately replaces in-flight socket and resets backoff attempt.
      const beforeForceCount = sockets.length;
      const inFlight = sockets[sockets.length - 1];
      const forced = client.forceReconnect();
      assert.equal(forced, true);
      assert.equal(inFlight.terminated, true);
      assert.equal(sockets.length, beforeForceCount + 1);
      assert.equal(client.getState().tunnelReconnectAttempt, 0);

      const postForceSock = sockets[sockets.length - 1];
      postForceSock.openNow();
      postForceSock.receiveFromServer({ type: 'device.hello_ack' });
      assert.equal(client.getState().tunnelState, 'connected');

      // 5) Single raw 4001 close (no hello_error) retries once without persisting broken state;
      //    recovering on retry resets the strike counter.
      postForceSock.close(4001, 'transient gateway hiccup');
      assert.equal(client.getState().tunnelState, 'reconnecting');
      assert.equal(
        deviceStore.getDeviceState({ serverOrigin: 'https://cloud.wisle.example', spaceId: 'sp_1', currentUserId: 'user_1' }).state,
        DEVICE_STATES.ACTIVE,
        'single raw 4001 must not immediately persist broken state',
      );
      await new Promise((r) => setTimeout(r, 40));
      const retry4001Sock = sockets[sockets.length - 1];
      assert.notEqual(retry4001Sock, postForceSock);
      retry4001Sock.openNow();
      retry4001Sock.receiveFromServer({ type: 'device.hello_ack' });
      assert.equal(client.getState().tunnelState, 'connected');

      // 6) Two consecutive raw 4004 closes DO persist orphaned terminal state and block forceReconnect.
      retry4001Sock.close(4004, 'device not found #1');
      assert.equal(
        deviceStore.getDeviceState({ serverOrigin: 'https://cloud.wisle.example', spaceId: 'sp_1', currentUserId: 'user_1' }).state,
        DEVICE_STATES.ACTIVE,
      );
      await new Promise((r) => setTimeout(r, 40));
      const second4004Sock = sockets[sockets.length - 1];
      second4004Sock.close(4004, 'device not found #2');
      assert.equal(
        deviceStore.getDeviceState({ serverOrigin: 'https://cloud.wisle.example', spaceId: 'sp_1', currentUserId: 'user_1' }).state,
        DEVICE_STATES.ORPHANED,
      );
      assert.equal(client.getState().tunnelState, 'disconnected');
      assert.equal(client.forceReconnect(), false, 'forceReconnect must not bypass persisted terminal state');
      assert.ok(stateSnapshots.some((s) => s.tunnelState === 'reconnecting' && s.tunnelReconnectAttempt >= 1));
    } finally {
      await client.stop();
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});

test('defaultWebSocketFactory sets handshakeTimeout and enables TCP keepalive on connected socket', async () => {
  const http = require('node:http');
  const crypto = require('node:crypto');
  /** @type {Set<import('node:stream').Duplex>} */
  const serverSockets = new Set();
  const server = http.createServer((_req, res) => {
    res.writeHead(426);
    res.end();
  });
  server.on('upgrade', (req, socket) => {
    serverSockets.add(socket);
    const key = String(req.headers['sec-websocket-key'] || '');
    const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.on('error', () => { if (!socket.destroyed) socket.destroy(); });
    socket.once('close', () => serverSockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = /** @type {net.AddressInfo} */ (server.address());

  /** @type {Array<[boolean, number | undefined]>} */
  const keepAliveCalls = [];
  const origSetKeepAlive = net.Socket.prototype.setKeepAlive;
  net.Socket.prototype.setKeepAlive = function patchedSetKeepAlive(enable, initialDelay) {
    keepAliveCalls.push([Boolean(enable), initialDelay]);
    return origSetKeepAlive.call(this, enable, initialDelay);
  };
  const ws = defaultWebSocketFactory(`ws://127.0.0.1:${addr.port}/api/v1/devices/tunnel`, {
    headers: { 'X-Wisle-Device-Id': 'dev_ka' },
  });

  // Also verify handshakeTimeout aborts stalled upgrade handshakes.
  /** @type {Set<net.Socket>} */
  const silentSockets = new Set();
  const silentServer = net.createServer((sock) => {
    silentSockets.add(sock);
    sock.on('error', () => { if (!sock.destroyed) sock.destroy(); });
    sock.once('close', () => silentSockets.delete(sock));
  });
  await new Promise((resolve) => silentServer.listen(0, '127.0.0.1', resolve));
  const silentAddr = /** @type {net.AddressInfo} */ (silentServer.address());

  try {
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    assert.ok(keepAliveCalls.some(([enable, delay]) => enable === true && delay === 15_000));

    const stalledWs = defaultWebSocketFactory(`ws://127.0.0.1:${silentAddr.port}/api/v1/devices/tunnel`, {
      headers: { 'X-Wisle-Device-Id': 'dev_timeout' },
      handshakeTimeout: 60,
    });
    const timeoutErr = await new Promise((resolve) => {
      stalledWs.once('error', resolve);
      stalledWs.once('open', () => resolve(null));
    });
    stalledWs.terminate();
    assert.ok(timeoutErr instanceof Error, 'stalled handshake should fail with handshakeTimeout error');
  } finally {
    net.Socket.prototype.setKeepAlive = origSetKeepAlive;
    ws.terminate();
    for (const s of serverSockets) {
      if (!s.destroyed) s.destroy();
    }
    for (const s of silentSockets) {
      if (!s.destroyed) s.destroy();
    }
    await new Promise((resolve) => {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(resolve);
    });
    await new Promise((resolve) => silentServer.close(resolve));
  }
});

test('tunnel dispatcher enforces deviceTrust pathPrefixes on packPath/packOutPath and blocks directory deletion and symlink escape', async () => {
  await withOwnedTempDir('wisle-tunnel-handoff-scope-', async (tmpDir) => {
    const userDataDir = path.join(tmpDir, 'userdata');
    const repoDir = path.join(tmpDir, 'repo');
    const outsideDir = path.join(tmpDir, 'outside');
    const handoffDir = path.join(repoDir, 'handoff');
    const innocentDir = path.join(repoDir, 'innocent');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(handoffDir, { recursive: true });
    fs.mkdirSync(innocentDir, { recursive: true });
    fs.writeFileSync(path.join(innocentDir, 'important.txt'), 'do-not-delete\n', 'utf8');

    const git = (/** @type {string[]} */ args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', windowsHide: true }).trim();
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'test@wisle.local']);
    git(['config', 'user.name', 'Wisle Test']);
    git(['config', 'core.autocrlf', 'false']);
    fs.writeFileSync(path.join(repoDir, 'README.md'), 'hello\n', 'utf8');
    git(['add', 'README.md']);
    git(['commit', '-m', 'init']);

    const outsideCanary = path.join(outsideDir, 'canary.txt');
    const canaryBytes = Buffer.from('OUTSIDE_SECRET_PAYLOAD\n', 'utf8');
    fs.writeFileSync(outsideCanary, canaryBytes);
    const outsideSha256 = crypto.createHash('sha256').update(canaryBytes).digest('hex');

    const authority = createWorkspaceAuthority({ workspace: repoDir });
    const deviceTrust = createDeviceTrustManager({
      userDataDir,
      safeStorage: createMockSafeStorage(),
      workspaceAuthority: authority,
      confirmNative: async () => true,
    });
    deviceTrust.ensureInitialized();
    await deviceTrust.issueStandingGrant({
      allowedTier: 'run',
      spaceId: 'space-1',
      botId: 'bot-1',
      logicalRepoKey: 'repo-1',
      toolAllowlist: ['handoff_capture', 'handoff_restore', 'worktree_restore', 'handoff_release'],
      pathPrefixes: ['handoff'],
      ttlMs: 86400_000,
    });

    const dispatcher = createTunnelDispatcher({
      deviceTrust,
      workspaceAuthority: authority,
    });

    try {
      // 1) Standing grant scoped to pathPrefixes: ['handoff'] must block handoff_release targeting innocentDir
      //    even when caller supplies a decoy relativePath: 'handoff'.
      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-delete-1',
          method: 'handoff_release',
          spaceId: 'space-1',
          botId: 'bot-1',
          params: {
            repoPath: repoDir,
            logicalRepoKey: 'repo-1',
            relativePath: 'handoff',
            snapshotId: 'snap-verify-1',
            packPath: innocentDir,
          },
        }),
        (err) => err.code === 'DEVICE_TRUST_DENIED' || err.code === 'WORKSPACE_UNAUTHORIZED',
      );
      assert.equal(fs.existsSync(innocentDir), true);
      assert.equal(fs.readFileSync(path.join(innocentDir, 'important.txt'), 'utf8'), 'do-not-delete\n');

      // 1b) handoff_capture packOutPath outside granted pathPrefixes must be denied by deviceTrust.
      const outsidePrefixPack = path.join(innocentDir, 'escape.pack');
      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-capture-outside-prefix',
          method: 'handoff_capture',
          spaceId: 'space-1',
          botId: 'bot-1',
          params: {
            repoPath: repoDir,
            logicalRepoKey: 'repo-1',
            relativePath: 'handoff',
            snapshotId: 'snap-outside-prefix',
            packOutPath: outsidePrefixPack,
          },
        }),
        { code: 'DEVICE_TRUST_DENIED' },
      );
      assert.equal(fs.existsSync(outsidePrefixPack), false);

      // 1c) worktree_restore packPath outside granted pathPrefixes must be denied by deviceTrust.
      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-worktree-restore-outside-prefix',
          method: 'worktree_restore',
          spaceId: 'space-1',
          botId: 'bot-1',
          params: {
            targetWorktreePath: repoDir,
            logicalRepoKey: 'repo-1',
            relativePath: 'handoff',
            requireUntouched: false,
            packPath: path.join(innocentDir, 'important.txt'),
            snapshotCommitSha: '0'.repeat(40),
          },
        }),
        { code: 'DEVICE_TRUST_DENIED' },
      );

      // 2) Leaf symlink inside handoff pointing to outsideCanary must be rejected before reading/hashing.
      const symlinkPack = path.join(handoffDir, 'symlink.pack');
      let symlinkCreated = false;
      try {
        fs.symlinkSync(outsideCanary, symlinkPack);
        symlinkCreated = true;
      } catch (error) {
        if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
      }
      if (symlinkCreated) {
        await assert.rejects(
          () => dispatcher.dispatch({
            rpcId: 'rpc-symlink-2',
            method: 'handoff_restore',
            spaceId: 'space-1',
            botId: 'bot-1',
            params: {
              targetWorktreePath: repoDir,
              logicalRepoKey: 'repo-1',
              relativePath: 'handoff',
              requireUntouched: false,
              packPath: symlinkPack,
              expectedBundleSha256: outsideSha256,
              snapshotCommitSha: '0'.repeat(40),
            },
          }),
          (err) => err.code === 'WORKSPACE_UNAUTHORIZED',
        );
      }

      // 3) Valid packfile inside granted pathPrefix ('handoff/') succeeds end-to-end.
      const allowedPack = path.join(handoffDir, 'valid.pack');
      const captured = await dispatcher.dispatch({
        rpcId: 'rpc-capture-ok',
        method: 'handoff_capture',
        spaceId: 'space-1',
        botId: 'bot-1',
        params: {
          repoPath: repoDir,
          logicalRepoKey: 'repo-1',
          relativePath: 'handoff',
          snapshotId: 'snap-valid-1',
          packOutPath: allowedPack,
        },
      });
      assert.equal(captured.snapshotId, 'snap-valid-1');
      assert.equal(fs.existsSync(allowedPack), true);

      const released = await dispatcher.dispatch({
        rpcId: 'rpc-release-ok',
        method: 'handoff_release',
        spaceId: 'space-1',
        botId: 'bot-1',
        params: {
          repoPath: repoDir,
          logicalRepoKey: 'repo-1',
          relativePath: 'handoff',
          snapshotId: 'snap-valid-1',
          packPath: allowedPack,
        },
      });
      assert.equal(released.released, true);
      assert.equal(fs.existsSync(allowedPack), false);

      // 4) Valid packfile inside dedicated Wisle handoff staging dir also succeeds under pathPrefixes: ['handoff'].
      const stagingDir = getHandoffPackStagingDir();
      let stagingSubdir = '';
      for (let attempt = 0; attempt < 3; attempt += 1) {
        fs.mkdirSync(stagingDir, { recursive: true });
        try {
          stagingSubdir = fs.mkdtempSync(path.join(stagingDir, 'tunnel-stage-'));
          break;
        } catch (error) {
          if (error?.code !== 'ENOENT' || attempt === 2) throw error;
        }
      }
      const stagedPack = path.join(stagingSubdir, 'staged.pack');
      try {
        const stagedCap = await dispatcher.dispatch({
          rpcId: 'rpc-capture-staged',
          method: 'handoff_capture',
          spaceId: 'space-1',
          botId: 'bot-1',
          params: {
            repoPath: repoDir,
            logicalRepoKey: 'repo-1',
            relativePath: 'handoff',
            snapshotId: 'snap-staged-tunnel',
            packOutPath: stagedPack,
          },
        });
        assert.equal(stagedCap.snapshotId, 'snap-staged-tunnel');
        assert.equal(fs.existsSync(stagedPack), true);

        const stagedRel = await dispatcher.dispatch({
          rpcId: 'rpc-release-staged',
          method: 'handoff_release',
          spaceId: 'space-1',
          botId: 'bot-1',
          params: {
            repoPath: repoDir,
            logicalRepoKey: 'repo-1',
            relativePath: 'handoff',
            snapshotId: 'snap-staged-tunnel',
            packPath: stagedPack,
          },
        });
        assert.equal(stagedRel.released, true);
        assert.equal(fs.existsSync(stagedPack), false);
      } finally {
        fs.rmSync(stagingSubdir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        try {
          fs.rmdirSync(stagingDir);
        } catch {
          /* Best-effort empty-dir cleanup: ignore ENOENT/ENOTEMPTY/EBUSY when concurrent tests share stagingDir. */
        }
      }
    } finally {
      await dispatcher.dispose();
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});
