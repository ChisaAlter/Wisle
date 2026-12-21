'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { withOwnedTempDir } = require('../../shared/fs-safe');
const {
  WORKSPACE_SNAPSHOT_SPEC_VERSION,
  buildWorkspaceSlug,
  validateWorkspaceRelPath,
  computeWorkspaceDigest,
  isSyncableLocalWorkspaceDir,
  packLocalWorkspace,
  verifyAndUnpackWorkspaceSnapshot,
  detectLocalWorkspaceConflicts,
  applyStagedWorkspaceToLocal,
  findWorkspaceBinding,
  saveWorkspaceBinding,
  isSecretEnvFileName,
} = require('./workspace-sync');

/** @param {string} baseDir @param {Record<string, string | Buffer>} files */
function writeTree(baseDir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(baseDir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

test('buildWorkspaceSlug and validateWorkspaceRelPath enforce strict path hygiene', () => {
  const slugA = buildWorkspaceSlug('C:\\Projects\\My App (v2)');
  const slugB = buildWorkspaceSlug('C:/Projects/My App (v2)');
  assert.equal(slugA, slugB, 'slug hash should normalize Windows backslashes');
  assert.match(slugA, /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
  assert.equal(slugA.includes('..'), false);

  assert.equal(validateWorkspaceRelPath('src/index.js'), 'src/index.js');
  assert.equal(validateWorkspaceRelPath('.env.example'), '.env.example');
  for (const bad of ['', '../escape.js', 'a/../b.js', '/etc/passwd', 'src\\win.js', 'C:drive.js', '.git/config', 'node_modules/pkg/index.js', '.wisle-staging/x', 'a/./b.js']) {
    assert.throws(() => validateWorkspaceRelPath(bad), { message: /.+/ }, `must reject ${bad}`);
  }
});

test('isSyncableLocalWorkspaceDir excludes empty, missing, no-workspace, and dshHome internal dirs', async () => {
  await withOwnedTempDir('wisle-ws-syncable-', async (tmpDir) => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    const noWs = path.join(dshHome, 'no-workspace');
    const botDir = path.join(dshHome, 'data', 'bots', 'bot-1');
    const projDir = path.join(tmpDir, 'my-project');
    fs.mkdirSync(noWs, { recursive: true });
    fs.mkdirSync(botDir, { recursive: true });
    fs.mkdirSync(projDir, { recursive: true });

    assert.equal(isSyncableLocalWorkspaceDir('', dshHome), false);
    assert.equal(isSyncableLocalWorkspaceDir(path.join(tmpDir, 'does-not-exist'), dshHome), false);
    assert.equal(isSyncableLocalWorkspaceDir(noWs, dshHome), false);
    assert.equal(isSyncableLocalWorkspaceDir(botDir, dshHome), false);
    assert.equal(isSyncableLocalWorkspaceDir(dshHome, dshHome), false);
    assert.equal(isSyncableLocalWorkspaceDir(projDir, dshHome), true);
  });
});

test('packLocalWorkspace skips excluded trees/symlinks, normalizes mode, sorts ASCII, and unpacks deterministically', async () => {
  await withOwnedTempDir('wisle-ws-pack-', async (tmpDir) => {
    const projDir = path.join(tmpDir, 'demo-app');
    writeTree(projDir, {
      'src/b.js': 'export const b = 2;\n',
      'src/a.js': 'export const a = 1;\n',
      'README.md': '# Demo\n',
      '.git/HEAD': 'ref: refs/heads/main\n',
      'node_modules/leftpad/index.js': 'module.exports = 1;\n',
      'dist/bundle.js': 'compiled;\n',
      '.wisle-internal/secret.txt': 'internal\n',
      'src/.DS_Store': 'junk',
    });
    // Optional symlink test (skip gracefully if Windows lacks symlink privilege)
    try {
      fs.symlinkSync(path.join(projDir, 'README.md'), path.join(projDir, 'README-link.md'));
    } catch {
      /* Symlink privilege unavailable on unprivileged Windows; skip symlink creation. */
    }

    const packed = packLocalWorkspace(projDir);
    assert.equal(packed.snapshot.specVersion, WORKSPACE_SNAPSHOT_SPEC_VERSION);
    assert.equal(packed.fileCount, 3);
    assert.deepEqual(
      packed.entries.map((e) => e.relPath),
      ['README.md', 'src/a.js', 'src/b.js'],
      'entries must be strictly ASCII sorted and exclude .git/node_modules/dist/.wisle-*',
    );
    for (const entry of packed.entries) {
      assert.ok(entry.mode === 0o644 || entry.mode === 0o755, `mode must be normalized: ${entry.mode}`);
    }
    assert.equal(packed.workspaceDigest, computeWorkspaceDigest(packed.entries));
    assert.equal(packed.snapshot.workspaceDigest, packed.workspaceDigest);

    const unpackDir = path.join(tmpDir, 'unpacked');
    const unpacked = verifyAndUnpackWorkspaceSnapshot(packed.snapshot, unpackDir);
    assert.equal(unpacked.fileCount, 3);
    assert.equal(unpacked.workspaceDigest, packed.workspaceDigest);
    assert.equal(fs.readFileSync(path.join(unpackDir, 'src', 'a.js'), 'utf8'), 'export const a = 1;\n');
    assert.equal(fs.existsSync(path.join(unpackDir, '.git')), false);
    assert.equal(fs.existsSync(path.join(unpackDir, 'node_modules')), false);
  });
});

test('packLocalWorkspace enforces MAX_SINGLE_FILE_BYTES and MAX_FILE_COUNT limits with WORKSPACE_SYNC_TOO_LARGE', async () => {
  await withOwnedTempDir('wisle-ws-limits-', async (tmpDir) => {
    const projDir = path.join(tmpDir, 'big-proj');
    writeTree(projDir, {
      'a.txt': 'hello',
      'b.txt': 'world',
    });
    assert.throws(
      () => packLocalWorkspace(projDir, { maxFileCount: 1 }),
      (/** @type {any} */ err) => err?.code === 'WORKSPACE_SYNC_TOO_LARGE',
    );
    assert.throws(
      () => packLocalWorkspace(projDir, { maxSingleFileBytes: 3 }),
      (/** @type {any} */ err) => err?.code === 'WORKSPACE_SYNC_TOO_LARGE',
    );
    assert.throws(
      () => packLocalWorkspace(projDir, { maxTotalBytes: 8 }),
      (/** @type {any} */ err) => err?.code === 'WORKSPACE_SYNC_TOO_LARGE',
    );
  });
});

test('verifyAndUnpackWorkspaceSnapshot rejects tampered archiveSha256, workspaceDigest, and traversal paths', async () => {
  await withOwnedTempDir('wisle-ws-tamper-', async (tmpDir) => {
    const projDir = path.join(tmpDir, 'src-proj');
    writeTree(projDir, { 'index.js': 'console.log(1);\n' });
    const packed = packLocalWorkspace(projDir);

    // Tampered archiveSha256
    assert.throws(
      () => verifyAndUnpackWorkspaceSnapshot({ ...packed.snapshot, archiveSha256: '0'.repeat(64) }, path.join(tmpDir, 'u1')),
      (/** @type {any} */ err) => err?.code === 'BUNDLE_INTEGRITY_ERROR',
    );

    // Tampered workspaceDigest
    assert.throws(
      () => verifyAndUnpackWorkspaceSnapshot({ ...packed.snapshot, workspaceDigest: 'f'.repeat(64) }, path.join(tmpDir, 'u2')),
      (/** @type {any} */ err) => err?.code === 'BUNDLE_INTEGRITY_ERROR',
    );

    // Path traversal inside crafted archive
    const evilContent = Buffer.from('pwned');
    const evilHash = crypto.createHash('sha256').update(evilContent).digest('hex');
    const evilEntries = [{ relPath: '../escape.js', sha256: evilHash, bytes: evilContent.length, mode: 0o644, contentBase64: evilContent.toString('base64') }];
    const evilGzip = zlib.gzipSync(Buffer.from(JSON.stringify({ entries: evilEntries })));
    const evilArchiveSha = crypto.createHash('sha256').update(evilGzip).digest('hex');
    const evilDigest = computeWorkspaceDigest([{ relPath: '../escape.js', sha256: evilHash, bytes: evilContent.length, mode: 0o644 }]);
    assert.throws(
      () => verifyAndUnpackWorkspaceSnapshot({
        specVersion: 1,
        workspaceSlug: 'evil-12345678',
        fileCount: 1,
        totalBytes: evilContent.length,
        workspaceDigest: evilDigest,
        codec: 'gzip',
        archiveSha256: evilArchiveSha,
        archiveBase64: evilGzip.toString('base64'),
      }, path.join(tmpDir, 'u3')),
      (/** @type {any} */ err) => err?.code === 'WORKSPACE_PATH_INVALID',
    );
    assert.equal(fs.existsSync(path.join(tmpDir, 'escape.js')), false);
  });
});

test('detectLocalWorkspaceConflicts and applyStagedWorkspaceToLocal handle edits, deletes, untracked files, and conflict protection', async () => {
  await withOwnedTempDir('wisle-ws-apply-', async (tmpDir) => {
    const localDir = path.join(tmpDir, 'local-repo');
    writeTree(localDir, {
      'src/app.js': 'console.log("v1");\n',
      'src/old.js': 'legacy();\n',
      '.git/config': '[core]\n\trepositoryformatversion = 0\n',
      'node_modules/pkg/index.js': 'module.exports = 42;\n',
    });
    const baselinePack = packLocalWorkspace(localDir);

    // Simulate cloud editing src/app.js, deleting src/old.js, and adding src/new.js
    const cloudDir = path.join(tmpDir, 'cloud-repo');
    writeTree(cloudDir, {
      'src/app.js': 'console.log("v2-from-cloud");\n',
      'src/new.js': 'export const added = true;\n',
    });
    const cloudPack = packLocalWorkspace(cloudDir);
    const stagedDir = path.join(tmpDir, 'staged-ws');
    const unpacked = verifyAndUnpackWorkspaceSnapshot(cloudPack.snapshot, stagedDir);

    // Local user adds an unrelated untracked file (not in baseline and not in cloud) -> should NOT conflict or be deleted
    writeTree(localDir, { 'notes.local.txt': 'keep me' });
    const cleanCheck = detectLocalWorkspaceConflicts(localDir, baselinePack.baselineFiles, unpacked.entries);
    assert.deepEqual(cleanCheck.conflicts, []);
    assert.deepEqual(cleanCheck.toDelete, ['src/old.js']);

    // Now local user concurrently modifies src/app.js -> MUST conflict under default policy
    fs.writeFileSync(path.join(localDir, 'src', 'app.js'), 'console.log("local-concurrent-edit");\n');
    const conflictCheck = detectLocalWorkspaceConflicts(localDir, baselinePack.baselineFiles, unpacked.entries);
    assert.deepEqual(conflictCheck.conflicts, ['src/app.js']);

    assert.throws(
      () => applyStagedWorkspaceToLocal(localDir, stagedDir, {
        baselineFiles: baselinePack.baselineFiles,
        cloudEntries: unpacked.entries,
        conflictPolicy: 'fail',
      }),
      (/** @type {any} */ err) => err?.code === 'WORKSPACE_LOCAL_CONFLICT' && Array.isArray(err.conflicts) && err.conflicts[0] === 'src/app.js',
    );
    // Original local file untouched after conflict abort
    assert.equal(fs.readFileSync(path.join(localDir, 'src', 'app.js'), 'utf8'), 'console.log("local-concurrent-edit");\n');
    assert.equal(fs.existsSync(path.join(localDir, 'src', 'old.js')), true);

    // With conflictPolicy: 'overwrite', cloud changes apply cleanly while preserving .git, node_modules, and untracked notes
    const applied = applyStagedWorkspaceToLocal(localDir, stagedDir, {
      baselineFiles: baselinePack.baselineFiles,
      cloudEntries: unpacked.entries,
      conflictPolicy: 'overwrite',
    });
    assert.equal(applied.synced, true);
    assert.deepEqual(applied.deletedFiles, ['src/old.js']);
    assert.equal(fs.readFileSync(path.join(localDir, 'src', 'app.js'), 'utf8'), 'console.log("v2-from-cloud");\n');
    assert.equal(fs.readFileSync(path.join(localDir, 'src', 'new.js'), 'utf8'), 'export const added = true;\n');
    assert.equal(fs.existsSync(path.join(localDir, 'src', 'old.js')), false);
    assert.equal(fs.readFileSync(path.join(localDir, 'notes.local.txt'), 'utf8'), 'keep me');
    assert.equal(fs.readFileSync(path.join(localDir, '.git', 'config'), 'utf8'), '[core]\n\trepositoryformatversion = 0\n');
    assert.equal(fs.readFileSync(path.join(localDir, 'node_modules', 'pkg', 'index.js'), 'utf8'), 'module.exports = 42;\n');
  });
});

test('BUG-007: .env secret family is never packed, is rejected on unpack, and local .env is never overwritten or deleted', async () => {
  for (const secret of ['.env', '.ENV', '.Env.local', '.env.local', '.ENV.PRODUCTION', '.env.production', '.env.development.local']) {
    assert.equal(isSecretEnvFileName(secret), true, secret);
  }
  for (const safe of ['.env.example', '.ENV.EXAMPLE', '.env.sample', '.env.template', '.env.dist', '.env.defaults', '.ENV.DEFAULTS', 'env.txt', '.envrc']) {
    assert.equal(isSecretEnvFileName(safe), false, safe);
  }

  await withOwnedTempDir('wisle-ws-env-', async (tmpDir) => {
    const projDir = path.join(tmpDir, 'env-app');
    writeTree(projDir, {
      'src/app.js': 'v1\n',
      '.env': 'TOP_SECRET=1\n',
      '.env.local': 'LOCAL_SECRET=2\n',
      '.env.production': 'PROD_SECRET=3\n',
      'apps/web/.env': 'NESTED_SECRET=4\n',
      'apps/web/.Env.Secret': 'MIXED_CASE_SECRET=5\n',
      '.kube/config': 'KUBE_SECRET=6\n',
      '.env.example': 'TOP_SECRET=\n',
      '.env.defaults': 'DEFAULT_FLAG=1\n',
    });
    const packed = packLocalWorkspace(projDir);
    assert.deepEqual(packed.entries.map((e) => e.relPath), ['.env.defaults', '.env.example', 'src/app.js'], 'secret .env and .kube files must be skipped, safe templates kept');
    assert.deepEqual(Object.keys(packed.baselineFiles), ['.env.defaults', '.env.example', 'src/app.js']);
    const archiveText = zlib.gunzipSync(Buffer.from(packed.snapshot.archiveBase64, 'base64')).toString('utf8');
    for (const secretValue of ['TOP_SECRET=1', 'LOCAL_SECRET=2', 'PROD_SECRET=3', 'NESTED_SECRET=4', 'MIXED_CASE_SECRET=5', 'KUBE_SECRET=6']) {
      assert.equal(archiveText.includes(Buffer.from(secretValue).toString('base64')), false, `${secretValue} must not be in the archive`);
    }

    // A crafted/malicious cloud snapshot carrying secret env or .kube files is rejected on unpack.
    for (const relPath of ['.env', '.ENV', '.Env.local', '.env.local', '.env.production', 'apps/web/.env', '.kube/config', 'infra/.KUBE/config']) {
      const content = Buffer.from('EVIL=1');
      const sha = crypto.createHash('sha256').update(content).digest('hex');
      const entries = [{ relPath, sha256: sha, bytes: content.length, mode: 0o644, contentBase64: content.toString('base64') }];
      const gz = zlib.gzipSync(Buffer.from(JSON.stringify({ entries })));
      assert.throws(
        () => verifyAndUnpackWorkspaceSnapshot({
          specVersion: 1,
          workspaceSlug: 'envbad-12345678',
          fileCount: 1,
          totalBytes: content.length,
          workspaceDigest: computeWorkspaceDigest([{ relPath, sha256: sha, bytes: content.length, mode: 0o644 }]),
          codec: 'gzip',
          archiveSha256: crypto.createHash('sha256').update(gz).digest('hex'),
          archiveBase64: gz.toString('base64'),
        }, path.join(tmpDir, `unpack-${relPath.replace(/[^a-z]/gi, '_')}`)),
        (/** @type {any} */ err) => err?.code === 'WORKSPACE_PATH_INVALID',
        `must reject ${relPath}`,
      );
    }

    // Round-trip apply: local secrets are untouched, even when a legacy baseline recorded `.env` and the cloud no longer has it.
    const cloudDir = path.join(tmpDir, 'cloud');
    writeTree(cloudDir, { 'src/app.js': 'v2-cloud\n', '.env.example': 'TOP_SECRET=\n' });
    const cloudPack = packLocalWorkspace(cloudDir);
    const staged = path.join(tmpDir, 'staged');
    const unpacked = verifyAndUnpackWorkspaceSnapshot(cloudPack.snapshot, staged);
    const legacyBaseline = { ...packed.baselineFiles, '.env': crypto.createHash('sha256').update('TOP_SECRET=1\n').digest('hex') };
    for (const conflictPolicy of ['fail', 'overwrite']) {
      const res = applyStagedWorkspaceToLocal(projDir, staged, { baselineFiles: legacyBaseline, cloudEntries: unpacked.entries, conflictPolicy });
      assert.equal(res.synced, true, conflictPolicy);
      assert.equal(res.deletedFiles.includes('.env'), false, conflictPolicy);
      assert.equal(fs.readFileSync(path.join(projDir, 'src', 'app.js'), 'utf8'), 'v2-cloud\n');
      assert.equal(fs.readFileSync(path.join(projDir, '.env'), 'utf8'), 'TOP_SECRET=1\n');
      assert.equal(fs.readFileSync(path.join(projDir, '.env.local'), 'utf8'), 'LOCAL_SECRET=2\n');
      assert.equal(fs.readFileSync(path.join(projDir, 'apps', 'web', '.env'), 'utf8'), 'NESTED_SECRET=4\n');
      fs.writeFileSync(path.join(projDir, 'src', 'app.js'), 'v1\n');
    }
  });
});
test('workspaceBindings helpers save and lookup by cloud, logical, and local session IDs', () => {
  const storeData = {};
  saveWorkspaceBinding(storeData, {
    spaceId: 'spc_1',
    localCwd: path.resolve('demo-proj'),
    baselineFiles: { 'a.js': '1'.repeat(64) },
    workspaceDigest: '2'.repeat(64),
    cloudRawSessionId: 'cloud_s1',
    logicalSessionId: 'log_s1',
    localSessionId: 'loc_s1',
    updatedAtMs: 12345,
  });
  assert.equal(findWorkspaceBinding(storeData, { spaceId: 'spc_1', cloudRawSessionId: 'cloud_s1' })?.localCwd, path.resolve('demo-proj'));
  assert.equal(findWorkspaceBinding(storeData, { logicalSessionId: 'log_s1' })?.workspaceDigest, '2'.repeat(64));
  assert.equal(findWorkspaceBinding(storeData, { localSessionId: 'loc_s1' })?.cloudRawSessionId, 'cloud_s1');
  assert.equal(findWorkspaceBinding(storeData, { spaceId: 'spc_other', cloudRawSessionId: 'cloud_s1' }), null);
});
