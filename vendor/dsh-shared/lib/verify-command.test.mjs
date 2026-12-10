import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildVerifyChildEnv,
  parseAndValidateVerifyCommand,
  runVerifyCommand,
} from './verify-command.mjs';

function makeScopedTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('parseAndValidateVerifyCommand parses direct argv and rejects shell injection & interpreters', () => {
  const ok1 = parseAndValidateVerifyCommand('node --test "tests/my suite.test.mjs"');
  assert.equal(ok1.ok, true);
  assert.equal(ok1.file, 'node');
  assert.deepEqual(ok1.args, ['--test', 'tests/my suite.test.mjs']);
  assert.deepEqual(ok1.argv, ['node', '--test', 'tests/my suite.test.mjs']);

  const ok2 = parseAndValidateVerifyCommand("node -e 'process.exit(0)'");
  assert.equal(ok2.ok, true);
  assert.deepEqual(ok2.argv, ['node', '-e', 'process.exit(0)']);

  const okArr = parseAndValidateVerifyCommand([process.execPath, '-e', 'console.log(42)']);
  assert.equal(okArr.ok, true);
  assert.equal(okArr.file, process.execPath);

  const rejected = [
    '',
    '   ',
    'npm test && rm -rf /',
    'npm test; whoami',
    'npm test | cat',
    'node -v > out.txt',
    'node $(whoami)',
    'node "`whoami`"',
    'node "$(whoami)"',
    'node "${DEEPSEEK_API_KEY}"',
    'bash -c "npm test"',
    'sh -c "true"',
    'cmd.exe /c dir',
    'powershell -Command Get-ChildItem',
    'pwsh -c "1+1"',
    '../bin/evil --test',
    'node "unclosed quote',
    'node -v\necho pwn',
  ];
  for (const bad of rejected) {
    const res = parseAndValidateVerifyCommand(bad);
    assert.equal(res.ok, false, `expected verifyCmd to be rejected: ${JSON.stringify(bad)}`);
    assert.ok(res.error);
  }
});

test('buildVerifyChildEnv strictly allowlists safe vars and scrubs secrets & DSH_* keys', () => {
  const clean = buildVerifyChildEnv(
    {
      PATH: '/usr/bin',
      HOME: '/home/user',
      NODE_ENV: 'test',
      DEEPSEEK_API_KEY: 'sk-secret-1234567890',
      DSH_DESKTOP_INSTALL_TOKEN: 'tok-internal',
      DSH_HOME: '/secret/home',
      OPENAI_API_KEY: 'sk-openai-12345',
      GITHUB_TOKEN: 'ghp_1234567890abcdef',
      CUSTOM_PASSWORD: 'pw',
      RANDOM_UNLISTED: 'should-drop',
    },
    {
      MY_SAFE_FLAG: '1',
      OVERRIDE_SECRET: 'nope',
      DSH_INJECTED: 'nope',
    },
  );
  assert.equal(clean.PATH, '/usr/bin');
  assert.equal(clean.HOME, '/home/user');
  assert.equal(clean.NODE_ENV, 'test');
  assert.equal(clean.MY_SAFE_FLAG, '1');
  assert.equal(clean.GIT_TERMINAL_PROMPT, '0');
  assert.equal(clean.DEEPSEEK_API_KEY, undefined);
  assert.equal(clean.DSH_DESKTOP_INSTALL_TOKEN, undefined);
  assert.equal(clean.DSH_HOME, undefined);
  assert.equal(clean.OPENAI_API_KEY, undefined);
  assert.equal(clean.GITHUB_TOKEN, undefined);
  assert.equal(clean.CUSTOM_PASSWORD, undefined);
  assert.equal(clean.RANDOM_UNLISTED, undefined);
  assert.equal(clean.OVERRIDE_SECRET, undefined);
  assert.equal(clean.DSH_INJECTED, undefined);
});

test('runVerifyCommand runs real subprocess with clean env and reports pass/fail accurately', async (t) => {
  const cwd = makeScopedTempDir(t, 'verify-cmd-');

  const pass = await runVerifyCommand(
    [process.execPath, '-e', 'console.log(JSON.stringify({ apiKey: process.env.DEEPSEEK_API_KEY || null, dsh: process.env.DSH_SECRET || null, ok: true }))'],
    {
      cwd,
      baseEnv: { ...process.env, DEEPSEEK_API_KEY: 'sk-should-never-leak', DSH_SECRET: 'top-secret' },
    },
  );
  assert.equal(pass.ok, true);
  assert.equal(pass.exitCode, 0);
  const parsedOut = JSON.parse(pass.stdout.trim());
  assert.equal(parsedOut.ok, true);
  assert.equal(parsedOut.apiKey, null);
  assert.equal(parsedOut.dsh, null);

  const fail = await runVerifyCommand(
    [process.execPath, '-e', 'console.error("assertion failed: expected 2"); process.exit(2)'],
    { cwd },
  );
  assert.equal(fail.ok, false);
  assert.equal(fail.exitCode, 2);
  assert.match(fail.tail, /assertion failed: expected 2/);

  await assert.rejects(
    () => runVerifyCommand('node -v && echo pwned', { cwd }),
    (err) => err?.code === 'invalid_verify_command',
  );
});
