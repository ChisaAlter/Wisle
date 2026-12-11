'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createSshBridge,
  shellQuote,
  buildRemoteGitCommand,
  parseLoopbackForwardTarget,
  rewriteForwardedUrl,
  isPathUnderRoot,
} = require('./ssh-bridge');

function makeTempDir(t, prefix = 'wisle-ssh-bridge-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeSshClient(hostCallbacks) {
  return class FakeSshClient extends EventEmitter {
    connect(opts) {
      this._opts = opts;
      this._host = opts.host;
      queueMicrotask(() => this.emit('ready'));
    }
    shell(opts, cb) {
      const stream = new EventEmitter();
      stream.written = [];
      stream.write = (d) => stream.written.push(String(d));
      stream.setWindow = () => {};
      stream.pause = () => {};
      stream.resume = () => {};
      stream.end = () => {};
      stream.close = () => {};
      hostCallbacks.onShell?.(this._host, opts, stream);
      queueMicrotask(() => cb(null, stream));
    }
    exec(cmd, _opts, cb) {
      const stream = new EventEmitter();
      stream.stderr = new EventEmitter();
      let stdinBuf = '';
      stream.write = (d) => { stdinBuf += Buffer.isBuffer(d) ? d.toString('utf8') : String(d); };
      stream.end = () => {
        const res = hostCallbacks.onExec?.(this._host, cmd, stdinBuf) || { code: 0, stdout: '', stderr: '' };
        queueMicrotask(() => {
          if (res.stdout) stream.emit('data', Buffer.from(res.stdout));
          if (res.stderr) stream.stderr.emit('data', Buffer.from(res.stderr));
          stream.emit('close', res.code ?? 0);
        });
      };
      queueMicrotask(() => {
        cb(null, stream);
        if (cmd === 'cmd /c ver' || cmd === 'uname -s') {
          queueMicrotask(() => {
            if (cmd === 'uname -s') stream.emit('data', Buffer.from('Linux\n'));
            stream.emit('close', cmd === 'uname -s' ? 0 : 127);
          });
          return;
        }
        if (!hostCallbacks.expectStdin?.(cmd)) {
          const res = hostCallbacks.onExec?.(this._host, cmd, '') || { code: 0, stdout: '', stderr: '' };
          queueMicrotask(() => {
            if (res.stdout) stream.emit('data', Buffer.from(res.stdout));
            if (res.stderr) stream.stderr.emit('data', Buffer.from(res.stderr));
            stream.emit('close', res.code ?? 0);
          });
        }
      });
    }
    sftp(cb) {
      const sftp = new EventEmitter();
      sftp.end = () => {};
      sftp.lstat = (p, done) => hostCallbacks.onLstat?.(this._host, p, done) ?? done(new Error('ENOENT'));
      sftp.readFile = (p, done) => hostCallbacks.onReadFile?.(this._host, p, done) ?? done(new Error('ENOENT'));
      queueMicrotask(() => cb(null, sftp));
    }
    forwardOut(_h, _p, _th, _tp, cb) {
      cb(new Error('synthetic'));
    }
    end() {}
  };
}

test('shellQuote and buildRemoteGitCommand strictly quote metacharacters and set non-interactive env', () => {
  assert.equal(shellQuote("a'b"), "'a'\\''b'");
  const cmd = buildRemoteGitCommand('/srv/app $(whoami)', ['commit', '-m', 'fix; rm -rf /', '--', 'src/a b.js']);
  assert.ok(cmd.includes("cd '/srv/app $(whoami)' && "));
  assert.ok(cmd.includes('GIT_TERMINAL_PROMPT=0'));
  assert.ok(cmd.includes('LC_ALL=C'));
  assert.ok(cmd.includes("git -c core.quotepath=false 'commit' '-m' 'fix; rm -rf /' '--' 'src/a b.js'"));
});

test('parseLoopbackForwardTarget and rewriteForwardedUrl handle loopback hosts and reject spoofs', () => {
  const vite = parseLoopbackForwardTarget('http://localhost:5173/app?tab=1#top');
  assert.ok(vite);
  assert.equal(vite.targetHost, '127.0.0.1');
  assert.equal(vite.targetPort, 5173);
  assert.equal(rewriteForwardedUrl(vite.parsed, 54120), 'http://127.0.0.1:54120/app?tab=1#top');

  const zero = parseLoopbackForwardTarget('http://0.0.0.0:3000/');
  assert.ok(zero);
  assert.equal(zero.targetHost, '127.0.0.1');
  assert.equal(zero.targetPort, 3000);

  const v6 = parseLoopbackForwardTarget('http://[::1]:8080/health');
  assert.ok(v6);
  assert.equal(v6.targetHost, '::1');
  assert.equal(v6.targetPort, 8080);

  assert.equal(parseLoopbackForwardTarget('https://example.com:5173/'), null);
  assert.equal(parseLoopbackForwardTarget('http://127.0.0.1.evil.test:5173/'), null);
  assert.equal(parseLoopbackForwardTarget('http://user:pass@127.0.0.1:5173/'), null);
  assert.equal(parseLoopbackForwardTarget('file:///etc/passwd'), null);
});

test('isPathUnderRoot fast-paths local workspaces outside remote-workspaces', () => {
  const root = path.join('/tmp', 'dsh-home', 'remote-workspaces');
  assert.equal(isPathUnderRoot('/tmp/local-project', root), false);
  assert.equal(isPathUnderRoot(path.join(root, 'gpu-node', 'api'), root), true);
  assert.equal(isPathUnderRoot(`${root}-other/api`, root), false);
});

test('createSshBridge isolates two concurrent SSH mirrors on distinct hosts for PTY, Git, and forwards', async (t) => {
  const home = makeTempDir(t);
  const mirrorRoot = path.join(home, 'remote-workspaces');
  const mirrorA = path.join(mirrorRoot, 'gpu-a', 'api');
  const mirrorB = path.join(mirrorRoot, 'gpu-b', 'web');
  const localDir = path.join(home, 'local-repo');
  fs.mkdirSync(mirrorA, { recursive: true });
  fs.mkdirSync(mirrorB, { recursive: true });
  fs.mkdirSync(localDir, { recursive: true });

  fs.writeFileSync(path.join(mirrorRoot, 'machines.json'), JSON.stringify({
    list: [
      { id: 'm-a', host: 'gpu-a.internal', port: 22, username: 'dev', password: 'pw-a', hostKeyMode: 'off' },
      { id: 'm-b', host: 'gpu-b.internal', port: 2222, username: 'ops', password: 'pw-b', hostKeyMode: 'off' },
    ],
  }));
  fs.writeFileSync(path.join(mirrorA, '.dsh-remote-meta.json'), JSON.stringify({
    host: 'gpu-a.internal',
    port: 22,
    username: 'dev',
    remotePath: '/srv/api',
  }));
  fs.writeFileSync(path.join(mirrorB, '.dsh-remote-meta.json'), JSON.stringify({
    host: 'gpu-b.internal',
    port: 2222,
    username: 'ops',
    remotePath: '/opt/web',
  }));

  const shellCalls = [];
  const execCalls = [];
  const bridge = createSshBridge({
    remoteWorkspacesRoot: () => mirrorRoot,
    Client: makeFakeSshClient({
      onShell(host, opts, stream) {
        shellCalls.push({ host, opts, stream });
      },
      onExec(host, cmd) {
        execCalls.push({ host, cmd });
        return { code: 0, stdout: `branch-from-${host}\n`, stderr: '' };
      },
    }),
  });
  t.after(() => bridge.disposeAll());

  // Local workspace fast-paths to null
  assert.equal(await bridge.resolveWorkspace(localDir), null);

  // Both mirrors resolve to their own host/path
  const bindA = await bridge.resolveWorkspace(mirrorA);
  const bindB = await bridge.resolveWorkspace(mirrorB);
  assert.equal(bindA.machine.host, 'gpu-a.internal');
  assert.equal(bindA.remoteCwd, '/srv/api');
  assert.equal(bindB.machine.host, 'gpu-b.internal');
  assert.equal(bindB.remoteCwd, '/opt/web');

  // Subdirectory inside mirror resolves to nested remoteCwd
  const subA = path.join(mirrorA, 'src', 'routes');
  fs.mkdirSync(subA, { recursive: true });
  const bindSubA = await bridge.resolveWorkspace(subA);
  assert.equal(bindSubA.remoteCwd, '/srv/api/src/routes');

  // Spawn shells on both hosts concurrently
  const [shA, shB] = await Promise.all([
    bridge.spawnShell(bindA, { cols: 80, rows: 24, onData() {}, onExit() {} }),
    bridge.spawnShell(bindB, { cols: 80, rows: 24, onData() {}, onExit() {} }),
  ]);
  assert.equal(shellCalls.length, 2);
  assert.equal(shellCalls[0].host, 'gpu-a.internal');
  assert.equal(shellCalls[1].host, 'gpu-b.internal');
  assert.equal(shellCalls[0].stream.written[0], "cd '/srv/api'\n");
  assert.equal(shellCalls[1].stream.written[0], "cd '/opt/web'\n");

  // Run Git commands on both hosts
  const [gitA, gitB] = await Promise.all([
    bridge.execGit(bindA, ['rev-parse', '--abbrev-ref', 'HEAD']),
    bridge.execGit(bindB, ['rev-parse', '--abbrev-ref', 'HEAD']),
  ]);
  assert.equal(gitA.stdout.trim(), 'branch-from-gpu-a.internal');
  assert.equal(gitB.stdout.trim(), 'branch-from-gpu-b.internal');
  assert.equal(execCalls.length, 2);

  // Open ephemeral forwards on both hosts
  const fwA = await bridge.openEphemeralForward(bindA, { url: 'http://localhost:5173/', sessionId: 's-a' });
  const fwB = await bridge.openEphemeralForward(bindB, { url: 'http://localhost:5173/', sessionId: 's-b' });
  assert.equal(fwA.ok, true);
  assert.equal(fwB.ok, true);
  assert.equal(fwA.host, 'gpu-a.internal');
  assert.equal(fwB.host, 'gpu-b.internal');
  assert.notEqual(fwA.localPort, fwB.localPort);
  assert.equal(bridge.listEphemeralForwards().length, 2);

  // Stopping one does not affect the other
  assert.equal(bridge.stopEphemeralForward(fwA.id), true);
  assert.equal(bridge.listEphemeralForwards().length, 1);
  assert.equal(bridge.listEphemeralForwards()[0].id, fwB.id);

  shA.kill();
  shB.kill();
  bridge.disposeAll();
  assert.equal(bridge.listEphemeralForwards().length, 0);
});
