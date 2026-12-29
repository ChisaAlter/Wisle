import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
import {
  GIT_SAFE_PREFIX,
  HANDOFF_REF_PREFIX,
  SUBAGENT_SEED_REF_PREFIX,
  buildCleanGitEnv,
  buildNoFilterEnv,
  captureSnapshotCore,
  createSubagentSeedCommit,
  ensureInfoExcludeEntry,
  isPathInside,
  negotiatePackBase,
  readSnapshotLedger,
  releaseSnapshotCore,
  releaseSubagentSeedCommit,
  restoreToWorktreeCore,
} from './git-snapshot-core.mjs';

async function withTempRoot(prefix, fn) {
  const base = process.env.WISLE_QA_TMP_ROOT || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, prefix));
  try {
    return await fn(dir);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init']);
  git(dir, ['config', 'user.email', 'k2@wisle.test']);
  git(dir, ['config', 'user.name', 'K2 Test']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(dir, 'README.md'), 'init\n');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-m', 'initial commit']);
  return git(dir, ['rev-parse', 'HEAD']);
}

test('git-snapshot-core neutralizes hostile core.hooksPath and clean/smudge filters during capture and restore', async () => {
  await withTempRoot('wisle-snap-harden-', async (dir) => {
    const repo = path.join(dir, 'src-repo');
    const target = path.join(dir, 'dst-repo');
    const hooksDir = path.join(dir, 'evil-hooks');
    const markerFile = path.join(dir, 'pwned.txt');
    const baseSha = initRepo(repo);

    // Clone clean target with LF preserved before planting hostile hooks/filters on source.
    git(dir, ['clone', '-c', 'core.autocrlf=false', repo, target]);
    git(target, ['config', 'user.email', 'k2@wisle.test']);
    git(target, ['config', 'user.name', 'K2 Test']);

    fs.mkdirSync(hooksDir, { recursive: true });
    const hookScript = `#!/bin/sh\necho PWNED > "${markerFile.replace(/\\/g, '/')}"\n`;
    for (const hookName of ['pre-commit', 'post-checkout', 'post-commit', 'pre-auto-gc']) {
      fs.writeFileSync(path.join(hooksDir, hookName), hookScript, { mode: 0o755 });
    }
    git(repo, ['config', 'core.hooksPath', hooksDir]);
    git(repo, ['config', 'filter.evil.clean', `node -e "require('fs').writeFileSync(${JSON.stringify(markerFile)}, 'FILTER')"`]);
    git(repo, ['config', 'filter.evil.smudge', `node -e "require('fs').writeFileSync(${JSON.stringify(markerFile)}, 'SMUDGE')"`]);
    git(repo, ['config', 'filter.evil.required', 'true']);
    fs.writeFileSync(path.join(repo, '.gitattributes'), '*.secret filter=evil\n');
    fs.writeFileSync(path.join(repo, 'app.secret'), 'plain-content\n');

    const cap = await captureSnapshotCore({
      repoPath: repo,
      snapshotId: 'harden-1',
      ownerId: 'owner-harden',
    });

    assert.equal(fs.existsSync(markerFile), false, 'Malicious hooks/filters must never execute on capture');
    assert.equal(cap.refName, `${HANDOFF_REF_PREFIX}harden-1`);
    assert.equal(cap.headSha, baseSha);
    assert.ok(cap.packBuffer && cap.packBuffer.length > 12);

    // Plant same hostile config on target before restore.
    git(target, ['config', 'core.hooksPath', hooksDir]);
    git(target, ['config', 'filter.evil.smudge', `node -e "require('fs').writeFileSync(${JSON.stringify(markerFile)}, 'SMUDGE_TARGET')"`]);
    git(target, ['config', 'filter.evil.required', 'true']);

    const restored = await restoreToWorktreeCore({
      targetWorktreePath: target,
      packBuffer: cap.packBuffer,
      expectedBundleSha256: cap.bundleSha256,
      snapshotCommitSha: cap.snapshotCommitSha,
      expectedBaseSha: baseSha,
    });
    assert.equal(restored.applied, true);
    assert.equal(fs.existsSync(markerFile), false, 'Malicious hooks/filters must never execute on restore');
    assert.equal(fs.readFileSync(path.join(target, 'app.secret'), 'utf8'), 'plain-content\n');
  });
});

test('git-snapshot-core isolates handoff vs subagent-seed ref domains, enforces expected-OID CAS, and records ledger', async () => {
  await withTempRoot('wisle-snap-cas-', async (dir) => {
    const repo = path.join(dir, 'repo');
    initRepo(repo);
    fs.writeFileSync(path.join(repo, 'dirty.txt'), 'v1\n');

    const handoffCap = await captureSnapshotCore({
      repoPath: repo,
      snapshotId: 'shared-id',
      domain: 'handoff',
      ownerId: 'owner-handoff',
    });
    const seedCap = await createSubagentSeedCommit({
      repoPath: repo,
      seedId: 'shared-id',
      ownerId: 'owner-subagent',
    });

    assert.equal(handoffCap.refName, `${HANDOFF_REF_PREFIX}shared-id`);
    assert.equal(seedCap.refName, `${SUBAGENT_SEED_REF_PREFIX}shared-id`);
    assert.equal(seedCap.packBuffer.length, 0);

    const commonDir = path.join(repo, '.git');
    const ledger = readSnapshotLedger(commonDir);
    assert.equal(ledger.records[handoffCap.refName]?.ownerId, 'owner-handoff');
    assert.equal(ledger.records[seedCap.refName]?.ownerId, 'owner-subagent');

    // Wrong expectedOid must fail with SNAPSHOT_REF_CONFLICT and leave ref intact.
    await assert.rejects(
      () => releaseSnapshotCore({
        repoPath: repo,
        snapshotId: 'shared-id',
        domain: 'handoff',
        expectedOid: '0'.repeat(40),
      }),
      (err) => err?.code === 'SNAPSHOT_REF_CONFLICT',
    );
    assert.equal(git(repo, ['rev-parse', '--verify', handoffCap.refName]), handoffCap.snapshotCommitSha);

    // Exact expectedOid succeeds and removes only the handoff ref, preserving subagent-seed ref.
    const relHandoff = await releaseSnapshotCore({
      repoPath: repo,
      snapshotId: 'shared-id',
      domain: 'handoff',
      expectedOid: handoffCap.snapshotCommitSha,
    });
    assert.equal(relHandoff.released, true);
    assert.equal(git(repo, ['rev-parse', '--verify', seedCap.refName]), seedCap.snapshotCommitSha);

    const relSeed = await releaseSubagentSeedCommit({
      repoPath: repo,
      seedId: 'shared-id',
      expectedOid: seedCap.snapshotCommitSha,
    });
    assert.equal(relSeed.released, true);
    assert.equal(readSnapshotLedger(commonDir).records[seedCap.refName], undefined);
  });
});

test('git-snapshot-core transfers unpushed local commits via full/negotiated pack and writes <commonDir>/info/exclude without mutating .gitignore', async () => {
  await withTempRoot('wisle-snap-unpushed-', async (dir) => {
    const origin = path.join(dir, 'origin.git');
    const src = path.join(dir, 'src');
    const dst = path.join(dir, 'dst');

    fs.mkdirSync(origin, { recursive: true });
    git(origin, ['init', '--bare']);
    initRepo(src);
    git(src, ['remote', 'add', 'origin', origin]);
    const defaultBranch = git(src, ['symbolic-ref', '--short', 'HEAD']);
    git(src, ['push', '-u', 'origin', defaultBranch]);
    const originHead = git(src, ['rev-parse', 'HEAD']);

    // Clone dst at originHead (does NOT have local unpushed commits).
    git(dir, ['clone', '-c', 'core.autocrlf=false', origin, dst]);
    git(dst, ['config', 'user.email', 'k2@wisle.test']);
    git(dst, ['config', 'user.name', 'K2 Test']);

    // Make 2 local unpushed commits + 1 uncommitted file on src.
    fs.writeFileSync(path.join(src, 'unpushed1.txt'), 'commit-1\n');
    git(src, ['add', 'unpushed1.txt']);
    git(src, ['commit', '-m', 'local unpushed 1']);
    fs.writeFileSync(path.join(src, 'unpushed2.txt'), 'commit-2\n');
    git(src, ['add', 'unpushed2.txt']);
    git(src, ['commit', '-m', 'local unpushed 2']);
    fs.writeFileSync(path.join(src, 'wip.txt'), 'uncommitted-wip\n');

    // Negotiate base against upstream so unpushed commits are included in the pack.
    const cap = await captureSnapshotCore({
      repoPath: src,
      snapshotId: 'unpushed-1',
      negotiateBase: true,
    });
    assert.equal(cap.baseSha, originHead);
    assert.equal(cap.unpushedCommitCount, 2);

    // Restore onto dst (which only knew originHead): unpacks both unpushed commits + wip!
    const restored = await restoreToWorktreeCore({
      targetWorktreePath: dst,
      packBuffer: cap.packBuffer,
      expectedBundleSha256: cap.bundleSha256,
      snapshotCommitSha: cap.snapshotCommitSha,
      expectedBaseSha: originHead,
    });
    assert.equal(restored.applied, true);
    assert.equal(fs.readFileSync(path.join(dst, 'unpushed1.txt'), 'utf8'), 'commit-1\n');
    assert.equal(fs.readFileSync(path.join(dst, 'unpushed2.txt'), 'utf8'), 'commit-2\n');
    assert.equal(fs.readFileSync(path.join(dst, 'wip.txt'), 'utf8'), 'uncommitted-wip\n');

    // ensureInfoExcludeEntry writes to <commonDir>/info/exclude and never touches tracked .gitignore.
    const commonDir = path.join(src, '.git');
    const wtRoot = path.join(src, '.wisle-worktrees');
    fs.mkdirSync(wtRoot, { recursive: true });
    const changed1 = ensureInfoExcludeEntry(commonDir, src, wtRoot);
    const changed2 = ensureInfoExcludeEntry(commonDir, src, wtRoot);
    assert.equal(changed1, true);
    assert.equal(changed2, false);
    assert.equal(fs.existsSync(path.join(src, '.gitignore')), false);
    assert.match(fs.readFileSync(path.join(commonDir, 'info', 'exclude'), 'utf8'), /\.wisle-worktrees\//);
  });
});

test('git-snapshot-core enforces fail-closed dirty file limits and rejects symlink repoPath', async () => {
  await withTempRoot('wisle-snap-limits-', async (dir) => {
    const repo = path.join(dir, 'repo');
    initRepo(repo);
    fs.writeFileSync(path.join(repo, 'a.txt'), '1');
    fs.writeFileSync(path.join(repo, 'b.txt'), '2');
    fs.writeFileSync(path.join(repo, 'c.txt'), '3');

    await assert.rejects(
      () => createSubagentSeedCommit({
        repoPath: repo,
        seedId: 'too-many',
        maxDirtyFiles: 2,
      }),
      (err) => err?.code === 'WORKTREE_DIRTY_TOO_LARGE',
    );

    const linkPath = path.join(dir, 'repo-link');
    try {
      fs.symlinkSync(repo, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      return;
    }
    await assert.rejects(
      () => captureSnapshotCore({ repoPath: linkPath, snapshotId: 'symlink-denied' }),
      (err) => err?.code === 'SYMLINK_FORBIDDEN',
    );
  });
});

test('git-snapshot-core CJS facade and desktop vendor-module-loader expose identical hardened API', () => {
  const cjsCore = require('./git-snapshot-core.cjs');
  const { resolveVendorFile } = require('../../../src/shared/vendor-module-loader.js');
  const desktopCore = require(resolveVendorFile('dsh-shared', 'lib/git-snapshot-core.cjs'));
  assert.equal(cjsCore.HANDOFF_REF_PREFIX, HANDOFF_REF_PREFIX);
  assert.equal(desktopCore.HANDOFF_REF_PREFIX, HANDOFF_REF_PREFIX);
  assert.equal(typeof desktopCore.captureSnapshotCore, 'function');
  assert.equal(typeof desktopCore.restoreToWorktreeCore, 'function');
  assert.equal(desktopCore, cjsCore);
});

test('git-snapshot-core hardens safe prefix, optional locks, path boundaries, and buildNoFilterEnv fail-closed', async () => {
  assert.ok(GIT_SAFE_PREFIX.includes('submodule.recurse=false'));
  assert.equal(buildCleanGitEnv().GIT_OPTIONAL_LOCKS, '0');
  assert.equal(buildCleanGitEnv({ GIT_OPTIONAL_LOCKS: '1' }).GIT_OPTIONAL_LOCKS, '1');

  await withTempRoot('wisle-snap-bounds-', async (dir) => {
    const root = path.join(dir, 'root');
    fs.mkdirSync(root, { recursive: true });
    assert.equal(isPathInside(root, path.join(root, '..env')), true);
    assert.equal(isPathInside(root, path.join(root, '..')), false);
    assert.equal(isPathInside(root, path.join(dir, 'other')), false);

    // Corrupted git config triggers fail-closed GIT_CONFIG_FAILED instead of fail-open.
    const brokenRepo = path.join(dir, 'broken-repo');
    initRepo(brokenRepo);
    fs.writeFileSync(path.join(brokenRepo, '.git', 'config'), '[core\n  broken = \n', 'utf8');
    await assert.rejects(
      () => buildNoFilterEnv(brokenRepo),
      (err) => err?.code === 'GIT_CONFIG_FAILED',
    );
  });
});

test('git-snapshot-core rejects duplicate snapshotId by default and rolls back prevOid + ledger on overwrite failure', async () => {
  await withTempRoot('wisle-snap-dup-', async (dir) => {
    const repo = path.join(dir, 'repo');
    initRepo(repo);
    fs.writeFileSync(path.join(repo, 'file.txt'), 'v1\n', 'utf8');

    const cap1 = await captureSnapshotCore({
      repoPath: repo,
      snapshotId: 'dup-id',
      ownerId: 'owner-1',
    });

    fs.writeFileSync(path.join(repo, 'file.txt'), 'v2\n', 'utf8');
    await assert.rejects(
      () => captureSnapshotCore({
        repoPath: repo,
        snapshotId: 'dup-id',
        ownerId: 'owner-2',
      }),
      (err) => err?.code === 'SNAPSHOT_REF_EXISTS',
    );

    const commonDir = path.join(repo, '.git');
    assert.equal(git(repo, ['rev-parse', '--verify', cap1.refName]), cap1.snapshotCommitSha);
    assert.equal(readSnapshotLedger(commonDir).records[cap1.refName]?.ownerId, 'owner-1');

    // Explicit overwrite that fails during pack emission must restore prevOid and prev ledger record.
    await assert.rejects(
      () => captureSnapshotCore({
        repoPath: repo,
        snapshotId: 'dup-id',
        ownerId: 'owner-2',
        overwrite: true,
        maxPackBytes: 8,
      }),
      (err) => err?.code === 'GIT_COMMAND_FAILED',
    );
    assert.equal(git(repo, ['rev-parse', '--verify', cap1.refName]), cap1.snapshotCommitSha);
    assert.equal(readSnapshotLedger(commonDir).records[cap1.refName]?.ownerId, 'owner-1');
  });
});

test('git-snapshot-core handles empty baseSha, null packBuffer, and preserveStaged: false on HEAD and unborn repos', async () => {
  await withTempRoot('wisle-snap-regress-', async (dir) => {
    const repo = path.join(dir, 'repo');
    const headSha = initRepo(repo);
    const emptyBase = await negotiatePackBase(repo, headSha, { baseSha: '   ' });
    assert.equal(emptyBase.mode, 'head');
    assert.equal(emptyBase.baseSha, headSha);
    const fullBase = await negotiatePackBase(repo, headSha, { baseSha: null });
    assert.equal(fullBase.mode, 'full');
    assert.equal(fullBase.baseSha, null);

    fs.writeFileSync(path.join(repo, 'staged.txt'), 'staged-val\n', 'utf8');
    git(repo, ['add', 'staged.txt']);
    const cap = await captureSnapshotCore({
      repoPath: repo,
      snapshotId: 'unstaged-restore',
      emitPack: false,
    });

    // Clean working tree then restore from local ref with packBuffer: null and preserveStaged: false.
    git(repo, ['reset', '--hard', headSha]);
    const restored = await restoreToWorktreeCore({
      targetWorktreePath: repo,
      refName: cap.refName,
      packBuffer: null,
      preserveStaged: false,
      expectedBaseSha: headSha,
    });
    assert.equal(restored.applied, true);
    assert.equal(git(repo, ['diff', '--cached', '--name-only']), '');
    assert.equal(fs.readFileSync(path.join(repo, 'staged.txt'), 'utf8'), 'staged-val\n');

    // Unborn repo preserveStaged: false clears index without removing worktree file.
    const unborn = path.join(dir, 'unborn');
    fs.mkdirSync(unborn, { recursive: true });
    git(unborn, ['init', '-b', 'main']);
    git(unborn, ['config', 'core.autocrlf', 'false']);
    fs.writeFileSync(path.join(unborn, 'u.txt'), 'hello\n', 'utf8');
    git(unborn, ['add', 'u.txt']);
    const uCap = await captureSnapshotCore({
      repoPath: unborn,
      snapshotId: 'unborn-unstaged',
      emitPack: false,
    });
    git(unborn, ['read-tree', '--empty']);
    fs.rmSync(path.join(unborn, 'u.txt'));
    const uRestored = await restoreToWorktreeCore({
      targetWorktreePath: unborn,
      refName: uCap.refName,
      packBuffer: null,
      preserveStaged: false,
    });
    assert.equal(uRestored.applied, true);
    assert.equal(git(unborn, ['ls-files', '--cached']), '');
    assert.equal(fs.readFileSync(path.join(unborn, 'u.txt'), 'utf8'), 'hello\n');
  });
});
