'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { computeClientSessionKey } = require('../../../shared/env-contract/target-ref');
const { createCloudV2Foundation } = require('../index');
const { STATE_CHANGED_EVENT, registerCloudV2Ipc } = require('./cloud-v2-ipc');
const { createDataRelay } = require('./data-relay');

/** @type {string[]} */
const tempDirs = [];
test.after(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(/** @type {string} */ (tempDirs.pop()), { recursive: true, force: true });
  }
});

function makeTempDir(prefix = 'wisle-ipc-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// Use the real account sessions, gateway and transfer engine. Only the two
// remote providers and the daemon transport are local fixtures.
function registerTestProvider(foundation, provider, userId, spaceId) {
  const capabilities = { protocolVersion: 1, executionSwitches: true, stagedRead: true };
  foundation.providerRegistry.register({
    ...provider,
    getAuthStatus: async () => ({ userId }),
    listSpaces: async () => ({ spaces: [{ id: spaceId, tenantId: 'tenant' }] }),
    listDevices: async () => [],
    negotiateCapabilities: async () => ({ capabilities }),
    issueDataPlaneToken: async (ctx, id, { audience, endpoint }) => ({
      aud: audience, scope: endpoint, spaceId: id, tenantId: ctx.tenantId,
      expiresAtMs: Date.now() + 60_000, token: 'test-data-grant',
    }),
    probeSpace: async () => ({
      state: 'ready', compatible: true, modelCatalogReady: true, modelIds: ['test/model'], capabilities,
    }),
    createSwitch: async () => assert.fail('Cannot allocate a switch before consent'),
  });
}

function createHarnessTestEnv(t) {
  const dir = makeTempDir('cloud-v2-ipc-');
  const foundation = createCloudV2Foundation({
    userDataDir: path.join(dir, 'user-data'),
    dshHome: path.join(dir, 'dsh-home'),
    safeStorage: null,
    daemonRpcTransport: async (method, params) => {
      if (method === 'retireLease') return { ok: true, state: 'ABORTED' };
      assert.equal(method, 'freezeEntity');
      const event = { seq: 0, time: 1, type: 'model/selection', data: { provider: 'test', model: 'model' } };
      const session = { sessionId: params.entityId, throughSeq: 0, jsonl: JSON.stringify(event) };
      return { ok: true, localGen: 0, snapshot: { session } };
    },
  });
  t.after(() => foundation.dispose());
  registerTestProvider(foundation, foundation.providerRegistry.get('wisle-cloud'), 'user-alice', 'space-prod');
  const other = foundation.registerOtherCloudProvider({ origin: 'https://selfhosted.example.com' });
  registerTestProvider(foundation, other, 'u1', 'space-sh-1');

  /** @type {Map<string, (event: unknown, ...args: unknown[]) => unknown>} */
  const handlers = new Map();
  /** @type {Array<{ channel: string, payload: unknown }>} */
  const sentEvents = [];

  const mainFrame = { url: 'http://127.0.0.1:43123/index.html' };
  const subFrame = { url: 'http://127.0.0.1:43123/frame.html' };
  /** @type {Map<string, Set<(...args: any[]) => void>>} */
  const wcListeners = new Map();
  const harnessWebContents = {
    mainFrame,
    isDestroyed: () => false,
    send: (channel, payload) => sentEvents.push({ channel, payload }),
    on: (ev, fn) => {
      if (!wcListeners.has(ev)) wcListeners.set(ev, new Set());
      wcListeners.get(ev).add(fn);
    },
    emit: (ev, ...args) => {
      for (const fn of wcListeners.get(ev) || []) fn(...args);
    },
  };
  const bootWebContents = {
    mainFrame: { url: 'file:///app/boot.html' },
    isDestroyed: () => false,
  };

  registerCloudV2Ipc({
    getCloudV2: () => foundation,
    getHarnessWebContents: () => harnessWebContents,
    ipcMain: {
      handle: (channel, fn) => handlers.set(channel, fn),
      on: () => {},
    },
    senderOptions: {
      surfaces: {
        harness: harnessWebContents,
        harnessOrigin: 'http://127.0.0.1:43123',
        boot: bootWebContents,
        launcher: null,
      },
      isBootUrl: (url) => typeof url === 'string' && url.startsWith('file://'),
      isHarnessUrl: (url, origin) => typeof url === 'string' && typeof origin === 'string' && url.startsWith(origin),
      isLauncherUrl: () => false,
    },
  });

  const validHarnessEvent = { sender: harnessWebContents, senderFrame: mainFrame };
  const subframeEvent = { sender: harnessWebContents, senderFrame: subFrame };
  const bootEvent = { sender: bootWebContents, senderFrame: bootWebContents.mainFrame };
  const foreignOriginEvent = {
    sender: harnessWebContents,
    senderFrame: { url: 'https://evil.example.com/' },
  };

  return {
    foundation,
    handlers,
    sentEvents,
    harnessWebContents,
    validHarnessEvent,
    subframeEvent,
    bootEvent,
    foreignOriginEvent,
  };
}

test('cloud-v2-ipc rejects unauthorized frames, subframes, and non-harness roles via ipc-authorization', async (t) => {
  const { handlers, subframeEvent, bootEvent, foreignOriginEvent } = createHarnessTestEnv(t);
  const getState = handlers.get('shell:cloud-v2-get-state');
  const transferStart = handlers.get('shell:cloud-v2-transfer-start');
  assert.ok(getState && transferStart);

  for (const badEvent of [subframeEvent, bootEvent, foreignOriginEvent]) {
    await assert.rejects(() => getState(badEvent), { code: 'ERR_DSH_IPC_SENDER' });
    await assert.rejects(() => Promise.resolve(transferStart(badEvent, {})), { code: 'ERR_DSH_IPC_SENDER' });
  }
});

test('cloud-v2-ipc enforces strict zod schema validation on auth, credits, transfer-start, transfer-respond, and transfer-recover', async (t) => {
  const { handlers, validHarnessEvent } = createHarnessTestEnv(t);

  const authAction = handlers.get('shell:cloud-v2-auth-action');
  const badAuth = await authAction(validHarnessEvent, { action: 'unknownAction', extra: 1 });
  assert.equal(badAuth.ok, false);
  assert.equal(badAuth.code, 'VALIDATION_ERROR');

  const transferStart = handlers.get('shell:cloud-v2-transfer-start');
  const badStart = await transferStart(validHarnessEvent, {
    entityId: '',
    entityKind: 'invalid',
    trustTier: 'T0_LOCAL', // renderer must never inject unknown/spoofed fields
  });
  assert.equal(badStart.ok, false);
  assert.equal(badStart.code, 'VALIDATION_ERROR');

  const transferRespond = handlers.get('shell:cloud-v2-transfer-respond');
  const badRespond = transferRespond(validHarnessEvent, {
    opId: 'op-1',
    stage: 'ui_hydrated',
    nonce: 'not-hex-nonce',
  });
  assert.equal(badRespond.ok, false);
  assert.equal(badRespond.code, 'VALIDATION_ERROR');

  // Valid format nonce but unknown/stale opId -> INVALID_TRANSFER_NONCE
  const staleRespond = transferRespond(validHarnessEvent, {
    opId: 'op-missing',
    stage: 'ui_hydrated',
    nonce: 'a'.repeat(64),
    hydrated: true,
  });
  assert.equal(staleRespond.ok, false);
  assert.equal(staleRespond.code, 'INVALID_TRANSFER_NONCE');

  const transferRecover = handlers.get('shell:cloud-v2-transfer-recover');
  const badRecover = await transferRecover(validHarnessEvent, { opId: 'op-1', action: 'dropDatabase' });
  assert.equal(badRecover.ok, false);
  assert.equal(badRecover.code, 'VALIDATION_ERROR');
});

test('protocol 2 without execution switches stops both directions before freezing a project', async (t) => {
  const { foundation, handlers, validHarnessEvent } = createHarnessTestEnv(t);
  const login = await handlers.get('shell:cloud-v2-auth-action')(validHarnessEvent, {
    action: 'login', userId: 'user-alice', spaceId: 'space-prod', accessToken: 'fixture-access',
  });
  assert.equal(login.ok, true, login.code);
  const { connectionId, targetKey } = login.connection;
  const { provider } = foundation.accounts.requireSession(connectionId, 'space-prod');
  // Even a previously capable server can change between login and a switch.
  foundation.setConnectionCapabilities(connectionId, { protocolVersion: 2, stagedRead: true, executionSwitches: true });
  const negotiate = t.mock.method(provider, 'negotiateCapabilities', async () => ({
    capabilities: { protocolVersion: 2, stagedRead: true, coldExport: true },
  }));
  const start = t.mock.method(foundation.transferEngine, 'startTransfer', () => assert.fail('unexpected transfer'));
  const local = { connectionId: 'local' };
  const cloud = { connectionId };
  const request = handlers.get('shell:cloud-v2-transfer-start');
  for (const [srcTarget, dstTarget, entityId] of [
    [local, cloud, 'native'],
    [cloud, local, computeClientSessionKey(targetKey, 'native')],
  ]) {
    const result = await request(validHarnessEvent, {
      entityKind: 'session', entityId, sourceNativeSessionId: 'native', srcTarget, dstTarget,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'CAPABILITY_UNAVAILABLE');
  }
  assert.equal(negotiate.mock.callCount(), 2);
  assert.equal(start.mock.callCount(), 0);
  assert.deepEqual(foundation.wal.listEntries(), []);
});

test('cloud-v2-ipc never leaks raw tokens or private keys in get-state, list-targets, or state-changed broadcasts', async (t) => {
  const { handlers, sentEvents, validHarnessEvent } = createHarnessTestEnv(t);
  const secretAccessToken = 'wisle_super_secret_access_token_987654321';
  const secretRefreshToken = 'wisle_super_secret_refresh_token_123456789';

  const authAction = handlers.get('shell:cloud-v2-auth-action');
  const loginRes = await authAction(validHarnessEvent, {
    action: 'login',
    userId: 'user-alice',
    spaceId: 'space-prod',
    displayName: 'Wisle Cloud',
    accessToken: secretAccessToken,
    refreshToken: secretRefreshToken,
  });
  assert.equal(loginRes.ok, true, loginRes.code);

  const getState = handlers.get('shell:cloud-v2-get-state');
  const listTargets = handlers.get('shell:cloud-v2-list-targets');
  const state = await getState(validHarnessEvent);
  const targets = await listTargets(validHarnessEvent);

  const serialized = JSON.stringify({ loginRes, state, targets, sentEvents });
  assert.equal(serialized.includes(secretAccessToken), false, 'accessToken MUST NEVER leak to renderer');
  assert.equal(serialized.includes(secretRefreshToken), false, 'refreshToken MUST NEVER leak to renderer');
  assert.equal(serialized.includes('test-data-grant'), false, 'data-plane grants MUST NEVER leak to renderer');
  assert.equal(targets.length, 2);
  assert.equal(targets[1].available, true);
  assert.equal(serialized.includes('PRIVATE KEY'), false, 'private key material MUST NEVER leak to renderer');
  assert.equal(state.connections.length, 1);
  assert.equal(state.connections[0].userId, 'user-alice');
  assert.equal(sentEvents.length, 1);
  assert.equal(sentEvents[0].channel, STATE_CHANGED_EVENT);
  assert.equal(sentEvents[0].payload.stateSeq, 1);

});

test('P0-5 & P1-6: live IPC pushes pendingPrompt/nonce, wires render-process-gone disconnect, rejects non-primary login origin, and derives computeBilling/capabilities in main', async (t) => {
  const { handlers, sentEvents, harnessWebContents, validHarnessEvent } = createHarnessTestEnv(t);
  const authAction = handlers.get('shell:cloud-v2-auth-action');
  const transferStart = handlers.get('shell:cloud-v2-transfer-start');
  const transferRespond = handlers.get('shell:cloud-v2-transfer-respond');

  // 1. P1-6: login with non-primary origin MUST be rejected (PRIMARY_ORIGIN_MISMATCH)
  const badLogin = await authAction(validHarnessEvent, {
    action: 'login',
    origin: 'https://evil-cloud.example.com',
    userId: 'u1',
    accessToken: 'tok-evil',
  });
  assert.equal(badLogin.ok, false);
  assert.equal(badLogin.code, 'PRIMARY_ORIGIN_MISMATCH');

  // 2. Register a T2 other-cloud connection legitimately
  const added = await authAction(validHarnessEvent, {
    action: 'addOtherCloud',
    origin: 'https://selfhosted.example.com',
    userId: 'u1',
    spaceId: 'space-sh-1',
    accessToken: 'tok-sh-secret',
  });
  assert.equal(added.ok, true, added.code);
  const otherConnId = added.connection.connectionId;

  // 3. P1-6: transfer-start MUST reject spoofed trustTier / computeBilling / capabilities via .strict()!
  const spoofed = await transferStart(validHarnessEvent, {
    entityId: 'sess-spoof',
    entityKind: 'session',
    srcTarget: { connectionId: 'local' },
    dstTarget: {
      connectionId: otherConnId,
      trustTier: 'T0_LOCAL',
      computeBilling: 'unmetered-user',
      capabilities: { stagedRead: true, handoffCert: true },
    },
  });
  assert.equal(spoofed.ok, false);
  assert.equal(spoofed.code, 'VALIDATION_ERROR');

  // 4. P0-5: Live IPC transfer-start against T2 other-cloud MUST push pendingPrompt + nonce on shell:cloud-v2-state-changed!
  sentEvents.length = 0;
  const startPromise = transferStart(validHarnessEvent, {
    opId: 'op-live-ipc-t2',
    entityId: 'sess-live-t2',
    entityKind: 'session',
    srcTarget: { connectionId: 'local' },
    dstTarget: { connectionId: otherConnId },
  });

  // Wait a microtask for live state-changed push containing trust_consent nonce
  await new Promise((r) => setImmediate(r));
  const promptPush = sentEvents.find((e) => e.channel === STATE_CHANGED_EVENT && e.payload?.pendingPrompt?.stage === 'trust_consent');
  assert.ok(promptPush, 'live IPC MUST push trust_consent pendingPrompt with nonce to renderer');
  const pushedNonce = promptPush.payload.pendingPrompt.nonce;
  assert.match(pushedNonce, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(promptPush).includes('tok-sh-secret'), false, 'pushed prompt must NEVER leak tokens');

  // Respond with the live pushed nonce (decline consent -> clean pre-commit rollback)
  const resp = transferRespond(validHarnessEvent, {
    opId: 'op-live-ipc-t2',
    stage: 'trust_consent',
    nonce: pushedNonce,
    approved: false,
  });
  assert.equal(resp.ok, true);
  const finished = await startPromise;
  assert.equal(finished.ok, false);
  assert.equal(finished.code, 'TRUST_CONSENT_DENIED');

  // 5. P0-5: render-process-gone event on harnessWebContents MUST trigger notifyRendererDisconnected!
  const startPromise2 = transferStart(validHarnessEvent, {
    opId: 'op-live-ipc-crash',
    entityId: 'sess-live-crash',
    entityKind: 'session',
    srcTarget: { connectionId: 'local' },
    dstTarget: { connectionId: otherConnId },
  });
  await new Promise((r) => setImmediate(r));
  harnessWebContents.emit('render-process-gone');
  const crashedRes = await startPromise2;
  assert.equal(crashedRes.ok, false);
  assert.equal(crashedRes.code, 'RENDERER_DISCONNECTED_PRE_COMMIT');

});

test('a switch can be cancelled before capability negotiation completes and the released slot can be reused immediately', async t => {
  const { foundation, handlers, validHarnessEvent: event, harnessWebContents } = createHarnessTestEnv(t);
  const { connection } = await handlers.get('shell:cloud-v2-auth-action')(event, {
    action: 'login', userId: 'user-alice', spaceId: 'space-prod', accessToken: 'fixture-access',
  });
  const { provider } = foundation.accounts.requireSession(connection.connectionId, 'space-prod');
  const probe = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const signals = [];
  t.mock.method(provider, 'negotiateCapabilities', async ctx => {
    signals.push(ctx.signal);
    entered.resolve();
    return probe.promise; // Deliberately ignore cancellation in the transport.
  });
  const start = handlers.get('shell:cloud-v2-transfer-start');
  const cancel = handlers.get('shell:cloud-v2-transfer-cancel');
  const lookup = handlers.get('shell:cloud-v2-transfer-status');
  const req = { opId: 'preflight-A', entityKind: 'session', entityId: 'draft',
    srcTarget: { connectionId: 'local' }, dstTarget: { connectionId: connection.connectionId } };
  const first = start(event, req);
  await entered.promise;
  try {
    assert.equal(foundation.getActiveTransferCount(), 1);
    assert.equal(foundation.transferEngine.getTransfer(req.opId), null);
    const status = await lookup(event, { opId: req.opId });
    assert.equal(status.transfer.state, 'PREPARING');
    assert.equal(status.transfer.canCancel, true);
    const duplicate = await start(event, { ...req, opId: 'preflight-duplicate' });
    assert.equal(duplicate.code, 'ENTITY_TRANSFER_IN_PROGRESS');
    assert.equal(signals.length, 1);
    assert.equal((await cancel(event, { opId: req.opId })).state, 'ABORTED');
    assert.equal(signals[0].aborted, true);
    assert.equal((await first).code, 'TRANSFER_CANCELLED');
    assert.equal(foundation.getActiveTransferCount(), 0);
    assert.equal((await lookup(event, { opId: req.opId })).transfer, null);
    const retry = start(event, { ...req, opId: 'preflight-B' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(signals.length, 2);
    harnessWebContents.emit('did-start-loading');
    assert.equal((await retry).code, 'RENDERER_DISCONNECTED_PRE_COMMIT');
    assert.equal(signals[1].aborted, true);
    assert.equal(foundation.getActiveTransferCount(), 0);
  } finally {
    probe.resolve({ capabilities: { protocolVersion: 1, executionSwitches: true } });
    await first;
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(foundation.transferEngine.listTransfersForUi(), []);
});

test('credit changes stay observable in IPC snapshots when redemption events or replies are lost', async (t) => {
  const { foundation, handlers, sentEvents, validHarnessEvent } = createHarnessTestEnv(t);
  const auth = handlers.get('shell:cloud-v2-auth-action');
  const read = () => handlers.get('shell:cloud-v2-get-state')(validHarnessEvent);
  const login = await auth(validHarnessEvent, {
    action: 'login', userId: 'user-alice', spaceId: 'space-prod', accessToken: 'test-access',
  });
  assert.ok(login.ok, login.code);
  const provider = foundation.accounts.current().provider;
  const redeem = t.mock.method(provider, 'redeemCreditCode', async () => ({ addedMilliCredits: 500 }));
  const input = { action: 'redeemCredits', connectionId: login.connection.connectionId, code: 'test' };
  const previous = await read();
  const ok = await auth(validHarnessEvent, input);
  assert.equal(ok.ok, true);
  const fresh = await read();
  assert.equal(fresh.creditRevision, previous.creditRevision + 1);
  assert.equal(sentEvents.at(-1).payload.creditRevision, fresh.creditRevision);
  redeem.mock.mockImplementation(async () => { throw new Error('Missing response'); });
  const unknown = await auth(validHarnessEvent, input);
  assert.equal(unknown.ok, false);
  const reconciled = await read();
  assert.equal(reconciled.creditRevision, fresh.creditRevision + 1);
  assert.equal(sentEvents.at(-1).payload.creditRevision, reconciled.creditRevision);
  assert.equal(redeem.mock.callCount(), 2, 'never replay a redemption to confirm the balance');
});

test('active readiness waits for the catalog while passive reads never wake or poll', async t => {
  const { foundation, handlers, validHarnessEvent: event } = createHarnessTestEnv(t);
  const { connection } = await handlers.get('shell:cloud-v2-auth-action')(event, {
    action: 'login', userId: 'user-alice', spaceId: 'space-prod', accessToken: 'fixture-access',
  });
  const { connectionId } = connection;
  const { provider } = foundation.accounts.requireSession(connectionId, 'space-prod');
  const ready = handlers.get('shell:cloud-v2-ensure-ready');
  const wake = t.mock.method(provider, 'ensureRuntimeAwake', async () => ({ state: 'running' }));
  let reads = 0;
  t.mock.method(provider, 'probeSpace', async () => {
    if (++reads < 3) return {
      state: 'waiting', compatible: true, modelCatalogReady: false, reasonCode: 'MODEL_CATALOG_NOT_READY',
    };
    return { state: 'ready', compatible: true, modelCatalogReady: true, defaultModelId: 'test/model' };
  });
  assert.equal((await ready(event, { connectionId, wake: false })).code, 'MODEL_CATALOG_NOT_READY');
  assert.equal(reads, 1);
  const result = await ready(event, { connectionId });
  assert.equal(result.ok, true, result.code);
  assert.equal(result.probe.defaultModelId, 'test/model');
  assert.equal(reads, 3);
  assert.equal(wake.mock.callCount(), 0);
});

test('account removal cuts off both activation and a scoped transfer before a late probe can wake the old space',
  { timeout: 10_000 }, async t => {
    const { foundation, handlers, validHarnessEvent: event } = createHarnessTestEnv(t);
    const auth = handlers.get('shell:cloud-v2-auth-action');
    const { connection: { connectionId } } = await auth(event, {
      action: 'login', userId: 'user-alice', spaceId: 'space-prod', accessToken: 'fixture-access',
    });
    const { provider } = foundation.accounts.requireSession(connectionId, 'space-prod');
    t.mock.method(provider, 'logout', async () => ({ ok: true }));
    const wake = t.mock.method(provider, 'ensureRuntimeAwake', async () => ({ state: 'running' }));
    const entered = Promise.withResolvers();
    const first = Promise.withResolvers();
    const signals = [];
    t.mock.method(provider, 'probeSpace', async ctx => {
      signals.push(ctx.signal);
      if (signals.length === 2) entered.resolve();
      return first.promise;
    });
    const transfer = handlers.get('shell:cloud-v2-transfer-start')(event, {
      opId: 'during-probe', entityKind: 'session', entityId: 'draft',
      srcTarget: { connectionId: 'local' }, dstTarget: { connectionId },
    });
    const activation = handlers.get('shell:cloud-v2-ensure-ready')(event, { connectionId });
    try {
      await entered.promise;
      const logout = await auth(event, { action: 'logout', connectionId });
      assert.equal(logout.ok, true, logout.code);
      assert.deepEqual(signals.map(signal => signal?.aborted), [true, true]);
      assert.equal((await transfer).code, 'CONNECTION_CHANGED');
      assert.equal((await activation).code, 'CONNECTION_CHANGED');
    } finally {
      first.resolve({ state: 'waiting', reasonCode: 'RUNTIME_NOT_RUNNING', compatible: true, modelCatalogReady: false });
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(signals.length, 2);
    assert.equal(wake.mock.callCount(), 0);
  });

  test('reconnectAll IPC action and ensure-ready readiness states propagate connectionState cleanly', async (t) => {
    const { foundation, handlers, validHarnessEvent } = createHarnessTestEnv(t);
    const auth = handlers.get('shell:cloud-v2-auth-action');
    const getState = handlers.get('shell:cloud-v2-get-state');
    const ensureReady = handlers.get('shell:cloud-v2-ensure-ready');

    const login = await auth(validHarnessEvent, {
      action: 'login',
      userId: 'user-alice',
      spaceId: 'space-prod',
      accessToken: 'tok-ipc',
      refreshToken: 'ref-ipc',
      expiresAtMs: Date.now() + 60_000,
    });
    assert.equal(login.ok, true, login.error || login.code);
    const connectionId = login.connection.connectionId;

    // State includes connectionState on both local and cloud targets
    const state1 = await getState(validHarnessEvent);
    assert.ok(Array.isArray(state1.targets));
    const cloudTarget = state1.targets.find((tgt) => tgt.connectionId === connectionId);
    assert.equal(cloudTarget.connectionState, 'Connected');

    // ensure-ready returning RUNTIME_NOT_RUNNING reports Sleeping without throwing
    const { provider } = foundation.accounts.requireSession(connectionId, 'space-prod');
    t.mock.method(provider, 'probeSpace', async () => ({
      state: 'waiting', compatible: true, modelCatalogReady: false, reasonCode: 'RUNTIME_NOT_RUNNING',
    }));
    const sleeping = await ensureReady(validHarnessEvent, { connectionId, wake: false });
    assert.equal(sleeping.ok, false);
    assert.equal(sleeping.code, 'RUNTIME_NOT_RUNNING');
    const state2 = await getState(validHarnessEvent);
    const sleepingTarget = state2.targets.find((tgt) => tgt.connectionId === connectionId);
    assert.equal(sleepingTarget.connectionState, 'Sleeping');

    // reconnectAll IPC succeeds cleanly
    const rec = await auth(validHarnessEvent, { action: 'reconnectAll' });
    assert.equal(rec.ok, true);
    assert.equal(Array.isArray(rec.connections), true);
  });

  test('P0 #3: data-relay keeps open-ended open/events streams alive across quiet periods while idleTimeoutMs still reaps dead consumers', async () => {
    const relay = createDataRelay({ idleTimeoutMs: 40, stallTimeoutMs: 15 });
    const targetKey = 'a'.repeat(64);
    let openAborted = false;
    let eventsAborted = false;
    let deadConsumerAborted = false;
    const mockClient = {
      targetKey,
      generationId: 1,
      rpc: {
        open: (_base, endpoint, _payload, signal) => {
          signal.addEventListener('abort', () => {
            if (endpoint === 'api/dead') deadConsumerAborted = true;
            else openAborted = true;
          });
          let count = 0;
          return {
            [Symbol.asyncIterator]() {
              return {
                next: () => new Promise((resolve) => {
                  setTimeout(() => {
                    count += 1;
                    resolve(count === 1 ? { done: false, value: { ok: endpoint } } : { done: true, value: undefined });
                  }, 30);
                }),
                return: async () => ({ done: true, value: undefined }),
              };
            },
          };
        },
      },
      streamBotsEvents: ({ signal }) => {
        signal.addEventListener('abort', () => { eventsAborted = true; });
        let count = 0;
        return {
          [Symbol.asyncIterator]() {
            return {
              next: () => new Promise((resolve) => {
                setTimeout(() => {
                  count += 1;
                  resolve(count === 1 ? { done: false, value: { type: 'bot/ping' } } : { done: true, value: undefined });
                }, 30);
              }),
              return: async () => ({ done: true, value: undefined }),
            };
          },
        };
      },
    };
    const mockRegistry = /** @type {any} */ ({ get: (key) => (key === targetKey ? mockClient : null) });

    // 1. Open-ended `action: 'open'` stream survives quiet period (> stallTimeoutMs=15ms)
    await relay.handle(mockRegistry, {
      action: 'open', targetKey, generationId: 1, requestId: 'req-open-quiet',
      endpoint: 'api/watch', payload: {}, duplex: false,
    });
    const openItem = await relay.handle(mockRegistry, {
      action: 'next', targetKey, generationId: 1, requestId: 'req-open-quiet',
    });
    assert.deepEqual(openItem, { done: false, value: { ok: 'api/watch' } });
    assert.equal(openAborted, false);
    await relay.handle(mockRegistry, { action: 'cancel', targetKey, generationId: 1, requestId: 'req-open-quiet' });

    // 2. Open-ended `action: 'events'` SSE stream survives quiet period (> stallTimeoutMs=15ms)
    await relay.handle(mockRegistry, {
      action: 'events', targetKey, generationId: 1, requestId: 'req-events-quiet', lastEventId: null,
    });
    const evItem = await relay.handle(mockRegistry, {
      action: 'next', targetKey, generationId: 1, requestId: 'req-events-quiet',
    });
    assert.deepEqual(evItem, { done: false, value: { type: 'bot/ping' } });
    assert.equal(eventsAborted, false);
    await relay.handle(mockRegistry, { action: 'cancel', targetKey, generationId: 1, requestId: 'req-events-quiet' });

    // 3. Dead renderer consumer (never calls `next`) is still reaped by idleTimeoutMs
    await relay.handle(mockRegistry, {
      action: 'open', targetKey, generationId: 1, requestId: 'req-dead-consumer',
      endpoint: 'api/dead', payload: {}, duplex: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 65));
    assert.equal(deadConsumerAborted, true, 'idleTimeoutMs must still reap abandoned renderer streams');
    relay.prune();
  });
