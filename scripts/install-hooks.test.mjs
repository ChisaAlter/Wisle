import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { installHooks, isCiEnvironment } from './install-hooks.mjs';
import { makeFixture } from './lib/fixture.mjs';

function initGitRepo(root) {
  execFileSync('git', ['init', '-q'], { cwd: root, windowsHide: true });
}

function readLocalHooksPath(root) {
  try {
    return execFileSync('git', ['config', '--local', '--get', 'core.hooksPath'], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
    }).trim();
  } catch {
    return null;
  }
}

test('installHooks configures core.hooksPath=.githooks and is idempotent on re-run', (t) => {
  const root = makeFixture(t, { 'README.md': '# Repo\n' });
  initGitRepo(root);
  const env = { ...process.env };
  delete env.CI;
  delete env.GITHUB_ACTIONS;

  const first = installHooks({ root, env });
  assert.deepEqual(first, { status: 'installed', hooksPath: '.githooks' });
  assert.equal(readLocalHooksPath(root), '.githooks');

  const second = installHooks({ root, env });
  assert.deepEqual(second, { status: 'already-set', hooksPath: '.githooks' });
  assert.equal(readLocalHooksPath(root), '.githooks');
});

test('installHooks skips silently when CI=true or GITHUB_ACTIONS=true without modifying .git/config', (t) => {
  const root = makeFixture(t, { 'README.md': '# Repo\n' });
  initGitRepo(root);
  const configPath = join(root, '.git', 'config');
  const before = readFileSync(configPath, 'utf8');

  assert.equal(isCiEnvironment({ CI: 'true' }), true);
  assert.equal(isCiEnvironment({ GITHUB_ACTIONS: 'true' }), true);
  assert.equal(isCiEnvironment({}), false);

  assert.deepEqual(installHooks({ root, env: { ...process.env, CI: 'true', GITHUB_ACTIONS: '' } }), { status: 'skipped-ci' });
  assert.deepEqual(installHooks({ root, env: { ...process.env, CI: '', GITHUB_ACTIONS: 'true' } }), { status: 'skipped-ci' });
  assert.equal(readFileSync(configPath, 'utf8'), before);
  assert.equal(readLocalHooksPath(root), null);
});

test('installHooks skips silently when .git is absent', (t) => {
  const root = makeFixture(t, { 'README.md': '# Not a git repo\n' });
  const env = { ...process.env };
  delete env.CI;
  delete env.GITHUB_ACTIONS;

  assert.deepEqual(installHooks({ root, env }), { status: 'skipped-no-git' });
});

test('installHooks preserves an existing custom core.hooksPath and emits a warning', (t) => {
  const root = makeFixture(t, { 'README.md': '# Repo\n' });
  initGitRepo(root);
  execFileSync('git', ['config', '--local', 'core.hooksPath', '.custom-hooks'], {
    cwd: root,
    windowsHide: true,
  });
  const env = { ...process.env };
  delete env.CI;
  delete env.GITHUB_ACTIONS;

  const warnings = [];
  const result = installHooks({ root, env, warn: (msg) => warnings.push(msg) });
  assert.deepEqual(result, { status: 'preserved-custom', hooksPath: '.custom-hooks' });
  assert.equal(readLocalHooksPath(root), '.custom-hooks');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /\.custom-hooks/);
});
