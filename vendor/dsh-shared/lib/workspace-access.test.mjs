import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripSafeLocalExtendedPrefix } from './path-guard.mjs';
import {
  assertNoGitAncestor,
  authorizeWorkspaceAccess,
  checkNoGitAncestor,
  clampTaskScope,
  extractPatchTargets,
  extractWriteTargets,
  isV1WhaleHomeOverlap,
  openAuthorizedPathHandle,
  overlapsSubtree,
  validateWorkspaceBoundary,
} from './workspace-access.mjs';

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('stripSafeLocalExtendedPrefix strips only safe local drive prefixes and rejects UNC/device/forged prefixes', () => {
  assert.equal(stripSafeLocalExtendedPrefix('\\\\?\\C:\\Users\\alice\\repo'), 'C:\\Users\\alice\\repo');
  assert.equal(stripSafeLocalExtendedPrefix('\\\\?\\d:\\'), 'd:\\');
  assert.equal(stripSafeLocalExtendedPrefix('C:\\Users\\alice\\repo'), 'C:\\Users\\alice\\repo');
  assert.equal(stripSafeLocalExtendedPrefix('/tmp/repo'), '/tmp/repo');
  assert.equal(stripSafeLocalExtendedPrefix('src/app.js'), 'src/app.js');

  const rejected = [
    '\\\\?\\UNC\\server\\share\\file.txt',
    '\\\\?\\unc\\server\\share',
    '\\\\.\\PhysicalDrive0',
    '\\\\.\\C:\\Windows\\System32',
    '\\\\.\\pipe\\docker_engine',
    '//?/C:/Windows/System32',
    '//./C:/Windows/System32',
    '\\??\\C:\\Windows\\System32',
    '\\\\?\\Volume{12345678-1234-1234-1234-1234567890ab}\\file.txt',
    '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1',
    '\\\\?\\C:relative\\path',
    '\\\\?\\C:/forward/slash',
    '\\\\?\\C:\\safe\\..\\secret',
    '\\\\?\\',
  ];
  for (const raw of rejected) {
    assert.throws(
      () => stripSafeLocalExtendedPrefix(raw),
      (err) => err?.code === 'UNSAFE_EXTENDED_PATH',
      `expected rejection for ${raw}`,
    );
  }
});

test('authorizeWorkspaceAccess rejects pre-fold syntax attacks before path folding', (t) => {
  const root = makeTempDir(t, 'dsh-ws-syntax-');
  const ctx = { trustedRoots: [{ rootId: 'ws', canonicalPath: root }] };

  const attacks = [
    // NTFS ADS (before fold and via traversal)
    { target: 'notes.txt:Zone.Identifier', expectedCode: 'ntfs_ads_denied' },
    { target: 'sub/file.txt:$DATA', expectedCode: 'ntfs_ads_denied' },
    { target: 'foo:ads/../ok.txt', expectedCode: 'ntfs_ads_denied' },
    { target: 'C:relative.txt', expectedCode: 'drive_relative_path_denied' },
    // Extended / device prefixes
    { target: '\\\\?\\C:\\Windows\\win.ini', expectedCode: 'extended_or_device_path_denied' },
    { target: '\\\\.\\COM1', expectedCode: 'extended_or_device_path_denied' },
    { target: '//?/C:/foo', expectedCode: 'extended_or_device_path_denied' },
    { target: '\\??\\C:\\foo', expectedCode: 'extended_or_device_path_denied' },
    // Unauthorized UNC
    { target: '\\\\fileserver\\share\\secret.txt', expectedCode: 'unauthorized_unc_denied' },
    { target: '//fileserver/share/secret.txt', expectedCode: 'unauthorized_unc_denied' },
    // Trailing dot / space (before fold)
    { target: 'readme.md.', expectedCode: 'trailing_dot_or_space_denied' },
    { target: 'readme.md ', expectedCode: 'trailing_dot_or_space_denied' },
    { target: 'dir./../ok.txt', expectedCode: 'trailing_dot_or_space_denied' },
    { target: 'dir /../ok.txt', expectedCode: 'trailing_dot_or_space_denied' },
    { target: '...', expectedCode: 'trailing_dot_or_space_denied' },
    // Windows reserved device names (with and without extensions, before fold)
    { target: 'CON', expectedCode: 'windows_reserved_device_name_denied' },
    { target: 'prn.txt', expectedCode: 'windows_reserved_device_name_denied' },
    { target: 'sub/AUX.json', expectedCode: 'windows_reserved_device_name_denied' },
    { target: 'sub/nul.md', expectedCode: 'windows_reserved_device_name_denied' },
    { target: 'COM1', expectedCode: 'windows_reserved_device_name_denied' },
    { target: 'sub/com9.log', expectedCode: 'windows_reserved_device_name_denied' },
    { target: 'LPT1', expectedCode: 'windows_reserved_device_name_denied' },
    { target: 'sub/lpt9.tar.gz', expectedCode: 'windows_reserved_device_name_denied' },
    { target: 'CON/../ok.txt', expectedCode: 'windows_reserved_device_name_denied' },
  ];

  for (const { target, expectedCode } of attacks) {
    const res = authorizeWorkspaceAccess(ctx, { tool: 'write_file', kind: 'write', rawTargets: [target] });
    assert.equal(res.ok, false, `expected denial for ${target}`);
    assert.equal(res.code, expectedCode, `unexpected code for ${target}: ${res.code} (${res.reason})`);
  }

  // Legitimate filenames that merely share prefixes with reserved names are allowed
  const okRes = authorizeWorkspaceAccess(ctx, {
    tool: 'write_file',
    kind: 'write',
    rawTargets: ['src/console.js', 'src/common.js', '.nul', 'src/sub/../ok.txt'],
  });
  assert.equal(okRes.ok, true);
  assert.deepEqual(
    okRes.resolvedTargets.map((item) => item.relPath),
    ['src/console.js', 'src/common.js', '.nul', 'src/ok.txt'],
  );
});

test('authorizeWorkspaceAccess enforces trustedRoots, .git, protectedRelPaths, scopeCeiling, and writePaths', (t) => {
  const root = makeTempDir(t, 'dsh-ws-policy-');
  const outside = makeTempDir(t, 'dsh-ws-outside-');
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });

  // Outside root rejected
  const esc = authorizeWorkspaceAccess(
    { trustedRoots: [{ rootId: 'main', canonicalPath: root }] },
    { kind: 'read', rawTargets: [path.join(outside, 'secret.txt')] },
  );
  assert.equal(esc.ok, false);
  assert.equal(esc.code, 'outside_trusted_roots');

  // .git denied by default, allowed when allowGitRepo: true
  const gitDenied = authorizeWorkspaceAccess(
    { trustedRoots: [{ rootId: 'main', canonicalPath: root }] },
    { kind: 'read', rawTargets: ['.git/config'] },
  );
  assert.equal(gitDenied.ok, false);
  assert.equal(gitDenied.code, 'git_metadata_denied');

  const gitAllowed = authorizeWorkspaceAccess(
    { trustedRoots: [{ rootId: 'main', canonicalPath: root, allowGitRepo: true }] },
    { kind: 'read', rawTargets: ['.git/config'] },
  );
  assert.equal(gitAllowed.ok, true);

  // protectedRelPaths blocks mutations but permits reads
  const protCtx = {
    trustedRoots: [{ rootId: 'main', canonicalPath: root }],
    protectedRelPaths: new Set(['.env', 'secrets']),
  };
  assert.equal(authorizeWorkspaceAccess(protCtx, { kind: 'read', rawTargets: ['.env'] }).ok, true);
  const protWrite = authorizeWorkspaceAccess(protCtx, { kind: 'write', rawTargets: ['secrets/key.pem'] });
  assert.equal(protWrite.ok, false);
  assert.equal(protWrite.code, 'protected_path_denied');

  // readonly / research block write, allow read
  for (const ceiling of ['readonly', 'research']) {
    const roCtx = { trustedRoots: [{ rootId: 'main', canonicalPath: root }], scopeCeiling: ceiling };
    assert.equal(authorizeWorkspaceAccess(roCtx, { kind: 'read', rawTargets: ['docs/a.md'] }).ok, true);
    const denied = authorizeWorkspaceAccess(roCtx, { kind: 'write', rawTargets: ['docs/a.md'] });
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'scope_denied');
  }

  // docs ceiling allows doc extensions and rejects code extensions
  const docsCtx = {
    trustedRoots: [{ rootId: 'main', canonicalPath: root }],
    scopeCeiling: 'docs',
    writePaths: ['docs'],
  };
  assert.equal(authorizeWorkspaceAccess(docsCtx, { kind: 'write', rawTargets: ['docs/guide.md'] }).ok, true);
  const nonDoc = authorizeWorkspaceAccess(docsCtx, { kind: 'write', rawTargets: ['docs/script.js'] });
  assert.equal(nonDoc.ok, false);
  assert.equal(nonDoc.code, 'docs_only_denied');

  // writePaths enforcement under development
  const devCtx = {
    trustedRoots: [{ rootId: 'main', canonicalPath: root }],
    scopeCeiling: 'development',
    writePaths: ['src/allowed.js', 'docs'],
  };
  assert.equal(authorizeWorkspaceAccess(devCtx, { kind: 'write', rawTargets: ['src/allowed.js', 'docs/note.md'] }).ok, true);
  const outScope = authorizeWorkspaceAccess(devCtx, { kind: 'write', rawTargets: ['src/other.js'] });
  assert.equal(outScope.ok, false);
  assert.equal(outScope.code, 'write_path_denied');

  // Most-specific trusted root selection
  const nested = path.join(root, 'src');
  const multi = authorizeWorkspaceAccess(
    {
      trustedRoots: [
        { rootId: 'outer', canonicalPath: root },
        { rootId: 'inner', canonicalPath: nested },
      ],
    },
    { kind: 'read', rawTargets: [path.join(nested, 'index.js')] },
  );
  assert.equal(multi.ok, true);
  assert.equal(multi.resolvedTargets[0].rootId, 'inner');
  assert.equal(multi.resolvedTargets[0].relPath, 'index.js');
});

test('validateWorkspaceBoundary enforces bidirectional overlapsSubtree on dshHome, extraForbiddenRoots, and system roots', (t) => {
  const container = makeTempDir(t, 'dsh-ws-bound-');
  const projectDir = path.join(container, 'my-repo');
  const dshHome = path.join(container, 'dsh-home');
  const dshChild = path.join(dshHome, 'data', 'bots');
  const forbidden = path.join(container, 'forbidden-root');
  const forbiddenChild = path.join(forbidden, 'sub');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(dshChild, { recursive: true });
  fs.mkdirSync(forbiddenChild, { recursive: true });

  // Normal sibling project directory succeeds
  const valid = validateWorkspaceBoundary(projectDir, { dshHome, extraForbiddenRoots: [forbidden] });
  assert.equal(valid.ok, true);
  assert.equal(valid.canonicalPath, fs.realpathSync.native(projectDir));

  // Bidirectional overlap with dshHome: self, descendant, and parent are all denied
  assert.equal(validateWorkspaceBoundary(dshHome, { dshHome }).ok, false);
  assert.equal(validateWorkspaceBoundary(dshChild, { dshHome }).ok, false);
  assert.equal(validateWorkspaceBoundary(container, { dshHome }).ok, false);

  // Bidirectional overlap with extraForbiddenRoots: self, descendant, and parent are all denied
  assert.equal(validateWorkspaceBoundary(forbidden, { extraForbiddenRoots: [forbidden] }).ok, false);
  assert.equal(validateWorkspaceBoundary(forbiddenChild, { extraForbiddenRoots: [forbidden] }).ok, false);
  assert.equal(validateWorkspaceBoundary(container, { extraForbiddenRoots: [forbidden] }).ok, false);

  // Home dir, temp root, filesystem root, and relative paths are denied
  assert.equal(validateWorkspaceBoundary(os.homedir()).ok, false);
  assert.equal(validateWorkspaceBoundary(path.dirname(os.homedir())).ok, false);
  assert.equal(validateWorkspaceBoundary(os.tmpdir()).ok, false);
  assert.equal(validateWorkspaceBoundary(path.parse(projectDir).root).ok, false);
  assert.equal(validateWorkspaceBoundary('relative/dir').ok, false);

  // Bidirectional overlapsSubtree helper
  assert.equal(overlapsSubtree(container, dshChild), true);
  assert.equal(overlapsSubtree(dshChild, container), true);
  assert.equal(overlapsSubtree(projectDir, dshHome), false);
});

test('clampTaskScope monotonically narrows scope and explicitly flags writeDenied on empty intersection', () => {
  // Cannot widen ceiling
  const narrowed = clampTaskScope(
    { scopeCeiling: 'docs', writePaths: ['docs'] },
    { scopeCeiling: 'development', writePaths: ['docs/api'] },
  );
  assert.equal(narrowed.scopeCeiling, 'docs');
  assert.deepEqual(narrowed.writePaths, ['docs/api']);
  assert.equal(narrowed.writeDenied, false);

  // Disjoint writePaths intersection -> explicit writeDenied: true
  const disjoint = clampTaskScope(
    { scopeCeiling: 'development', writePaths: ['src/core'] },
    { scopeCeiling: 'development', writePaths: ['docs/guide.md'] },
  );
  assert.equal(disjoint.scopeCeiling, 'development');
  assert.equal(disjoint.writeDenied, true);
  assert.deepEqual(disjoint.writePaths, []);

  // All-invalid writePaths fails closed
  const invalidOnly = clampTaskScope(
    { scopeCeiling: 'development' },
    { scopeCeiling: 'development', writePaths: ['../escape', '.git/config', 'CON'] },
  );
  assert.equal(invalidOnly.writeDenied, true);

  // Readonly ceiling stays locked
  const ro = clampTaskScope({ scopeCeiling: 'readonly' }, { scopeCeiling: 'development', writePaths: ['src'] });
  assert.equal(ro.scopeCeiling, 'readonly');
  assert.equal(ro.writeDenied, true);
});

test('extractPatchTargets and extractWriteTargets parse patch headers, path keys, and edits arrays', () => {
  const patch = [
    '*** Begin Patch',
    '*** Add File: src/new.js',
    '+export const x = 1;',
    '*** Update File: docs/README.md',
    '*** Move to: docs/GUIDE.md',
    '*** Delete File: old.txt',
    '*** End Patch',
  ].join('\n');

  assert.deepEqual(extractPatchTargets(patch), ['src/new.js', 'docs/README.md', 'docs/GUIDE.md', 'old.txt']);
  assert.deepEqual(extractWriteTargets('apply_patch', { input: patch }), ['src/new.js', 'docs/README.md', 'docs/GUIDE.md', 'old.txt']);
  assert.deepEqual(extractWriteTargets('move_file', { source: 'a.js', destination: 'b.js' }), ['a.js', 'b.js']);
  assert.deepEqual(
    extractWriteTargets('multi_edit', { edits: [{ path: 'src/a.js' }, { filePath: 'src/b.js' }] }),
    ['src/a.js', 'src/b.js'],
  );
  assert.equal(extractWriteTargets('write_file', { content: 'no path here' }), null);
  assert.equal(extractPatchTargets('not a patch'), null);
});

test('openAuthorizedPathHandle blocks pre-fold attacks, 8.3 aliases, junctions, multi-hardlinks, descendant bypasses, and v1 whale home', (t) => {
  const container = makeTempDir(t, 'dsh-ws-handle-');
  const dshHome = path.join(container, 'dsh-home');
  const v1Whale = path.join(dshHome, 'data', 'whale');
  const root = path.join(dshHome, 'data', 'bots', 'alpha');
  const outside = path.join(container, 'outside');
  fs.mkdirSync(path.join(root, '.whale'), { recursive: true });
  fs.mkdirSync(path.join(root, 'sub', 'nested'), { recursive: true });
  fs.mkdirSync(v1Whale, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });

  const botJson = path.join(root, 'bot.json');
  const agentsMd = path.join(root, 'AGENTS.md');
  const notesMd = path.join(root, 'NOTES.md');
  const outsideSecret = path.join(outside, 'secret.txt');
  fs.writeFileSync(botJson, '{"id":"b1"}\n', 'utf8');
  fs.writeFileSync(agentsMd, '# Agents\n', 'utf8');
  fs.writeFileSync(notesMd, '# Notes\n', 'utf8');
  fs.writeFileSync(outsideSecret, 'top-secret\n', 'utf8');
  fs.writeFileSync(path.join(root, '.whale', 'bot-tools.json'), '{"servers":[]}\n', 'utf8');
  fs.writeFileSync(path.join(root, 'sub', 'nested', 'bot.json'), '{}', 'utf8');

  const isManaged = (rel) => {
    const low = rel.toLowerCase();
    return low === 'bot.json' || low === 'agents.md' || low === '.whale' || low.startsWith('.whale/') || low.endsWith('/bot.json');
  };

  // 1. Pre-fold syntax attacks denied
  for (const [bad, code] of [
    ['NOTES.md:Zone.Identifier', 'ntfs_ads_denied'],
    ['\\\\?\\C:\\Windows\\win.ini', 'extended_or_device_path_denied'],
    ['\\??\\C:\\Windows\\win.ini', 'extended_or_device_path_denied'],
    ['C:relative.md', 'drive_relative_path_denied'],
    ['C:', 'drive_relative_path_denied'],
    ['\\\\server\\share\\file.md', 'unauthorized_unc_denied'],
    ['bot.json.', 'trailing_dot_or_space_denied'],
    ['bot.json ', 'trailing_dot_or_space_denied'],
    ['CON.txt', 'windows_reserved_device_name_denied'],
  ]) {
    const res = openAuthorizedPathHandle(root, bad, { mode: 'write', isManagedRelPath: isManaged });
    assert.equal(res.ok, false, `expected denial for ${bad}`);
    assert.equal(res.code, code, `unexpected code for ${bad}: ${res.code}`);
  }

  // 2. Windows 8.3 short-name expansion via realpathSync.native resolves BOT~1.JSO / AGENTS~1.MD -> managed_path_denied
  const realRoot = fs.realpathSync.native(root);
  const shortAliasMap = new Map([
    [path.join(realRoot, 'BOT~1.JSO').toLowerCase(), fs.realpathSync.native(botJson)],
    [path.join(realRoot, 'AGENTS~1.MD').toLowerCase(), fs.realpathSync.native(agentsMd)],
  ]);
  const fsOverrides = {
    lstatSync(p) {
      const mapped = shortAliasMap.get(path.resolve(p).toLowerCase());
      return fs.lstatSync(mapped || p);
    },
    realpathNative(p) {
      const mapped = shortAliasMap.get(path.resolve(p).toLowerCase());
      return fs.realpathSync.native(mapped || p);
    },
  };
  for (const alias of ['BOT~1.JSO', 'AGENTS~1.MD']) {
    const denied = openAuthorizedPathHandle(root, alias, { mode: 'write', isManagedRelPath: isManaged, fsOverrides });
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'managed_path_denied');
  }

  // 3. Real Windows junction (or POSIX dir symlink) rejected at segment boundary
  const junctionPath = path.join(root, 'escape-junc');
  fs.symlinkSync(outside, junctionPath, process.platform === 'win32' ? 'junction' : 'dir');
  const juncWrite = openAuthorizedPathHandle(root, 'escape-junc/secret.txt', { mode: 'write' });
  assert.equal(juncWrite.ok, false);
  assert.equal(juncWrite.code, 'symlink_or_junction_denied');

  // 4. Real multi-hardlink (`fs.linkSync`) rejected on write/delete/move, allowed on read
  const hardlinkToManaged = path.join(root, 'harmless-alias.md');
  fs.linkSync(botJson, hardlinkToManaged);
  const hlWrite = openAuthorizedPathHandle(root, 'harmless-alias.md', { mode: 'write', isManagedRelPath: isManaged });
  assert.equal(hlWrite.ok, false);
  assert.equal(hlWrite.code, 'multiple_hardlinks_denied');
  const hlRead = openAuthorizedPathHandle(root, 'harmless-alias.md', { mode: 'read', isManagedRelPath: isManaged });
  assert.equal(hlRead.ok, true);
  hlRead.close();

  // 5. Directory delete/move inspects all descendants (catches nested managed file and junction)
  const delManagedDir = openAuthorizedPathHandle(root, 'sub', { mode: 'delete', isManagedRelPath: isManaged });
  assert.equal(delManagedDir.ok, false);
  assert.equal(delManagedDir.code, 'managed_path_denied');
  const moveJuncParent = openAuthorizedPathHandle(root, 'escape-junc', { mode: 'move' });
  assert.equal(moveJuncParent.ok, false);
  assert.equal(moveJuncParent.code, 'symlink_or_junction_denied');

  // 6. Explicit $DSH_HOME/data/whale/ v1 exclusion
  assert.equal(isV1WhaleHomeOverlap(path.join(v1Whale, 'MEMORY.md'), dshHome), true);
  const v1RootDenied = openAuthorizedPathHandle(v1Whale, 'MEMORY.md', { mode: 'write', dshHome });
  assert.equal(v1RootDenied.ok, false);
  assert.equal(v1RootDenied.code, 'v1_whale_home_denied');
  const v1AuthDenied = authorizeWorkspaceAccess(
    { trustedRoots: [{ rootId: 'v1', canonicalPath: v1Whale }], dshHome },
    { kind: 'write', rawTargets: ['MEMORY.md'] },
  );
  assert.equal(v1AuthDenied.ok, false);
  assert.equal(v1AuthDenied.code, 'v1_whale_home_denied');

  // 7. Legitimate single-link file write + atomic verified commit succeeds & detects TOCTOU inode swap
  const okHandle = openAuthorizedPathHandle(root, 'NOTES.md', { mode: 'write', isManagedRelPath: isManaged, dshHome });
  assert.equal(okHandle.ok, true);
  assert.equal(typeof okHandle.fd, 'number');
  const committed = okHandle.writeAtomicSync('# Updated Notes\n');
  assert.equal(committed.ok, true);
  assert.equal(fs.readFileSync(notesMd, 'utf8'), '# Updated Notes\n');

  const toctouHandle = openAuthorizedPathHandle(root, 'NOTES.md', { mode: 'write', isManagedRelPath: isManaged, dshHome });
  assert.equal(toctouHandle.ok, true);
  toctouHandle.close();
  // Create the replacement while the original still owns its inode. An unlink
  // followed by creation can immediately reuse that inode on Linux.
  const replacement = path.join(root, 'replacement.md');
  fs.writeFileSync(replacement, 'swapped\n', 'utf8');
  fs.renameSync(replacement, notesMd);
  assert.throws(
    () => toctouHandle.writeAtomicSync('race\n'),
    (err) => err?.code === 'toctou_identity_mismatch',
  );
  assert.equal(fs.readFileSync(notesMd, 'utf8'), 'swapped\n');
});

test('assertNoGitAncestor detects .git dirs, worktree .git files, and bare repos up to volume root', (t) => {
  const base = makeTempDir(t, 'dsh-ws-nogit-');

  // 1. Clean non-Git directory passes
  const cleanDir = path.join(base, 'clean', 'deep', 'nested');
  fs.mkdirSync(cleanDir, { recursive: true });
  const cleanRes = assertNoGitAncestor(cleanDir);
  assert.equal(cleanRes.ok, true);

  // 2. Ancestor with .git directory fails
  const repoDir = path.join(base, 'repo-dir');
  const repoDeep = path.join(repoDir, 'a', 'b', 'c');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.mkdirSync(repoDeep, { recursive: true });
  assert.throws(() => assertNoGitAncestor(repoDeep), (err) => err?.code === 'git_ancestor_denied');
  assert.equal(checkNoGitAncestor(repoDeep).ok, false);

  // 3. Ancestor with worktree .git FILE fails
  const wtDir = path.join(base, 'worktree-dir');
  const wtDeep = path.join(wtDir, 'pkg', 'src');
  fs.mkdirSync(wtDeep, { recursive: true });
  fs.writeFileSync(path.join(wtDir, '.git'), 'gitdir: ../repo-dir/.git/worktrees/wt1\n', 'utf8');
  assert.throws(() => assertNoGitAncestor(wtDeep), (err) => err?.code === 'git_ancestor_denied');

  // 4. Ancestor that is a bare Git repository (HEAD + objects/ + refs/) fails
  const bareDir = path.join(base, 'bare.git');
  const bareChild = path.join(bareDir, 'hooks');
  fs.mkdirSync(path.join(bareDir, 'objects'), { recursive: true });
  fs.mkdirSync(path.join(bareDir, 'refs'), { recursive: true });
  fs.mkdirSync(bareChild, { recursive: true });
  fs.writeFileSync(path.join(bareDir, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  assert.throws(() => assertNoGitAncestor(bareChild), (err) => err?.code === 'git_bare_repo_denied');
});

test('writeAtomicSync holds parentPinFd across beforeTmpCreate and beforeRename, blocking concurrent parent/ancestor rename on Windows with zero leftover pin/tmp files', (t) => {
  const base = makeTempDir(t, 'dsh-ws-pin-');

  const scenarios = [
    {
      name: 'sibling-pin',
      setup: (dir) => {
        fs.writeFileSync(path.join(dir, 'sibling.txt'), 'anchor\n', 'utf8');
        fs.writeFileSync(path.join(dir, 'target.md'), 'old\n', 'utf8');
      },
      relTarget: 'ancestor/child/target.md',
    },
    {
      name: 'solo-existing-file-pin',
      setup: (dir) => {
        fs.writeFileSync(path.join(dir, 'solo.md'), 'old-solo\n', 'utf8');
      },
      relTarget: 'ancestor/child/solo.md',
    },
    {
      name: 'empty-dir-new-file-pin',
      setup: () => {},
      relTarget: 'ancestor/child/newfile.md',
    },
  ];

  for (const sc of scenarios) {
    const root = path.join(base, sc.name);
    const ancestorDir = path.join(root, 'ancestor');
    const childDir = path.join(ancestorDir, 'child');
    fs.mkdirSync(childDir, { recursive: true });
    sc.setup(childDir);

    const observed = [];
    const attemptDirRename = (phase, dirToMove) => {
      const moved = `${dirToMove}-hijacked-${phase}`;
      if (process.platform === 'win32') {
        assert.throws(
          () => fs.renameSync(dirToMove, moved),
          (err) => err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES',
          `[${sc.name}/${phase}] expected Windows NTFS pin to block rename of ${dirToMove}`,
        );
        observed.push(`${phase}:blocked`);
      } else {
        observed.push(`${phase}:checked`);
      }
    };

    const handle = openAuthorizedPathHandle(root, sc.relTarget, {
      mode: 'write',
      openFile: true,
      createParents: true,
      _testHooks: {
        beforeTmpCreate: ({ parentDir }) => {
          attemptDirRename('beforeTmpCreate-parent', parentDir);
          attemptDirRename('beforeTmpCreate-ancestor', ancestorDir);
        },
        beforeRename: ({ parentDir }) => {
          attemptDirRename('beforeRename-parent', parentDir);
          attemptDirRename('beforeRename-ancestor', ancestorDir);
        },
      },
    });
    assert.equal(handle.ok, true, `[${sc.name}] expected handle open ok`);
    const committed = handle.writeAtomicSync(`committed-${sc.name}\n`);
    assert.equal(committed.ok, true);
    assert.equal(fs.readFileSync(path.join(root, sc.relTarget), 'utf8'), `committed-${sc.name}\n`);
    assert.equal(observed.length, 4, `[${sc.name}] expected all 4 hook assertions to fire`);

    // Zero .dsh-pin-* or .dsh-atomic-* files left behind in childDir
    const leftover = fs.readdirSync(childDir).filter((f) => f.startsWith('.dsh-pin-') || f.startsWith('.dsh-atomic-'));
    assert.deepEqual(leftover, [], `[${sc.name}] unexpected leftover pin/tmp files: ${leftover.join(', ')}`);
  }
});
