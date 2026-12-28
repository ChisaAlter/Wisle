import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chmod, mkdtemp, mkdir, writeFile, readFile, rm, realpath, rename, stat, symlink } from 'node:fs/promises';

// Outside a staged Desktop plugin the Harness peer lives in the vendored tree.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/dsh-error') {
      return { shortCircuit: true, url: new URL('../../deepseek-harness/packages/util/error/src/index.ts', import.meta.url).href };
    }
    return next(specifier, context);
  },
});
const { readWorkspace, hash } = await import('../lib/placement-files.js');
const { originalProject, registerSession, rememberProject, returnProject, scratchDirectory, sessionWorkspace } = await import('../lib/placement-workspace.js');
const { openPlacementStore } = await import('../lib/placement-store.js');
const { confirmActiveSession, prefixDigest } = await import('../lib/placement-receipt.js');
hooks.deregister();

async function project(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'wisle-return-')));
  let journal;
  t.after(async () => {
    // Windows keeps leases.sqlite locked until its database is closed.
    journal?.close();
    await rm(root, { recursive: true, force: true });
  });
  const cwd = join(root, 'original');
  const home = join(root, 'host');
  const stage = join(root, 'stage');
  for (const path of [cwd, home, stage]) await mkdir(path);
  await mkdir(join(cwd, '.git'));
  await writeFile(join(cwd, '.git/HEAD'), 'ref: refs/heads/main\n');
  await writeFile(join(cwd, 'file.txt'), 'old\n');
  await writeFile(join(cwd, 'remove.txt'), 'old\n');
  await writeFile(join(stage, 'file.txt'), 'new\n');
  await mkdir(join(stage, 'folder'));
  await writeFile(join(stage, 'folder/备注.bin'), Buffer.from([0, 255, 128]));
  const source = {
    id: 'workspace', path: cwd, sessionIds: ['old'],
    async attachSession(sid) { this.sessionIds.unshift(sid); },
  };
  const ctx = {
    workspaceRegistry: {
      get: id => id === source.id ? source : undefined,
      list: () => [source],
      resolveByPath: async dir => dir === cwd ? source : undefined,
      create: async () => { throw new Error('must not recreate the original project'); },
    },
  };
  const origin = await rememberProject(ctx, 'old', await readWorkspace(cwd, home), cwd);
  const before = { entityKind: 'session', opId: 'out', entityId: 'old' };
  const snapshotDigest = 'a'.repeat(64);
  const store = openPlacementStore(home);
  try {
    const op = store.reserve(before, 'old', 'FREEZING', { project: origin, snapshotDigest });
    store.finish({ ...before, localGen: 1, state: 'REMOTE_OWNED' }, op, { state: 'REMOTE_OWNED' });
  } finally { store.close(); }
  journal = openPlacementStore(home);
  const entries = (await readWorkspace(stage, home)).entries;
  const workspaceDigest = hash(JSON.stringify(entries.map(({ path, mode, contentBase64 }) => {
    const bytes = Buffer.from(contentBase64, 'base64');
    return { relPath: path, sha256: hash(bytes), bytes: bytes.length, mode };
  })));
  const req = {
    entityKind: 'session', opId: 'back', entityId: 'cloud-key', rawSessionId: 'returned',
    worktreePath: stage, workspaceDigest, returnFrom: { opId: 'out', entityId: 'old', snapshotDigest },
  };
  const saved = originalProject(journal, req);
  assert.deepEqual(saved, origin);
  return { cwd, stage, home, ctx, source, req, journal, restore: (publish) => returnProject(ctx, home, req, saved, publish) };
}

test('return keeps the project id, uncommitted files, Git data and membership across journal restarts', async t => {
  const { cwd, restore, source, ctx } = await project(t);
  assert.equal(await restore(false), cwd);
  assert.equal(await readFile(join(cwd, 'file.txt'), 'utf8'), 'old\n');
  assert.deepEqual(source.sessionIds, ['old']);
  for (let i = 0; i < 2; i++) {
    assert.equal(await restore(true), cwd);
    await registerSession(ctx, cwd, 'returned');
  }
  assert.deepEqual(source.sessionIds, ['returned', 'old']);
  assert.equal(await readFile(join(cwd, 'file.txt'), 'utf8'), 'new\n');
  assert.equal(await readFile(join(cwd, '.git/HEAD'), 'utf8'), 'ref: refs/heads/main\n');
  assert.deepEqual(await readFile(join(cwd, 'folder/备注.bin')), Buffer.from([0, 255, 128]));
  await assert.rejects(readFile(join(cwd, 'remove.txt')), { code: 'ENOENT' });
});

test('freeze binds only an unambiguous project matching the actual session directory', async t => {
  const { cwd, stage, home, ctx, source } = await project(t);
  const snapshot = await readWorkspace(cwd, home);
  await assert.rejects(rememberProject(ctx, 'old', snapshot, stage), { code: 'WORKSPACE_ORIGIN_MISMATCH' });
  ctx.workspaceRegistry.list = () => [source, { ...source, id: 'duplicate' }];
  await assert.rejects(rememberProject(ctx, 'old', snapshot, cwd), { code: 'WORKSPACE_ORIGIN_MISMATCH' });
});

test('return preserves local read permissions and keeps new files private', { skip: process.platform === 'win32' }, async t => {
  const { cwd, restore } = await project(t);
  await chmod(join(cwd, 'file.txt'), 0o640);
  await restore(true);
  assert.equal((await stat(join(cwd, 'file.txt'))).mode & 0o777, 0o640);
  assert.equal((await stat(join(cwd, 'folder/备注.bin'))).mode & 0o777, 0o600);
});

test('return checks the entire working tree before writing and on activation', async t => {
  const { cwd, restore } = await project(t);
  await restore(false);
  await writeFile(join(cwd, 'remove.txt'), 'local edit');
  for (const publish of [false, true]) {
    await assert.rejects(restore(publish), { code: 'WORKSPACE_LOCAL_CHANGES' });
    assert.equal(await readFile(join(cwd, 'file.txt'), 'utf8'), 'old\n');
    assert.equal(await readFile(join(cwd, 'remove.txt'), 'utf8'), 'local edit');
  }
});

test('activation checks the staged bytes again before changing the local tree', async t => {
  const { cwd, stage, restore } = await project(t);
  await restore(false);
  await writeFile(join(stage, 'file.txt'), 'changed after prepare');
  await assert.rejects(restore(true), { code: 'WORKSPACE_DIGEST_MISMATCH' });
  assert.equal(await readFile(join(cwd, 'file.txt'), 'utf8'), 'old\n');
  assert.equal(await readFile(join(cwd, 'remove.txt'), 'utf8'), 'old\n');
});

test('a return resumes after an interrupted activation without reverting published files', async t => {
  const { cwd, restore } = await project(t);
  await restore(false);
  await writeFile(join(cwd, 'file.txt'), 'new\n');
  await restore(true);
  assert.equal(await readFile(join(cwd, 'file.txt'), 'utf8'), 'new\n');
  assert.deepEqual(await readFile(join(cwd, 'folder/备注.bin')), Buffer.from([0, 255, 128]));
  await assert.rejects(readFile(join(cwd, 'remove.txt')), { code: 'ENOENT' });
});

test('a renamed registration, substituted root or mismatched receipt cannot redirect a return', async t => {
  const { cwd, restore, source, journal, req } = await project(t);
  assert.throws(() => originalProject(journal, {
    ...req, returnFrom: { ...req.returnFrom, snapshotDigest: 'b'.repeat(64) },
  }), { code: 'WORKSPACE_ORIGIN_MISMATCH' });
  source.id = 'other';
  await assert.rejects(restore(false), { code: 'WORKSPACE_ORIGIN_MISMATCH' });
  source.id = 'workspace';
  await rename(cwd, cwd + '-saved');
  await mkdir(cwd);
  await assert.rejects(restore(true), { code: 'WORKSPACE_ORIGIN_MISMATCH' });
});

test('return rejects local symlinks before writing a cloud file', async t => {
  const { cwd, restore, home } = await project(t);
  await symlink(home, join(cwd, 'folder'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(restore(true), { code: 'WORKSPACE_UNSAFE_PATH' });
  await assert.rejects(readFile(join(home, '备注.bin')), { code: 'ENOENT' });
});

test('an incoming project without a local origin registers once and verifies its session', async () => {
  const projects = new Map();
  const ctx = { workspaceRegistry: {
    resolveByPath: async cwd => projects.get(cwd),
    async create(cwd) {
      assert.ok(!projects.has(cwd));
      const item = { sessionIds: [], async attachSession(id) { this.sessionIds.push(id); } };
      projects.set(cwd, item);
      return item;
    },
  } };
  for (let i = 0; i < 2; i++) await registerSession(ctx, 'new-worktree', 'session');
  assert.deepEqual(projects.get('new-worktree').sessionIds, ['session']);
});

test('upgrade receipts survive restart and cannot overwrite newer session placement', async t => {
  const home = await mkdtemp(join(tmpdir(), 'wisle-migration-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const migrated = { entityKind: 'session', entityId: 'imported', disposition: 'LOCAL_OWNED', operationId: 'migration', leaseEpoch: 2 };
  const manifest = { idempotencyKey: 'pre-v2', dispositions: [migrated], manifestSha256: hash(JSON.stringify([migrated])) };
  const store = openPlacementStore(home);
  try {
    assert.equal(store.imported(manifest), false);
    assert.deepEqual(store.migrate(manifest), {
      ok: true, idempotent: false, idempotencyKey: 'pre-v2', manifestSha256: manifest.manifestSha256, importedDispositions: 1,
    });
    const request = { entityKind: 'session', entityId: 'imported', opId: 'moved' };
    const op = store.reserve(request, 'imported', 'FREEZING', {});
    store.finish({ ...request, localGen: 3, state: 'REMOTE_OWNED' }, op, {});
  } finally { store.close(); }
  const reopened = openPlacementStore(home);
  try {
    assert.equal(reopened.migrate(manifest).idempotent, true);
    assert.throws(() => reopened.migrate({ ...manifest, manifestSha256: 'b'.repeat(64) }), { code: 'MIGRATION_CONFLICT' });
    const fresh = { ...migrated, entityId: 'fresh' };
    const next = [migrated, fresh];
    const receipt = reopened.migrate({ dispositions: next, idempotencyKey: 'follow-up', manifestSha256: hash(JSON.stringify(next)) });
    assert.equal(receipt.importedDispositions, 2);
    assert.equal(reopened.owner('session', 'fresh').state, 'ACTIVE');
    assert.deepEqual(reopened.owner('session', 'imported'), {
      id: 'moved', entity: 'imported', kind: 'session', state: 'REMOTE_OWNED', generation: 3,
    });
  } finally { reopened.close(); }
});

test('a scratch session preserves the host path alias and never exports the shared directory', async (t) => {
  const { ctx, cwd, home } = await project(t);
  const alias = join(home, '..', 'alias');
  const scratch = join(home, 'no-workspace');
  await mkdir(scratch);
  await symlink(home, alias, 'dir');
  await writeFile(join(scratch, 'another-session.txt'), 'do not export');
  const controller = { scratchCwd: join(alias, 'no-workspace') };
  ctx.get = key => key === 'workspaceController' ? controller : undefined;
  assert.equal(await scratchDirectory(ctx, home), controller.scratchCwd);
  assert.equal(await sessionWorkspace(ctx, home, scratch), undefined);
  assert.equal(await sessionWorkspace(ctx, home, controller.scratchCwd), undefined);
  assert.equal((await sessionWorkspace(ctx, home, cwd)).entries.some(e => e.path === 'file.txt'), true);
  controller.scratchCwd = join(home, 'unsafe');
  await symlink(cwd, controller.scratchCwd, 'dir');
  await assert.rejects(sessionWorkspace(ctx, home, cwd), { code: 'WORKSPACE_UNSAFE_PATH' });
});

test('activation can append events but cannot replace the imported history or change its origin', async () => {
  const id = 'exact';
  const log = {
    header: { version: 4, id, createdAt: 4, cwd: '/original' }, inheritedEventCount: 0,
    events: [{ seq: 0, type: 'user/message', data: { id: 'initial' } }],
  };
  const proof = { targetThroughSeq: 0, prefixDigest: prefixDigest(log, 0) };
  const controller = {
    async resolveAgent(sessionId) {
      assert.equal(sessionId, id);
      if (log.events.length === 1) log.events.push({ seq: 1, type: 'session/end-seed', data: {} });
      return { agent: { id } };
    },
  };
  let closed = 0;
  const ctx = {
    get: key => key === 'sessionController' ? controller : undefined,
    sessionPersistence: {
      async flush() {},
      async open(sessionId, mode) {
        assert.deepEqual([sessionId, mode], [id, 'read']);
        return { ...log, async read() { return log; }, async close() { closed++; } };
      },
    },
  };
  const verify = (receipt = proof) => confirmActiveSession(ctx, 'session', id, receipt);
  await verify();
  assert.equal(log.events.length, 2);
  assert.equal(closed, 1);
  const conflict = { code: 'SESSION_LOG_CONFLICT' };
  await assert.rejects(verify({ targetThroughSeq: 0 }), conflict);
  log.header.cwd = '/changed';
  await assert.rejects(verify(), conflict);
  log.header.cwd = '/original';
  log.events[0].data.id = 'replaced';
  await assert.rejects(verify(), conflict);
  log.events.length = 0;
  await assert.rejects(verify(), conflict);
  controller.resolveAgent = async () => ({ agent: { id: 'wrong' } });
  await assert.rejects(verify(), { code: 'SESSION_NOT_READY' });
  controller.resolveAgent = async () => ({ error: 'not ready' });
  await assert.rejects(verify(), { code: 'SESSION_NOT_READY' });
});
