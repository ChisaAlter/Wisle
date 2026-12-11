'use strict';

/**
 * Contract tests for desktop-host-ipc-protocol.js, DesktopHostProcess IPC
 * error/timeout/recovery branches, and real wisle-desktop-host.mjs child
 * process auth rejection, parent disconnect shutdown, and admission gating.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');

const {
  DesktopHostProcess,
  DesktopHostFatalError,
  DesktopHostUncleanExitError,
} = require('./desktop-host-process');
const {
  attachLineCapture,
  parseControlReply,
  parseOwnedHostUrl,
  sanitizeChildEnv,
  sanitizeInternalSecrets,
} = require('./desktop-host-ipc-protocol');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeChild() {
  const child = new EventEmitter();
  child.pid = 42424;
  child.connected = true;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.sent = [];
  child.sendImpl = null;
  child.send = (msg) => {
    if (child.sendImpl) return child.sendImpl(msg);
    child.sent.push(msg);
    return true;
  };
  child.emitExit = (code, signal = null) => {
    child.connected = false;
    child.exitCode = code;
    child.signalCode = signal;
    child.stdout.end();
    child.stderr.end();
    child.emit('exit', code, signal);
  };
  return child;
}

function createHarnessHost(fakeChild, extraOptions = {}) {
  return new DesktopHostProcess({
    harnessRoot: '/fake-harness',
    workspace: '/fake-workspace',
    host: '127.0.0.1',
    port: 41234,
    controlRequestTimeoutMs: 40,
    shutdownTimeoutMs: 80,
    spawn: () => fakeChild,
    killProcessTree: async () => {},
    ...extraOptions,
  });
}

async function bringFakeHostReady(host, fakeChild, url = 'http://127.0.0.1:41234/') {
  const startPromise = host.start();
  fakeChild.emit('message', { type: 'starting', runId: 'run-1' });
  fakeChild.emit('message', { type: 'ready', url, injections: [] });
  return startPromise;
}

function httpRequest(url, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ statusCode: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

function writeRealContractHarness(root, {
  rejectAuth = false,
  shutdownMarkerFile = null,
  controlPortFile = null,
} = {}) {
  const pkgRoot = path.join(root, 'node_modules', '@deepseek-ai');
  fs.mkdirSync(pkgRoot, { recursive: true });

  const appBootDir = path.join(pkgRoot, 'dsh-app-boot');
  fs.mkdirSync(appBootDir, { recursive: true });
  fs.writeFileSync(path.join(appBootDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-app-boot',
    type: 'module',
    exports: { '.': './index.js' },
  }));
  fs.writeFileSync(path.join(appBootDir, 'index.js'), `
export class StartupError extends Error {}
export function loadLayeredEnv() { return {}; }
export function loadProfileDirectory(_bin, dir, installAnchor, opts) {
  return { name: 'web', kind: 'directory', dir, installAnchor, opts, patches: [], skippedBundles: [] };
}
export function loadProfile(_bin, name, installAnchor, home, opts) {
  return { name, kind: 'init', home, installAnchor, opts, patches: [], skippedBundles: [] };
}
export function reportSkippedBundles() {}
`);

  const authDir = path.join(pkgRoot, 'dsh-host-authentication-desktop');
  fs.mkdirSync(authDir, { recursive: true });
  fs.writeFileSync(path.join(authDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-host-authentication-desktop',
    type: 'module',
    exports: { '.': './index.js' },
  }));
  fs.writeFileSync(path.join(authDir, 'index.js'), `
export function apply(ctx, config) {
  ctx._authReader = config.readSecret;
}
`);

  const dshDir = path.join(pkgRoot, 'dsh');
  fs.mkdirSync(path.join(dshDir, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dshDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh',
    type: 'module',
    exports: { '.': './lib/bin.js', './profile-boot': './lib/profile-boot.js' },
  }));
  fs.writeFileSync(path.join(dshDir, 'lib', 'bin.js'), 'export default {};\n');
  fs.writeFileSync(path.join(dshDir, 'lib', 'profile-boot.js'), `
import { writeFileSync } from 'node:fs';
import http from 'node:http';

export async function runProfile() {
  const effectCleanups = [];
  const requestHandlers = [];
  let releaseHold = null;
  let holdPromise = null;

  const appServer = http.createServer((req, res) => {
    let idx = 0;
    const next = async () => {
      if (idx < requestHandlers.length) {
        const handler = requestHandlers[idx++];
        await handler(req, res, next);
        return;
      }
      if (req.url === '/hold') {
        holdPromise = new Promise((resolve) => { releaseHold = resolve; });
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('holding\\n');
        await holdPromise;
        res.end('released');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    };
    void next().catch((error) => {
      if (!res.headersSent) res.writeHead(500);
      res.end(String(error));
    });
  });
  await new Promise((resolve) => appServer.listen(0, '127.0.0.1', resolve));
  const appAddr = appServer.address();

  let controlServer = null;
  if (${JSON.stringify(Boolean(controlPortFile))}) {
    controlServer = http.createServer((req, res) => {
      if (req.url === '/release') {
        if (releaseHold) releaseHold();
        res.writeHead(200);
        res.end('released');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => controlServer.listen(0, '127.0.0.1', resolve));
    writeFileSync(${JSON.stringify(controlPortFile)}, String(controlServer.address().port));
  }

  const ctx = {
    _authReader: null,
    get(name) {
      if (name === 'agents') return { list: () => [{ id: 'a1', status: 'idle', inbox: { nextTurn: [], nextStep: [] } }] };
      if (name === 'jobs') return { list: () => [] };
      return undefined;
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') effectCleanups.push(cleanup);
    },
    on(event, handler) {
      if (event === 'connection/request') requestHandlers.push(handler);
    },
    async waterfall() { return []; },
    plugin(pluginObj, cfg) {
      const fn = typeof pluginObj === 'function' ? pluginObj : pluginObj.apply;
      fn(ctx, cfg);
      return { await: async () => undefined };
    },
    connection: {
      authentication: {
        authenticate({ headers }) {
          if (${rejectAuth ? 'true' : 'false'}) {
            return { rejection: 'denied-by-stub' };
          }
          const expected = 'dsh-desktop-session=' + (ctx._authReader ? ctx._authReader() : '');
          if (headers.cookie !== expected) return { rejection: 'mismatch' };
          return { peer: { id: 'desktop-peer' } };
        },
      },
    },
    webServer: {
      protocol: 'http:',
      port: appAddr.port,
      collectIndexInjections() { return []; },
    },
  };

  return {
    ctx,
    shutdown: {
      async shutdown(code) {
        for (const cleanup of effectCleanups) cleanup();
        if (releaseHold) releaseHold();
        await new Promise((resolve) => appServer.close(resolve));
        if (controlServer) await new Promise((resolve) => controlServer.close(resolve));
        if (${JSON.stringify(Boolean(shutdownMarkerFile))}) {
          writeFileSync(${JSON.stringify(shutdownMarkerFile)}, JSON.stringify({ shutdownCode: code }));
        }
      },
    },
  };
}
`);

  fs.mkdirSync(path.join(pkgRoot, 'dsh-desktop-host'), { recursive: true });
  fs.writeFileSync(path.join(pkgRoot, 'dsh-desktop-host', 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-desktop-host',
    dependencies: {
      '@deepseek-ai/dsh': '*',
      '@deepseek-ai/dsh-app-boot': '*',
      '@deepseek-ai/dsh-host-authentication-desktop': '*',
    },
  }));
}

test('desktop-host-ipc-protocol helpers validate URLs, control replies, env/secrets, and 80-line ring buffer', async () => {
  // attachLineCapture: null stream, CRLF, empty lines, EOF flush, and 80-line cap
  const emptyLines = [];
  attachLineCapture(null, 'info', emptyLines);
  assert.deepEqual(emptyLines, []);

  const stream = new PassThrough();
  const captured = [];
  const logged = [];
  attachLineCapture(stream, 'error', captured, (line, level) => logged.push({ line, level }));
  const ended = new Promise((resolve) => stream.once('end', resolve));
  for (let i = 1; i <= 95; i += 1) {
    stream.write(`line-${i}\r\n\n`);
  }
  stream.end('tail-without-newline');
  await ended;
  assert.equal(captured.length, 80);
  assert.equal(captured[0], 'line-17');
  assert.equal(captured[79], 'tail-without-newline');
  assert.equal(logged.length, 96);
  assert.equal(logged[0].level, 'error');

  // parseControlReply validation
  assert.equal(parseControlReply({ type: 'update-tasks', requestId: '1', active: true }), null);
  assert.equal(parseControlReply({ type: 'update-tasks', requestId: 1.2, active: true }), null);
  assert.equal(parseControlReply({ type: 'update-tasks', requestId: 1, active: 'yes' }), null);
  assert.equal(parseControlReply({ type: 'update-tasks', requestId: 1, active: true, error: 42 }), null);
  assert.deepEqual(
    parseControlReply({ type: 'update-tasks', requestId: 1, active: false, error: 'warn' }),
    { requestId: 1, payload: { type: 'update-tasks', requestId: 1, active: false, error: 'warn' } },
  );
  assert.equal(parseControlReply({ type: 'quit-inspection', requestId: 2, activeTasks: true }), null);
  assert.equal(parseControlReply({ type: 'quit-inspection', requestId: 2, activeTasks: true, scheduledTasks: false, error: 99 }), null);
  assert.deepEqual(
    parseControlReply({ type: 'quit-inspection', requestId: 2, activeTasks: true, scheduledTasks: false }),
    { requestId: 2, payload: { type: 'quit-inspection', requestId: 2, activeTasks: true, scheduledTasks: false } },
  );
  assert.equal(parseControlReply({ type: 'unknown', requestId: 3 }), null);

  // parseOwnedHostUrl
  assert.equal(parseOwnedHostUrl('not a url', '127.0.0.1'), null);
  assert.equal(parseOwnedHostUrl('file:///etc/passwd', '127.0.0.1'), null);
  assert.equal(parseOwnedHostUrl('http://127.0.0.1/', '127.0.0.1'), null);
  assert.equal(parseOwnedHostUrl('http://evil.example:3000/', '127.0.0.1'), null);
  assert.equal(parseOwnedHostUrl('http://[::1]:3000/', '0.0.0.0')?.port, '3000');
  assert.equal(parseOwnedHostUrl('https://10.0.0.5:8443/', '10.0.0.5')?.hostname, '10.0.0.5');

  // sanitizeChildEnv & sanitizeInternalSecrets
  const cleanEnv = sanitizeChildEnv({
    KEEP: 'ok',
    DROP_NUM: /** @type {any} */ (123),
    DSH_DESKTOP_INSTALL_TOKEN: 'secret',
    DSHD_TASK_CONTROL_TOKEN: 'secret2',
    DSHD_PLATFORM_TOKEN: 'secret3',
  });
  assert.deepEqual(cleanEnv, { KEEP: 'ok', ELECTRON_RUN_AS_NODE: '1' });
  assert.deepEqual(
    sanitizeInternalSecrets({ A: 'val', EMPTY: '', BAD: /** @type {any} */ (null) }),
    { A: 'val' },
  );
});

test('DesktopHostProcess rejects double start, control timeouts, closed channels, and sync child.send throws', async () => {
  const fakeChild = createFakeChild();
  const host = createHarnessHost(fakeChild, { controlRequestTimeoutMs: 35 });

  await bringFakeHostReady(host, fakeChild);
  await assert.rejects(() => host.start(), /may only be called once/);

  // Timeout when child never replies (keep event loop ref'd while unref'd timeout fires)
  const keepAlive = setTimeout(() => {}, 2_000);
  try {
    await assert.rejects(() => host.updateTasks('inspect'), /request update-tasks timed out/);
  } finally {
    clearTimeout(keepAlive);
  }

  // Synchronous child.send throw cleans up pending request
  fakeChild.sendImpl = () => { throw new Error('EPIPE sync send'); };
  await assert.rejects(() => host.inspectQuit(), /EPIPE sync send/);
  assert.equal(host._pendingRequests.size, 0);
  fakeChild.sendImpl = null;

  // Closed channel rejection when disconnected
  fakeChild.connected = false;
  await assert.rejects(() => host.updateTasks('lock'), /IPC channel is closed/);

  // Stop marks child cleanly exited
  fakeChild.emitExit(0);
  await host.stop(false);
});

test('DesktopHostProcess rejects pending control requests on child error, exit, and stop', async () => {
  // Pending request rejected on child error
  {
    const child = createFakeChild();
    const host = createHarnessHost(child, { controlRequestTimeoutMs: 500 });
    await bringFakeHostReady(host, child);
    const pending = host.updateTasks('inspect');
    child.emit('error', new Error('spawn pipe broken'));
    await assert.rejects(() => pending, /spawn pipe broken/);
    child.emitExit(1);
    await host.stop(false);
  }

  // Pending request rejected on unexpected child exit
  {
    const child = createFakeChild();
    const host = createHarnessHost(child, { controlRequestTimeoutMs: 500 });
    await bringFakeHostReady(host, child);
    const pending = host.inspectQuit();
    child.stderr.write('fatal crash line\n');
    child.emitExit(137, 'SIGKILL');
    await assert.rejects(
      () => pending,
      (error) => {
        assert.equal(error instanceof DesktopHostUncleanExitError, true);
        assert.equal(error.code, 137);
        assert.equal(error.signal, 'SIGKILL');
        assert.match(error.output, /fatal crash line/);
        return true;
      },
    );
    await host.stop(false);
  }

  // Pending request rejected on stop()
  {
    const child = createFakeChild();
    const host = createHarnessHost(child, { controlRequestTimeoutMs: 500 });
    await bringFakeHostReady(host, child);
    const pending = host.updateTasks('lock');
    child.sendImpl = (msg) => {
      if (msg.type === 'shutdown') {
        setImmediate(() => {
          child.emit('message', { type: 'shutdown-complete' });
          child.emitExit(0);
        });
      }
      return true;
    };
    const stopPromise = host.stop(true);
    await assert.rejects(() => pending, /Desktop host is stopping/);
    await stopPromise;
  }
});

test('DesktopHostProcess rejects malformed IPC frames before ready, logs post-ready protocol errors, and forwards events', async () => {
  const invalidPreReadyCases = [
    { msg: 'not-an-object', pattern: /malformed IPC message/ },
    { msg: { type: 'starting', runId: 123 }, pattern: /invalid starting runId/ },
    { msg: { type: 'ready' }, pattern: /ready message missing url/ },
    { msg: { type: 'ready', url: 'http://127.0.0.1:41234/', injections: 'bad' }, pattern: /invalid injections/ },
    { msg: { type: 'ready', url: 'http://evil.example:41234/' }, pattern: /ready URL rejected/ },
    { msg: { type: 'fatal', message: 42 }, pattern: /malformed fatal message/ },
    { msg: { type: 'fatal', message: 'boom', diagnostic: 42 }, pattern: /malformed fatal message/ },
    { msg: { type: 'unexpected-frame' }, pattern: /Unexpected IPC message type/ },
    { msg: { type: 'update-tasks', requestId: 1, active: 'not-bool' }, pattern: /Unexpected IPC message type/ },
  ];

  for (const { msg, pattern } of invalidPreReadyCases) {
    const child = createFakeChild();
    const host = createHarnessHost(child);
    const startPromise = host.start();
    child.emit('message', msg);
    await assert.rejects(() => startPromise, pattern);
    child.emitExit(0);
    await host.stop(false);
  }

  // Post-ready event forwarding, duplicate ready ignore, and protocol error logging
  const child = createFakeChild();
  const logs = [];
  const pluginOpsCallback = [];
  const pluginOpsEvents = [];
  const platformSessionsCallback = [];
  const platformSessionsEvents = [];
  const host = createHarnessHost(child, {
    onLog: (line, level) => logs.push({ line, level }),
    onPluginOperation: (record) => pluginOpsCallback.push(record),
    onPlatformSession: (session) => platformSessionsCallback.push(session),
  });
  host.on('plugin-operation', (record) => pluginOpsEvents.push(record));
  host.on('platform-session', (session) => platformSessionsEvents.push(session));

  await bringFakeHostReady(host, child);

  // Duplicate ready is ignored without logging an error
  child.emit('message', { type: 'ready', url: 'http://127.0.0.1:9999/' });

  // Event forwarding
  child.emit('message', { type: 'plugin-operation', record: { op: 'install', id: 'p1' } });
  child.emit('message', { type: 'platform-session', session: { id: 'sess-1', active: true } });
  assert.deepEqual(pluginOpsCallback, [{ op: 'install', id: 'p1' }]);
  assert.deepEqual(pluginOpsEvents, [{ op: 'install', id: 'p1' }]);
  assert.deepEqual(platformSessionsCallback, [{ id: 'sess-1', active: true }]);
  assert.deepEqual(platformSessionsEvents, [{ id: 'sess-1', active: true }]);

  // Post-ready malformed frame logs via onLog('error') instead of throwing
  child.emit('message', { type: 'bogus-post-ready' });
  assert.equal(logs.length, 1);
  assert.equal(logs[0].level, 'error');
  assert.match(logs[0].line, /Unexpected IPC message type.*bogus-post-ready/);

  child.emitExit(0);
  await host.stop(false);
});

test('DesktopHostProcess surfaces premature exit DesktopHostUncleanExitError and non-graceful stop failure', async () => {
  // Premature exit before ready while not stopping
  {
    const child = createFakeChild();
    const exits = [];
    const host = createHarnessHost(child, {
      onExit: (info) => exits.push(info),
    });
    const startPromise = host.start();
    child.stdout.write('boot step 1\n');
    child.stderr.write('segfault detail\n');
    child.emitExit(1, null);
    await assert.rejects(
      () => startPromise,
      (error) => {
        assert.equal(error instanceof DesktopHostUncleanExitError, true);
        assert.equal(error.code, 1);
        assert.match(error.output, /boot step 1/);
        assert.match(error.output, /segfault detail/);
        return true;
      },
    );
    assert.equal(exits.length, 1);
    assert.equal(exits[0].code, 1);
    await assert.rejects(() => host.stop(true), /exited before graceful shutdown/);
  }

  // Stop called before ready rejects start with stopped-before-ready and skips onExit
  {
    const child = createFakeChild();
    let exitCalls = 0;
    const host = createHarnessHost(child, {
      onExit: () => { exitCalls += 1; },
    });
    const startPromise = host.start();
    const stopPromise = host.stop(false);
    child.emitExit(0);
    await assert.rejects(() => startPromise, /Desktop host stopped before ready/);
    await stopPromise;
    assert.equal(exitCalls, 0);
  }
});

test('real wisle-desktop-host.mjs child rejects failed authenticate(), shuts down on parent disconnect, and enforces lock/unlock admission gating', async (t) => {
  const dir = makeTempDir('wisle-ipc-contract-');
  const workspace = path.join(dir, 'ws');
  const dshHome = path.join(dir, 'dsh-home');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(dshHome, { recursive: true });

  /** @type {DesktopHostProcess[]} */
  const hostsToCleanup = [];
  t.after(async () => {
    for (const host of hostsToCleanup) {
      await host.stop(false).catch(() => undefined);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1. Real authenticate() rejection
  {
    const rejectRoot = path.join(dir, 'harness-reject-auth');
    writeRealContractHarness(rejectRoot, { rejectAuth: true });
    const host = new DesktopHostProcess({
      harnessRoot: rejectRoot,
      workspace,
      dshHome,
      nodeExecutable: process.execPath,
    });
    hostsToCleanup.push(host);
    await assert.rejects(
      () => host.start(),
      (error) => {
        assert.equal(error instanceof DesktopHostFatalError, true);
        assert.match(error.hostMessage, /Desktop authentication provider did not accept its startup credential/);
        return true;
      },
    );
    await host.stop(false);
  }

  // 2. Parent IPC disconnect triggers graceful child shutdown and clean exit(0)
  {
    const disconnectRoot = path.join(dir, 'harness-disconnect');
    const shutdownMarker = path.join(dir, 'disconnect-shutdown.json');
    writeRealContractHarness(disconnectRoot, { shutdownMarkerFile: shutdownMarker });
    const host = new DesktopHostProcess({
      harnessRoot: disconnectRoot,
      workspace,
      dshHome,
      nodeExecutable: process.execPath,
    });
    hostsToCleanup.push(host);
    await host.start();
    const exitPromise = new Promise((resolve) => {
      host.child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    host.child.disconnect();
    const exitInfo = await exitPromise;
    assert.equal(exitInfo.code, 0);
    assert.equal(exitInfo.signal, null);
    assert.deepEqual(JSON.parse(fs.readFileSync(shutdownMarker, 'utf8')), { shutdownCode: 0 });
    await host.stop(false);
  }

  // 3. End-to-end lock/unlock admission gating with real in-flight HTTP request draining
  {
    const gateRoot = path.join(dir, 'harness-gate');
    const controlPortFile = path.join(dir, 'control-port.txt');
    writeRealContractHarness(gateRoot, { controlPortFile });
    const host = new DesktopHostProcess({
      harnessRoot: gateRoot,
      workspace,
      dshHome,
      nodeExecutable: process.execPath,
    });
    hostsToCleanup.push(host);
    const ready = await host.start();
    const controlPort = Number(fs.readFileSync(controlPortFile, 'utf8').trim());

    // Unlocked: HTTP request succeeds with 200
    const beforeLock = await httpRequest(`${ready.baseUrl}/ok`);
    assert.equal(beforeLock.statusCode, 200);

    // Start an in-flight /hold request and wait until the server has entered next()
    let holdCompleted = false;
    const holdDone = new Promise((resolve, reject) => {
      const req = http.get(`${ready.baseUrl}/hold`, (res) => {
        res.setEncoding('utf8');
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
          if (body.includes('holding\n')) resolve({ res, finish: () => finishPromise });
        });
        const finishPromise = new Promise((resEnd) => {
          res.on('end', () => {
            holdCompleted = true;
            resEnd(body);
          });
        });
      });
      req.on('error', reject);
    });
    const { finish } = await holdDone;

    // Request admission lock; must wait until /hold drains while rejecting new requests with 503
    let lockResolved = false;
    const lockPromise = host.updateTasks('lock').then((reply) => {
      lockResolved = true;
      return reply;
    });

    let gatedStatus = 0;
    const deadline = Date.now() + 2000;
    while (gatedStatus !== 503 && Date.now() < deadline) {
      const probe = await httpRequest(`${ready.baseUrl}/ok`);
      gatedStatus = probe.statusCode;
      if (gatedStatus !== 503) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(gatedStatus, 503);
    assert.equal(holdCompleted, false);
    assert.equal(lockResolved, false);

    // Release /hold via ungated control server; lock should now resolve
    await httpRequest(`http://127.0.0.1:${controlPort}/release`, 'POST');
    const holdBody = await finish();
    assert.match(holdBody, /released/);
    const lockReply = await lockPromise;
    assert.equal(lockReply.active, false);

    // Still locked -> 503
    assert.equal((await httpRequest(`${ready.baseUrl}/ok`)).statusCode, 503);

    // Unlock -> 200 again
    const unlockReply = await host.updateTasks('unlock');
    assert.equal(unlockReply.active, false);
    assert.equal((await httpRequest(`${ready.baseUrl}/ok`)).statusCode, 200);

    await host.stop(true);
  }
});
