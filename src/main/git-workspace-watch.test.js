const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { watchWorkspaceRegistrations, WORKSPACE_REGISTRY_FILE } = require('./git-workspace-watch');

function makeStoragesDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ws-watch-'));
}

function waitFor(check, { timeoutMs = 5_000, stepMs = 25 } = {}) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const poll = () => {
      if (check()) {
        resolve();
        return;
      }
      if (Date.now() - startedAt > timeoutMs) {
        reject(new Error('waitFor timed out'));
        return;
      }
      setTimeout(poll, stepMs);
    };
    poll();
  });
}

function delay(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

test('recovers missed native events and deduplicates polling against native notification', async (t) => {
  const dir = makeStoragesDir();
  let nativeNotify;
  t.mock.method(fs, 'watch', (_dir, callback) => {
    nativeNotify = callback;
    return { on() {}, close() {} };
  });
  let fired = 0;
  const stop = watchWorkspaceRegistrations(() => { fired += 1; }, {
    storagesDir: dir, retryMs: 30, debounceMs: 10,
  });
  try {
    const registry = path.join(dir, WORKSPACE_REGISTRY_FILE);
    fs.writeFileSync(registry, '{"a":1}');
    await waitFor(() => fired === 1);
    nativeNotify('rename', WORKSPACE_REGISTRY_FILE);
    await delay(100);
    assert.equal(fired, 1);
    fs.writeFileSync(registry, '{"a":22}');
    await waitFor(() => fired === 2);
    fs.unlinkSync(registry);
    await waitFor(() => fired === 3);
    stop();
    fs.writeFileSync(registry, '{"a":333}');
    await delay(100);
    assert.equal(fired, 3);
  } finally {
    stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fires once (debounced) when workspace.json is created', async () => {
  const dir = makeStoragesDir();
  let fired = 0;
  const stop = watchWorkspaceRegistrations(() => { fired += 1; }, {
    storagesDir: dir,
    debounceMs: 20,
  });
  try {
    fs.writeFileSync(path.join(dir, WORKSPACE_REGISTRY_FILE), '{"a":1}');
    await waitFor(() => fired >= 1);
    assert.equal(fired, 1);
  } finally {
    stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('recovers arm-time missed native events via one-shot post-arm reconcile before steady-state poll', async (t) => {
  const dir = makeStoragesDir();
  t.mock.method(fs, 'watch', () => ({ on() {}, close() {} }));
  const realStat = fs.promises.stat.bind(fs.promises);
  let waitNextStatResolve = null;
  const awaitNextStat = () => new Promise((resolve) => { waitNextStatResolve = resolve; });
  t.mock.method(fs.promises, 'stat', async (...args) => {
    try {
      return await realStat(...args);
    } finally {
      if (waitNextStatResolve) {
        const done = waitNextStatResolve;
        waitNextStatResolve = null;
        done();
      }
    }
  });
  let fired = 0;
  const initialStat1 = awaitNextStat();
  const stop = watchWorkspaceRegistrations(() => { fired += 1; }, {
    storagesDir: dir,
    debounceMs: 10,
    postArmReconcileMs: 60,
    pollMs: 30_000,
  });
  try {
    // Wait for arm()'s initial stat to observe the empty dir and schedule the
    // one-shot post-arm timer before writing, so recovery exercises post-arm
    // reconcile rather than racing the initial stat.
    await initialStat1;
    await new Promise((resolve) => { setImmediate(resolve); });
    const registry = path.join(dir, WORKSPACE_REGISTRY_FILE);
    fs.writeFileSync(registry, '{"a":1}');
    await waitFor(() => fired === 1, { timeoutMs: 1_000 });
    assert.equal(fired, 1);

    // One-shot reconcile must not keep fast-polling once it has fired.
    fs.writeFileSync(registry, '{"a":22}');
    await delay(140);
    assert.equal(fired, 1);
  } finally {
    stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Closing before postArmReconcileMs cancels the pending one-shot reconcile timer.
  const dir2 = makeStoragesDir();
  let fired2 = 0;
  const initialStat2 = awaitNextStat();
  const stop2 = watchWorkspaceRegistrations(() => { fired2 += 1; }, {
    storagesDir: dir2,
    debounceMs: 10,
    postArmReconcileMs: 60,
    pollMs: 30_000,
  });
  try {
    await initialStat2;
    await new Promise((resolve) => { setImmediate(resolve); });
    fs.writeFileSync(path.join(dir2, WORKSPACE_REGISTRY_FILE), '{"b":1}');
    stop2();
    await delay(140);
    assert.equal(fired2, 0);
  } finally {
    stop2();
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('fires again when the registry is rewritten via temp-file rename', async () => {
  const dir = makeStoragesDir();
  fs.writeFileSync(path.join(dir, WORKSPACE_REGISTRY_FILE), '{"a":1}');
  let fired = 0;
  const stop = watchWorkspaceRegistrations(() => { fired += 1; }, {
    storagesDir: dir,
    debounceMs: 20,
  });
  try {
    // dsh-workspace persists through write-temp-then-rename; the directory
    // watch must survive the registry file's inode changing.
    const temp = path.join(dir, `${WORKSPACE_REGISTRY_FILE}.tmp`);
    fs.writeFileSync(temp, '{"a":2}');
    fs.renameSync(temp, path.join(dir, WORKSPACE_REGISTRY_FILE));
    await waitFor(() => fired >= 1);
    fired = 0;
    fs.writeFileSync(path.join(dir, WORKSPACE_REGISTRY_FILE), '{"a":3}');
    await waitFor(() => fired >= 1);
  } finally {
    stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ignores writes to other files in storages', async () => {
  const dir = makeStoragesDir();
  let fired = 0;
  const stop = watchWorkspaceRegistrations(() => { fired += 1; }, {
    storagesDir: dir,
    debounceMs: 10,
  });
  try {
    fs.writeFileSync(path.join(dir, 'settings.json'), '{}');
    await delay(120);
    assert.equal(fired, 0);
  } finally {
    stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('retries until the storages directory exists, then signals', async () => {
  const parent = makeStoragesDir();
  const dir = path.join(parent, 'storages');
  let fired = 0;
  const stop = watchWorkspaceRegistrations(() => { fired += 1; }, {
    storagesDir: dir,
    retryMs: 30,
    debounceMs: 10,
  });
  try {
    await delay(60);
    assert.equal(fired, 0);
    fs.mkdirSync(dir);
    await waitFor(() => {
      // Keep touching the registry until a re-armed watch observes it: the
      // mkdir can land between two retry ticks.
      fs.writeFileSync(path.join(dir, WORKSPACE_REGISTRY_FILE), `{"t":${Date.now()}}`);
      return fired >= 1;
    });
  } finally {
    stop();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('a single registry write inside the unwatched retry gap still signals after arming', async () => {
  const parent = makeStoragesDir();
  const dir = path.join(parent, 'storages');
  let fired = 0;
  const stop = watchWorkspaceRegistrations(() => { fired += 1; }, {
    storagesDir: dir,
    retryMs: 80,
    debounceMs: 10,
  });
  try {
    // Directory and the ONLY registry write both land while the watcher is
    // still in its retry loop; the arm itself must recover the signal.
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, WORKSPACE_REGISTRY_FILE), '{"a":1}');
    await waitFor(() => fired >= 1);
  } finally {
    stop();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('arming with an already-existing registry fires the initial signal and settles', async () => {
  const dir = makeStoragesDir();
  fs.writeFileSync(path.join(dir, WORKSPACE_REGISTRY_FILE), '{"a":1}');
  let fired = 0;
  const stop = watchWorkspaceRegistrations(() => { fired += 1; }, {
    storagesDir: dir,
    debounceMs: 10,
  });
  try {
    await waitFor(() => fired >= 1);
    // macOS FSEvents (libuv's shared stream) may replay the pre-arm write as
    // one real watch event after this test's tiny debounce already fired; the
    // production 200ms debounce coalesces that replay. The contract here is
    // recovery-plus-quiescence, not an exact count under a 10ms debounce.
    await delay(200);
    const settled = fired;
    assert.ok(settled <= 2, `expected initial signal plus at most one platform replay, got ${settled}`);
    await delay(150);
    assert.equal(fired, settled);
  } finally {
    stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a null storages dir (no desktop home) never arms and stop() is safe', async () => {
  let fired = 0;
  const stop = watchWorkspaceRegistrations(() => { fired += 1; }, {
    storagesDir: null,
    retryMs: 10,
    debounceMs: 10,
  });
  await delay(40);
  assert.equal(fired, 0);
  stop();
});

test('stop() suppresses a change that was still inside the debounce window', async () => {
  const dir = makeStoragesDir();
  let fired = 0;
  const stop = watchWorkspaceRegistrations(() => { fired += 1; }, {
    storagesDir: dir,
    debounceMs: 100,
  });
  try {
    fs.writeFileSync(path.join(dir, WORKSPACE_REGISTRY_FILE), '{"a":1}');
    await delay(20);
    stop();
    await delay(150);
    assert.equal(fired, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
