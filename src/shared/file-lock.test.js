'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  TAKEOVER_HASH_LEN,
  GC_HASH_LEN,
  MAX_GC_DEPTH,
  acquireFileLockSync,
  withFileLock,
  tryReclaimStaleLockSync,
  tryReclaimDeadTakeoverClaimSync,
} = require('./file-lock');

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-file-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256Hex(input) {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function retryError(code) {
  return Object.assign(new Error(code), { code });
}

test('withFileLock creates pid lockfile, executes operation, and cleans up even on throw', async (t) => {
  const dir = workspace(t);
  const target = path.join(dir, 'state.yaml');
  const lockPath = `${target}.lock`;

  let observedDuringLock = '';
  const result = await withFileLock(target, async () => {
    observedDuringLock = fs.readFileSync(lockPath, 'utf8');
    return 42;
  });

  assert.equal(result, 42);
  assert.equal(observedDuringLock, `${process.pid}\n`);
  assert.equal(fs.existsSync(lockPath), false);

  await assert.rejects(
    () => withFileLock(target, async () => {
      throw Object.assign(new Error('boom'), { code: 'TEST_BOOM' });
    }),
    { code: 'TEST_BOOM' },
  );
  assert.equal(fs.existsSync(lockPath), false);
});

test('acquireFileLockSync creates JSON lockfile, rejects live contention, and releases cleanly', (t) => {
  const dir = workspace(t);
  const lockPath = path.join(dir, 'operation.lock');

  const handle = acquireFileLockSync(lockPath);
  assert.equal(handle.lockPath, lockPath);
  const payload = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  assert.equal(payload.pid, process.pid);
  assert.equal(typeof payload.createdAt, 'string');

  assert.throws(
    () => acquireFileLockSync(lockPath),
    (err) => err && err.code === 'EEXIST' && err.isLockAcquireError === true,
  );

  handle.release();
  assert.equal(fs.existsSync(lockPath), false);
});

test('stale-lock takeover reclaims dead PID, mismatched startTime, corrupted, and expired empty locks', async (t) => {
  const dir = workspace(t);

  // 1. Dead PID in pid-format lock
  const pidTarget = path.join(dir, 'creds.yaml');
  const pidLock = `${pidTarget}.lock`;
  fs.writeFileSync(pidLock, '99999999\n');
  let ran = false;
  await withFileLock(pidTarget, async () => { ran = true; }, { isPidAlive: () => false });
  assert.equal(ran, true);
  assert.equal(fs.existsSync(pidLock), false);

  // 2. PID-reused live PID with mismatched startTime in json-format lock
  const opLock = path.join(dir, 'operation.lock');
  fs.writeFileSync(opLock, JSON.stringify({
    pid: process.pid,
    startTime: '1999-01-01T00:00:00.0000000Z',
    createdAt: '1999-01-01T00:00:00.000Z',
  }));
  const handle = acquireFileLockSync(opLock, {
    isPidAlive: () => true,
    readProcessStartTime: () => '2026-12-09T12:00:00.0000000Z',
  });
  const updated = JSON.parse(fs.readFileSync(opLock, 'utf8'));
  assert.equal(updated.pid, process.pid);
  assert.equal(updated.startTime, '2026-12-09T12:00:00.0000000Z');
  handle.release();

  // 3. Fresh empty json lock is NOT evicted before staleGraceMs, expired empty lock IS evicted
  fs.writeFileSync(opLock, '');
  assert.throws(
    () => acquireFileLockSync(opLock, { staleGraceMs: 10_000 }),
    { code: 'EEXIST' },
  );
  const past = new Date(Date.now() - 20_000);
  fs.utimesSync(opLock, past, past);
  const reclaimed = acquireFileLockSync(opLock, { staleGraceMs: 10_000 });
  reclaimed.release();

  // 4. Live PID in pid-format lock times out with FILE_LOCK_TIMEOUT
  fs.writeFileSync(pidLock, `${process.pid}\n`);
  await assert.rejects(
    () => withFileLock(pidTarget, async () => {}, { waitMs: 60 }),
    { code: 'FILE_LOCK_TIMEOUT' },
  );
  fs.rmSync(pidLock, { force: true });
});

test('dead .takeover claim and dead .gc guard are reclaimed via content-addressed .gc guard', async (t) => {
  const dir = workspace(t);
  const target = path.join(dir, 'profile.json');
  const lockPath = `${target}.lock`;
  const deadLockRaw = '99999991\n';
  fs.writeFileSync(lockPath, deadLockRaw);

  // Dead takeover claim left behind by a crashed contender
  const claimPath = `${lockPath}.takeover-${sha256Hex(deadLockRaw).slice(0, TAKEOVER_HASH_LEN)}`;
  const deadClaimRaw = JSON.stringify({
    pid: 99999992,
    createdAt: Date.now() - 60_000,
    token: 'dead-claim-token',
  });
  fs.writeFileSync(claimPath, deadClaimRaw);

  // Also plant a dead .gc guard left behind by a crashed GC contender
  const gcPath = `${claimPath}.gc-${sha256Hex(deadClaimRaw).slice(0, GC_HASH_LEN)}`;
  fs.writeFileSync(gcPath, JSON.stringify({
    pid: 99999993,
    createdAt: Date.now() - 60_000,
    token: 'dead-gc-token',
  }));

  let ran = false;
  await withFileLock(target, async () => {
    ran = true;
  }, {
    isPidAlive: (pid) => pid === process.pid,
  });

  assert.equal(ran, true);
  assert.deepEqual(fs.readdirSync(dir), [], 'lock, takeover, gc, and retiring files are all cleaned up');
});

test('live .takeover claim is never evicted and re-read verification refuses to displace a fresh live claim', (t) => {
  const dir = workspace(t);
  const lockPath = path.join(dir, 'target.lock');
  const deadLockRaw = '99999994\n';
  fs.writeFileSync(lockPath, deadLockRaw);

  const claimPath = `${lockPath}.takeover-${sha256Hex(deadLockRaw).slice(0, TAKEOVER_HASH_LEN)}`;
  const liveClaimRaw = JSON.stringify({
    pid: process.pid,
    createdAt: Date.now(),
    token: 'live-claim-token',
  });
  fs.writeFileSync(claimPath, liveClaimRaw);

  // Live takeover claim must block reclamation
  assert.equal(
    tryReclaimDeadTakeoverClaimSync(claimPath, { isPidAlive: (pid) => pid === process.pid }),
    false,
  );
  assert.equal(
    tryReclaimStaleLockSync(lockPath, { format: 'pid', isPidAlive: (pid) => pid === process.pid }),
    false,
  );
  assert.equal(fs.readFileSync(claimPath, 'utf8'), liveClaimRaw);
  assert.equal(fs.readFileSync(lockPath, 'utf8'), deadLockRaw);
});

test('concurrent contender races serialize cleanly without clobbering active writer lock', async (t) => {
  const dir = workspace(t);
  const target = path.join(dir, 'shared.yaml');
  const lockPath = `${target}.lock`;
  // Start with a dead stale lock so all contenders race to reclaim + acquire it
  fs.writeFileSync(lockPath, '99999995\n');

  let active = 0;
  let maxActive = 0;
  let completed = 0;

  await Promise.all(
    Array.from({ length: 8 }, () =>
      withFileLock(
        target,
        async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve) => setTimeout(resolve, 10));
          completed += 1;
          active -= 1;
        },
        { waitMs: 3000, isPidAlive: (pid) => pid === process.pid },
      ),
    ),
  );

  assert.equal(completed, 8);
  assert.equal(maxActive, 1, 'critical sections must never overlap');
  assert.deepEqual(fs.readdirSync(dir), [], 'no leftover lock or sidecar files');
});

test('Windows EPERM/EACCES/EBUSY retry succeeds during stale lock and dead claim retirement', (t) => {
  const dir = workspace(t);

  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    const lockPath = path.join(dir, `win-${code}.lock`);
    fs.writeFileSync(lockPath, '99999996\n');
    let renameCalls = 0;
    const retired = tryReclaimStaleLockSync(lockPath, {
      format: 'pid',
      platform: 'win32',
      sleep: () => {},
      budgetMs: 200,
      isPidAlive: () => false,
      rename: (from, to) => {
        renameCalls += 1;
        if (renameCalls === 1) throw retryError(code);
        fs.renameSync(from, to);
      },
    });
    assert.equal(retired, true, `should retire stale lock after transient win32 ${code}`);
    assert.equal(renameCalls, 2);
    assert.equal(fs.existsSync(lockPath), false);
  }

  // Non-Windows EPERM does not retry
  const linuxLock = path.join(dir, 'linux-eperm.lock');
  fs.writeFileSync(linuxLock, '99999997\n');
  let linuxCalls = 0;
  const linuxRetired = tryReclaimStaleLockSync(linuxLock, {
    format: 'pid',
    platform: 'linux',
    sleep: () => {},
    budgetMs: 200,
    isPidAlive: () => false,
    rename: () => {
      linuxCalls += 1;
      throw retryError('EPERM');
    },
  });
  assert.equal(linuxRetired, false);
  assert.equal(linuxCalls, 1, 'non-win32 EPERM must fail through without retrying');
});

test('cross-implementation contract: file-lock.js matches vendored relay-device-credential-store.ts protocol', (t) => {
  const vendoredPath = path.join(
    __dirname,
    '..',
    '..',
    'vendor',
    'chisacode-remote',
    'packages',
    'server',
    'src',
    'server',
    'relay-device-credential-store.ts',
  );
  const vendoredSource = fs.readFileSync(vendoredPath, 'utf8');

  // 1. Static protocol constants parity with vendored TS implementation
  assert.match(vendoredSource, /\.takeover-\$\{sha256Hex\(raw\)\.slice\(0, 16\)\}/);
  assert.equal(TAKEOVER_HASH_LEN, 16);

  assert.match(vendoredSource, /\.gc-\$\{sha256Hex\(raw\)\.slice\(0, 12\)\}/);
  assert.equal(GC_HASH_LEN, 12);

  assert.match(vendoredSource, /if \(depth >= 2\)/);
  assert.equal(MAX_GC_DEPTH, 2);

  assert.match(vendoredSource, /\.retiring-\$\{process\.pid\}-\$\{randomToken\(8\)\}/);
  assert.match(vendoredSource, /currentRaw !== raw \|\| !this\.isTakeoverClaimDead\(currentRaw, currentMtimeMs\)/);

  // 2. Behavioral interoperability: file-lock.js reclaims a stale lock and dead
  //    .takeover claim written in relay-device-credential-store.ts's exact JSON format
  const dir = workspace(t);
  const lockPath = path.join(dir, 'devices.json.lock');
  const vendoredStaleLock = JSON.stringify({
    pid: 99999998,
    createdAt: Date.now() - 60_000,
    token: 'vendored-lock-token',
  });
  fs.writeFileSync(lockPath, vendoredStaleLock);

  const vendoredClaimPath = `${lockPath}.takeover-${sha256Hex(vendoredStaleLock).slice(0, 16)}`;
  fs.writeFileSync(
    vendoredClaimPath,
    JSON.stringify({
      pid: 99999999,
      createdAt: Date.now() - 60_000,
      token: 'vendored-claim-token',
    }),
  );

  const observedRenames = [];
  const handle = acquireFileLockSync(lockPath, {
    format: 'json',
    isPidAlive: (pid) => pid === process.pid,
    rename: (from, to) => {
      observedRenames.push({ from: path.basename(from), to: path.basename(to) });
      fs.renameSync(from, to);
    },
  });

  // Both the dead .takeover claim and the stale lock were retired via .retiring-<pid>-<hex>
  assert.equal(observedRenames.length, 2);
  assert.match(observedRenames[0].from, /\.takeover-[0-9a-f]{16}$/);
  assert.match(observedRenames[0].to, /\.retiring-\d+-[0-9a-f]{16}$/);
  assert.equal(observedRenames[1].from, 'devices.json.lock');
  assert.match(observedRenames[1].to, /^devices\.json\.lock\.retiring-\d+-[0-9a-f]{16}$/);

  handle.release();
  assert.deepEqual(fs.readdirSync(dir), []);
});
