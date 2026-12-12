'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { readPin, writePin } = require('./harness-upstream');
const { parseSyncArgs, syncHarness, BACKUP_REF, STATE_RELATIVE } = require('./harness-sync');
const {
  DESKTOP_PACKAGES,
  COMPOSITION_ROWS,
  FORK_FILE_MARKERS,
  assertDesktopForks,
} = require('./harness-desktop-forks');
const { classifyWisleDryRun } = require('./harness-triage');
const { runSyncUpstream } = require('../../scripts/sync-upstream');

// Keep git fixtures hermetic: no global insteadOf rewrites or system config.
process.env.GIT_CONFIG_GLOBAL = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-git-isolation-')), 'gitconfig');
fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '');
// 模块级隔离目录由文件级钩子回收（#478）。
test.after(() => fs.rmSync(path.dirname(process.env.GIT_CONFIG_GLOBAL), { recursive: true, force: true }));
process.env.GIT_CONFIG_NOSYSTEM = '1';

function git(cwd, args, options = {}) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', shell: false, ...options });
}

function initRepo(dir) {
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'test']);
  git(dir, ['config', 'core.autocrlf', 'false']);
}

function writeFile(dir, rel, content) {
  const full = path.join(dir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function commitAll(dir, message) {
  git(dir, ['add', '-A']);
  const committed = git(dir, ['commit', '-m', message]);
  if (committed.status !== 0) {
    throw new Error(committed.stderr || committed.stdout);
  }
  return git(dir, ['rev-parse', 'HEAD']).stdout.trim();
}

function makeUpstream(t) {
  const upstream = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-up-'));
  t.after(() => fs.rmSync(upstream, { recursive: true, force: true }));
  initRepo(upstream);
  writeFile(upstream, 'keep.txt', 'base\n');
  writeFile(upstream, 'stale.txt', 'deleted upstream in B\n');
  writeFile(upstream, 'apps/cli/package.json', `${JSON.stringify({ version: '0.1.0-rc.5' })}\n`);
  const shaA = commitAll(upstream, 'A');
  git(upstream, ['rm', 'stale.txt']);
  writeFile(upstream, 'keep.txt', 'theirs\n');
  writeFile(upstream, 'new.txt', 'added\n');
  writeFile(upstream, 'snapshots/web/说明.txt', 'non-ascii\n');
  writeFile(upstream, 'apps/cli/package.json', `${JSON.stringify({ version: '0.1.0-rc.7' })}\n`);
  const shaB = commitAll(upstream, 'B');
  return { upstream, shaA, shaB };
}

function makeDesktop(t, upstream, shaA, keep) {
  const desktop = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-desk-'));
  t.after(() => fs.rmSync(desktop, { recursive: true, force: true }));
  initRepo(desktop);
  writeFile(desktop, 'untouched.txt', 'root\n');
  writeFile(desktop, 'vendor/deepseek-harness/keep.txt', keep);
  writeFile(desktop, 'vendor/deepseek-harness/desktop-only.txt', 'local\n');
  writeFile(desktop, 'vendor/deepseek-harness/stale.txt', 'deleted upstream in B\n');
  writeFile(desktop, 'vendor/deepseek-harness/apps/cli/package.json', `${JSON.stringify({ version: '0.1.0-rc.5' })}\n`);
  writePin(desktop, {
    repo: 'https://github.com/deepseek-ai/deepseek-harness.git',
    ref: shaA,
    sha: shaA,
    npm: '0.1.0-rc.5',
  });
  commitAll(desktop, 'desktop');
  git(desktop, ['remote', 'add', 'upstream-harness', upstream]);
  return desktop;
}

test('parseSyncArgs requires --ref and --sha and treats modes as exclusive', () => {
  const sha = '99f6f02fecdb7dff40c3fbc9470f5907c29f74ca';
  assert.deepEqual(
    parseSyncArgs(['--ref', 'dsh-v0.1.0-rc.7', '--sha', sha]),
    { mode: 'sync', ref: 'dsh-v0.1.0-rc.7', sha, dryRun: false },
  );
  assert.deepEqual(
    parseSyncArgs(['--dry-run', '--ref', 'dsh-v0.1.0-rc.7', '--sha', sha]),
    { mode: 'sync', ref: 'dsh-v0.1.0-rc.7', sha, dryRun: true },
  );
  assert.deepEqual(parseSyncArgs(['--continue']), { mode: 'continue', dryRun: false });
  assert.deepEqual(parseSyncArgs(['--abort']), { mode: 'abort', dryRun: false });
  assert.throws(() => parseSyncArgs(['--ref', 'dsh-v0.1.0-rc.7']), /--sha/);
  assert.throws(() => parseSyncArgs([]), /--ref/);
  assert.throws(() => parseSyncArgs(['--continue', '--abort']), /exclusive|abort|continue/i);
});

test('happy path updates only the vendor prefix and pin', (t) => {
  const { upstream, shaA, shaB } = makeUpstream(t);
  const desktop = makeDesktop(t, upstream, shaA, 'base\n');
  const result = syncHarness({
    root: desktop,
    args: { mode: 'sync', ref: shaB, sha: shaB, dryRun: false },
    assertForks: () => {},
  });
  assert.equal(result.status, 'applied');
  const pin = readPin(desktop);
  assert.equal(pin.sha, shaB);
  assert.equal(pin.npm, '0.1.0-rc.7');
  assert.equal(fs.readFileSync(path.join(desktop, 'vendor', 'deepseek-harness', 'keep.txt'), 'utf8'), 'theirs\n');
  assert.equal(fs.readFileSync(path.join(desktop, 'vendor', 'deepseek-harness', 'new.txt'), 'utf8'), 'added\n');
  assert.equal(
    fs.readFileSync(path.join(desktop, 'vendor', 'deepseek-harness', 'snapshots', 'web', '说明.txt'), 'utf8'),
    'non-ascii\n',
  );
  assert.equal(fs.existsSync(path.join(desktop, 'vendor', 'deepseek-harness', 'stale.txt')), false);
  assert.equal(git(desktop, ['ls-files', '--', 'vendor/deepseek-harness/stale.txt']).stdout.trim(), '');
  assert.equal(fs.readFileSync(path.join(desktop, 'vendor', 'deepseek-harness', 'desktop-only.txt'), 'utf8'), 'local\n');
  assert.equal(fs.readFileSync(path.join(desktop, 'untouched.txt'), 'utf8'), 'root\n');
  const gitDir = path.resolve(desktop, git(desktop, ['rev-parse', '--git-dir']).stdout.trim());
  assert.equal(fs.existsSync(path.join(gitDir, 'dsh-harness-sync-worktree')), false);
  assert.equal(fs.existsSync(path.join(gitDir, STATE_RELATIVE)), false);
  assert.notEqual(git(desktop, ['rev-parse', BACKUP_REF]).status, 0);
});

test('conflict leaves the main tree and pin untouched', (t) => {
  const { upstream, shaA, shaB } = makeUpstream(t);
  const desktop = makeDesktop(t, upstream, shaA, 'ours\n');
  const before = readPin(desktop);
  const result = syncHarness({
    root: desktop,
    args: { mode: 'sync', ref: shaB, sha: shaB, dryRun: false },
  });
  assert.equal(result.status, 'conflict');
  assert.ok(result.worktree);
  assert.ok(result.conflicts && result.conflicts.includes('keep.txt'));
  assert.deepEqual(readPin(desktop), before);
  assert.equal(git(desktop, ['status', '--porcelain']).stdout.trim(), '');
  const gitDir = git(desktop, ['rev-parse', '--git-dir']).stdout.trim();
  const statePath = path.join(path.resolve(desktop, gitDir), STATE_RELATIVE);
  assert.equal(fs.existsSync(statePath), true);
  assert.equal(fs.existsSync(result.worktree), true);
});

test('continue after resolving keep.txt updates the pin', (t) => {
  const { upstream, shaA, shaB } = makeUpstream(t);
  const desktop = makeDesktop(t, upstream, shaA, 'ours\n');
  const paused = syncHarness({
    root: desktop,
    args: { mode: 'sync', ref: shaB, sha: shaB, dryRun: false },
  });
  assert.equal(paused.status, 'conflict');
  fs.writeFileSync(path.join(paused.worktree, 'keep.txt'), 'merged\n');
  git(paused.worktree, ['add', 'keep.txt']);
  const result = syncHarness({
    root: desktop,
    args: { mode: 'continue', dryRun: false },
    assertForks: () => {},
  });
  assert.equal(result.status, 'applied');
  assert.equal(readPin(desktop).sha, shaB);
  assert.equal(fs.readFileSync(path.join(desktop, 'vendor', 'deepseek-harness', 'keep.txt'), 'utf8'), 'merged\n');
  assert.equal(fs.readFileSync(path.join(desktop, 'vendor', 'deepseek-harness', 'desktop-only.txt'), 'utf8'), 'local\n');
  const gitDir = path.resolve(desktop, git(desktop, ['rev-parse', '--git-dir']).stdout.trim());
  assert.equal(fs.existsSync(path.join(gitDir, 'dsh-harness-sync-worktree')), false);
  assert.equal(fs.existsSync(path.join(gitDir, STATE_RELATIVE)), false);
  assert.notEqual(git(desktop, ['rev-parse', BACKUP_REF]).status, 0);
});

test('abort after conflict restores the pre-sync main state', (t) => {
  const { upstream, shaA, shaB } = makeUpstream(t);
  const desktop = makeDesktop(t, upstream, shaA, 'ours\n');
  const before = readPin(desktop);
  const paused = syncHarness({
    root: desktop,
    args: { mode: 'sync', ref: shaB, sha: shaB, dryRun: false },
  });
  assert.equal(paused.status, 'conflict');
  const result = syncHarness({
    root: desktop,
    args: { mode: 'abort', dryRun: false },
  });
  assert.equal(result.status, 'aborted');
  assert.deepEqual(readPin(desktop), before);
  assert.equal(git(desktop, ['status', '--porcelain']).stdout.trim(), '');
  assert.equal(git(desktop, ['rev-parse', BACKUP_REF]).status !== 0, true);
  const gitDir = git(desktop, ['rev-parse', '--git-dir']).stdout.trim();
  assert.equal(fs.existsSync(path.join(path.resolve(desktop, gitDir), STATE_RELATIVE)), false);
});

test('dry-run does not change pin or the main tree', (t) => {
  const { upstream, shaA, shaB } = makeUpstream(t);
  const desktop = makeDesktop(t, upstream, shaA, 'base\n');
  const before = readPin(desktop);
  const result = syncHarness({
    root: desktop,
    args: { mode: 'sync', ref: shaB, sha: shaB, dryRun: true },
    assertForks: () => {},
  });
  assert.equal(result.status, 'dry-run');
  assert.deepEqual(readPin(desktop), before);
  assert.equal(git(desktop, ['status', '--porcelain']).stdout.trim(), '');
  assert.equal(fs.readFileSync(path.join(desktop, 'vendor', 'deepseek-harness', 'keep.txt'), 'utf8'), 'base\n');
});

test('dropped fork marker fails sync before mutating vendor tree or pin (clean, dry-run, and continue)', (t) => {
  // 1. Clean merge: real assertDesktopForks fails on missing desktop packages/markers before mutating anything
  const clean = makeUpstream(t);
  const cleanDesk = makeDesktop(t, clean.upstream, clean.shaA, 'base\n');
  const cleanPinBefore = readPin(cleanDesk);
  assert.throws(
    () => syncHarness({
      root: cleanDesk,
      args: { mode: 'sync', ref: clean.shaB, sha: clean.shaB, dryRun: false },
    }),
    /ENOENT|missing desktop packages|no longer contains/,
  );
  assert.deepEqual(readPin(cleanDesk), cleanPinBefore);
  assert.equal(fs.readFileSync(path.join(cleanDesk, 'vendor', 'deepseek-harness', 'keep.txt'), 'utf8'), 'base\n');
  assert.equal(git(cleanDesk, ['status', '--porcelain']).stdout.trim(), '');
  const cleanGitDir = path.resolve(cleanDesk, git(cleanDesk, ['rev-parse', '--git-dir']).stdout.trim());
  assert.equal(fs.existsSync(path.join(cleanGitDir, 'dsh-harness-sync-worktree')), false);
  assert.equal(fs.existsSync(path.join(cleanGitDir, STATE_RELATIVE)), false);
  assert.notEqual(git(cleanDesk, ['rev-parse', BACKUP_REF]).status, 0);

  // 2. Dry-run: dropped fork marker fails and cleans up temporary worktree
  const dry = makeUpstream(t);
  const dryDesk = makeDesktop(t, dry.upstream, dry.shaA, 'base\n');
  const dryPinBefore = readPin(dryDesk);
  let sawDryWorktree = false;
  assert.throws(
    () => syncHarness({
      root: dryDesk,
      args: { mode: 'sync', ref: dry.shaB, sha: dry.shaB, dryRun: true },
      assertForks: (worktree, npm) => {
        sawDryWorktree = fs.existsSync(worktree) && npm === '0.1.0-rc.7';
        throw new Error('simulated dropped fork marker in dry-run');
      },
    }),
    /simulated dropped fork marker in dry-run/,
  );
  assert.equal(sawDryWorktree, true);
  assert.deepEqual(readPin(dryDesk), dryPinBefore);
  assert.equal(git(dryDesk, ['status', '--porcelain']).stdout.trim(), '');
  const dryGitDir = git(dryDesk, ['rev-parse', '--git-dir']).stdout.trim();
  assert.equal(fs.existsSync(path.join(path.resolve(dryDesk, dryGitDir), 'dsh-harness-sync-worktree')), false);

  // 3. Continue after conflict resolution: dropped fork marker fails before mutating vendor tree or pin
  const cont = makeUpstream(t);
  const contDesk = makeDesktop(t, cont.upstream, cont.shaA, 'ours\n');
  const contPinBefore = readPin(contDesk);
  const paused = syncHarness({
    root: contDesk,
    args: { mode: 'sync', ref: cont.shaB, sha: cont.shaB, dryRun: false },
  });
  assert.equal(paused.status, 'conflict');
  fs.writeFileSync(path.join(paused.worktree, 'keep.txt'), 'resolved-without-marker\n');
  git(paused.worktree, ['add', 'keep.txt']);
  assert.throws(
    () => syncHarness({
      root: contDesk,
      args: { mode: 'continue', dryRun: false },
      assertForks: (worktree, npm) => {
        assert.equal(worktree, paused.worktree);
        assert.equal(npm, '0.1.0-rc.7');
        throw new Error('simulated dropped fork marker in continue');
      },
    }),
    /simulated dropped fork marker in continue/,
  );
  assert.deepEqual(readPin(contDesk), contPinBefore);
  assert.equal(fs.readFileSync(path.join(contDesk, 'vendor', 'deepseek-harness', 'keep.txt'), 'utf8'), 'ours\n');
  assert.equal(git(contDesk, ['status', '--porcelain']).stdout.trim(), '');
});

test('sync without --sha throws and does not fetch', () => {
  assert.throws(() => parseSyncArgs(['--ref', 'dsh-v0.1.0-rc.7']), /--sha/);
});

test('dirty main throws before creating a worktree', (t) => {
  const { upstream, shaA, shaB } = makeUpstream(t);
  const desktop = makeDesktop(t, upstream, shaA, 'base\n');
  fs.writeFileSync(path.join(desktop, 'dirty.txt'), 'nope\n');
  assert.throws(() => syncHarness({
    root: desktop,
    args: { mode: 'sync', ref: shaB, sha: shaB, dryRun: false },
  }), /clean|uncommitted|dirty|porcelain/i);
  const gitDir = git(desktop, ['rev-parse', '--git-dir']).stdout.trim();
  assert.equal(fs.existsSync(path.join(path.resolve(desktop, gitDir), 'dsh-harness-sync-worktree')), false);
});

test('two consecutive syncs succeed without manual abort', (t) => {
  const { upstream, shaA, shaB } = makeUpstream(t);
  const desktop = makeDesktop(t, upstream, shaA, 'base\n');

  const first = syncHarness({
    root: desktop,
    args: { mode: 'sync', ref: shaB, sha: shaB, dryRun: false },
    assertForks: () => {},
  });
  assert.equal(first.status, 'applied');
  commitAll(desktop, 'apply sync B');

  writeFile(upstream, 'keep.txt', 'theirs-c\n');
  writeFile(upstream, 'third.txt', 'from C\n');
  writeFile(upstream, 'apps/cli/package.json', `${JSON.stringify({ version: '0.1.0-rc.8' })}\n`);
  const shaC = commitAll(upstream, 'C');

  const second = syncHarness({
    root: desktop,
    args: { mode: 'sync', ref: shaC, sha: shaC, dryRun: false },
    assertForks: () => {},
  });
  assert.equal(second.status, 'applied');
  const pin = readPin(desktop);
  assert.equal(pin.sha, shaC);
  assert.equal(pin.npm, '0.1.0-rc.8');
  assert.equal(fs.readFileSync(path.join(desktop, 'vendor', 'deepseek-harness', 'keep.txt'), 'utf8'), 'theirs-c\n');
  assert.equal(fs.readFileSync(path.join(desktop, 'vendor', 'deepseek-harness', 'third.txt'), 'utf8'), 'from C\n');
  const gitDir = path.resolve(desktop, git(desktop, ['rev-parse', '--git-dir']).stdout.trim());
  assert.equal(fs.existsSync(path.join(gitDir, 'dsh-harness-sync-worktree')), false);
  assert.equal(fs.existsSync(path.join(gitDir, STATE_RELATIVE)), false);
  assert.notEqual(git(desktop, ['rev-parse', BACKUP_REF]).status, 0);
});

test('runSyncUpstream checks desktop forks on applied sync and preserves other exit codes', () => {
  const sha = '99f6f02fecdb7dff40c3fbc9470f5907c29f74ca';
  const root = path.join(os.tmpdir(), 'wisle-sync-cli-test');
  const expectedVendorRoot = path.join(root, 'vendor', 'deepseek-harness');

  const calls = [];
  const appliedExit = runSyncUpstream({
    argv: ['--ref', 'dsh-v0.1.0-rc.7', '--sha', sha],
    root,
    runSync: () => ({
      status: 'applied',
      pin: { repo: 'https://github.com/deepseek-ai/deepseek-harness.git', ref: 'dsh-v0.1.0-rc.7', sha, npm: '0.1.0-rc.7' },
      worktree: undefined,
    }),
    checkDesktopForks: (vendorRoot, npmVersion) => {
      calls.push({ vendorRoot, npmVersion });
    },
  });
  assert.equal(appliedExit, 0);
  assert.deepEqual(calls, [{ vendorRoot: expectedVendorRoot, npmVersion: '0.1.0-rc.7' }]);

  const errors = [];
  const failedForkExit = runSyncUpstream({
    argv: ['--continue'],
    root,
    runSync: () => ({
      status: 'applied',
      pin: { repo: 'https://github.com/deepseek-ai/deepseek-harness.git', ref: 'dsh-v0.1.0-rc.7', sha, npm: '0.1.0-rc.7' },
      worktree: undefined,
    }),
    checkDesktopForks: () => {
      throw new Error('ui-layout is missing desktop marker');
    },
    onError: (message) => {
      errors.push(message);
    },
  });
  assert.equal(failedForkExit, 1);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /ui-layout is missing desktop marker/);

  let nonAppliedChecks = 0;
  const countCheck = () => {
    nonAppliedChecks += 1;
  };
  assert.equal(runSyncUpstream({
    argv: ['--ref', 'dsh-v0.1.0-rc.7', '--sha', sha],
    root,
    runSync: () => ({ status: 'conflict', conflicts: ['keep.txt'] }),
    checkDesktopForks: countCheck,
  }), 2);
  assert.equal(runSyncUpstream({
    argv: ['--abort'],
    root,
    runSync: () => ({ status: 'aborted', worktree: undefined }),
    checkDesktopForks: countCheck,
  }), 0);
  assert.equal(runSyncUpstream({
    argv: ['--dry-run', '--ref', 'dsh-v0.1.0-rc.7', '--sha', sha],
    root,
    runSync: () => ({ status: 'dry-run', worktree: undefined }),
    checkDesktopForks: countCheck,
  }), 0);
  assert.equal(nonAppliedChecks, 0);
});

test('dry-run returns structured changedFiles, conflicts, and baseDivergence and cleans up refs/worktrees', (t) => {
  const { upstream, shaA, shaB } = makeUpstream(t);
  const cleanDesktop = makeDesktop(t, upstream, shaA, 'base\n');
  const cleanResult = syncHarness({
    root: cleanDesktop,
    args: { mode: 'sync', ref: shaB, sha: shaB, dryRun: true },
    assertForks: () => {},
  });
  assert.equal(cleanResult.status, 'dry-run');
  assert.deepEqual(cleanResult.conflicts, []);
  assert.ok(Array.isArray(cleanResult.changedFiles) && cleanResult.changedFiles.includes('new.txt'));
  assert.ok(Array.isArray(cleanResult.baseDivergence) && cleanResult.baseDivergence.some((d) => d.path === 'desktop-only.txt'));
  assert.equal(git(cleanDesktop, ['rev-parse', BACKUP_REF]).status !== 0, true);
  assert.equal(fs.existsSync(cleanResult.worktree), false);

  const conflictDesktop = makeDesktop(t, upstream, shaA, 'ours\n');
  const conflictResult = syncHarness({
    root: conflictDesktop,
    args: { mode: 'sync', ref: shaB, sha: shaB, dryRun: true },
  });
  assert.equal(conflictResult.status, 'dry-run');
  assert.deepEqual(conflictResult.conflicts, ['keep.txt']);
  assert.ok(Array.isArray(conflictResult.changedFiles) && conflictResult.changedFiles.includes('keep.txt'));
  assert.ok(conflictResult.changedFiles.includes('new.txt'));
  assert.ok(Array.isArray(conflictResult.baseDivergence) && conflictResult.baseDivergence.some((d) => d.path === 'keep.txt'));
  assert.equal(git(conflictDesktop, ['status', '--porcelain']).stdout.trim(), '');
  assert.equal(git(conflictDesktop, ['rev-parse', BACKUP_REF]).status !== 0, true);
  assert.equal(fs.existsSync(conflictResult.worktree), false);
});

test('dry-run with quiet: true succeeds without git user.name/user.email and emits no stdout logs', (t) => {
  const { upstream, shaA, shaB } = makeUpstream(t);
  const cleanDesktop = makeDesktop(t, upstream, shaA, 'base\n');
  const conflictDesktop = makeDesktop(t, upstream, shaA, 'ours\n');

  for (const dir of [cleanDesktop, conflictDesktop]) {
    git(dir, ['config', '--unset', 'user.name']);
    git(dir, ['config', '--unset', 'user.email']);
    assert.notEqual(git(dir, ['config', 'user.name']).status, 0);
    assert.notEqual(git(dir, ['config', 'user.email']).status, 0);
  }

  /** @type {string[]} */
  const logged = [];
  const origLog = console.log;
  console.log = (...args) => { logged.push(args.join(' ')); };
  try {
    const cleanResult = syncHarness({
      root: cleanDesktop,
      args: { mode: 'sync', ref: shaB, sha: shaB, dryRun: true },
      quiet: true,
      assertForks: () => {},
    });
    assert.equal(cleanResult.status, 'dry-run');
    assert.deepEqual(cleanResult.conflicts, []);
    assert.ok(Array.isArray(cleanResult.changedFiles) && cleanResult.changedFiles.includes('new.txt'));

    const conflictResult = syncHarness({
      root: conflictDesktop,
      args: { mode: 'sync', ref: shaB, sha: shaB, dryRun: true, quiet: true },
      assertForks: () => {},
    });
    assert.equal(conflictResult.status, 'dry-run');
    assert.deepEqual(conflictResult.conflicts, ['keep.txt']);
  } finally {
    console.log = origLog;
  }
  assert.deepEqual(logged, []);
});

function copyRealVendorForkFixture(destVendorRoot, baseNpmVersion) {
  const realVendorRoot = path.resolve(__dirname, '..', '..', 'vendor', 'deepseek-harness');
  const relFiles = new Set([
    'packages/bundle/web-app/package.json',
    'packages/bundle/base/package.json',
    'tsconfig.client.json',
    'packages/client/ui-layout/src/client/index.ts',
    'packages/client/ui-renderer/src/client/scoped-slots.tsx',
  ]);
  for (const pkg of DESKTOP_PACKAGES) {
    relFiles.add(`${pkg.dir}/package.json`);
  }
  for (const row of COMPOSITION_ROWS) {
    relFiles.add(row.file);
  }
  for (const marker of FORK_FILE_MARKERS) {
    relFiles.add(marker.file);
  }
  for (const rel of relFiles) {
    const src = path.join(realVendorRoot, ...rel.split('/'));
    const dst = path.join(destVendorRoot, ...rel.split('/'));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  for (const pkg of DESKTOP_PACKAGES) {
    const manifestPath = path.join(destVendorRoot, ...pkg.dir.split('/'), 'package.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.version = pkg.version ?? baseNpmVersion;
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  }
}

function makeVersionUpgradeFixture(t, keepContent, options = {}) {
  const upstream = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-up-ver-'));
  t.after(() => fs.rmSync(upstream, { recursive: true, force: true }));
  initRepo(upstream);
  writeFile(upstream, 'keep.txt', 'base\n');
  writeFile(upstream, 'apps/cli/package.json', `${JSON.stringify({ version: '0.2.3-alpha.2' }, null, 2)}\n`);
  if (options.dropScopedSlotInB) {
    writeFile(
      upstream,
      'packages/client/ui-renderer/src/client/scoped-slots.tsx',
      "export const scopedStoreBinding = scope === 'session-maybe' ? { key: '' } : scopeBinding;\n",
    );
  }
  const shaA = commitAll(upstream, 'A 0.2.3-alpha.2');

  writeFile(upstream, 'keep.txt', 'theirs\n');
  writeFile(upstream, 'new.txt', 'added-in-alpha3\n');
  writeFile(upstream, 'apps/cli/package.json', `${JSON.stringify({ version: '0.2.3-alpha.3' }, null, 2)}\n`);
  if (options.dropScopedSlotInB) {
    writeFile(
      upstream,
      'packages/client/ui-renderer/src/client/scoped-slots.tsx',
      'export const scopedStoreBinding = scopeBinding;\n',
    );
  }
  const shaB = commitAll(upstream, 'B 0.2.3-alpha.3');

  const desktop = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-desk-ver-'));
  t.after(() => fs.rmSync(desktop, { recursive: true, force: true }));
  initRepo(desktop);
  const vendorRoot = path.join(desktop, 'vendor', 'deepseek-harness');
  copyRealVendorForkFixture(vendorRoot, '0.2.3-alpha.2');
  writeFile(desktop, 'vendor/deepseek-harness/keep.txt', keepContent);
  writeFile(desktop, 'vendor/deepseek-harness/apps/cli/package.json', `${JSON.stringify({ version: '0.2.3-alpha.2' }, null, 2)}\n`);
  if (options.dropScopedSlotInB) {
    writeFile(
      desktop,
      'vendor/deepseek-harness/packages/client/ui-renderer/src/client/scoped-slots.tsx',
      "export const scopedStoreBinding = scope === 'session-maybe' ? { key: '' } : scopeBinding;\n",
    );
  }
  writePin(desktop, {
    repo: 'https://github.com/deepseek-ai/deepseek-harness.git',
    ref: shaA,
    sha: shaA,
    npm: '0.2.3-alpha.2',
  });
  commitAll(desktop, 'desktop baseline 0.2.3-alpha.2');
  git(desktop, ['remote', 'add', 'upstream-harness', upstream]);
  return { upstream, desktop, shaA, shaB };
}

test('version upgrade with real assertDesktopForks succeeds across dry-run, clean merge, and conflict continue', (t) => {
  const unpinnedRelPaths = DESKTOP_PACKAGES
    .filter((pkg) => pkg.version === undefined)
    .map((pkg) => `${pkg.dir}/package.json`);
  assert.equal(unpinnedRelPaths.length, 20);

  // 1. Dry-run succeeds with real assertDesktopForks and keeps changedFiles unpolluted
  const dryFixture = makeVersionUpgradeFixture(t, 'base\n');
  const dryPinBefore = readPin(dryFixture.desktop);
  const dryResult = syncHarness({
    root: dryFixture.desktop,
    args: { mode: 'sync', ref: dryFixture.shaB, sha: dryFixture.shaB, dryRun: true },
    quiet: true,
  });
  assert.equal(dryResult.status, 'dry-run');
  assert.deepEqual(dryResult.conflicts, []);
  assert.ok(Array.isArray(dryResult.changedFiles));
  assert.ok(dryResult.changedFiles.includes('new.txt'));
  assert.ok(dryResult.changedFiles.includes('apps/cli/package.json'));
  for (const rel of unpinnedRelPaths) {
    assert.equal(dryResult.changedFiles.includes(rel), false, `dry-run changedFiles must not include ${rel}`);
  }
  const triage = classifyWisleDryRun({ conflicts: dryResult.conflicts, changedFiles: dryResult.changedFiles });
  assert.deepEqual(triage.affectedDesktopPackages, []);
  assert.deepEqual(readPin(dryFixture.desktop), dryPinBefore);
  assert.equal(git(dryFixture.desktop, ['status', '--porcelain']).stdout.trim(), '');
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(dryFixture.desktop, 'vendor', 'deepseek-harness', unpinnedRelPaths[0]), 'utf8')).version,
    '0.2.3-alpha.2',
  );
  const dryGitDir = path.resolve(dryFixture.desktop, git(dryFixture.desktop, ['rev-parse', '--git-dir']).stdout.trim());
  assert.equal(fs.existsSync(path.join(dryGitDir, 'dsh-harness-sync-worktree')), false);
  assert.notEqual(git(dryFixture.desktop, ['rev-parse', BACKUP_REF]).status, 0);

  // 2. Clean merge via runSyncUpstream succeeds with real assertDesktopForks (both in-sync and post-check)
  const cleanFixture = makeVersionUpgradeFixture(t, 'base\n');
  const exitCode = runSyncUpstream({
    argv: ['--ref', cleanFixture.shaB, '--sha', cleanFixture.shaB],
    root: cleanFixture.desktop,
  });
  assert.equal(exitCode, 0);
  const cleanPin = readPin(cleanFixture.desktop);
  assert.equal(cleanPin.sha, cleanFixture.shaB);
  assert.equal(cleanPin.npm, '0.2.3-alpha.3');
  const cleanVendorRoot = path.join(cleanFixture.desktop, 'vendor', 'deepseek-harness');
  for (const rel of unpinnedRelPaths) {
    const raw = fs.readFileSync(path.join(cleanVendorRoot, ...rel.split('/')), 'utf8');
    assert.ok(raw.endsWith('\n'));
    assert.equal(JSON.parse(raw).version, '0.2.3-alpha.3');
  }
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(cleanVendorRoot, 'packages/client/ui-codex-sidebar/package.json'), 'utf8')).version,
    '0.2.0',
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(cleanVendorRoot, 'packages/client/ui-visual-replies/package.json'), 'utf8')).version,
    '0.2.1-alpha.1',
  );
  assertDesktopForks(cleanVendorRoot, '0.2.3-alpha.3');
  const cleanGitDir = path.resolve(cleanFixture.desktop, git(cleanFixture.desktop, ['rev-parse', '--git-dir']).stdout.trim());
  assert.equal(fs.existsSync(path.join(cleanGitDir, 'dsh-harness-sync-worktree')), false);
  assert.equal(fs.existsSync(path.join(cleanGitDir, STATE_RELATIVE)), false);
  assert.notEqual(git(cleanFixture.desktop, ['rev-parse', BACKUP_REF]).status, 0);

  // 3. Conflict + --continue succeeds with real assertDesktopForks and bumps desktop packages
  const conflictFixture = makeVersionUpgradeFixture(t, 'ours\n');
  const paused = syncHarness({
    root: conflictFixture.desktop,
    args: { mode: 'sync', ref: conflictFixture.shaB, sha: conflictFixture.shaB, dryRun: false },
    quiet: true,
  });
  assert.equal(paused.status, 'conflict');
  fs.writeFileSync(path.join(paused.worktree, 'keep.txt'), 'resolved\n');
  git(paused.worktree, ['add', 'keep.txt']);
  const continued = syncHarness({
    root: conflictFixture.desktop,
    args: { mode: 'continue', dryRun: false },
  });
  assert.equal(continued.status, 'applied');
  assert.equal(readPin(conflictFixture.desktop).npm, '0.2.3-alpha.3');
  const contVendorRoot = path.join(conflictFixture.desktop, 'vendor', 'deepseek-harness');
  for (const rel of unpinnedRelPaths) {
    assert.equal(JSON.parse(fs.readFileSync(path.join(contVendorRoot, ...rel.split('/')), 'utf8')).version, '0.2.3-alpha.3');
  }
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(contVendorRoot, 'packages/client/ui-codex-sidebar/package.json'), 'utf8')).version,
    '0.2.0',
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(contVendorRoot, 'packages/client/ui-visual-replies/package.json'), 'utf8')).version,
    '0.2.1-alpha.1',
  );
  assertDesktopForks(contVendorRoot, '0.2.3-alpha.3');
  const contGitDir = path.resolve(conflictFixture.desktop, git(conflictFixture.desktop, ['rev-parse', '--git-dir']).stdout.trim());
  assert.equal(fs.existsSync(path.join(contGitDir, 'dsh-harness-sync-worktree')), false);
  assert.equal(fs.existsSync(path.join(contGitDir, STATE_RELATIVE)), false);
  assert.notEqual(git(conflictFixture.desktop, ['rev-parse', BACKUP_REF]).status, 0);
});

test('non-dry-run clean merge failure cleans up worktree and backup ref so retry works without --abort', (t) => {
  const { upstream, desktop, shaB } = makeVersionUpgradeFixture(t, 'base\n', { dropScopedSlotInB: true });
  const pinBefore = readPin(desktop);

  assert.throws(
    () => syncHarness({
      root: desktop,
      args: { mode: 'sync', ref: shaB, sha: shaB, dryRun: false },
      quiet: true,
    }),
    /scoped-slots\.tsx no longer binds session-maybe/,
  );

  assert.deepEqual(readPin(desktop), pinBefore);
  assert.equal(git(desktop, ['status', '--porcelain']).stdout.trim(), '');
  const gitDir = path.resolve(desktop, git(desktop, ['rev-parse', '--git-dir']).stdout.trim());
  assert.equal(fs.existsSync(path.join(gitDir, 'dsh-harness-sync-worktree')), false);
  assert.equal(fs.existsSync(path.join(gitDir, STATE_RELATIVE)), false);
  assert.notEqual(git(desktop, ['rev-parse', BACKUP_REF]).status, 0);

  // Immediately retry against a fixed upstream commit without needing --abort
  writeFile(
    upstream,
    'packages/client/ui-renderer/src/client/scoped-slots.tsx',
    "export const scopedStoreBinding = scope === 'session-maybe' ? { key: '' } : scopeBinding;\n",
  );
  const shaC = commitAll(upstream, 'C restore scoped-slots');
  const retry = syncHarness({
    root: desktop,
    args: { mode: 'sync', ref: shaC, sha: shaC, dryRun: false },
    quiet: true,
  });
  assert.equal(retry.status, 'applied');
  assert.equal(readPin(desktop).sha, shaC);
  assert.equal(readPin(desktop).npm, '0.2.3-alpha.3');
});

