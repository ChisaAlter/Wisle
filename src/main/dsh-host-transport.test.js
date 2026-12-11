'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const {
  DesktopHostAdapter,
  LegacyCliAdapter,
  createHostTransport,
} = require('./dsh-host-transport');

test('DesktopHostAdapter conforms to transport contract and forwards log/exit events', async () => {
  const logs = [];
  const exits = [];
  let stopForce = null;
  let capturedHandlers = null;

  class FakeDesktopHostProcess {
    constructor(opts) {
      this.opts = opts;
      this.pid = 7777;
      capturedHandlers = opts;
    }

    async start() {
      capturedHandlers.onLog('host ready line', 'info');
      return { baseUrl: 'http://127.0.0.1:4123', authenticationCookie: 'dsh-desktop-session=abc', injections: [] };
    }

    async stop(force) {
      stopForce = force;
    }
  }

  const adapter = createHostTransport({
    launch: {
      mode: 'desktop-host',
      harnessRoot: '/fake/harness',
      profile: 'default',
      host: '127.0.0.1',
      port: 4123,
    },
    config: { workspace: '/fake/workspace', patchFiles: [], skipUserPlugins: false },
    options: {},
    env: { NODE_ENV: 'test' },
    expectedUrl: 'http://127.0.0.1:4123',
    harnessRootFallback: '/fake/harness',
    pnpmEntry: null,
    internalSecrets: {},
    createDesktopHostProcess: (opts) => new FakeDesktopHostProcess(opts),
    isCurrent: () => true,
    cancelledError: () => new Error('cancelled'),
    spawnHarness: () => { throw new Error('should not spawn'); },
    isReachable: async () => true,
    sleep: async () => {},
    stopOwnedProcess: async () => {},
    isSafeToKill: async () => true,
    shellPids: new Map(),
  });

  adapter.onLog((line, level) => logs.push({ line, level }));
  adapter.onExit((info) => exits.push(info));

  assert.ok(adapter instanceof DesktopHostAdapter);
  const ready = await adapter.start();
  assert.equal(ready.baseUrl, 'http://127.0.0.1:4123');
  assert.equal(ready.authenticationCookie, 'dsh-desktop-session=abc');
  assert.equal(adapter.pid, 7777);
  assert.deepEqual(logs, [{ line: 'host ready line', level: 'info' }]);

  await adapter.stop(true);
  assert.equal(stopForce, true);
  assert.equal(exits.length, 0);
});

test('LegacyCliAdapter conforms to transport contract, deduplicates stop, and reports unexpected exit', async () => {
  const logs = [];
  const exits = [];
  const stoppedPids = [];

  const child = new EventEmitter();
  child.pid = 8888;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();

  const adapter = createHostTransport({
    launch: {
      mode: 'cli',
      command: 'dsh',
      args: ['--no-open'],
      host: '127.0.0.1',
      port: 4124,
    },
    config: { workspace: '/fake/workspace' },
    options: {},
    env: {},
    expectedUrl: 'http://127.0.0.1:4124',
    harnessRootFallback: '',
    pnpmEntry: null,
    internalSecrets: {},
    createDesktopHostProcess: () => { throw new Error('should not create desktop host'); },
    isCurrent: () => true,
    cancelledError: () => new Error('cancelled'),
    spawnHarness: () => child,
    isReachable: async () => true,
    sleep: () => new Promise((resolve) => setTimeout(resolve, 1)),
    stopOwnedProcess: async (pid) => { stoppedPids.push(pid); },
    isSafeToKill: async () => true,
    shellPids: new Map(),
  });

  adapter.onLog((line, level) => logs.push({ line, level }));
  adapter.onExit((info) => exits.push(info));

  assert.ok(adapter instanceof LegacyCliAdapter);
  const startPromise = adapter.start();
  child.stdout.write('dsh web: http://127.0.0.1:4124\n');
  const ready = await startPromise;
  assert.equal(ready.baseUrl, 'http://127.0.0.1:4124');
  assert.equal(adapter.pid, 8888);
  assert.equal(logs.length, 1);

  child.exitCode = 1;
  child.emit('exit', 1, null);
  assert.equal(exits.length, 1);
  assert.equal(exits[0].code, 1);

  await Promise.all([adapter.stop(false), adapter.stop(false)]);
  assert.deepEqual(stoppedPids, [8888]);
});

test('LegacyCliAdapter.stop clears cached promise on failure so stop retry succeeds', async () => {
  let stopAttempts = 0;
  const child = new EventEmitter();
  child.pid = 8889;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = () => {};
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();

  const adapter = createHostTransport({
    launch: {
      mode: 'cli',
      command: 'dsh',
      args: ['--no-open'],
      host: '127.0.0.1',
      port: 4125,
    },
    config: { workspace: '/fake/workspace' },
    options: {},
    env: {},
    expectedUrl: 'http://127.0.0.1:4125',
    harnessRootFallback: '',
    pnpmEntry: null,
    internalSecrets: {},
    createDesktopHostProcess: () => { throw new Error('should not create desktop host'); },
    isCurrent: () => true,
    cancelledError: () => new Error('cancelled'),
    spawnHarness: () => child,
    isReachable: async () => true,
    sleep: async () => {},
    stopOwnedProcess: async () => {
      stopAttempts += 1;
      if (stopAttempts === 1) {
        throw Object.assign(new Error('taskkill denied'), { code: 'DSH_STOP_FAILED' });
      }
    },
    isSafeToKill: async () => true,
    shellPids: new Map(),
  });

  const startPromise = adapter.start();
  child.stdout.write('dsh web: http://127.0.0.1:4125\n');
  await startPromise;

  await assert.rejects(() => adapter.stop(false), { code: 'DSH_STOP_FAILED' });
  assert.equal(stopAttempts, 1);

  await adapter.stop(false);
  assert.equal(stopAttempts, 2);

  // Subsequent stop after success remains idempotent.
  await adapter.stop(false);
  assert.equal(stopAttempts, 2);
});
