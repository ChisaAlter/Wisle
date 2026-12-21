import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  findConflictMarkers,
  findHighConfidenceSecrets,
  listStagedEntries,
  listStagedJsFiles,
  parseStagedRawEntries,
  runPreCommit,
} from './pre-commit.mjs';
import { makeFixture } from './lib/fixture.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_NODE_MODULES = join(REPO_ROOT, 'node_modules');

function git(root, args) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
  });
}

function initRepo(root) {
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'dev@example.test']);
  git(root, ['config', 'user.name', 'Dev']);
}

function linkEslintFixture(root) {
  if (existsSync(REPO_NODE_MODULES)) {
    symlinkSync(REPO_NODE_MODULES, join(root, 'node_modules'), 'junction');
  }
  writeFileSync(
    join(root, 'eslint.config.mjs'),
    [
      'export default [',
      '  {',
      '    files: ["**/*.{js,mjs,cjs}"],',
      '    languageOptions: { ecmaVersion: "latest", sourceType: "module" },',
      '    rules: { "no-constant-condition": "error", "no-dupe-keys": "error" },',
      '  },',
      '];',
      '',
    ].join('\n'),
    'utf8',
  );
}

test('listStagedJsFiles handles spaces, renames, deletions, and staged-then-deleted worktree files via -z', (t) => {
  const root = makeFixture(t, {
    'src/a.js': 'export const a = 1;\n',
    'src/with space (1).mjs': 'export const s = 1;\n',
    'scripts/old name.cjs': 'module.exports = 1;\n',
    'docs/readme.md': '# Doc\n',
    'src/deleted.js': 'export const d = 2;\n',
    'src/vanished.js': 'export const v = 3;\n',
  });
  initRepo(root);
  git(root, ['add', 'src/deleted.js', 'scripts/old name.cjs']);
  git(root, ['commit', '-q', '-m', 'init']);

  rmSync(join(root, 'src/deleted.js'));
  git(root, ['mv', 'scripts/old name.cjs', 'scripts/new name.cjs']);
  git(root, ['add', 'src/a.js', 'src/with space (1).mjs', 'src/vanished.js', 'docs/readme.md', 'src/deleted.js']);
  // Remove from working tree AFTER staging — staged blob is still being committed!
  rmSync(join(root, 'src/vanished.js'));

  const stagedJs = listStagedJsFiles(root).sort();
  assert.deepEqual(stagedJs, [
    'scripts/new name.cjs',
    'src/a.js',
    'src/vanished.js',
    'src/with space (1).mjs',
  ]);

  const entries = listStagedEntries(root);
  assert.ok(entries.some((e) => e.path === 'docs/readme.md'));
  assert.ok(!entries.some((e) => e.path === 'src/deleted.js'));
  assert.ok(!entries.some((e) => e.path === 'scripts/old name.cjs'));
});

test('parseStagedRawEntries skips symlinks and gitlinks while keeping regular files with special characters', () => {
  const raw = [
    ':000000 100644 0000000000000000000000000000000000000000 1111111111111111111111111111111111111111 A',
    'dir with space/file:name.js',
    ':000000 120000 0000000000000000000000000000000000000000 2222222222222222222222222222222222222222 A',
    'link.js',
    ':000000 160000 0000000000000000000000000000000000000000 3333333333333333333333333333333333333333 A',
    'vendor/sub',
    '',
  ].join('\0');
  const parsed = parseStagedRawEntries(raw);
  assert.deepEqual(parsed, [{
    path: 'dir with space/file:name.js',
    mode: '100644',
    oid: '1111111111111111111111111111111111111111',
    status: 'A',
  }]);
});

test('runPreCommit lints ONLY staged blob content on partially-staged files (never unstaged working-tree edits)', async (t) => {
  const root = makeFixture(t, {
    'package.json': JSON.stringify({ name: 'staged-eslint-fixture', type: 'module' }),
    'src/ok.js': 'export const ok = { a: 1, b: 2 };\n',
  });
  linkEslintFixture(root);
  initRepo(root);
  git(root, ['add', 'src/ok.js']);

  // Introduce ESLint error + conflict marker + secret ONLY in the unstaged working tree.
  const conflictMarker = `${'<'.repeat(7)} HEAD\n`;
  const fakeAws = `const k = "${'AKIA' + '1234567890ABCDEF'}";\n`;
  writeFileSync(
    join(root, 'src/ok.js'),
    `${conflictMarker}${fakeAws}export const bad = { a: 1, a: 2 };\n`,
    'utf8',
  );

  const errors = [];
  const cleanCode = await runPreCommit({ root, error: (m) => errors.push(m) });
  assert.equal(cleanCode, 0, `expected clean staged blob to pass, got errors: ${errors.join('\n')}`);

  // Now stage a broken ESLint blob, then fix ONLY the unstaged working tree.
  writeFileSync(join(root, 'src/ok.js'), 'export const bad = { a: 1, a: 2 };\n', 'utf8');
  git(root, ['add', 'src/ok.js']);
  writeFileSync(join(root, 'src/ok.js'), 'export const fixed = { a: 1, b: 2 };\n', 'utf8');

  const failErrors = [];
  const failCode = await runPreCommit({ root, error: (m) => failErrors.push(m) });
  assert.equal(failCode, 1, 'expected broken staged blob to fail even when working tree is clean');
  assert.ok(failErrors.some((line) => line.includes('no-dupe-keys')), 'should report ESLint rule violation');
});

test('runPreCommit detects merge conflict markers in staged blobs and respects Markdown Setext headings', async (t) => {
  const start = '<'.repeat(7);
  const mid = '='.repeat(7);
  const end = '>'.repeat(7);

  // Markdown Setext heading without conflict start is allowed.
  assert.deepEqual(findConflictMarkers('README.md', `Heading\n${mid}\nBody\n`), []);
  // Real conflict block in Markdown is flagged.
  assert.equal(findConflictMarkers('README.md', `${start} HEAD\nfoo\n${mid}\nbar\n${end} main\n`).length, 3);
  // Stray separator in code file is flagged.
  assert.equal(findConflictMarkers('src/app.js', `const x = 1;\n${mid}\n`).length, 1);

  const root = makeFixture(t, {
    'src/conflict.txt': `ok\n${start} HEAD\nours\n${mid}\ntheirs\n${end} main\n`,
  });
  initRepo(root);
  git(root, ['add', 'src/conflict.txt']);
  // Clean the working tree to prove staged blob is what gets checked.
  writeFileSync(join(root, 'src/conflict.txt'), 'resolved in worktree only\n', 'utf8');

  const errors = [];
  const code = await runPreCommit({ root, error: (m) => errors.push(m) });
  assert.equal(code, 1);
  assert.ok(errors.some((line) => line.includes('Merge conflict markers detected')));
  assert.ok(errors.some((line) => line.includes('src/conflict.txt:2')));
});

test('runPreCommit detects high-confidence secrets in staged non-test files without printing the secret value', async (t) => {
  const fakeGh = `ghp_${'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'}`;
  const fakePem = `-----BEGIN ${'RSA '}PRIVATE KEY-----`;

  assert.equal(findHighConfidenceSecrets('src/config.js', `const t = "${fakeGh}";\n`).length, 1);
  assert.equal(findHighConfidenceSecrets('src/config.js', `const t = "${fakeGh}"; // pre-commit-secret-ignore\n`).length, 0);
  assert.equal(findHighConfidenceSecrets('src/config.test.js', `const t = "${fakeGh}";\n`).length, 0);

  const root = makeFixture(t, {
    'src/key.pem': `${fakePem}\nMIIE...\n`,
  });
  initRepo(root);
  git(root, ['add', 'src/key.pem']);
  writeFileSync(join(root, 'src/key.pem'), 'cleared in worktree\n', 'utf8');

  const errors = [];
  const code = await runPreCommit({ root, error: (m) => errors.push(m) });
  assert.equal(code, 1);
  assert.ok(errors.some((line) => line.includes('src/key.pem:1 [private-key]')));
  assert.ok(!errors.some((line) => line.includes(fakePem)), 'must not echo secret content to stderr');
});

test('runPreCommit no longer runs slow full-repo docs:check or check:guards and honors WISLE_SKIP_PRE_COMMIT', async (t) => {
  const root = makeFixture(t, {
    'package.json': JSON.stringify({
      name: 'pre-commit-fast-fixture',
      scripts: {
        'docs:check': 'node -e "process.exit(2)"',
        'check:guards': 'node -e "process.exit(3)"',
      },
    }),
    'README.md': '# Ok\n',
  });
  initRepo(root);
  git(root, ['add', 'README.md']);

  assert.equal(await runPreCommit({ root }), 0);

  // Binary blob with NUL byte should be skipped cleanly.
  mkdirSync(join(root, 'assets'), { recursive: true });
  writeFileSync(join(root, 'assets/blob.bin'), Buffer.from([0x00, 0x3c, 0x3c, 0x3c, 0x3c, 0x3c, 0x3c, 0x3c]));
  git(root, ['add', 'assets/blob.bin']);
  assert.equal(await runPreCommit({ root }), 0);

  // WISLE_SKIP_PRE_COMMIT=1 skips even when staged conflict exists.
  writeFileSync(join(root, 'README.md'), `${'<'.repeat(7)} HEAD\n`, 'utf8');
  git(root, ['add', 'README.md']);
  const logs = [];
  assert.equal(await runPreCommit({ root, env: { WISLE_SKIP_PRE_COMMIT: '1' }, log: (m) => logs.push(m) }), 0);
  assert.ok(logs.some((line) => line.includes('CI remains mandatory')));
});

test('runPreCommit reports missing ESLint cleanly when staged JS files exist without node_modules/eslint', async (t) => {
  const root = makeFixture(t, {
    'package.json': JSON.stringify({ name: 'no-eslint-fixture' }),
    'src/app.js': 'export const x = 1;\n',
  });
  initRepo(root);
  git(root, ['add', 'src/app.js']);

  const errors = [];
  const code = await runPreCommit({ root, error: (m) => errors.push(m) });
  assert.equal(code, 1);
  assert.ok(errors.some((line) => line.includes('ESLint is not installed')));
});
