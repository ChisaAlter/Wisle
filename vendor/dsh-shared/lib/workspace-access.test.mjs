import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripSafeLocalExtendedPrefix } from './path-guard.mjs';
import {
  authorizeWorkspaceAccess,
  clampTaskScope,
  extractPatchTargets,
  extractWriteTargets,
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
