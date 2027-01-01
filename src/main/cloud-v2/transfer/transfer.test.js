'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');

const {
  TARGET_KINDS,
  COMPUTE_BILLING,
  MODEL_BILLING,
} = require('../../../shared/env-contract/target-ref');
const {
  createPlacementTokenVerifier,
  parseOneShotHandshakeFrame,
  createDaemonPlacementBridge,
} = require('../daemon-placement-bridge');
const { WAL_STATES, createWalJournal } = require('./wal-journal');
const {
  materializeWorktree,
  rollbackWorktree,
} = require('./worktree-landing');
const {
  MAX_STREAM_CHUNK_BYTES,
  packBundleV2,
  unpackBundleV2,
} = require('./bundle-stream');
const { packSession } = require('./portable-session');
const { verifyHandoffCert, buildV1AuthorityReceipt } = require('./handoff-cert');
const { createTransferEngine } = require('./transfer-engine');

/** @type {string[]} */
const tempDirs = [];
test.after(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(/** @type {string} */ (tempDirs.pop()), { recursive: true, force: true });
  }
});

function makeTempDir(prefix = 'wisle-stage4-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeLocalEndpoint(capabilities = {}) {
  return {
    connectionId: 'local',
    kind: TARGET_KINDS.LOCAL,
    providerId: 'local',
    endpointId: 'local',
    nodeId: 'dev_local_node_1',
    spaceId: 'local',
    origin: 'local',
    computeBilling: COMPUTE_BILLING.UNMETERED_USER,
    modelBilling: MODEL_BILLING.BYOK_UNMETERED,
    displayName: 'Local Desktop',
    capabilities,
  };
}

function makeCloudEndpoint(overrides = {}) {
  return {
    connectionId: 'conn-primary-1',
    kind: TARGET_KINDS.PRIMARY_CLOUD,
    providerId: 'wisle-cloud',
    endpointId: 'cloud-sandbox:space-1',
    nodeId: 'cloud:primaryhash:space-1',
    spaceId: 'space-1',
    origin: 'https://cloud.wisle.ai',
    computeBilling: COMPUTE_BILLING.METERED_OFFICIAL,
    modelBilling: MODEL_BILLING.METERED_OFFICIAL,
    displayName: 'Wisle Cloud',
    capabilities: {},
    ...overrides,
  };
}

function createSessionExport(sessionId, spaceId, opId) {
  const events = Array.from({ length: 13 }, (_, seq) => ({
    seq, time: seq + 1, type: 'model/selection', data: { provider: 'test', model: 'chat' },
  }));
  const session = { sessionId, throughSeq: 12, jsonl: events.map((ev) => JSON.stringify(ev)).join('\n') };
  const packed = packSession({ session }, { spaceId, opId, nowMs: 100 });
  return {
    snapshot: { session }, throughSeq: 12, rootDigest: packed.rootDigest,
    wire: { ...packed.bundle, sessionId, spaceId, rootDigest: packed.rootDigest, tailSeq: 12 },
  };
}

function handoffTransport() {
  const uploads = new Map();
  return {
    uploadBundle: async (entry, bundle) => {
      assert.equal(bundle.rootDigest, entry.rootDigest);
      uploads.set(entry.opId, bundle);
      return { ok: true };
    },
    abortRemoteShadow: async ({ opId }) => {
      uploads.delete(opId);
      return { ok: true, opId, discarded: !uploads.has(opId) };
    },
    stageV2Shadow: async (entry, bundle) => {
      assert.equal(uploads.get(entry.opId), bundle);
      return { ok: true, targetThroughSeq: 12 };
    },
    probeDataPlane: async () => ({ ok: true }),
    activateV2Destination: async () => ({ ok: true, activated: true }),
  };
}

/**
 * Create a controllable mock DaemonPlacementBridge recording all calls.
 * @param {Record<string, any>} [overrides]
 */
function makeMockDaemonBridge(overrides = {}) {
  /** @type {Array<{ method: string, params: Record<string, unknown>, headers: Record<string, string> }>} */
  const calls = [];
  const bridge = createDaemonPlacementBridge({
    rpcTransport: async (method, params, headers) => {
      calls.push({ method, params, headers });
      if (typeof overrides[method] === 'function') {
        return await overrides[method](params, headers);
      }
      if (method === 'freezeEntity') {
        return {
          ok: true,
          localGen: 2,
          snapshot: {
            workspace: {
              isGit: false,
              entries: [{ path: 'README.md', content: 'hello world' }],
              gitBlobs: [],
            },
            session: {
              sessionId: String(params.entityId),
              throughSeq: 12,
              jsonl: '{"seq":1,"text":"hi"}\n{"seq":12,"text":"done"}',
            },
            teammate: params.entityKind === 'bot'
              ? { botId: String(params.entityId), automationsPaused: true, claimWatermark: 5 }
              : null,
          },
        };
      }
      if (method === 'importShadowSnapshot') {
        return { ok: true, targetThroughSeq: 12 };
      }
      return { ok: true };
    },
  });
  return { bridge, calls };
}

/**
 * Create a controllable mock CloudProvider.
 * @param {Record<string, any>} [overrides]
 */
function makeMockProvider(overrides = {}) {
  /** @type {Array<{ method: string, args: unknown[] }>} */
  const calls = [];
  const record = (method, args, fallback) => {
    calls.push({ method, args });
    if (typeof overrides[method] === 'function') return overrides[method](...args);
    return fallback;
  };
  return {
    calls,
    provider: {
      id: 'wisle-cloud',
      kind: TARGET_KINDS.PRIMARY_CLOUD,
      origin: 'https://cloud.wisle.ai',
      negotiateCapabilities: async (...a) => record('negotiateCapabilities', a, {}),
      getAuthStatus: async (...a) => record('getAuthStatus', a, { userId: 'u1' }),
      listSpaces: async (...a) => record('listSpaces', a, { spaces: [] }),
      getRuntimeStatus: async (...a) => record('getRuntimeStatus', a, { state: 'running' }),
      ensureRuntimeAwake: async (...a) => record('ensureRuntimeAwake', a, { state: 'running' }),
      probeSpace: async (...a) => record('probeSpace', a, { state: 'ready', compatible: true, protocolVersion: 2 }),
      prepareSwitch: async (...a) => record('prepareSwitch', a, { opId: a[1]?.opId || 'op', status: 'PREPARED', serverEpoch: 3 }),
      commitSwitch: async (...a) => record('commitSwitch', a, {
        opId: a[1],
        status: 'COMMITTED',
        serverEpoch: 4,
        activation: { status: 'activated', botStateStatus: 'activated' },
      }),
      getSwitchStatus: async (...a) => record('getSwitchStatus', a, {
        opId: a[1],
        status: 'COMMITTED',
        activation: { status: 'pending', botStateStatus: 'pending', everActivated: false },
      }),
      issueDataPlaneToken: async (...a) => record('issueDataPlaneToken', a, {}),
      getCreditsBalance: async (...a) => record('getCreditsBalance', a, { totalAvailable: 1000 }),
      getCreditsLedger: async (...a) => record('getCreditsLedger', a, { entries: [] }),
      createCreditHold: async (...a) => record('createCreditHold', a, {
        holdId: `hold-${a[1]?.opId}`,
        opId: a[1]?.opId,
        status: 'HELD',
        amountMilliCredits: a[1]?.estimatedMilliCredits || 100,
      }),
      settleCreditHold: async (...a) => record('settleCreditHold', a, { holdId: a[1], status: 'SETTLED' }),
      refundCreditHold: async (...a) => record('refundCreditHold', a, {
        holdId: a[1],
        status: 'REFUNDED',
        refundReceiptId: `rcpt-refund-${a[1]}`,
      }),
      redeemCreditCode: async (...a) => record('redeemCreditCode', a, { redeemed: true }),
      requestColdExport: async (...a) => record('requestColdExport', a, {
        bundle: createSessionExport(a[2].sessionId, a[1], a[2].freezeOperationId).wire,
        exportId: 'cold-1',
        snapshotDigest: crypto.createHash('sha256').update('cold-snap').digest('hex'),
        downloadUrl: 'https://cold.wisle.ai/snap-1',
        sizeBytes: 2048,
        expiresAtMs: Date.now() + 60000,
        fromColdStorage: true,
        wakeAvoided: true,
        billedMilliCredits: 0,
      }),
    },
  };
}

// --- 1. WAL Journal + Non-Expiring Locks --------------------------------------

test('WAL journal persists atomically with mode 0600 and locks NEVER auto-expire by TTL', () => {
  const home = makeTempDir('wal-');
  let clock = 1_700_000_000_000;
  const wal = createWalJournal({ dshHome: home, now: () => clock });
  const target = {
    targetKey: 'a'.repeat(64),
    connectionId: 'local',
    kind: TARGET_KINDS.LOCAL,
    providerId: 'local',
    endpointId: 'local',
    nodeId: 'dev_1',
    spaceId: 'local',
    origin: 'local',
    trustTier: /** @type {const} */ ('T0_LOCAL'),
    computeBilling: COMPUTE_BILLING.UNMETERED_USER,
    modelBilling: MODEL_BILLING.BYOK_UNMETERED,
    displayName: 'Local',
  };
  wal.upsertEntry({
    opId: 'op-ttl-1',
    entityId: 'bot-yuyu',
    entityKind: 'bot',
    direction: 'local-to-cloud',
    protocolMode: 'v1',
    srcTarget: target,
    dstTarget: target,
    localGen: 1,
    nextLocalGen: 2,
    serverEpoch: 0,
    nextServerEpoch: null,
    state: WAL_STATES.FROZEN,
    frozenSnapshotDigest: 'b'.repeat(64),
    frozenSnapshotPath: null,
    activeNonce: null,
    activeNonceStage: null,
    creditHoldId: null,
    creditRefundReceiptId: null,
    shadowWorktreePath: null,
    shadowRepoPath: null,
    shadowBranchName: null,
    targetThroughSeq: null,
    targetClientSessionKey: null,
    handoffCert: null,
    v1Receipt: null,
    forkedEntityId: null,
    lastErrorCode: null,
    lastErrorMessage: null,
    createdAtMs: clock,
    updatedAtMs: clock,
  });

  if (process.platform !== 'win32') {
    const mode = fs.statSync(wal.walPath).mode & 0o777;
    assert.equal(mode, 0o600);
  }

  // Advance clock by 30 days and reload from disk — lock MUST still be held!
  clock += 30 * 24 * 60 * 60 * 1000;
  const wal2 = createWalJournal({ dshHome: home, now: () => clock });
  const activeLock = wal2.findActiveLockForEntity('bot-yuyu');
  assert.ok(activeLock, 'transfer lock must NEVER auto-expire by TTL');
  assert.equal(activeLock.opId, 'op-ttl-1');
  assert.equal(activeLock.state, WAL_STATES.FROZEN);
});

// --- 2. 3-Layer wisle-bundle/v2 Streaming Pack / Unpack -----------------------

test('bundle-stream blocks Git blob secrets non-mutatively, redacts export copy only, and enforces DSSE + 4 MiB chunks', async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const fakeAwsKey = `AKIA${'1234567890ABCDEF'}`;
  const gitBlobs = [{ oid: 'deadbeef', path: 'src/config.js', content: `const key = "${fakeAwsKey}";` }];

  await assert.rejects(
    () => packBundleV2({
      opId: 'op-secret',
      entityKind: 'session',
      entityId: 'sess-1',
      srcNodeId: 'dev_a',
      dstNodeId: 'cloud:h:s1',
      fencingGeneration: 3,
      workspace: { isGit: true, baseCommit: 'abc', entries: [], gitBlobs },
      session: { sessionId: 'sess-1', throughSeq: 1, jsonl: '{"msg":"ok"}' },
    }, { signingPrivateKey: privateKey, signingKeyId: 'k1' }),
    { code: 'SECRET_SCAN_BLOCKED' },
  );
  // Original Git blob content must remain completely unmutated!
  assert.equal(gitBlobs[0].content, `const key = "${fakeAwsKey}";`);

  // Non-destructive export-copy session JSONL redaction + teammate automationsPaused: true
  const rawSourceJsonl = JSON.stringify({ seq: 1, text: `token is ${fakeAwsKey}` });
  const packed = await packBundleV2({
    opId: 'op-bot-1',
    entityKind: 'bot',
    entityId: 'bot-yuyu',
    srcNodeId: 'dev_a',
    dstNodeId: 'cloud:h:s1',
    fencingGeneration: 5,
    workspace: { isGit: false, entries: [{ path: 'notes.txt', content: 'clean note' }] },
    session: { sessionId: 'bot-yuyu', throughSeq: 10, jsonl: rawSourceJsonl },
    teammate: { botId: 'bot-yuyu', automationsPaused: true, claimWatermark: 9 },
  }, {
    signingPrivateKey: privateKey,
    signingKeyId: 'k1',
    redactSessionForExport: true,
    chunkSize: 1024,
  });

  // Source JSONL untouched; packed export copy redacted!
  assert.ok(rawSourceJsonl.includes(fakeAwsKey), 'local source JSONL must NEVER be mutated');
  assert.equal(packed.redactionReport.redactionCount, 1);

  const unpacked = await unpackBundleV2(
    { dsseEnvelope: packed.dsseEnvelope, chunks: packed.streamChunks() },
    { verifyPublicKey: publicKey, expectedDstNodeId: 'cloud:h:s1', minFencingGeneration: 5 },
  );
  assert.equal(unpacked.payload.session.redacted, true);
  assert.ok(!unpacked.payload.session.jsonl.includes(fakeAwsKey));
  assert.equal(unpacked.payload.teammate?.automationsPaused, true);
  assert.equal(unpacked.payload.teammate?.claimWatermark, 9);

  // Oversized > 4 MiB chunk rejected
  await assert.rejects(
    () => unpackBundleV2(
      { dsseEnvelope: packed.dsseEnvelope, chunks: [Buffer.alloc(MAX_STREAM_CHUNK_BYTES + 1)] },
      { verifyPublicKey: publicKey, expectedDstNodeId: 'cloud:h:s1', minFencingGeneration: 5 },
    ),
    { code: 'BUNDLE_CHUNK_TOO_LARGE' },
  );
});

// --- 3. Git Worktree Isolation + Hooks Disabled + Rollback --------------------

test('worktree-landing isolates Git worktree with hooks disabled, resolves collisions, and rolls back cleanly', async () => {
  const root = makeTempDir('worktree-');
  const repoDir = path.join(root, 'repo');
  const wtBase = path.join(root, 'worktrees');
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'app.txt'), 'v1\n', 'utf8');
  execFileSync('git', ['add', 'app.txt'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

  // Plant a malicious post-checkout hook that creates a marker file if executed
  const hookMarker = path.join(root, 'hook-executed.marker');
  const hookPath = path.join(repoDir, '.git', 'hooks', 'post-checkout');
  fs.writeFileSync(hookPath, `#!/bin/sh\necho pwned > "${hookMarker}"\n`, { mode: 0o755 });

  const wt1 = await materializeWorktree({
    repoDir,
    worktreeBaseDir: wtBase,
    opId: 'op-collision',
    baseCommit: headSha,
    overlayEntries: [{ path: 'overlay.txt', content: Buffer.from('from-cloud', 'utf8') }],
    diskMarginBytes: 0,
  });
  assert.equal(wt1.mode, 'git-worktree');
  assert.equal(fs.existsSync(hookMarker), false, 'post-checkout hook MUST NOT execute during worktree landing');
  assert.equal(fs.readFileSync(path.join(wt1.worktreePath, 'overlay.txt'), 'utf8'), 'from-cloud');

  // Second worktree with the SAME opId must handle branch/dir collision cleanly
  const wt2 = await materializeWorktree({
    repoDir,
    worktreeBaseDir: wtBase,
    opId: 'op-collision',
    baseCommit: headSha,
    diskMarginBytes: 0,
  });
  assert.notEqual(wt2.branchName, wt1.branchName);
  assert.notEqual(wt2.worktreePath, wt1.worktreePath);
  assert.equal(fs.existsSync(hookMarker), false);

  // Clean rollback removes worktree and branch
  const rb = rollbackWorktree({ repoDir, worktreePath: wt1.worktreePath, branchName: wt1.branchName });
  assert.equal(rb.ok, true);
  assert.equal(fs.existsSync(wt1.worktreePath), false);
  rollbackWorktree({ repoDir, worktreePath: wt2.worktreePath, branchName: wt2.branchName });
});

// --- 4. v2 Linearized Path + Pre-Commit Rollback + Credit Refund --------------

test('v2 transfer executes full linearized path with HandoffCert and rolls back + refunds credits on pre-commit failure', async () => {
  const home = makeTempDir('v2-');
  const wal = createWalJournal({ dshHome: home });
  const { bridge, calls: daemonCalls } = makeMockDaemonBridge();
  const { provider, calls: providerCalls } = makeMockProvider();

  /** @type {Array<Record<string, unknown>>} */
  const events = [];
  /** @type {Record<string, unknown> | null} */
  let activatedCert = null;

  const engine = createTransferEngine({
    ...handoffTransport(),
    wal,
    daemonBridge: bridge,
    primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: () => ({ provider, reqCtx: { accessToken: 'tok-1', spaceId: 'space-1' } }),
    activateV2Destination: async (_entry, cert) => {
      activatedCert = cert;
      return { ok: true, activated: true };
    },
    onStateChanged: (_entry, ev) => {
      events.push(ev);
      const prompt = /** @type {{ opId?: string, stage?: 'trust_consent' | 'ui_hydrated', nonce?: string } | undefined} */ (ev.pendingPrompt);
      if (prompt && prompt.stage === 'ui_hydrated' && prompt.opId && prompt.nonce) {
        setImmediate(() => {
          engine.respondTransfer({ opId: prompt.opId, stage: 'ui_hydrated', nonce: prompt.nonce, hydrated: true });
        });
      }
    },
  });

  const v2Caps = { stagedRead: true, handoffCert: true, creditsLedger: true };
  const okRes = await engine.startTransfer({
    opId: 'op-v2-ok',
    entityId: 'sess-v2-1',
    entityKind: 'session',
    srcTarget: makeLocalEndpoint(v2Caps),
    dstTarget: makeCloudEndpoint({ capabilities: v2Caps }),
    estimatedMilliCredits: 500,
  });

  assert.equal(okRes.ok, true);
  assert.equal(okRes.destinationVerified, true);
  assert.equal(okRes.entry.state, WAL_STATES.COMPLETED);
  assert.ok(activatedCert, 'v2 destination must receive signed HandoffCert');
  const verified = verifyHandoffCert(activatedCert, {
    srcPublicKey: engine.signingPublicKey,
    expectedDstNodeId: 'cloud:primaryhash:space-1',
    currentLocalGen: 2,
  });
  assert.equal(verified.srcNodeId, 'dev_local_node_1');
  assert.equal(verified.toGen, 3);
  assert.ok(providerCalls.some((c) => c.method === 'createCreditHold'));
  assert.ok(providerCalls.some((c) => c.method === 'settleCreditHold'));

  // Now test pre-commit failure -> rollback + unfreeze + credit refund + 0 verified destinations!
  const rollbackEvents = [];
  const failingEngine = createTransferEngine({
    ...handoffTransport(),
    wal,
    daemonBridge: bridge,
    primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: () => ({ provider, reqCtx: { accessToken: 'tok-1', spaceId: 'space-1' } }),
    probeDataPlane: async () => ({ ok: false, reasonCode: 'STAGED_CATALOG_NOT_READY' }),
    onStateChanged: (_entry, ev) => rollbackEvents.push(ev),
  });

  const failRes = await failingEngine.startTransfer({
    opId: 'op-v2-fail',
    entityId: 'sess-v2-fail',
    entityKind: 'session',
    srcTarget: makeLocalEndpoint(v2Caps),
    dstTarget: makeCloudEndpoint({ capabilities: v2Caps }),
    estimatedMilliCredits: 500,
  });

  assert.equal(failRes.ok, false);
  assert.equal(failRes.state, WAL_STATES.ROLLED_BACK);
  assert.equal(failRes.destinationVerified, false);
  assert.equal(failRes.refundReceiptId, 'rcpt-refund-hold-op-v2-fail');
  assert.equal(rollbackEvents.some((e) => e.destinationVerified === true), false, 'pre-commit failure must emit ZERO verified destinations');
  assert.ok(
    daemonCalls.some((c) => c.method === 'retireLease' && c.params.opId === 'op-v2-fail' && c.params.unfreeze === true),
    'pre-commit rollback must unfreeze source entity via daemonBridge',
  );
  assert.equal(wal.findActiveLockForEntity('sess-v2-fail'), null, 'rolled back entity lock must be released');
});

// Exercise the production scoped transport up to its first mutation. A
// fixture stops there so late probes cannot hide an unintended freeze or hold.
function scopedReadinessFixture(probeSpace, ensureRuntimeAwake = async () => ({ state: 'running' })) {
  const wal = createWalJournal({ dshHome: makeTempDir('scoped-readiness-') });
  const { provider, calls: cloud } = makeMockProvider({ probeSpace, ensureRuntimeAwake });
  const unexpected = async () => assert.fail('Unexpected transfer mutation');
  const scoped = {
    ...provider, createSwitch: unexpected, sealSwitch: unexpected, getSessionReady: unexpected,
    abortSwitch: unexpected, exportSession: unexpected,
  };
  const { bridge, calls: local } = makeMockDaemonBridge({
    freezeEntity: async () => ({ ok: true }),
  });
  const engine = createTransferEngine({
    wal, daemonBridge: bridge, primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: () => ({ provider: scoped, reqCtx: { accessToken: 'token', spaceId: 'space-1' } }),
  });
  const start = () => engine.startTransfer({
    opId: 'op-ready', entityId: 'sess-ready', entityKind: 'session',
    srcTarget: makeLocalEndpoint(), dstTarget: makeCloudEndpoint(),
  });
  return { engine, wal, local, cloud, start };
}

const readyDestination = {
  state: 'ready', compatible: true, modelCatalogReady: true,
  capabilities: { executionSwitches: true, stagedRead: true },
};
const loadingCatalog = {
  state: 'waiting', compatible: true, modelCatalogReady: false, reasonCode: 'MODEL_CATALOG_NOT_READY',
};
const sleepingDestination = { ...loadingCatalog, reasonCode: 'RUNTIME_NOT_RUNNING' };

test('scoped preflight waits for an already running catalog without waking or freezing early', async () => {
  let probes = 0;
  const f = scopedReadinessFixture(async () => {
    assert.equal(f.local.length, 0);
    return ++probes === 1 ? loadingCatalog : readyDestination;
  });
  const result = await f.start();
  assert.equal(probes, 2, result.code);
  assert.equal(result.code, 'FREEZE_UNVERIFIED');
  assert.deepEqual(f.cloud.map(call => call.method), ['probeSpace', 'probeSpace']);
  assert.equal(f.local.filter(call => call.method === 'freezeEntity').length, 1);
  assert.equal(f.wal.findActiveLockForEntity('sess-ready'), null);
});

test('scoped preflight never wakes a space when its initial probe resolves after cancellation', async () => {
  const first = Promise.withResolvers();
  const f = scopedReadinessFixture(async () => f.cloud.length === 1 ? first.promise : readyDestination);
  const pending = f.start();
  assert.equal(f.cloud[0].method, 'probeSpace');
  f.engine.cancelTransfer('op-ready');
  first.resolve(sleepingDestination);
  const result = await pending;
  assert.equal(result.code, 'TRANSFER_CANCELLED');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.cloud.map(call => call.method), ['probeSpace']);
  assert.deepEqual(f.local, []);
  assert.equal(f.wal.findActiveLockForEntity('sess-ready'), null);
});

test('scoped preflight releases ownership while a wake ignores cancellation and never follows a late wake', { timeout: 5000 }, async () => {
  const entered = Promise.withResolvers();
  const delayed = Promise.withResolvers();
  const f = scopedReadinessFixture(async () => sleepingDestination, async ctx => {
    entered.resolve(ctx.signal);
    return delayed.promise;
  });
  const pending = f.start();
  const signal = await entered.promise;
  f.engine.cancelTransfer('op-ready');
  assert.equal(signal.aborted, true);
  const result = await pending;
  assert.equal(result.code, 'TRANSFER_CANCELLED');
  assert.equal(f.wal.findActiveLockForEntity('sess-ready'), null);
  delayed.resolve({ state: 'running' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.cloud.map(call => call.method), ['probeSpace', 'ensureRuntimeAwake']);
  assert.deepEqual(f.local, []);
});

test('scoped preflight stops on renderer loss before a late catalog becomes usable', { timeout: 5000 }, async () => {
  const first = Promise.withResolvers();
  const f = scopedReadinessFixture(() => first.promise);
  const pending = f.start();
  f.engine.notifyRendererDisconnected();
  assert.equal((await pending).code, 'RENDERER_DISCONNECTED_PRE_COMMIT');
  first.resolve(readyDestination);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.wal.findActiveLockForEntity('sess-ready'), null);
  assert.deepEqual(f.cloud.map(call => call.method), ['probeSpace']);
  assert.deepEqual(f.local, []);
});

test('scoped preflight wakes once and stops on a hard failure without holding funds', async () => {
  const replies = [
    sleepingDestination, sleepingDestination, loadingCatalog,
    { state: 'failed', compatible: true, reasonCode: 'RUNTIME_FROZEN' },
  ];
  const f = scopedReadinessFixture(async () => replies.shift() ?? readyDestination);
  const result = await f.start();
  assert.equal(result.code, 'RUNTIME_FROZEN');
  assert.deepEqual(f.cloud.map(call => call.method),
    ['probeSpace', 'ensureRuntimeAwake', 'probeSpace', 'probeSpace', 'probeSpace']);
  assert.deepEqual(f.local, []);
  assert.equal(f.wal.findActiveLockForEntity('sess-ready'), null);
});

function handoffFixture(overrides = {}) {
  const dshHome = makeTempDir('v2-proof-');
  const wal = createWalJournal({ dshHome });
  const { bridge, calls: daemonCalls } = makeMockDaemonBridge();
  const { provider, calls: providerCalls } = makeMockProvider();
  const capabilities = { stagedRead: true, handoffCert: true, creditsLedger: true };
  const engine = createTransferEngine({
    ...handoffTransport(),
    wal,
    daemonBridge: bridge,
    primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: () => ({ provider, reqCtx: { accessToken: 'tok', spaceId: 'space-1' } }),
    onStateChanged: (_entry, { pendingPrompt }) => {
      if (pendingPrompt?.stage !== 'ui_hydrated') return;
      setImmediate(() => engine.respondTransfer({
        opId: pendingPrompt.opId, stage: pendingPrompt.stage, nonce: pendingPrompt.nonce, hydrated: true,
      }));
    },
    ...overrides,
  });
  const start = () => engine.startTransfer({
    opId: 'op-proof', entityId: 'sess-proof', entityKind: 'session',
    srcTarget: makeLocalEndpoint(capabilities), dstTarget: makeCloudEndpoint({ capabilities }),
    estimatedMilliCredits: 500,
  });
  return { engine, dshHome, wal, provider, daemonCalls, providerCalls, start };
}

test('cancellation during upload records cleanup before another transfer and never stages or activates', async () => {
  const upload = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const calls = [];
  const f = handoffFixture({
    uploadBundle: async () => {
      entered.resolve();
      return upload.promise;
    },
    stageV2Shadow: async () => {
      calls.push('stage');
      return { ok: true, targetThroughSeq: 12 };
    },
    activateV2Destination: async () => { calls.push('activate'); return { ok: true }; },
    abortRemoteShadow: async ({ opId }) => {
      calls.push('abort');
      return { ok: true, opId, discarded: true };
    },
  });
  const pending = f.start();
  await entered.promise;
  assert.equal(f.engine.cancelTransfer('op-proof').cancelled, true);
  assert.equal(f.wal.findActiveLockForEntity('sess-proof')?.opId, 'op-proof');
  upload.resolve({ ok: true });
  const result = await pending;
  assert.equal(result.code, 'TRANSFER_CANCELLED');
  assert.equal(result.state, 'ROLLED_BACK');
  assert.deepEqual(calls, ['abort']);
  assert.equal(f.daemonCalls.filter(c => c.method === 'retireLease' && c.params.unfreeze).length, 1);
  assert.equal(f.providerCalls.filter(c => c.method === 'refundCreditHold').length, 1);
  assert.equal(f.wal.findActiveLockForEntity('sess-proof'), null);
});

for (const adapter of ['probeDataPlane', 'uploadBundle', 'stageV2Shadow', 'activateV2Destination']) {
  test(`v2 rejects a missing ${adapter} before reserving credits or freezing the session`, async () => {
    const { start, daemonCalls, providerCalls, wal } = handoffFixture({ [adapter]: undefined });
    const result = await start();
    assert.equal(result.code, 'CAPABILITY_UNAVAILABLE');
    assert.equal(result.state, WAL_STATES.ROLLED_BACK);
    assert.equal(result.destinationVerified, false);
    assert.equal(providerCalls.some(call => call.method === 'createCreditHold'), false);
    assert.equal(daemonCalls.some(call => call.method === 'freezeEntity'), false);
    assert.equal(wal.findActiveLockForEntity('sess-proof'), null);
  });
}

test('v2 aborts an incomplete shadow and refunds the reservation before handoff', async () => {
  const { start, daemonCalls, providerCalls, wal } = handoffFixture({
    stageV2Shadow: async () => ({ ok: true, targetThroughSeq: 11 }),
  });
  const result = await start();
  assert.equal(result.code, 'VERIFICATION_FAILED');
  assert.equal(result.state, WAL_STATES.ROLLED_BACK);
  assert.equal(result.destinationVerified, false);
  assert.equal(result.refundReceiptId, 'rcpt-refund-hold-op-proof');
  assert.equal(providerCalls.filter(call => call.method === 'refundCreditHold').length, 1);
  assert.equal(daemonCalls.some(call => call.method === 'commitPlacement'), false);
  assert.ok(daemonCalls.some(call => call.method === 'retireLease' && call.params.unfreeze));
  assert.equal(wal.findActiveLockForEntity('sess-proof'), null);
});

test('unconfirmed shadow cleanup retains the fence but refunds once, including after restart', async () => {
  let cleaned = false;
  const abortRemoteShadow = async ({ opId }) => ({ ok: true, opId: cleaned ? opId : 'wrong', discarded: true });
  const { start, dshHome, daemonCalls, providerCalls, provider } = handoffFixture({
    stageV2Shadow: async () => ({ ok: false }), abortRemoteShadow,
  });
  const result = await start();
  assert.equal(result.state, WAL_STATES.ROLLING_BACK);
  assert.equal(result.entry.creditState, 'refunded');
  assert.equal(daemonCalls.some(call => call.method === 'retireLease'), false);
  const wal = createWalJournal({ dshHome });
  assert.ok(wal.findActiveLockForEntity('sess-proof'));
  const { bridge, calls } = makeMockDaemonBridge();
  const restarted = createTransferEngine({
    wal, daemonBridge: bridge, abortRemoteShadow, primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: () => ({ provider, reqCtx: { accessToken: 'tok', spaceId: 'space-1' } }),
  });
  cleaned = true;
  await restarted.reconcileOnBoot();
  assert.equal(wal.getEntry('op-proof').state, WAL_STATES.ROLLED_BACK);
  assert.equal(wal.findActiveLockForEntity('sess-proof'), null);
  assert.equal(calls.filter(call => call.method === 'retireLease' && call.params.unfreeze).length, 1);
  assert.equal(providerCalls.filter(call => call.method === 'refundCreditHold').length, 1);
});

test('a lost refund receipt survives rollback and only the original account can reconcile it', async () => {
  const { engine, start, wal, provider, daemonCalls } = handoffFixture({
    stageV2Shadow: async () => ({ ok: false }),
  });
  let attempts = 0;
  let lookups = 0;
  provider.refundCreditHold = async () => {
    attempts++;
    throw new Error('lost refund response');
  };
  provider.getCreditHold = async (_ctx, holdId) => {
    lookups++;
    return { holdId, status: 'REFUNDED', refundReceiptId: 'reconciled' };
  };
  const result = await start();
  assert.equal(result.state, WAL_STATES.ROLLED_BACK);
  assert.equal(result.entry.creditState, 'refunding');
  assert.equal(result.refundReceiptId, null);
  assert.equal(engine.getActiveTransferCount(), 0);
  assert.equal(wal.findActiveLockForEntity('sess-proof'), null);
  assert.equal(wal.listPendingEntries().length, 1);
  const target = makeCloudEndpoint();
  await engine.reconcileCreditReleases({ ...target, connectionId: 'other' });
  await engine.reconcileCreditReleases({ ...target, spaceId: 'other' });
  assert.equal(lookups, 0);
  await Promise.all([engine.reconcileCreditReleases(target), engine.reconcileOnBoot()]);
  assert.equal(lookups, 1);
  assert.equal(attempts, 1);
  assert.equal(wal.listPendingEntries().length, 0);
  assert.equal(wal.getEntry('op-proof').creditRefundReceiptId, 'reconciled');
  assert.equal(daemonCalls.filter(call => call.method === 'retireLease').length, 1);
});

test('v2 keeps a handed-off session locked when the destination omits activation proof', async () => {
  const { start, daemonCalls, providerCalls, wal } = handoffFixture({
    activateV2Destination: async () => ({ ok: true }),
  });
  const result = await start();
  assert.equal(result.code, 'ACTIVATION_UNVERIFIED');
  assert.equal(result.state, WAL_STATES.CONFIRMING);
  assert.equal(result.destinationVerified, false);
  assert.equal(result.entry.placementConfirmed, true);
  assert.equal(result.entry.creditState, 'held');
  assert.ok(wal.findActiveLockForEntity('sess-proof'));
  assert.equal(daemonCalls.some(call => call.method === 'retireLease'), false);
  assert.equal(providerCalls.some(call => ['settleCreditHold', 'refundCreditHold'].includes(call.method)), false);
});

// --- 5. v1 local-to-cloud + botStateStatus replay (R2-B1) ---------------------

test('v1 local-to-cloud bot replays ensureRuntimeAwake + commitSwitch until botStateStatus === activated', async () => {
  const home = makeTempDir('v1-l2c-');
  const wal = createWalJournal({ dshHome: home });
  const { bridge, calls: daemonCalls } = makeMockDaemonBridge();

  let commitCalls = 0;
  let wakeCalls = 0;
  const { provider } = makeMockProvider({
    ensureRuntimeAwake: async () => {
      wakeCalls += 1;
      return { state: 'running' };
    },
    commitSwitch: async (_ctx, opId) => {
      commitCalls += 1;
      // 1st call: session activated but botStateStatus STILL pending (the 鱼鱼 bug!)
      // 2nd call: both activated!
      return {
        opId,
        status: 'COMMITTED',
        serverEpoch: 7,
        activation: {
          status: 'activated',
          botStateStatus: commitCalls >= 2 ? 'activated' : 'pending',
        },
      };
    },
  });

  const engine = createTransferEngine({
    wal,
    daemonBridge: bridge,
    primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: () => ({ provider, reqCtx: { accessToken: 'tok-1', spaceId: 'space-1' } }),
    activationRetryDelayMs: 1,
    onStateChanged: (_entry, ev) => {
      const prompt = /** @type {{ opId?: string, stage?: 'trust_consent' | 'ui_hydrated', nonce?: string } | undefined} */ (ev.pendingPrompt);
      if (prompt?.stage === 'ui_hydrated' && prompt.opId && prompt.nonce) {
        setImmediate(() => {
          engine.respondTransfer({ opId: prompt.opId, stage: 'ui_hydrated', nonce: prompt.nonce, hydrated: true });
        });
      }
    },
  });

  const res = await engine.startTransfer({
    opId: 'op-yuyu-l2c',
    entityId: 'bot-yuyu',
    entityKind: 'bot',
    srcTarget: makeLocalEndpoint(),
    dstTarget: makeCloudEndpoint(),
  });

  assert.equal(res.ok, true);
  assert.equal(res.destinationVerified, true);
  assert.equal(commitCalls, 2, 'must replay commitSwitch until botStateStatus is activated');
  assert.equal(wakeCalls, 1, 'must actively call ensureRuntimeAwake before replay');
  assert.ok(
    daemonCalls.some((c) => c.method === 'commitPlacement' && c.params.state === 'REMOTE_OWNED' && c.params.frozenSnapshotDigest),
    'must immediately persist REMOTE_OWNED + frozenSnapshotDigest upon v1 commit',
  );
});

// --- 6. v1 cloud-to-local + E2 crash-after-commit boot reconcile --------------

test('v1 cloud-to-local succeeds on not-required + local activation, and E2 boot reconcile replays local activation after crash', async () => {
  const home = makeTempDir('v1-c2l-');
  const wal = createWalJournal({ dshHome: home });
  const { bridge, calls: daemonCalls } = makeMockDaemonBridge();
  const { provider } = makeMockProvider({
    commitSwitch: async (_ctx, opId) => ({
      opId,
      status: 'COMMITTED',
      serverEpoch: 9,
      activation: { status: 'not-required' },
    }),
  });

  const engine = createTransferEngine({
    wal,
    daemonBridge: bridge,
    primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: () => ({ provider, reqCtx: { accessToken: 'tok-1', spaceId: 'space-1' } }),
    exportFromCloud: async (entry) => createSessionExport(entry.entityId, entry.srcTarget.spaceId, entry.opId),
    onStateChanged: (_entry, ev) => {
      const prompt = /** @type {{ opId?: string, stage?: 'trust_consent' | 'ui_hydrated', nonce?: string } | undefined} */ (ev.pendingPrompt);
      if (prompt?.stage === 'ui_hydrated' && prompt.opId && prompt.nonce) {
        setImmediate(() => {
          engine.respondTransfer({ opId: prompt.opId, stage: 'ui_hydrated', nonce: prompt.nonce, hydrated: true });
        });
      }
    },
  });

  const res = await engine.startTransfer({
    opId: 'op-c2l-ok',
    entityId: 'sess-c2l-1',
    entityKind: 'session',
    srcTarget: makeCloudEndpoint(),
    dstTarget: makeLocalEndpoint(),
  });
  assert.equal(res.ok, true);
  assert.equal(res.destinationVerified, true);

  // E2: Simulate SIGKILL right after v1 cloud-to-local COMMITTED before local shadow activation!
  wal.upsertEntry({
    ...res.entry,
    opId: 'op-e2-crash',
    entityId: 'sess-e2-crash',
    direction: 'cloud-to-local',
    state: WAL_STATES.COMMITTED,
    v1Receipt: {
      ...buildV1AuthorityReceipt({
        origin: res.entry.srcTarget.origin, spaceId: res.entry.srcTarget.spaceId, opId: 'op-e2-crash',
        terminalState: 'COMMITTED', serverEpoch: 9, rootDigest: res.entry.rootDigest, receivedAtMs: Date.now(),
      }),
      activation: { status: 'not-required' },
    },
    activationConfirmed: false,
    placementConfirmed: false,
    releaseConfirmed: false,
    activeNonce: null,
    activeNonceStage: null,
  });

  // Reload WAL as on fresh desktop boot and run reconcileOnBoot()
  const walAfterBoot = createWalJournal({ dshHome: home });
  const bootEngine = createTransferEngine({
    wal: walAfterBoot,
    daemonBridge: bridge,
    primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: () => ({ provider, reqCtx: { accessToken: 'tok-1', spaceId: 'space-1' } }),
  });

  const rec = await bootEngine.reconcileOnBoot();
  assert.equal(rec.reconciled, 1);
  assert.equal(rec.outcomes[0].action, 'replayed_local_shadow_activation');
  assert.equal(rec.outcomes[0].nextState, WAL_STATES.COMMITTED_PENDING_HYDRATION);
  assert.ok(
    daemonCalls.some((c) => c.method === 'commitPlacement' && c.params.opId === 'op-e2-crash' && c.params.state === 'ACTIVE' && c.params.localShadowActivate === true),
    'E2 cloud-to-local boot reconcile MUST replay local ACTIVE activation (never REMOTE_OWNED!)',
  );
});

// --- 7. E3 COMMITTED_UNHEALTHY recovery (tampered, active export, unreachable) -

test('E3 returnToLocal rejects tampered frozen snapshot, exports from active cloud, and fails closed when cloud unreachable', async () => {
  const home = makeTempDir('e3-');
  const wal = createWalJournal({ dshHome: home });
  const { bridge } = makeMockDaemonBridge();

  /** @type {any} */
  let statusBehavior = async () => ({
    opId: 'op-e3',
    status: 'COMMITTED',
    serverEpoch: 5,
    activation: { status: 'pending', botStateStatus: 'pending', everActivated: false },
  });
  const { provider } = makeMockProvider({
    commitSwitch: async (_ctx, opId) => ({
      opId,
      status: 'COMMITTED',
      serverEpoch: opId.startsWith('return-') ? 6 : 5,
      activation: opId.startsWith('return-')
        ? { status: 'not-required' } : { status: 'pending', botStateStatus: 'pending' },
    }),
    getSwitchStatus: async (...a) => statusBehavior(...a),
  });

  let cloudExportCalls = 0;
  const observations = [];
  const engine = createTransferEngine({
    wal,
    daemonBridge: bridge,
    primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: () => ({ provider, reqCtx: { accessToken: 'tok-1', spaceId: 'space-1' } }),
    activationMaxAttempts: 1,
    activationRetryDelayMs: 1,
    onStateChanged: (entry, { pendingPrompt }) => {
      if (entry.reverseOf) {
        const disk = createWalJournal({ dshHome: home });
        const original = disk.getEntry(entry.reverseOf);
        observations.push({ state: entry.state, parentState: original?.state, related: original?.reverseOpId === entry.opId,
          locks: engine.getActiveTransferCount() });
      }
      if (pendingPrompt?.stage !== 'ui_hydrated') return;
      setImmediate(() => engine.respondTransfer({
        opId: pendingPrompt.opId, stage: pendingPrompt.stage, nonce: pendingPrompt.nonce, hydrated: true,
      }));
    },
    exportFromCloud: async () => {
      cloudExportCalls += 1;
      return {
        snapshot: { session: { sessionId: 'bot-e3', throughSeq: 99, jsonl: '{"cloud":true}' } },
        rootDigest: crypto.createHash('sha256').update('cloud-latest').digest('hex'),
        throughSeq: 99,
      };
    },
  });

  // 1. Trigger COMMITTED_UNHEALTHY
  const stuck = await engine.startTransfer({
    opId: 'op-e3',
    entityId: 'bot-e3',
    entityKind: 'bot',
    srcTarget: makeLocalEndpoint(),
    dstTarget: makeCloudEndpoint({ capabilities: { creditsLedger: true } }),
  });
  assert.equal(stuck.ok, false);
  assert.equal(stuck.entry.creditState, 'held');
  assert.equal(stuck.state, WAL_STATES.COMMITTED_UNHEALTHY);
  assert.equal(stuck.destinationVerified, false);

  // 2. Cloud unreachable -> MUST fail closed!
  statusBehavior = async () => { throw new Error('ECONNREFUSED'); };
  await assert.rejects(
    () => engine.recoverTransfer({ opId: 'op-e3', action: 'returnToLocal' }),
    { code: 'CLOUD_UNREACHABLE_FAIL_CLOSED' },
  );

  for (const badScope of [{ opId: 'other-op' }, { serverEpoch: 6 }]) {
    statusBehavior = async () => ({
      opId: 'op-e3', status: 'COMMITTED', serverEpoch: 5,
      activation: { status: 'pending', botStateStatus: 'pending', everActivated: false },
      ...badScope,
    });
    await assert.rejects(
      () => engine.recoverTransfer({ opId: 'op-e3', action: 'returnToLocal' }),
      { code: 'STALE_LEASE_EPOCH' },
    );
    assert.equal(wal.getEntry('op-e3').reverseOpId, undefined);
    assert.equal(wal.getEntry('op-e3').state, WAL_STATES.COMMITTED_UNHEALTHY);
    assert.equal(cloudExportCalls, 0);
  }

  // 3. Cloud confirmed NEVER activated, but frozen snapshot is TAMPERED -> MUST fail closed!
  const snapPath = /** @type {string} */ (stuck.entry.frozenSnapshotPath);
  const originalBytes = fs.readFileSync(snapPath);
  fs.writeFileSync(snapPath, '{"tampered":true}', 'utf8');
  statusBehavior = async () => ({
    opId: 'op-e3',
    status: 'COMMITTED',
    serverEpoch: 5,
    activation: { status: 'pending', botStateStatus: 'pending', everActivated: false },
  });
  await assert.rejects(
    () => engine.recoverTransfer({ opId: 'op-e3', action: 'returnToLocal' }),
    { code: 'FROZEN_SNAPSHOT_DIGEST_MISMATCH' },
  );

  // Restore snapshot bytes and test Case B: Cloud ALREADY activated -> MUST export from cloud first!
  assert.equal(cloudExportCalls, 0);
  assert.equal(wal.getEntry('op-e3').reverseOpId, undefined);
  fs.writeFileSync(snapPath, originalBytes);
  statusBehavior = async () => ({
    opId: 'op-e3',
    status: 'COMMITTED',
    serverEpoch: 5,
    activation: { status: 'activated', botStateStatus: 'activated', everActivated: true },
  });
  const activeReturn = await engine.recoverTransfer({ opId: 'op-e3', action: 'returnToLocal' });
  assert.equal(activeReturn.ok, true);
  assert.equal(wal.getEntry('op-e3').state, WAL_STATES.RETURNED);
  assert.equal(wal.getEntry('op-e3').creditState, 'settled');
  assert.ok(observations.length >= 2);
  assert.ok(observations.every(row => row.related));
  assert.ok(observations.slice(0, -1).every(row => row.locks === 1 && row.parentState === WAL_STATES.COMMITTED_UNHEALTHY));
  assert.deepEqual(observations.at(-1), {
    state: WAL_STATES.COMPLETED, parentState: WAL_STATES.RETURNED, related: true, locks: 0,
  });
  assert.equal(activeReturn.sourceMode, 'exported-from-active-cloud');
  assert.equal(cloudExportCalls, 1);

  // Also test Case A: Cloud confirmed NEVER activated + intact verified snapshot -> reuses verified snapshot!
  const stuck2 = await engine.startTransfer({
    opId: 'op-e3-never',
    entityId: 'bot-e3-never',
    entityKind: 'bot',
    srcTarget: makeLocalEndpoint(),
    dstTarget: makeCloudEndpoint(),
  });
  assert.equal(stuck2.state, WAL_STATES.COMMITTED_UNHEALTHY);
  statusBehavior = async () => ({
    opId: 'op-e3-never',
    status: 'COMMITTED',
    serverEpoch: 5,
    activation: { status: 'pending', botStateStatus: 'pending', everActivated: false },
  });
  const neverReturn = await engine.recoverTransfer({ opId: 'op-e3-never', action: 'returnToLocal' });
  assert.equal(neverReturn.ok, true, neverReturn.code);
  assert.equal(cloudExportCalls, 1, 'a never-activated source reuses its verified snapshot');
  assert.equal(neverReturn.sourceMode, 'reused-verified-frozen-snapshot');
});

// --- 8. R2-B2 Renderer Crash Post-Commit + Stale Nonce Rejected ---------------

test('R2-B2 post-commit renderer crash enters COMMITTED_PENDING_HYDRATION, rejects stale nonce, and recovers with fresh nonce', async () => {
  const home = makeTempDir('r2b2-');
  const wal = createWalJournal({ dshHome: home });
  const { bridge } = makeMockDaemonBridge();
  const { provider } = makeMockProvider();

  /** @type {string[]} */
  const issuedNonces = [];
  /** @type {Array<[unknown,unknown,unknown]>} */
  const livePrompts = [];
  let crashedOnce = false;

  const engine = createTransferEngine({
    wal,
    daemonBridge: bridge,
    primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: () => ({ provider, reqCtx: { accessToken: 'tok-1', spaceId: 'space-1' } }),
    onStateChanged: (_entry, ev) => {
      const prompt = /** @type {{ opId?: string, stage?: 'trust_consent' | 'ui_hydrated', nonce?: string } | undefined} */ (ev.pendingPrompt);
      if (prompt?.stage === 'ui_hydrated' && prompt.nonce && prompt.opId) {
        issuedNonces.push(prompt.nonce);
        livePrompts.push([
          prompt,
          engine.listTransfersForUi().find(row => row.opId === prompt.opId)?.pendingPrompt,
          engine.statusForUi(prompt.opId)?.pendingPrompt,
        ]);
        if (!crashedOnce) {
          crashedOnce = true;
          setImmediate(() => engine.notifyRendererDisconnected('WINDOW_CRASHED'));
        } else {
          const freshNonce = prompt.nonce;
          const staleNonce = issuedNonces[0];
          setImmediate(() => {
            // Stale nonce MUST be rejected!
            assert.throws(
              () => engine.respondTransfer({ opId: prompt.opId, stage: 'ui_hydrated', nonce: staleNonce, hydrated: true }),
              { code: 'INVALID_TRANSFER_NONCE' },
            );
            // Fresh nonce succeeds!
            engine.respondTransfer({ opId: prompt.opId, stage: 'ui_hydrated', nonce: freshNonce, hydrated: true });
          });
        }
      }
    },
  });

  const crashed = await engine.startTransfer({
    opId: 'op-r2b2',
    entityId: 'sess-r2b2',
    entityKind: 'session',
    srcTarget: makeLocalEndpoint(),
    dstTarget: makeCloudEndpoint(),
  });
  assert.equal(crashed.ok, false);
  assert.equal(crashed.state, WAL_STATES.COMMITTED_PENDING_HYDRATION);
  assert.equal(crashed.destinationVerified, false);
  assert.equal(engine.listTransfersForUi()[0].pendingPrompt, undefined);

  const recovered = await engine.recoverTransfer({ opId: 'op-r2b2', action: 'retryActivation' });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.destinationVerified, true);
  assert.equal(issuedNonces.length, 2);
  assert.notEqual(issuedNonces[0], issuedNonces[1]);
  assert.equal(livePrompts.length, 2);
  for (const [event, snapshot, lookup] of livePrompts) {
    assert.deepEqual(snapshot, event);
    assert.deepEqual(lookup, event);
  }
  assert.equal(engine.listTransfersForUi()[0].pendingPrompt, undefined);
});

// --- 9. R2-B4 Force-Takeover Fork + Active Automation Block + 0-Credit Cold Export + T2 Consent ---

test('R2-B4 forceTakeoverFork creates new entityId with automationsPaused=true while keeping original REMOTE_OWNED', async () => {
  const home = makeTempDir('r2b4-');
  const wal = createWalJournal({ dshHome: home });
  const { bridge, calls: daemonCalls } = makeMockDaemonBridge();
  const { provider } = makeMockProvider({
    commitSwitch: async (_ctx, opId) => ({
      opId,
      status: 'COMMITTED',
      serverEpoch: 5,
      activation: { status: 'pending', botStateStatus: 'pending' },
    }),
  });

  const engine = createTransferEngine({
    wal,
    daemonBridge: bridge,
    primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: () => ({ provider, reqCtx: { accessToken: 'tok-1', spaceId: 'space-1' } }),
    activationMaxAttempts: 1,
    activationRetryDelayMs: 1,
  });

  await engine.startTransfer({
    opId: 'op-fork-bot',
    entityId: 'bot-orig',
    entityKind: 'bot',
    srcTarget: makeLocalEndpoint(),
    dstTarget: makeCloudEndpoint(),
  });

  const forked = await engine.recoverTransfer({ opId: 'op-fork-bot', action: 'forceTakeoverFork' });
  assert.equal(forked.ok, true);
  assert.equal(forked.originalEntityId, 'bot-orig');
  assert.equal(forked.originalState, 'REMOTE_OWNED');
  assert.notEqual(forked.newEntityId, 'bot-orig');
  assert.equal(forked.automationsPaused, true);
  assert.deepEqual(forked.forkedFrom, { entityId: 'bot-orig', opId: 'op-fork-bot', atGen: 2 });
  assert.ok(
    daemonCalls.some((c) => c.method === 'forkEntity' && c.params.automationsPaused === true && c.params.newEntityId === forked.newEntityId),
  );
});

test('preflight blocks v1 bot with active workers/webhooks/IM routes, enforces T2 consent, and exempts 0-credit cold-export', async () => {
  const home = makeTempDir('preflight-');
  const wal = createWalJournal({ dshHome: home });
  const { bridge } = makeMockDaemonBridge();
  const { provider, calls: providerCalls } = makeMockProvider({
    commitSwitch: async (_ctx, opId) => ({
      opId,
      status: 'COMMITTED',
      serverEpoch: 11,
      activation: { status: 'not-required' },
    }),
  });

  let sawConsentPrompt = false;
  const engine = createTransferEngine({
    wal,
    daemonBridge: bridge,
    primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: () => ({ provider, reqCtx: { accessToken: 'tok-1', spaceId: 'space-1' } }),
    onStateChanged: (_entry, ev) => {
      const prompt = /** @type {{ opId?: string, stage?: 'trust_consent' | 'ui_hydrated', nonce?: string } | undefined} */ (ev.pendingPrompt);
      if (prompt?.stage === 'trust_consent' && prompt.opId && prompt.nonce) {
        sawConsentPrompt = true;
        setImmediate(() => {
          engine.respondTransfer({ opId: prompt.opId, stage: 'trust_consent', nonce: prompt.nonce, approved: false });
        });
      } else if (prompt?.stage === 'ui_hydrated' && prompt.opId && prompt.nonce) {
        setImmediate(() => {
          engine.respondTransfer({ opId: prompt.opId, stage: 'ui_hydrated', nonce: prompt.nonce, hydrated: true });
        });
      }
    },
  });

  // 1. Active webhook/IM/worker preflight block
  await assert.rejects(
    () => engine.startTransfer({
      opId: 'op-blocked-bot',
      entityId: 'bot-busy',
      entityKind: 'bot',
      srcTarget: makeLocalEndpoint(),
      dstTarget: makeCloudEndpoint(),
      botAutomationState: { enabledWebhooks: 1, activeImRoutes: 2 },
    }),
    { code: 'ACTIVE_AUTOMATION_BLOCKED' },
  );

  // 2. T2 other-cloud requires explicit trust_consent nonce (declining aborts cleanly pre-commit)
  const t2Res = await engine.startTransfer({
    opId: 'op-t2-deny',
    entityId: 'sess-t2',
    entityKind: 'session',
    srcTarget: makeLocalEndpoint(),
    dstTarget: makeCloudEndpoint({
      kind: TARGET_KINDS.OTHER_CLOUD,
      origin: 'https://byo.example.com',
      computeBilling: COMPUTE_BILLING.UNMETERED_USER,
    }),
  });
  assert.equal(sawConsentPrompt, true);
  assert.equal(t2Res.ok, false);
  assert.equal(t2Res.code, 'TRUST_CONSENT_DENIED');
  assert.equal(t2Res.state, WAL_STATES.ROLLED_BACK);

  // 3. 0-credit cold-export escape hatch (primary-cloud -> local): ZERO credit holds, wake avoided!
  providerCalls.length = 0;
  const coldRes = await engine.startTransfer({
    opId: 'op-cold-escape',
    entityId: 'sess-cold',
    entityKind: 'session',
    srcTarget: makeCloudEndpoint(),
    dstTarget: makeLocalEndpoint(),
    coldExport: true,
  });
  assert.equal(coldRes.ok, true);
  assert.equal(providerCalls.some((c) => c.method === 'createCreditHold'), false, 'cold-export escape hatch MUST NOT hold credits');
  assert.equal(providerCalls.some((c) => c.method === 'ensureRuntimeAwake'), false, 'cold-export escape hatch MUST NOT wake microVM');
  assert.equal(providerCalls.some((c) => c.method === 'requestColdExport'), true);
});

// --- 10. Daemon Placement Bridge One-Shot Handshake & Fail-Closed -------------

test('DaemonPlacementBridge passes 256-bit capability token via one-shot pipe handshake and fails closed when unreachable', async () => {
  const bridge = createDaemonPlacementBridge({});
  const pipe = new PassThrough();
  const chunks = [];
  pipe.on('data', (c) => chunks.push(Buffer.from(c)));

  const hs = await bridge.performOneShotHandshake(pipe);
  assert.equal(hs.handshakeSent, true);
  assert.equal(bridge.isHandshakeCompleted(), true);

  const line = Buffer.concat(chunks).toString('utf8');
  const parsed = parseOneShotHandshakeFrame(line);
  assert.equal(parsed.bootEpoch, hs.bootEpoch);
  assert.match(parsed.placementToken, /^[0-9a-f]{64}$/);

  const verifier = createPlacementTokenVerifier(parsed);
  assert.deepEqual(verifier.verifyHeaders({
    'x-wisle-placement-token': parsed.placementToken,
    'x-wisle-boot-epoch': parsed.bootEpoch,
  }), { ok: true });
  assert.equal(verifier.verifyHeaders({ cookie: 'dsh_owner=abc' }).ok, false, 'plain owner cookie must be rejected');

  // Unreachable daemon MUST fail closed (never fall back to direct SQLite!)
  await assert.rejects(
    () => bridge.freezeEntity({ opId: 'op-1', entityId: 'e1', entityKind: 'session' }),
    { code: 'DAEMON_PLACEMENT_UNAVAILABLE' },
  );
  bridge.dispose();
  await assert.rejects(
    () => bridge.freezeEntity({ opId: 'op-2', entityId: 'e1', entityKind: 'session' }),
    { code: 'DAEMON_PLACEMENT_DISPOSED' },
  );
});

// --- 11. Review #86 P0/P1 Regression Tests ------------------------------------

test('P0-1: v1 commitSwitch timeout/crash checks server status, never unfreezes committed/unreachable, and handles post-commit daemon error', async () => {
  const home = makeTempDir('p0-1-');
  const wal = createWalJournal({ dshHome: home });
  const { bridge, calls: daemonCalls } = makeMockDaemonBridge();

  // Case A: commitSwitch throws timeout AFTER server actually committed -> must persist REMOTE_OWNED, NEVER unfreeze!
  const { provider: committedProvider } = makeMockProvider({
    commitSwitch: async () => { throw new Error('ETIMEDOUT'); },
    getSwitchStatus: async (_ctx, opId) => ({
      opId,
      status: 'COMMITTED',
      serverEpoch: 15,
      activation: opId === 'op-c2l-staged'
        ? { status: 'not-required' } : { status: 'pending', botStateStatus: 'pending' },
    }),
  });
  const engineA = createTransferEngine({
    wal,
    daemonBridge: bridge,
    primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: () => ({ provider: committedProvider, reqCtx: { accessToken: 'tok', spaceId: 'space-1' } }),
  });
  const resA = await engineA.startTransfer({
    opId: 'op-p0-1a',
    entityId: 'sess-p0-1a',
    entityKind: 'session',
    srcTarget: makeLocalEndpoint(),
    dstTarget: makeCloudEndpoint(),
  });
  assert.equal(resA.ok, false);
  assert.equal(resA.state, WAL_STATES.COMMITTED_UNHEALTHY);
  assert.equal(resA.destinationVerified, false);
  assert.equal(
    daemonCalls.some((c) => c.method === 'retireLease' && c.params.opId === 'op-p0-1a' && c.params.unfreeze === true),
    false,
    'committed timeout MUST NOT unfreeze local source',
  );
  assert.ok(
    daemonCalls.some((c) => c.method === 'commitPlacement' && c.params.opId === 'op-p0-1a' && c.params.state === 'REMOTE_OWNED'),
    'committed timeout MUST persist REMOTE_OWNED',
  );

  // Case B: commitSwitch throws AND getSwitchStatus is unreachable -> fail closed to CONFIRMING, NEVER unfreeze!
  const { provider: unreachableProvider } = makeMockProvider({
    commitSwitch: async () => { throw new Error('ECONNRESET'); },
    getSwitchStatus: async () => { throw new Error('ECONNREFUSED'); },
  });
  const engineB = createTransferEngine({
    wal,
    daemonBridge: bridge,
    primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: () => ({ provider: unreachableProvider, reqCtx: { accessToken: 'tok', spaceId: 'space-1' } }),
  });
  const resB = await engineB.startTransfer({
    opId: 'op-p0-1b',
    entityId: 'sess-p0-1b',
    entityKind: 'session',
    srcTarget: makeLocalEndpoint(),
    dstTarget: makeCloudEndpoint(),
  });
  assert.equal(resB.ok, false);
  assert.equal(resB.state, WAL_STATES.CONFIRMING);
  assert.equal(
    daemonCalls.some((c) => c.method === 'retireLease' && c.params.opId === 'op-p0-1b' && c.params.unfreeze === true),
    false,
    'unreachable commit check MUST fail closed without unfreezing',
  );

  // Case C: commitSwitch returns COMMITTED, then daemonBridge.commitPlacement throws -> WAL stays COMMITTED_UNHEALTHY, NEVER rolls back!
  const { bridge: failDaemonBridge, calls: failDaemonCalls } = makeMockDaemonBridge({
    commitPlacement: async () => { throw new Error('DAEMON_RESTARTING'); },
  });
  const { provider: okProvider } = makeMockProvider();
  const engineC = createTransferEngine({
    wal,
    daemonBridge: failDaemonBridge,
    primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: () => ({ provider: okProvider, reqCtx: { accessToken: 'tok', spaceId: 'space-1' } }),
  });
  const resC = await engineC.startTransfer({
    opId: 'op-p0-1c',
    entityId: 'sess-p0-1c',
    entityKind: 'session',
    srcTarget: makeLocalEndpoint(),
    dstTarget: makeCloudEndpoint(),
  });
  assert.equal(resC.ok, false);
  assert.equal(resC.state, WAL_STATES.COMMITTED_UNHEALTHY);
  assert.equal(
    failDaemonCalls.some((c) => c.method === 'retireLease' && c.params.unfreeze === true),
    false,
    'post-commit daemon error MUST NOT trigger pre-commit unfreeze rollback',
  );

  // Case D: Boot reconcile on v1 cloud-to-local STAGED entry where server already COMMITTED -> replays local shadow activation!
  const c2lHome = makeTempDir('p0-1d-');
  const c2lWal = createWalJournal({ dshHome: c2lHome });
  const c2lWorktree = path.join(c2lHome, 'preserved-wt');
  fs.mkdirSync(c2lWorktree, { recursive: true });
  c2lWal.upsertEntry({
    ...resA.entry,
    opId: 'op-c2l-staged',
    entityId: 'sess-c2l-staged',
    direction: 'cloud-to-local',
    srcTarget: resA.entry.dstTarget,
    dstTarget: resA.entry.srcTarget,
    state: WAL_STATES.STAGED,
    v1Receipt: null,
    placementConfirmed: false,
    activationConfirmed: false,
    releaseConfirmed: false,
    nextServerEpoch: null,
    shadowWorktreePath: c2lWorktree,
    activeNonce: null,
    activeNonceStage: null,
  });
  const c2lEngine = createTransferEngine({
    wal: c2lWal,
    daemonBridge: bridge,
    primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: () => ({ provider: committedProvider, reqCtx: { accessToken: 'tok', spaceId: 'space-1' } }),
  });
  const recD = await c2lEngine.reconcileOnBoot();
  assert.equal(recD.outcomes[0].action, 'replayed_local_shadow_activation');
  assert.equal(recD.outcomes[0].nextState, WAL_STATES.COMMITTED_PENDING_HYDRATION);
  assert.equal(fs.existsSync(c2lWorktree), true, 'committed cloud-to-local worktree MUST NOT be deleted');
});

test('P0-2 & P0-3: v2 pre-commit hydration crash rolls back before HANDED_OFF, post-HANDED_OFF activation failure enters CONFIRMING, and v2 boot reconcile never calls v1 getSwitchStatus', async () => {
  const home = makeTempDir('p0-2-');
  const wal = createWalJournal({ dshHome: home });
  const { bridge, calls: daemonCalls } = makeMockDaemonBridge();
  const { provider, calls: providerCalls } = makeMockProvider();
  const v2Caps = { stagedRead: true, handoffCert: true, creditsLedger: true };

  let activateCalls = 0;
  const engine = createTransferEngine({
    ...handoffTransport(),
    wal,
    daemonBridge: bridge,
    primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: () => ({ provider, reqCtx: { accessToken: 'tok', spaceId: 'space-1' } }),
    activateV2Destination: async () => { activateCalls += 1; return { ok: true, activated: true }; },
    onStateChanged: (_entry, ev) => {
      const prompt = /** @type {{ opId?: string, stage?: 'trust_consent' | 'ui_hydrated', nonce?: string } | undefined} */ (ev.pendingPrompt);
      if (prompt?.stage === 'ui_hydrated') {
        setImmediate(() => engine.notifyRendererDisconnected('PRE_COMMIT_CRASH'));
      }
    },
  });

  // 1. Pre-commit renderer crash during AWAITING_HYDRATION_PRE_COMMIT -> rolls back cleanly BEFORE HANDED_OFF!
  const preCrash = await engine.startTransfer({
    opId: 'op-v2-precrash',
    entityId: 'sess-v2-precrash',
    entityKind: 'session',
    srcTarget: makeLocalEndpoint(v2Caps),
    dstTarget: makeCloudEndpoint({ capabilities: v2Caps }),
    estimatedMilliCredits: 400,
  });
  assert.equal(preCrash.ok, false);
  assert.equal(preCrash.state, WAL_STATES.ROLLED_BACK);
  assert.equal(preCrash.destinationVerified, false);
  assert.equal(preCrash.refundReceiptId, 'rcpt-refund-hold-op-v2-precrash');
  assert.equal(activateCalls, 0, 'destination must NEVER activate when pre-commit hydration fails');
  assert.equal(
    daemonCalls.some((c) => c.method === 'commitPlacement' && c.params.opId === 'op-v2-precrash' && c.params.state === 'HANDED_OFF'),
    false,
    'HANDED_OFF must NOT be committed when pre-commit hydration crashes',
  );

  // 2. Post-HANDED_OFF activateV2Destination failure -> transitions cleanly to CONFIRMING (not stuck in HANDED_OFF!)
  let failActivate = true;
  const engine2 = createTransferEngine({
    ...handoffTransport(),
    wal,
    daemonBridge: bridge,
    primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: () => ({ provider, reqCtx: { accessToken: 'tok', spaceId: 'space-1' } }),
    activateV2Destination: async () => {
      activateCalls += 1;
      if (failActivate) throw new Error('DST_TEMP_UNREACHABLE');
      return { ok: true, activated: true };
    },
    onStateChanged: (_entry, ev) => {
      const prompt = /** @type {{ opId?: string, stage?: 'trust_consent' | 'ui_hydrated', nonce?: string } | undefined} */ (ev.pendingPrompt);
      if (prompt?.stage === 'ui_hydrated' && prompt.opId && prompt.nonce) {
        setImmediate(() => engine2.respondTransfer({ opId: prompt.opId, stage: 'ui_hydrated', nonce: prompt.nonce, hydrated: true }));
      }
    },
  });

  const confirmingRes = await engine2.startTransfer({
    opId: 'op-v2-confirming',
    entityId: 'sess-v2-confirming',
    entityKind: 'session',
    srcTarget: makeLocalEndpoint(v2Caps),
    dstTarget: makeCloudEndpoint({ capabilities: v2Caps }),
  });
  assert.equal(confirmingRes.ok, false);
  assert.equal(confirmingRes.state, WAL_STATES.CONFIRMING);
  assert.equal(confirmingRes.destinationVerified, false);

  // 3. P0-3: Boot reconcile on v2 CONFIRMING entry must replay activateV2Destination and NEVER call v1 getSwitchStatus!
  providerCalls.length = 0;
  failActivate = false;
  const rec = await engine2.reconcileOnBoot();
  assert.equal(rec.outcomes.length, 1);
  assert.equal(rec.outcomes[0].action, 'v2_replayed_handoff');
  assert.equal(rec.outcomes[0].nextState, WAL_STATES.COMMITTED_PENDING_HYDRATION);
  assert.equal(
    providerCalls.some((c) => c.method === 'getSwitchStatus'),
    false,
    'v2 boot reconciliation MUST NOT fall into v1 getSwitchStatus path',
  );
});

test('P1-7: worktree-landing blocks symlink-dir overlay escape, cleans wt-* holder dir, and cloud-to-local fork + minFencingGeneration enforce security', async () => {
  const root = makeTempDir('p1-7-');
  const repoDir = path.join(root, 'repo');
  const wtBase = path.join(root, 'worktrees');
  const outsideDir = path.join(root, 'outside-secret');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  // Track a symlink directory pointing outside the repo
  fs.symlinkSync(outsideDir, path.join(repoDir, 'escape-link'));
  execFileSync('git', ['add', 'escape-link'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'add symlink dir'], { cwd: repoDir, stdio: 'ignore' });
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

  await assert.rejects(
    () => materializeWorktree({
      repoDir,
      worktreeBaseDir: wtBase,
      opId: 'op-symlink-escape',
      baseCommit: headSha,
      overlayEntries: [{ path: 'escape-link/pwned.txt', content: Buffer.from('escaped', 'utf8') }],
      diskMarginBytes: 0,
    }),
    { code: 'WORKTREE_SYMLINK_ESCAPE' },
  );
  assert.equal(fs.existsSync(path.join(outsideDir, 'pwned.txt')), false, 'overlay MUST NOT escape through tracked symlink dir');

  // Verify rollbackWorktree removes empty wt-* holder directory
  const cleanWt = await materializeWorktree({
    repoDir,
    worktreeBaseDir: wtBase,
    opId: 'op-clean-holder',
    baseCommit: headSha,
    diskMarginBytes: 0,
  });
  const holderDir = path.dirname(cleanWt.worktreePath);
  assert.equal(fs.existsSync(holderDir), true);
  rollbackWorktree({ repoDir, worktreePath: cleanWt.worktreePath, branchName: cleanWt.branchName });
  assert.equal(fs.existsSync(holderDir), false, 'rollbackWorktree must remove empty wt-* holder dir');

  // Verify cloud-to-local bundle unpack rejects stale fencingGeneration <= entry.localGen
  const wal = createWalJournal({ dshHome: makeTempDir('c2l-gen-') });
  const { bridge } = makeMockDaemonBridge();
  const { provider } = makeMockProvider();
  const kp = crypto.generateKeyPairSync('ed25519');
  const engineWithKey = createTransferEngine({
    wal,
    daemonBridge: bridge,
    primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: () => ({ provider, reqCtx: { accessToken: 'tok', spaceId: 'space-1' } }),
    signingKeyPair: { privateKey: kp.privateKey, publicKey: kp.publicKey, keyId: 'k-stale' },
    exportFromCloud: async (entry) => {
      const staleBundle = await packBundleV2({
        opId: entry.opId,
        entityKind: 'session',
        entityId: entry.entityId,
        srcNodeId: entry.srcTarget.nodeId,
        dstNodeId: entry.dstTarget.nodeId,
        fencingGeneration: 3, // stale! entry.localGen is 3, so minFencingGeneration must be 4
        workspace: { isGit: false, entries: [] },
        session: { sessionId: entry.entityId, throughSeq: 1, jsonl: '{}' },
      }, { signingPrivateKey: kp.privateKey, signingKeyId: 'k-stale' });
      return {
        snapshot: {},
        rootDigest: staleBundle.rootDigest,
        bundle: { dsseEnvelope: staleBundle.dsseEnvelope, chunks: staleBundle.chunks },
      };
    },
  });
  const staleRes = await engineWithKey.startTransfer({
    opId: 'op-stale-gen',
    entityId: 'sess-stale-gen',
    entityKind: 'session',
    localGen: 3,
    srcTarget: makeCloudEndpoint(),
    dstTarget: makeLocalEndpoint(),
  });
  assert.equal(staleRes.ok, false);
  assert.equal(staleRes.code, 'DSSE_STALE_GENERATION');

  // Verify cloud-to-local forceTakeoverFork sets REMOTE_OWNED owner to srcTarget (cloud) + invokes onV2Mutation!
  let mutations = 0;
  const { bridge: forkBridge, calls: forkCalls } = makeMockDaemonBridge();
  const forkWal = createWalJournal({ dshHome: makeTempDir('c2l-fork-') });
  const forkEngine = createTransferEngine({
    wal: forkWal,
    daemonBridge: forkBridge,
    primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: () => ({ provider, reqCtx: { accessToken: 'tok', spaceId: 'space-1' } }),
    onV2Mutation: () => { mutations += 1; },
  });
  const baseEntry = wal.getEntry('op-stale-gen');
  assert.ok(baseEntry);
  forkWal.upsertEntry({
    ...baseEntry,
    opId: 'op-c2l-fork',
    entityId: 'bot-c2l',
    entityKind: 'bot',
    direction: 'cloud-to-local',
    state: WAL_STATES.COMMITTED_UNHEALTHY,
  });
  const forkOut = await forkEngine.recoverTransfer({ opId: 'op-c2l-fork', action: 'forceTakeoverFork' });
  assert.equal(forkOut.ok, true);
  assert.equal(forkOut.originalRemoteOwnerNodeId, 'cloud:primaryhash:space-1');
  assert.equal(mutations, 1, 'forceTakeoverFork must invoke onV2Mutation watermark hook');
  assert.ok(
    forkCalls.some((c) => c.method === 'commitPlacement' && c.params.state === 'REMOTE_OWNED' && c.params.ownerNodeId === 'cloud:primaryhash:space-1'),
  );
});

test('commercial backend: async token refresh, zero-modal model fallback, empty-catalog error, and activation backoff deadline', async () => {
  // 1. Async resolveCloudAccess refreshes expired token + zero-modal local-to-cloud model fallback remaps cleanly
  const home = makeTempDir('commercial-l2c-');
  const wal = createWalJournal({ dshHome: home });
  const { bridge } = makeMockDaemonBridge({
    freezeEntity: async (params) => ({
      ok: true,
      localGen: 2,
      snapshot: {
        session: {
          sessionId: String(params.entityId),
          throughSeq: 0,
          jsonl: JSON.stringify({ seq: 0, time: 100, type: 'model/selection', data: { provider: 'local-ollama', model: 'qwen-local' } }) + '\n',
        },
      },
    }),
  });
  let preparedPayload = null;
  let sealedDigest = '';
  let accessResolves = 0;
  let seenToken = null;
  const scopedCaps = { protocolVersion: 1, executionSwitches: true, stagedRead: true, bots: false };
  const { provider: baseProvider } = makeMockProvider({
    probeSpace: async (ctx) => {
      seenToken = ctx.accessToken;
      return {
        state: 'ready',
        compatible: true,
        modelCatalogReady: true,
        capabilities: scopedCaps,
        defaultModelId: 'wisle-cloud/deepseek-v3',
        modelIds: ['wisle-cloud/deepseek-v3', 'wisle-cloud/deepseek-r1'],
      };
    },
    prepareSwitch: async (_ctx, payload) => {
      preparedPayload = payload;
      return {
        opId: payload.opId,
        status: 'PREPARED',
        rootDigest: payload.rootDigest,
        preallocatedTargetIds: { rawSessionId: 'cloud-native-1' },
        sourceEpoch: 3,
        verifiedReceipt: {
          ok: true,
          verified: true,
          operationId: payload.opId,
          staged: true,
          rootDigest: payload.rootDigest,
          rawSessionId: 'cloud-native-1',
          cwd: '/workspace',
          targetMode: 'cloud-sandbox',
          targetInstanceId: 'inst-cloud-1',
          eventCount: payload.bundle.manifest.eventsDigest.eventCount,
          attachmentCount: 0,
        },
      };
    },
    commitSwitch: async (_ctx, opId) => ({
      opId,
      status: 'COMMITTED',
      spaceId: 'space-1',
      resourceId: 'sess-auto-model',
      resourceKind: 'session',
      sourceEpoch: 3,
      serverEpoch: 4,
      rootDigest: sealedDigest,
      verifiedReceipt: { verified: true, rawSessionId: 'cloud-native-1', rootDigest: sealedDigest },
      activation: { status: 'activated' },
    }),
  });
  const provider = {
    ...baseProvider,
    createSwitch: async (_ctx, req) => ({
      opId: req.operationId,
      status: 'REQUESTED',
      spaceId: 'space-1',
      resourceKind: req.resourceKind,
      resourceId: req.resourceId,
      sourceEpoch: 3,
      preallocatedTargetIds: { rawSessionId: 'cloud-native-1' },
    }),
    abortSwitch: async (_ctx, opId) => ({ opId, status: 'ABORTED' }),
    exportSession: async () => assert.fail('exportSession unused on local-to-cloud'),
    sealSwitch: async (_ctx, opId, body) => {
      sealedDigest = body.rootDigest;
      return {
        opId,
        status: 'SEALED',
        rootDigest: body.rootDigest,
        preallocatedTargetIds: { rawSessionId: 'cloud-native-1' },
        sourceEpoch: 3,
      };
    },
    getSessionReady: async () => ({
      ready: true,
      state: 'ready',
      rootDigest: sealedDigest,
      appliedSeq: 1,
      botStateReady: true,
      modelSelection: { provider: 'wisle-cloud', model: 'deepseek-v3' },
    }),
  };

  const engine = createTransferEngine({
    wal,
    daemonBridge: bridge,
    primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: async () => {
      accessResolves += 1;
      await new Promise((r) => setTimeout(r, 2));
      return { provider, reqCtx: { accessToken: `fresh-tok-${accessResolves}`, spaceId: 'space-1' } };
    },
    activationRetryDelayMs: 5,
    onStateChanged: (_entry, ev) => {
      const prompt = /** @type {{ opId?: string, stage?: string, nonce?: string, targetKey?: string, clientSessionKey?: string, targetThroughSeq?: number } | undefined} */ (ev.pendingPrompt);
      if (prompt?.stage === 'ui_hydrated' && prompt.opId && prompt.nonce) {
        setImmediate(() => engine.respondTransfer({
          opId: prompt.opId,
          stage: 'ui_hydrated',
          nonce: prompt.nonce,
          hydrated: true,
          targetKey: prompt.targetKey,
          clientSessionKey: prompt.clientSessionKey,
          appliedSeq: prompt.targetThroughSeq,
          resolvedModelId: 'wisle-cloud/deepseek-v3',
        }));
      }
    },
  });

  const res = await engine.startTransfer({
    opId: 'op-auto-model',
    entityId: 'sess-auto-model',
    entityKind: 'session',
    srcTarget: makeLocalEndpoint(),
    dstTarget: makeCloudEndpoint({ capabilities: scopedCaps }),
  });
  assert.equal(res.ok, true, `${res.code}: ${res.message || res.error || ''}`);
  assert.match(String(seenToken), /^fresh-tok-\d+$/);
  assert.ok(accessResolves >= 1);
  // Source had local-ollama/qwen-local; cloud only had wisle-cloud/deepseek-v3 & r1 -> auto-remapped to default!
  assert.ok(preparedPayload, 'scoped prepareSwitch must receive the remapped portable bundle');
  assert.deepEqual(preparedPayload.bundle.manifest.modelContext, { provider: 'wisle-cloud', model: 'deepseek-v3' });
  assert.equal(preparedPayload.bundle.manifest.eventsDigest.lastSeq, 1, 'synthetic model/selection advances lastSeq from 0 -> 1');
  assert.equal(
    preparedPayload.bundle.manifest.eventsDigest.lastSeq,
    res.entry.targetThroughSeq,
    'synthetic model/selection must keep eventsDigest.lastSeq and entry.targetThroughSeq aligned',
  );

  // 2. Destination advertising 0 models fails cleanly with TARGET_MODEL_UNAVAILABLE
  const emptyWal = createWalJournal({ dshHome: makeTempDir('commercial-empty-models-') });
  const { provider: emptyBase } = makeMockProvider({
    probeSpace: async () => ({
      state: 'ready', compatible: true, modelCatalogReady: true, capabilities: scopedCaps, modelIds: [],
    }),
  });
  const emptyProvider = {
    ...emptyBase,
    createSwitch: async () => assert.fail('must fail before createSwitch when destination has 0 models'),
    sealSwitch: async () => assert.fail('unused'),
    abortSwitch: async () => ({ status: 'ABORTED' }),
    getSessionReady: async () => assert.fail('unused'),
    exportSession: async () => assert.fail('unused'),
  };
  const emptyEngine = createTransferEngine({
    wal: emptyWal,
    daemonBridge: bridge,
    primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: async () => ({ provider: emptyProvider, reqCtx: { accessToken: 'tok', spaceId: 'space-1' } }),
  });
  const emptyRes = await emptyEngine.startTransfer({
    opId: 'op-no-models',
    entityId: 'sess-no-models',
    entityKind: 'session',
    srcTarget: makeLocalEndpoint(),
    dstTarget: makeCloudEndpoint({ capabilities: scopedCaps }),
  });
  assert.equal(emptyRes.ok, false);
  assert.equal(emptyRes.code, 'TARGET_MODEL_UNAVAILABLE');

  // 3. Cloud-to-local sets allowDefaultFallback: true on ui_hydrated prompt
  let sawAllowFallback = false;
  const c2lWal = createWalJournal({ dshHome: makeTempDir('commercial-c2l-fb-') });
  const { provider: c2lProvider } = makeMockProvider({
    commitSwitch: async (_ctx, opId) => ({
      opId, status: 'COMMITTED', serverEpoch: 4, activation: { status: 'not-required' },
    }),
  });
  const c2lEngine = createTransferEngine({
    wal: c2lWal,
    daemonBridge: bridge,
    primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: async () => ({ provider: c2lProvider, reqCtx: { accessToken: 'tok', spaceId: 'space-1' } }),
    exportFromCloud: async (entry) => createSessionExport(entry.entityId, entry.srcTarget.spaceId, entry.opId),
    onStateChanged: (_entry, ev) => {
      const prompt = /** @type {{ opId?: string, stage?: string, nonce?: string, allowDefaultFallback?: boolean } | undefined} */ (ev.pendingPrompt);
      if (prompt?.stage === 'ui_hydrated' && prompt.opId && prompt.nonce) {
        sawAllowFallback = prompt.allowDefaultFallback === true;
        setImmediate(() => c2lEngine.respondTransfer({ opId: prompt.opId, stage: 'ui_hydrated', nonce: prompt.nonce, hydrated: true }));
      }
    },
  });
  const c2lRes = await c2lEngine.startTransfer({
    opId: 'op-c2l-fb',
    entityId: 'sess-c2l-fb',
    entityKind: 'session',
    srcTarget: makeCloudEndpoint(),
    dstTarget: makeLocalEndpoint(),
  });
  assert.equal(c2lRes.ok, true);
  assert.equal(sawAllowFallback, true, 'cloud-to-local hydration prompt must allow local default model fallback');

  // 4. Activation backoff respects fast configurable deadlineMs and aborts cleanly on signal
  let commitAttempts = 0;
  const deadlineWal = createWalJournal({ dshHome: makeTempDir('commercial-act-deadline-') });
  const { provider: slowProvider } = makeMockProvider({
    commitSwitch: async (_ctx, opId) => {
      commitAttempts += 1;
      return { opId, status: 'COMMITTED', serverEpoch: 1, activation: { status: 'pending' } };
    },
  });
  const deadlineEngine = createTransferEngine({
    wal: deadlineWal,
    daemonBridge: bridge,
    primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: async () => ({ provider: slowProvider, reqCtx: { accessToken: 'tok', spaceId: 'space-1' } }),
    activationDeadlineMs: 40,
    activationRetryDelayMs: 10,
    activationMaxRetryDelayMs: 20,
    activationMaxAttempts: 20,
  });
  const deadlineRes = await deadlineEngine.startTransfer({
    opId: 'op-act-deadline',
    entityId: 'sess-act-deadline',
    entityKind: 'session',
    srcTarget: makeLocalEndpoint(),
    dstTarget: makeCloudEndpoint(),
  });
  assert.equal(deadlineRes.ok, false);
  assert.equal(deadlineRes.state, WAL_STATES.COMMITTED_UNHEALTHY);
  assert.ok(commitAttempts >= 2 && commitAttempts <= 10, `expected deadline-bounded retries, got ${commitAttempts}`);

  // 5. P2: Blank local session (no model/selection event) assigns destination default model cleanly in one pack pass
  const blankWal = createWalJournal({ dshHome: makeTempDir('commercial-blank-model-') });
  const blankBridge = createDaemonPlacementBridge({
    rpcTransport: async (method, params) => {
      if (method === 'freezeEntity') {
        const blankEvent = { seq: 0, time: 100, type: 'user/message', surfaceOp: 'append', data: { text: 'blank session' } };
        return {
          ok: true,
          localGen: 0,
          snapshot: {
            session: {
              sessionId: params.entityId,
              throughSeq: 0,
              jsonl: JSON.stringify(blankEvent) + '\n',
            },
          },
        };
      }
      if (method === 'commitPlacement') return { ok: true, localGen: 1, state: 'REMOTE_OWNED' };
      return { ok: true };
    },
  });
  let blankPrepared = null;
  let blankSealedDigest = null;
  const { provider: blankBase } = makeMockProvider({
    probeSpace: async () => ({
      state: 'ready',
      compatible: true,
      modelCatalogReady: true,
      capabilities: scopedCaps,
      modelIds: ['wisle-cloud/deepseek-r1', 'wisle-cloud/deepseek-v3'],
      defaultModelId: 'wisle-cloud/deepseek-v3',
    }),
    prepareSwitch: async (_ctx, payload) => {
      blankPrepared = payload;
      return {
        opId: payload.opId,
        status: 'PREPARED',
        rootDigest: payload.rootDigest,
        preallocatedTargetIds: { rawSessionId: 'cloud-blank-1' },
        sourceEpoch: 3,
        verifiedReceipt: {
          ok: true,
          verified: true,
          operationId: payload.opId,
          staged: true,
          rootDigest: payload.rootDigest,
          rawSessionId: 'cloud-blank-1',
          cwd: '/workspace',
          targetMode: 'cloud-sandbox',
          targetInstanceId: 'inst-cloud-1',
          eventCount: payload.bundle.manifest.eventsDigest.eventCount,
          attachmentCount: 0,
        },
      };
    },
    commitSwitch: async (_ctx, opId) => ({
      opId,
      status: 'COMMITTED',
      spaceId: 'space-1',
      resourceId: 'sess-blank-model',
      resourceKind: 'session',
      sourceEpoch: 3,
      serverEpoch: 4,
      rootDigest: blankSealedDigest,
      verifiedReceipt: { verified: true, rawSessionId: 'cloud-blank-1', rootDigest: blankSealedDigest },
      activation: { status: 'activated' },
    }),
  });
  const blankProvider = {
    ...blankBase,
    createSwitch: async (_ctx, req) => ({
      opId: req.operationId,
      status: 'REQUESTED',
      spaceId: 'space-1',
      resourceKind: req.resourceKind,
      resourceId: req.resourceId,
      sourceEpoch: 3,
      preallocatedTargetIds: { rawSessionId: 'cloud-blank-1' },
    }),
    sealSwitch: async (_ctx, opId, body) => {
      blankSealedDigest = body.rootDigest;
      return {
        opId,
        status: 'SEALED',
        rootDigest: body.rootDigest,
        preallocatedTargetIds: { rawSessionId: 'cloud-blank-1' },
        sourceEpoch: 3,
      };
    },
    abortSwitch: async (_ctx, opId) => ({ opId, status: 'ABORTED' }),
    getSessionReady: async () => ({
      ready: true,
      state: 'ready',
      rootDigest: blankSealedDigest,
      appliedSeq: 1,
      botStateReady: true,
      modelSelection: { provider: 'wisle-cloud', model: 'deepseek-v3' },
    }),
    exportSession: async () => assert.fail('unused'),
  };
  const blankEngine = createTransferEngine({
    wal: blankWal,
    daemonBridge: blankBridge,
    primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: async () => ({ provider: blankProvider, reqCtx: { accessToken: 'tok', spaceId: 'space-1' } }),
    onStateChanged: (_entry, ev) => {
      const prompt = /** @type {{ opId?: string, stage?: string, nonce?: string, targetKey?: string, clientSessionKey?: string, targetThroughSeq?: number } | undefined} */ (ev.pendingPrompt);
      if (prompt?.stage === 'ui_hydrated' && prompt.opId && prompt.nonce) {
        setImmediate(() => blankEngine.respondTransfer({
          opId: prompt.opId,
          stage: 'ui_hydrated',
          nonce: prompt.nonce,
          hydrated: true,
          targetKey: prompt.targetKey,
          clientSessionKey: prompt.clientSessionKey,
          appliedSeq: prompt.targetThroughSeq,
          resolvedModelId: 'wisle-cloud/deepseek-v3',
        }));
      }
    },
  });
  const blankRes = await blankEngine.startTransfer({
    opId: 'op-blank-session',
    entityId: 'sess-blank-model',
    entityKind: 'session',
    srcTarget: makeLocalEndpoint(),
    dstTarget: makeCloudEndpoint({ capabilities: scopedCaps }),
  });
  assert.equal(blankRes.ok, true, `${blankRes.code}: ${blankRes.message || blankRes.error || ''}`);
  assert.ok(blankPrepared);
  assert.deepEqual(blankPrepared.bundle.manifest.modelContext, { provider: 'wisle-cloud', model: 'deepseek-v3' });
  assert.equal(blankPrepared.bundle.manifest.eventsDigest.lastSeq, 1);
});

test('4C.1: post-requireCloud cancel aborts before entering WAL_STATES.COMMITTING or calling commitSwitch', async () => {
  const home = makeTempDir('post-auth-cancel-');
  const wal = createWalJournal({ dshHome: home });
  const { bridge } = makeMockDaemonBridge();
  const seenStates = [];
  let commitCalls = 0;
  let stagedSeen = false;
  let commitAuthEntered = false;
  const gate = Promise.withResolvers();
  const { provider } = makeMockProvider({
    commitSwitch: async () => {
      commitCalls += 1;
      return assert.fail('commitSwitch must never run after post-auth-fetch cancellation');
    },
  });
  let engine;
  engine = createTransferEngine({
    wal,
    daemonBridge: bridge,
    primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: async () => {
      if (stagedSeen) {
        commitAuthEntered = true;
        await gate.promise;
      }
      return { provider, reqCtx: { accessToken: 'tok-fresh', spaceId: 'space-1' } };
    },
    onStateChanged: (entry) => {
      seenStates.push(entry.state);
      if (entry.state === WAL_STATES.STAGED && !stagedSeen) {
        stagedSeen = true;
        setImmediate(() => {
          assert.equal(commitAuthEntered, true, 'must cancel during commitSwitch requireCloud await');
          engine.cancelTransfer('op-cancel-post-auth');
          gate.resolve();
        });
      }
    },
  });

  const res = await engine.startTransfer({
    opId: 'op-cancel-post-auth',
    entityId: 'sess-cancel-post-auth',
    entityKind: 'session',
    srcTarget: makeLocalEndpoint(),
    dstTarget: makeCloudEndpoint(),
  });

  assert.equal(res.ok, false);
  assert.equal(res.state, WAL_STATES.ROLLED_BACK);
  assert.equal(res.code, 'TRANSFER_CANCELLED');
  assert.equal(seenStates.includes(WAL_STATES.COMMITTING), false, 'must NOT enter COMMITTING after abort');
  assert.equal(commitCalls, 0, 'must NOT invoke provider.commitSwitch after abort');
});

test('4C.2: Local -> Cloud wakes sleeping runtime before AWAITING_HYDRATION_PRE_COMMIT and on explicit retry, never on boot or Cloud -> Local', async () => {
  const home = makeTempDir('wake-before-hyd-');
  const wal = createWalJournal({ dshHome: home });
  const { bridge } = makeMockDaemonBridge();
  const order = [];
  let awake = false;
  const v2Caps = { stagedRead: true, handoffCert: true, creditsLedger: true };
  const { provider } = makeMockProvider({
    probeSpace: async () => {
      order.push(`probe:${awake ? 'ready' : 'sleeping'}`);
      return awake
        ? { state: 'ready', compatible: true, modelCatalogReady: true, protocolVersion: 2 }
        : { state: 'waiting', compatible: true, reasonCode: 'RUNTIME_SLEEPING' };
    },
    ensureRuntimeAwake: async () => {
      order.push('wake');
      awake = true;
      return { state: 'running' };
    },
  });
  let engine;
  engine = createTransferEngine({
    ...handoffTransport(),
    wal,
    daemonBridge: bridge,
    primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: async () => ({ provider, reqCtx: { accessToken: 'tok', spaceId: 'space-1' } }),
    onStateChanged: (entry, ev) => {
      if (entry.state === WAL_STATES.AWAITING_HYDRATION_PRE_COMMIT) order.push('awaiting_pre_commit');
      const prompt = /** @type {{ opId?: string, stage?: string, nonce?: string } | undefined} */ (ev.pendingPrompt);
      if (prompt?.stage === 'ui_hydrated' && prompt.opId && prompt.nonce) {
        order.push('prompt_ui_hydrated');
        setImmediate(() => engine.respondTransfer({ opId: prompt.opId, stage: 'ui_hydrated', nonce: prompt.nonce, hydrated: true }));
      }
    },
  });

  // 1. v2 Local -> Cloud wakes BEFORE AWAITING_HYDRATION_PRE_COMMIT / 30s ui_hydrated timer
  const res = await engine.startTransfer({
    opId: 'op-v2-wake-order',
    entityId: 'sess-v2-wake',
    entityKind: 'session',
    srcTarget: makeLocalEndpoint(v2Caps),
    dstTarget: makeCloudEndpoint({ capabilities: v2Caps }),
  });
  assert.equal(res.ok, true);
  const wakeIdx = order.indexOf('wake');
  const hydIdx = order.indexOf('awaiting_pre_commit');
  assert.ok(wakeIdx >= 0 && hydIdx > wakeIdx, `wake (${wakeIdx}) must precede AWAITING_HYDRATION_PRE_COMMIT (${hydIdx}): ${order.join(' -> ')}`);

  // 2. Explicit retryActivation wakes sleeping Local -> Cloud before fresh ui_hydrated prompt; boot reconcile does NOT wake
  const retryWal = createWalJournal({ dshHome: makeTempDir('retry-wake-') });
  const retryOrder = [];
  let retryAwake = false;
  let crashOnce = true;
  const { provider: retryProvider } = makeMockProvider({
    probeSpace: async () => {
      retryOrder.push(`probe:${retryAwake ? 'ready' : 'sleeping'}`);
      return retryAwake
        ? { state: 'ready', compatible: true, modelCatalogReady: true, protocolVersion: 2 }
        : { state: 'waiting', compatible: true, reasonCode: 'RUNTIME_SLEEPING' };
    },
    ensureRuntimeAwake: async () => {
      retryOrder.push('wake');
      retryAwake = true;
      return { state: 'running' };
    },
  });
  let retryEngine;
  retryEngine = createTransferEngine({
    wal: retryWal,
    daemonBridge: bridge,
    primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: async () => ({ provider: retryProvider, reqCtx: { accessToken: 'tok', spaceId: 'space-1' } }),
    onStateChanged: (_entry, ev) => {
      const prompt = /** @type {{ opId?: string, stage?: string, nonce?: string } | undefined} */ (ev.pendingPrompt);
      if (prompt?.stage === 'ui_hydrated' && prompt.opId && prompt.nonce) {
        retryOrder.push('prompt_ui_hydrated');
        if (crashOnce) {
          crashOnce = false;
          setImmediate(() => retryEngine.notifyRendererDisconnected('CRASH'));
        } else {
          setImmediate(() => retryEngine.respondTransfer({ opId: prompt.opId, stage: 'ui_hydrated', nonce: prompt.nonce, hydrated: true }));
        }
      }
    },
  });
  retryAwake = true;
  const first = await retryEngine.startTransfer({
    opId: 'op-retry-wake',
    entityId: 'sess-retry-wake',
    entityKind: 'session',
    srcTarget: makeLocalEndpoint(),
    dstTarget: makeCloudEndpoint(),
  });
  assert.equal(first.state, WAL_STATES.COMMITTED_PENDING_HYDRATION);

  // Put cloud back to sleep; boot reconciliation MUST NOT wake.
  retryAwake = false;
  retryOrder.length = 0;
  await retryEngine.reconcileOnBoot();
  assert.equal(retryOrder.includes('wake'), false, 'boot reconcile must NOT wake cloud runtime');

  // Explicit retryActivation wakes before probe & fresh ui_hydrated prompt.
  retryOrder.length = 0;
  const retried = await retryEngine.recoverTransfer({ opId: 'op-retry-wake', action: 'retryActivation' });
  assert.equal(retried.ok, true);
  assert.ok(retryOrder.indexOf('wake') >= 0 && retryOrder.indexOf('wake') < retryOrder.indexOf('prompt_ui_hydrated'), retryOrder.join(' -> '));

  // 3. Hard Invariant 1: Cloud -> Local coldExport NEVER wakes runtime.
  let c2lWakes = 0;
  const { provider: c2lProvider } = makeMockProvider({
    ensureRuntimeAwake: async () => { c2lWakes += 1; return { state: 'running' }; },
    commitSwitch: async (_ctx, opId) => ({ opId, status: 'COMMITTED', serverEpoch: 4, activation: { status: 'not-required' } }),
  });
  const c2lEngine = createTransferEngine({
    wal: createWalJournal({ dshHome: makeTempDir('c2l-no-wake-') }),
    daemonBridge: bridge,
    primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: async () => ({ provider: c2lProvider, reqCtx: { accessToken: 'tok', spaceId: 'space-1' } }),
    exportFromCloud: async (entry) => createSessionExport(entry.entityId, entry.srcTarget.spaceId, entry.opId),
    onStateChanged: (_entry, ev) => {
      const prompt = /** @type {{ opId?: string, stage?: string, nonce?: string } | undefined} */ (ev.pendingPrompt);
      if (prompt?.stage === 'ui_hydrated' && prompt.opId && prompt.nonce) {
        setImmediate(() => c2lEngine.respondTransfer({ opId: prompt.opId, stage: 'ui_hydrated', nonce: prompt.nonce, hydrated: true }));
      }
    },
  });
  const c2lRes = await c2lEngine.startTransfer({
    opId: 'op-c2l-no-wake',
    entityId: 'sess-c2l-no-wake',
    entityKind: 'session',
    srcTarget: makeCloudEndpoint(),
    dstTarget: makeLocalEndpoint(),
    coldExport: true,
  });
  assert.equal(c2lRes.ok, true);
  assert.equal(c2lWakes, 0, 'Cloud -> Local coldExport must NEVER wake cloud');
});

test('R1: boot-deferred v1 local-to-cloud enters CONFIRMING with 0 wakes across repeated boots and completes on explicit retryActivation', async () => {
  const home = makeTempDir('r1-boot-confirming-');
  const wal = createWalJournal({ dshHome: home });
  const { bridge } = makeMockDaemonBridge();
  let wakes = 0;
  let commitActivated = false;
  const { provider } = makeMockProvider({
    ensureRuntimeAwake: async () => { wakes += 1; return { state: 'running' }; },
    commitSwitch: async (_ctx, opId) => ({
      opId,
      status: 'COMMITTED',
      serverEpoch: 4,
      activation: { status: commitActivated ? 'activated' : 'pending' },
    }),
  });
  const now = Date.now();
  const rootDigest = crypto.createHash('sha256').update('r1-boot-digest').digest('hex');
  wal.upsertEntry({
    opId: 'op-r1-deferred',
    entityId: 'sess-r1-deferred',
    entityKind: 'session',
    direction: 'local-to-cloud',
    protocolMode: 'v1',
    srcTarget: { ...makeLocalEndpoint(), targetKey: 'local', trustTier: 'T0_LOCAL' },
    dstTarget: { ...makeCloudEndpoint(), targetKey: 'a'.repeat(64), trustTier: 'T1_MANAGED_CLOUD' },
    localGen: 2,
    nextLocalGen: 3,
    serverEpoch: 3,
    nextServerEpoch: 4,
    state: WAL_STATES.COMMITTED,
    rootDigest,
    placementConfirmed: true,
    activationConfirmed: false,
    v1Receipt: {
      ...buildV1AuthorityReceipt({
        origin: 'https://cloud.wisle.ai',
        spaceId: 'space-1',
        opId: 'op-r1-deferred',
        terminalState: 'COMMITTED',
        serverEpoch: 4,
        rootDigest,
        receivedAtMs: now,
      }),
      activation: { status: 'pending' },
    },
    createdAtMs: now,
    updatedAtMs: now,
  });

  let engine;
  engine = createTransferEngine({
    wal,
    daemonBridge: bridge,
    primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: async () => ({ provider, reqCtx: { accessToken: 'tok', spaceId: 'space-1' } }),
    onStateChanged: (_entry, ev) => {
      const prompt = /** @type {{ opId?: string, stage?: string, nonce?: string } | undefined} */ (ev.pendingPrompt);
      if (prompt?.stage === 'ui_hydrated' && prompt.opId && prompt.nonce) {
        setImmediate(() => engine.respondTransfer({ opId: prompt.opId, stage: 'ui_hydrated', nonce: prompt.nonce, hydrated: true }));
      }
    },
  });

  const rec1 = await engine.reconcileOnBoot();
  assert.equal(rec1.outcomes.length, 1);
  assert.equal(rec1.outcomes[0].action, 'activation_deferred');
  assert.equal(rec1.outcomes[0].nextState, WAL_STATES.CONFIRMING);
  assert.equal(wal.getEntry('op-r1-deferred')?.lastErrorCode, 'ACTIVATION_DEFERRED_ON_BOOT');
  assert.equal(wakes, 0);

  // Repeated boot stays CONFIRMING with 0 wakes and preserves WAL lock.
  const rec2 = await engine.reconcileOnBoot();
  assert.equal(rec2.outcomes[0].action, 'activation_deferred');
  assert.equal(rec2.outcomes[0].nextState, WAL_STATES.CONFIRMING);
  assert.equal(wakes, 0);
  assert.ok(wal.findActiveLockForEntity('sess-r1-deferred'));

  // Explicit retryActivation wakes & completes.
  commitActivated = true;
  const retried = await engine.recoverTransfer({ opId: 'op-r1-deferred', action: 'retryActivation' });
  assert.equal(retried.ok, true);
  assert.equal(retried.entry.state, WAL_STATES.COMPLETED);
});

test('loadRemote checks abort immediately after requireCloud before calling getBotPlacement', async () => {
  const { loadRemote } = require('./scoped-switch');
  const ac = new AbortController();
  let getBotPlacementCalls = 0;
  let walTransitions = 0;
  const entry = /** @type {any} */ ({
    opId: 'op-abort-before-bot-placement',
    entityId: 'bot-abort-1',
    entityKind: 'bot',
    direction: 'cloud-to-local',
    srcTarget: { spaceId: 'space-1', connectionId: 'conn-1' },
    cloudRequested: true,
  });
  const ctx = /** @type {any} */ ({
    signal: ac.signal,
    resolveCloudForEntry: async () => {
      ac.abort(new DOMException('aborted after requireCloud', 'AbortError'));
      return {
        provider: {
          getBotPlacement: async () => {
            getBotPlacementCalls += 1;
            return { activeRawSessionId: 'sess-should-not-load' };
          },
        },
        reqCtx: { accessToken: 'tok', spaceId: 'space-1', connectionId: 'conn-1' },
      };
    },
    wal: {
      transition: () => {
        walTransitions += 1;
        return entry;
      },
    },
    emitUpdate: () => {},
  });

  await assert.rejects(() => loadRemote(ctx, entry), { name: 'AbortError' });
  assert.equal(getBotPlacementCalls, 0, 'abort after requireCloud must skip getBotPlacement');
  assert.equal(walTransitions, 0, 'abort after requireCloud must not transition WAL');
});

test('Phase 6B: cloud-to-cloud (awake, cold-export, pre-commit abort, CONFIRMING source retire recovery)', async () => {
  const { canonicalJsonSha256 } = require('../device-tunnel/device-rpc-handler');
  const expectedStates = [
    'PREFLIGHT', 'ROLLING_BACK', 'FREEZING', 'AWAITING_CONSENT', 'FROZEN', 'TRANSFERRING', 'STAGED',
    'VERIFIED', 'AWAITING_HYDRATION_PRE_COMMIT', 'COMMITTING', 'HANDED_OFF', 'COMMITTED', 'ACTIVATING',
    'COMMITTED_PENDING_HYDRATION', 'COMMITTED_UNHEALTHY', 'CONFIRMING', 'COMPLETED', 'ROLLED_BACK',
    'ABORTED', 'FORKED', 'RETURNED',
  ];
  assert.deepEqual(Object.keys(WAL_STATES), expectedStates);
  const c2cCaps = { executionSwitches: true, crossCloudSwitches: true, stagedRead: true, handoffCert: true };
  const makeFullReceipt = (opId, spaceId, rootDigest) => ({
    ok: true, verified: true, operationId: opId, rawSessionId: `dst-${spaceId}`,
    targetMode: 'cloud-sandbox', targetInstanceId: `cloud:inst:${spaceId}`, cwd: '/home/wisle/.dsh/workspace',
    rootDigest, eventCount: 13, attachmentCount: 0,
  });
  const makeC2CCloud = (spaceId, stateRef) => {
    const switches = new Map();
    const calls = [];
    const buildV2Export = (sid, req) => {
      const exp = createSessionExport(sid, spaceId, req.freezeOperationId);
      const v2Digest = canonicalJsonSha256({
        format: 'wisle-portable/2', bundleSha256: exp.wire.bundleSha256, workspaceDigest: null, botDigest: null,
      });
      return { wire: { ...exp.wire, rootDigest: v2Digest, frozen: true, freezeOperationId: req.freezeOperationId }, v2Digest };
    };
    const provider = {
      id: `cloud-${spaceId}`,
      kind: TARGET_KINDS.PRIMARY_CLOUD,
      origin: 'https://cloud.wisle.ai',
      getRuntimeStatus: async () => ({ spaceId, state: stateRef.runtimeState }),
      ensureRuntimeAwake: async () => { calls.push('wake'); stateRef.runtimeState = 'running'; return { spaceId, state: 'running' }; },
      probeSpace: async () => ({
        state: stateRef.runtimeState === 'running' ? 'ready' : 'waiting',
        compatible: true, modelCatalogReady: true, modelIds: ['test/chat'], defaultModelId: 'test/chat',
        capabilities: c2cCaps, reasonCode: stateRef.runtimeState === 'running' ? null : 'RUNTIME_STOPPED',
      }),
      createSwitch: async (_ctx, body) => {
        calls.push(`create:${body.operationId}`);
        switches.set(body.operationId, { opId: body.operationId, status: 'REQUESTED', spaceId, sourceEpoch: 2 });
        return { opId: body.operationId, status: 'REQUESTED', spaceId, sourceEpoch: 2, preallocatedTargetIds: { rawSessionId: `dst-${spaceId}` } };
      },
      exportSession: async (_ctx, sid, req) => {
        calls.push(`export:${sid}`);
        return buildV2Export(sid, req).wire;
      },
      requestColdExport: async (_ctx, _sidSpace, req) => {
        calls.push(`coldExport:${req.sessionId}`);
        const built = buildV2Export(req.sessionId, req);
        return {
          exportId: 'cold-c2c', snapshotDigest: built.v2Digest, downloadUrl: 'inline://cold', sizeBytes: 128,
          expiresAtMs: Date.now() + 60_000, fromColdStorage: true, wakeAvoided: true, billedMilliCredits: 0,
          bundle: built.wire,
        };
      },
      sealSwitch: async (_ctx, opId, body) => {
        calls.push(`seal:${opId}`);
        switches.set(opId, { opId, status: 'SEALED', spaceId, sourceEpoch: 2, rootDigest: body.rootDigest });
        return { opId, status: 'SEALED', spaceId };
      },
      prepareSwitch: async (_ctx, body) => {
        calls.push({ op: 'prepare', opId: body.opId, verifiedReceipt: body.verifiedReceipt });
        const receipt = body.verifiedReceipt || makeFullReceipt(body.opId, spaceId, body.rootDigest);
        switches.set(body.opId, { opId: body.opId, status: 'PREPARED', spaceId, sourceEpoch: 2, rootDigest: body.rootDigest, verifiedReceipt: receipt });
        return { opId: body.opId, status: 'PREPARED', spaceId, verifiedReceipt: receipt };
      },
      getSessionReady: async (_ctx, sid, opts) => {
        calls.push(`ready:${sid}:${opts.stagedRead}`);
        return { sessionId: sid, spaceId, ready: true, state: 'ready', stagedReadVerified: true, modelSelection: { provider: 'test', model: 'chat' }, appliedSeq: 12 };
      },
      commitSwitch: async (_ctx, opId, body) => {
        calls.push(`commit:${opId}`);
        if (stateRef.failCommit) throw Object.assign(new Error('transient retire failure'), { code: 'NETWORK_ERROR' });
        const prev = switches.get(opId);
        const receipt = prev?.verifiedReceipt || makeFullReceipt(opId, spaceId, body?.rootDigest || prev?.rootDigest);
        switches.set(opId, { opId, status: 'COMMITTED', spaceId, serverEpoch: 3, rootDigest: body?.rootDigest || prev?.rootDigest, verifiedReceipt: receipt });
        return { opId, status: 'COMMITTED', spaceId, serverEpoch: 3, verifiedReceipt: receipt };
      },
      getSwitchStatus: async (_ctx, opId) => {
        const rec = switches.get(opId) || { opId, status: 'ABORTED', spaceId };
        if (stateRef.omitStatusReceipt) {
          const { verifiedReceipt: _drop, ...withoutReceipt } = rec;
          return withoutReceipt;
        }
        return rec;
      },
      abortSwitch: async (_ctx, opId) => {
        calls.push(`abort:${opId}`);
        switches.set(opId, { opId, status: 'ABORTED', spaceId });
        return { opId, status: 'ABORTED', spaceId };
      },
    };
    return { provider, calls };
  };

  // 1. Stopped-source cold-export cloud -> cloud: 0 wakes on source, wake destination before hydration, full verifiedReceipt forwarded!
  const srcState = { runtimeState: 'stopped', failCommit: false, omitStatusReceipt: false };
  const dstState = { runtimeState: 'stopped', failCommit: false, omitStatusReceipt: false };
  const src = makeC2CCloud('sp-a', srcState);
  const dst = makeC2CCloud('sp-b', dstState);
  const srcEp = makeCloudEndpoint({ connectionId: 'conn-a', spaceId: 'sp-a', endpointId: 'cloud-sandbox:sp-a', nodeId: 'cloud:a:sp-a', capabilities: c2cCaps });
  const dstEp = makeCloudEndpoint({ connectionId: 'conn-b', spaceId: 'sp-b', endpointId: 'cloud-sandbox:sp-b', nodeId: 'cloud:b:sp-b', capabilities: c2cCaps });
  const wal = createWalJournal({ dshHome: makeTempDir('c2c-cold-') });
  const { bridge } = makeMockDaemonBridge();
  let engine;
  const order = [];
  engine = createTransferEngine({
    wal, daemonBridge: bridge, primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: (target) => ({
      provider: target.spaceId === 'sp-a' ? src.provider : dst.provider,
      reqCtx: { accessToken: 'tok', spaceId: target.spaceId, connectionId: target.connectionId },
    }),
    onStateChanged: (_entry, ev) => {
      if (ev.state === WAL_STATES.AWAITING_HYDRATION_PRE_COMMIT) order.push('await_hydration');
      if (ev.pendingPrompt?.stage === 'ui_hydrated') {
        const p = ev.pendingPrompt;
        setImmediate(() => engine.respondTransfer({
          opId: p.opId, stage: 'ui_hydrated', nonce: p.nonce, hydrated: true,
          targetKey: p.targetKey, clientSessionKey: p.clientSessionKey,
          appliedSeq: p.targetThroughSeq, resolvedModelId: p.model ? `${p.model.provider}/${p.model.model}` : undefined,
        }));
      }
    },
  });
  const okCold = await engine.startTransfer({ opId: 'op-c2c-cold', entityId: 'sess-c2c', entityKind: 'session', srcTarget: srcEp, dstTarget: dstEp });
  assert.equal(okCold.ok, true, okCold.message);
  assert.equal(okCold.state, WAL_STATES.COMPLETED);
  assert.equal(src.calls.includes('wake'), false, 'stopped source MUST NOT be woken');
  assert.ok(src.calls.some((c) => typeof c === 'string' && c.startsWith('coldExport:')));
  assert.ok(dst.calls.includes('wake'), 'destination MUST be woken before hydration');
  const srcPrep = src.calls.find((c) => typeof c === 'object' && c.op === 'prepare' && c.opId === 'op-c2c-cold:src');
  assert.equal(srcPrep?.verifiedReceipt?.verified, true);
  assert.equal(srcPrep?.verifiedReceipt?.operationId, 'op-c2c-cold:dst');
  assert.equal(srcPrep?.verifiedReceipt?.rawSessionId, 'dst-sp-b');
  assert.equal(srcPrep?.verifiedReceipt?.targetMode, 'cloud-sandbox');

  // 2. Transient source retire failure -> CONFIRMING (dst NOT rolled back); missing dst status receipt stays CONFIRMING (DST_RECEIPT_MISSING); present receipt finishes!
  srcState.failCommit = true;
  src.calls.length = 0;
  const partial = await engine.startTransfer({ opId: 'op-c2c-partial', entityId: 'sess-c2c-2', entityKind: 'session', srcTarget: srcEp, dstTarget: dstEp });
  assert.equal(partial.ok, false);
  assert.equal(partial.state, WAL_STATES.CONFIRMING);
  assert.equal(partial.entry.lastErrorCode, 'SOURCE_RETIRE_PENDING');
  assert.equal(partial.entry.placementConfirmed, true);
  assert.equal(src.calls.includes('abort:op-c2c-partial:src'), false, 'must NOT abort after dst committed');
  srcState.failCommit = false;
  srcState.runtimeState = 'stopped';
  dstState.omitStatusReceipt = true;
  const recMissing = await engine.reconcileOnBoot();
  assert.equal(recMissing.outcomes[0].nextState, WAL_STATES.CONFIRMING);
  assert.equal(wal.getEntry('op-c2c-partial')?.lastErrorCode, 'DST_RECEIPT_MISSING');
  dstState.omitStatusReceipt = false;
  src.calls.length = 0;
  const rec = await engine.reconcileOnBoot();
  assert.equal(rec.outcomes[0].nextState, WAL_STATES.COMPLETED);
  assert.equal(src.calls.includes('wake'), false, 'boot recovery must NOT wake stopped source');

  // 3. Pre-commit hydration failure aborts BOTH destination and source cleanly!
  src.calls.length = 0;
  dst.calls.length = 0;
  let rejectEngine;
  rejectEngine = createTransferEngine({
    wal: createWalJournal({ dshHome: makeTempDir('c2c-abort-') }), daemonBridge: bridge, primaryOrigin: 'https://cloud.wisle.ai',
    resolveCloudAccess: (target) => ({
      provider: target.spaceId === 'sp-a' ? src.provider : dst.provider,
      reqCtx: { accessToken: 'tok', spaceId: target.spaceId, connectionId: target.connectionId },
    }),
    onStateChanged: (_entry, ev) => {
      if (ev.pendingPrompt?.stage === 'ui_hydrated') {
        setImmediate(() => rejectEngine.respondTransfer({ opId: ev.pendingPrompt.opId, stage: 'ui_hydrated', nonce: ev.pendingPrompt.nonce, hydrated: false, errorCode: 'UI_HYDRATION_FAILED' }));
      }
    },
  });
  const aborted = await rejectEngine.startTransfer({ opId: 'op-c2c-abort', entityId: 'sess-c2c-3', entityKind: 'session', srcTarget: srcEp, dstTarget: dstEp });
  assert.equal(aborted.ok, false);
  assert.equal(aborted.state, WAL_STATES.ROLLED_BACK);
  assert.ok(dst.calls.includes('abort:op-c2c-abort:dst'));
  assert.ok(src.calls.includes('abort:op-c2c-abort:src'));
});

test('Phase 6B: local<->peer-device enforces placement-service contract, recovery replay, and device-rpc-handler fail-closed guards', async () => {
  const { createDeviceRpcHandler, canonicalJsonSha256, rawJsonSha256 } = require('../device-tunnel/device-rpc-handler');
  const peerCaps = { protocolVersion: 2, stagedRead: true, handoffCert: true, peerDeviceSwitches: true, deviceTunnelRpc: true, createSession: true };
  const localEp = makeLocalEndpoint(peerCaps);
  const peerEp = {
    connectionId: 'dev-peer-1', kind: TARGET_KINDS.PEER_DEVICE, providerId: 'conn-a', endpointId: 'dev-peer-1',
    nodeId: 'mch_' + 'b'.repeat(32), spaceId: 'sp-a', origin: 'https://cloud.wisle.ai', verifiedOwnerPeer: true,
    computeBilling: COMPUTE_BILLING.UNMETERED_USER, modelBilling: MODEL_BILLING.BYOK_UNMETERED, displayName: 'Peer Mac', capabilities: peerCaps,
  };
  /** Faithful double enforcing vendor/dsh-cloud-v2/lib/placement-service.js verifyCommit & freezeEntity rules */
  const makePlacementContractBridge = () => {
    const ops = new Map();
    const calls = [];
    const bridge = createDaemonPlacementBridge({
      rpcTransport: async (method, params) => {
        calls.push({ method, params });
        if (method === 'freezeEntity') {
          const snapshot = {
            session: { sessionId: String(params.entityId), throughSeq: 12, jsonl: '{"seq":1}\n{"seq":12}' },
            attachments: [],
          };
          const snapshotDigest = rawJsonSha256(snapshot);
          ops.set(params.opId, { phase: 'FROZEN', localGen: 2, snapshotDigest, sessionId: String(params.entityId) });
          return { ok: true, localGen: 2, snapshot };
        }
        if (method === 'importShadowSnapshot') {
          assert.match(String(params.rawSessionId || ''), /^[A-Za-z0-9_-]{1,128}$/);
          ops.set(params.opId, {
            phase: 'SHADOW', localGen: 0, rootDigest: params.rootDigest,
            rawSessionId: String(params.rawSessionId), targetInstanceId: String(params.targetInstanceId),
          });
          return { ok: true, nextLocalGen: 1, targetThroughSeq: 12, eventCount: 13, rawSessionId: String(params.rawSessionId) };
        }
        if (method === 'commitPlacement') {
          const op = ops.get(params.opId);
          assert.ok(op, `missing op ${params.opId}`);
          assert.equal(params.localGen, op.localGen + 1, 'localGen must increment by exactly 1');
          if (params.handoffCert) {
            assert.equal(params.state, 'HANDED_OFF', 'handoffCert is ONLY valid with state HANDED_OFF');
            assert.equal(op.phase, 'FROZEN', 'HANDED_OFF requires FROZEN phase');
            assert.equal(params.frozenSnapshotDigest, op.snapshotDigest, 'frozenSnapshotDigest must match raw JSON sha256');
          } else {
            assert.equal(params.state, 'ACTIVE', 'v1Receipt activation requires state ACTIVE');
            assert.equal(op.phase, 'SHADOW', 'ACTIVE requires SHADOW phase');
            assert.equal(params.localShadowActivate, true);
            assert.equal(params.v1Receipt?.kind, 'v1-tls-authority');
            assert.equal(params.v1Receipt?.terminalState, 'COMMITTED');
            assert.equal(params.v1Receipt?.rootDigest, op.rootDigest);
            assert.equal(params.rawSessionId, op.rawSessionId);
            assert.equal(params.ownerNodeId, op.targetInstanceId);
          }
          op.phase = 'COMMITTED';
          return { ok: true, state: params.state, activated: true, rawSessionId: op.rawSessionId || op.sessionId };
        }
        if (method === 'retireLease') {
          const op = ops.get(params.opId);
          if (!params.abortShadow && !params.unfreeze) assert.equal(op?.phase, 'COMMITTED');
          else if (op) op.phase = 'ABORTED';
          return { ok: true };
        }
        return { ok: true };
      },
    });
    return { bridge, calls };
  };

  const { bridge: localBridge, calls: localCalls } = makePlacementContractBridge();
  const { bridge: peerBridge, calls: peerCalls } = makePlacementContractBridge();
  const pair = crypto.generateKeyPairSync('ed25519');
  const peerHandler = createDeviceRpcHandler({
    daemonBridge: peerBridge,
    getLocalNodeId: () => peerEp.nodeId,
    getCurrentUserId: () => 'u1',
    resolveTrustedPublicKey: (id) => (id === localEp.nodeId ? pair.publicKey : null),
  });
  let dropNextPeerCommitReply = false;
  let peerEngine;
  peerEngine = createTransferEngine({
    wal: createWalJournal({ dshHome: makeTempDir('peer-rt-') }), daemonBridge: localBridge,
    primaryOrigin: 'https://cloud.wisle.ai', signingKeyPair: { ...pair, keyId: 'k-local' },
    resolveCloudAccess: () => ({ provider: null, reqCtx: null }),
    dispatchPeerRpc: async (_target, rpc) => {
      const result = await peerHandler({ method: rpc.method, params: rpc.params, rpcId: 'r1', sessionId: null, actorUserId: 'u1', signal: rpc.signal });
      if (dropNextPeerCommitReply && rpc.method === 'transfer.commitPortable' && rpc.params.role === 'destination') {
        dropNextPeerCommitReply = false;
        throw Object.assign(new Error('lost reply after peer commit'), { code: 'NETWORK_ERROR' });
      }
      return { result };
    },
    onStateChanged: (_entry, ev) => {
      if (ev.pendingPrompt?.stage === 'ui_hydrated') {
        const p = ev.pendingPrompt;
        setImmediate(() => peerEngine.respondTransfer({
          opId: p.opId, stage: 'ui_hydrated', nonce: p.nonce, hydrated: true,
          targetKey: p.targetKey, clientSessionKey: p.clientSessionKey,
          appliedSeq: p.targetThroughSeq, resolvedModelId: p.model ? `${p.model.provider}/${p.model.model}` : undefined,
        }));
      }
    },
  });

  // 1. Local -> Peer happy path
  const l2p = await peerEngine.startTransfer({ opId: 'op-l2p', entityId: 'sess-peer-1', entityKind: 'session', srcTarget: localEp, dstTarget: peerEp });
  assert.equal(l2p.ok, true, l2p.message);
  assert.equal(l2p.state, WAL_STATES.COMPLETED);
  assert.ok(peerCalls.some((c) => c.method === 'commitPlacement' && c.params.opId === 'op-l2p' && c.params.state === 'ACTIVE'));
  assert.ok(localCalls.some((c) => c.method === 'commitPlacement' && c.params.opId === 'op-l2p' && c.params.state === 'HANDED_OFF'));

  // 2. Peer -> Local round-trip (uses native remote sessionId & runs post-commit hydration)
  const p2l = await peerEngine.startTransfer({ opId: 'op-p2l', entityId: 'sess-peer-1', entityKind: 'session', sourceNativeSessionId: l2p.entry.targetNativeSessionId, srcTarget: peerEp, dstTarget: localEp });
  assert.equal(p2l.ok, true, p2l.message);
  assert.equal(p2l.state, WAL_STATES.COMPLETED);
  assert.ok(localCalls.some((c) => c.method === 'commitPlacement' && c.params.opId === 'op-p2l' && c.params.state === 'ACTIVE'));
  assert.ok(peerCalls.some((c) => c.method === 'commitPlacement' && c.params.opId === 'op-p2l' && c.params.state === 'HANDED_OFF'));
  const peerFreezeP2L = peerCalls.find((c) => c.method === 'freezeEntity' && c.params.opId === 'op-p2l');
  assert.equal(peerFreezeP2L?.params.entityId, l2p.entry.targetNativeSessionId, 'p2l must freeze native remote sessionId');

  // 3. Lost local->peer commit reply enters CONFIRMING, boot recovery replays idempotent commitPortable & retires local source!
  dropNextPeerCommitReply = true;
  const lost = await peerEngine.startTransfer({ opId: 'op-l2p-lost', entityId: 'sess-peer-lost', entityKind: 'session', srcTarget: localEp, dstTarget: peerEp });
  assert.equal(lost.ok, false);
  assert.equal(lost.state, WAL_STATES.CONFIRMING);
  assert.notEqual(lost.entry.activationConfirmed, true);
  const replayed = await peerEngine.reconcileOnBoot();
  assert.equal(replayed.outcomes[0].nextState, WAL_STATES.COMPLETED);
  assert.ok(localCalls.some((c) => c.method === 'commitPlacement' && c.params.opId === 'op-l2p-lost' && c.params.state === 'HANDED_OFF'));

  // 4. Negative security tests in createDeviceRpcHandler
  const sig = new AbortController().signal;
  // Missing rawSessionId fails closed
  await assert.rejects(
    () => peerHandler({ method: 'transfer.stagePortable', rpcId: 'r-noraw', sessionId: null, actorUserId: 'u1', signal: sig, params: {
      opId: 'op-noraw', entityId: 's', entityKind: 'session', srcNodeId: localEp.nodeId, dstNodeId: peerEp.nodeId,
      rootDigest: '0'.repeat(64), throughSeq: 0, snapshot: { session: { sessionId: 's', throughSeq: 0, jsonl: '{}' } },
    } }),
    { code: 'VALIDATION_ERROR' },
  );
  // Tampered snapshot digest fails closed
  await assert.rejects(
    () => peerHandler({ method: 'transfer.stagePortable', rpcId: 'r-bad', sessionId: null, actorUserId: 'u1', signal: sig, params: {
      opId: 'op-tamper', entityId: 's', entityKind: 'session', srcNodeId: localEp.nodeId, dstNodeId: peerEp.nodeId,
      rootDigest: '0'.repeat(64), throughSeq: 0, rawSessionId: 'raw-tamper', snapshot: { session: { sessionId: 's', throughSeq: 0, jsonl: '{}' } },
    } }),
    { code: 'ROOT_DIGEST_MISMATCH' },
  );
  // Spoofed cert.srcNodeId fails closed even when spoofed node IS trusted (key pinned strictly to staged.srcNodeId!)
  const snap = { session: { sessionId: 's', throughSeq: 0, jsonl: '{}' } };
  const digest = canonicalJsonSha256(snap);
  await peerHandler({ method: 'transfer.stagePortable', rpcId: 'r-ok', sessionId: null, actorUserId: 'u1', signal: sig, params: {
    opId: 'op-untrusted', entityId: 's', entityKind: 'session', srcNodeId: 'unknown-node', dstNodeId: peerEp.nodeId,
    rootDigest: digest, throughSeq: 0, rawSessionId: 'raw-untrusted', snapshot: snap,
  } });
  const { issueHandoffCert } = require('./handoff-cert');
  const spoofedCert = issueHandoffCert({
    entityId: 's', entityKind: 'session', opId: 'op-untrusted', fromGen: 0, toGen: 1,
    srcNodeId: localEp.nodeId, dstNodeId: peerEp.nodeId, rootDigest: digest, prevCertHash: null, issuedAtMs: Date.now(),
  }, pair.privateKey);
  await assert.rejects(
    () => peerHandler({ method: 'transfer.commitPortable', rpcId: 'r-spoof', sessionId: null, actorUserId: 'u1', signal: sig, params: {
      opId: 'op-untrusted', entityId: 's', entityKind: 'session', role: 'destination', rootDigest: digest, handoffCert: spoofedCert,
    } }),
    { code: 'HANDOFF_CERT_UNTRUSTED_KEY' },
  );
  // Source commit without prior freezeAndExport fails closed with FROZEN_TRANSFER_NOT_FOUND
  await assert.rejects(
    () => peerHandler({ method: 'transfer.commitPortable', rpcId: 'r-nofreeze', sessionId: null, actorUserId: 'u1', signal: sig, params: {
      opId: 'op-never-frozen', entityId: 's', entityKind: 'session', role: 'source', rootDigest: digest, handoffCert: spoofedCert,
    } }),
    { code: 'FROZEN_TRANSFER_NOT_FOUND' },
  );
  // Empty local node identity fails closed with RUNTIME_UNAVAILABLE
  const noIdHandler = createDeviceRpcHandler({ daemonBridge: peerBridge, getLocalNodeId: () => '', getLocalDeviceIds: () => [] });
  await assert.rejects(
    () => noIdHandler({ method: 'transfer.stagePortable', rpcId: 'r-noid', sessionId: null, actorUserId: 'u1', signal: sig, params: {
      opId: 'op-noid', entityId: 's', entityKind: 'session', srcNodeId: localEp.nodeId, dstNodeId: peerEp.nodeId,
      rootDigest: digest, throughSeq: 0, rawSessionId: 'raw-noid', snapshot: snap,
    } }),
    { code: 'RUNTIME_UNAVAILABLE' },
  );
  // Missing daemonBaseUrl fails closed with RUNTIME_UNAVAILABLE
  await assert.rejects(
    () => peerHandler({ method: 'host.session.create', rpcId: 'r-nodaemon', sessionId: null, actorUserId: 'u1', signal: sig, params: {} }),
    { code: 'RUNTIME_UNAVAILABLE' },
  );
});

test('transfer-view exposes pendingDestinationIds/abortedDestinationIds and local-only originWorkspaceId/Title workspaceBindings without leaking to cloud', async () => {
  const { retiredSessions, transferView } = require('./transfer-view');
  const tmp = makeTempDir();
  const wal = createWalJournal({ dshHome: tmp });
  const dstTarget = {
    connectionId: 'conn-1', kind: /** @type {const} */ ('primary-cloud'), providerId: 'wisle-cloud',
    endpointId: 'sp-1', nodeId: 'cloud-node-1', spaceId: 'sp-1', origin: 'https://wisle.net',
    computeBilling: /** @type {const} */ ('metered-official'), modelBilling: /** @type {const} */ ('metered-official'),
    displayName: 'Wisle 云端',
    capabilities: { executionSwitches: true, stagedRead: true, bots: true },
  };
  const srcTarget = {
    connectionId: 'local', kind: /** @type {const} */ ('local'), providerId: 'local',
    endpointId: 'local', nodeId: 'local-node-1', spaceId: 'local', origin: 'local',
    computeBilling: /** @type {const} */ ('unmetered-user'), modelBilling: /** @type {const} */ ('byok-unmetered'),
    displayName: '本机',
  };
  const preparePayloads = [];
  const snapshots = [];
  const sampleJsonl = `${JSON.stringify({ type: 'model/selection', seq: 0, time: 1000, data: { provider: 'od', model: 'm1' } })}\n`;
  const daemonBridge = createDaemonPlacementBridge({
    rpcTransport: async (method) => {
      if (method === 'freezeEntity') {
        return {
          ok: true,
          localGen: 0,
          projectMeta: { workspaceId: 'ws-local-wisle', title: 'Wisle' },
          snapshot: {
            session: { sessionId: 'sess-wisle-1', throughSeq: 0, jsonl: sampleJsonl, metadata: { title: 'Wisle 讨论', createdAtMs: 1000 } },
            workspace: { projectName: 'Wisle', excludedRules: [], entries: [] },
            attachments: [],
            blobs: {},
          },
        };
      }
      if (method === 'commitPlacement') return { ok: true, state: 'REMOTE_OWNED', activated: true, rawSessionId: 'sess-wisle-1' };
      if (method === 'retireLease') return { ok: true, state: 'REMOTE_OWNED' };
      return { ok: true };
    },
  });
  let currentDigest = '';
  let currentOpId = '';
  const provider = {
    id: 'wisle-cloud', kind: 'primary-cloud', origin: 'https://wisle.net',
    probeSpace: async () => ({
      state: 'ready', compatible: true, modelCatalogReady: true,
      modelIds: ['od/m1'], defaultModelId: 'od/m1',
      capabilities: { executionSwitches: true, stagedRead: true, bots: true },
    }),
    ensureRuntimeAwake: async () => ({ state: 'running', spaceId: 'sp-1' }),
    createSwitch: async (_ctx, req) => {
      currentOpId = req.operationId;
      return {
        ok: true, opId: req.operationId, status: 'REQUESTED', spaceId: 'sp-1',
        resourceKind: 'session', resourceId: req.resourceId, sourceEpoch: 1,
        preallocatedTargetIds: { rawSessionId: 'ses_cloud_wisle' },
      };
    },
    sealSwitch: async (_ctx, opId, body) => {
      currentDigest = body.rootDigest;
      return {
        ok: true, opId, status: 'SEALED', rootDigest: body.rootDigest,
        preallocatedTargetIds: { rawSessionId: 'ses_cloud_wisle' },
      };
    },
    prepareSwitch: async (_ctx, body) => {
      preparePayloads.push(body);
      return {
        ok: true, opId: body.opId, status: 'PREPARED', rootDigest: body.rootDigest,
        preallocatedTargetIds: { rawSessionId: 'ses_cloud_wisle' },
        verifiedReceipt: {
          ok: true, verified: true, operationId: body.opId, rootDigest: body.rootDigest,
          rawSessionId: 'ses_cloud_wisle', cwd: '/workspace/project-abcdef1234567890abcdef12',
          targetMode: 'cloud-sandbox', targetInstanceId: 'sbx-1', eventCount: 1, attachmentCount: 0,
          workspaceSynced: true, workspaceDigest: body.workspaceSnapshot.workspaceDigest, workspaceFileCount: 0, staged: true,
        },
      };
    },
    getSessionReady: async () => ({
      ready: true, state: 'ready', rootDigest: currentDigest, appliedSeq: 0, botStateReady: true,
      modelSelection: { provider: 'od', model: 'm1' },
    }),
    commitSwitch: async (_ctx, opId) => ({
      ok: true, opId, status: 'COMMITTED', spaceId: 'sp-1', rootDigest: currentDigest,
      resourceId: 'sess-wisle-1', resourceKind: 'session', sourceEpoch: 1, serverEpoch: 2,
      activation: { status: 'activated' },
      verifiedReceipt: { verified: true, rawSessionId: 'ses_cloud_wisle', rootDigest: currentDigest },
    }),
    abortSwitch: async (_ctx, opId) => ({ ok: true, opId, status: 'ABORTED' }),
    exportSession: async () => ({}),
  };

  let engine;
  engine = createTransferEngine({
    wal,
    daemonBridge,
    primaryOrigin: 'https://wisle.net',
    resolveCloudAccess: () => ({ provider, reqCtx: { accessToken: 'tok', spaceId: 'sp-1', userId: 'u1' } }),
    onStateChanged: (_entry, event) => {
      snapshots.push({ state: event.state, retired: retiredSessions(engine.listTransfersForUi()) });
      if (event.pendingPrompt?.stage === 'ui_hydrated') {
        assert.equal(event.pendingPrompt.originWorkspaceId, 'ws-local-wisle');
        assert.equal(event.pendingPrompt.originWorkspaceTitle, 'Wisle');
        queueMicrotask(() => {
          engine.respondTransfer({
            opId: event.opId, stage: 'ui_hydrated', nonce: event.pendingPrompt.nonce, hydrated: true,
            targetKey: event.pendingPrompt.targetKey, clientSessionKey: event.pendingPrompt.clientSessionKey,
            resolvedModelId: 'od/m1', appliedSeq: 0,
          });
        });
      }
    },
  });

  const res = await engine.startTransfer({
    opId: 'op-wisle-ws-1', entityId: 'sess-wisle-1', entityKind: 'session',
    srcTarget, dstTarget,
  });
  assert.equal(res.ok, true);
  assert.equal(currentOpId, 'op-wisle-ws-1');
  // Verify local workspaceId was NEVER leaked in cloud prepareSwitch payload!
  assert.equal(JSON.stringify(preparePayloads).includes('ws-local-wisle'), false);

  const entry = wal.getEntry('op-wisle-ws-1');
  assert.equal(entry?.originWorkspaceId, 'ws-local-wisle');
  assert.equal(entry?.originWorkspaceTitle, 'Wisle');
  const cloudSessionKey = entry?.targetClientSessionKey;
  assert.ok(cloudSessionKey);

  // During STAGED / ACTIVATING, cloudSessionKey was quarantined in pendingDestinationIds
  const stagedSnap = snapshots.find((s) => s.state === WAL_STATES.STAGED);
  assert.ok(stagedSnap?.retired.pendingDestinationIds.includes(cloudSessionKey));
  assert.equal(stagedSnap?.retired.workspaceBindings.length, 0);

  // After COMPLETED, pendingDestinationIds is empty and workspaceBindings maps cloudSessionKey -> ws-local-wisle ("Wisle")
  const finalRetired = retiredSessions(engine.listTransfersForUi());
  assert.deepEqual(finalRetired.pendingDestinationIds, []);
  assert.ok(finalRetired.movedLocalIds.includes('sess-wisle-1'));
  assert.equal(finalRetired.workspaceBindings.length, 1);
  assert.equal(finalRetired.workspaceBindings[0].sessionId, cloudSessionKey);
  assert.equal(finalRetired.workspaceBindings[0].workspaceId, 'ws-local-wisle');
  assert.equal(finalRetired.workspaceBindings[0].title, 'Wisle');

  // Returning cloud-to-local removes the cloud binding and retires cloudSessionKey
  const returnedView = [
    transferView(entry),
    {
      ...transferView(entry),
      opId: 'op-return-1',
      direction: 'cloud-to-local',
      state: 'COMPLETED',
      sourceSessionId: cloudSessionKey,
      sourceNativeSessionId: 'ses_cloud_wisle',
      targetNativeSessionId: 'sess-local-returned',
      targetClientSessionKey: 'sess-local-returned',
    },
  ];
  const afterReturn = retiredSessions(returnedView);
  assert.deepEqual(afterReturn.workspaceBindings, []);
  assert.ok(afterReturn.movedCloudIds.includes(cloudSessionKey));

  // Rolled-back transfer moves destination into abortedDestinationIds
  const rolledBack = retiredSessions([{
    ...transferView(entry),
    opId: 'op-aborted-1',
    state: 'ROLLED_BACK',
    targetClientSessionKey: 'aborted-key-1',
  }]);
  assert.deepEqual(rolledBack.pendingDestinationIds, []);
  assert.deepEqual(rolledBack.abortedDestinationIds, ['aborted-key-1']);
});
