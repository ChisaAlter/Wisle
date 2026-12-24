'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { withOwnedTempDir } = require('../../shared/fs-safe');
const { killProcessTree } = require('../../shared/process-tree');
const { startDesktopInstallControl, stopDesktopInstallControl } = require('../desktop-install-control');
const { getActiveGitTunnelOrigins, startGitTunnelServer } = require('../dshd-git-tunnel');
const { isBlockedControlUrl } = require('../guest-network-policy');
const { createWorkspaceAuthority } = require('../workspace-authority');
const { createCloudDeviceStore, DEVICE_STATES } = require('./device-store');
const { createDeviceTrustManager } = require('./device-trust');
const { getHandoffPackStagingDir } = require('./handoff-git');
const { createTunnelDispatcher } = require('./tunnel-dispatch');
const { createTunnelClient, createTunnelPool, defaultWebSocketFactory } = require('./tunnel-client');
const { createCloudShareExclusionsStore } = require('./cloud-share-exclusions');
const { TUNNEL_FRAME_TYPES } = require('./tunnel-protocol');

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
    this.bufferedAmount = 0;
    this.pingCount = 0;
    this.terminated = false;
  }

  openNow() {
    this.readyState = 1;
    this.emit('open');
  }

  /** @param {string} raw @param {(err?: Error) => void} [cb] */
  send(raw, cb) {
    this.sent.push(JSON.parse(raw));
    if (typeof cb === 'function') cb();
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
        toolAllowlist: ['fs.write', 'dev_loop_stop', 'ports.forward', 'ports.list', 'ports.close'],
        pathPrefixes: ['.'],
        ttlMs: 86400_000,
      });
      await deviceTrust.issueStandingGrant({
        allowedTier: 'run',
        spaceId: 'sp_1',
        botId: 'bot_1',
        toolAllowlist: ['dev_loop_start'],
        pathPrefixes: ['.'],
        commandPrefixes: [process.execPath],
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
          args: ['-e', 'setInterval(function() {}, 1000)'],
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

test('tunnel dispatcher distinguishes observe warnings from off-mode skipped trust audit while preserving invariants', async () => {
  await withOwnedTempDir('wisle-tunnel-trust-modes-', async (tmpDir) => {
    const userDataDir = path.join(tmpDir, 'userdata');
    const workspaceDir = path.join(tmpDir, 'repo');
    const outsideDir = path.join(tmpDir, 'outside');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'nope', 'utf8');

    const authority = createWorkspaceAuthority({ workspace: workspaceDir });
    const deviceTrust = createDeviceTrustManager({
      userDataDir,
      safeStorage: createMockSafeStorage(),
      workspaceAuthority: authority,
      confirmNative: async () => true,
    });
    deviceTrust.ensureInitialized();
    /** @type {any[]} */
    const audits = [];
    const dispatcher = createTunnelDispatcher({
      deviceTrust,
      workspaceAuthority: authority,
      auditLog: (entry) => audits.push(entry),
    });

    try {
      await deviceTrust.setMode('observe');

      // 1) Observe + ungranted run: executes, records warning fields, and emits observe_warning audit.
      const warnRes = await dispatcher.dispatch({
        rpcId: 'rpc-observe-warn',
        spaceId: 'sp_1',
        botId: 'bot_1',
        method: 'fs.write',
        params: { workspacePath: workspaceDir, targetPath: 'observe-warn.txt', content: 'one' },
      });
      assert.equal(warnRes.ok, true);
      const warnAllowed = audits.find((e) => e.event === 'tunnel.rpc.allowed' && e.rpcId === 'rpc-observe-warn');
      assert.ok(warnAllowed);
      assert.equal(warnAllowed.mode, 'observe');
      assert.equal(warnAllowed.tier, 'run');
      assert.equal(warnAllowed.decision, 'allow-observed');
      assert.equal(warnAllowed.auditWarning, true);
      assert.equal(warnAllowed.wouldDeny, true);
      const warnEvent = audits.find((e) => e.event === 'tunnel.rpc.observe_warning' && e.rpcId === 'rpc-observe-warn');
      assert.ok(warnEvent, 'ungranted run in observe must emit tunnel.rpc.observe_warning');
      assert.equal(warnEvent.tier, 'run');
      assert.equal(warnEvent.mode, 'observe');
      assert.equal(warnEvent.decision, 'allow-observed');
      assert.equal(warnEvent.wouldDeny, true);
      assert.equal(warnEvent.reason, 'ungranted-run-in-observe');

      // 2) Issue a matching standing grant: observe run is allowed with auditWarning=false and no warning event.
      const { grant } = await deviceTrust.issueStandingGrant({
        allowedTier: 'run',
        spaceId: 'sp_1',
        botId: 'bot_1',
        toolAllowlist: ['fs.write'],
        pathPrefixes: ['.'],
        ttlMs: 3600_000,
      });
      audits.length = 0;
      const grantedRes = await dispatcher.dispatch({
        rpcId: 'rpc-observe-granted',
        spaceId: 'sp_1',
        botId: 'bot_1',
        method: 'fs.write',
        params: { workspacePath: workspaceDir, targetPath: 'observe-granted.txt', content: 'two' },
      });
      assert.equal(grantedRes.ok, true);
      const grantedAllowed = audits.find((e) => e.event === 'tunnel.rpc.allowed' && e.rpcId === 'rpc-observe-granted');
      assert.ok(grantedAllowed);
      assert.equal(grantedAllowed.mode, 'observe');
      assert.equal(grantedAllowed.auditWarning, false);
      assert.equal(grantedAllowed.wouldDeny, false);
      assert.equal(grantedAllowed.grantId, grant.grantId);
      assert.equal(audits.some((e) => e.event === 'tunnel.rpc.observe_warning' && e.rpcId === 'rpc-observe-granted'), false);

      // 3) Workspace boundary and computer-use still reject under observe.
      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-observe-outside',
          spaceId: 'sp_1',
          method: 'fs.read',
          params: { workspacePath: outsideDir, targetPath: 'secret.txt' },
        }),
        (err) => err.code === 'DEVICE_TRUST_DENIED' || err.code === 'WORKSPACE_UNAUTHORIZED',
      );
      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-observe-cu',
          spaceId: 'sp_1',
          botId: 'bot_1',
          method: 'screen.capture',
          params: {},
        }),
        { code: 'DEVICE_TRUST_DENIED' },
      );

      // 4) Off mode: run/read execute without grant evaluation and without trust-validation audit entries.
      await deviceTrust.setMode('off');
      audits.length = 0;
      const offWrite = await dispatcher.dispatch({
        rpcId: 'rpc-off-write',
        spaceId: 'sp_1',
        botId: 'bot_1',
        method: 'fs.delete',
        params: { workspacePath: workspaceDir, targetPath: 'observe-warn.txt' },
      });
      assert.equal(offWrite.ok, true);
      const offRead = await dispatcher.dispatch({
        rpcId: 'rpc-off-read',
        spaceId: 'sp_1',
        method: 'fs.read',
        params: { workspacePath: workspaceDir, targetPath: 'observe-granted.txt' },
      });
      assert.equal(offRead.content, 'two');
      assert.equal(audits.some((e) => e.rpcId === 'rpc-off-write' || e.rpcId === 'rpc-off-read'), false,
        'off mode must skip tunnel.rpc.allowed and observe_warning trust audit entries');

      // Handler failures in off mode still retain tunnel.rpc.error for debugging, without trust audit.
      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-off-read-error',
          spaceId: 'sp_1',
          method: 'fs.read',
          params: { workspacePath: workspaceDir, targetPath: 'missing-file.txt' },
        }),
      );
      const offErrors = audits.filter((e) => e.rpcId === 'rpc-off-read-error');
      assert.equal(offErrors.length, 1);
      assert.equal(offErrors[0].event, 'tunnel.rpc.error');
      assert.equal(audits.some((e) => e.event === 'tunnel.rpc.allowed' && e.rpcId === 'rpc-off-read-error'), false);

      // Off still enforces workspace boundaries and computer-use confirmation.
      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-off-outside',
          spaceId: 'sp_1',
          method: 'fs.read',
          params: { workspacePath: outsideDir, targetPath: 'secret.txt' },
        }),
        (err) => err.code === 'DEVICE_TRUST_DENIED' || err.code === 'WORKSPACE_UNAUTHORIZED',
      );
      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-off-cu',
          spaceId: 'sp_1',
          botId: 'bot_1',
          method: 'screen.capture',
          params: {},
        }),
        { code: 'DEVICE_TRUST_DENIED' },
      );

      // Tampered seal fails closed to enforce even when previously in off mode.
      audits.length = 0;
      fs.writeFileSync(deviceTrust.sealFilePath, '{"tampered":true}', 'utf8');
      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-tampered-write',
          spaceId: 'sp_1',
          botId: 'bot_1',
          method: 'fs.write',
          params: { workspacePath: workspaceDir, targetPath: 'tampered.txt', content: 'nope' },
        }),
        { code: 'DEVICE_TRUST_DENIED' },
      );
      const deniedEvent = audits.find((e) => e.event === 'tunnel.rpc.denied' && e.rpcId === 'rpc-tampered-write');
      assert.ok(deniedEvent);
      assert.equal(deniedEvent.mode, 'enforce');
      assert.match(String(deniedEvent.reason), /^trust-tampered:/);
      assert.equal(audits.some((e) => e.event === 'tunnel.rpc.allowed' && e.rpcId === 'rpc-tampered-write'), false);
    } finally {
      await dispatcher.dispose();
    }
  });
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

      /**
       * Poll a condition instead of relying on tight fixed sleeps that flake on loaded Windows runners.
       * @param {() => boolean} predicate
       * @param {number} [timeoutMs]
       */
      const waitUntil = async (predicate, timeoutMs = 2000) => {
        const deadline = Date.now() + timeoutMs;
        while (!predicate() && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 10));
        }
      };

      // 1) 4008 SESSION_REPLACED must NOT become terminal; it enters reconnecting backoff and recovers.
      sockets[0].close(4008, 'session replaced');
      assert.equal(client.getState().tunnelState, 'reconnecting');
      assert.equal(client.getState().tunnelError, 'session-replaced');
      assert.equal(client.getState().tunnelReconnectAttempt, 1);
      assert.equal(client.getState().terminalState, null);
      await waitUntil(() => sockets.length >= 2);
      assert.equal(sockets.length, 2, '4008 SESSION_REPLACED must auto-reconnect after backoff');
      sockets[1].openNow();
      sockets[1].receiveFromServer({ type: 'device.hello_ack' });
      assert.equal(client.getState().tunnelState, 'connected');
      assert.equal(client.getState().tunnelReconnectAttempt, 0);

      // 2) Liveness watchdog sends ping after idle threshold; pong keeps socket alive; missing pong terminates & reconnects.
      await waitUntil(() => sockets[1].pingCount >= 1);
      assert.ok(sockets[1].pingCount >= 1, 'liveness watchdog should send WS ping after idle threshold');
      sockets[1].pongFromServer();
      assert.equal(sockets[1].terminated, false);
      assert.equal(client.getState().tunnelState, 'connected');

      // Now let pong time out -> socket terminated and reconnect scheduled.
      await waitUntil(() => sockets[1].terminated && sockets.length >= 3);
      assert.equal(sockets[1].terminated, true, 'missed pong must terminate half-open socket');
      assert.ok(sockets.length >= 3, 'liveness pong timeout must trigger reconnect');
      const liveSock = sockets[sockets.length - 1];

      // 3) device.hello_ack handshake timeout terminates stalled handshake and reconnects.
      liveSock.openNow();
      // Do NOT send hello_ack; wait for helloAckTimeoutMs (35ms) + backoff (15-20ms).
      await waitUntil(() => liveSock.terminated && sockets.length >= 4);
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
      await waitUntil(() => sockets[sockets.length - 1] !== postForceSock);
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
      await waitUntil(() => sockets[sockets.length - 1] !== retry4001Sock);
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

test('tunnel dispatcher blocks alternate shells, command wrappers, Windows shell paths, and desktop control-plane ports', async () => {
  await withOwnedTempDir('wisle-tunnel-harden-', async (tmpDir) => {
    const userDataDir = path.join(tmpDir, 'userdata');
    const workspaceDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });

    const authority = createWorkspaceAuthority({ workspace: workspaceDir });
    const deviceTrust = createDeviceTrustManager({
      userDataDir,
      safeStorage: createMockSafeStorage(),
      workspaceAuthority: authority,
      confirmNative: async () => true,
    });
    deviceTrust.ensureInitialized();

    const blockedShellCommands = [
      { command: '/bin/dash', args: ['-c', 'printf INERT_DASH_OK'] },
      { command: 'dash', args: ['-c', 'printf INERT_DASH_OK'] },
      { command: '/usr/bin/env', args: ['sh', '-c', 'printf INERT_ENV_OK'] },
      { command: 'C:\\Program Files\\Git\\bin\\bash.exe', args: ['-c', 'echo nope'] },
      { command: 'C:\\Windows\\System32\\wscript.exe', args: ['script.vbs'] },
      { command: 'git-bash.exe', args: ['-c', 'echo nope'] },
      { command: 'nohup', args: ['sh', '-c', 'echo nope'] },
    ];

    await deviceTrust.issueStandingGrant({
      allowedTier: 'run',
      spaceId: 'sp_verify',
      botId: 'bot_verify',
      toolAllowlist: ['subprocess.exec', 'dev_loop_start'],
      pathPrefixes: ['.'],
      commandPrefixes: [
        process.execPath,
        ...blockedShellCommands.map((entry) => entry.command),
      ],
      ttlMs: 86400_000,
    });
    await deviceTrust.issueStandingGrant({
      allowedTier: 'run',
      spaceId: 'sp_verify',
      botId: 'bot_verify',
      toolAllowlist: ['ports.forward', 'ports.close'],
      pathPrefixes: ['.'],
      ttlMs: 86400_000,
    });

    const extraBlockedPorts = new Set();
    const dispatcher = createTunnelDispatcher({
      deviceTrust,
      workspaceAuthority: authority,
      blockedControlOrigins: () => getActiveGitTunnelOrigins(),
      isBlockedTargetPort: (port) => extraBlockedPorts.has(port),
    });

    const installControl = startDesktopInstallControl();
    const gitTunnel = await startGitTunnelServer({ git: {} });
    const echoServer = net.createServer((sock) => sock.pipe(sock));
    await new Promise((resolve) => echoServer.listen(0, '127.0.0.1', resolve));

    try {
      // 1. Alternate shells, wrappers, and Windows shell paths are rejected by both subprocess.exec and dev_loop_start.
      for (const method of ['subprocess.exec', 'dev_loop_start']) {
        for (const [idx, entry] of blockedShellCommands.entries()) {
          await assert.rejects(
            () => dispatcher.dispatch({
              rpcId: `rpc-block-${method}-${idx}`,
              spaceId: 'sp_verify',
              botId: 'bot_verify',
              method,
              params: { workspacePath: workspaceDir, command: entry.command, args: entry.args },
            }),
            { code: 'VALIDATION_ERROR' },
            `${method} must reject ${entry.command}`,
          );
        }
      }

      // Safe workspace command still succeeds.
      const okExec = await dispatcher.dispatch({
        rpcId: 'rpc-safe-node',
        spaceId: 'sp_verify',
        botId: 'bot_verify',
        method: 'subprocess.exec',
        params: { workspacePath: workspaceDir, command: process.execPath, args: ['-e', 'process.stdout.write("SAFE_OK")'] },
      });
      assert.equal(okExec.exitCode, 0);
      assert.equal(okExec.stdout, 'SAFE_OK');

      // 2. Active desktop-install-control port is blocked by ports.forward.
      const { url: controlUrl } = await installControl.ready;
      const controlPort = Number(new URL(controlUrl).port);
      assert.equal(isBlockedControlUrl(new URL(controlUrl)), true);
      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-control-port-fwd',
          spaceId: 'sp_verify',
          botId: 'bot_verify',
          method: 'ports.forward',
          params: { workspacePath: workspaceDir, targetPort: controlPort },
        }),
        { code: 'VALIDATION_ERROR' },
      );

      // 3. Active dshd-git-tunnel port passed via blockedControlOrigins is also blocked.
      const gitTunnelPort = Number(new URL(gitTunnel.url).port);
      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-git-tunnel-port-fwd',
          spaceId: 'sp_verify',
          botId: 'bot_verify',
          method: 'ports.forward',
          params: { workspacePath: workspaceDir, targetPort: gitTunnelPort },
        }),
        { code: 'VALIDATION_ERROR' },
      );

      // 4. Custom isBlockedTargetPort callback rejects matched ports.
      const echoPort = /** @type {net.AddressInfo} */ (echoServer.address()).port;
      extraBlockedPorts.add(echoPort);
      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-hook-blocked-port',
          spaceId: 'sp_verify',
          botId: 'bot_verify',
          method: 'ports.forward',
          params: { workspacePath: workspaceDir, targetPort: echoPort },
        }),
        { code: 'VALIDATION_ERROR' },
      );

      // 5. Normal workspace dev-server port still forwards cleanly once unblocked.
      extraBlockedPorts.delete(echoPort);
      const fwd = await dispatcher.dispatch({
        rpcId: 'rpc-normal-port-fwd',
        spaceId: 'sp_verify',
        botId: 'bot_verify',
        method: 'ports.forward',
        params: { workspacePath: workspaceDir, targetPort: echoPort },
      });
      assert.equal(fwd.listenHost, '127.0.0.1');
      assert.equal(fwd.targetPort, echoPort);
      await dispatcher.dispatch({
        rpcId: 'rpc-normal-port-close',
        spaceId: 'sp_verify',
        botId: 'bot_verify',
        method: 'ports.close',
        params: { forwardId: fwd.forwardId },
      });
    } finally {
      stopDesktopInstallControl();
      await gitTunnel.close();
      await new Promise((resolve) => echoServer.close(resolve));
      await dispatcher.dispose();
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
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

test('createTunnelPool isolates concurrent Spaces, drops stale-generation RPC replies, and enforces capacity & backpressure', async () => {
  await withOwnedTempDir('wisle-tunnel-pool-', async (dir) => {
    const deviceStore = createCloudDeviceStore({ userDataDir: dir, safeStorage: createMockSafeStorage() });
    const authority = createWorkspaceAuthority({ workspace: dir });
    const deviceTrust = createDeviceTrustManager({
      userDataDir: dir,
      safeStorage: createMockSafeStorage(),
      workspaceAuthority: authority,
      confirmNative: async () => true,
    });
    /** @type {FakeWebSocket[]} */
    const sockets = [];
    /** @type {(() => void)[]} */
    const pendingReleases = [];

    const pool = createTunnelPool({
      deviceStore,
      deviceTrust,
      maxPartitions: 2,
      maxInFlightRpcs: 1,
      dispatcher: {
        dispatch: async (frame) => {
          if (frame.method === 'slow.op') {
            await new Promise((resolve) => { pendingReleases.push(resolve); });
            return { finished: frame.rpcId, spaceId: frame.spaceId };
          }
          return { spaceId: frame.spaceId, method: frame.method };
        },
        activeShellWork: () => [],
        dispose: async () => {},
      },
      baseReconnectMs: 20,
      maxReconnectMs: 40,
      randomFn: () => 0,
      webSocketFactory: (url, opts) => {
        const ws = new FakeWebSocket(url, opts);
        sockets.push(ws);
        return ws;
      },
    });

    try {
      const partA = await pool.connectPartition({
        serverOrigin: 'https://cloud.wisle.example',
        subject: 'u_1',
        spaceId: 'sp_alpha',
        deviceId: 'dev_1',
        deviceSecret: 'sec-a',
      });
      const partB = await pool.connectPartition({
        serverOrigin: 'https://cloud.wisle.example',
        subject: 'u_1',
        spaceId: 'sp_beta',
        deviceId: 'dev_1',
        deviceSecret: 'sec-b',
      });
      assert.notEqual(partA.partitionKey, partB.partitionKey);
      assert.equal(sockets.length, 2);

      // Enforces maxPartitions capacity cap cleanly
      await assert.rejects(
        () => pool.connectPartition({
          serverOrigin: 'https://cloud.wisle.example',
          subject: 'u_1',
          spaceId: 'sp_gamma',
          deviceId: 'dev_1',
          deviceSecret: 'sec-c',
        }),
        { code: 'TUNNEL_POOL_CAPACITY_EXCEEDED' },
      );

      sockets[0].openNow();
      sockets[0].receiveFromServer({ type: 'device.hello_ack' });
      sockets[1].openNow();
      sockets[1].receiveFromServer({ type: 'device.hello_ack' });
      assert.equal(pool.listPartitions().length, 2);
      assert.equal(pool.getState().partitions.filter((p) => p.connected).length, 2);

      // Per-partition backpressure: 2nd concurrent RPC on sp_alpha fails fast without starving sp_beta
      sockets[0].receiveFromServer({ type: 'rpc.request', rpcId: 'rpc-slow-1', spaceId: 'sp_alpha', method: 'slow.op' });
      await new Promise((resolve) => setImmediate(resolve));
      sockets[0].receiveFromServer({ type: 'rpc.request', rpcId: 'rpc-burst-2', spaceId: 'sp_alpha', method: 'fast.op' });
      await new Promise((resolve) => setImmediate(resolve));
      const backpressureReply = sockets[0].sent.find((f) => f.type === 'rpc.response' && f.rpcId === 'rpc-burst-2');
      assert.equal(backpressureReply?.ok, false);
      assert.equal(backpressureReply?.error?.code, 'TUNNEL_BACKPRESSURE');

      // Sibling partition sp_beta stays completely unstarved and responds immediately!
      sockets[1].receiveFromServer({ type: 'rpc.request', rpcId: 'rpc-beta-1', spaceId: 'sp_beta', method: 'fast.op' });
      await new Promise((resolve) => setImmediate(resolve));
      const betaReply = sockets[1].sent.find((f) => f.type === 'rpc.response' && f.rpcId === 'rpc-beta-1');
      assert.equal(betaReply?.ok, true);
      assert.equal(betaReply?.result?.spaceId, 'sp_beta');

      // Drop socket #0 and reconnect socket #2 before slow RPC settles: late response MUST NOT leak onto socket #2
      sockets[0].close(1006, 'drop');
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(sockets.length, 3);
      sockets[2].openNow();
      sockets[2].receiveFromServer({ type: 'device.hello_ack' });
      const sentBeforeLateResolve = sockets[2].sent.length;
      while (pendingReleases.length > 0) pendingReleases.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(sockets[2].sent.length, sentBeforeLateResolve, 'Stale socket response must not cross reconnect generation');

      // Disconnecting sp_alpha leaves sp_beta connected
      await pool.disconnectPartition(partA.partitionKey);
      assert.equal(pool.getPartitionState(partB.partitionKey)?.connected, true);
    } finally {
      await pool.stop();
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});

test('tunnel client blocks pre-handshake, cross-space, and cross-device RPCs and isolates pool eviction, escaping, and shared dispatcher', async () => {
  await withOwnedTempDir('wisle-tunnel-sec-pool-', async (dir) => {
    const deviceStore = createCloudDeviceStore({ userDataDir: dir, safeStorage: createMockSafeStorage() });
    const authority = createWorkspaceAuthority({ workspace: dir });
    const deviceTrust = createDeviceTrustManager({
      userDataDir: dir,
      safeStorage: createMockSafeStorage(),
      workspaceAuthority: authority,
      confirmNative: async () => true,
    });
    const { computeTargetPartitionKey } = require('./tunnel-pool');
    assert.notEqual(
      computeTargetPartitionKey({ serverOrigin: 'https://cloud.wisle.example', subject: 'u', spaceId: 'a|b', deviceId: 'c' }),
      computeTargetPartitionKey({ serverOrigin: 'https://cloud.wisle.example', subject: 'u', spaceId: 'a', deviceId: 'b|c' }),
    );

    /** @type {FakeWebSocket[]} */
    const sockets = [];
    /** @type {any[]} */
    const dispatched = [];
    let disposeCalls = 0;
    const pool = createTunnelPool({
      deviceStore,
      deviceTrust,
      maxPartitions: 2,
      dispatcher: {
        dispatch: async (frame) => {
          dispatched.push(frame);
          return { ok: true, spaceId: frame.spaceId, deviceId: frame.deviceId };
        },
        activeShellWork: () => [
          { id: 't1', spaceId: 'sp_1', partitionKey: computeTargetPartitionKey({ serverOrigin: 'https://cloud.wisle.example', subject: 'u1', spaceId: 'sp_1', deviceId: 'dev_1' }) },
          { id: 't2', spaceId: 'sp_1', partitionKey: computeTargetPartitionKey({ serverOrigin: 'https://cloud.wisle.example', subject: 'u2', spaceId: 'sp_1', deviceId: 'dev_2' }) },
        ],
        dispose: async () => { disposeCalls += 1; },
      },
      webSocketFactory: (url, opts) => {
        const ws = new FakeWebSocket(url, opts);
        sockets.push(ws);
        return ws;
      },
    });

    try {
      const p1 = await pool.connectPartition({
        serverOrigin: 'https://cloud.wisle.example', subject: 'u1', spaceId: 'sp_1', deviceId: 'dev_1', deviceSecret: 'sec1',
      });
      sockets[0].openNow();

      // 1) Pre-hello_ack RPC is rejected with TUNNEL_NOT_READY
      sockets[0].receiveFromServer({ type: 'rpc.request', rpcId: 'rpc-early', spaceId: 'sp_1', method: 'drive_status' });
      await new Promise((r) => setImmediate(r));
      assert.equal(sockets[0].sent.find((f) => f.rpcId === 'rpc-early')?.error?.code, 'TUNNEL_NOT_READY');
      assert.equal(dispatched.length, 0);

      sockets[0].receiveFromServer({ type: 'device.hello_ack' });

      // 2) Cross-space & cross-device RPCs are rejected before dispatch
      sockets[0].receiveFromServer({ type: 'rpc.request', rpcId: 'rpc-xsp', spaceId: 'sp_other', method: 'drive_status' });
      sockets[0].receiveFromServer({ type: 'rpc.request', rpcId: 'rpc-xdev', spaceId: 'sp_1', deviceId: 'dev_other', method: 'drive_status' });
      await new Promise((r) => setImmediate(r));
      assert.equal(sockets[0].sent.find((f) => f.rpcId === 'rpc-xsp')?.error?.code, 'SPACE_MISMATCH');
      assert.equal(sockets[0].sent.find((f) => f.rpcId === 'rpc-xdev')?.error?.code, 'DEVICE_MISMATCH');
      assert.equal(dispatched.length, 0);

      // 3) device.ping filters activeShellWork by partitionKey (counts 1, not 2 despite same spaceId)
      sockets[0].receiveFromServer({ type: 'device.ping', seq: 7, tsMs: 1234 });
      const pong = sockets[0].sent.find((f) => f.type === 'device.pong' && f.seq === 7);
      assert.equal(pong?.activeJobs, 1);

      // 4) Dead (terminal) partition is evicted when maxPartitions is reached
      const p2 = await pool.connectPartition({
        serverOrigin: 'https://cloud.wisle.example', subject: 'u1', spaceId: 'sp_2', deviceId: 'dev_2', deviceSecret: 'sec2',
      });
      sockets[1].openNow();
      sockets[1].receiveFromServer({ type: 'device.hello_error', code: 'DEVICE_REVOKED', message: 'revoked' });
      assert.equal(pool.getPartitionState(p2.partitionKey)?.terminalState, DEVICE_STATES.TOMBSTONE);

      const p3 = await pool.connectPartition({
        serverOrigin: 'https://cloud.wisle.example', subject: 'u1', spaceId: 'sp_3', deviceId: 'dev_3', deviceSecret: 'sec3',
      });
      assert.equal(pool.getPartitionState(p2.partitionKey), null);
      assert.ok(pool.getPartitionState(p3.partitionKey));

      // 5) Replacing deviceId for same (origin, subject, spaceId) disconnects old deviceId
      const p1Replaced = await pool.connectPartition({
        serverOrigin: 'https://cloud.wisle.example', subject: 'u1', spaceId: 'sp_1', deviceId: 'dev_1_new', deviceSecret: 'sec1b',
      });
      assert.equal(pool.getPartitionState(p1.partitionKey), null);
      assert.ok(pool.getPartitionState(p1Replaced.partitionKey));

      // 6) disconnectPartition({ keepDispatcher: false }) keeps shared dispatcher alive while sibling exists
      await pool.disconnectPartition(p1Replaced.partitionKey, { keepDispatcher: false });
      assert.equal(disposeCalls, 0);
      await pool.disconnectPartition(p3.partitionKey, { keepDispatcher: false });
      assert.equal(disposeCalls, 1);
    } finally {
      await pool.stop();
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});

test('tunnel dispatcher passes partition deviceId to trust evaluation and isolates portForwards across spaces/partitions', async () => {
  await withOwnedTempDir('wisle-dispatch-iso-', async (dir) => {
    /** @type {any[]} */
    const seenTrustReqs = [];
    const dispatcher = createTunnelDispatcher({
      deviceTrust: {
        evaluateInboundAction: async (req) => {
          seenTrustReqs.push(req);
          return { allowed: true, tier: 'read-only', mode: 'enforce', decision: 'allow' };
        },
      },
      workspaceAuthority: createWorkspaceAuthority({ workspace: dir }),
      getDeviceId: () => 'active-dev-fallback',
    });

    const echoServer = net.createServer((sock) => sock.end());
    await new Promise((resolve) => echoServer.listen(0, '127.0.0.1', resolve));
    const echoPort = /** @type {net.AddressInfo} */ (echoServer.address()).port;

    try {
      const fwd = await dispatcher.dispatch({
        rpcId: 'rpc-fwd-1',
        spaceId: 'sp_a',
        deviceId: 'dev_partition_a',
        partitionKey: 'part-a',
        method: 'ports.forward',
        params: { targetPort: echoPort },
      });
      assert.equal(seenTrustReqs[0].deviceId, 'dev_partition_a');

      // Other space or other partition cannot see or close sp_a's port forward
      const otherList = await dispatcher.dispatch({
        rpcId: 'rpc-list-b',
        spaceId: 'sp_b',
        partitionKey: 'part-b',
        method: 'ports.list',
        params: {},
      });
      assert.equal(otherList.forwards.length, 0);

      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-close-xpart',
          spaceId: 'sp_a',
          partitionKey: 'part-other',
          method: 'ports.close',
          params: { forwardId: fwd.forwardId },
        }),
        { code: 'PORT_FORWARD_FORBIDDEN' },
      );

      // Owning partition can close it cleanly
      const closed = await dispatcher.dispatch({
        rpcId: 'rpc-close-ok',
        spaceId: 'sp_a',
        partitionKey: 'part-a',
        method: 'ports.close',
        params: { forwardId: fwd.forwardId },
      });
      assert.equal(closed.ok, true);
    } finally {
      await dispatcher.dispose();
      await new Promise((resolve) => echoServer.close(resolve));
    }
  });
});

test('tunnel dispatcher enforces space and partition ownership on subprocess.kill', async () => {
  await withOwnedTempDir('wisle-dispatch-subproc-iso-', async (dir) => {
    /** @type {number[]} */
    const killCalls = [];
    /** @type {((pid: number) => void) | null} */
    let resolveSpawnedPid = null;
    const nextSpawnedPid = () => new Promise((resolve) => {
      resolveSpawnedPid = resolve;
    });

    const dispatcher = createTunnelDispatcher({
      deviceTrust: {
        evaluateInboundAction: async () => ({ allowed: true, tier: 'run', mode: 'enforce', decision: 'allow' }),
      },
      workspaceAuthority: createWorkspaceAuthority({ workspace: dir }),
      spawnImpl: /** @type {typeof spawn} */ ((...args) => {
        const child = spawn(...args);
        if (typeof child.pid === 'number' && resolveSpawnedPid) {
          const cb = resolveSpawnedPid;
          resolveSpawnedPid = null;
          cb(child.pid);
        }
        return child;
      }),
      killTreeImpl: async (pid, opts) => {
        killCalls.push(pid);
        return killProcessTree(pid, opts);
      },
    });

    try {
      // Start an inert subprocess under space-a / part-a
      const pidPromise = nextSpawnedPid();
      const execPromise = dispatcher.dispatch({
        rpcId: 'rpc-exec-space-a',
        spaceId: 'space-a',
        partitionKey: 'part-a',
        method: 'subprocess.exec',
        params: { workspacePath: dir, command: process.execPath, args: ['-e', 'setTimeout(() => {}, 15000)'] },
      });
      const pid = await withTimeout(pidPromise, 5000, 'subprocess spawn');

      // Cross-space kill must reject with SUBPROCESS_FORBIDDEN without calling killTreeImpl
      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-kill-space-b',
          spaceId: 'space-b',
          partitionKey: 'part-b',
          method: 'subprocess.kill',
          params: { pid },
        }),
        { code: 'SUBPROCESS_FORBIDDEN' },
      );

      // Same space with different partitionKey must also reject
      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-kill-other-part',
          spaceId: 'space-a',
          partitionKey: 'part-other',
          method: 'subprocess.kill',
          params: { pid },
        }),
        { code: 'SUBPROCESS_FORBIDDEN' },
      );

      // Same space omitting partitionKey must fail closed
      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-kill-missing-part',
          spaceId: 'space-a',
          method: 'subprocess.kill',
          params: { pid },
        }),
        { code: 'SUBPROCESS_FORBIDDEN' },
      );

      assert.deepEqual(killCalls, []);

      // Owning space + partition can stop it cleanly
      const killed = await dispatcher.dispatch({
        rpcId: 'rpc-kill-owner',
        spaceId: 'space-a',
        partitionKey: 'part-a',
        method: 'subprocess.kill',
        params: { pid },
      });
      assert.equal(killed.ok, true);
      assert.equal(killed.pid, pid);
      assert.deepEqual(killCalls, [pid]);

      const execResult = await withTimeout(execPromise, 5000, 'subprocess exit after owner kill');
      assert.equal(execResult.pid, pid);

      // Legacy callers where both exec and kill omit spaceId and partitionKey continue to match
      const legacyPidPromise = nextSpawnedPid();
      const legacyExecPromise = dispatcher.dispatch({
        rpcId: 'rpc-exec-legacy',
        method: 'subprocess.exec',
        params: { workspacePath: dir, command: process.execPath, args: ['-e', 'setTimeout(() => {}, 15000)'] },
      });
      const legacyPid = await withTimeout(legacyPidPromise, 5000, 'legacy subprocess spawn');

      const legacyKilled = await dispatcher.dispatch({
        rpcId: 'rpc-kill-legacy',
        method: 'subprocess.kill',
        params: { pid: legacyPid },
      });
      assert.equal(legacyKilled.ok, true);
      assert.equal(legacyKilled.pid, legacyPid);
      await withTimeout(legacyExecPromise, 5000, 'legacy subprocess exit');
    } finally {
      await dispatcher.dispose();
    }
  });
});

/**
 * Helper to race a promise against a bounded timeout so hangs fail deterministically.
 * @template T
 * @param {Promise<T>} promise
 * @param {number} timeoutMs
 * @param {string} label
 * @returns {Promise<T>}
 */
async function withTimeout(promise, timeoutMs, label) {
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`)), timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Connect a TCP client to a forwarded port, verify echo round-trip, and return socket + close promise.
 * @param {number} port
 */
async function connectEchoClient(port) {
  const client = net.connect({ host: '127.0.0.1', port });
  const closed = new Promise((resolve) => {
    client.once('close', () => resolve(true));
  });
  client.on('error', () => {});
  await new Promise((resolve, reject) => {
    client.once('connect', () => resolve(undefined));
    client.once('error', reject);
  });
  const echoed = await new Promise((resolve, reject) => {
    const onData = (/** @type {Buffer} */ chunk) => {
      client.off('error', onErr);
      resolve(chunk.toString('utf8'));
    };
    const onErr = (/** @type {Error} */ err) => {
      client.off('data', onData);
      reject(err);
    };
    client.once('data', onData);
    client.once('error', onErr);
    client.write('ping');
  });
  assert.equal(echoed, 'ping');
  return { client, closed };
}

test('ports.close and dispose terminate active TCP port-forward sockets without hanging and handle post-listen server errors', async () => {
  await withOwnedTempDir('wisle-tunnel-port-forward-teardown-', async (tmpDir) => {
    const userDataDir = path.join(tmpDir, 'userdata');
    const workspaceDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });

    const authority = createWorkspaceAuthority({ workspace: workspaceDir });
    const deviceTrust = createDeviceTrustManager({
      userDataDir,
      safeStorage: createMockSafeStorage(),
      workspaceAuthority: authority,
      confirmNative: async () => true,
    });
    deviceTrust.ensureInitialized();
    await deviceTrust.issueStandingGrant({
      allowedTier: 'run',
      spaceId: 'sp_1',
      botId: 'bot_1',
      toolAllowlist: ['ports.forward', 'ports.list', 'ports.close'],
      pathPrefixes: ['.'],
      ttlMs: 86400_000,
    });

    /** @type {any[]} */
    const audits = [];
    /** @type {net.Server[]} */
    const createdServers = [];
    const dispatcher = createTunnelDispatcher({
      deviceTrust,
      workspaceAuthority: authority,
      auditLog: (entry) => audits.push(entry),
      createServerImpl: (...args) => {
        const srv = net.createServer(...args);
        createdServers.push(srv);
        return srv;
      },
    });

    const echoServer = net.createServer((sock) => sock.pipe(sock));
    await new Promise((resolve) => echoServer.listen(0, '127.0.0.1', resolve));
    const echoAddr = /** @type {net.AddressInfo} */ (echoServer.address());

    try {
      // 1. ports.close must resolve promptly even while a TCP client socket stays open.
      const fwd1 = await dispatcher.dispatch({
        rpcId: 'rpc-fwd-1',
        spaceId: 'sp_1',
        botId: 'bot_1',
        method: 'ports.forward',
        params: { workspacePath: workspaceDir, targetPort: echoAddr.port },
      });
      const conn1 = await connectEchoClient(fwd1.listenPort);
      await withTimeout(
        dispatcher.dispatch({
          rpcId: 'rpc-fwd-close-1',
          spaceId: 'sp_1',
          botId: 'bot_1',
          method: 'ports.close',
          params: { forwardId: fwd1.forwardId },
        }),
        500,
        'ports.close with open TCP client',
      );
      await withTimeout(conn1.closed, 500, 'client socket close after ports.close');
      const listAfterClose = await dispatcher.dispatch({
        rpcId: 'rpc-fwd-list-1',
        spaceId: 'sp_1',
        method: 'ports.list',
        params: {},
      });
      assert.equal(listAfterClose.forwards.length, 0);

      // 2. Post-listen net.Server 'error' must be audited, remove the forward entry, and destroy open sockets.
      const fwd2 = await dispatcher.dispatch({
        rpcId: 'rpc-fwd-2',
        spaceId: 'sp_1',
        botId: 'bot_1',
        method: 'ports.forward',
        params: { workspacePath: workspaceDir, targetPort: echoAddr.port },
      });
      const srv2 = createdServers[createdServers.length - 1];
      const conn2 = await connectEchoClient(fwd2.listenPort);
      srv2.emit('error', Object.assign(new Error('simulated listener failure'), { code: 'ECONNRESET' }));
      await withTimeout(conn2.closed, 500, 'client socket close after post-listen server error');
      const listAfterError = await dispatcher.dispatch({
        rpcId: 'rpc-fwd-list-2',
        spaceId: 'sp_1',
        method: 'ports.list',
        params: {},
      });
      assert.equal(listAfterError.forwards.length, 0);
      assert.ok(audits.some((e) => e.event === 'tunnel.port_forward.error' && e.forwardId === fwd2.forwardId && e.code === 'ECONNRESET'));

      // 3. dispose() must resolve promptly while a TCP client socket stays open.
      const fwd3 = await dispatcher.dispatch({
        rpcId: 'rpc-fwd-3',
        spaceId: 'sp_1',
        botId: 'bot_1',
        method: 'ports.forward',
        params: { workspacePath: workspaceDir, targetPort: echoAddr.port },
      });
      const conn3 = await connectEchoClient(fwd3.listenPort);
      await withTimeout(dispatcher.dispose(), 500, 'dispatcher.dispose with open TCP client');
      await withTimeout(conn3.closed, 500, 'client socket close after dispose');
      const listAfterDispose = await dispatcher.dispatch({
        rpcId: 'rpc-fwd-list-3',
        spaceId: 'sp_1',
        method: 'ports.list',
        params: {},
      });
      assert.equal(listAfterDispose.forwards.length, 0);
    } finally {
      await dispatcher.dispose();
      await new Promise((resolve) => echoServer.close(resolve));
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});

test('devLoops evicts stopped, exited, failed, and disposed records within bounded retention and cap', async () => {
  await withOwnedTempDir('wisle-tunnel-devloop-evict-', async (tmpDir) => {
    const userDataDir = path.join(tmpDir, 'userdata');
    const workspaceDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });

    const authority = createWorkspaceAuthority({ workspace: workspaceDir });
    const deviceTrust = createDeviceTrustManager({
      userDataDir,
      safeStorage: createMockSafeStorage(),
      workspaceAuthority: authority,
      confirmNative: async () => true,
    });
    deviceTrust.ensureInitialized();
    await deviceTrust.issueStandingGrant({
      allowedTier: 'run',
      spaceId: 'sp_1',
      botId: 'bot_1',
      toolAllowlist: ['dev_loop_start'],
      pathPrefixes: ['.'],
      commandPrefixes: ['node'],
      ttlMs: 86400_000,
    });
    await deviceTrust.issueStandingGrant({
      allowedTier: 'run',
      spaceId: 'sp_1',
      botId: 'bot_1',
      toolAllowlist: ['dev_loop_stop'],
      pathPrefixes: ['.'],
      ttlMs: 86400_000,
    });

    /** @type {Array<{ pid: number, emitter: EventEmitter, killCalled: boolean }>} */
    const spawned = [];
    let nextPid = 50000;
    const dispatcher = createTunnelDispatcher({
      deviceTrust,
      workspaceAuthority: authority,
      devLoopRetentionMs: 80,
      maxFinishedDevLoops: 2,
      spawnImpl: () => {
        const emitter = new EventEmitter();
        const pid = nextPid;
        nextPid += 1;
        const child = Object.assign(emitter, {
          pid,
          stdout: new EventEmitter(),
          stderr: new EventEmitter(),
        });
        spawned.push({ pid, emitter, killCalled: false });
        return /** @type {any} */ (child);
      },
      killTreeImpl: async (pid) => {
        const item = spawned.find((s) => s.pid === pid);
        if (item) item.killCalled = true;
        return true;
      },
    });

    try {
      // 1. Explicit dev_loop_stop immediately evicts the loop entry.
      await dispatcher.dispatch({
        rpcId: 'rpc-dl-start-1',
        spaceId: 'sp_1',
        botId: 'bot_1',
        method: 'dev_loop_start',
        params: { workspacePath: workspaceDir, loopId: 'loop-stop', command: 'node', args: ['-v'] },
      });
      const stoppedChild = spawned[spawned.length - 1];
      await dispatcher.dispatch({
        rpcId: 'rpc-dl-stop-1',
        spaceId: 'sp_1',
        botId: 'bot_1',
        method: 'dev_loop_stop',
        params: { loopId: 'loop-stop' },
      });
      assert.equal(stoppedChild.killCalled, true);
      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-dl-status-stopped',
          spaceId: 'sp_1',
          method: 'dev_loop_status',
          params: { loopId: 'loop-stop' },
        }),
        { code: 'DEV_LOOP_NOT_FOUND' },
      );
      // Late close event after stop must not re-insert or keep entry.
      stoppedChild.emitter.emit('close', 0);
      const listAfterStop = await dispatcher.dispatch({
        rpcId: 'rpc-dl-list-stopped',
        spaceId: 'sp_1',
        method: 'dev_loop_status',
        params: {},
      });
      assert.deepEqual(listAfterStop.loops, []);

      // 2. Naturally exited / failed loops remain briefly queryable, respect FIFO cap, and evict after TTL.
      for (const loopId of ['loop-a', 'loop-b', 'loop-c']) {
        await dispatcher.dispatch({
          rpcId: `rpc-start-${loopId}`,
          spaceId: 'sp_1',
          botId: 'bot_1',
          method: 'dev_loop_start',
          params: { workspacePath: workspaceDir, loopId, command: 'node', args: ['-v'] },
        });
      }
      const childA = spawned[spawned.length - 3];
      const childB = spawned[spawned.length - 2];
      const childC = spawned[spawned.length - 1];
      childA.emitter.emit('close', 0);
      childB.emitter.emit('error', new Error('spawn failed'));
      childC.emitter.emit('close', 1);

      // With maxFinishedDevLoops = 2, oldest finished ('loop-a') is evicted immediately; 'loop-b' and 'loop-c' remain.
      const listAtCap = await dispatcher.dispatch({
        rpcId: 'rpc-dl-list-cap',
        spaceId: 'sp_1',
        method: 'dev_loop_status',
        params: {},
      });
      assert.deepEqual(listAtCap.loops.map((l) => l.loopId), ['loop-b', 'loop-c']);
      const failedStatus = await dispatcher.dispatch({
        rpcId: 'rpc-dl-status-b',
        spaceId: 'sp_1',
        method: 'dev_loop_status',
        params: { loopId: 'loop-b' },
      });
      assert.equal(failedStatus.status, 'failed');

      // After TTL expires, remaining finished entries are evicted automatically.
      await new Promise((resolve) => setTimeout(resolve, 120));
      const listAfterTtl = await dispatcher.dispatch({
        rpcId: 'rpc-dl-list-ttl',
        spaceId: 'sp_1',
        method: 'dev_loop_status',
        params: {},
      });
      assert.deepEqual(listAfterTtl.loops, []);

      // 3. dispose() clears both running and retained finished loops.
      await dispatcher.dispatch({
        rpcId: 'rpc-dl-start-disp-1',
        spaceId: 'sp_1',
        botId: 'bot_1',
        method: 'dev_loop_start',
        params: { workspacePath: workspaceDir, loopId: 'loop-run', command: 'node', args: ['-v'] },
      });
      await dispatcher.dispatch({
        rpcId: 'rpc-dl-start-disp-2',
        spaceId: 'sp_1',
        botId: 'bot_1',
        method: 'dev_loop_start',
        params: { workspacePath: workspaceDir, loopId: 'loop-done', command: 'node', args: ['-v'] },
      });
      spawned[spawned.length - 1].emitter.emit('close', 0);
      await dispatcher.dispose();
      const listAfterDispose = await dispatcher.dispatch({
        rpcId: 'rpc-dl-list-dispose',
        spaceId: 'sp_1',
        method: 'dev_loop_status',
        params: {},
      });
      assert.deepEqual(listAfterDispose.loops, []);
    } finally {
      await dispatcher.dispose();
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});

test('tunnel dispatcher setAdmissionPaused blocks mutating RPCs with retryable dshd/admission-locked while allowing reads and in-flight settlement', async () => {
  await withOwnedTempDir('wisle-tunnel-admission-', async (tmpDir) => {
    const workspaceDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, 'hello.txt'), 'world', 'utf8');

    const authority = createWorkspaceAuthority({ workspace: workspaceDir });
    const deviceTrust = {
      evaluateInboundAction: async () => ({ allowed: true, tier: 'run', decision: 'standing', grantId: 'g-1' }),
    };
    let finishChild;
    let resolveSpawned;
    const spawnedPromise = new Promise((resolve) => { resolveSpawned = resolve; });
    const spawned = [];
    const dispatcher = createTunnelDispatcher({
      deviceTrust,
      workspaceAuthority: authority,
      spawnImpl: () => {
        const emitter = new (require('node:events').EventEmitter)();
        emitter.pid = 424242;
        emitter.stdout = new (require('node:events').EventEmitter)();
        emitter.stderr = new (require('node:events').EventEmitter)();
        spawned.push(emitter);
        finishChild = () => emitter.emit('close', 0, null);
        resolveSpawned();
        return emitter;
      },
      killTreeImpl: async () => true,
    });

    try {
      const inFlight = dispatcher.dispatch({
        rpcId: 'rpc-inflight',
        spaceId: 'sp_1',
        method: 'subprocess.exec',
        params: { workspacePath: workspaceDir, command: 'node', args: ['-v'] },
      });
      await spawnedPromise;
      assert.equal(dispatcher.activeShellWork().some((t) => t.id === 'rpc-inflight'), true);

      dispatcher.setAdmissionPaused(true);
      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-write-paused',
          spaceId: 'sp_1',
          method: 'fs.write',
          params: { workspacePath: workspaceDir, targetPath: 'blocked.txt', content: 'nope' },
        }),
        (err) => err && err.code === 'dshd/admission-locked' && err.retryable === true,
      );

      const readRes = await dispatcher.dispatch({
        rpcId: 'rpc-read-ok',
        spaceId: 'sp_1',
        method: 'fs.read',
        params: { workspacePath: workspaceDir, targetPath: 'hello.txt' },
      });
      assert.equal(readRes.content, 'world');

      finishChild();
      const execRes = await inFlight;
      assert.equal(execRes.exitCode, 0);
      assert.equal(dispatcher.activeShellWork().some((t) => t.id === 'rpc-inflight'), false);

      dispatcher.setAdmissionPaused(false);
      const writeRes = await dispatcher.dispatch({
        rpcId: 'rpc-write-resumed',
        spaceId: 'sp_1',
        method: 'fs.write',
        params: { workspacePath: workspaceDir, targetPath: 'ok.txt', content: 'resumed' },
      });
      assert.equal(writeRes.ok, true);
    } finally {
      await dispatcher.dispose();
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});

test('tunnel dispatcher re-checks admission pause after async trust authorization before executing mutating handler', async () => {
  await withOwnedTempDir('wisle-tunnel-admission-race-', async (tmpDir) => {
    const workspaceDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(workspaceDir, { recursive: true });
    const auditEvents = [];
    let releaseAuth;
    let authStarted;
    const authStartedPromise = new Promise((resolve) => { authStarted = resolve; });
    const authPromise = new Promise((resolve) => { releaseAuth = resolve; });

    const authority = createWorkspaceAuthority({ workspace: workspaceDir });
    const dispatcher = createTunnelDispatcher({
      deviceTrust: {
        evaluateInboundAction: async () => {
          authStarted();
          await authPromise;
          return { allowed: true, tier: 'write', decision: 'once', grantId: 'g-race' };
        },
      },
      workspaceAuthority: authority,
      auditLog: (entry) => auditEvents.push(entry),
    });

    try {
      const pendingWrite = dispatcher.dispatch({
        rpcId: 'rpc-write-race',
        spaceId: 'sp_1',
        method: 'fs.write',
        params: { workspacePath: workspaceDir, targetPath: 'must-not-exist.txt', content: 'escaped' },
      });
      await authStartedPromise;
      // Maintenance lock activates while evaluateInboundAction is still pending.
      dispatcher.setAdmissionPaused(true);
      releaseAuth();

      await assert.rejects(
        () => pendingWrite,
        (err) => err && err.code === 'dshd/admission-locked' && err.retryable === true,
      );
      assert.equal(fs.existsSync(path.join(workspaceDir, 'must-not-exist.txt')), false);
      assert.equal(dispatcher.activeShellWork().length, 0);
      assert.equal(auditEvents.some((e) => e.event === 'tunnel.rpc.paused' && e.rpcId === 'rpc-write-race'), true);
      assert.equal(auditEvents.some((e) => e.event === 'tunnel.rpc.allowed' && e.rpcId === 'rpc-write-race'), false);
    } finally {
      await dispatcher.dispose();
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});

test('tunnel dispatcher unifies RPC path alias resolution and blocks decoy/empty-fallback parameter confusion', async () => {
  await withOwnedTempDir('wisle-tunnel-param-policy-', async (tmpDir) => {
    const userDataDir = path.join(tmpDir, 'userdata');
    const workspaceDir = path.join(tmpDir, 'workspace');
    const allowedDir = path.join(workspaceDir, 'allowed-dir');
    const secretDir = path.join(workspaceDir, 'secret-dir');
    const secondWorkspaceDir = path.join(tmpDir, 'workspace-2');
    const worktreeRootDir = path.join(tmpDir, 'worktrees');
    const outsideDir = path.join(tmpDir, 'outside');
    for (const dir of [userDataDir, workspaceDir, allowedDir, secretDir, secondWorkspaceDir, worktreeRootDir, outsideDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(path.join(allowedDir, 'keep.txt'), 'allowed', 'utf8');
    fs.writeFileSync(path.join(workspaceDir, 'victim.txt'), 'do-not-delete', 'utf8');
    fs.writeFileSync(path.join(secretDir, 'secret.txt'), 'secret', 'utf8');

    const authority = createWorkspaceAuthority({
      workspace: workspaceDir,
      extraWorkspaces: [secondWorkspaceDir, worktreeRootDir],
    });
    const deviceTrust = createDeviceTrustManager({
      userDataDir,
      safeStorage: createMockSafeStorage(),
      workspaceAuthority: authority,
      confirmNative: async () => true,
    });
    deviceTrust.ensureInitialized();
    await deviceTrust.issueStandingGrant({
      spaceId: 'space-1',
      botId: 'bot-1',
      allowedTier: 'run',
      toolAllowlist: [
        'fs.write',
        'fs.delete',
        'worktree_ensure',
        'worktree_restore',
        'worktree_delete',
        'worktree_archive',
        'handoff_restore',
      ],
      pathPrefixes: ['allowed-dir'],
      ttlMs: 3600_000,
    });

    /** @type {any[]} */
    const confirmPrompts = [];
    let allowConfirm = false;
    /** @type {any[]} */
    const handoffCalls = [];
    const dispatcher = createTunnelDispatcher({
      deviceTrust,
      workspaceAuthority: authority,
      confirmAction: async (prompt) => {
        confirmPrompts.push(prompt);
        return { approved: allowConfirm };
      },
      handoffApi: {
        ensureHandoffWorktree: async (opts) => {
          handoffCalls.push({ op: 'ensure', opts });
          return { worktreePath: path.join(opts.worktreeRoot, opts.worktreeId) };
        },
        restoreToWorktree: async (opts) => {
          handoffCalls.push({ op: 'restore', opts });
          return { restored: true, targetWorktreePath: opts.targetWorktreePath };
        },
        removeHandoffWorktree: async (opts) => {
          handoffCalls.push({ op: 'remove', opts });
          return { removed: true };
        },
      },
    });

    try {
      // 1a) Exact reproducer: fs.write with decoy filePath inside pathPrefixes + out-of-scope path must be rejected.
      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-bypass-1',
          method: 'fs.write',
          spaceId: 'space-1',
          botId: 'bot-1',
          params: {
            workspacePath: workspaceDir,
            filePath: 'allowed-dir/decoy.txt',
            path: 'outside-canary.txt',
            content: 'canary',
          },
        }),
        { code: 'VALIDATION_ERROR' },
      );
      assert.equal(fs.existsSync(path.join(workspaceDir, 'outside-canary.txt')), false);
      assert.equal(confirmPrompts.length, 0);

      // 1b) fs.delete with decoy relativePath + out-of-scope path must be rejected and preserve victim.txt.
      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-bypass-delete',
          method: 'fs.delete',
          spaceId: 'space-1',
          botId: 'bot-1',
          params: {
            workspacePath: workspaceDir,
            relativePath: 'allowed-dir/keep.txt',
            path: 'victim.txt',
          },
        }),
        { code: 'VALIDATION_ERROR' },
      );
      assert.equal(fs.existsSync(path.join(workspaceDir, 'victim.txt')), true);

      // 2a) worktree_restore / handoff_restore with decoy workspacePath + different targetWorktreePath must be rejected.
      for (const method of ['worktree_restore', 'handoff_restore']) {
        await assert.rejects(
          () => dispatcher.dispatch({
            rpcId: `rpc-bypass-${method}`,
            method,
            spaceId: 'space-1',
            botId: 'bot-1',
            params: {
              workspacePath: workspaceDir,
              targetWorktreePath: secondWorkspaceDir,
              relativePath: 'allowed-dir',
              snapshotCommitSha: '0'.repeat(40),
            },
          }),
          { code: 'VALIDATION_ERROR' },
        );
      }

      // 2b) worktree_ensure with decoy workspacePath + different repoPath must be rejected.
      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-bypass-ensure-conflict',
          method: 'worktree_ensure',
          spaceId: 'space-1',
          botId: 'bot-1',
          params: {
            workspacePath: workspaceDir,
            repoPath: secondWorkspaceDir,
            worktreeRoot: worktreeRootDir,
            worktreeId: 'wt-1',
          },
        }),
        { code: 'VALIDATION_ERROR' },
      );

      // 2c) worktree_ensure with unauthorized worktreeRoot must fail in deviceTrust BEFORE confirmAction/handler.
      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-bypass-ensure-root',
          method: 'worktree_ensure',
          spaceId: 'space-1',
          botId: 'bot-1',
          params: {
            repoPath: workspaceDir,
            worktreeRoot: outsideDir,
            worktreeId: 'wt-2',
          },
        }),
        { code: 'DEVICE_TRUST_DENIED' },
      );
      assert.equal(confirmPrompts.length, 0);

      // 2d) worktree_ensure with authorized worktreeRoot outside cwd must NOT auto-match pathPrefixes grant,
      //     and native confirmation prompt must expose both cwd and additionalWorkspaces (worktreeRoot).
      allowConfirm = true;
      const ensured = await dispatcher.dispatch({
        rpcId: 'rpc-ensure-confirm',
        method: 'worktree_ensure',
        spaceId: 'space-1',
        botId: 'bot-1',
        params: {
          repoPath: workspaceDir,
          worktreeRoot: worktreeRootDir,
          worktreeId: 'wt-3',
          relativePath: 'allowed-dir',
        },
      });
      assert.equal(ensured.worktreePath, path.join(worktreeRootDir, 'wt-3'));
      assert.equal(confirmPrompts.length, 1);
      assert.equal(confirmPrompts[0].request.cwd, workspaceDir);
      assert.deepEqual(confirmPrompts[0].request.additionalWorkspaces, [worktreeRootDir]);
      allowConfirm = false;

      // 2e) worktree_delete / worktree_archive validate dual paths (repoPath + worktreePath) and reject decoy workspacePath.
      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-delete-conflict',
          method: 'worktree_delete',
          spaceId: 'space-1',
          botId: 'bot-1',
          params: {
            repoPath: workspaceDir,
            workspacePath: workspaceDir,
            worktreePath: worktreeRootDir,
          },
        }),
        { code: 'VALIDATION_ERROR' },
      );
      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-archive-unauthorized-wt',
          method: 'worktree_archive',
          spaceId: 'space-1',
          botId: 'bot-1',
          params: {
            repoPath: workspaceDir,
            worktreePath: outsideDir,
          },
        }),
        { code: 'DEVICE_TRUST_DENIED' },
      );
      assert.equal(handoffCalls.length, 1);

      // 3) folder_browse and fs.list: subPath validation, traversal block, conflict rejection, and omitted-root root listing.
      for (const method of ['folder_browse', 'fs.list']) {
        const rootsRes = await dispatcher.dispatch({
          rpcId: `rpc-${method}-roots`,
          method,
          spaceId: 'space-1',
          params: {},
        });
        assert.equal(rootsRes.cwd, null);
        assert.ok(rootsRes.entries.length >= 1);

        const subRes = await dispatcher.dispatch({
          rpcId: `rpc-${method}-sub`,
          method,
          spaceId: 'space-1',
          params: { workspacePath: workspaceDir, subPath: 'allowed-dir' },
        });
        assert.ok(subRes.entries.some((e) => e.name === 'keep.txt'));

        await assert.rejects(
          () => dispatcher.dispatch({
            rpcId: `rpc-${method}-escape`,
            method,
            spaceId: 'space-1',
            params: { workspacePath: workspaceDir, subPath: '../outside' },
          }),
          { code: 'DEVICE_TRUST_DENIED' },
        );

        await assert.rejects(
          () => dispatcher.dispatch({
            rpcId: `rpc-${method}-conflict`,
            method,
            spaceId: 'space-1',
            params: { workspacePath: workspaceDir, targetPath: 'allowed-dir', subPath: 'secret-dir' },
          }),
          { code: 'VALIDATION_ERROR' },
        );
      }

      // 4) Empty/whitespace string fallback confusion must be rejected.
      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-empty-target-fallback',
          method: 'fs.write',
          spaceId: 'space-1',
          botId: 'bot-1',
          params: {
            workspacePath: workspaceDir,
            targetPath: '',
            path: 'outside-canary.txt',
            content: 'canary',
          },
        }),
        { code: 'VALIDATION_ERROR' },
      );
      assert.equal(fs.existsSync(path.join(workspaceDir, 'outside-canary.txt')), false);

      await assert.rejects(
        () => dispatcher.dispatch({
          rpcId: 'rpc-blank-workspace-fallback',
          method: 'fs.read',
          spaceId: 'space-1',
          params: {
            workspacePath: '   ',
            cwd: workspaceDir,
            targetPath: 'allowed-dir/keep.txt',
          },
        }),
        { code: 'VALIDATION_ERROR' },
      );

      // 5) Compatibility: single legacy alias (path only / cwd only) and equivalent normalized aliases succeed without false positives.
      const legacyWrite = await dispatcher.dispatch({
        rpcId: 'rpc-legacy-path-only',
        method: 'fs.write',
        spaceId: 'space-1',
        botId: 'bot-1',
        params: {
          cwd: workspaceDir,
          path: 'allowed-dir/legacy-ok.txt',
          content: 'legacy-ok',
        },
      });
      assert.equal(legacyWrite.ok, true);
      assert.equal(fs.readFileSync(path.join(allowedDir, 'legacy-ok.txt'), 'utf8'), 'legacy-ok');

      const equivalentWrite = await dispatcher.dispatch({
        rpcId: 'rpc-equivalent-aliases',
        method: 'fs.write',
        spaceId: 'space-1',
        botId: 'bot-1',
        params: {
          workspacePath: `${workspaceDir}${path.sep}`,
          cwd: workspaceDir,
          targetPath: './allowed-dir/equiv-ok.txt',
          path: 'allowed-dir/equiv-ok.txt',
          content: 'equiv-ok',
        },
      });
      assert.equal(equivalentWrite.ok, true);
      assert.equal(fs.readFileSync(path.join(allowedDir, 'equiv-ok.txt'), 'utf8'), 'equiv-ok');
    } finally {
      await dispatcher.dispose();
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});

test('tunnel-client and tunnel-pool route cloud_share replay, going_offline flush, stream.* frames, and credential.revoked', async () => {
  await withOwnedTempDir('wisle-tunnel-v4frames-', async (tmpDir) => {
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
      spaceId: 'sp_hub',
      userId: 'u_owner',
      deviceId: 'dev_hub',
      deviceSecret: 'sec_hub',
    });
    deviceStore.savePairing({
      serverOrigin: 'https://cloud.wisle.example',
      spaceId: 'sp_team',
      userId: 'u_owner',
      deviceId: 'dev_team',
      deviceSecret: 'sec_team',
    });

    /** @type {Map<string, FakeWebSocket[]>} */
    const socketsByDevice = new Map();
    /** @type {any[]} */
    const streamFrames = [];
    /** @type {any[]} */
    const revokedFrames = [];
    /** @type {any[]} */
    const disconnects = [];

    const pool = createTunnelPool({
      deviceStore,
      deviceTrust,
      dispatcher: {
        dispatch: async () => ({ ok: true }),
        activeShellWork: () => [],
        dispose: async () => undefined,
      },
      webSocketFactory: (url, wsOptions) => {
        const ws = new FakeWebSocket(url, wsOptions);
        const did = String(wsOptions?.headers?.['X-Wisle-Device-Id'] || '');
        if (!socketsByDevice.has(did)) socketsByDevice.set(did, []);
        socketsByDevice.get(did)?.push(ws);
        return ws;
      },
      baseReconnectMs: 15,
      maxReconnectMs: 25,
      randomFn: () => 0.5,
      onStreamFrame: (frame, meta) => streamFrames.push({ frame, meta }),
      onCredentialRevoked: (frame, meta) => revokedFrames.push({ frame, meta }),
      onDisconnected: (meta) => disconnects.push(meta),
    });

    const machineId = 'mch_11111111111111111111111111111111';
    try {
      await pool.connectPartition({
        serverOrigin: 'https://cloud.wisle.example',
        spaceId: 'sp_hub',
        subject: 'u_owner',
        deviceId: 'dev_hub',
        deviceSecret: 'sec_hub',
        clientVersion: '1.0.0',
      });
      await pool.connectPartition({
        serverOrigin: 'https://cloud.wisle.example',
        spaceId: 'sp_team',
        subject: 'u_owner',
        deviceId: 'dev_team',
        deviceSecret: 'sec_team',
        clientVersion: '1.0.0',
      });
      const hubWs1 = socketsByDevice.get('dev_hub')?.[0];
      const teamWs1 = socketsByDevice.get('dev_team')?.[0];
      assert.ok(hubWs1 && teamWs1);
      hubWs1.openNow();
      hubWs1.receiveFromServer({ type: 'device.hello_ack' });
      teamWs1.openNow();
      teamWs1.receiveFromServer({ type: 'device.hello_ack' });

      // Partition-targeted publishCloudShare hits ONLY sp_hub, NOT sp_team.
      const hubFilter = { serverOrigin: 'https://cloud.wisle.example', subject: 'u_owner', spaceId: 'sp_hub' };
      assert.equal(
        pool.publishCloudShare('sp_hub', { enabled: true, machineId, shareCapabilities: ['conversations', 'bots'] }),
        true,
      );
      assert.ok(hubWs1.sent.some((f) => f.type === TUNNEL_FRAME_TYPES.DEVICE_CLOUD_SHARE && f.enabled === true && f.machineId === machineId));
      assert.equal(teamWs1.sent.some((f) => f.type === TUNNEL_FRAME_TYPES.DEVICE_CLOUD_SHARE), false);

      // Inbound stream.open & credential.revoked route cleanly with partition metadata.
      hubWs1.receiveFromServer({ type: TUNNEL_FRAME_TYPES.STREAM_OPEN, streamId: 's1', endpoint: 'session/follow', payload: { args: { sessionId: 'ses_1' } } });
      hubWs1.receiveFromServer({ type: TUNNEL_FRAME_TYPES.CREDENTIAL_REVOKED, refId: 'cred_ref_1', reason: 'rotated' });
      assert.equal(streamFrames.length, 1);
      assert.equal(streamFrames[0].frame.streamId, 's1');
      assert.equal(streamFrames[0].meta.spaceId, 'sp_hub');
      assert.equal(revokedFrames.length, 1);
      assert.equal(revokedFrames[0].frame.refId, 'cred_ref_1');

      // sendGoingOffline flushes device.going_offline { reason: 'sleep' } only on target partition.
      const flushed = await pool.sendGoingOffline(hubFilter, 'sleep', { machineId });
      assert.equal(flushed, true);
      assert.ok(hubWs1.sent.some((f) => f.type === TUNNEL_FRAME_TYPES.DEVICE_GOING_OFFLINE && f.reason === 'sleep' && f.machineId === machineId));
      assert.equal(teamWs1.sent.some((f) => f.type === TUNNEL_FRAME_TYPES.DEVICE_GOING_OFFLINE), false);

      // Reconnecting hub triggers onDisconnected and automatically replays device.cloud_share after hello_ack.
      hubWs1.close(1006, 'network-drop');
      assert.ok(disconnects.some((d) => d.spaceId === 'sp_hub'));
      const deadline = Date.now() + 1500;
      while ((socketsByDevice.get('dev_hub')?.length || 0) < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const hubWs2 = socketsByDevice.get('dev_hub')?.[1];
      assert.ok(hubWs2);
      hubWs2.openNow();
      hubWs2.receiveFromServer({ type: 'device.hello_ack' });
      assert.ok(hubWs2.sent.some((f) => f.type === TUNNEL_FRAME_TYPES.DEVICE_CLOUD_SHARE && f.enabled === true && f.machineId === machineId));
    } finally {
      await pool.stop();
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});

test('tunnel dispatcher enforces Wave 1B triple gate, exclusions, secret-file barrier, paginated fs.list, ranged fs.read, fs.readImage, host.workspaceFiles.*, host.session.*, and host.dshBots.{read,mutate}', async () => {
  await withOwnedTempDir('wisle-tunnel-wave1b-', async (tmpDir) => {
    const userDataDir = path.join(tmpDir, 'userdata');
    const pubDir = path.join(tmpDir, 'pub-repo');
    const privDir = path.join(tmpDir, 'priv-repo');
    const bigDir = path.join(pubDir, 'many-files');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(pubDir, { recursive: true });
    fs.mkdirSync(privDir, { recursive: true });
    fs.mkdirSync(bigDir, { recursive: true });

    // Create secret files & allowed templates & raster image & >1 MiB file & >500 entries directory.
    fs.writeFileSync(path.join(pubDir, '.env'), 'SECRET_KEY=topsecret\n', 'utf8');
    fs.writeFileSync(path.join(pubDir, '.ENV.local'), 'LOCAL_SECRET=1\n', 'utf8');
    fs.writeFileSync(path.join(pubDir, '.env.example'), 'PUBLIC_TEMPLATE=1\n', 'utf8');
    fs.mkdirSync(path.join(pubDir, '.kube'), { recursive: true });
    fs.writeFileSync(path.join(pubDir, '.kube', 'config'), 'kubeconfig-secret\n', 'utf8');
    fs.writeFileSync(path.join(pubDir, 'readme.txt'), 'hello-pub', 'utf8');
    fs.writeFileSync(path.join(privDir, 'notes.txt'), 'private-notes', 'utf8');

    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
    fs.writeFileSync(path.join(pubDir, 'logo.png'), pngBytes);
    fs.writeFileSync(path.join(pubDir, 'fake.png'), 'not-a-real-png', 'utf8');
    const largeBuf = Buffer.alloc((1024 * 1024) + 128, 'A');
    Buffer.from('TAIL_MARKER_1234').copy(largeBuf, 1024 * 1024);
    fs.writeFileSync(path.join(pubDir, 'large.bin'), largeBuf);
    for (let i = 0; i < 530; i += 1) {
      fs.writeFileSync(path.join(bigDir, `f_${String(i).padStart(4, '0')}.txt`), 'x', 'utf8');
    }

    const exclusionsStore = createCloudShareExclusionsStore({ userDataDir });
    exclusionsStore.setWorkspaceExcluded({ workspaceId: 'ws_priv', path: privDir, excluded: true });
    exclusionsStore.setBotExcluded('bot_priv', true);
    exclusionsStore.setSessionExcluded('s_excluded_root', true);

    const authority = createWorkspaceAuthority({ workspace: pubDir, extraWorkspaces: [privDir] });
    const deviceTrust = createDeviceTrustManager({
      userDataDir,
      safeStorage: createMockSafeStorage(),
      workspaceAuthority: authority,
      confirmNative: async () => false,
    });
    deviceTrust.ensureInitialized();

    const machineId = 'mch_22222222222222222222222222222222';
    let cloudShareEnabled = true;
    /** @type {Array<{ url: string, body: any }>} */
    const harnessCalls = [];
    let promptCalls = 0;
    /** @type {typeof fetch} */
    const fakeHarnessFetch = /** @type {any} */ (async (/** @type {string | URL} */ rawUrl, /** @type {any} */ init = {}) => {
      const url = String(rawUrl);
      const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : {};
      harnessCalls.push({ url, body });
      const okRpc = (/** @type {any} */ value) => new Response(JSON.stringify({
        type: 'server-response', rpcId: body.rpcId, result: { ok: true, value },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });

      if (url.endsWith('/api/session/page') || url.endsWith('/api/session/history')) {
        return okRpc({ records: [{ id: 'rec_1', role: 'user', text: 'hi' }], nextCursor: null });
      }
      if (url.endsWith('/api/session/create')) {
        return okRpc({ sessionId: 's_created_1', permissionPreset: body.payload?.args?.permissionPreset || body.payload?.permissionPreset });
      }
      if (url.endsWith('/api/session/prompt')) {
        promptCalls += 1;
        return okRpc({ turnId: `turn_${promptCalls}`, receivedPreset: body.payload?.args?.permissionPreset || body.payload?.permissionPreset });
      }
      if (url.endsWith('/api/session/cancel')) {
        return okRpc({ cancelled: true });
      }
      if (url.endsWith('/dsh-bots/rpc')) {
        if (body.method === 'bots.list') {
          return new Response(JSON.stringify({
            ok: true,
            result: { bots: [{ id: 'bot_pub', name: 'Pub' }, { id: 'bot_priv', name: 'Priv' }] },
          }), { status: 200 });
        }
        if (body.method === 'bots.groups.list') {
          return new Response(JSON.stringify({
            ok: true,
            result: {
              groups: [
                { id: 'grp_clean', memberBotIds: ['bot_pub'] },
                { id: 'grp_mixed', memberBotIds: ['bot_pub', 'bot_priv'] },
              ],
            },
          }), { status: 200 });
        }
        if (body.method === 'bots.groups.read') {
          return new Response(JSON.stringify({
            ok: true,
            result: { id: body.params?.groupId, memberBotIds: ['bot_pub', 'bot_priv'], messages: ['secret'] },
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, result: { echoedMethod: body.method, params: body.params } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    });

    /** @type {Record<string, Record<string, any>>} */
    const sessions = {
      s_pub: { sessionId: 's_pub', workspaceId: 'ws_pub', cwd: pubDir },
      s_excluded_root: { sessionId: 's_excluded_root', workspaceId: 'ws_pub', cwd: pubDir },
      s_excluded_child: { sessionId: 's_excluded_child', parentSessionId: 's_excluded_root', workspaceId: 'ws_pub', cwd: pubDir },
      s_excluded_grandchild: { sessionId: 's_excluded_grandchild', parentSessionId: 's_excluded_child', workspaceId: 'ws_pub', cwd: pubDir },
    };
    const workspaces = {
      ws_pub: { workspaceId: 'ws_pub', path: pubDir },
      ws_priv: { workspaceId: 'ws_priv', path: privDir },
    };

    const dispatcher = createTunnelDispatcher({
      deviceTrust,
      workspaceAuthority: authority,
      exclusionsStore,
      getCloudShareContext: () => ({
        cloudShareEnabled,
        accountHubSpaceId: 'sp_hub',
        ownerUserId: 'u_owner',
        machineId,
        exclusionsStore,
        resolveWorkspaceById: (id) => workspaces[/** @type {keyof typeof workspaces} */ (id)] || null,
        resolveSessionContext: (id) => sessions[/** @type {keyof typeof sessions} */ (id)] || null,
        resolveParentSession: (id) => sessions[/** @type {keyof typeof sessions} */ (id)] || null,
        getHarnessOrigin: () => 'http://127.0.0.1:43121',
        getHarnessCookie: () => 'dsh_auth=t',
        fetchImpl: fakeHarnessFetch,
      }),
    });

    const baseHubReq = { spaceId: 'sp_hub', actorUserId: 'u_owner' };
    try {
      // 1) Client-side triple gate checks (disabled, wrong spaceId, wrong actorUserId).
      cloudShareEnabled = false;
      await assert.rejects(
        () => dispatcher.dispatch({ ...baseHubReq, rpcId: 'tg-1', method: 'host.workspaceFiles.list', params: { workspaceFileScopeId: 'ws~ws_pub' } }),
        { code: 'CLOUD_SHARE_DISABLED' },
      );
      cloudShareEnabled = true;
      await assert.rejects(
        () => dispatcher.dispatch({ spaceId: 'sp_team', actorUserId: 'u_owner', rpcId: 'tg-2', method: 'host.workspaceFiles.list', params: { workspaceFileScopeId: 'ws~ws_pub' } }),
        { code: 'CLOUD_SHARE_SPACE_MISMATCH' },
      );
      await assert.rejects(
        () => dispatcher.dispatch({ spaceId: 'sp_hub', actorUserId: 'u_other', rpcId: 'tg-3', method: 'host.workspaceFiles.list', params: { workspaceFileScopeId: 'ws~ws_pub' } }),
        { code: 'CLOUD_SHARE_ACTOR_MISMATCH' },
      );

      // 2) Exclusion-Filtered Authority + Secret-File Barrier across fs.* and host.workspaceFiles.*.
      await assert.rejects(
        () => dispatcher.dispatch({ ...baseHubReq, rpcId: 'ex-fs', method: 'fs.read', params: { workspacePath: privDir, targetPath: 'notes.txt' } }),
        { code: 'EXCLUDED_LOCAL_ONLY' },
      );
      await assert.rejects(
        () => dispatcher.dispatch({ ...baseHubReq, rpcId: 'ex-ws', method: 'host.workspaceFiles.list', params: { workspaceFileScopeId: 'ws~ws_priv' } }),
        { code: 'EXCLUDED_LOCAL_ONLY' },
      );
      const isSensitiveBlocked = (/** @type {any} */ err) => (
        err?.code === 'SENSITIVE_PATH_BLOCKED'
        || (err?.code === 'DEVICE_TRUST_DENIED' && /sensitive-path-blocked/i.test(String(err?.message || '')))
      );
      for (const secretRel of ['.env', '.ENV.local', '.kube/config']) {
        await assert.rejects(
          () => dispatcher.dispatch({ ...baseHubReq, rpcId: `sec-${secretRel}`, method: 'fs.read', params: { workspacePath: pubDir, targetPath: secretRel } }),
          isSensitiveBlocked,
        );
        await assert.rejects(
          () => dispatcher.dispatch({ ...baseHubReq, rpcId: `ws-sec-${secretRel}`, method: 'host.workspaceFiles.read', params: { workspaceFileScopeId: 'ws~ws_pub', path: secretRel } }),
          isSensitiveBlocked,
        );
      }
      // Safe template .env.example IS allowed; secret entries are omitted from directory listing.
      const envEx = await dispatcher.dispatch({
        ...baseHubReq, rpcId: 'env-ex', method: 'host.workspaceFiles.read', params: { workspaceFileScopeId: 'ws~ws_pub', path: '.env.example' },
      });
      assert.equal(envEx.content, 'PUBLIC_TEMPLATE=1\n');
      const rootList = await dispatcher.dispatch({
        ...baseHubReq, rpcId: 'root-list', method: 'fs.list', params: { workspacePath: pubDir },
      });
      assert.equal(rootList.entries.some((/** @type {any} */ e) => e.name === '.env' || e.name === '.ENV.local' || e.name === '.kube'), false);
      assert.equal(rootList.entries.some((/** @type {any} */ e) => e.name === '.env.example'), true);

      // 3) Cursor-paginated fs.list beyond 500 entries + ranged fs.read on >1 MiB file + fs.readImage.
      const page1 = await dispatcher.dispatch({
        ...baseHubReq, rpcId: 'list-p1', method: 'fs.list', params: { workspacePath: pubDir, subPath: 'many-files' },
      });
      assert.equal(page1.entries.length, 500);
      assert.equal(page1.hasMore, true);
      assert.equal(page1.totalCount, 530);
      assert.ok(typeof page1.nextCursor === 'string' && page1.nextCursor.length > 0);
      const page2 = await dispatcher.dispatch({
        ...baseHubReq, rpcId: 'list-p2', method: 'fs.list', params: { workspacePath: pubDir, subPath: 'many-files', cursor: page1.nextCursor },
      });
      assert.equal(page2.entries.length, 30);
      assert.equal(page2.hasMore, false);
      assert.equal(page2.nextCursor, null);

      await assert.rejects(
        () => dispatcher.dispatch({ ...baseHubReq, rpcId: 'read-full-big', method: 'fs.read', params: { workspacePath: pubDir, targetPath: 'large.bin' } }),
        { code: 'FILE_TOO_LARGE' },
      );
      const ranged = await dispatcher.dispatch({
        ...baseHubReq, rpcId: 'read-range-big', method: 'fs.read', params: { workspacePath: pubDir, targetPath: 'large.bin', offset: 1024 * 1024, length: 16 },
      });
      assert.equal(ranged.content, 'TAIL_MARKER_1234');
      assert.equal(ranged.eof, false);

      const img = await dispatcher.dispatch({
        ...baseHubReq, rpcId: 'img-ok', method: 'fs.readImage', params: { workspacePath: pubDir, targetPath: 'logo.png' },
      });
      assert.equal(img.mediaType, 'image/png');
      assert.equal(Buffer.from(img.data, 'base64').equals(pngBytes), true);
      await assert.rejects(
        () => dispatcher.dispatch({ ...baseHubReq, rpcId: 'img-bad', method: 'fs.readImage', params: { workspacePath: pubDir, targetPath: 'fake.png' } }),
        { code: 'UNSUPPORTED_MEDIA_TYPE' },
      );

      // 4) host.workspaceFiles.changes returns non-fatal workspace-file/watch-unsupported.
      const changesRes = await dispatcher.dispatch({
        ...baseHubReq, rpcId: 'ws-changes', method: 'host.workspaceFiles.changes', params: { workspaceFileScopeId: 'ws~ws_pub' },
      });
      assert.equal(changesRes.kind, 'ready');
      assert.equal(changesRes.code, 'workspace-file/watch-unsupported');

      // 5) host.session.* recursive ancestor exclusions, DPAPI ownerLiveShareRunGrant gating, preset cap, & clientRequestId idempotency.
      await assert.rejects(
        () => dispatcher.dispatch({ ...baseHubReq, rpcId: 'sess-anc', method: 'host.session.page', params: { sessionId: 's_excluded_grandchild' } }),
        { code: 'EXCLUDED_LOCAL_ONLY' },
      );
      const pageRes = await dispatcher.dispatch({
        ...baseHubReq, rpcId: 'sess-page-ok', method: 'host.session.page', params: { sessionId: 's_pub' },
      });
      // Wire mode 'harness' preserves native `records` array without rewriting to `events`!
      assert.ok(Array.isArray(pageRes.records));
      assert.equal(pageRes.records[0].id, 'rec_1');

      // Without DPAPI ownerLiveShareRunGrant, run-tier host.session.prompt is denied when native prompt declines.
      await assert.rejects(
        () => dispatcher.dispatch({
          ...baseHubReq, rpcId: 'sess-prompt-denied', method: 'host.session.prompt',
          params: { sessionId: 's_pub', clientRequestId: 'req_1', text: 'hi' },
        }),
        { code: 'DEVICE_TRUST_DENIED' },
      );

      // Mint DPAPI-sealed ownerLiveShareRunGrant -> host.session.prompt succeeds with preset cap + idempotency + turn_ack!
      await deviceTrust.grantOwnerLiveShareRun(
        { spaceId: 'sp_hub', userId: 'u_owner', machineId },
        { confirmNative: async () => true },
      );
      const p1 = await dispatcher.dispatch({
        ...baseHubReq, rpcId: 'sess-prompt-1', method: 'host.session.prompt',
        params: { sessionId: 's_pub', clientRequestId: 'req_idem_1', text: 'hi', permissionPreset: 'bypass-permissions' },
      });
      assert.equal(p1.accepted, true);
      assert.equal(p1.deduplicated, false);
      assert.equal(p1.permissionPresetCapped, true);
      assert.equal(p1.remotePermissionPresetCap, 'workspace-write');
      assert.equal(p1.turn_ack?.clientRequestId, 'req_idem_1');
      assert.equal(promptCalls, 1);

      const p2 = await dispatcher.dispatch({
        ...baseHubReq, rpcId: 'sess-prompt-2', method: 'host.session.prompt',
        params: { sessionId: 's_pub', clientRequestId: 'req_idem_1', text: 'hi' },
      });
      assert.equal(p2.deduplicated, true);
      assert.equal(promptCalls, 1, 'duplicate clientRequestId must not invoke Harness twice');

      // 6) host.dshBots.{read,mutate}: split allowlists, blocked admin methods, mixed-group fail-closed, & aggregate stripping.
      await assert.rejects(
        () => dispatcher.dispatch({ ...baseHubReq, rpcId: 'bot-r-mut', method: 'host.dshBots.read', params: { method: 'bots.chat.open', params: { botId: 'bot_pub' } } }),
        { code: 'DSH_BOTS_METHOD_FORBIDDEN' },
      );
      for (const blocked of ['bots.delete', 'bots.settings.set', 'bots.connectors.update']) {
        await assert.rejects(
          () => dispatcher.dispatch({ ...baseHubReq, rpcId: `bot-blk-${blocked}`, method: 'host.dshBots.mutate', params: { method: blocked, params: { botId: 'bot_pub' } } }),
          { code: 'DSH_BOTS_METHOD_FORBIDDEN' },
        );
      }
      const botList = await dispatcher.dispatch({
        ...baseHubReq, rpcId: 'bot-list', method: 'host.dshBots.read', params: { method: 'bots.list', params: {} },
      });
      assert.deepEqual(botList.bots.map((/** @type {any} */ b) => b.id), ['bot_pub']);

      const grpList = await dispatcher.dispatch({
        ...baseHubReq, rpcId: 'grp-list', method: 'host.dshBots.read', params: { method: 'bots.groups.list', params: {} },
      });
      assert.deepEqual(grpList.groups.map((/** @type {any} */ g) => g.id), ['grp_clean']);

      await assert.rejects(
        () => dispatcher.dispatch({
          ...baseHubReq, rpcId: 'grp-mixed', method: 'host.dshBots.read',
          params: { method: 'bots.groups.read', params: { groupId: 'grp_mixed' } },
        }),
        { code: 'EXCLUDED_LOCAL_ONLY' },
      );

      const botMutate = await dispatcher.dispatch({
        ...baseHubReq, rpcId: 'bot-mut-ok', method: 'host.dshBots.mutate',
        params: { method: 'bots.chat.open', params: { botId: 'bot_pub' } },
      });
      assert.equal(botMutate.echoedMethod, 'bots.chat.open');
    } finally {
      await dispatcher.dispose();
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});

test('BUG-04 regression: tunnel-client connect() and tunnel-pool connectPartition() are idempotent no-ops on identical healthy sockets', async () => {
  await withOwnedTempDir('wisle-tunnel-bug04-', async (tmpDir) => {
    const safeStorage = createMockSafeStorage();
    const deviceStore = createCloudDeviceStore({ userDataDir: tmpDir, safeStorage });
    const deviceTrust = createDeviceTrustManager({
      userDataDir: tmpDir,
      safeStorage,
      workspaceAuthority: createWorkspaceAuthority({ workspace: tmpDir }),
    });
    deviceTrust.ensureInitialized();

    /** @type {FakeWebSocket[]} */
    const sockets = [];
    /** @type {any[]} */
    const disconnects = [];
    const dispatcher = {
      dispatch: async () => ({ ok: true }),
      activeShellWork: () => [],
      dispose: async () => undefined,
    };

    const pool = createTunnelPool({
      deviceStore,
      deviceTrust,
      dispatcher,
      onDisconnected: (meta) => disconnects.push(meta),
      webSocketFactory: (url, wsOptions) => {
        const ws = new FakeWebSocket(url, wsOptions);
        sockets.push(ws);
        return ws;
      },
    });

    const hubTarget = {
      serverOrigin: 'https://cloud.wisle.example',
      subject: 'u_owner',
      spaceId: 'sp_hub',
      deviceId: 'dev_hub',
      deviceSecret: 'sec_hub_1',
      clientVersion: '1.0.0',
    };

    try {
      await pool.connectPartition(hubTarget);
      assert.equal(sockets.length, 1);
      // Duplicate connectPartition while connecting (in-flight handshake) must not tear down socket #0.
      await pool.connectPartition(hubTarget);
      assert.equal(sockets.length, 1);

      const ws0 = sockets[0];
      ws0.openNow();
      ws0.receiveFromServer({ type: 'device.hello_ack' });
      assert.equal(pool.getActivePartitionState({ serverOrigin: hubTarget.serverOrigin, subject: 'u_owner', spaceId: 'sp_hub' }).connected, true);

      // Duplicate connectPartition while connected & healthy must be an idempotent no-op (0 teardowns, 0 disconnects).
      await pool.connectPartition(hubTarget);
      assert.equal(sockets.length, 1);
      assert.equal(ws0.readyState, 1);
      assert.equal(disconnects.length, 0);

      // Rotating deviceSecret MUST reconnect cleanly.
      await pool.connectPartition({ ...hubTarget, deviceSecret: 'sec_hub_2' });
      assert.equal(sockets.length, 2);
      assert.equal(ws0.readyState, 3);
      assert.equal(disconnects.length, 1);
      const ws1 = sockets[1];
      ws1.openNow();
      ws1.receiveFromServer({ type: 'device.hello_ack' });

      // Direct createTunnelClient.connect() is also idempotent on identical healthy target.
      /** @type {FakeWebSocket[]} */
      const directSockets = [];
      let directDisconnects = 0;
      const client = createTunnelClient({
        deviceStore,
        deviceTrust,
        dispatcher,
        onDisconnected: () => { directDisconnects += 1; },
        webSocketFactory: (url, wsOptions) => {
          const ws = new FakeWebSocket(url, wsOptions);
          directSockets.push(ws);
          return ws;
        },
      });
      try {
        await client.connect(hubTarget);
        assert.equal(directSockets.length, 1);
        directSockets[0].openNow();
        directSockets[0].receiveFromServer({ type: 'device.hello_ack' });
        await client.connect(hubTarget);
        assert.equal(directSockets.length, 1);
        assert.equal(directSockets[0].readyState, 1);
        assert.equal(directDisconnects, 0);
      } finally {
        await client.stop();
      }
    } finally {
      await pool.stop();
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});
