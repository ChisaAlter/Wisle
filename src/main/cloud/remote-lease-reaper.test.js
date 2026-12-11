'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { createRemoteLeaseReaper } = require('./remote-lease-reaper');
const { createTunnelDispatcher } = require('./tunnel-dispatch');

test('remote-lease-reaper auto-reaps expired process groups and resources without controller online, supports heartbeat and idempotent release', async (t) => {
  const killedPids = [];
  const expiredCallbacks = [];
  const reapedEvents = [];

  const reaper = createRemoteLeaseReaper({
    minTtlMs: 15,
    killTreeImpl: async (pid) => {
      killedPids.push(pid);
      return true;
    },
    onReaped: (evt) => reapedEvents.push(evt),
  });
  t.after(() => reaper.dispose());

  // 1. Lease with heartbeat stays alive past original TTL, then reaps once heartbeats stop
  const lease1 = reaper.registerLease({
    kind: 'worker',
    resourceId: 'worker-1',
    pid: 55101,
    ttlMs: 50,
    onExpire: (ctx) => { expiredCallbacks.push(ctx.resourceId); },
  });
  await new Promise((r) => setTimeout(r, 25));
  const renewed = reaper.heartbeat(lease1.leaseId, { ttlMs: 60 });
  assert.equal(renewed.ok, true);
  assert.equal(renewed.lease.renewedCount, 1);

  await new Promise((r) => setTimeout(r, 30));
  // Still alive because heartbeat extended it
  assert.equal(killedPids.length, 0);
  assert.ok(reaper.getLease(lease1.leaseId));

  // Wait for renewed TTL to expire with NO controller interaction
  await new Promise((r) => setTimeout(r, 70));
  assert.deepEqual(killedPids, [55101]);
  assert.deepEqual(expiredCallbacks, ['worker-1']);
  assert.equal(reapedEvents.length, 1);
  assert.equal(reaper.getLease(lease1.leaseId), null);

  // Expired lease cannot be resurrected by late heartbeat
  const lateHb = reaper.heartbeat(lease1.leaseId, { ttlMs: 100 });
  assert.equal(lateHb.ok, false);
  assert.equal(lateHb.code, 'LEASE_NOT_FOUND');

  // Reaping or releasing again is idempotent (no duplicate kill/callback)
  const dupReap = await reaper.reapLease(lease1.leaseId);
  assert.equal(dupReap.alreadyReleased, true);
  const dupRel = await reaper.release(lease1.leaseId);
  assert.equal(dupRel.alreadyReleased, true);
  assert.deepEqual(killedPids, [55101]);
  assert.deepEqual(expiredCallbacks, ['worker-1']);
});

test('tunnel-dispatch binds local lease timers to dev_loop and ports.forward for autonomous expiry cleanup', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-lease-disp-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const killedPids = [];
  const fakeSpawn = () => {
    const child = new EventEmitter();
    child.pid = 77889;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    return child;
  };

  // Start an unrelated target port for ports.forward
  const dummyTarget = net.createServer((sock) => sock.end());
  await new Promise((resolve) => dummyTarget.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => dummyTarget.close(() => resolve())));
  const targetPort = dummyTarget.address().port;

  const dispatcher = createTunnelDispatcher({
    deviceTrust: { evaluateInboundAction: async () => ({ allowed: true, tier: 'run', decision: 'allow' }) },
    workspaceAuthority: {
      authorizedRoots: () => [tmpDir],
      resolveAuthorizedCwd: () => tmpDir,
      resolveInside: (_cwd, p) => path.join(tmpDir, p),
    },
    spawnImpl: fakeSpawn,
    killTreeImpl: async (pid) => {
      killedPids.push(pid);
      return true;
    },
  });
  t.after(() => dispatcher.dispose());

  // 1. Start dev_loop with short leaseTtlMs
  const startedLoop = await dispatcher.dispatch({
    method: 'dev_loop_start',
    spaceId: 'sp-lease',
    params: { command: 'node', args: ['server.js'], cwd: tmpDir, leaseTtlMs: 45 },
  });
  assert.ok(startedLoop.leaseId);
  assert.equal(startedLoop.pid, 77889);

  // 2. Start ports.forward with short leaseTtlMs
  const startedFwd = await dispatcher.dispatch({
    method: 'ports.forward',
    spaceId: 'sp-lease',
    params: { targetHost: '127.0.0.1', targetPort, leaseTtlMs: 45 },
  });
  assert.ok(startedFwd.leaseId);
  assert.ok(startedFwd.listenPort > 0);

  // Wait past expiry without any controller call
  await new Promise((r) => setTimeout(r, 110));

  // Dev loop process tree killed and loop removed
  assert.deepEqual(killedPids, [77889]);
  const loopsAfter = await dispatcher.dispatch({
    method: 'dev_loop_status',
    spaceId: 'sp-lease',
    params: {},
  });
  assert.equal(loopsAfter.loops.length, 0);

  // Port forward automatically closed and removed
  const fwdsAfter = await dispatcher.dispatch({
    method: 'ports.list',
    spaceId: 'sp-lease',
    params: {},
  });
  assert.equal(fwdsAfter.forwards.length, 0);
});
