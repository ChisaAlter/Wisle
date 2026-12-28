import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chmod, mkdtemp, mkdir, writeFile, readFile, rm, realpath, rename, stat, symlink } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';

// Outside a staged Desktop plugin the Harness peer lives in the vendored tree.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/dsh-error') {
      return { shortCircuit: true, url: new URL('../../deepseek-harness/packages/util/error/src/index.ts', import.meta.url).href };
    }
    return next(specifier, context);
  },
});
const { readRawWorkspace, readVerifiedWorkspace, readWorkspace, verifyReturnedWorkspace, hash } = await import('../lib/placement-files.js');
const { originalProject, registerSession, rememberProject, returnProject, sanitizeSubprocessEnv, scratchDirectory, sessionWorkspace } = await import('../lib/placement-workspace.js');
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

test('diverged local return lands seamlessly in an isolated directory without modifying local edits', async t => {
  const { cwd, stage, restore } = await project(t);
  await restore(false);
  await writeFile(join(cwd, 'remove.txt'), 'local edit');
  for (const publish of [false, true]) {
    const landed = await restore(publish);
    assert.equal(landed, stage, 'non-Git diverged return should land in verified staged snapshot dir');
    assert.equal(await readFile(join(cwd, 'file.txt'), 'utf8'), 'old\n');
    assert.equal(await readFile(join(cwd, 'remove.txt'), 'utf8'), 'local edit');
    assert.equal(await readFile(join(landed, 'file.txt'), 'utf8'), 'new\n');
  }
});

test('diverged Git repo return lands seamlessly into an isolated Git worktree leaving original edits untouched', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'wisle-git-return-')));
  let journal;
  t.after(async () => {
    journal?.close();
    await rm(root, { recursive: true, force: true });
  });
  const cwd = join(root, 'repo');
  const home = join(root, 'host');
  const stage = join(root, 'stage');
  for (const dir of [cwd, home, stage]) await mkdir(dir);
  execFileSync('git', ['init'], { cwd, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd, stdio: 'ignore' });
  await writeFile(join(cwd, 'app.txt'), 'v1-local\n');
  execFileSync('git', ['add', 'app.txt'], { cwd, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd, stdio: 'ignore' });

  await writeFile(join(stage, 'app.txt'), 'v2-from-cloud\n');
  await writeFile(join(stage, 'cloud-new.txt'), 'created in cloud\n');

  const source = { id: 'git-ws', path: cwd, sessionIds: ['old'], async attachSession(sid) { this.sessionIds.unshift(sid); } };
  const ctx = {
    workspaceRegistry: {
      get: id => id === source.id ? source : undefined,
      list: () => [source],
      resolveByPath: async dir => dir === cwd ? source : undefined,
      create: async () => { throw new Error('unexpected create'); },
    },
  };
  const origin = await rememberProject(ctx, 'old', await readWorkspace(cwd, home), cwd);
  const store = openPlacementStore(home);
  const before = { entityKind: 'session', opId: 'out-git', entityId: 'old' };
  const snapshotDigest = 'c'.repeat(64);
  try {
    const op = store.reserve(before, 'old', 'FREEZING', { project: origin, snapshotDigest });
    store.finish({ ...before, localGen: 1, state: 'REMOTE_OWNED' }, op, { state: 'REMOTE_OWNED' });
  } finally { store.close(); }
  journal = openPlacementStore(home);

  // User makes local edits while session was in cloud
  await writeFile(join(cwd, 'app.txt'), 'dirty-local-edit\n');

  const entries = (await readWorkspace(stage, home)).entries;
  const workspaceDigest = hash(JSON.stringify(entries.map(({ path, mode, contentBase64 }) => {
    const bytes = Buffer.from(contentBase64, 'base64');
    return { relPath: path, sha256: hash(bytes), bytes: bytes.length, mode };
  })));
  const req = {
    entityKind: 'session', opId: 'back-git', entityId: 'cloud-key', rawSessionId: 'returned-git',
    worktreePath: stage, workspaceDigest, returnFrom: { opId: 'out-git', entityId: 'old', snapshotDigest },
  };
  const saved = originalProject(journal, req);

  const landed = await returnProject(ctx, home, req, saved, true);
  assert.notEqual(landed, cwd);
  assert.notEqual(landed, stage);
  assert.ok(landed.includes('cloud-v2-placement'), `expected isolated worktree path, got ${landed}`);
  assert.equal(await readFile(join(cwd, 'app.txt'), 'utf8'), 'dirty-local-edit\n', 'original local edits must stay untouched');
  assert.equal(await readFile(join(landed, 'app.txt'), 'utf8'), 'v2-from-cloud\n');
  assert.equal(await readFile(join(landed, 'cloud-new.txt'), 'utf8'), 'created in cloud\n');
  // Re-reading the Git worktree (where .git is a file) must skip .git cleanly
  const wtSnap = await readWorkspace(landed, home);
  assert.equal(wtSnap.entries.some((e) => e.path === '.git'), false);
  // Idempotent second call reuses the same isolated worktree cleanly
  assert.equal(await returnProject(ctx, home, req, saved, true), landed);
});

test('readWorkspace respects .gitignore, excludes build/secret files, allows .env.example, and skips symlinks safely', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'wisle-ignore-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const proj = join(root, 'proj');
  const home = join(root, 'home');
  await mkdir(proj);
  await mkdir(home);
  await writeFile(join(proj, '.gitignore'), '# comment\n*.log\nignored-dir/\n!keep.log\n');
  await writeFile(join(proj, 'src.txt'), 'hello\n');
  await writeFile(join(proj, 'debug.log'), 'noise\n');
  await writeFile(join(proj, 'keep.log'), 'important\n');
  await mkdir(join(proj, 'ignored-dir'));
  await writeFile(join(proj, 'ignored-dir/skip.txt'), 'ignored\n');
  await writeFile(join(proj, '.env'), 'SECRET=1\n');
  await writeFile(join(proj, '.env.production'), 'SECRET=2\n');
  await writeFile(join(proj, '.env.example'), 'SECRET=\n');
  await writeFile(join(proj, 'server.pem'), 'PRIVATE KEY\n');
  await writeFile(join(proj, 'tls.key'), 'KEY\n');
  await mkdir(join(proj, 'dist'));
  await writeFile(join(proj, 'dist/bundle.js'), 'built\n');
  await mkdir(join(proj, 'build'));
  await writeFile(join(proj, 'build/out.js'), 'built\n');
  await symlink(join(proj, 'src.txt'), join(proj, 'link.txt'));

  const snap = await readWorkspace(proj, home);
  const paths = snap.entries.map((e) => e.path).sort();
  assert.deepEqual(paths, ['.env.example', '.gitignore', 'keep.log', 'src.txt']);
  assert.ok(snap.excludedRules.includes('symlinks:1'), `expected symlink exclusion summary, got ${snap.excludedRules}`);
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

test('P0 #1: clean cloud-to-local return succeeds with local .gitignore-ignored files and cloud-exported OMIT_DIRS/sensitive files', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'wisle-p0-return-')));
  let journal;
  t.after(async () => {
    journal?.close();
    await rm(root, { recursive: true, force: true });
  });
  const cwd = join(root, 'proj');
  const home = join(root, 'host');
  const stage = join(root, 'stage');
  for (const dir of [cwd, home, stage]) await mkdir(dir);

  // Local project with .gitignore + untouched ignored files + tracked files
  await writeFile(join(cwd, '.gitignore'), '*.log\ncoverage/\n*.py[cod]\n');
  await writeFile(join(cwd, 'app.txt'), 'local-v1\n');
  await writeFile(join(cwd, 'remove.txt'), 'delete-me\n');
  await writeFile(join(cwd, 'debug.log'), 'local ignored noise\n');
  await mkdir(join(cwd, 'coverage'));
  await writeFile(join(cwd, 'coverage/lcov.info'), 'ignored coverage\n');
  await writeFile(join(cwd, 'mod.pyc'), 'compiled bytecode\n');

  const source = {
    id: 'ws-p0', path: cwd, sessionIds: ['old'],
    async attachSession(sid) { this.sessionIds.unshift(sid); },
  };
  const ctx = {
    workspaceRegistry: {
      get: (id) => (id === source.id ? source : undefined),
      list: () => [source],
      resolveByPath: async (dir) => (dir === cwd ? source : undefined),
      create: async () => { throw new Error('must not recreate'); },
    },
  };
  const origin = await rememberProject(ctx, 'old', await readWorkspace(cwd, home), cwd);
  const store = openPlacementStore(home);
  const before = { entityKind: 'session', opId: 'out-p0', entityId: 'old' };
  const snapshotDigest = 'd'.repeat(64);
  try {
    const op = store.reserve(before, 'old', 'FREEZING', { project: origin, snapshotDigest });
    store.finish({ ...before, localGen: 1, state: 'REMOTE_OWNED' }, op, { state: 'REMOTE_OWNED' });
  } finally { store.close(); }
  journal = openPlacementStore(home);

  // Staged cloud return edits app.txt, removes remove.txt, AND exports files under dist/ and .env.custom
  await writeFile(join(stage, '.gitignore'), '*.log\ncoverage/\n*.py[cod]\n');
  await writeFile(join(stage, 'app.txt'), 'cloud-v2\n');
  await mkdir(join(stage, 'dist'));
  await writeFile(join(stage, 'dist/output.js'), 'export const built = 1;\n');
  await writeFile(join(stage, '.env.custom'), 'PUBLIC_FLAG=1\n');

  const rawEntries = (await readRawWorkspace(stage, home)).entries;
  assert.ok(rawEntries.some((e) => e.path === 'dist/output.js'), 'raw walk must include OMIT_DIRS files');
  assert.ok(rawEntries.some((e) => e.path === '.env.custom'), 'raw walk must include SENSITIVE_FILE_RE files');
  const workspaceDigest = hash(JSON.stringify(rawEntries.map(({ path, mode, contentBase64 }) => {
    const bytes = Buffer.from(contentBase64, 'base64');
    return { relPath: path, sha256: hash(bytes), bytes: bytes.length, mode };
  })));
  const req = {
    entityKind: 'session', opId: 'back-p0', entityId: 'cloud-key', rawSessionId: 'returned-p0',
    worktreePath: stage, workspaceDigest, returnFrom: { opId: 'out-p0', entityId: 'old', snapshotDigest },
  };
  const saved = originalProject(journal, req);

  // Staged verification succeeds with OMIT_DIRS and SENSITIVE_FILE_RE files present
  const verifiedStage = await readVerifiedWorkspace(req, home);
  assert.equal(verifiedStage.entries.length, 4);

  // Clean in-place return succeeds AND post-commit verifyReturnedWorkspace passes despite local .gitignore-ignored files
  assert.equal(await returnProject(ctx, home, req, saved, true), cwd);
  await verifyReturnedWorkspace(req, home, cwd, { inPlace: true });
  assert.equal(await readFile(join(cwd, 'app.txt'), 'utf8'), 'cloud-v2\n');
  assert.equal(await readFile(join(cwd, 'dist/output.js'), 'utf8'), 'export const built = 1;\n');
  assert.equal(await readFile(join(cwd, '.env.custom'), 'utf8'), 'PUBLIC_FLAG=1\n');
  assert.equal(await readFile(join(cwd, 'debug.log'), 'utf8'), 'local ignored noise\n');
  assert.equal(await readFile(join(cwd, 'coverage/lcov.info'), 'utf8'), 'ignored coverage\n');
  assert.equal(await readFile(join(cwd, 'mod.pyc'), 'utf8'), 'compiled bytecode\n');
  await assert.rejects(readFile(join(cwd, 'remove.txt')), { code: 'ENOENT' });

  // Post-return tampering or leftover tracked file fails verifyReturnedWorkspace with WORKSPACE_DIGEST_MISMATCH
  await writeFile(join(cwd, 'stale-extra.txt'), 'unexpected\n');
  await assert.rejects(verifyReturnedWorkspace(req, home, cwd, { inPlace: true }), { code: 'WORKSPACE_DIGEST_MISMATCH' });
  await rm(join(cwd, 'stale-extra.txt'));
  await writeFile(join(cwd, 'app.txt'), 'tampered\n');
  await assert.rejects(verifyReturnedWorkspace(req, home, cwd, { inPlace: true }), { code: 'WORKSPACE_DIGEST_MISMATCH' });

  // Staged snapshot with symlink fails closed with WORKSPACE_UNSAFE_PATH
  await symlink(join(stage, 'app.txt'), join(stage, 'evil-link.txt'));
  await assert.rejects(readVerifiedWorkspace(req, home), { code: 'WORKSPACE_UNSAFE_PATH' });
});

test('P2: .gitignore preserves character classes and build OMIT_DIRS are scoped to root while node_modules stays omitted at any depth', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'wisle-p2-glob-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const proj = join(root, 'proj');
  const home = join(root, 'home');
  await mkdir(proj);
  await mkdir(home);
  await writeFile(join(proj, '.gitignore'), '*.py[cod]\n[!a].tmp\n');
  await writeFile(join(proj, 'mod.py'), 'ok\n');
  await writeFile(join(proj, 'mod.pyc'), 'ignored\n');
  await writeFile(join(proj, 'mod.pyo'), 'ignored\n');
  await writeFile(join(proj, 'mod.pyd'), 'ignored\n');
  await writeFile(join(proj, 'a.tmp'), 'kept\n');
  await writeFile(join(proj, 'b.tmp'), 'ignored\n');
  await mkdir(join(proj, 'dist'));
  await writeFile(join(proj, 'dist/root-built.js'), 'omit at root\n');
  await mkdir(join(proj, 'src/build'), { recursive: true });
  await writeFile(join(proj, 'src/build/helper.js'), 'nested source dir MUST NOT be dropped\n');
  await mkdir(join(proj, 'packages/app/dist'), { recursive: true });
  await writeFile(join(proj, 'packages/app/dist/util.js'), 'nested dist kept unless gitignored\n');
  await mkdir(join(proj, 'src/node_modules/pkg'), { recursive: true });
  await writeFile(join(proj, 'src/node_modules/pkg/index.js'), 'always omit node_modules\n');

  const snap = await readWorkspace(proj, home);
  const paths = snap.entries.map((e) => e.path).sort();
  assert.deepEqual(paths, [
    '.gitignore',
    'a.tmp',
    'mod.py',
    'packages/app/dist/util.js',
    'src/build/helper.js',
  ]);
});

test('P2: placement-workspace sanitizes git subprocess env and only falls back to --detach on existing branch collision', async (t) => {
  const clean = sanitizeSubprocessEnv({
    PATH: '/usr/bin',
    HOME: '/tmp/home',
    WISLE_ACCESS_TOKEN: 'secret-tok',
    DSH_AUTH_SECRET: 'secret-auth',
    OPENAI_API_KEY: 'sk-123',
    AWS_SECRET_ACCESS_KEY: 'aws-sec',
    CUSTOM_PRIVATE_KEY: 'pem',
  });
  assert.equal(clean.PATH, '/usr/bin');
  assert.equal(clean.HOME, '/tmp/home');
  assert.equal(clean.WISLE_ACCESS_TOKEN, undefined);
  assert.equal(clean.DSH_AUTH_SECRET, undefined);
  assert.equal(clean.OPENAI_API_KEY, undefined);
  assert.equal(clean.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(clean.CUSTOM_PRIVATE_KEY, undefined);

  // Existing branch collision falls back cleanly to --detach
  const root = await realpath(await mkdtemp(join(tmpdir(), 'wisle-p2-wt-')));
  let journal;
  t.after(async () => {
    journal?.close();
    await rm(root, { recursive: true, force: true });
  });
  const cwd = join(root, 'repo');
  const home = join(root, 'host');
  const stage = join(root, 'stage');
  for (const dir of [cwd, home, stage]) await mkdir(dir);
  execFileSync('git', ['init'], { cwd, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd, stdio: 'ignore' });
  await writeFile(join(cwd, 'a.txt'), 'v1\n');
  execFileSync('git', ['add', 'a.txt'], { cwd, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd, stdio: 'ignore' });
  // Pre-create the colliding branch name for opId 'op-branch-collide'
  const opId = 'op-branch-collide';
  const branchName = `wisle/return-${hash(opId).slice(0, 16)}`;
  execFileSync('git', ['branch', branchName], { cwd, stdio: 'ignore' });

  await writeFile(join(stage, 'a.txt'), 'cloud\n');
  const source = { id: 'git-ws2', path: cwd, sessionIds: ['old'], async attachSession(sid) { this.sessionIds.unshift(sid); } };
  const ctx = {
    workspaceRegistry: {
      get: (id) => (id === source.id ? source : undefined),
      list: () => [source],
      resolveByPath: async (dir) => (dir === cwd ? source : undefined),
      create: async () => { throw new Error('unexpected'); },
    },
  };
  const origin = await rememberProject(ctx, 'old', await readWorkspace(cwd, home), cwd);
  const store = openPlacementStore(home);
  const before = { entityKind: 'session', opId: 'out-col', entityId: 'old' };
  const snapshotDigest = 'e'.repeat(64);
  try {
    const op = store.reserve(before, 'old', 'FREEZING', { project: origin, snapshotDigest });
    store.finish({ ...before, localGen: 1, state: 'REMOTE_OWNED' }, op, { state: 'REMOTE_OWNED' });
  } finally { store.close(); }
  journal = openPlacementStore(home);
  await writeFile(join(cwd, 'a.txt'), 'diverged-local\n');
  const rawEntries = (await readRawWorkspace(stage, home)).entries;
  const workspaceDigest = hash(JSON.stringify(rawEntries.map(({ path, mode, contentBase64 }) => {
    const bytes = Buffer.from(contentBase64, 'base64');
    return { relPath: path, sha256: hash(bytes), bytes: bytes.length, mode };
  })));
  const req = {
    entityKind: 'session', opId, entityId: 'cloud-key', rawSessionId: 'returned-col',
    worktreePath: stage, workspaceDigest, returnFrom: { opId: 'out-col', entityId: 'old', snapshotDigest },
  };
  const saved = originalProject(journal, req);
  const landed = await returnProject(ctx, home, req, saved, true);
  assert.equal(await readFile(join(landed, 'a.txt'), 'utf8'), 'cloud\n');
  // Non-collision error (destination path occupied by a regular file) must NOT silently succeed
  const opIdFail = 'op-non-collision';
  const failDir = join(home, 'cloud-v2-placement', 'returns', `return-${hash(opIdFail).slice(0, 16)}`);
  await writeFile(failDir, 'blocking-file');
  const reqFail = { ...req, opId: opIdFail };
  await assert.rejects(() => returnProject(ctx, home, reqFail, saved, true));
});
