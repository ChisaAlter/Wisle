/**
 * Dedicated unit tests for `vendor/dsh-project/lib/scope-guard.js` (VEND-08).
 * Does not touch `store-and-tools.test.mjs`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acceptAuthorizedHandoff } from './harness-runtime.mjs';
import { clampTaskScope, createWorkerScopeGuard, intersectWritePaths } from '../lib/scope-guard.js';
import { validateWorkspacePath } from '../lib/workspace-guard.js';

function makeService({ scopeCeiling, writePaths = [], writeDenied = false, workspace = path.resolve('repo') } = {}) {
  return {
    store: {
      getWorkerInfo(sid) {
        if (sid !== 'worker-1') return null;
        return {
          project: { id: 'proj-1', workspace },
          task: {
            id: 't-1',
            scopeCeiling,
            ...(writeDenied ? { writeDenied: true } : {}),
            ...(writePaths.length > 0 && !writeDenied ? { writePaths } : {}),
          },
        };
      },
    },
  };
}

const workerAgent = (cwd = path.resolve('repo')) => ({
  id: 'worker-1',
  session: { id: 'worker-1', header: { cwd } },
});

test('development with writePaths blocks shell/terminal tools and unknown-target write aliases', () => {
  const guard = createWorkerScopeGuard(makeService({
    scopeCeiling: 'development',
    writePaths: ['src/allowed.js', 'docs'],
  }));
  const agent = workerAgent();

  // Shell/terminal tools must be denied when writePaths restricts writable scope.
  for (const shellTool of ['bash', 'pwsh', 'run_code', 'shell', 'exec', 'terminal_run', 'job_start', 'custom_bash', 'Bash']) {
    const blocked = guard({ name: shellTool, arguments: { command: 'echo hi > package.json' }, agent });
    assert.match(String(blocked), /not permitted/i, `expected ${shellTool} to be blocked`);
  }

  // Write/edit/delete aliases outside writePaths must be denied.
  for (const toolName of [
    'write', 'write_file', 'fs_write', 'create_file',
    'edit', 'edit_file', 'fs_edit', 'multi_edit', 'replace_file',
    'str_replace_editor', 'str_replace_based_edit_tool',
    'delete', 'delete_file', 'remove_file', 'rm', 'unlink',
  ]) {
    const blocked = guard({ name: toolName, arguments: { file_path: 'src/other.js' }, agent });
    assert.match(String(blocked), /restricts writePaths/i, `expected ${toolName} outside writePaths to be blocked`);

    const blockedFilePathCamel = guard({ name: toolName, arguments: { filePath: 'src/other.js' }, agent });
    assert.match(String(blockedFilePathCamel), /restricts writePaths/i, `expected ${toolName} (filePath) outside writePaths to be blocked`);

    const allowed = guard({ name: toolName, arguments: { file_path: 'src/allowed.js' }, agent });
    assert.equal(allowed, undefined, `expected ${toolName} inside writePaths to be allowed`);
  }

  // Path traversal and .git escapes remain blocked.
  assert.match(String(guard({ name: 'write_file', arguments: { file_path: 'docs/../src/other.js' }, agent })), /not permitted/i);
  assert.match(String(guard({ name: 'write_file', arguments: { file_path: '.git/config' }, agent })), /not permitted/i);

  // multi_edit with per-edit target paths checks every entry.
  assert.match(String(guard({
    name: 'multi_edit',
    arguments: { edits: [{ path: 'src/allowed.js' }, { path: 'src/other.js' }] },
    agent,
  })), /not permitted/i);
  assert.equal(guard({
    name: 'multi_edit',
    arguments: { edits: [{ path: 'src/allowed.js' }, { path: 'docs/notes.md' }] },
    agent,
  }), undefined);
});

test('development without writePaths permits shell and file writes across workspace', () => {
  const guard = createWorkerScopeGuard(makeService({ scopeCeiling: 'development', writePaths: [] }));
  const agent = workerAgent();
  assert.equal(guard({ name: 'bash', arguments: { command: 'npm test' }, agent }), undefined);
  assert.equal(guard({ name: 'write_file', arguments: { file_path: 'src/anything.js' }, agent }), undefined);
});

test('docs ceiling enforces all write/edit/delete aliases and blocks non-doc extensions', () => {
  const guard = createWorkerScopeGuard(makeService({
    scopeCeiling: 'docs',
    writePaths: ['docs/guide.md'],
  }));
  const agent = workerAgent();

  assert.match(String(guard({ name: 'edit_file', arguments: { path: 'src/app.js' }, agent })), /not permitted/i);
  assert.match(String(guard({ name: 'rm', arguments: { path: 'docs/other.md' }, agent })), /outside allowed writePaths/i);
  assert.equal(guard({ name: 'edit_file', arguments: { path: 'docs/guide.md' }, agent }), undefined);
  assert.equal(guard({ name: 'projects_artifacts', arguments: { action: 'register', artifacts: [{ path: 'docs/guide.md' }] }, agent }), undefined);
});

test('readonly ceiling blocks projects_artifacts register while allowing list', () => {
  const guard = createWorkerScopeGuard(makeService({ scopeCeiling: 'readonly' }));
  const agent = workerAgent();

  assert.equal(guard({ name: 'projects_artifacts', arguments: { action: 'list' }, agent }), undefined);
  assert.equal(guard({ name: 'projects_artifacts', arguments: {}, agent }), undefined);
  assert.match(
    String(guard({ name: 'projects_artifacts', arguments: { action: 'register', artifacts: [{ path: 'README.md' }] }, agent })),
    /scopeCeiling="readonly".*register/i,
  );
});

test('#08 clampTaskScope empty writePaths intersection produces explicit writeDenied=true and blocks all writes/shell', () => {
  const parentGrant = {
    handoffId: 'ho-narrow-1',
    scopeCeiling: 'development',
    writePaths: ['src/module-a', 'docs/guide.md'],
  };

  // Disjoint requested paths MUST NOT fall back to parent writePaths and MUST NOT yield unrestricted [].
  const disjoint = clampTaskScope('development', ['src/module-b'], parentGrant);
  assert.equal(disjoint.scopeCeiling, 'development');
  assert.equal(disjoint.writeDenied, true);
  assert.equal(disjoint.writePaths, undefined);
  assert.equal(disjoint.handoffId, 'ho-narrow-1');

  // Guard enforces writeDenied=true fail-closed across write tools and shell tools — even on parent paths!
  const guard = createWorkerScopeGuard(makeService({
    scopeCeiling: disjoint.scopeCeiling,
    writeDenied: disjoint.writeDenied,
    writePaths: [],
  }));
  const agent = workerAgent();
  assert.match(String(guard({ name: 'write_file', arguments: { file_path: 'src/module-a/index.js' }, agent })), /writeDenied=true/i);
  assert.match(String(guard({ name: 'edit_file', arguments: { file_path: 'docs/guide.md' }, agent })), /writeDenied=true/i);
  assert.match(String(guard({ name: 'bash', arguments: { command: 'ls' }, agent })), /writeDenied=true/i);
  assert.equal(guard({ name: 'read_file', arguments: { file_path: 'src/module-a/index.js' }, agent }), undefined);

  // Overlapping requests narrow to the true intersection in both directions.
  assert.deepEqual(intersectWritePaths(['docs'], ['docs/guide.md']), ['docs/guide.md']);
  assert.deepEqual(intersectWritePaths(['src/module-a/sub.js'], ['src/module-a']), ['src/module-a/sub.js']);
  const narrowed = clampTaskScope('development', ['docs'], parentGrant);
  assert.equal(narrowed.writeDenied, undefined);
  assert.deepEqual(narrowed.writePaths, ['docs/guide.md']);
});

test('P1-15: real symlink/junction escape, in-repo disallowed symlink target, dangling link, and Windows NTFS ADS are blocked', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-scope-p115-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'secret.js'), 'export const s = 1;\n', 'utf8');
  fs.writeFileSync(path.join(outside, 'escape.md'), '# outside\n', 'utf8');

  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  // 1. Out-of-repo directory junction inside docs/
  fs.symlinkSync(outside, path.join(repo, 'docs', 'ext-link'), linkType);
  // 2. In-repo directory junction pointing docs/src-link -> src/ (disallowed directory + non-doc extension)
  fs.symlinkSync(path.join(repo, 'src'), path.join(repo, 'docs', 'src-link'), linkType);
  // 3. Dangling directory junction inside docs/
  const ephemeral = path.join(root, 'ephemeral-gone');
  fs.mkdirSync(ephemeral, { recursive: true });
  fs.symlinkSync(ephemeral, path.join(repo, 'docs', 'dangling-link'), linkType);
  fs.rmSync(ephemeral, { recursive: true, force: true });

  const docsGuard = createWorkerScopeGuard(makeService({
    scopeCeiling: 'docs',
    writePaths: ['docs'],
    workspace: repo,
  }));
  const devGuard = createWorkerScopeGuard(makeService({
    scopeCeiling: 'development',
    writePaths: ['docs'],
    workspace: repo,
  }));
  const agent = workerAgent(repo);

  for (const guard of [docsGuard, devGuard]) {
    assert.match(String(guard({ name: 'write_file', arguments: { file_path: 'docs/ext-link/escape.md' }, agent })), /not permitted/i);
    assert.match(String(guard({ name: 'write_file', arguments: { file_path: 'docs/src-link/secret.js' }, agent })), /not permitted|outside allowed/i);
    assert.match(String(guard({ name: 'write_file', arguments: { file_path: 'docs/dangling-link/new.md' }, agent })), /not permitted/i);
    // Windows NTFS ADS syntax rejected
    assert.match(String(guard({ name: 'write_file', arguments: { file_path: 'docs/allowed.md:evil' }, agent })), /not permitted/i);
    assert.match(String(guard({ name: 'write_file', arguments: { file_path: 'docs/allowed.md:stream:$DATA' }, agent })), /not permitted/i);
    // Normal file inside docs/ allowed
    assert.equal(guard({ name: 'write_file', arguments: { file_path: 'docs/normal.md' }, agent }), undefined);
    // Rename/move destination outside allowed writePaths rejected
    assert.match(String(guard({ name: 'rename_file', arguments: { path: 'docs/normal.md', destination: 'src/moved.js' }, agent })), /not permitted|outside allowed/i);
  }

  // bridge.js also rejects Windows ADS in writePaths
  await assert.rejects(
    () => acceptAuthorizedHandoff(
      {
        available: true,
        closing: false,
        getCachedProjects: () => [{ id: 'p-ads', name: 'P', workspace: repo, archived: false }],
      },
      {
        projectId: 'p-ads',
        goal: 'ADS test',
        scopeCeiling: 'docs',
        writePaths: ['docs/allowed.md:evil'],
        confirmedByDesktop: true,
      },
    ),
    (err) => err?.code === 'invalid_scope',
  );
});

test('P1-15 & Decision #8: default-deny unknown tools; readonly blocks web_search/web_fetch while research allows them', () => {
  const unknownTools = ['custom_mutator', 'mcp__fs__write', 'office_convert', 'enter_worktree', 'run_code'];
  const localReadTools = ['read', 'read_file', 'grep', 'glob', 'lsp', 'projects_get', 'projects_list'];
  const agent = workerAgent();

  const roGuard = createWorkerScopeGuard(makeService({ scopeCeiling: 'readonly' }));
  for (const tName of localReadTools) {
    assert.equal(roGuard({ name: tName, arguments: {}, agent }), undefined, `readonly should allow ${tName}`);
  }
  assert.equal(roGuard({ name: 'projects_memory', arguments: { action: 'read' }, agent }), undefined);
  assert.equal(roGuard({ name: 'projects_memory', arguments: { action: 'search' }, agent }), undefined);
  assert.match(String(roGuard({ name: 'projects_memory', arguments: { action: 'write' }, agent })), /not permitted/i);
  assert.match(String(roGuard({ name: 'web_search', arguments: { query: 'x' }, agent })), /not permitted/i);
  assert.match(String(roGuard({ name: 'web_fetch', arguments: { url: 'https://example.com' }, agent })), /not permitted/i);
  for (const unk of unknownTools) {
    assert.match(String(roGuard({ name: unk, arguments: {}, agent })), /not permitted/i);
  }

  const researchGuard = createWorkerScopeGuard(makeService({ scopeCeiling: 'research' }));
  for (const tName of [...localReadTools, 'web_search', 'web_fetch']) {
    assert.equal(researchGuard({ name: tName, arguments: {}, agent }), undefined, `research should allow ${tName}`);
  }
  for (const unk of unknownTools) {
    assert.match(String(researchGuard({ name: unk, arguments: {}, agent })), /not permitted/i);
  }

  for (const scopeCfg of [
    { scopeCeiling: 'development', writeDenied: true },
    { scopeCeiling: 'docs', writePaths: ['docs/a.md'] },
    { scopeCeiling: 'development', writePaths: ['src/a.js'] },
  ]) {
    const g = createWorkerScopeGuard(makeService(scopeCfg));
    for (const unk of unknownTools) {
      assert.match(String(g({ name: unk, arguments: {}, agent })), /not permitted/i);
    }
  }
});

test('P1-15: workspace-guard blocks sensitive config subdirs & symlink escapes while allowing os.tmpdir() project subdirs', async (t) => {
  const tmpSub = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ws-guard-ok-'));
  const fakeDshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ws-guard-home-'));
  const dshSub = path.join(fakeDshHome, 'projects', 'sub');
  fs.mkdirSync(dshSub, { recursive: true });
  t.after(() => {
    fs.rmSync(tmpSub, { recursive: true, force: true });
    fs.rmSync(fakeDshHome, { recursive: true, force: true });
  });

  // Normal subdirectory inside os.tmpdir() is allowed (even on Windows where tmpdir is under LOCALAPPDATA)
  const valid = await validateWorkspacePath(tmpSub, fakeDshHome);
  assert.ok(valid);

  // os.tmpdir() root itself is rejected
  await assert.rejects(
    () => validateWorkspacePath(os.tmpdir(), fakeDshHome),
    (err) => err?.code === 'invalid_workspace',
  );

  // Subdirectory inside dshHome is rejected (full subtree block)
  await assert.rejects(
    () => validateWorkspacePath(dshSub, fakeDshHome),
    (err) => err?.code === 'invalid_workspace',
  );

  // Symlink/junction pointing to sensitive directory is rejected after realpathSync.native
  const linkToDsh = path.join(tmpSub, 'sneaky-dsh-link');
  fs.symlinkSync(dshSub, linkToDsh, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(
    () => validateWorkspacePath(linkToDsh, fakeDshHome),
    (err) => err?.code === 'invalid_workspace',
  );

  // Existing OS sensitive config directories (e.g. ~/.ssh, ~/.config, %APPDATA%) and their subdirs are rejected
  const sensitiveCandidates = [
    path.join(os.homedir(), '.ssh'),
    path.join(os.homedir(), '.config'),
    process.env.APPDATA || '',
  ].filter((p) => p && fs.existsSync(p));
  assert.ok(sensitiveCandidates.length > 0, 'at least one OS config anchor must exist for validation');
  for (const sensitive of sensitiveCandidates) {
    await assert.rejects(
      () => validateWorkspacePath(sensitive, fakeDshHome),
      (err) => err?.code === 'invalid_workspace',
    );
    const subEntries = fs.readdirSync(sensitive, { withFileTypes: true }).filter((e) => e.isDirectory());
    if (subEntries.length > 0) {
      await assert.rejects(
        () => validateWorkspacePath(path.join(sensitive, subEntries[0].name), fakeDshHome),
        (err) => err?.code === 'invalid_workspace',
      );
    }
  }
});
