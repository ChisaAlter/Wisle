const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { electronBinary, requirePrerequisite } = require('../../scripts/lib/test-prerequisites.cjs');
const { pathToFileURL } = require('node:url');
const {
  atomicWriteFile,
  atomicWriteFileSync,
  atomicWriteFileIfChanged,
  atomicWriteFileIfChangedSync,
  isTempPathFor,
  renameWithRetry,
  renameWithRetrySync,
  safeRemove,
  safeRemoveSync,
  removeTreeSync,
  withOwnedTempDir,
  createUniqueDir,
} = require('./fs-safe');

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-safe-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function strayTemps(dir) {
  return fs.readdirSync(dir).filter(name => /\.\d+\.[0-9a-f]{16}\.tmp$/.test(name));
}

test('atomicWriteFileSync writes the target and leaves no temp files', (t) => {
  const dir = workspace(t);
  const file = path.join(dir, 'value.txt');
  atomicWriteFileSync(file, 'hello', { encoding: 'utf8' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'hello');
  assert.deepEqual(strayTemps(dir), []);
});

test('atomicWriteFile writes the target asynchronously', async (t) => {
  const dir = workspace(t);
  const file = path.join(dir, 'value.txt');
  await atomicWriteFile(file, Buffer.from('bytes'));
  assert.equal(fs.readFileSync(file, 'utf8'), 'bytes');
  assert.deepEqual(strayTemps(dir), []);
});

test('a failed final version check leaves external bytes and no scratch file', async (t) => {
  const dir = workspace(t);
  const file = path.join(dir, 'note.txt');
  fs.writeFileSync(file, 'before');
  await assert.rejects(atomicWriteFile(file, 'draft', {
    beforeRename: async () => {
      await fs.promises.writeFile(file, 'external');
      throw new Error('disk version changed');
    },
  }), /disk version changed/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'external');
  assert.deepEqual(strayTemps(dir), []);
});

test('atomicWriteFileSync keeps the target content when the rename fails', (t) => {
  const dir = workspace(t);
  const file = path.join(dir, 'value.txt');
  fs.writeFileSync(file, 'original');
  let tmpName;
  t.mock.method(fs, 'renameSync', (from, to) => {
    tmpName = from;
    throw new Error('EIO rename');
  });
  assert.throws(() => atomicWriteFileSync(file, 'replacement'), /EIO rename/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original');
  // The temp name carries the pid and is cleaned up after the failure.
  assert.match(path.basename(tmpName), new RegExp(`\\.${process.pid}\\.`));
  assert.deepEqual(strayTemps(dir), []);
});

test('atomicWriteFile keeps the target content when the rename fails', async (t) => {
  const dir = workspace(t);
  const file = path.join(dir, 'value.txt');
  fs.writeFileSync(file, 'original');
  t.mock.method(fs.promises, 'rename', () => Promise.reject(new Error('EIO rename')));
  await assert.rejects(atomicWriteFile(file, 'replacement'), /EIO rename/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original');
  assert.deepEqual(strayTemps(dir), []);
});

test('atomicWriteFileSync removes the temp file when the write itself fails', (t) => {
  const dir = workspace(t);
  const file = path.join(dir, 'value.txt');
  t.mock.method(fs, 'writeFileSync', () => { throw new Error('ENOSPC'); });
  assert.throws(() => atomicWriteFileSync(file, 'data'), /ENOSPC/);
  assert.deepEqual(strayTemps(dir), []);
  assert.equal(fs.existsSync(file), false);
});

const retryError = code => Object.assign(new Error(`${code} rename`), { code });

// The bounded Windows sharing-violation retry contract.
async function checkRenameRetryContract(renameWithRetryImpl) {
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    let calls = 0;
    await renameWithRetryImpl('a', 'b', {
      platform: 'win32', sleep: () => {},
      rename: async () => { calls += 1; if (calls === 1) throw retryError(code); },
    });
    assert.equal(calls, 2, `${code} is retried`);
  }
  const denied = retryError('EPERM');
  let calls = 0;
  await assert.rejects(
    renameWithRetryImpl('a', 'b', {
      platform: 'win32', sleep: () => {}, budgetMs: 40,
      rename: async () => { calls += 1; throw denied; },
    }),
    error => error === denied,
  );
  assert.ok(calls > 1, 'the bounded window retries before rethrowing');
  for (const [platform, code] of [['linux', 'EPERM'], ['darwin', 'EBUSY'], ['win32', 'EEXIST'], ['win32', 'ENOENT']]) {
    calls = 0;
    await assert.rejects(
      renameWithRetryImpl('a', 'b', {
        platform, sleep: () => {},
        rename: async () => { calls += 1; throw retryError(code); },
      }),
      { code },
    );
    assert.equal(calls, 1, `${platform} ${code} fails through immediately`);
  }
}

test('renameWithRetry retries transient Windows codes then rethrows', async () => {
  await checkRenameRetryContract(renameWithRetry);
});

test('renameWithRetrySync retries transient Windows codes then rethrows', () => {
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    let calls = 0;
    renameWithRetrySync('a', 'b', {
      platform: 'win32', sleep: () => {},
      rename: () => { calls += 1; if (calls === 1) throw retryError(code); },
    });
    assert.equal(calls, 2, `${code} is retried`);
  }
  const denied = retryError('EPERM');
  let calls = 0;
  assert.throws(
    () => renameWithRetrySync('a', 'b', {
      platform: 'win32', sleep: () => {}, budgetMs: 40,
      rename: () => { calls += 1; throw denied; },
    }),
    error => error === denied,
  );
  assert.ok(calls > 1, 'the bounded window retries before rethrowing');
  calls = 0;
  assert.throws(
    () => renameWithRetrySync('a', 'b', {
      platform: 'linux', sleep: () => {},
      rename: () => { calls += 1; throw retryError('EPERM'); },
    }),
    { code: 'EPERM' },
  );
  assert.equal(calls, 1, 'other platforms fail through immediately');
});

test('atomicWriteFile tolerates a transient rename EPERM on win32', async (t) => {
  const dir = workspace(t);
  const file = path.join(dir, 'value.txt');
  t.mock.property(process, 'platform', 'win32');
  const real = fs.promises.rename;
  let calls = 0;
  t.mock.method(fs.promises, 'rename', async (from, to) => {
    calls += 1;
    if (calls <= 2) throw retryError('EPERM');
    return real(from, to);
  });
  await atomicWriteFile(file, 'recovered');
  assert.equal(calls, 3);
  assert.equal(fs.readFileSync(file, 'utf8'), 'recovered');
  assert.deepEqual(strayTemps(dir), []);
});

test('atomicWriteFileSync tolerates a transient rename EPERM on win32', (t) => {
  const dir = workspace(t);
  const file = path.join(dir, 'value.txt');
  t.mock.property(process, 'platform', 'win32');
  const real = fs.renameSync;
  let calls = 0;
  t.mock.method(fs, 'renameSync', (from, to) => {
    calls += 1;
    if (calls === 1) throw retryError('EPERM');
    return real(from, to);
  });
  atomicWriteFileSync(file, 'recovered');
  assert.equal(calls, 2);
  assert.equal(fs.readFileSync(file, 'utf8'), 'recovered');
  assert.deepEqual(strayTemps(dir), []);
});

test('atomicWriteFileSync preserves existing permission bits', { skip: process.platform === 'win32' }, (t) => {
  const dir = workspace(t);
  const file = path.join(dir, 'value.txt');
  fs.writeFileSync(file, 'original', { mode: 0o640 });
  atomicWriteFileSync(file, 'replacement');
  assert.equal(fs.statSync(file).mode & 0o777, 0o640);
});

test('atomicWriteFileSync honors an explicit mode for a new file', { skip: process.platform === 'win32' }, (t) => {
  const dir = workspace(t);
  const file = path.join(dir, 'value.txt');
  atomicWriteFileSync(file, 'private', { mode: 0o600 });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('safeRemove removes a directory tree', async (t) => {
  const dir = workspace(t);
  const nested = path.join(dir, 'nested', 'deep');
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(nested, 'f'), 'x');
  const result = await safeRemove(path.join(dir, 'nested'));
  assert.equal(result.ok, true);
  assert.equal(fs.existsSync(path.join(dir, 'nested')), false);
});

test('safeRemove does not throw and reports failure', async (t) => {
  const dir = workspace(t);
  const target = path.join(dir, 'busy');
  fs.writeFileSync(target, 'x');
  const logged = [];
  const mocked = t.mock.method(fs.promises, 'rm', () => Promise.reject(Object.assign(new Error('EBUSY'), { code: 'EBUSY' })));
  const result = await safeRemove(target, { log: (t2, error) => logged.push([t2, error.code]) });
  mocked.mock.restore();
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'EBUSY');
  assert.deepEqual(logged, [[target, 'EBUSY']]);
  assert.equal(fs.existsSync(target), true);
});

test('safeRemove retries retryable errors in outer loop without forwarding maxRetries or allowing recursive/force overrides', async (t) => {
  const dir = workspace(t);
  const target = path.join(dir, 'opt-target');
  fs.writeFileSync(target, 'x');
  const seenOptions = [];
  const realRm = fs.promises.rm.bind(fs.promises);
  let transientCalls = 0;
  const mocked = t.mock.method(fs.promises, 'rm', (p, opts) => {
    seenOptions.push(opts);
    transientCalls += 1;
    if (transientCalls <= 2) {
      return Promise.reject(Object.assign(new Error('EBUSY transient'), { code: 'EBUSY' }));
    }
    return realRm(p, opts);
  });
  const result = await safeRemove(target, {
    rmOptions: { maxRetries: 4, retryDelay: 5, recursive: false, force: false },
  });
  mocked.mock.restore();
  assert.equal(result.ok, true);
  assert.equal(transientCalls, 3);
  assert.equal('maxRetries' in seenOptions[0], false);
  assert.equal('retryDelay' in seenOptions[0], false);
  assert.equal(seenOptions[0].recursive, true);
  assert.equal(seenOptions[0].force, true);
  assert.equal(fs.existsSync(target), false);

  // Persistent retryable error stops after 1 + maxRetries attempts.
  const locked = path.join(dir, 'locked');
  fs.writeFileSync(locked, 'x');
  let persistentCalls = 0;
  const mockedPersistent = t.mock.method(fs.promises, 'rm', () => {
    persistentCalls += 1;
    return Promise.reject(Object.assign(new Error('EPERM locked'), { code: 'EPERM' }));
  });
  const failed = await safeRemove(locked, { rmOptions: { maxRetries: 3, retryDelay: 5 } });
  mockedPersistent.mock.restore();
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'EPERM');
  assert.equal(persistentCalls, 4);

  // Non-retryable error fails immediately without retrying.
  let nonRetryCalls = 0;
  const mockedNonRetry = t.mock.method(fs.promises, 'rm', () => {
    nonRetryCalls += 1;
    return Promise.reject(Object.assign(new Error('EACCES denied'), { code: 'EACCES' }));
  });
  const denied = await safeRemove(locked, { rmOptions: { maxRetries: 3, retryDelay: 5 } });
  mockedNonRetry.mock.restore();
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'EACCES');
  assert.equal(nonRetryCalls, 1);
});

test('safeRemoveSync does not throw and reports failure', (t) => {
  const dir = workspace(t);
  const target = path.join(dir, 'busy');
  fs.writeFileSync(target, 'x');
  const mocked = t.mock.method(fs, process.platform === 'win32' ? 'unlinkSync' : 'rmSync', () => { throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); });
  const result = safeRemoveSync(target);
  mocked.mock.restore();
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'EBUSY');
});

test('withOwnedTempDir removes the directory after fn returns', async (t) => {
  workspace(t);
  let leaked;
  const result = await withOwnedTempDir('fs-safe-', (dir) => {
    leaked = dir;
    assert.ok(dir.startsWith(os.tmpdir()));
    fs.writeFileSync(path.join(dir, 'inside'), 'x');
    return 42;
  });
  assert.equal(result, 42);
  assert.equal(fs.existsSync(leaked), false);
});

test('withOwnedTempDir removes the directory when fn throws', async (t) => {
  workspace(t);
  let leaked;
  await assert.rejects(
    withOwnedTempDir('fs-safe-', (dir) => {
      leaked = dir;
      fs.writeFileSync(path.join(dir, 'inside'), 'x');
      throw new Error('boom');
    }),
    /boom/,
  );
  assert.equal(fs.existsSync(leaked), false);
});

test('withOwnedTempDir accepts removal options for late-releasing consumers', async (t) => {
  let leaked;
  await withOwnedTempDir('fs-safe-', (dir) => { leaked = dir; }, { rmOptions: { maxRetries: 2, retryDelay: 1 } });
  assert.equal(fs.existsSync(leaked), false);
});

test('createUniqueDir makes a prefixed directory under the chosen parent', (t) => {
  const parent = workspace(t);
  const dir = createUniqueDir(parent, 'fs-safe-unique-');
  assert.equal(path.dirname(dir), parent);
  assert.ok(path.basename(dir).startsWith('fs-safe-unique-'));
  assert.ok(fs.statSync(dir).isDirectory());
});

test('withOwnedTempDir refuses to delete a path replaced by an outside link', async (t) => {
  const dir = workspace(t);
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'sentinel'), 'keep');
  let leasedDir;
  await withOwnedTempDir('fs-safe-', (leased) => {
    leasedDir = leased;
    fs.rmSync(leased, { recursive: true, force: true });
    fs.symlinkSync(outside, leased, process.platform === 'win32' ? 'junction' : 'dir');
  });
  assert.equal(fs.readFileSync(path.join(outside, 'sentinel'), 'utf8'), 'keep');
  // The guard leaves the planted link untouched; the test reclaims it here (#478).
  fs.unlinkSync(leasedDir);
});

test('atomicWriteFileIfChangedSync and atomicWriteFileIfChanged skip identical writes and update on diff', async (t) => {
  const dir = workspace(t);
  const syncFile = path.join(dir, 'sync.yml');
  assert.equal(atomicWriteFileIfChangedSync(syncFile, 'alpha\n', { encoding: 'utf8' }), true);
  const syncBefore = fs.statSync(syncFile);
  assert.equal(atomicWriteFileIfChangedSync(syncFile, 'alpha\n', { encoding: 'utf8' }), false);
  assert.equal(fs.statSync(syncFile).ino, syncBefore.ino);
  assert.equal(atomicWriteFileIfChangedSync(syncFile, 'beta\n', { encoding: 'utf8' }), true);
  assert.equal(fs.readFileSync(syncFile, 'utf8'), 'beta\n');

  const asyncFile = path.join(dir, 'async.yml');
  assert.equal(await atomicWriteFileIfChanged(asyncFile, 'one\n', { encoding: 'utf8' }), true);
  const asyncBefore = fs.statSync(asyncFile);
  assert.equal(await atomicWriteFileIfChanged(asyncFile, 'one\n', { encoding: 'utf8' }), false);
  assert.equal(fs.statSync(asyncFile).ino, asyncBefore.ino);
  assert.equal(await atomicWriteFileIfChanged(asyncFile, 'two\n', { encoding: 'utf8' }), true);
  assert.equal(fs.readFileSync(asyncFile, 'utf8'), 'two\n');
  assert.deepEqual(strayTemps(dir), []);
});

test('Windows staged removal retries a locked directory without following nested junctions', { skip: process.platform !== 'win32' }, (t) => {
  const dir = workspace(t);
  const tree = path.join(dir, 'tree');
  fs.mkdirSync(tree);
  const other = path.join(dir, 'other');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'marker'), 'keep');
  fs.symlinkSync(other, path.join(tree, 'peer'), 'junction');
  let attempts = 0;
  const io = { ...fs, rmdirSync(target) {
    if (++attempts === 1) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    fs.rmdirSync(target);
  } };
  removeTreeSync(pathToFileURL(tree), { io, maxRetries: 1, retryDelay: 1 });
  assert.equal(attempts, 2);
  assert.equal(fs.existsSync(tree), false);
  assert.equal(fs.readFileSync(path.join(other, 'marker'), 'utf8'), 'keep');
});

test('Windows Electron removes junctions without traversing their targets', { skip: process.platform !== 'win32' }, async (t) => {
  const electron = electronBinary();
  if (!requirePrerequisite(t, electron)) return;
  // The same Node version in node.exe and Electron handles recursive rmSync
  // differently. Exercise the production binary, not just a Node surrogate.
  await withOwnedTempDir('electron-junction-', (root) => {
    const tree = path.join(root, 'runtime');
    const outside = path.join(root, 'other-install');
    const marker = path.join(outside, 'index.js');
    fs.mkdirSync(tree);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(tree, 'object'), 'read only');
    fs.chmodSync(path.join(tree, 'object'), 0o444);
    fs.writeFileSync(marker, 'keep');
    fs.symlinkSync(outside, path.join(tree, 'peer'), 'junction');
    const child = spawnSync(electron.binary, ['-e',
      'require(process.argv[1]).removeTreeSync(process.argv[2])', require.resolve('./fs-safe'), tree,
    ], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, encoding: 'utf8', timeout: 15000 });
    assert.equal(child.status, 0, child.error?.message || child.stderr);
    assert.equal(fs.existsSync(tree), false);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'keep');
  });
});

test('safeRemove and safeRemoveSync unlink junctions/symlinks without deleting external targets', async (t) => {
  const dir = workspace(t);
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const outside = path.join(dir, 'outside-target');
  fs.mkdirSync(outside);
  const sentinel = path.join(outside, 'sentinel.txt');
  fs.writeFileSync(sentinel, 'do-not-delete', 'utf8');

  // Direct junction removal (sync & async)
  const directSyncLink = path.join(dir, 'link-sync');
  fs.symlinkSync(outside, directSyncLink, linkType);
  assert.equal(safeRemoveSync(directSyncLink).ok, true);
  assert.equal(fs.existsSync(directSyncLink), false);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'do-not-delete');

  const directAsyncLink = path.join(dir, 'link-async');
  fs.symlinkSync(outside, directAsyncLink, linkType);
  assert.equal((await safeRemove(directAsyncLink)).ok, true);
  assert.equal(fs.existsSync(directAsyncLink), false);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'do-not-delete');

  // Recursive removal of a container directory holding a nested junction
  const containerSync = path.join(dir, 'container-sync');
  fs.mkdirSync(containerSync);
  fs.writeFileSync(path.join(containerSync, 'local.txt'), 'temp', 'utf8');
  fs.symlinkSync(outside, path.join(containerSync, 'nested-link'), linkType);
  assert.equal(safeRemoveSync(containerSync).ok, true);
  assert.equal(fs.existsSync(containerSync), false);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'do-not-delete');

  const containerAsync = path.join(dir, 'container-async');
  fs.mkdirSync(containerAsync);
  fs.writeFileSync(path.join(containerAsync, 'local.txt'), 'temp', 'utf8');
  fs.symlinkSync(outside, path.join(containerAsync, 'nested-link'), linkType);
  assert.equal((await safeRemove(containerAsync)).ok, true);
  assert.equal(fs.existsSync(containerAsync), false);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'do-not-delete');
});

test('isTempPathFor matches exact atomic temp filenames and rejects lookalikes across random trials', (t) => {
  const dir = workspace(t);
  const specialTarget = path.join(dir, 'desktop+usage[1].(v2).patch.yml');
  const observed = [];
  t.mock.method(fs, 'renameSync', (from) => {
    observed.push(path.basename(from));
    throw new Error('capture-temp-name');
  });
  for (let i = 0; i < 32; i += 1) {
    assert.throws(() => atomicWriteFileSync(specialTarget, `iter-${i}`), /capture-temp-name/);
  }
  assert.equal(observed.length, 32);
  for (const name of observed) {
    assert.equal(isTempPathFor(specialTarget, name), true, `expected generated temp to match: ${name}`);
    assert.equal(isTempPathFor(path.join(dir, 'other.patch.yml'), name), false);
  }

  const target = path.join(dir, 'desktop-usage-panel.patch.yml');
  assert.equal(isTempPathFor(target, 'desktop-usage-panel.patch.yml.tmp'), false);
  assert.equal(isTempPathFor(target, 'desktop-usage-panel.patch.yml.tmp', { includeBareTmp: true }), true);
  for (const bad of [
    '',
    null,
    undefined,
    123,
    'desktop-usage-panel.patch.yml',
    'desktop-usage-panel.patch.yml.bak.tmp',
    'desktop-usage-panel.patch.yml.123.deadbeef.tmp',
    'desktop-usage-panel.patch.yml.123.0123456789ABCDEF.tmp',
    'desktop-usage-panel.patch.yml.123.0123456789abcdef.tmp.bak',
    'desktop-usage-panel.patch.yml.-1.0123456789abcdef.tmp',
    'sub/desktop-usage-panel.patch.yml.123.0123456789abcdef.tmp',
    'sub\\desktop-usage-panel.patch.yml.123.0123456789abcdef.tmp',
    'desktop-usage-panel.patch.yml.user-notes.tmp',
  ]) {
    assert.equal(isTempPathFor(target, bad, { includeBareTmp: true }), false, `must reject: ${String(bad)}`);
  }
});
