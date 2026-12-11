import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ACP_SEED_REF_PREFIX,
  DEFAULT_MAX_DIRTY_BYTES,
  DEFAULT_MAX_DIRTY_FILES,
  createTaskCheckout,
  removeTaskCheckout,
} from '../lib/isolation.js';
import { createTaskStore } from '../lib/tasks.js';
import { createAcpAgentsManager } from '../lib/index.js';
import { AcpSessionConnection } from '../lib/acp-session.js';
import { saveAgentsConfig } from '../lib/presets.js';

function initRepo(prefix = 'acp-wt-seed-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const git = (...args) => execFileSync(
    'git',
    ['-c', 'core.autocrlf=false', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { cwd: dir, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(dir, 'tracked.txt'), 'committed-v1\n');
  fs.writeFileSync(path.join(dir, 'to-delete.txt'), 'delete-me\n');
  fs.writeFileSync(path.join(dir, 'old-name.txt'), 'rename-me\n');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  return { dir, git };
}

test('createTaskCheckout working-tree snapshots dirty edits, deletions, renames, and untracked files without polluting parent or leaving seed refs', async () => {
  const { dir, git } = initRepo('acp-wt-dirty-');
  try {
    // Prepare dirty working tree: tracked edit, deletion, staged rename, untracked file, and excluded worktrees dirs
    fs.writeFileSync(path.join(dir, 'tracked.txt'), 'uncommitted-v2\n');
    fs.unlinkSync(path.join(dir, 'to-delete.txt'));
    git('mv', 'old-name.txt', 'new-name.txt');
    fs.mkdirSync(path.join(dir, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'nested', 'untracked.txt'), 'fresh-untracked\n');
    fs.mkdirSync(path.join(dir, '.agents', 'worktrees', 'other'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.agents', 'worktrees', 'other', 'skip.txt'), 'must-not-copy\n');

    const headBefore = git('rev-parse', 'HEAD').trim();
    const statusBefore = git('status', '--porcelain', '--untracked-files=all');

    // Backward-compatible default ('head') with AbortSignal 3rd arg still ignores uncommitted edits
    const headCheckout = await createTaskCheckout(dir, 'head-compat', new AbortController().signal);
    assert.equal(headCheckout.worktreeBase, 'head');
    assert.equal(headCheckout.baseCommit, headBefore);
    assert.equal(fs.readFileSync(path.join(headCheckout.cwd, 'tracked.txt'), 'utf8'), 'committed-v1\n');
    assert.equal(fs.existsSync(path.join(headCheckout.cwd, 'nested', 'untracked.txt')), false);

    // working-tree snapshot captures all dirty changes and untracked files
    const wtCheckout = await createTaskCheckout(dir, 'dirty-snap', {
      worktree_base: 'working-tree',
      signal: new AbortController().signal,
    });
    assert.equal(wtCheckout.worktreeBase, 'working-tree');
    assert.equal(wtCheckout.headCommit, headBefore);
    assert.notEqual(wtCheckout.baseCommit, headBefore);
    assert.equal(wtCheckout.seedCommit, wtCheckout.baseCommit);
    assert.equal(wtCheckout.seedRefCleaned, true);
    assert.ok(wtCheckout.includedDirtyFiles >= 3);
    assert.ok(wtCheckout.includedDirtyBytes > 0);

    // Verify snapshot contents inside isolated checkout
    assert.equal(fs.readFileSync(path.join(wtCheckout.cwd, 'tracked.txt'), 'utf8'), 'uncommitted-v2\n');
    assert.equal(fs.existsSync(path.join(wtCheckout.cwd, 'to-delete.txt')), false);
    assert.equal(fs.existsSync(path.join(wtCheckout.cwd, 'old-name.txt')), false);
    assert.equal(fs.readFileSync(path.join(wtCheckout.cwd, 'new-name.txt'), 'utf8'), 'rename-me\n');
    assert.equal(fs.readFileSync(path.join(wtCheckout.cwd, 'nested', 'untracked.txt'), 'utf8'), 'fresh-untracked\n');
    assert.equal(fs.existsSync(path.join(wtCheckout.cwd, '.agents', 'worktrees', 'other', 'skip.txt')), false);
    assert.equal(fs.existsSync(path.join(wtCheckout.cwd, '.agent-worktrees')), false);

    // Seed ref was cleaned up after checkout; parent HEAD, index, and working tree are untouched
    const refs = git('show-ref');
    assert.doesNotMatch(refs, new RegExp(ACP_SEED_REF_PREFIX.replaceAll('/', '\\/')));
    assert.equal(git('rev-parse', 'HEAD').trim(), headBefore);
    const expectedStatus = statusBefore
      .split('\n')
      .filter((line) => !line.includes('.agents/worktrees/'))
      .join('\n');
    assert.equal(git('status', '--porcelain', '--untracked-files=all'), expectedStatus);
    assert.equal(fs.readFileSync(path.join(dir, '.agents', 'worktrees', 'other', 'skip.txt'), 'utf8'), 'must-not-copy\n');

    // Child edit stays isolated from parent
    fs.writeFileSync(path.join(wtCheckout.cwd, 'tracked.txt'), 'child-only-edit\n');
    assert.equal(fs.readFileSync(path.join(dir, 'tracked.txt'), 'utf8'), 'uncommitted-v2\n');

    assert.equal(await removeTaskCheckout(wtCheckout.repositoryRoot, wtCheckout.cwd), true);
    assert.equal(await removeTaskCheckout(headCheckout.repositoryRoot, headCheckout.cwd), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createTaskCheckout working-tree enforces dirty file/byte caps, rejects nested .git, and neutralizes repo hooks/filters', async () => {
  assert.equal(DEFAULT_MAX_DIRTY_FILES, 500);
  assert.equal(DEFAULT_MAX_DIRTY_BYTES, 20 * 1024 * 1024);

  const { dir, git } = initRepo('acp-wt-limits-');
  try {
    // 1) File count cap rejection
    fs.writeFileSync(path.join(dir, 'u1.txt'), 'a');
    fs.writeFileSync(path.join(dir, 'u2.txt'), 'b');
    fs.writeFileSync(path.join(dir, 'u3.txt'), 'c');
    await assert.rejects(
      createTaskCheckout(dir, 'too-many', { worktree_base: 'working-tree', maxDirtyFiles: 2 }),
      (err) => err?.code === 'WORKTREE_DIRTY_TOO_LARGE' && /safety limits/i.test(err.message),
    );
    assert.equal(fs.existsSync(path.join(dir, '.agent-worktrees', 'too-many')), false);
    assert.doesNotMatch(git('show-ref'), /refs\/wisle\/acp-seed\//);

    // 2) Byte size cap rejection
    fs.writeFileSync(path.join(dir, 'u1.txt'), 'x'.repeat(2048));
    await assert.rejects(
      createTaskCheckout(dir, 'too-big', { worktree_base: 'working-tree', maxDirtyBytes: 1024 }),
      (err) => err?.code === 'WORKTREE_DIRTY_TOO_LARGE' && /safety limits/i.test(err.message),
    );
    assert.equal(fs.existsSync(path.join(dir, '.agent-worktrees', 'too-big')), false);
    assert.doesNotMatch(git('show-ref'), /refs\/wisle\/acp-seed\//);

    // 3) Malicious repo filter must not execute during working-tree seeding or checkout
    const marker = path.join(dir, 'filter-ran.txt');
    const escapedMarker = marker.replaceAll('\\', '/');
    git('config', 'filter.evil.clean', `node -e "require('node:fs').writeFileSync(${JSON.stringify(escapedMarker)}, 'pwned')"`);
    git('config', 'filter.evil.smudge', `node -e "require('node:fs').writeFileSync(${JSON.stringify(escapedMarker)}, 'pwned')"`);
    git('config', 'filter.evil.required', 'true');
    fs.writeFileSync(path.join(dir, '.gitattributes'), '*.txt filter=evil\n');
    const safeCheckout = await createTaskCheckout(dir, 'filter-safe', { worktree_base: 'working-tree' });
    assert.equal(fs.existsSync(marker), false, 'repo filter driver must never execute');
    assert.equal(await removeTaskCheckout(safeCheckout.repositoryRoot, safeCheckout.cwd), true);

    // 4) Nested .git repo rejected fail-closed
    const nestedRepo = path.join(dir, 'nested-sub');
    fs.mkdirSync(nestedRepo, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: nestedRepo, windowsHide: true });
    fs.writeFileSync(path.join(nestedRepo, 'inner.txt'), 'inner\n');
    await assert.rejects(
      createTaskCheckout(dir, 'nested-git', { worktree_base: 'working-tree' }),
      /nested git repository|submodule/i,
    );

    // 5) Invalid worktree_base rejected
    await assert.rejects(
      createTaskCheckout(dir, 'bad-mode', { worktree_base: 'invalid' }),
      /worktree_base/i,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tasks.js + delegation-runner unify working-tree checkout, followup metadata, and failed-start rollback', async (t) => {
  const { dir: repo, git } = initRepo('acp-wt-e2e-');
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-wt-store-'));
  const storeFile = path.join(storeDir, 'agents.json');
  try {
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'dirty-e2e\n');
    fs.writeFileSync(path.join(repo, 'extra.txt'), 'untracked-e2e\n');

    // 1) tasks.prepareCheckout + followup preserves worktreeBase & headCommit
    const history = [];
    const parent = {
      id: 'parent-1',
      status: 'idle',
      inbox: { nextTurn: [], nextStep: [], remove() {} },
      session: {
        id: 'parent-1',
        header: { cwd: repo },
        snapshotEvents: () => history,
        append: (type, data) => history.push({ type, data, seq: history.length }),
      },
      followup() {},
      steer() {},
    };
    const ctx = {
      agents: new Map([[parent.id, parent]]),
      logger: { warn() {} },
      sessionQuery: { observeSession: async () => ({ events: [], [Symbol.dispose]() {} }) },
      subagents: { sendMessage: async () => 'ok', listChildren: async () => [], drainChildren: async () => {} },
      get(name) { return this[name]; },
    };
    const store = createTaskStore(ctx, storeFile);
    const prepared = await store.prepareCheckout(repo, 'task-unified', { worktree_base: 'working-tree' });
    assert.equal(prepared.worktreeBase, 'working-tree');
    assert.equal(fs.readFileSync(path.join(prepared.cwd, 'extra.txt'), 'utf8'), 'untracked-e2e\n');

    const t1 = store.begin(parent, { childId: 'c-1', agentName: 'A', model: 'm', delivery: 'caller', ...prepared });
    await store.finish(parent, t1, { stopReason: 'completed', output: [] });
    await store.followup(parent, 'c-1', 'next step', new AbortController().signal);
    const t2 = store.latest(parent.id, 'c-1');
    assert.equal(t2.worktreeBase, 'working-tree');
    assert.equal(t2.headCommit, prepared.headCommit);
    assert.equal(t2.baseCommit, prepared.baseCommit);
    assert.equal(await store.cleanupCheckout(prepared.repositoryRoot, prepared.cwd, prepared), true);

    // 2) delegation-runner end-to-end working-tree + rollback on activation failure + validation
    saveAgentsConfig([{ id: 'wt-agent', name: 'WT', enabled: true, allowAsSubagent: true, command: process.execPath, models: [{ id: 'default' }] }], storeFile);
    t.mock.method(AcpSessionConnection.prototype, 'ensureReady', async function () {
      this.api = { getConfigOptions: async () => [], setSessionModel: async () => {} };
    });
    t.mock.method(AcpSessionConnection.prototype, 'close', async () => {});

    let seenChildCwd = null;
    const manager = createAcpAgentsManager({
      sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) },
      approval: { policyOf: () => 'never' },
      subagents: {
        getProvider: () => ({}),
        resolveMaxDepth: () => 2,
        startActivation: async ({ environment }) => {
          seenChildCwd = environment.cwd;
          assert.equal(fs.readFileSync(path.join(environment.cwd, 'tracked.txt'), 'utf8'), 'dirty-e2e\n');
          assert.equal(fs.readFileSync(path.join(environment.cwd, 'extra.txt'), 'utf8'), 'untracked-e2e\n');
          throw new Error('simulated activation rejection');
        },
      },
    }, { storeFile });

    try {
      await assert.rejects(
        manager.delegate({ agent: 'wt-agent', prompt: 'work', isolation: 'shared', worktree_base: 'working-tree' }, parent, new AbortController().signal),
        /worktree_base requires isolation="worktree"/,
      );

      await assert.rejects(
        manager.delegate({ agent: 'wt-agent', prompt: 'work', isolation: 'worktree', worktree_base: 'working-tree' }, parent, new AbortController().signal),
        /simulated activation rejection/,
      );
      assert.ok(seenChildCwd, 'working-tree checkout should have been prepared before activation');
      assert.equal(fs.existsSync(seenChildCwd), false, 'failed activation must roll back working-tree checkout');
      assert.doesNotMatch(git('show-ref'), /refs\/wisle\/acp-seed\//, 'failed activation must leave zero seed refs');
      assert.doesNotMatch(git('worktree', 'list', '--porcelain'), /\.agent-worktrees/);
    } finally {
      await manager.dispose();
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});
