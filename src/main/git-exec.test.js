const test = require('node:test');
const assert = require('node:assert/strict');
const { killProcessTree, run } = require('./git-exec');

function fakeChild(pid) {
  const child = { killed: 0, kill: () => { child.killed += 1; } };
  if (pid !== undefined) child.pid = pid;
  return child;
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('killProcessTree delegates the owned pid to the shared tree stop', async () => {
  const child = fakeChild(4242);
  const calls = [];
  killProcessTree(child, {
    platform: 'linux',
    stopTree: async (pid, options) => {
      calls.push({ pid, options });
      return true;
    },
  });
  await settle();
  assert.deepEqual(calls, [{ pid: 4242, options: { platform: 'linux' } }]);
  assert.equal(child.killed, 0, 'a confirmed tree stop needs no direct kill');
});

test('killProcessTree forwards the platform so Windows runs taskkill /T /F in the shared stop', async () => {
  const child = fakeChild(4242);
  const calls = [];
  killProcessTree(child, {
    platform: 'win32',
    stopTree: async (pid, options) => {
      calls.push({ pid, options });
      return true;
    },
  });
  await settle();
  assert.deepEqual(calls, [{ pid: 4242, options: { platform: 'win32' } }]);
  assert.equal(child.killed, 0);
});

test('killProcessTree falls back to child.kill when the tree stop fails', async () => {
  const child = fakeChild(4242);
  killProcessTree(child, {
    platform: 'linux',
    stopTree: async () => {
      const error = new Error('tree stop refused');
      error.code = 'PROCESS_TREE_STOP_FAILED';
      throw error;
    },
  });
  await settle();
  assert.equal(child.killed, 1, 'a refused tree stop must not leave the git child alive');
});

test('killProcessTree falls back to child.kill when the tree stop reports no stop', async () => {
  const child = fakeChild(4242);
  killProcessTree(child, { platform: 'linux', stopTree: async () => false });
  await settle();
  assert.equal(child.killed, 1);
});

test('killProcessTree falls back to child.kill when the tree stop throws synchronously', async () => {
  const child = fakeChild(4242);
  killProcessTree(child, {
    platform: 'linux',
    stopTree: () => { throw new Error('EPERM'); },
  });
  await settle();
  assert.equal(child.killed, 1);
});

test('killProcessTree without a pid uses child.kill', async () => {
  const child = fakeChild(undefined);
  killProcessTree(child, {
    platform: 'linux',
    stopTree: () => { throw new Error('must not stop without a pid'); },
  });
  await settle();
  assert.equal(child.killed, 1);
});

test('runGit and runGitStdin route SSH mirror workspaces through ssh-bridge without a local .git directory', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { runGit, runGitStdin } = require('./git-exec');
  const { setSshBridge, resetSshBridge } = require('./ssh-bridge');

  const mirrorDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-git-remote-'));
  t.after(() => {
    resetSshBridge();
    fs.rmSync(mirrorDir, { recursive: true, force: true });
  });

  const calls = [];
  setSshBridge({
    async resolveWorkspace(cwd) {
      if (cwd === mirrorDir) {
        return { machine: { host: 'gpu-node', port: 22, username: 'dev' }, remoteCwd: '/srv/api' };
      }
      return null;
    },
    async execGit(binding, args, limits) {
      calls.push({ binding, args, stdin: limits?.stdin });
      return { code: 0, stdout: 'main\n', stderr: '', missing: false, timedOut: false, truncated: false };
    },
  });

  // Notice mirrorDir has NO .git/ folder at all!
  const res = await runGit(mirrorDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  assert.equal(res.code, 0);
  assert.equal(res.stdout, 'main\n');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].binding.remoteCwd, '/srv/api');

  const patch = 'diff --git a/a.txt b/a.txt\n';
  const patchRes = await runGitStdin(mirrorDir, ['apply', '--cached', '-'], patch);
  assert.equal(patchRes.code, 0);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].stdin, patch);
});

test('run pipes limits.input to child stdin including NUL-delimited payloads', async () => {
  const payload = 'alpha\0beta/gamma\0';
  const result = await run(
    process.execPath,
    ['-e', 'const chunks = []; process.stdin.on("data", c => chunks.push(c)); process.stdin.on("end", () => process.stdout.write(Buffer.concat(chunks)));'],
    process.cwd(),
    { input: payload },
  );
  assert.equal(result.code, 0);
  assert.equal(result.stdout, payload);
  assert.equal(result.truncated, false);
});

test('run settles cleanly when a child exits before consuming limits.input', async () => {
  const result = await run(
    process.execPath,
    ['-e', 'process.exit(0)'],
    process.cwd(),
    { input: 'x'.repeat(256 * 1024) },
  );
  assert.equal(result.code, 0);
  assert.equal(result.timedOut, false);
});

