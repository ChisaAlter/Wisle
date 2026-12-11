'use strict';

/**
 * Unit tests for pure host-control, admission-lock, diagnostic formatting,
 * and IPC routing helpers in src/main/wisle-desktop-host-controls.mjs.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');

/** @type {Promise<any> | null} */
let controlsModulePromise = null;
function loadControls() {
  if (!controlsModulePromise) {
    controlsModulePromise = import('./wisle-desktop-host-controls.mjs');
  }
  return controlsModulePromise;
}

function makeValidSecret() {
  return randomBytes(32).toString('base64url');
}

function createMockCtx({
  agents = [],
  jobsByAgent = {},
  waterfallHandler = async () => [],
  omitAgents = false,
  omitJobs = false,
} = {}) {
  const effectCleanups = [];
  /** @type {Array<(req: any, res: any, next: () => Promise<void>) => Promise<void>>} */
  const requestHandlers = [];
  let liveAgents = agents;
  let currentJobs = jobsByAgent;
  return {
    ctx: {
      get(name) {
        if (name === 'agents') return omitAgents ? undefined : { list: () => liveAgents };
        if (name === 'jobs') return omitJobs ? undefined : { list: (id) => currentJobs[id ?? '__global__'] || [] };
        return undefined;
      },
      effect(fn) {
        const cleanup = fn();
        if (typeof cleanup === 'function') effectCleanups.push(cleanup);
      },
      on(event, handler) {
        if (event === 'connection/request') requestHandlers.push(handler);
      },
      waterfall: waterfallHandler,
    },
    setAgents(next) { liveAgents = next; },
    setJobs(next) { currentJobs = next; },
    stopEffects() {
      for (const cleanup of effectCleanups) cleanup();
    },
    async dispatchRequest(next) {
      const res = {
        statusCode: null,
        ended: false,
        writeHead(code) { this.statusCode = code; },
        end() { this.ended = true; },
      };
      for (const handler of requestHandlers) {
        await handler({}, res, next);
      }
      return res;
    },
  };
}

test('isValidDesktopAuthMessage validates canonical 32-byte base64url auth frames', async () => {
  const { isValidDesktopAuthMessage, isPlainObject } = await loadControls();
  const validSecret = makeValidSecret();

  assert.equal(isPlainObject({}), true);
  assert.equal(isPlainObject(null), false);
  assert.equal(isPlainObject([]), false);

  assert.equal(isValidDesktopAuthMessage({ type: 'desktop-auth', secret: validSecret }), true);
  assert.equal(isValidDesktopAuthMessage(null), false);
  assert.equal(isValidDesktopAuthMessage(['desktop-auth', validSecret]), false);
  assert.equal(isValidDesktopAuthMessage({ type: 'other', secret: validSecret }), false);
  assert.equal(isValidDesktopAuthMessage({ type: 'desktop-auth', secret: validSecret, extra: 1 }), false);
  assert.equal(isValidDesktopAuthMessage({ type: 'desktop-auth', secret: 12345 }), false);
  assert.equal(isValidDesktopAuthMessage({ type: 'desktop-auth', secret: validSecret.slice(0, 42) }), false);
  assert.equal(isValidDesktopAuthMessage({ type: 'desktop-auth', secret: `${validSecret}A` }), false);
  assert.equal(isValidDesktopAuthMessage({ type: 'desktop-auth', secret: `${validSecret.slice(0, 42)}+` }), false);
  // Last base64url character 'B' (value 1) carries non-zero trailing bits for 32 bytes,
  // so Buffer round-trip canonicalizes it to 'A' and fails constant-time equality.
  const nonCanonical = `${'A'.repeat(42)}B`;
  assert.equal(isValidDesktopAuthMessage({ type: 'desktop-auth', secret: nonCanonical }), false);
});

test('installMessageRouter supports normal, out-of-order, duplicate, invalid auth, and control routing', async () => {
  const { installMessageRouter } = await loadControls();
  const secret = makeValidSecret();

  // Normal order: desktop-auth then wisle-boot-config
  {
    let readyPayload = null;
    let fatalError = null;
    let stopCalls = 0;
    const sent = [];
    let dispatch = () => {};
    installMessageRouter(
      { stopping: false, controls: { updateTasks: async () => false } },
      async () => { stopCalls += 1; },
      {
        onReadyHandshake: (v) => { readyPayload = v; },
        onFatalHandshake: (e) => { fatalError = e; },
      },
      {
        sendIpc: async (payload) => { sent.push(payload); },
        addMessageListener: (fn) => { dispatch = fn; },
      },
    );

    dispatch({ type: 'desktop-auth', secret });
    assert.equal(readyPayload, null);
    dispatch({ type: 'wisle-boot-config', harnessRoot: '/h', workspace: '/w' });
    assert.deepEqual(readyPayload, {
      authSecret: secret,
      bootConfig: { type: 'wisle-boot-config', harnessRoot: '/h', workspace: '/w' },
    });
    assert.equal(fatalError, null);
    assert.equal(stopCalls, 0);

    // Duplicate wisle-boot-config is ignored
    readyPayload = null;
    dispatch({ type: 'wisle-boot-config', harnessRoot: '/other' });
    assert.equal(readyPayload, null);

    // Duplicate desktop-auth triggers stopFn
    dispatch({ type: 'desktop-auth', secret });
    assert.equal(stopCalls, 1);

    // Control IPC is forwarded
    dispatch({ type: 'update-tasks', requestId: 7, action: 'inspect' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(sent, [{ type: 'update-tasks', requestId: 7, active: false }]);
  }

  // Out-of-order: wisle-boot-config before desktop-auth
  {
    let readyPayload = null;
    let dispatch = () => {};
    installMessageRouter(
      { stopping: false, controls: null },
      async () => {},
      {
        onReadyHandshake: (v) => { readyPayload = v; },
        onFatalHandshake: () => {},
      },
      {
        sendIpc: async () => {},
        addMessageListener: (fn) => { dispatch = fn; },
      },
    );

    dispatch({ type: 'wisle-boot-config', harnessRoot: '/ooo' });
    assert.equal(readyPayload, null);
    dispatch({ type: 'desktop-auth', secret });
    assert.equal(readyPayload?.authSecret, secret);
    assert.equal(readyPayload?.bootConfig?.harnessRoot, '/ooo');
  }

  // Invalid desktop-auth triggers onFatalHandshake
  {
    let fatalError = null;
    let dispatch = () => {};
    installMessageRouter(
      { stopping: false, controls: null },
      async () => {},
      {
        onReadyHandshake: () => {},
        onFatalHandshake: (e) => { fatalError = e; },
      },
      {
        sendIpc: async () => {},
        addMessageListener: (fn) => { dispatch = fn; },
      },
    );

    dispatch({ type: 'desktop-auth', secret: 'too-short' });
    assert.ok(fatalError instanceof Error);
    assert.match(fatalError.message, /Invalid desktop-auth credential/);
  }
});

test('hasActiveDesktopTasks covers missing services, inbox queues, and global/agent jobs', async () => {
  const { hasActiveDesktopTasks } = await loadControls();

  assert.equal(hasActiveDesktopTasks(createMockCtx({ omitAgents: true }).ctx), null);
  assert.equal(hasActiveDesktopTasks(createMockCtx({ omitJobs: true }).ctx), null);

  assert.deepEqual(
    hasActiveDesktopTasks(createMockCtx({
      agents: [{ id: 'a1', status: 'idle', inbox: { nextTurn: [], nextStep: [] } }],
      jobsByAgent: { __global__: [{ status: 'completed' }], a1: [{ status: 'idle' }] },
    }).ctx),
    { active: false, liveAgents: [{ id: 'a1', status: 'idle', inbox: { nextTurn: [], nextStep: [] } }] },
  );

  assert.equal(
    hasActiveDesktopTasks(createMockCtx({
      agents: [{ id: 'a1', status: 'running' }],
    }).ctx)?.active,
    true,
  );

  assert.equal(
    hasActiveDesktopTasks(createMockCtx({
      agents: [{ id: 'a1', status: 'idle', inbox: { nextTurn: ['msg'], nextStep: [] } }],
    }).ctx)?.active,
    true,
  );

  assert.equal(
    hasActiveDesktopTasks(createMockCtx({
      agents: [{ id: 'a1', status: 'idle', inbox: { nextTurn: [], nextStep: ['step'] } }],
    }).ctx)?.active,
    true,
  );

  assert.equal(
    hasActiveDesktopTasks(createMockCtx({
      agents: [{ id: 'a1', status: 'idle' }],
      jobsByAgent: { __global__: [{ status: 'running' }] },
    }).ctx)?.active,
    true,
  );

  assert.equal(
    hasActiveDesktopTasks(createMockCtx({
      agents: [{ id: 'a1', status: 'idle' }],
      jobsByAgent: { a1: [{ status: 'stopping' }] },
    }).ctx)?.active,
    true,
  );
});

test('installHostControls gates requests with HTTP 503, drains in-flight requests, handles lock supersession, and stops cleanly', async () => {
  const { installHostControls } = await loadControls();
  const mock = createMockCtx({
    agents: [{ id: 'a1', status: 'idle', inbox: { nextTurn: [], nextStep: [] } }],
  });
  const controls = installHostControls(mock.ctx);

  // Start an in-flight request before locking
  let releaseInFlight = () => {};
  let enteredNext = false;
  const inFlightPromise = mock.dispatchRequest(async () => {
    enteredNext = true;
    await new Promise((resolve) => { releaseInFlight = resolve; });
  });
  assert.equal(enteredNext, true);

  // Lock waits for the in-flight request to drain
  let lockSettled = false;
  const lockPromise = controls.updateTasks('lock').then((active) => {
    lockSettled = true;
    return active;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(lockSettled, false);

  // While locked, new requests get HTTP 503 without calling next()
  let gatedNextCalled = false;
  const gatedRes = await mock.dispatchRequest(async () => { gatedNextCalled = true; });
  assert.equal(gatedNextCalled, false);
  assert.equal(gatedRes.statusCode, 503);
  assert.equal(gatedRes.ended, true);

  // Complete in-flight request; lock re-checks active state and resolves
  mock.setAgents([{ id: 'a1', status: 'running' }]);
  releaseInFlight();
  await inFlightPromise;
  assert.equal(await lockPromise, true);

  // Unlock lifts 503 gate
  mock.setAgents([{ id: 'a1', status: 'idle' }]);
  assert.equal(await controls.updateTasks('unlock'), false);
  let afterUnlockCalled = false;
  const okRes = await mock.dispatchRequest(async () => { afterUnlockCalled = true; });
  assert.equal(afterUnlockCalled, true);
  assert.equal(okRes.statusCode, null);

  // Lock-generation supersession: unlock while lock is draining causes lock to reject
  let releaseSecond = () => {};
  const secondInFlight = mock.dispatchRequest(async () => {
    await new Promise((resolve) => { releaseSecond = resolve; });
  });
  const supersededLock = controls.updateTasks('lock');
  await controls.updateTasks('unlock');
  releaseSecond();
  await secondInFlight;
  await assert.rejects(() => supersededLock, /admission lock was superseded/);

  // Stop while lock is draining causes lock to reject with Host is stopping
  let releaseThird = () => {};
  const thirdInFlight = mock.dispatchRequest(async () => {
    await new Promise((resolve) => { releaseThird = resolve; });
  });
  const stoppingLock = controls.updateTasks('lock');
  mock.stopEffects();
  releaseThird();
  await thirdInFlight;
  await assert.rejects(() => stoppingLock, /desktop update: Host is stopping/);
  await assert.rejects(() => controls.updateTasks('inspect'), /desktop update: Host is stopping/);
  await assert.rejects(() => controls.quitInspection(), /desktop quit: Host is stopping/);
});

test('installHostControls quitInspection detects scheduled tasks and handles missing services', async () => {
  const { installHostControls } = await loadControls();

  const missingServices = createMockCtx({ omitAgents: true });
  const missingControls = installHostControls(missingServices.ctx);
  assert.equal(await missingControls.updateTasks('inspect'), false);
  assert.deepEqual(await missingControls.quitInspection(), { activeTasks: false, scheduledTasks: false });

  const visitedSessions = [];
  const scheduled = createMockCtx({
    agents: [
      { id: 's1', status: 'idle' },
      { id: 's2', status: 'idle' },
    ],
    waterfallHandler: async (_event, payload) => {
      visitedSessions.push(payload.sessionId);
      return payload.sessionId === 's1' ? [{ kind: 'schedule' }] : [];
    },
  });
  const scheduledControls = installHostControls(scheduled.ctx);
  assert.deepEqual(await scheduledControls.quitInspection(), { activeTasks: false, scheduledTasks: true });
  assert.deepEqual(visitedSessions, ['s1']);

  const unscheduled = createMockCtx({
    agents: [{ id: 's1', status: 'running' }],
    waterfallHandler: async () => [{ kind: 'chat' }],
  });
  assert.deepEqual(
    await installHostControls(unscheduled.ctx).quitInspection(),
    { activeTasks: true, scheduledTasks: false },
  );
});

test('truncateText and formatFatalDiagnostic handle surrogate pairs, cycles, AggregateError, and StartupError', async () => {
  const { truncateText, formatFatalDiagnostic } = await loadControls();

  assert.equal(truncateText('hello', 5, 'test'), 'hello');
  // 'ab' + '😀' (length 2 surrogate pair) => slicing at 3 lands on high surrogate and strips it
  const truncatedEmoji = truncateText('ab😀cd', 3, 'sample');
  assert.equal(truncatedEmoji, 'ab\n… (sample truncated at 3 characters)');
  assert.equal(/[\uD800-\uDBFF]/.test(truncatedEmoji), false);

  class FakeStartupError extends Error {
    constructor(message, { entries, startup, composition }) {
      super(message);
      this.name = 'FakeStartupError';
      this.entries = entries;
      this.startup = startup;
      this.composition = composition;
    }
  }

  // Cyclic cause graph terminates cleanly and visits StartupError inside AggregateError
  const startupErr = new FakeStartupError('boot failed', {
    entries: [
      { plugin: 'p1', detail: 'x'.repeat(3500) },
      { plugin: 'p2', detail: 'y'.repeat(3500) },
      { plugin: 'p3', detail: 'z'.repeat(3500) },
    ],
    startup: { configurationPath: '/tmp/cordis.patch.yml' },
    composition: {
      plugins: [
        { name: 'alpha', source: 'user', active: false },
        { name: 'beta', source: 'builtin', active: true },
        { name: 'gamma', source: 'user', active: true },
      ],
      services: [{ name: 'missing-svc' }],
      omittedPlugins: 2,
      omittedServices: 1,
    },
  });
  const rootErr = new Error('outer failure');
  const aggErr = new AggregateError([startupErr, rootErr], 'combined');
  rootErr.cause = aggErr;
  startupErr.cause = rootErr;

  const diagnostic = formatFatalDiagnostic(rootErr, FakeStartupError);
  assert.match(diagnostic, /Configuration file: \/tmp\/cordis\.patch\.yml/);
  assert.match(diagnostic, /--- startup entries ---/);
  assert.match(diagnostic, /startup entries truncated at 8192 characters/);
  assert.match(diagnostic, /--- startup composition ---/);
  assert.match(diagnostic, /Omitted plugin rows: 2; omitted missing-service observations: 1\./);
  assert.match(diagnostic, /"sourceIndex":0/);
  assert.match(diagnostic, /"sourceIndex":1/);

  // Overall 64 KiB cap
  const hugeErr = new Error('Z'.repeat(70_000));
  const hugeDiag = formatFatalDiagnostic(hugeErr);
  assert.match(hugeDiag, /Host diagnostic truncated at 65536 characters/);
});

test('handleControlIpc dispatches shutdown, control replies, and fail-safe shutdown error replies', async () => {
  const { handleControlIpc } = await loadControls();
  const sent = [];
  let stopCalls = 0;
  const sendIpc = async (payload) => { sent.push(payload); };
  const stopFn = async () => { stopCalls += 1; };

  // Non-object / invalid messages are ignored
  assert.equal(handleControlIpc(null, { stopping: false }, stopFn, sendIpc), undefined);
  assert.equal(handleControlIpc({ type: 123 }, { stopping: false }, stopFn, sendIpc), undefined);
  assert.equal(handleControlIpc({ type: 'update-tasks', requestId: '1', action: 'inspect' }, { stopping: false }, stopFn, sendIpc), undefined);
  assert.equal(handleControlIpc({ type: 'update-tasks', requestId: 1, action: 'invalid' }, { stopping: false }, stopFn, sendIpc), undefined);
  assert.equal(handleControlIpc({ type: 'quit-inspection', requestId: 1.5 }, { stopping: false }, stopFn, sendIpc), undefined);

  // shutdown invokes stopFn
  await handleControlIpc({ type: 'shutdown' }, { stopping: false }, stopFn, sendIpc);
  assert.equal(stopCalls, 1);

  // Fail-safe replies when state.stopping is true
  await handleControlIpc({ type: 'quit-inspection', requestId: 10 }, { stopping: true, controls: null }, stopFn, sendIpc);
  await handleControlIpc({ type: 'update-tasks', requestId: 11, action: 'lock' }, { stopping: true, controls: null }, stopFn, sendIpc);
  assert.deepEqual(sent.splice(0), [
    {
      type: 'quit-inspection',
      requestId: 10,
      activeTasks: true,
      scheduledTasks: false,
      error: 'desktop quit: Host is unavailable',
    },
    {
      type: 'update-tasks',
      requestId: 11,
      active: true,
      error: 'desktop update: Host is unavailable',
    },
  ]);

  // Fail-safe replies when controls throw (Error and non-Error)
  const throwingState = {
    stopping: false,
    controls: {
      quitInspection: async () => { throw new Error('quit boom'); },
      updateTasks: async () => { throw 'raw string failure'; },
    },
  };
  await handleControlIpc({ type: 'quit-inspection', requestId: 12 }, throwingState, stopFn, sendIpc);
  await handleControlIpc({ type: 'update-tasks', requestId: 13, action: 'unlock' }, throwingState, stopFn, sendIpc);
  assert.deepEqual(sent.splice(0), [
    {
      type: 'quit-inspection',
      requestId: 12,
      activeTasks: true,
      scheduledTasks: false,
      error: 'quit boom',
    },
    {
      type: 'update-tasks',
      requestId: 13,
      active: true,
      error: 'raw string failure',
    },
  ]);

  // Success replies
  const healthyState = {
    stopping: false,
    controls: {
      quitInspection: async () => ({ activeTasks: false, scheduledTasks: true }),
      updateTasks: async (action) => action === 'lock',
    },
  };
  await handleControlIpc({ type: 'quit-inspection', requestId: 14 }, healthyState, stopFn, sendIpc);
  await handleControlIpc({ type: 'update-tasks', requestId: 15, action: 'lock' }, healthyState, stopFn, sendIpc);
  assert.deepEqual(sent.splice(0), [
    { type: 'quit-inspection', requestId: 14, activeTasks: false, scheduledTasks: true },
    { type: 'update-tasks', requestId: 15, active: true },
  ]);
});
