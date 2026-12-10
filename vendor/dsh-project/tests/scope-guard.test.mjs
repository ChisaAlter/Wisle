/**
 * Dedicated unit tests for `vendor/dsh-project/lib/scope-guard.js` (VEND-08).
 * Does not touch `store-and-tools.test.mjs`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { clampTaskScope, createWorkerScopeGuard, intersectWritePaths } from '../lib/scope-guard.js';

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
