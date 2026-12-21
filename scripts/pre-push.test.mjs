import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_PRE_PUSH_CHECKS,
  PRE_PUSH_GIT_CONFIG_KEY,
  parsePrePushChecks,
  readPrePushGitConfig,
  resolvePrePushConfig,
  runPrePush,
} from './pre-push.mjs';
import { installHooks } from './install-hooks.mjs';
import { makeFixture } from './lib/fixture.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function initRepo(root) {
  execFileSync('git', ['init', '-q'], { cwd: root, windowsHide: true });
}

test('pre-push is opt-in by default and activates via env, CLI --run, or git config', (t) => {
  const root = makeFixture(t, { 'README.md': '# Repo\n' });
  initRepo(root);
  const cleanEnv = {};

  assert.deepEqual(resolvePrePushConfig({ root, env: cleanEnv }), {
    enabled: false,
    reason: 'opt-in-default',
    checks: [...DEFAULT_PRE_PUSH_CHECKS],
  });

  assert.equal(resolvePrePushConfig({ root, env: { WISLE_PRE_PUSH: '1' } }).enabled, true);
  assert.equal(resolvePrePushConfig({ root, env: cleanEnv, args: ['--run'] }).enabled, true);

  // Enable persistently via installHooks({ prePush: true }).
  const installed = installHooks({ root, env: cleanEnv, prePush: true });
  assert.deepEqual(installed, { status: 'installed', hooksPath: '.githooks', prePush: true });
  assert.equal(readPrePushGitConfig(root, cleanEnv), true);
  assert.deepEqual(resolvePrePushConfig({ root, env: cleanEnv }), {
    enabled: true,
    reason: 'git-config',
    checks: [...DEFAULT_PRE_PUSH_CHECKS],
  });

  // One-shot opt-out overrides git config.
  assert.equal(resolvePrePushConfig({ root, env: { WISLE_SKIP_PRE_PUSH: '1' } }).enabled, false);
  assert.equal(resolvePrePushConfig({ root, env: { WISLE_PRE_PUSH: '0' } }).enabled, false);
  assert.equal(resolvePrePushConfig({ root, env: { CI: 'true' } }).enabled, false);

  // Disable persistently via installHooks({ prePush: false }).
  const disabled = installHooks({ root, env: cleanEnv, prePush: false });
  assert.deepEqual(disabled, { status: 'already-set', hooksPath: '.githooks', prePush: false });
  assert.equal(readPrePushGitConfig(root, cleanEnv), false);
  assert.equal(resolvePrePushConfig({ root, env: cleanEnv }).enabled, false);
});

test('parsePrePushChecks defaults to docs:check, check:guards, check:generated and parses custom lists', () => {
  assert.deepEqual(parsePrePushChecks(undefined), ['docs:check', 'check:guards', 'check:generated']);
  assert.deepEqual(parsePrePushChecks(''), ['docs:check', 'check:guards', 'check:generated']);
  assert.deepEqual(parsePrePushChecks('docs:check, check:generated ,'), ['docs:check', 'check:generated']);
});

test('runPrePush runs configured checks in fail-fast order when enabled and skips cleanly when disabled', (t) => {
  const root = makeFixture(t, { 'README.md': '# Repo\n' });
  initRepo(root);

  const ranDisabled = [];
  const disabledCode = runPrePush({
    root,
    env: {},
    runStep: (_cmd, args) => {
      ranDisabled.push(args.join(' '));
      return 0;
    },
  });
  assert.equal(disabledCode, 0);
  assert.deepEqual(ranDisabled, []);

  // All pass in expected order.
  const ranAll = [];
  const logs = [];
  const passCode = runPrePush({
    root,
    env: { WISLE_PRE_PUSH: '1' },
    log: (m) => logs.push(m),
    runStep: (_cmd, args) => {
      ranAll.push(args.join(' '));
      return 0;
    },
  });
  assert.equal(passCode, 0);
  assert.deepEqual(ranAll, ['run docs:check', 'run check:guards', 'run check:generated']);
  assert.equal(logs.length, 3);

  // Fail-fast stops at second check.
  const ranFailFast = [];
  const failCode = runPrePush({
    root,
    env: { WISLE_PRE_PUSH: '1' },
    log: () => {},
    runStep: (_cmd, args) => {
      ranFailFast.push(args.join(' '));
      return args[1] === 'check:guards' ? 2 : 0;
    },
  });
  assert.equal(failCode, 2);
  assert.deepEqual(ranFailFast, ['run docs:check', 'run check:guards']);

  // Custom check subset via WISLE_PRE_PUSH_CHECKS.
  const ranCustom = [];
  const customCode = runPrePush({
    root,
    env: { WISLE_PRE_PUSH: '1', WISLE_PRE_PUSH_CHECKS: 'docs:check,check:generated' },
    log: () => {},
    runStep: (_cmd, args) => {
      ranCustom.push(args.join(' '));
      return 0;
    },
  });
  assert.equal(customCode, 0);
  assert.deepEqual(ranCustom, ['run docs:check', 'run check:generated']);
});

test('checked-in .githooks/pre-commit and .githooks/pre-push invoke their Node gates with LF endings', () => {
  for (const [hookName, scriptName] of [
    ['pre-commit', 'scripts/pre-commit.mjs'],
    ['pre-push', 'scripts/pre-push.mjs'],
  ]) {
    const hookPath = join(REPO_ROOT, '.githooks', hookName);
    assert.ok(existsSync(hookPath), `.githooks/${hookName} must exist`);
    const content = readFileSync(hookPath, 'utf8');
    assert.ok(!content.includes('\r'), `.githooks/${hookName} must use LF endings`);
    assert.match(content, new RegExp(scriptName.replace('.', '\\.')));
    if (process.platform !== 'win32') {
      const mode = statSync(hookPath).mode & 0o777;
      assert.ok((mode & 0o111) !== 0, `.githooks/${hookName} must be executable on POSIX`);
    }
  }
  assert.equal(PRE_PUSH_GIT_CONFIG_KEY, 'wisle.hooks.prePush');
});
