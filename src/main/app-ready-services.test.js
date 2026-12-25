'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const Module = require('node:module');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const zlib = require('node:zlib');

const CONTRACT = require('../shared/execution-switch-contract.json');
const { withOwnedTempDir } = require('../shared/fs-safe');
const { readBodyLimited } = require('../shared/secret');
const { createCloudApiClient } = require('./cloud/cloud-api');
const { createExecutionSwitchEngine } = require('./cloud/execution-switch');
const {
  computeBundleSha256,
  decodeSessionLogBytes,
  encodeSegment,
  encodeSessionLogZstd,
  projectKey,
  sha256Hex,
} = require('./cloud/portable-bundle');

const WHALE_BOTS_DIR = path.resolve(__dirname, '../../vendor/dsh-whale/lib/bots');

async function loadRealWhaleModules() {
  const [dbMod, fencing, fsHome] = await Promise.all([
    import(pathToFileURL(path.join(WHALE_BOTS_DIR, 'db.js')).href),
    import(pathToFileURL(path.join(WHALE_BOTS_DIR, 'fencing-guard.js')).href),
    import(pathToFileURL(path.join(WHALE_BOTS_DIR, 'fs-home.js')).href),
  ]);
  return { dbMod, fencing, fsHome };
}

/**
 * Load `src/main/app-ready-services.js` with only shell/outer dependencies stubbed
 * and extract the real `whaleCodec` passed into `createCloudRuntime`.
 * @param {string} userDataDir
 */
function captureDesktopWhaleCodec(userDataDir) {
  const originalLoad = Module._load;
  /** @type {any} */
  let capturedRuntimeOpts = null;
  const stubs = {
    electron: {
      app: { getPath: () => userDataDir, isPackaged: false },
      powerMonitor: { on: () => {}, removeListener: () => {} },
    },
    './window': {
      getMainWindow: () => null,
      getHarnessWebContents: () => null,
      getHarnessOrigin: () => null,
      onHarnessOriginChange: () => {},
      onMainWindowChange: () => {},
      isHarnessLoaded: () => false,
      openHarnessSession: () => {},
    },
    './config': { loadConfig: () => ({}), saveConfig: () => {} },
    './update': { currentVersion: () => '0.4.0' },
    './desktop-plugin-installer': { resolveProjectSourceDir: () => null },
    './cloud/cloud-runtime': {
      createCloudRuntime(opts) {
        capturedRuntimeOpts = opts;
        return { start: async () => {}, stop: async () => {} };
      },
    },
  };
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request in stubs) return stubs[request];
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const targetPath = require.resolve('./app-ready-services');
    delete require.cache[targetPath];
    const { installDesktopCloudRuntime } = require('./app-ready-services');
    /** @type {any} */
    const state = {};
    const dsh = { sessionCookie: '', log: () => {} };
    const cleanups = [];
    installDesktopCloudRuntime(state, dsh, {
      taskProtection: { onCommitCleanup: (fn) => cleanups.push(fn) },
    });
    assert.ok(capturedRuntimeOpts?.whaleCodec, 'installDesktopCloudRuntime must pass whaleCodec to createCloudRuntime');
    return capturedRuntimeOpts.whaleCodec;
  } finally {
    Module._load = originalLoad;
  }
}

/**
 * Seed a local Harness v4 session file in `<dshHome>/sessions/...`.
 * @param {string} dshHome
 * @param {{ sessionId: string, cwd: string, title?: string, agentPreset?: string, turns?: Array<{ text: string }> }} spec
 */
function seedLocalSession(dshHome, spec) {
  const sessionDir = path.join(dshHome, 'sessions', projectKey(spec.cwd), encodeSegment(spec.sessionId));
  fs.mkdirSync(sessionDir, { recursive: true });
  const header = {
    type: 'session',
    version: 4,
    id: spec.sessionId,
    createdAt: 1700000000000,
    cwd: spec.cwd,
    isSeeded: false,
    delegationDepth: 0,
    ...(spec.agentPreset ? { agentPreset: spec.agentPreset } : {}),
  };
  const events = [
    { type: 'session/title', seq: 0, time: 1700000001000, data: { title: spec.title || 'Bot Home Session' } },
  ];
  for (const turn of spec.turns || []) {
    events.push({
      type: 'user/message',
      seq: events.length,
      time: 1700000001000 + events.length * 1000,
      data: { text: turn.text },
    });
  }
  const logBytes = encodeSessionLogZstd(JSON.stringify(header), `${events.map((e) => JSON.stringify(e)).join('\n')}\n`);
  const sessionFile = path.join(sessionDir, 'session.v4.jsonl.zstd');
  fs.writeFileSync(sessionFile, logBytes);
  return { sessionFile, header, events };
}

/**
 * Read back a live `.jsonl` / `.jsonl.zstd` session file and parse header + events.
 * @param {string} sessionFilePath
 */
function readLiveSessionLog(sessionFilePath) {
  const isZstd = sessionFilePath.endsWith('.zstd');
  const text = decodeSessionLogBytes(fs.readFileSync(sessionFilePath), isZstd).toString('utf8');
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const header = JSON.parse(lines[0]);
  const events = lines.slice(1).map((line) => JSON.parse(line));
  return { header, events };
}

/**
 * Append a new event to an existing live `.jsonl` / `.jsonl.zstd` session file.
 * @param {string} sessionFilePath
 * @param {Record<string, any>} newEvent
 */
function appendEventToLiveSession(sessionFilePath, newEvent) {
  const { header, events } = readLiveSessionLog(sessionFilePath);
  const nextEvents = [...events, newEvent];
  const headerLine = JSON.stringify(header);
  const eventsBody = `${nextEvents.map((e) => JSON.stringify(e)).join('\n')}\n`;
  const isZstd = sessionFilePath.endsWith('.zstd');
  const bytes = isZstd ? encodeSessionLogZstd(headerLine, eventsBody) : Buffer.from(`${headerLine}\n${eventsBody}`, 'utf8');
  fs.writeFileSync(sessionFilePath, bytes);
}

/**
 * Build a verified Portable Bundle JSON for cloud-to-local export.
 * @param {{ sessionId: string, spaceId: string, title: string, events: Array<Record<string, any>>, attachments: Array<Record<string, any>>, blobs: Record<string, string>, agentPreset?: string }} spec
 */
function buildCloudBundle(spec) {
  const uncompressed = Buffer.from(spec.events.map((e) => JSON.stringify(e)).join('\n'), 'utf8');
  const compressed = zlib.gzipSync(uncompressed);
  const manifest = {
    bundleVersion: '1.0',
    sessionId: spec.sessionId,
    spaceId: spec.spaceId,
    title: spec.title,
    createdAtMs: 1700000000000,
    exportedAtMs: 1700000050000,
    sourceRuntime: { kind: 'cloud-sandbox', os: 'linux', arch: 'x64', harnessFormatVersion: 4, clientVersion: '0.4.0' },
    workspaceRef: { mode: 'no-directory' },
    lineage: {
      origin: 'primary',
      parentSessionId: null,
      isSeeded: false,
      inheritedEventCount: 0,
      delegationDepth: 0,
      agentPreset: spec.agentPreset || null,
    },
    eventsDigest: {
      codec: 'gzip',
      sha256Uncompressed: sha256Hex(uncompressed),
      sha256Compressed: sha256Hex(compressed),
      uncompressedBytes: uncompressed.byteLength,
      compressedBytes: compressed.byteLength,
      eventCount: spec.events.length,
      firstSeq: spec.events.length > 0 ? 0 : null,
      lastSeq: spec.events.length > 0 ? spec.events.length - 1 : null,
    },
    attachments: spec.attachments,
  };
  return {
    bundleVersion: '1.0',
    bundleSha256: computeBundleSha256(manifest),
    manifest,
    eventsCodec: 'gzip',
    eventsGzipBase64: compressed.toString('base64'),
    blobs: spec.blobs,
  };
}

/**
 * Create a real bot in `<dshHome>/data/bots/bots.db` and initialize its bot home + local session.
 * @param {string} dshHome
 * @param {Awaited<ReturnType<typeof loadRealWhaleModules>>} whaleMods
 * @param {{ botId?: string, folder?: string, name?: string, sessionId?: string }} [opts]
 */
function seedRealBot(dshHome, whaleMods, opts = {}) {
  const botId = opts.botId || 'bot-roundtrip-1';
  const folder = opts.folder || 'alpha-bot';
  const name = opts.name || 'Alpha Bot';
  const sessionId = opts.sessionId || `ses_home_${botId}`;
  const now = 1_760_000_000_000;
  const botHome = path.join(whaleMods.fsHome.botsRootDir(dshHome), folder);
  const bot = {
    id: botId,
    name,
    hostId: 'local',
    folder,
    agent: 'deepseek-harness',
    paused: false,
    muted: false,
    firstRun: false,
    writableDirs: [],
    skillProjects: [],
    chatSessionId: sessionId,
    createdAt: now,
    updatedAt: now,
  };
  const opened = whaleMods.dbMod.openBotsDatabase({ dshHome });
  try {
    const botsStore = whaleMods.dbMod.createBotsStore(opened.db);
    botsStore.insertBot(bot, now);
    botsStore.upsertChat({
      sessionId,
      botId,
      kind: 'home',
      origin: 'home',
      title: 'Home Chat',
      logicalChatId: `home:${botId}`,
      hostRawSessionId: sessionId,
      createdAt: now,
      updatedAt: now,
    }, now);
  } finally {
    opened.close();
  }
  whaleMods.fsHome.initBotHome(botHome, bot, {
    starterSoul: `# ${name}\n\nYou are ${name}.\n`,
    starterNotes: '# Notes\n\n- Roundtrip test bot.\n',
  });
  seedLocalSession(dshHome, {
    sessionId,
    cwd: botHome,
    title: `${name} Home`,
    agentPreset: 'dsh-bot',
    turns: [{ text: 'Initial local turn' }],
  });
  return { botId, folder, name, sessionId, botHome };
}

/**
 * Read the raw `bot_placement_fences` row and parsed fence object from real `bots.db`.
 * @param {string} dshHome
 * @param {Awaited<ReturnType<typeof loadRealWhaleModules>>} whaleMods
 * @param {string} botId
 */
function readBotFenceState(dshHome, whaleMods, botId) {
  const opened = whaleMods.dbMod.openBotsDatabase({ dshHome });
  try {
    const rawRow = opened.db.prepare('SELECT * FROM bot_placement_fences WHERE bot_id = ?').get(botId);
    const fence = whaleMods.fencing.getBotPlacementFence(opened.db, botId);
    return { rawRow, fence };
  } finally {
    opened.close();
  }
}

/**
 * Run `assertBotLeaseActive` against real `bots.db` and close the handle in `finally`.
 * @param {string} dshHome
 * @param {Awaited<ReturnType<typeof loadRealWhaleModules>>} whaleMods
 * @param {string} botId
 * @param {number} [expectedEpoch]
 */
function checkBotLeaseActive(dshHome, whaleMods, botId, expectedEpoch) {
  const opened = whaleMods.dbMod.openBotsDatabase({ dshHome });
  try {
    return whaleMods.fencing.assertBotLeaseActive(opened.db, botId, expectedEpoch);
  } finally {
    opened.close();
  }
}

/**
 * In-process mock control plane that tracks authoritative lease epochs per resource
 * and echoes sealed `whaleDomain` on cloud-to-local `export-active`.
 */
async function startBotMockControlPlane() {
  /** @type {Map<string, any>} */
  const ops = new Map();
  /** @type {Map<string, number>} */
  const resourceEpochs = new Map();
  /** @type {Map<string, { events: any[], attachments: any[], blobs: Record<string, string>, title: string, agentPreset?: string, whaleDomain: any }>} */
  const cloudSessions = new Map();
  /** @type {Array<{ method: string, url: string }>} */
  const callLog = [];
  let seqCounter = 0;

  const sendOk = (res, data, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, data }));
  };
  const sendErr = (res, status, code, message) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: { code, message } }));
  };

  const handleSwitchAction = (req, res, body, spaceId, opId, action) => {
    const record = ops.get(opId);
    if (!record) return sendErr(res, 404, 'SWITCH_NOT_FOUND', 'Unknown operation');
    if (req.method === 'GET' && !action) return sendOk(res, record);
    if (req.method === 'POST' && action === 'seal') {
      record.rootDigest = body.rootDigest;
      record.rootManifest = body.rootManifest;
      record.state = 'SEALED';
      return sendOk(res, record);
    }
    if (req.method === 'POST' && action === 'prepare') {
      if (record.targetHost.kind === 'local') {
        record.verifiedReceipt = body.verifiedReceipt;
        record.state = 'PREPARED';
        return sendOk(res, { ...record, verifiedReceipt: record.verifiedReceipt });
      }
      const rawSessionId = record.preallocatedTargetIds.rawSessionId;
      const bundle = body.bundle;
      const uncompressed = zlib.gunzipSync(Buffer.from(bundle.eventsGzipBase64, 'base64')).toString('utf8');
      const parsedEvents = uncompressed.split('\n').filter(Boolean).map((l) => JSON.parse(l));
      cloudSessions.set(rawSessionId, {
        events: parsedEvents,
        attachments: bundle.manifest.attachments || [],
        blobs: { ...(bundle.blobs || {}) },
        title: bundle.manifest.title,
        agentPreset: bundle.manifest.lineage?.agentPreset || undefined,
        whaleDomain: record.rootManifest?.whaleDomain || null,
      });
      record.verifiedReceipt = {
        ok: true,
        verified: true,
        operationId: opId,
        rawSessionId,
        sessionId: rawSessionId,
        rootDigest: body.rootDigest,
        targetMode: record.targetHost.kind,
        targetInstanceId: record.targetInstanceId,
        cwd: `/home/wisle/.dsh/data/bots/${record.rootManifest?.whaleDomain?.folder || record.resourceId}`,
        staged: true,
      };
      record.state = 'PREPARED';
      return sendOk(res, { ...record, verifiedReceipt: record.verifiedReceipt });
    }
    if (req.method === 'POST' && action === 'commit') {
      const nextEpoch = record.sourceEpoch + 1;
      resourceEpochs.set(record.resourceId, nextEpoch);
      record.state = 'COMMITTED';
      record.placement = {
        activeHostKind: record.targetHost.kind,
        targetInstanceId: record.targetInstanceId,
        leaseEpoch: nextEpoch,
        currentRootDigest: record.rootDigest,
        rawSessionId: record.verifiedReceipt?.rawSessionId || record.preallocatedTargetIds.rawSessionId,
      };
      return sendOk(res, record);
    }
    if (req.method === 'POST' && action === 'abort') {
      if (record.state === 'COMMITTED') {
        return sendErr(res, 409, CONTRACT.errorCodes.switchAlreadyCommitted, 'Already committed');
      }
      record.state = 'ABORTED';
      record.errorCode = body.errorCode || 'ABORTED';
      record.errorMessage = body.reason || 'Aborted';
      return sendOk(res, record);
    }
    return sendErr(res, 404, 'NOT_FOUND', `Unhandled switch action ${action}`);
  };

  const server = http.createServer(async (req, res) => {
    const raw = req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH'
      ? /** @type {string} */ (await readBodyLimited(req, 16 * 1024 * 1024, { res }))
      : '';
    const body = raw ? JSON.parse(raw) : {};
    const url = req.url || '';
    callLog.push({ method: req.method || 'GET', url });

    const createMatch = /^\/api\/v1\/spaces\/([^/]+)\/switches$/.exec(url);
    if (req.method === 'POST' && createMatch) {
      const spaceId = decodeURIComponent(createMatch[1]);
      const opId = body.operationId;
      const existing = ops.get(opId);
      if (existing) {
        if (existing.requestDigest !== body.requestDigest) {
          return sendErr(res, 409, CONTRACT.errorCodes.idempotencyDigestMismatch, 'Request digest mismatch');
        }
        return sendOk(res, existing);
      }
      seqCounter += 1;
      const targetKind = body.targetHost?.kind || 'cloud-sandbox';
      const preallocatedRaw = targetKind === 'local' ? `local_bot_ses_${seqCounter}` : `cloud_bot_ses_${seqCounter}`;
      const authoritativeEpoch = resourceEpochs.get(body.resourceId) ?? 1;
      const record = {
        operationId: opId,
        spaceId,
        resourceKind: body.resourceKind,
        resourceId: body.resourceId,
        requestDigest: body.requestDigest,
        sourceHost: body.sourceHost,
        sourceEpoch: body.sourceEpoch ?? authoritativeEpoch,
        targetHost: body.targetHost,
        targetInstanceId: targetKind === 'local' ? (body.targetHost?.hostId || 'local-desktop') : `sbx_${spaceId}`,
        preallocatedTargetIds: { rawSessionId: preallocatedRaw },
        rootDigest: null,
        rootManifest: null,
        state: 'REQUESTED',
        verifiedReceipt: null,
        placement: null,
      };
      ops.set(opId, record);
      return sendOk(res, record, 201);
    }

    const opMatch = /^\/api\/v1\/spaces\/([^/]+)\/switches\/([^/]+)(?:\/(seal|prepare|commit|abort))?$/.exec(url);
    if (opMatch) {
      return handleSwitchAction(req, res, body, decodeURIComponent(opMatch[1]), decodeURIComponent(opMatch[2]), opMatch[3] || '');
    }

    const exportActiveMatch = /^\/api\/v1\/spaces\/([^/]+)\/sessions\/([^/]+)\/export-active$/.exec(url);
    if (req.method === 'POST' && exportActiveMatch) {
      const spaceId = decodeURIComponent(exportActiveMatch[1]);
      const sessionId = decodeURIComponent(exportActiveMatch[2]);
      const live = cloudSessions.get(sessionId);
      if (!live) return sendErr(res, 404, 'SESSION_NOT_FOUND', `Cloud session ${sessionId} not found`);
      const freshBundle = buildCloudBundle({
        sessionId,
        spaceId,
        title: live.title,
        events: live.events,
        attachments: live.attachments,
        blobs: live.blobs,
        agentPreset: live.agentPreset,
      });
      return sendOk(res, {
        bundle: freshBundle,
        tailSeq: live.events.length - 1,
        ...(live.whaleDomain ? { whaleDomain: live.whaleDomain } : {}),
      });
    }

    return sendErr(res, 404, 'NOT_FOUND', `Unhandled ${req.method} ${url}`);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const origin = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  return {
    origin,
    ops,
    cloudSessions,
    callLog,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/**
 * Helper to create an `ExecutionSwitchEngine` wired to a given `dshHome`, `cp`, `whaleCodec`, and session getter.
 * @param {{ dshHome: string, origin: string, whaleCodec: any, getActiveSession?: () => any }} opts
 */
function makeEngine(opts) {
  return createExecutionSwitchEngine({
    apiClient: createCloudApiClient(),
    getDefaultDshHome: () => opts.dshHome,
    getActiveSession: opts.getActiveSession || (() => ({
      serverOrigin: opts.origin,
      accessToken: 'tok-bot-1',
      userId: 'u_bot_1',
    })),
    getActiveSpaceId: () => 'spc_bot_1',
    getDeviceId: () => 'dev_local_1',
    whaleCodec: opts.whaleCodec,
  });
}

/**
 * Run segment 1 (local -> cloud) and return the committed switch + cloud rawSessionId.
 */
async function switchBotLocalToCloud(engine, bot, requestId) {
  const toCloud = await engine.startSwitch({
    requestId,
    resourceKind: 'bot',
    resourceId: bot.botId,
    sourceRawSessionId: bot.sessionId,
    spaceId: 'spc_bot_1',
    target: 'cloud-sandbox',
    cwd: bot.botHome,
    expectedAgentPreset: 'dsh-bot',
  });
  return { toCloud, cloudSessionId: toCloud.verifiedReceipt.rawSessionId };
}

test('bot local -> cloud -> local roundtrip activates real bots.db fence and increments leaseEpoch 1 -> 2 -> 3', async () => {
  const whaleMods = await loadRealWhaleModules();
  let capturedTmpDir = '';
  await withOwnedTempDir('wisle-bot-roundtrip-', async (tmpDir) => {
    capturedTmpDir = tmpDir;
    const dshHome = path.join(tmpDir, 'dsh-home');
    const userDataDir = path.join(tmpDir, 'user-data');
    const cp = await startBotMockControlPlane();
    try {
      const whaleCodec = captureDesktopWhaleCodec(userDataDir);
      const bot = seedRealBot(dshHome, whaleMods);
      const engine = makeEngine({ dshHome, origin: cp.origin, whaleCodec });

      // 1) local -> cloud: retires local fence, leaseEpoch 1 -> 2
      const { toCloud, cloudSessionId } = await switchBotLocalToCloud(engine, bot, 'sw_bot_l2c_1');
      assert.equal(toCloud.state, 'COMMITTED');
      const afterL2C = readBotFenceState(dshHome, whaleMods, bot.botId);
      assert.equal(afterL2C.rawRow.retired, 1);
      assert.equal(afterL2C.fence.retired, true);
      assert.equal(afterL2C.fence.leaseEpoch, 2);

      // 2) cloud -> local: activates local session + real bots.db fence, leaseEpoch 2 -> 3
      const toLocal = await engine.startSwitch({
        requestId: 'sw_bot_c2l_1',
        resourceKind: 'bot',
        resourceId: bot.botId,
        sourceRawSessionId: cloudSessionId,
        spaceId: 'spc_bot_1',
        source: 'cloud-sandbox',
        target: 'local',
        expectedAgentPreset: 'dsh-bot',
      });
      assert.equal(toLocal.state, 'COMMITTED');
      assert.equal(toLocal.activated, true);

      const afterC2L = readBotFenceState(dshHome, whaleMods, bot.botId);
      assert.equal(afterC2L.fence.activeHostKind, 'local');
      assert.equal(afterC2L.rawRow.retired, 0);
      assert.equal(afterC2L.fence.retired, false);
      assert.equal(afterC2L.rawRow.frozen_operation_id, null);
      assert.equal(afterC2L.fence.frozenOperationId, null);
      assert.equal(afterC2L.fence.leaseEpoch, 3);

      // 3) real assertBotLeaseActive passes with new epoch 3 and rejects stale epoch 2
      const activeFence = checkBotLeaseActive(dshHome, whaleMods, bot.botId, 3);
      assert.equal(activeFence.leaseEpoch, 3);
      assert.throws(
        () => checkBotLeaseActive(dshHome, whaleMods, bot.botId, 2),
        (/** @type {any} */ err) => err?.code === whaleMods.fencing.STALE_LEASE_EPOCH,
      );

      // 4) Reconciling again after completion is a no-op and leaves fence untouched
      const callCountBefore = cp.callLog.length;
      const revBefore = afterC2L.fence.snapshotRevision;
      const updatedBefore = afterC2L.fence.updatedAt;
      const secondReconcile = await engine.reconcilePendingSwitchesOnBoot();
      assert.equal(secondReconcile.reconciled.length, 0);
      assert.equal(secondReconcile.pendingConfirmation.length, 0);
      assert.equal(cp.callLog.length, callCountBefore);
      const afterSecond = readBotFenceState(dshHome, whaleMods, bot.botId);
      assert.equal(afterSecond.fence.snapshotRevision, revBefore);
      assert.equal(afterSecond.fence.updatedAt, updatedBefore);
      assert.equal(afterSecond.fence.leaseEpoch, 3);
    } finally {
      await cp.close();
    }
  });
  assert.equal(fs.existsSync(capturedTmpDir), false, 'temp directory must be cleaned up without residue');
});

test('pre-upgrade stuck switch converges on boot reconcile even when new events were appended while stuck', async () => {
  const whaleMods = await loadRealWhaleModules();
  for (const appendWhileStuck of [false, true]) {
    let capturedTmpDir = '';
    await withOwnedTempDir(`wisle-bot-stuck-${appendWhileStuck ? 'append' : 'clean'}-`, async (tmpDir) => {
      capturedTmpDir = tmpDir;
      const dshHome = path.join(tmpDir, 'dsh-home');
      const userDataDir = path.join(tmpDir, 'user-data');
      const cp = await startBotMockControlPlane();
      try {
        const realWhaleCodec = captureDesktopWhaleCodec(userDataDir);
        let failActivateOnce = true;
        const faultedCodec = {
          ...realWhaleCodec,
          async activateBotPlacement(ctx) {
            if (failActivateOnce) {
              failActivateOnce = false;
              throw new Error('simulated pre-upgrade activateBotPlacement failure');
            }
            return await realWhaleCodec.activateBotPlacement(ctx);
          },
        };

        const bot = seedRealBot(dshHome, whaleMods, { botId: appendWhileStuck ? 'bot-stuck-append' : 'bot-stuck-clean' });
        const preUpgradeEngine = makeEngine({ dshHome, origin: cp.origin, whaleCodec: faultedCodec });
        const { cloudSessionId } = await switchBotLocalToCloud(preUpgradeEngine, bot, 'sw_stuck_l2c');

        const stuck = await preUpgradeEngine.startSwitch({
          requestId: 'sw_stuck_c2l',
          resourceKind: 'bot',
          resourceId: bot.botId,
          sourceRawSessionId: cloudSessionId,
          spaceId: 'spc_bot_1',
          source: 'cloud-sandbox',
          target: 'local',
          expectedAgentPreset: 'dsh-bot',
        });

        // Verify exact pre-upgrade stuck state: local promoted, fence on local with retired=0, frozen by this op
        assert.equal(stuck.state, 'COMMITTED');
        assert.equal(stuck.activated, false);
        assert.equal(stuck.activationResult?.activated, true);
        const stuckFence = readBotFenceState(dshHome, whaleMods, bot.botId);
        assert.equal(stuckFence.fence.activeHostKind, 'local');
        assert.equal(stuckFence.rawRow.retired, 0);
        assert.equal(stuckFence.rawRow.frozen_operation_id, 'sw_stuck_c2l');
        assert.throws(
          () => checkBotLeaseActive(dshHome, whaleMods, bot.botId, 2),
          (/** @type {any} */ err) => err?.code === whaleMods.fencing.STALE_LEASE_EPOCH && err?.data?.reason === 'bot_frozen',
        );

        const liveSessionPath = stuck.activationResult.sessionPath;
        if (appendWhileStuck) {
          appendEventToLiveSession(liveSessionPath, {
            type: 'user/message',
            seq: 99,
            time: 1700009999000,
            data: { text: 'Message written while bot fence was stuck' },
          });
        }

        // Fresh engine after upgrade with real whaleCodec
        const upgradedEngine = makeEngine({ dshHome, origin: cp.origin, whaleCodec: realWhaleCodec });
        const rec = await upgradedEngine.reconcilePendingSwitchesOnBoot();
        assert.equal(rec.reconciled.length, 1);
        assert.equal(rec.pendingConfirmation.length, 0);
        assert.equal(rec.reconciled[0].activated, true);

        const pendingAfter = upgradedEngine.listPendingSwitches({ includeTerminal: false });
        assert.equal(pendingAfter.switches.length, 0);

        const finalFence = readBotFenceState(dshHome, whaleMods, bot.botId);
        assert.equal(finalFence.fence.activeHostKind, 'local');
        assert.equal(finalFence.rawRow.retired, 0);
        assert.equal(finalFence.rawRow.frozen_operation_id, null);
        assert.equal(finalFence.fence.leaseEpoch, 3);
        assert.equal(checkBotLeaseActive(dshHome, whaleMods, bot.botId, 3).leaseEpoch, 3);

        if (appendWhileStuck) {
          const { events } = readLiveSessionLog(liveSessionPath);
          assert.ok(
            events.some((e) => e.seq === 99 && e.data?.text === 'Message written while bot fence was stuck'),
            'appended event written while stuck must be preserved',
          );
        }
      } finally {
        await cp.close();
      }
    });
    assert.equal(fs.existsSync(capturedTmpDir), false, 'temp directory must be cleaned up without residue');
  }
});

test('local promotion failure stays unactivated and retries promotion on next boot reconcile', async () => {
  const whaleMods = await loadRealWhaleModules();
  let capturedTmpDir = '';
  await withOwnedTempDir('wisle-bot-local-activate-fail-', async (tmpDir) => {
    capturedTmpDir = tmpDir;
    const dshHome = path.join(tmpDir, 'dsh-home');
    const userDataDir = path.join(tmpDir, 'user-data');
    const cp = await startBotMockControlPlane();
    try {
      const whaleCodec = captureDesktopWhaleCodec(userDataDir);
      const bot = seedRealBot(dshHome, whaleMods, { botId: 'bot-local-fail' });
      const firstEngine = makeEngine({ dshHome, origin: cp.origin, whaleCodec });
      const { cloudSessionId } = await switchBotLocalToCloud(firstEngine, bot, 'sw_lfail_l2c');

      const originalActivate = firstEngine.localTransport.activate.bind(firstEngine.localTransport);
      let failLocalPromote = true;
      firstEngine.localTransport.activate = (params) => {
        if (failLocalPromote) {
          failLocalPromote = false;
          throw new Error('simulated local promotion I/O failure');
        }
        return originalActivate(params);
      };

      const deferred = await firstEngine.startSwitch({
        requestId: 'sw_lfail_c2l',
        resourceKind: 'bot',
        resourceId: bot.botId,
        sourceRawSessionId: cloudSessionId,
        spaceId: 'spc_bot_1',
        source: 'cloud-sandbox',
        target: 'local',
        expectedAgentPreset: 'dsh-bot',
      });
      assert.equal(deferred.state, 'COMMITTED');
      assert.equal(deferred.activated, false);
      assert.equal(deferred.activationResult, null);

      const secondEngine = makeEngine({ dshHome, origin: cp.origin, whaleCodec });
      let promotedOnRetry = false;
      const origSecondActivate = secondEngine.localTransport.activate.bind(secondEngine.localTransport);
      secondEngine.localTransport.activate = (params) => {
        promotedOnRetry = true;
        return origSecondActivate(params);
      };

      const rec = await secondEngine.reconcilePendingSwitchesOnBoot();
      assert.equal(promotedOnRetry, true, 'next reconcile must re-run local promotion when activationResult was not set');
      assert.equal(rec.reconciled.length, 1);
      assert.equal(rec.reconciled[0].activated, true);
      assert.equal(rec.reconciled[0].activationResult?.activated, true);
      assert.equal(secondEngine.listPendingSwitches({ includeTerminal: false }).switches.length, 0);

      const finalFence = readBotFenceState(dshHome, whaleMods, bot.botId);
      assert.equal(finalFence.fence.activeHostKind, 'local');
      assert.equal(finalFence.rawRow.retired, 0);
      assert.equal(finalFence.rawRow.frozen_operation_id, null);
      assert.equal(finalFence.fence.leaseEpoch, 3);
    } finally {
      await cp.close();
    }
  });
  assert.equal(fs.existsSync(capturedTmpDir), false, 'temp directory must be cleaned up without residue');
});

test('boot reconcile while signed out or under another account leaves pending switch and fence untouched', async () => {
  const whaleMods = await loadRealWhaleModules();
  let capturedTmpDir = '';
  await withOwnedTempDir('wisle-bot-auth-guard-', async (tmpDir) => {
    capturedTmpDir = tmpDir;
    const dshHome = path.join(tmpDir, 'dsh-home');
    const userDataDir = path.join(tmpDir, 'user-data');
    const cp = await startBotMockControlPlane();
    try {
      const realWhaleCodec = captureDesktopWhaleCodec(userDataDir);
      let failOnce = true;
      const faultedCodec = {
        ...realWhaleCodec,
        async activateBotPlacement(ctx) {
          if (failOnce) {
            failOnce = false;
            throw new Error('simulated fence activation failure');
          }
          return await realWhaleCodec.activateBotPlacement(ctx);
        },
      };

      const bot = seedRealBot(dshHome, whaleMods, { botId: 'bot-auth-guard' });
      const ownerEngine = makeEngine({ dshHome, origin: cp.origin, whaleCodec: faultedCodec });
      const { cloudSessionId } = await switchBotLocalToCloud(ownerEngine, bot, 'sw_auth_l2c');
      const stuck = await ownerEngine.startSwitch({
        requestId: 'sw_auth_c2l',
        resourceKind: 'bot',
        resourceId: bot.botId,
        sourceRawSessionId: cloudSessionId,
        spaceId: 'spc_bot_1',
        source: 'cloud-sandbox',
        target: 'local',
        expectedAgentPreset: 'dsh-bot',
      });
      assert.equal(stuck.activated, false);
      const fenceBefore = readBotFenceState(dshHome, whaleMods, bot.botId);
      assert.equal(fenceBefore.rawRow.frozen_operation_id, 'sw_auth_c2l');

      // 1) Signed out
      const signedOutEngine = makeEngine({
        dshHome,
        origin: cp.origin,
        whaleCodec: realWhaleCodec,
        getActiveSession: () => null,
      });
      const recSignedOut = await signedOutEngine.reconcilePendingSwitchesOnBoot();
      assert.equal(recSignedOut.reconciled.length, 0);
      assert.equal(recSignedOut.pendingConfirmation.length, 1);
      assert.equal(signedOutEngine.listPendingSwitches({ includeTerminal: false }).switches.length, 1);
      const fenceAfterSignedOut = readBotFenceState(dshHome, whaleMods, bot.botId);
      assert.equal(fenceAfterSignedOut.rawRow.frozen_operation_id, 'sw_auth_c2l');
      assert.equal(fenceAfterSignedOut.fence.snapshotRevision, fenceBefore.fence.snapshotRevision);

      // 2) Signed in as a different user
      const otherAccountEngine = makeEngine({
        dshHome,
        origin: cp.origin,
        whaleCodec: realWhaleCodec,
        getActiveSession: () => ({
          serverOrigin: cp.origin,
          accessToken: 'tok-other-user',
          userId: 'u_other_999',
        }),
      });
      const recOther = await otherAccountEngine.reconcilePendingSwitchesOnBoot();
      assert.equal(recOther.reconciled.length, 0);
      assert.equal(recOther.pendingConfirmation.length, 1);
      assert.equal(otherAccountEngine.listPendingSwitches({ includeTerminal: false }).switches.length, 1);
      const fenceAfterOther = readBotFenceState(dshHome, whaleMods, bot.botId);
      assert.equal(fenceAfterOther.rawRow.frozen_operation_id, 'sw_auth_c2l');
      assert.equal(fenceAfterOther.fence.snapshotRevision, fenceBefore.fence.snapshotRevision);
    } finally {
      await cp.close();
    }
  });
  assert.equal(fs.existsSync(capturedTmpDir), false, 'temp directory must be cleaned up without residue');
});
