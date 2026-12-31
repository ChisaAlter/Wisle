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

function createHarnessTestEnv(t, foundationOptions = {}) {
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
    ...foundationOptions,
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
  assert.ok(sentEvents.length >= 2, 'bindCloudV2 initial snapshot + auth:login must be pushed');
  assert.equal(sentEvents[0].payload.trigger, 'ipc:bound');
  const loginPush = sentEvents.find((ev) => ev.payload?.trigger === 'auth:login');
  assert.ok(loginPush && loginPush.channel === STATE_CHANGED_EVENT);
  for (let i = 1; i < sentEvents.length; i += 1) {
    assert.ok(sentEvents[i].payload.stateSeq > sentEvents[i - 1].payload.stateSeq, 'stateSeq must increase strictly monotonically');
  }
  assert.ok(state.stateSeq > sentEvents.at(-1).payload.stateSeq, 'get-state snapshot stateSeq must advance monotonically');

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
    if (++reads < 4) return {
      state: 'waiting', compatible: true, modelCatalogReady: false, reasonCode: 'MODEL_CATALOG_NOT_READY',
    };
    return { state: 'ready', compatible: true, modelCatalogReady: true, defaultModelId: 'test/model' };
  });
  // Default omitting `wake` MUST be strictly passive (1 read, 0 wakes)
  assert.equal((await ready(event, { connectionId })).code, 'MODEL_CATALOG_NOT_READY');
  assert.equal(reads, 1);
  assert.equal((await ready(event, { connectionId, wake: false })).code, 'MODEL_CATALOG_NOT_READY');
  assert.equal(reads, 2);
  const result = await ready(event, { connectionId, wake: true });
  assert.equal(result.ok, true, result.code);
  assert.equal(result.probe.defaultModelId, 'test/model');
  assert.equal(reads, 4);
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
    const activation = handlers.get('shell:cloud-v2-ensure-ready')(event, { connectionId, wake: true });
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

    // State includes 3-axis fields + connectionState on both local and cloud targets.
    // Newly logged-in cloud target stays Probing / runtimeState: 'unknown' until probed.
    const state1 = await getState(validHarnessEvent);
    assert.ok(Array.isArray(state1.targets));
    const localTarget = state1.targets.find((tgt) => tgt.connectionId === 'local');
    assert.equal(localTarget.authState, 'authenticated');
    assert.equal(localTarget.runtimeState, 'online');
    assert.equal(localTarget.linkState, 'online');
    const cloudTarget = state1.targets.find((tgt) => tgt.connectionId === connectionId);
    assert.equal(cloudTarget.authState, 'authenticated');
    assert.equal(cloudTarget.runtimeState, 'unknown');
    assert.equal(cloudTarget.linkState, 'online');
    assert.deepEqual(cloudTarget.accessGates, { known: true, canControl: true, canDispatch: false });
    assert.equal(cloudTarget.available, true);
    assert.equal(cloudTarget.transport, 'desktop-ipc');
    assert.equal(cloudTarget.connectionState, 'Probing');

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
    assert.equal(sleepingTarget.runtimeState, 'sleeping');

    // ensure-ready returning ready transitions to active / canDispatch: true
    t.mock.method(provider, 'probeSpace', async () => ({
      state: 'ready', compatible: true, modelCatalogReady: true, defaultModelId: 'test/model',
    }));
    const ready = await ensureReady(validHarnessEvent, { connectionId, wake: false });
    assert.equal(ready.ok, true);
    const state3 = await getState(validHarnessEvent);
    const activeTarget = state3.targets.find((tgt) => tgt.connectionId === connectionId);
    assert.equal(activeTarget.runtimeState, 'active');
    assert.equal(activeTarget.connectionState, 'Connected');
    assert.equal(activeTarget.accessGates.canDispatch, true);

    // reconnectAll IPC succeeds cleanly
    const rec = await auth(validHarnessEvent, { action: 'reconnectAll' });
    assert.equal(rec.ok, true);
    assert.equal(Array.isArray(rec.connections), true);
  });

  test('Phase 1: did-finish-load replays state snapshot and credits/read-offline/ensure-ready await restore + reactive 401 refresh', async (t) => {
    const { foundation, handlers, sentEvents, harnessWebContents, validHarnessEvent } = createHarnessTestEnv(t);
    const seqBefore = sentEvents.at(-1)?.payload?.stateSeq ?? 0;
    harnessWebContents.emit('did-finish-load');
    const replay = sentEvents.at(-1);
    assert.equal(replay.payload.trigger, 'renderer:did-finish-load');
    assert.ok(replay.payload.stateSeq > seqBefore);

    const conn = foundation.multiOriginStore.upsertConnection({
      kind: 'primary-cloud',
      origin: foundation.primaryOrigin,
      userId: 'user-alice',
      tenantId: 'tenant',
      spaceId: 'space-prod',
      displayName: 'Wisle Cloud',
      tokens: { accessToken: 'stale-at', refreshToken: 'rt-1', expiresAtMs: Date.now() + 60_000 },
    });
    const provider = foundation.providerRegistry.get('wisle-cloud');
    let refreshes = 0;
    t.mock.method(provider, 'refresh', async () => {
      refreshes += 1;
      return {
        accessToken: 'fresh-at',
        refreshToken: 'rt-2',
        expiresAtMs: Date.now() + 300_000,
        user: { id: 'user-alice' },
      };
    });
    let creditCalls = 0;
    t.mock.method(provider, 'getCreditsBalance', async (ctx) => {
      creditCalls += 1;
      if (ctx.accessToken === 'stale-at') throw Object.assign(new Error('Expired'), { status: 401, code: 'UNAUTHORIZED' });
      return { currency: 'milliCredits', totalAvailable: 500, cycleGrantRemaining: 500, prepaidRemaining: 0, heldMilliCredits: 0, overrunReceivable: 0, frozen: false };
    });

    // No explicit login/restore called yet: get-credits awaits restore(connectionId) and retries 401 once
    const creditsRes = await handlers.get('shell:cloud-v2-get-credits')(validHarnessEvent, { connectionId: conn.connectionId });
    assert.equal(creditsRes.ok, true, creditsRes.code);
    assert.equal(creditsRes.balance.totalAvailable, 500);
    assert.equal(refreshes, 1);
    assert.equal(creditCalls, 2);

    // P0 #3: SPACE_ACCESS_DENIED after verified auth sets transport: null & available: false (never desktop-ipc with null caps)
    const deniedConn = foundation.multiOriginStore.upsertConnection({
      kind: 'other-cloud',
      origin: 'https://selfhosted.example.com',
      userId: 'u1',
      tenantId: 'tenant',
      spaceId: 'space-denied',
      displayName: 'Denied Space',
      tokens: { accessToken: 'at-denied', refreshToken: 'rt-denied', expiresAtMs: Date.now() + 60_000 },
    });
    await foundation.accounts.restore(deniedConn.connectionId);
    const targets = await handlers.get('shell:cloud-v2-list-targets')(validHarnessEvent);
    const deniedRow = targets.find((row) => row.connectionId === deniedConn.connectionId);
    assert.equal(deniedRow.authState, 'authenticated');
    assert.equal(deniedRow.generationId, 0);
    assert.equal(deniedRow.available, false);
    assert.equal(deniedRow.transport, null);
    assert.equal(deniedRow.linkState, 'reconnecting');

    // P2 #6: transfer-status on a terminal transfer aligns res.stateSeq with res.snapshot.stateSeq
    t.mock.method(foundation.transferEngine, 'statusForUi', (opId) => ({ opId, state: 'COMPLETED' }));
    const termStatus = await handlers.get('shell:cloud-v2-transfer-status')(validHarnessEvent, { opId: 'op-term-seq' });
    assert.equal(termStatus.ok, true);
    assert.ok(termStatus.snapshot);
    assert.equal(termStatus.stateSeq, termStatus.snapshot.stateSeq);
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


  test('Phase 2: error probe does not clobber negotiated capabilities, data-relay validates intent/headers, and WAL boot replay defers cloud wake', async (t) => {
    const { foundation, handlers, validHarnessEvent: event } = createHarnessTestEnv(t);
    const { connection } = await handlers.get('shell:cloud-v2-auth-action')(event, {
      action: 'login', userId: 'user-alice', spaceId: 'space-prod', accessToken: 'fixture-access',
    });
    const { connectionId, targetKey } = connection;
    const { provider } = foundation.accounts.requireSession(connectionId, 'space-prod');
    const negotiated = { protocolVersion: 2, sessionReadMode: 'readOpen', stagedRead: true, bots: true, executionSwitches: true };
    foundation.setConnectionCapabilities(connectionId, negotiated);

    // 1. Transient error probe MUST NOT overwrite negotiated capabilities with defaults
    t.mock.method(provider, 'probeSpace', async () => {
      throw Object.assign(new Error('bad gateway'), { status: 502 });
    });
    const errRes = await handlers.get('shell:cloud-v2-ensure-ready')(event, { connectionId });
    assert.equal(errRes.ok, false);
    assert.equal(foundation.getConnectionCapabilities(connectionId).executionSwitches, true);
    assert.equal(foundation.getConnectionCapabilities(connectionId).sessionReadMode, 'readOpen');

    // 2. data-relay accepts optional intent + allowlisted safe upload headers, rejects forbidden headers
    const targetKeyHex = targetKey;
    const seen = [];
    const mockClient = {
      targetKey: targetKeyHex,
      generationId: 1,
      fileUpload: {
        fetch: async (_p, init) => {
          seen.push(init.headers);
          return { status: 200, text: async () => '{"ok":true}' };
        },
      },
      streamBotsEvents: ({ intent }) => {
        seen.push({ eventIntent: intent });
        return { [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }), return: async () => ({ done: true, value: undefined }) }) };
      },
    };
    const mockReg = /** @type {any} */ ({ get: (k) => (k === targetKeyHex ? mockClient : null) });
    const relay = createDataRelay();
    await relay.handle(mockReg, {
      action: 'upload', targetKey: targetKeyHex, generationId: 1, requestId: 'up-1',
      path: '/api/session/uploadFileBinary?sessionId=s1', body: new Uint8Array([1, 2]),
      headers: { 'Content-Type': 'image/png', 'X-File-Name': 'a.png' }, intent: 'interactive',
    });
    assert.deepEqual(Object.keys(seen[0]).filter((k) => k.toLowerCase() === 'content-type'), ['content-type']);
    assert.equal(seen[0]['content-type'], 'image/png');
    assert.equal(seen[0]['x-file-name'], 'a.png');
    assert.equal(seen[0]['x-wisle-runtime-wake'], undefined);
    await relay.handle(mockReg, {
      action: 'upload', targetKey: targetKeyHex, generationId: 1, requestId: 'up-2',
      path: '/api/session/uploadFileBinary?sessionId=s1', body: new Uint8Array([3]),
      headers: { 'content-type': 'application/octet-stream' },
    });
    assert.equal(new Headers(seen[1]).get('content-type'), 'application/octet-stream');
    await assert.rejects(() => relay.handle(mockReg, {
      action: 'upload', targetKey: targetKeyHex, generationId: 1, requestId: 'up-bad',
      path: '/api/session/uploadFileBinary?sessionId=s1', body: new Uint8Array([1]),
      headers: { Authorization: 'Bearer spoof' },
    }), { code: 'VALIDATION_ERROR' });
    await relay.handle(mockReg, {
      action: 'events', targetKey: targetKeyHex, generationId: 1, requestId: 'ev-1',
      lastEventId: null, intent: 'passive',
    });
    assert.equal(seen[2].eventIntent, 'passive');
    relay.prune();

    // 3. Zero-wake WAL startup recovery preserves ownership lock without waking cloud
    let wakeCalls = 0;
    t.mock.method(provider, 'ensureRuntimeAwake', async () => { wakeCalls += 1; return { state: 'running' }; });
    const localTarget = {
      targetKey: '0'.repeat(64), connectionId: 'local', kind: 'local', providerId: 'local',
      endpointId: 'local', nodeId: 'local', spaceId: 'local', origin: 'local',
      trustTier: 'T0_LOCAL', computeBilling: 'unmetered-user', modelBilling: 'byok-unmetered', displayName: 'Local',
    };
    const cloudTarget = {
      targetKey, connectionId, kind: 'primary-cloud', providerId: 'wisle-cloud', userId: 'user-alice',
      tenantId: 'tenant', endpointId: 'space-prod', nodeId: 'cloud-node', spaceId: 'space-prod',
      origin: foundation.primaryOrigin, trustTier: 'T1_MANAGED_CLOUD',
      computeBilling: 'metered-official', modelBilling: 'metered-official', displayName: 'Cloud',
    };
    const digest = 'c'.repeat(64);
    foundation.wal.upsertEntry({
      opId: 'op-boot-defer', entityId: 'bot-sleepy', entityKind: 'bot', direction: 'local-to-cloud',
      protocolMode: 'v1', srcTarget: localTarget, dstTarget: cloudTarget, localGen: 1, nextLocalGen: 2,
      serverEpoch: 1, nextServerEpoch: 2, state: 'COMMITTED', rootDigest: digest,
      placementConfirmed: true, activationConfirmed: false, releaseConfirmed: false,
      v1Receipt: {
        opId: 'op-boot-defer', origin: foundation.primaryOrigin, spaceId: 'space-prod',
        terminalState: 'COMMITTED', serverEpoch: 2, rootDigest: digest, receivedAtMs: Date.now(),
        activation: { status: 'activated', botStateStatus: 'pending' },
      },
      createdAtMs: Date.now(), updatedAtMs: Date.now(),
    });
    const rec = await foundation.transferEngine.reconcileOnBoot();
    assert.equal(rec.reconciled, 1);
    assert.equal(rec.outcomes[0].action, 'activation_deferred');
    assert.equal(rec.outcomes[0].nextState, 'CONFIRMING');
    assert.equal(wakeCalls, 0, 'boot replay must NOT call ensureRuntimeAwake');
    assert.ok(foundation.wal.findActiveLockForEntity('bot-sleepy'), 'WAL lock must stay preserved on boot');

    // 4. Per-session SESSION_NOT_READY keeps space/connection Connected (never demotes space to Warming)
    t.mock.method(provider, 'probeSpace', async () => ({
      state: 'ready', compatible: true, modelCatalogReady: true, defaultModelId: 'test/model',
    }));
    t.mock.method(provider, 'getSessionReady', async () => ({
      sessionId: 'sess-warming', spaceId: 'space-prod', ready: false, state: 'waiting',
      reasonCode: 'SESSION_NOT_READY', modelSelection: null, appliedSeq: 0,
    }));
    const sessWait = await handlers.get('shell:cloud-v2-ensure-ready')(event, { connectionId, sessionId: 'sess-warming', wake: true });
    assert.equal(sessWait.ok, false);
    assert.equal(sessWait.code, 'SESSION_NOT_READY');
    const stAfter = await handlers.get('shell:cloud-v2-get-state')(event);
    const cloudAfter = stAfter.targets.find((row) => row.connectionId === connectionId);
    assert.equal(cloudAfter.connectionState, 'Connected');
  });

test('buildStateSnapshot emits real vault-matched selfMachineId and optional localNodeId without fabrication', async (t) => {
  const dir = makeTempDir('cloud-v2-self-machine-');
  const foundation = createCloudV2Foundation({
    userDataDir: path.join(dir, 'user-data'),
    dshHome: path.join(dir, 'dsh-home'),
    safeStorage: null,
    localNodeId: 'node-sqlite-real',
    daemonRpcTransport: async () => ({ ok: true, state: 'ABORTED' }),
  });
  t.after(() => foundation.dispose());
  const provider = foundation.providerRegistry.get('wisle-cloud');
  const partition = { origin: foundation.primaryOrigin, userId: 'user-alice', tenantId: 'tenant' };
  const vaultDeviceId = foundation.vault.getOrCreateDeviceIdentity(partition).deviceId;
  registerTestProvider(foundation, provider, 'user-alice', 'space-prod');
  const registeredProvider = foundation.providerRegistry.get('wisle-cloud');
  t.mock.method(registeredProvider, 'listDevices', async () => [
    { id: 'd-other', deviceId: 'dev-other', spaceId: 'space-prod', ownerUserId: 'user-alice', name: 'Other', alias: null, platform: 'linux', online: true, state: 'active', lastSeenAtMs: null, status: 'online', capabilities: [], machineId: 'mch_other' },
    { id: 'd-self', deviceId: vaultDeviceId, spaceId: 'space-prod', ownerUserId: 'user-alice', name: 'Self', alias: null, platform: 'darwin', online: true, state: 'active', lastSeenAtMs: null, status: 'online', capabilities: [], machineId: 'mch_real_vault' },
  ]);

  const handlers = new Map();
  const mainFrame = { url: 'http://127.0.0.1:43123/index.html' };
  const harnessWebContents = { mainFrame, isDestroyed: () => false, send: () => {}, on: () => {} };
  registerCloudV2Ipc({
    getCloudV2: () => foundation,
    getHarnessWebContents: () => harnessWebContents,
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn), on: () => {} },
    senderOptions: {
      surfaces: { harness: harnessWebContents, harnessOrigin: 'http://127.0.0.1:43123', boot: null, launcher: null },
      isBootUrl: () => false,
      isHarnessUrl: (url, origin) => typeof url === 'string' && typeof origin === 'string' && url.startsWith(origin),
      isLauncherUrl: () => false,
    },
  });
  const event = { sender: harnessWebContents, senderFrame: mainFrame };
  await handlers.get('shell:cloud-v2-auth-action')(event, {
    action: 'login', origin: foundation.primaryOrigin, accessToken: 'tok-alice', spaceId: 'space-prod',
  });
  const snap = await handlers.get('shell:cloud-v2-get-state')(event);
  assert.equal(snap.localNodeId, 'node-sqlite-real');
  assert.equal(snap.selfMachineId, 'mch_real_vault');
  assert.equal(snap.devices.find((d) => d.deviceId === vaultDeviceId)?.current, true);
  assert.equal(snap.devices.find((d) => d.deviceId === 'dev-other')?.current, undefined);
});

test('buildStateSnapshot emits persistent mch_<32hex> selfMachineId before refreshDevices and never clobbers it to null', async (t) => {
  const { foundation, handlers, validHarnessEvent } = createHarnessTestEnv(t);
  const preLogin = await handlers.get('shell:cloud-v2-get-state')(validHarnessEvent);
  assert.match(preLogin.selfMachineId, /^mch_[0-9a-f]{32}$/);
  assert.equal(preLogin.selfMachineId, foundation.selfMachineId);

  const login = await handlers.get('shell:cloud-v2-auth-action')(validHarnessEvent, {
    action: 'login', origin: foundation.primaryOrigin, accessToken: 'tok-alice', spaceId: 'space-prod',
  });
  assert.equal(login.ok, true);
  const provider = foundation.accounts.requireSession(login.connection.connectionId).provider;
  const partition = { origin: foundation.primaryOrigin, userId: 'user-alice', tenantId: 'tenant' };
  const vaultDeviceId = foundation.vault.getOrCreateDeviceIdentity(partition).deviceId;
  t.mock.method(provider, 'listDevices', async () => [
    { id: 'd-self', deviceId: vaultDeviceId, spaceId: 'space-prod', ownerUserId: 'user-alice', name: 'Self', alias: null, platform: 'darwin', online: true, state: 'active', lastSeenAtMs: null, status: 'online', capabilities: [], machineId: null },
  ]);
  const refreshed = await handlers.get('shell:cloud-v2-auth-action')(validHarnessEvent, {
    action: 'refreshDevices', connectionId: login.connection.connectionId,
  });
  assert.equal(refreshed.ok, true);
  const postRefresh = await handlers.get('shell:cloud-v2-get-state')(validHarnessEvent);
  assert.equal(postRefresh.selfMachineId, preLogin.selfMachineId);
});

test('Phase 6B: buildTargetsList exposes honest online peer-device targets, createPeerSession RPC, and fail-closed cross-cloud/peer edge gates', async (t) => {
  const { foundation, handlers, validHarnessEvent } = createHarnessTestEnv(t);
  const auth = handlers.get('shell:cloud-v2-auth-action');
  const login = await auth(validHarnessEvent, {
    action: 'login', origin: foundation.primaryOrigin, accessToken: 'tok-alice', spaceId: 'space-prod',
  });
  const other = await auth(validHarnessEvent, {
    action: 'addOtherCloud', origin: 'https://selfhosted.example.com', userId: 'u1', spaceId: 'space-sh-1', accessToken: 'tok-sh',
  });
  const provider = foundation.accounts.requireSession(login.connection.connectionId).provider;
  const otherProvider = foundation.accounts.requireSession(other.connection.connectionId).provider;
  const peerId = 'dev-peer-online';
  const peerNoCapsId = 'dev-peer-nocaps';
  const peerOfflineId = 'dev-peer-offline';
  t.mock.method(provider, 'listDevices', async () => [
    { id: 'd1', deviceId: peerId, spaceId: 'space-prod', ownerUserId: 'user-alice', name: 'Studio Peer', alias: null, platform: 'darwin', online: true, state: 'active', lastSeenAtMs: null, status: 'online', capabilities: ['session:create', 'cloud-v2:portable-transfer'], machineId: 'mch_' + '1'.repeat(32) },
    { id: 'd2', deviceId: peerNoCapsId, spaceId: 'space-prod', ownerUserId: 'user-alice', name: 'Old Peer', alias: null, platform: 'darwin', online: true, state: 'active', lastSeenAtMs: null, status: 'online', capabilities: [], machineId: 'mch_' + '2'.repeat(32) },
    { id: 'd3', deviceId: peerOfflineId, spaceId: 'space-prod', ownerUserId: 'user-alice', name: 'Offline Peer', alias: null, platform: 'darwin', online: false, state: 'active', lastSeenAtMs: null, status: 'paired_offline', capabilities: ['session:create', 'cloud-v2:portable-transfer'], machineId: 'mch_' + '3'.repeat(32) },
    { id: 'd4', deviceId: 'dev-foreign', spaceId: 'space-prod', ownerUserId: 'user-bob', name: 'Bob Peer', alias: null, platform: 'darwin', online: true, state: 'active', lastSeenAtMs: null, status: 'online', capabilities: ['session:create', 'cloud-v2:portable-transfer'], machineId: 'mch_' + '4'.repeat(32) },
  ]);
  await auth(validHarnessEvent, { action: 'refreshDevices', connectionId: login.connection.connectionId });
  const targets = await handlers.get('shell:cloud-v2-list-targets')(validHarnessEvent);
  const peerTarget = targets.find((row) => row.connectionId === peerId);
  assert.ok(peerTarget);
  assert.equal(peerTarget.kind, 'peer-device');
  assert.equal(peerTarget.transport, 'desktop-ipc');
  assert.equal(peerTarget.capabilities.createSession, true);
  assert.equal(peerTarget.capabilities.protocolVersion, 2);
  assert.equal(peerTarget.capabilities.stagedRead, true);
  assert.equal(peerTarget.capabilities.handoffCert, true);
  const oldPeerTarget = targets.find((row) => row.connectionId === peerNoCapsId);
  assert.equal(oldPeerTarget.capabilities.createSession, false);
  assert.equal(oldPeerTarget.capabilities.handoffCert, false);
  assert.equal(targets.some((row) => row.connectionId === peerOfflineId), false);
  assert.equal(targets.some((row) => row.connectionId === 'dev-foreign'), false);

  // create-peer-session validates strictly and dispatches host.session.create
  const createPeer = handlers.get('shell:cloud-v2-create-peer-session');
  assert.equal((await createPeer(validHarnessEvent, { deviceId: peerId, extra: 1 })).code, 'VALIDATION_ERROR');
  assert.equal((await createPeer(validHarnessEvent, { deviceId: peerNoCapsId })).code, 'CAPABILITY_UNAVAILABLE');
  assert.equal((await createPeer(validHarnessEvent, { deviceId: peerOfflineId })).code, 'DEVICE_OFFLINE');
  const rpcCalls = [];
  t.mock.method(provider, 'dispatchDeviceRpc', async (_ctx, devId, body) => {
    rpcCalls.push({ devId, body });
    return { result: { sessionId: 'sess-remote-1', created: true } };
  });
  const created = await createPeer(validHarnessEvent, { deviceId: peerId, title: 'Hello Peer' });
  assert.equal(created.ok, true, created.code);
  assert.deepEqual(created.result, { sessionId: 'sess-remote-1', created: true });
  assert.equal(rpcCalls[0].devId, peerId);
  assert.equal(rpcCalls[0].body.method, 'host.session.create');

  // cloud -> cloud requires BOTH sides to advertise crossCloudSwitches: true
  const start = handlers.get('shell:cloud-v2-transfer-start');
  const srcKey = login.connection.targetKey;
  t.mock.method(provider, 'negotiateCapabilities', async () => ({ capabilities: { protocolVersion: 2, executionSwitches: true, crossCloudSwitches: true } }));
  t.mock.method(otherProvider, 'negotiateCapabilities', async () => ({ capabilities: { protocolVersion: 2, executionSwitches: true, crossCloudSwitches: false } }));
  const deniedC2C = await start(validHarnessEvent, {
    entityKind: 'session', entityId: computeClientSessionKey(srcKey, 'n1'), sourceNativeSessionId: 'n1',
    srcTarget: { connectionId: login.connection.connectionId },
    dstTarget: { connectionId: other.connection.connectionId },
  });
  assert.equal(deniedC2C.ok, false);
  assert.equal(deniedC2C.code, 'CAPABILITY_UNAVAILABLE');

  // Unsupported peer fails closed on transfer-start
  const deniedPeer = await start(validHarnessEvent, {
    entityKind: 'session', entityId: 'local-1', sourceNativeSessionId: 'local-1',
    srcTarget: { connectionId: 'local' },
    dstTarget: { connectionId: peerNoCapsId },
  });
  assert.equal(deniedPeer.ok, false);
  assert.equal(deniedPeer.code, 'CAPABILITY_UNAVAILABLE');
});

test('startOAuth, reopenOAuth, cancelOAuth, and openAccountCenter IPC lifecycle never leaks state/codeVerifier/tokens', async (t) => {
  const opened = [];
  const { foundation, handlers, sentEvents, validHarnessEvent } = createHarnessTestEnv(t, {
    openExternal: async (url) => { opened.push(url); return true; },
  });
  const primaryProvider = foundation.providerRegistry.get('wisle-cloud');
  t.mock.method(primaryProvider, 'getServerInfo', async () => ({ authMethods: ['pkce'], oauth: { enabled: true } }));

  const auth = handlers.get('shell:cloud-v2-auth-action');
  const started = await auth(validHarnessEvent, { action: 'startOAuth', kind: 'primary-cloud' });
  assert.equal(started.ok, true);
  assert.equal(started.pending, true);
  assert.equal(opened.length, 1);

  const authUrl = new URL(opened[0]);
  const secretState = authUrl.searchParams.get('state');
  const snap = await handlers.get('shell:cloud-v2-get-state')(validHarnessEvent);
  assert.equal(snap.pendingOAuth?.flowId, started.flowId);
  assert.equal(JSON.stringify(snap).includes(secretState), false, 'snapshot must never expose CSRF state');
  assert.equal(JSON.stringify(started).includes(secretState), false, 'startOAuth reply must never expose CSRF state');
  assert.ok(sentEvents.some((ev) => ev.payload?.trigger === 'oauth:changed' && ev.payload?.pendingOAuth?.flowId === started.flowId));

  const reopened = await auth(validHarnessEvent, { action: 'reopenOAuth', flowId: started.flowId });
  assert.equal(reopened.ok, true);
  assert.equal(opened.length, 2);

  const center = await auth(validHarnessEvent, { action: 'openAccountCenter' });
  assert.equal(center.ok, true);
  assert.equal(opened[2], `${foundation.primaryOrigin}/account`);

  const cancelled = await auth(validHarnessEvent, { action: 'cancelOAuth', flowId: started.flowId });
  assert.equal(cancelled.ok, true);
  const afterCancel = await handlers.get('shell:cloud-v2-get-state')(validHarnessEvent);
  assert.equal(afterCancel.pendingOAuth, null);
});

test('readiness probe preserves crossCloudSwitches/peerDeviceSwitches, fails fast on MODEL_CATALOG_EMPTY, and transfer-cancel immediately aborts readiness wait with stage updates', async (t) => {
  const { foundation, handlers, sentEvents, validHarnessEvent: event } = createHarnessTestEnv(t);
  const auth = handlers.get('shell:cloud-v2-auth-action');
  const { connection } = await auth(event, {
    action: 'login', userId: 'user-alice', spaceId: 'space-prod', accessToken: 'fixture-access',
  });
  const { connectionId, targetKey } = connection;
  const { provider } = foundation.accounts.requireSession(connectionId, 'space-prod');

  // 1. Passive probe preserves crossCloudSwitches/peerDeviceSwitches/deviceTunnelRpc (no schema strip!)
  t.mock.method(provider, 'probeSpace', async () => ({
    state: 'waiting',
    runtimeState: 'running',
    compatible: true,
    protocolVersion: 2,
    capabilities: {
      stagedRead: true,
      executionSwitches: true,
      crossCloudSwitches: true,
      peerDeviceSwitches: true,
      deviceTunnelRpc: true,
    },
    modelCatalogReady: false,
    defaultModelId: null,
    modelIds: [],
    reasonCode: 'MODEL_CATALOG_NOT_READY',
  }));
  const passive = await handlers.get('shell:cloud-v2-ensure-ready')(event, { connectionId, wake: false });
  assert.equal(passive.ok, false);
  assert.equal(passive.code, 'MODEL_CATALOG_NOT_READY');
  assert.equal(foundation.getConnectionCapabilities(connectionId)?.crossCloudSwitches, true);
  assert.equal(foundation.getConnectionCapabilities(connectionId)?.peerDeviceSwitches, true);
  assert.equal(foundation.getConnectionCapabilities(connectionId)?.deviceTunnelRpc, true);

  // 2. Interactive ensure-ready fails fast with MODEL_CATALOG_EMPTY when data-plane catalog has 0 models
  const envClient = foundation.envRegistry.get(targetKey);
  t.mock.method(envClient.rpc, 'call', async (_ch, ep) => {
    if (ep === 'models/catalog') {
      return { ok: true, value: { default: { provider: 'qa', model: 'm1' }, routableProviders: [], groups: [], failures: [] } };
    }
    return { ok: false, error: { code: 'UNEXPECTED' } };
  });
  const t0 = Date.now();
  const wakeEmpty = await handlers.get('shell:cloud-v2-ensure-ready')(event, { connectionId, wake: true });
  assert.equal(wakeEmpty.ok, false);
  assert.equal(wakeEmpty.code, 'MODEL_CATALOG_EMPTY');
  assert.ok(Date.now() - t0 < 10_000, 'empty catalog must fail fast instead of hanging 65s');
  const snapAfterEmpty = await handlers.get('shell:cloud-v2-get-state')(event);
  assert.equal(snapAfterEmpty.connections[0].connectionState, 'Probing', 'empty catalog must clear Warming back to Probing');
  assert.equal(snapAfterEmpty.connections[0].runtimeState, 'unknown', 'empty catalog must not leave runtimeState stuck in warming');

  // 2b. Passive ensure-ready on a running empty-catalog sandbox also detects MODEL_CATALOG_EMPTY without leaving Warming
  const passiveEmpty = await handlers.get('shell:cloud-v2-ensure-ready')(event, { connectionId, wake: false });
  assert.equal(passiveEmpty.ok, false);
  assert.equal(passiveEmpty.code, 'MODEL_CATALOG_EMPTY');
  const snapAfterPassiveEmpty = await handlers.get('shell:cloud-v2-get-state')(event);
  assert.equal(snapAfterPassiveEmpty.connections[0].runtimeState, 'unknown');

  // 2c. Transfer failing fast with MODEL_CATALOG_EMPTY clears Warming back to Probing/unknown
  const emptyTransfer = await handlers.get('shell:cloud-v2-transfer-start')(event, {
    opId: 'empty-catalog-reset-warming',
    entityKind: 'session',
    entityId: 'sess-empty-1',
    srcTarget: { connectionId: 'local' },
    dstTarget: { connectionId },
  });
  assert.equal(emptyTransfer.ok, false);
  assert.equal(emptyTransfer.code, 'MODEL_CATALOG_EMPTY');
  const snapAfterTransferEmpty = await handlers.get('shell:cloud-v2-get-state')(event);
  assert.equal(snapAfterTransferEmpty.connections[0].connectionState, 'Probing');
  assert.equal(snapAfterTransferEmpty.connections[0].runtimeState, 'unknown');

  // 3. transfer-start emits readinessReasonCode progress + dstKind/dstDisplayName, and transfer-cancel immediately aborts readiness wait
  sentEvents.length = 0;
  const secondProbeGate = Promise.withResolvers();
  let probeCalls = 0;
  t.mock.method(provider, 'ensureRuntimeAwake', async () => ({ spaceId: 'space-prod', state: 'running' }));
  t.mock.method(provider, 'probeSpace', async (ctx) => {
    probeCalls += 1;
    if (probeCalls === 1) {
      return {
        state: 'waiting', runtimeState: 'stopped', compatible: true, protocolVersion: 2,
        capabilities: { stagedRead: true, executionSwitches: true }, modelCatalogReady: false, reasonCode: 'RUNTIME_NOT_RUNNING',
      };
    }
    secondProbeGate.resolve();
    return await new Promise((_res, rej) => {
      ctx.signal?.addEventListener('abort', () => rej(ctx.signal.reason), { once: true });
    });
  });

  const transferPromise = handlers.get('shell:cloud-v2-transfer-start')(event, {
    opId: 'cancel-during-readiness',
    entityKind: 'session',
    entityId: 'sess-cancel-1',
    srcTarget: { connectionId: 'local' },
    dstTarget: { connectionId },
  });
  await secondProbeGate.promise;

  // Verify live progress event carried readinessReasonCode + dstKind/dstDisplayName
  const progressEvent = sentEvents.find((ev) => ev.payload?.transferEvent?.opId === 'cancel-during-readiness' && ev.payload?.transferEvent?.readinessReasonCode === 'RUNTIME_NOT_RUNNING');
  assert.ok(progressEvent, 'must emit live readinessReasonCode progress during PREFLIGHT');
  assert.equal(progressEvent.payload.transferEvent.dstKind, 'primary-cloud');
  assert.ok(progressEvent.payload.transferEvent.dstDisplayName);

  const cancelRes = handlers.get('shell:cloud-v2-transfer-cancel')(event, { opId: 'cancel-during-readiness' });
  assert.equal(cancelRes.ok, true);
  const transferRes = await transferPromise;
  assert.equal(transferRes.ok, false);
  assert.equal(transferRes.state, 'ROLLED_BACK');
  assert.equal(transferRes.code, 'TRANSFER_CANCELLED');
  assert.equal(foundation.wal.findActiveLockForEntity('sess-cancel-1'), null, 'lock must be released immediately after cancel');

  // 4. SPEC_GAP #4: Non-ready terminal failure (e.g. RUNTIME_STARTING -> failed/RUNTIME_ERROR) MUST exit Warming, never linger!
  let errProbeCount = 0;
  t.mock.method(provider, 'probeSpace', async () => {
    errProbeCount += 1;
    if (errProbeCount === 1) {
      return {
        state: 'waiting', runtimeState: 'starting', compatible: true, protocolVersion: 2,
        capabilities: { stagedRead: true, executionSwitches: true }, modelCatalogReady: false, reasonCode: 'RUNTIME_STARTING',
      };
    }
    return {
      state: 'failed', runtimeState: 'error', compatible: true, protocolVersion: 2,
      capabilities: { stagedRead: true, executionSwitches: true }, modelCatalogReady: false, reasonCode: 'RUNTIME_ERROR',
    };
  });
  const errTransfer = await handlers.get('shell:cloud-v2-transfer-start')(event, {
    opId: 'terminal-runtime-error-exits-warming',
    entityKind: 'session',
    entityId: 'sess-rt-err-1',
    srcTarget: { connectionId: 'local' },
    dstTarget: { connectionId },
  });
  assert.equal(errTransfer.ok, false);
  assert.equal(errTransfer.code, 'RUNTIME_ERROR');
  const snapAfterErr = await handlers.get('shell:cloud-v2-get-state')(event);
  assert.notEqual(snapAfterErr.connections[0].connectionState, 'Warming', 'terminal RUNTIME_ERROR must exit Warming');
  assert.equal(snapAfterErr.connections[0].connectionState, 'Probing');
  assert.equal(snapAfterErr.connections[0].runtimeState, 'unknown');
});

test('setModelVault drives the displayed modelVaultEnabled switch from the local relay preference while keeping space vault state separate', async (t) => {
  const { foundation, handlers, validHarnessEvent } = createHarnessTestEnv(t);
  const auth = handlers.get('shell:cloud-v2-auth-action');
  const getState = handlers.get('shell:cloud-v2-get-state');
  const login = await auth(validHarnessEvent, {
    action: 'login', userId: 'user-alice', spaceId: 'space-prod',
    accessToken: 'tok-relay-switch', refreshToken: 'ref-relay-switch',
  });
  assert.equal(login.ok, true, login.code);
  const session = foundation.accounts.current();
  const input = { action: 'setModelVault', connectionId: session.conn.connectionId, spaceId: 'space-prod' };

  assert.equal((await getState(validHarnessEvent)).modelVaultEnabled, true, 'local model switch defaults ON');
  const spaceEnabledBefore = (await getState(validHarnessEvent)).modelVaultSpaceEnabled;
  assert.deepEqual(await auth(validHarnessEvent, { ...input, enabled: false }), { ok: true });
  assert.equal(foundation.modelRelay.isEnabled(), false);
  const offState = await getState(validHarnessEvent);
  assert.equal(offState.modelVaultEnabled, false, 'switch reflects local relay state OFF');
  assert.equal(offState.modelVaultSpaceEnabled, spaceEnabledBefore, 'single-device toggle never writes space vault flag');

  assert.deepEqual(await auth(validHarnessEvent, { ...input, enabled: true }), { ok: true });
  assert.equal(foundation.modelRelay.isEnabled(), true);
  assert.equal((await getState(validHarnessEvent)).modelVaultEnabled, true, 'switch reflects local relay state ON');
});
