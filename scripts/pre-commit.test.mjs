import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { listStagedJsFiles, runPreCommit } from './pre-commit.mjs';
import { makeFixture } from './lib/fixture.mjs';

function git(root, args) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
  });
}

test('listStagedJsFiles returns only staged existing .js/.mjs/.cjs files', (t) => {
  const root = makeFixture(t, {
    'src/a.js': 'console.log(1);\n',
    'scripts/b.mjs': 'export const x = 1;\n',
    'scripts/c.cjs': 'module.exports = 1;\n',
    'docs/readme.md': '# Doc\n',
    'src/deleted.js': 'console.log(2);\n',
  });
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'dev@example.test']);
  git(root, ['config', 'user.name', 'Dev']);
  git(root, ['add', 'src/deleted.js']);
  git(root, ['commit', '-q', '-m', 'init']);

  rmSync(join(root, 'src/deleted.js'));
  git(root, ['add', '-A']);

  const staged = listStagedJsFiles(root).sort();
  assert.deepEqual(staged, ['scripts/b.mjs', 'scripts/c.cjs', 'src/a.js']);
});

test('runPreCommit passes when docs:check and check:guards pass and fails on non-zero check exit', (t) => {
  const root = makeFixture(t, {
    'package.json': JSON.stringify({
      name: 'pre-commit-fixture',
      scripts: {
        'docs:check': 'node -e "process.exit(0)"',
        'check:guards': 'node -e "process.exit(0)"',
      },
    }),
    'README.md': '# Ok\n',
  });
  git(root, ['init', '-q']);
  git(root, ['add', 'README.md']);

  assert.equal(runPreCommit({ root }), 0);

  const failingDocs = makeFixture(t, {
    'package.json': JSON.stringify({
      name: 'pre-commit-fixture-fail-docs',
      scripts: {
        'docs:check': 'node -e "process.exit(2)"',
        'check:guards': 'node -e "process.exit(0)"',
      },
    }),
    'README.md': '# Broken\n',
  });
  git(failingDocs, ['init', '-q']);
  git(failingDocs, ['add', 'README.md']);
  assert.equal(runPreCommit({ root: failingDocs }), 2);

  const failingGuards = makeFixture(t, {
    'package.json': JSON.stringify({
      name: 'pre-commit-fixture-fail-guards',
      scripts: {
        'docs:check': 'node -e "process.exit(0)"',
        'check:guards': 'node -e "process.exit(3)"',
      },
    }),
    'README.md': '# Guard fail\n',
  });
  git(failingGuards, ['init', '-q']);
  git(failingGuards, ['add', 'README.md']);
  assert.equal(runPreCommit({ root: failingGuards }), 3);
});
