'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const zlib = require('node:zlib');
const CONTRACT = require('../../shared/execution-switch-contract.json');
const { withOwnedTempDir } = require('../../shared/fs-safe');
const { readBodyLimited } = require('../../shared/secret');
const { createCloudApiClient } = require('./cloud-api');
const { packLocalWorkspace, verifyAndUnpackWorkspaceSnapshot } = require('./workspace-sync');
const {
  DockerSandboxHostTransport,
  ExecutionSwitchEngine,
  LocalDesktopHostTransport,
  UNKNOWN_PENDING_STATE,
  createExecutionSwitchEngine,
  validateVerifiedReceipt,
} = require('./execution-switch');
const {
  computeBundleSha256,
  decodeSessionLogBytes,
  encodeSegment,
  encodeSessionLogZstd,
  packLocalSessionToBundle,
  projectKey,
  sha256Hex,
} = require('./portable-bundle');
const {
  buildImmutableRootManifest,
  computeRootDigest,
  discardLocalStagedSession,
  stageBundleToLocalHiddenDir,
} = require('./portable-bundle-staging');

/**
 * Create a realistic local Harness v4 `.jsonl.zstd` session with an image attachment.
 * @param {string} dshHome
 * @param {{ sessionId: string, cwd: string, title?: string, agentPreset?: string, turns?: Array<{ text: string, attachmentName?: string, attachmentBytes?: Buffer, attachmentKind?: 'image' | 'file' }> }} spec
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
  /** @type {Array<Record<string, any>>} */
  const events = [
    { type: 'session/title', seq: 0, time: 1700000001000, data: { title: spec.title || 'Switch Test Session' } },
  ];
  /** @type {Array<{ sha256: string, bytes: Buffer, kind: 'image' | 'file' }>} */
  const attachments = [];
  for (const turn of spec.turns || []) {
    const turnAtts = [];
    if (turn.attachmentBytes) {
      const sha = sha256Hex(turn.attachmentBytes);
      const kind = turn.attachmentKind || 'image';
      const bucket = kind === 'file' ? 'file-objects' : 'objects';
      const attDir = path.join(dshHome, 'attachments', 'v1', bucket, sha.slice(0, 2));
      fs.mkdirSync(attDir, { recursive: true });
      fs.writeFileSync(path.join(attDir, sha), turn.attachmentBytes);
      attachments.push({ sha256: sha, bytes: turn.attachmentBytes, kind });
      turnAtts.push({
        attachmentId: `sha256:${sha}`,
        kind,
        mediaType: kind === 'file' ? 'text/plain' : 'image/png',
        originalName: turn.attachmentName || (kind === 'file' ? 'notes.txt' : 'shot.png'),
      });
    }
    events.push({
      type: 'user/message',
      seq: events.length,
      time: 1700000001000 + events.length * 1000,
      data: {
        text: turn.text,
        ...(turnAtts.length > 0 ? { attachments: turnAtts } : {}),
      },
    });
  }
  const logBytes = encodeSessionLogZstd(JSON.stringify(header), `${events.map((e) => JSON.stringify(e)).join('\n')}\n`);
  const sessionFile = path.join(sessionDir, 'session.v4.jsonl.zstd');
  fs.writeFileSync(sessionFile, logBytes);
  return { sessionFile, events, attachments };
}

/**
 * Rebuild a verified Portable Bundle JSON from events + blobs (used to simulate cloud sandbox turns).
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
 * Start a realistic in-process Wisle-Cloud control-plane + sandbox test harness over HTTP.
 */
async function startMockControlPlane(hooks = {}) {
  /** @type {Map<string, any>} */
  const ops = new Map();
  /** @type {Map<string, { bundle: any, events: any[], attachments: any[], blobs: Record<string, string>, title: string, agentPreset?: string }>} */
  const cloudSessions = new Map();
  /** @type {Array<{ method: string, url: string, body: any }>} */
  const callLog = [];
  let seqCounter = 0;

  const server = http.createServer(async (req, res) => {
    const raw = req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH'
      ? /** @type {string} */ (await readBodyLimited(req, 16 * 1024 * 1024, { res }))
      : '';
    const body = raw ? JSON.parse(raw) : {};
    const url = req.url || '';
    callLog.push({ method: req.method || 'GET', url, body });

    if (typeof hooks.onRequest === 'function') {
      const handled = await hooks.onRequest(req, res, body, { ops, cloudSessions, callLog });
      if (handled === true) return;
    }

    const sendOk = (/** @type {any} */ data, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, data }));
    };
    const sendErr = (status, code, message) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code, message } }));
    };

    const createMatch = /^\/api\/v1\/spaces\/([^/]+)\/switches$/.exec(url);
    if (req.method === 'POST' && createMatch) {
      const spaceId = decodeURIComponent(createMatch[1]);
      const opId = body.operationId;
      const existing = ops.get(opId);
      if (existing) {
        if (existing.requestDigest !== body.requestDigest) {
          return sendErr(409, CONTRACT.errorCodes.idempotencyDigestMismatch, 'Request digest mismatch');
        }
        return sendOk(existing);
      }
      seqCounter += 1;
      const targetKind = body.targetHost?.kind || 'cloud-sandbox';
      const preallocatedRaw = targetKind === 'local'
        ? `local_restored_${seqCounter}`
        : `cloud_ses_${seqCounter}`;
      const record = {
        operationId: opId,
        spaceId,
        resourceKind: body.resourceKind,
        resourceId: body.resourceId,
        requestDigest: body.requestDigest,
        sourceHost: body.sourceHost,
        sourceEpoch: body.sourceEpoch ?? hooks.serverAuthoritativeEpoch ?? 1,
        targetHost: body.targetHost,
        targetInstanceId: targetKind === 'local' ? (body.targetHost?.hostId || 'local-desktop') : `sbx_${spaceId}`,
        preallocatedTargetIds: { rawSessionId: preallocatedRaw },
        rootDigest: null,
        state: 'REQUESTED',
        verifiedReceipt: null,
        placement: null,
      };
      ops.set(opId, record);
      return sendOk(record, 201);
    }

    const opMatch = /^\/api\/v1\/spaces\/([^/]+)\/switches\/([^/]+)(?:\/(seal|prepare|commit|abort))?$/.exec(url);
    if (opMatch) {
      const spaceId = decodeURIComponent(opMatch[1]);
      const opId = decodeURIComponent(opMatch[2]);
      const action = opMatch[3] || '';
      const record = ops.get(opId);
      if (!record) return sendErr(404, 'SWITCH_NOT_FOUND', 'Unknown operation');

      if (req.method === 'GET' && !action) {
        return sendOk(record);
      }
      if (req.method === 'POST' && action === 'seal') {
        record.rootDigest = body.rootDigest;
        record.rootManifest = body.rootManifest;
        record.state = 'SEALED';
        return sendOk(record);
      }
      if (req.method === 'POST' && action === 'prepare') {
        if (typeof hooks.onPrepare === 'function') {
          const custom = await hooks.onPrepare(req, res, body, record);
          if (custom === true) return;
        }
        if (record.targetHost.kind === 'local') {
          record.verifiedReceipt = body.verifiedReceipt;
          record.state = 'PREPARED';
          return sendOk({ ...record, verifiedReceipt: record.verifiedReceipt });
        }
        const rawSessionId = record.preallocatedTargetIds.rawSessionId;
        const bundle = body.bundle;
        const uncompressed = zlib.gunzipSync(Buffer.from(bundle.eventsGzipBase64, 'base64')).toString('utf8');
        const parsedEvents = uncompressed.split('\n').filter(Boolean).map((l) => JSON.parse(l));
        cloudSessions.set(rawSessionId, {
          bundle,
          events: parsedEvents,
          attachments: bundle.manifest.attachments || [],
          blobs: { ...(bundle.blobs || {}) },
          title: bundle.manifest.title,
          agentPreset: bundle.manifest.lineage?.agentPreset || undefined,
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
          cwd: `/home/wisle/.dsh/workspaces/${spaceId}`,
          staged: true,
        };
        record.state = 'PREPARED';
        return sendOk({ ...record, verifiedReceipt: record.verifiedReceipt });
      }
      if (req.method === 'POST' && action === 'commit') {
        if (typeof hooks.onCommit === 'function') {
          const custom = await hooks.onCommit(req, res, body, record);
          if (custom === true) return;
        }
        record.state = 'COMMITTED';
        record.placement = {
          activeHostKind: record.targetHost.kind,
          targetInstanceId: record.targetInstanceId,
          leaseEpoch: record.sourceEpoch + 1,
          currentRootDigest: record.rootDigest,
          rawSessionId: record.verifiedReceipt?.rawSessionId || record.preallocatedTargetIds.rawSessionId,
        };
        return sendOk(record);
      }
      if (req.method === 'POST' && action === 'abort') {
        if (record.state === 'COMMITTED') {
          return sendErr(409, CONTRACT.errorCodes.switchAlreadyCommitted, 'Already committed');
        }
        record.state = 'ABORTED';
        record.errorCode = body.errorCode || 'ABORTED';
        record.errorMessage = body.reason || 'Aborted';
        return sendOk(record);
      }
    }

    const exportActiveMatch = /^\/api\/v1\/spaces\/([^/]+)\/sessions\/([^/]+)\/export-active$/.exec(url);
    if (req.method === 'POST' && exportActiveMatch) {
      const spaceId = decodeURIComponent(exportActiveMatch[1]);
      const sessionId = decodeURIComponent(exportActiveMatch[2]);
      const live = cloudSessions.get(sessionId);
      if (!live) return sendErr(404, 'SESSION_NOT_FOUND', `Cloud session ${sessionId} not found`);
      const freshBundle = buildCloudBundle({
        sessionId,
        spaceId,
        title: live.title,
        events: live.events,
        attachments: live.attachments,
        blobs: live.blobs,
        agentPreset: live.agentPreset,
      });
      return sendOk({
        bundle: freshBundle,
        tailSeq: live.events.length - 1,
        eventCount: live.events.length,
      });
    }

    return sendErr(404, 'NOT_FOUND', `Unhandled ${req.method} ${url}`);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    ops,
    cloudSessions,
    callLog,
    close: () => new Promise((resolve) => server.close(() => resolve(undefined))),
  };
}

test('bidirectional local -> cloud-sandbox -> local roundtrip preserves cloud turns, attachments, and no-workspace fallback', async () => {
  await withOwnedTempDir('wisle-switch-rt-', async (tmpDir) => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    const sourceCwd = path.join(tmpDir, 'repo');
    fs.mkdirSync(sourceCwd, { recursive: true });
    const localImg = Buffer.from('local-png-bytes-turn-1');
    const seeded = seedLocalSession(dshHome, {
      sessionId: 'local_ses_roundtrip',
      cwd: sourceCwd,
      title: 'Bidirectional Roundtrip',
      turns: [{ text: 'Hello from local Turn 1', attachmentName: 'local.png', attachmentBytes: localImg, attachmentKind: 'image' }],
    });

    const cp = await startMockControlPlane();
    try {
      const apiClient = createCloudApiClient();
      let nowMs = 1700001000000;
      const engine = createExecutionSwitchEngine({
        apiClient,
        getDefaultDshHome: () => dshHome,
        getActiveSession: () => ({ serverOrigin: cp.origin, accessToken: 'tok-alice', userId: 'u_alice' }),
        getActiveSpaceId: () => 'spc_rt',
        getSessionEpoch: () => 1,
        getDeviceId: () => 'dev_win_1',
        now: () => (nowMs += 100),
      });
      assert.ok(engine instanceof ExecutionSwitchEngine);
      assert.ok(engine.localTransport instanceof LocalDesktopHostTransport);
      assert.ok(engine.cloudTransport instanceof DockerSandboxHostTransport);

      // 1) Local -> Cloud Sandbox
      const toCloud = await engine.startSwitch({
        requestId: 'sw_req_local_to_cloud_1',
        resourceKind: 'session',
        resourceId: 'local_ses_roundtrip',
        spaceId: 'spc_rt',
        sourceEpoch: 1,
        target: 'cloud-sandbox',
        cwd: sourceCwd,
      });

      assert.equal(toCloud.ok, true);
      assert.equal(toCloud.state, 'COMMITTED');
      assert.equal(toCloud.verifiedReceipt.verified, true);
      assert.equal(toCloud.sourceFrozen, true);
      assert.equal(toCloud.sourceRetired, true);
      assert.equal(engine.isResourceFrozen('session', 'local_ses_roundtrip'), true);

      const cloudSessionId = toCloud.verifiedReceipt.rawSessionId;
      const liveCloud = cp.cloudSessions.get(cloudSessionId);
      assert.ok(liveCloud, 'cloud sandbox must materialize the session');

      // Validate Immutable Root Manifest recorded on control plane matches G0 required fields
      const cpOp = cp.ops.get('sw_req_local_to_cloud_1');
      for (const field of CONTRACT.rootManifest.requiredFields) {
        assert.ok(Object.prototype.hasOwnProperty.call(cpOp.rootManifest, field), `rootManifest missing ${field}`);
      }
      assert.equal(computeRootDigest(cpOp.rootManifest), toCloud.rootDigest);

      // 2) Simulate new cloud Turn 2 + new cloud attachment while running on cloud sandbox
      const cloudFile = Buffer.from('cloud-turn-2-artifact-content');
      const cloudFileSha = sha256Hex(cloudFile);
      liveCloud.blobs[cloudFileSha] = cloudFile.toString('base64');
      liveCloud.attachments.push({
        attachmentId: `att_${cloudFileSha.slice(0, 24)}`,
        sha256: cloudFileSha,
        kind: 'file',
        mediaType: 'text/plain',
        bytes: cloudFile.byteLength,
        originalName: 'cloud-report.txt',
        storageMode: 'bundled',
      });
      liveCloud.events.push({
        type: 'assistant/message',
        seq: liveCloud.events.length,
        time: 1700001050000,
        data: {
          text: 'Cloud Turn 2 reply with report',
          attachments: [{ attachmentId: `sha256:${cloudFileSha}`, kind: 'file', mediaType: 'text/plain', originalName: 'cloud-report.txt' }],
        },
      });

      // 3) Cloud Sandbox -> Local (omit targetCwd to also verify compliant <dshHome>/no-workspace fallback)
      const toLocal = await engine.startSwitch({
        requestId: 'sw_req_cloud_to_local_2',
        resourceKind: 'session',
        resourceId: 'local_ses_roundtrip',
        sourceRawSessionId: cloudSessionId,
        spaceId: 'spc_rt',
        sourceEpoch: 2,
        source: 'cloud-sandbox',
        target: 'local',
        parentRootDigest: toCloud.rootDigest,
      });

      assert.equal(toLocal.ok, true);
      assert.equal(toLocal.state, 'COMMITTED');
      assert.equal(toLocal.activated, true);
      assert.equal(toLocal.verifiedReceipt.verified, true);
      assert.equal(toLocal.activationResult.cwd, path.join(dshHome, 'no-workspace'));
      assert.equal(engine.isResourceFrozen('session', 'local_ses_roundtrip'), false, 'higher epoch activation clears old local retirement');
      assert.ok(cp.callLog.some((c) => c.url.endsWith(`/sessions/${cloudSessionId}/export-active`)));

      // Staging dir cleaned after activation; live session exists and preserves 100% of events & attachments
      const stagingDir = path.join(dshHome, '.wisle-switch-staging', encodeSegment('sw_req_cloud_to_local_2'));
      assert.equal(fs.existsSync(stagingDir), false, 'hidden staging dir must be cleaned after activation');

      const restoredPath = toLocal.activationResult.sessionPath;
      assert.ok(fs.existsSync(restoredPath));
      const lines = decodeSessionLogBytes(fs.readFileSync(restoredPath), true)
        .toString('utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l));
      assert.equal(lines[0].type, 'session');
      assert.equal(lines[0].id, toLocal.verifiedReceipt.rawSessionId);
      assert.equal(lines[0].cwd, path.join(dshHome, 'no-workspace'));
      assert.equal(lines.length - 1, 3);
      assert.equal(lines[2].data.text, 'Hello from local Turn 1');
      assert.equal(lines[3].data.text, 'Cloud Turn 2 reply with report');

      const localImgPath = path.join(dshHome, 'attachments', 'v1', 'objects', seeded.attachments[0].sha256.slice(0, 2), seeded.attachments[0].sha256);
      const cloudFilePath = path.join(dshHome, 'attachments', 'v1', 'file-objects', cloudFileSha.slice(0, 2), cloudFileSha);
      assert.deepEqual(fs.readFileSync(localImgPath), localImg);
      assert.deepEqual(fs.readFileSync(cloudFilePath), cloudFile);
    } finally {
      await cp.close();
    }
  });
});

test('idempotent replay with same requestId returns existing receipt and digest conflict throws IDEMPOTENCY_DIGEST_MISMATCH', async () => {
  await withOwnedTempDir('wisle-switch-idemp-', async (tmpDir) => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    const cwd = path.join(tmpDir, 'repo');
    fs.mkdirSync(cwd, { recursive: true });
    seedLocalSession(dshHome, { sessionId: 'ses_idemp', cwd, turns: [{ text: 'Turn 1' }] });

    const cp = await startMockControlPlane();
    try {
      const engine = createExecutionSwitchEngine({
        apiClient: createCloudApiClient(),
        getDefaultDshHome: () => dshHome,
        getActiveSession: () => ({ serverOrigin: cp.origin, accessToken: 'tok-a', userId: 'u_a' }),
        getActiveSpaceId: () => 'spc_1',
      });

      const first = await engine.startSwitch({
        requestId: 'sw_idemp_same',
        resourceId: 'ses_idemp',
        spaceId: 'spc_1',
        target: 'cloud-sandbox',
        cwd,
      });
      const commitsBefore = cp.callLog.filter((c) => c.url.endsWith('/commit')).length;

      const replay = await engine.startSwitch({
        requestId: 'sw_idemp_same',
        resourceId: 'ses_idemp',
        spaceId: 'spc_1',
        target: 'cloud-sandbox',
        cwd,
      });
      assert.equal(replay.operationId, first.operationId);
      assert.equal(replay.state, 'COMMITTED');
      assert.equal(replay.verifiedReceipt.rawSessionId, first.verifiedReceipt.rawSessionId);
      assert.equal(cp.callLog.filter((c) => c.url.endsWith('/commit')).length, commitsBefore);

      await assert.rejects(
        () => engine.startSwitch({
          requestId: 'sw_idemp_same',
          resourceId: 'ses_DIFFERENT',
          spaceId: 'spc_1',
          target: 'cloud-sandbox',
          cwd,
        }),
        (/** @type {any} */ err) => err?.code === CONTRACT.errorCodes.idempotencyDigestMismatch,
      );
    } finally {
      await cp.close();
    }
  });
});

test('fault boundary 1: FREEZING crash persists durable freeze across restart and only unfreezes on confirmed ABORTED', async () => {
  await withOwnedTempDir('wisle-switch-freeze-', async (tmpDir) => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    const cwd = path.join(tmpDir, 'repo');
    fs.mkdirSync(cwd, { recursive: true });
    seedLocalSession(dshHome, { sessionId: 'ses_freeze', cwd, turns: [{ text: 'Turn 1' }] });

    let networkDown = false;
    const cp = await startMockControlPlane({
      onRequest: async (req, res) => {
        if (networkDown) {
          req.socket.destroy();
          return true;
        }
        return false;
      },
    });

    try {
      const apiClient = createCloudApiClient();
      const engine1 = createExecutionSwitchEngine({
        apiClient,
        getDefaultDshHome: () => dshHome,
        getActiveSession: () => ({ serverOrigin: cp.origin, accessToken: 'tok-a', userId: 'u_a' }),
        getActiveSpaceId: () => 'spc_1',
        drainLocalWrites: () => {
          // Simulate sudden process crash / network outage right after durable freeze is written.
          networkDown = true;
          throw Object.assign(new Error('simulated process crash during freeze drain'), { code: 'PROCESS_CRASH' });
        },
      });

      await assert.rejects(
        () => engine1.startSwitch({
          requestId: 'sw_crash_freeze',
          resourceId: 'ses_freeze',
          spaceId: 'spc_1',
          target: 'cloud-sandbox',
          cwd,
        }),
        (/** @type {any} */ err) => err?.code === 'PROCESS_CRASH',
      );

      // Process restarts: fresh engine reading persisted state.json
      const engine2 = createExecutionSwitchEngine({
        apiClient,
        getDefaultDshHome: () => dshHome,
        getActiveSession: () => ({ serverOrigin: cp.origin, accessToken: 'tok-a', userId: 'u_a' }),
        getActiveSpaceId: () => 'spc_1',
      });
      assert.equal(engine2.isResourceFrozen('session', 'ses_freeze'), true, 'durable freeze must survive restart');

      // Control plane still unreachable -> UNKNOWN_PENDING_CONFIRMATION and NEVER unfreeze
      const bootOffline = await engine2.reconcilePendingSwitchesOnBoot();
      assert.equal(bootOffline.pendingConfirmation.length, 1);
      assert.equal(bootOffline.pendingConfirmation[0].state, UNKNOWN_PENDING_STATE);
      assert.equal(engine2.isResourceFrozen('session', 'ses_freeze'), true, 'unreachable control plane must NEVER unfreeze source');

      // Control plane comes back and confirms ABORTED -> source safely unfrozen
      networkDown = false;
      cp.ops.get('sw_crash_freeze').state = 'ABORTED';
      const bootAborted = await engine2.reconcilePendingSwitchesOnBoot();
      assert.equal(bootAborted.reconciled.length, 1);
      assert.equal(bootAborted.reconciled[0].state, 'ABORTED');
      assert.equal(engine2.isResourceFrozen('session', 'ses_freeze'), false, 'confirmed ABORTED with matching epoch unfreezes source');
    } finally {
      await cp.close();
    }
  });
});

test('fault boundary 2: PREPARED timeout reuses the same hidden staging without creating a duplicate session', async () => {
  await withOwnedTempDir('wisle-switch-prep-', async (tmpDir) => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    const targetCwd = path.join(tmpDir, 'target-repo');
    fs.mkdirSync(targetCwd, { recursive: true });

    const cp = await startMockControlPlane({
      onPrepare: async (req, _res, body, record) => {
        if (record.state === 'SEALED' && !record._droppedPrepareOnce) {
          record._droppedPrepareOnce = true;
          // Control plane persists PREPARED, then HTTP connection drops before client receives response.
          record.verifiedReceipt = body.verifiedReceipt;
          record.state = 'PREPARED';
          req.socket.destroy();
          return true;
        }
        return false;
      },
    });
    // Seed live cloud session directly on control plane
    const cloudImg = Buffer.from('staged-attachment');
    const cloudSha = sha256Hex(cloudImg);
    cp.cloudSessions.set('cloud_live_1', {
      title: 'Prepared Timeout Test',
      events: [
        { type: 'session/title', seq: 0, time: 1700000001000, data: { title: 'Prepared Timeout Test' } },
        { type: 'user/message', seq: 1, time: 1700000002000, data: { text: 'From cloud', attachments: [{ attachmentId: `sha256:${cloudSha}` }] } },
      ],
      attachments: [{ attachmentId: `att_${cloudSha.slice(0, 24)}`, sha256: cloudSha, kind: 'image', mediaType: 'image/png', bytes: cloudImg.byteLength, storageMode: 'bundled' }],
      blobs: { [cloudSha]: cloudImg.toString('base64') },
    });

    try {
      let abortBlocked = true;
      const apiClient = createCloudApiClient();
      const origAbort = apiClient.abortSwitchOperation.bind(apiClient);
      apiClient.abortSwitchOperation = async (...args) => {
        if (abortBlocked) throw Object.assign(new Error('transient timeout'), { code: 'SERVER_UNREACHABLE' });
        return await origAbort(...args);
      };

      const engine = createExecutionSwitchEngine({
        apiClient,
        getDefaultDshHome: () => dshHome,
        getActiveSession: () => ({ serverOrigin: cp.origin, accessToken: 'tok-a', userId: 'u_a' }),
        getActiveSpaceId: () => 'spc_1',
      });

      // Attempt 1 drops response during /prepare (staging exists, sessions/ is still empty!)
      await assert.rejects(
        () => engine.startSwitch({
          requestId: 'sw_prep_timeout',
          resourceId: 'lses_prep_1',
          sourceRawSessionId: 'cloud_live_1',
          spaceId: 'spc_1',
          source: 'cloud-sandbox',
          target: 'local',
          targetCwd,
        }),
        (/** @type {any} */ err) => err?.code === 'SERVER_UNREACHABLE',
      );
      assert.equal(fs.existsSync(path.join(dshHome, 'sessions')), false, 'staging must remain invisible to sessions/ before commit');

      // Attempt 2 retries same requestId -> detects remote PREPARED, reuses same staging & commits!
      abortBlocked = false;
      const resumed = await engine.startSwitch({
        requestId: 'sw_prep_timeout',
        resourceId: 'lses_prep_1',
        sourceRawSessionId: 'cloud_live_1',
        spaceId: 'spc_1',
        source: 'cloud-sandbox',
        target: 'local',
        targetCwd,
      });

      assert.equal(resumed.ok, true);
      assert.equal(resumed.state, 'COMMITTED');
      assert.equal(resumed.activated, true);

      const projectDir = path.join(dshHome, 'sessions', projectKey(targetCwd));
      const sessionDirs = fs.readdirSync(projectDir);
      assert.equal(sessionDirs.length, 1, 'must produce exactly one session with zero duplicates');
      assert.equal(sessionDirs[0], encodeSegment(resumed.verifiedReceipt.rawSessionId));
    } finally {
      await cp.close();
    }
  });
});

test('fault boundary 3: COMMITTED with dropped receipt NEVER aborts or unfreezes source and converges on reconnect (P0-3)', async () => {
  await withOwnedTempDir('wisle-switch-p03-', async (tmpDir) => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    const cwd = path.join(tmpDir, 'repo');
    fs.mkdirSync(cwd, { recursive: true });
    seedLocalSession(dshHome, { sessionId: 'ses_p03', cwd, turns: [{ text: 'Commit drop turn' }] });

    let dropAllRequests = false;
    const cp = await startMockControlPlane({
      onRequest: async (req) => {
        if (dropAllRequests) {
          req.socket.destroy();
          return true;
        }
        return false;
      },
      onCommit: async (req, _res, _body, record) => {
        // Control plane commits atomically, then network drops before client receives response.
        record.state = 'COMMITTED';
        record.placement = {
          activeHostKind: 'cloud-sandbox',
          targetInstanceId: record.targetInstanceId,
          leaseEpoch: record.sourceEpoch + 1,
          currentRootDigest: record.rootDigest,
          rawSessionId: record.verifiedReceipt.rawSessionId,
        };
        dropAllRequests = true;
        req.socket.destroy();
        return true;
      },
    });

    try {
      const engine = createExecutionSwitchEngine({
        apiClient: createCloudApiClient(),
        getDefaultDshHome: () => dshHome,
        getActiveSession: () => ({ serverOrigin: cp.origin, accessToken: 'tok-a', userId: 'u_a' }),
        getActiveSpaceId: () => 'spc_1',
      });

      const outcome = await engine.startSwitch({
        requestId: 'sw_p03_drop',
        resourceId: 'ses_p03',
        spaceId: 'spc_1',
        target: 'cloud-sandbox',
        cwd,
      });

      assert.equal(outcome.ok, false);
      assert.equal(outcome.state, UNKNOWN_PENDING_STATE);
      assert.equal(outcome.confirmationPending, true);
      assert.equal(engine.isResourceFrozen('session', 'ses_p03'), true, 'dropped commit receipt must NEVER unfreeze source');
      assert.equal(cp.callLog.filter((c) => c.url.endsWith('/abort')).length, 0, 'commit error must NEVER call /abort');

      // Reconnect and converge via getSwitch
      dropAllRequests = false;
      const converged = await engine.getSwitch({ operationId: 'sw_p03_drop', spaceId: 'spc_1' });
      assert.equal(converged.ok, true);
      assert.equal(converged.state, 'COMMITTED');
      assert.equal(converged.sourceRetired, true);
      assert.equal(engine.isResourceFrozen('session', 'ses_p03'), true, 'retired source must stay frozen');
    } finally {
      await cp.close();
    }
  });
});

test('fault boundary 4: account switch isolates UI view without breaking in-flight operation authority', async () => {
  await withOwnedTempDir('wisle-switch-auth-', async (tmpDir) => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    const cwd = path.join(tmpDir, 'repo');
    fs.mkdirSync(cwd, { recursive: true });
    seedLocalSession(dshHome, { sessionId: 'ses_auth', cwd, turns: [{ text: 'Alice turn' }] });

    let activeUser = { userId: 'u_alice', accessToken: 'tok-alice', epoch: 1 };
    const cp = await startMockControlPlane({
      onCommit: async () => {
        // User switches desktop account mid-commit!
        activeUser = { userId: 'u_bob', accessToken: 'tok-bob', epoch: 2 };
        return false; // Let commit finish normally on control plane
      },
    });

    try {
      const engine = createExecutionSwitchEngine({
        apiClient: createCloudApiClient(),
        getDefaultDshHome: () => dshHome,
        getActiveSession: () => ({ serverOrigin: cp.origin, accessToken: activeUser.accessToken, userId: activeUser.userId }),
        getActiveSpaceId: () => 'spc_alice',
        getSessionEpoch: () => activeUser.epoch,
      });

      const res = await engine.startSwitch({
        requestId: 'sw_auth_iso',
        resourceId: 'ses_auth',
        spaceId: 'spc_alice',
        target: 'cloud-sandbox',
        cwd,
      });

      // Authoritative state is COMMITTED and source is retired, while UI is flagged stale for Bob
      assert.equal(res.state, 'COMMITTED');
      assert.equal(res.sourceRetired, true);
      assert.equal(res.authMatchesCurrentSession, false);
      assert.equal(res.uiStale, true);

      // Bob's UI-scoped list hides Alice's operation
      const bobScoped = engine.listPendingSwitches({ includeTerminal: true, currentAccountOnly: true });
      assert.equal(bobScoped.switches.length, 0);

      // Switching back to Alice makes it visible and authoritative again
      activeUser = { userId: 'u_alice', accessToken: 'tok-alice', epoch: 1 };
      const aliceScoped = engine.listPendingSwitches({ includeTerminal: true, currentAccountOnly: true });
      assert.equal(aliceScoped.switches.length, 1);
      assert.equal(aliceScoped.switches[0].state, 'COMMITTED');
      assert.equal(aliceScoped.switches[0].uiStale, false);
    } finally {
      await cp.close();
    }
  });
});

test('target receipt missing verified:true or required fields is strictly rejected before commit', async () => {
  await withOwnedTempDir('wisle-switch-verify-', async (tmpDir) => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    const cwd = path.join(tmpDir, 'repo');
    fs.mkdirSync(cwd, { recursive: true });
    seedLocalSession(dshHome, { sessionId: 'ses_bad_rcpt', cwd, turns: [{ text: 'Verify me' }] });

    // Unit checks on validateVerifiedReceipt
    assert.throws(
      () => validateVerifiedReceipt({ ok: true, operationId: 'sw_1' }),
      (/** @type {any} */ err) => err?.code === CONTRACT.errorCodes.verificationFailed,
    );
    assert.throws(
      () => validateVerifiedReceipt({
        ok: true,
        verified: false,
        operationId: 'sw_1',
        rawSessionId: 's1',
        rootDigest: 'a'.repeat(64),
        targetMode: 'cloud-sandbox',
        targetInstanceId: 'sbx_1',
        cwd: '/tmp',
      }),
      (/** @type {any} */ err) => err?.code === CONTRACT.errorCodes.verificationFailed,
    );

    const cp = await startMockControlPlane({
      onPrepare: async (_req, res, body, record) => {
        // Malicious / buggy server returns 200 without verified: true and missing cwd
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          data: {
            ...record,
            verifiedReceipt: { ok: true, operationId: record.operationId, rawSessionId: 'cloud_1', rootDigest: body.rootDigest },
          },
        }));
        return true;
      },
    });

    try {
      const engine = createExecutionSwitchEngine({
        apiClient: createCloudApiClient(),
        getDefaultDshHome: () => dshHome,
        getActiveSession: () => ({ serverOrigin: cp.origin, accessToken: 'tok-a', userId: 'u_a' }),
        getActiveSpaceId: () => 'spc_1',
      });

      await assert.rejects(
        () => engine.startSwitch({
          requestId: 'sw_bad_verify',
          resourceId: 'ses_bad_rcpt',
          spaceId: 'spc_1',
          target: 'cloud-sandbox',
          cwd,
        }),
        (/** @type {any} */ err) => err?.code === CONTRACT.errorCodes.verificationFailed,
      );
      assert.equal(cp.callLog.filter((c) => c.url.endsWith('/commit')).length, 0, 'unverified prepare must never reach /commit');
      assert.equal(cp.ops.get('sw_bad_verify').state, 'ABORTED');
      assert.equal(engine.isResourceFrozen('session', 'ses_bad_rcpt'), false, 'aborted before commit safely unfreezes source');
    } finally {
      await cp.close();
    }
  });
});

test('narrow whaleCodec hooks and portable-bundle upToSeq / staging isolation / placement cwd & preset checks', async () => {
  await withOwnedTempDir('wisle-switch-whale-', async (tmpDir) => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    const botHome = path.join(dshHome, 'data', 'bots', 'whale-alpha');
    fs.mkdirSync(botHome, { recursive: true });
    seedLocalSession(dshHome, {
      sessionId: 'bot_home_ses_1',
      cwd: botHome,
      agentPreset: 'dsh-bot',
      turns: [{ text: 'Turn 1' }, { text: 'Turn 2' }, { text: 'Turn 3' }],
    });

    // upToSeq=1 keeps title (seq 0) + Turn 1 (seq 1) only
    const partial = packLocalSessionToBundle({
      dshHome,
      sessionId: 'bot_home_ses_1',
      cwd: botHome,
      upToSeq: 1,
      expectedAgentPreset: 'dsh-bot',
    });
    assert.equal(partial.eventCount, 2);
    assert.equal(partial.tailSeq, 1);

    // Root manifest builds & digests cleanly
    const manifest = buildImmutableRootManifest({
      operationId: 'sw_whale_1',
      sourceEpoch: 1,
      parentRootDigest: null,
      watermarks: { capturedAtMs: 1700000000000, sessionTailSeqs: { bot_home_ses_1: 1 } },
      sessions: [{
        logicalSessionId: 'bot_home_ses_1',
        rawSessionId: 'bot_home_ses_1',
        tailSeq: 1,
        bundleSha256: partial.bundleSha256,
        eventCount: 2,
        attachments: [],
      }],
      whaleDomain: { botStateDigest: sha256Hex('bot-domain-state'), files: [] },
    });
    const rootDigest = computeRootDigest(manifest);
    assert.match(rootDigest, /^[0-9a-f]{64}$/);

    // Placement cwd violation is rejected during staging
    const targetHome = path.join(tmpDir, 'target-home');
    assert.throws(
      () => stageBundleToLocalHiddenDir(partial, {
        dshHome: targetHome,
        operationId: 'sw_bad_cwd',
        localSessionId: 'restored_bot_1',
        targetCwd: path.join(tmpDir, 'wrong-dir'),
        expectedRootDigest: rootDigest,
        expectedPlacement: { allowedCwd: path.join(targetHome, 'data', 'bots', 'whale-alpha'), agentPreset: 'dsh-bot' },
      }),
      (/** @type {any} */ err) => err?.code === 'VALIDATION_ERROR',
    );

    // Valid staging + discard does not touch live sessions/
    const stagedReceipt = stageBundleToLocalHiddenDir(partial, {
      dshHome: targetHome,
      operationId: 'sw_stage_discard',
      localSessionId: 'restored_bot_2',
      expectedRootDigest: rootDigest,
      expectedPlacement: { allowedCwd: path.join(targetHome, 'data', 'bots', 'whale-alpha'), agentPreset: 'dsh-bot' },
    });
    assert.equal(stagedReceipt.verified, true);
    assert.equal(fs.existsSync(path.join(targetHome, 'sessions')), false);
    const discarded = discardLocalStagedSession({ dshHome: targetHome, operationId: 'sw_stage_discard' });
    assert.equal(discarded.discarded, true);

    // Narrow whaleCodec invocation on ExecutionSwitchEngine (sealBotDomainState only for local->cloud)
    const cp = await startMockControlPlane();
    try {
      let sealedCalled = false;
      const engine = createExecutionSwitchEngine({
        apiClient: createCloudApiClient(),
        getDefaultDshHome: () => dshHome,
        getActiveSession: () => ({ serverOrigin: cp.origin, accessToken: 'tok-a', userId: 'u_a' }),
        getActiveSpaceId: () => 'spc_bot',
        whaleCodec: {
          sealBotDomainState: async (ctx) => {
            sealedCalled = true;
            return { botId: ctx.botId, botStateDigest: sha256Hex('whale-state-v1'), files: [{ relPath: 'SOUL.md', sha256: sha256Hex('soul'), bytes: 4 }] };
          },
        },
      });
      const botSwitch = await engine.startSwitch({
        requestId: 'sw_bot_codec_1',
        resourceKind: 'bot',
        resourceId: 'bot_alpha',
        sourceRawSessionId: 'bot_home_ses_1',
        spaceId: 'spc_bot',
        target: 'cloud-sandbox',
        cwd: botHome,
        expectedAgentPreset: 'dsh-bot',
      });
      assert.equal(sealedCalled, true);
      assert.equal(botSwitch.state, 'COMMITTED');
      assert.ok(cp.ops.get('sw_bot_codec_1').rootManifest.whaleDomain);
    } finally {
      await cp.close();
    }
  });
});

test('Wisle-Cloud wrapped { switch, replayed, placement } envelopes, seal watermarks, and clean materializeOnSandbox prepare bundle wire contract', async () => {
  await withOwnedTempDir('wisle-switch-wire-', async (tmpDir) => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    const cwd = path.join(tmpDir, 'repo');
    fs.mkdirSync(cwd, { recursive: true });
    seedLocalSession(dshHome, { sessionId: 'ses_wire_1', cwd, turns: [{ text: 'Wire contract turn' }] });

    /** @type {Record<string, any>} */
    const seenBodies = {};
    /** @type {Record<string, any>} */
    let currentSwitch = null;

    const server = http.createServer(async (req, res) => {
      const raw = req.method === 'POST' ? /** @type {string} */ (await readBodyLimited(req, 8 * 1024 * 1024, { res })) : '';
      const body = raw ? JSON.parse(raw) : {};
      const url = req.url || '';
      const reply = (/** @type {any} */ data, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data }));
      };

      if (req.method === 'POST' && url === '/api/v1/spaces/spc_wire/switches') {
        seenBodies.create = body;
        currentSwitch = {
          operationId: body.operationId,
          spaceId: 'spc_wire',
          resourceKind: body.resourceKind,
          resourceId: body.resourceId,
          requestDigest: body.requestDigest,
          sourceHost: body.sourceHost,
          sourceEpoch: body.sourceEpoch ?? hooks.serverAuthoritativeEpoch ?? 1,
          targetHost: body.targetHost,
          targetInstanceId: 'sbx_wire_1',
          preallocatedTargetIds: { rawSessionId: 'cloud_wire_ses_1' },
          rootDigest: null,
          state: 'REQUESTED',
          verifiedReceipt: null,
        };
        return reply({ switch: currentSwitch, replayed: false }, 201);
      }
      if (req.method === 'POST' && url.endsWith('/seal')) {
        seenBodies.seal = body;
        currentSwitch = { ...currentSwitch, state: 'SEALED', rootDigest: body.rootDigest, watermarks: body.watermarks };
        return reply({ switch: currentSwitch });
      }
      if (req.method === 'POST' && url.endsWith('/prepare')) {
        seenBodies.prepare = body;
        const verifiedReceipt = {
          ok: true,
          verified: true,
          operationId: currentSwitch.operationId,
          rawSessionId: 'cloud_wire_ses_1',
          rootDigest: body.rootDigest,
          targetMode: 'cloud-sandbox',
          targetInstanceId: 'sbx_wire_1',
          cwd: '/home/wisle/.dsh/workspaces/spc_wire',
        };
        currentSwitch = { ...currentSwitch, state: 'PREPARED', verifiedReceipt };
        return reply({ switch: currentSwitch });
      }
      if (req.method === 'POST' && url.endsWith('/commit')) {
        seenBodies.commit = body;
        const placement = { activeHostKind: 'cloud-sandbox', targetInstanceId: 'sbx_wire_1', leaseEpoch: 2, currentRootDigest: currentSwitch.rootDigest };
        currentSwitch = { ...currentSwitch, state: 'COMMITTED' };
        return reply({ switch: currentSwitch, placement });
      }
      if (req.method === 'GET' && url.includes('/switches/')) {
        return reply({ switch: currentSwitch });
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: url } }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
    try {
      const engine = createExecutionSwitchEngine({
        apiClient: createCloudApiClient(),
        getDefaultDshHome: () => dshHome,
        getActiveSession: () => ({ serverOrigin: `http://127.0.0.1:${addr.port}`, accessToken: 'tok-wire', userId: 'u_wire' }),
        getActiveSpaceId: () => 'spc_wire',
      });
      const out = await engine.startSwitch({
        requestId: 'sw_wire_envelope_1',
        resourceId: 'ses_wire_1',
        spaceId: 'spc_wire',
        target: 'cloud-sandbox',
        cwd,
      });

      assert.equal(out.ok, true);
      assert.equal(out.state, 'COMMITTED');
      assert.equal(out.placement?.leaseEpoch, 2);
      assert.equal(out.verifiedReceipt?.rawSessionId, 'cloud_wire_ses_1');
      // Seal carries watermarks
      assert.ok(seenBodies.seal.watermarks && typeof seenBodies.seal.watermarks === 'object');
      assert.equal(seenBodies.seal.watermarks.sessionTailSeqs.ses_wire_1, 1);
      // Prepare carries materializeOnSandbox: true and clean bundle wire shape only
      assert.equal(seenBodies.prepare.materializeOnSandbox, true);
      assert.equal(seenBodies.prepare.staging, true);
      assert.deepEqual(Object.keys(seenBodies.prepare.bundle).sort(), ['blobs', 'bundleSha256', 'eventsGzipBase64', 'manifest']);
      assert.equal(seenBodies.prepare.bundle.uploadBodyBytes, undefined);
    } finally {
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    }
  });
});

test('bot switch fails closed with WHALE_CODEC_UNAVAILABLE when whaleCodec is missing, and passes preallocatedHomeSessionId/targetHost/whaleDomain on cloud->local', async () => {
  await withOwnedTempDir('wisle-switch-bot-glue-', async (tmpDir) => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    const botHome = path.join(dshHome, 'data', 'bots', 'whale-beta');
    fs.mkdirSync(botHome, { recursive: true });
    seedLocalSession(dshHome, {
      sessionId: 'bot_beta_home_1',
      cwd: botHome,
      agentPreset: 'dsh-bot',
      turns: [{ text: 'Bot local turn 1' }],
    });

    const cloudWhaleDomain = {
      schemaVersion: 1,
      botId: 'bot_beta',
      folder: 'whale-beta',
      botStateDigest: sha256Hex('cloud-bot-beta-state'),
      files: [{ relPath: 'NOTES.md', sha256: sha256Hex('cloud-notes'), bytes: 11, contentBase64: Buffer.from('cloud-notes').toString('base64') }],
    };
    /** @type {Record<string, any>} */
    let capturedPrepareBody = null;
    const cp = await startMockControlPlane({
      onRequest: async (req, res, _body, ctx) => {
        if (req.method === 'POST' && req.url === '/api/v1/spaces/spc_bot/sessions/cloud_bot_ses_1/export-active') {
          const live = ctx.cloudSessions.get('cloud_bot_ses_1');
          const freshBundle = buildCloudBundle({
            sessionId: 'cloud_bot_ses_1',
            spaceId: 'spc_bot',
            title: live.title,
            events: live.events,
            attachments: live.attachments,
            blobs: live.blobs,
            agentPreset: 'dsh-bot',
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, data: { bundle: freshBundle, tailSeq: live.events.length - 1, eventCount: live.events.length, whaleDomain: cloudWhaleDomain } }));
          return true;
        }
        return false;
      },
      onPrepare: async (_req, _res, body) => {
        capturedPrepareBody = body;
        return false;
      },
    });
    cp.cloudSessions.set('cloud_bot_ses_1', {
      title: 'Bot Beta Cloud',
      events: [
        { type: 'session/title', seq: 0, time: 1700000001000, data: { title: 'Bot Beta Cloud' } },
        { type: 'assistant/message', seq: 1, time: 1700000002000, data: { text: 'Bot cloud turn' } },
      ],
      attachments: [],
      blobs: {},
      agentPreset: 'dsh-bot',
    });

    try {
      // 1) Missing whaleCodec must fail closed with WHALE_CODEC_UNAVAILABLE (both directions)
      const engineNoCodec = createExecutionSwitchEngine({
        apiClient: createCloudApiClient(),
        getDefaultDshHome: () => dshHome,
        getActiveSession: () => ({ serverOrigin: cp.origin, accessToken: 'tok-a', userId: 'u_a' }),
        getActiveSpaceId: () => 'spc_bot',
      });
      await assert.rejects(
        () => engineNoCodec.startSwitch({
          requestId: 'sw_bot_no_codec_l2c',
          resourceKind: 'bot',
          resourceId: 'bot_beta',
          sourceRawSessionId: 'bot_beta_home_1',
          spaceId: 'spc_bot',
          target: 'cloud-sandbox',
          cwd: botHome,
        }),
        (/** @type {any} */ err) => err?.code === 'WHALE_CODEC_UNAVAILABLE',
      );
      await assert.rejects(
        () => engineNoCodec.startSwitch({
          requestId: 'sw_bot_no_codec_c2l',
          resourceKind: 'bot',
          resourceId: 'bot_beta',
          sourceRawSessionId: 'cloud_bot_ses_1',
          spaceId: 'spc_bot',
          source: 'cloud-sandbox',
          target: 'local',
          targetCwd: botHome,
        }),
        (/** @type {any} */ err) => err?.code === 'WHALE_CODEC_UNAVAILABLE',
      );

      // 2) With whaleCodec: local->cloud sends rootManifest.whaleDomain to /prepare,
      //    and cloud->local passes preallocatedHomeSessionId, targetHost, and whaleDomain to hydrateBotDomainState
      /** @type {Record<string, any> | null} */
      let hydratedArgs = null;
      const engineWithCodec = createExecutionSwitchEngine({
        apiClient: createCloudApiClient(),
        getDefaultDshHome: () => dshHome,
        getActiveSession: () => ({ serverOrigin: cp.origin, accessToken: 'tok-a', userId: 'u_a' }),
        getActiveSpaceId: () => 'spc_bot',
        getDeviceId: () => 'dev_local_beta',
        whaleCodec: {
          sealBotDomainState: async (ctx) => ({
            schemaVersion: 1,
            botId: ctx.botId,
            folder: 'whale-beta',
            botStateDigest: sha256Hex('local-bot-beta-state'),
            files: [{ relPath: 'SOUL.md', sha256: sha256Hex('soul'), bytes: 4 }],
          }),
          hydrateBotDomainState: async (ctx) => {
            hydratedArgs = ctx;
            return { ok: true };
          },
        },
      });

      const l2c = await engineWithCodec.startSwitch({
        requestId: 'sw_bot_glue_l2c',
        resourceKind: 'bot',
        resourceId: 'bot_beta',
        sourceRawSessionId: 'bot_beta_home_1',
        spaceId: 'spc_bot',
        target: 'cloud-sandbox',
        cwd: botHome,
        expectedAgentPreset: 'dsh-bot',
      });
      assert.equal(l2c.state, 'COMMITTED');
      assert.equal(capturedPrepareBody?.rootManifest?.whaleDomain?.botId, 'bot_beta');

      const c2l = await engineWithCodec.startSwitch({
        requestId: 'sw_bot_glue_c2l',
        resourceKind: 'bot',
        resourceId: 'bot_beta',
        sourceRawSessionId: 'cloud_bot_ses_1',
        spaceId: 'spc_bot',
        source: 'cloud-sandbox',
        target: 'local',
        sourceEpoch: 2,
        targetCwd: botHome,
        expectedAgentPreset: 'dsh-bot',
      });
      assert.equal(c2l.state, 'COMMITTED');
      assert.ok(hydratedArgs, 'hydrateBotDomainState must be called on cloud->local bot switch');
      assert.equal(hydratedArgs.preallocatedHomeSessionId, c2l.preallocatedTargetIds.rawSessionId);
      assert.equal(hydratedArgs.targetHost?.kind, 'local');
      assert.equal(hydratedArgs.targetHost?.hostId, 'dev_local_beta');
      assert.deepEqual(hydratedArgs.whaleDomain, cloudWhaleDomain);
      assert.deepEqual(hydratedArgs.rootManifest?.whaleDomain, cloudWhaleDomain);
    } finally {
      await cp.close();
    }
  });
});

test('cloud-to-local omits undefined sourceEpoch so control plane resolves authoritative leaseEpoch and avoids fake POSIX cwd on Windows', async () => {
  await withOwnedTempDir('wisle-switch-ep-', async (dir) => {
    const dshHome = path.join(dir, 'dsh-home');
    const cp = await startMockControlPlane({ serverAuthoritativeEpoch: 2 });
    cp.cloudSessions.set('ses_cloud_ep2', {
      title: 'Epoch Seed',
      events: [
        { type: 'session/header', seq: 0, ts: 1700000001000, data: { sessionId: 'ses_cloud_ep2', cwd: '/home/wisle/.dsh/workspace' } },
        { type: 'session/title', seq: 1, ts: 1700000001001, data: { title: 'Epoch Seed', messageSeqs: [], source: { kind: 'user' } } },
      ],
      attachments: [],
      blobs: {},
    });
    try {
      const apiClient = createCloudApiClient();
      const engine = createExecutionSwitchEngine({
        apiClient,
        getDefaultDshHome: () => dshHome,
        getActiveSession: () => ({ serverOrigin: cp.origin, accessToken: 'tok_ep', userId: 'usr_ep' }),
        getActiveSpaceId: () => 'spc_ep',
        getDeviceId: () => 'dev_ep',
      });
      const res = await engine.startSwitch({
        requestId: 'sw_c2l_auto_epoch',
        resourceKind: 'session',
        resourceId: 'ses_cloud_ep2',
        sourceRawSessionId: 'ses_cloud_ep2',
        spaceId: 'spc_ep',
        source: 'cloud-sandbox',
        target: 'local',
        targetCwd: '/home/wisle/.dsh/workspace',
      });
      assert.equal(res.state, 'COMMITTED');
      assert.equal(res.sourceEpoch, 2);
      const createCall = cp.callLog.find((c) => c.method === 'POST' && c.url === '/api/v1/spaces/spc_ep/switches');
      assert.equal(createCall?.body?.sourceEpoch, undefined, 'cloud-to-local must not hardcode sourceEpoch=1 when omitted');
      if (process.platform === 'win32') {
        assert.ok(String(res.verifiedReceipt?.cwd || '').startsWith(path.resolve(dshHome)), `expected local dshHome fallback cwd, got ${res.verifiedReceipt?.cwd}`);
      }
    } finally {
      await cp.close();
    }
  });
});

test('workspace code sync roundtrip: local -> cloud -> cloud edits -> local auto-restores cwd & code while preserving .git/node_modules, plus multi-round & fail-closed guards', async () => {
  await withOwnedTempDir('wisle-switch-ws-sync-', async (tmpDir) => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    const projectDir = path.join(tmpDir, 'my-code-app');
    const cloudSandboxRoot = path.join(tmpDir, 'mock-cloud-sandboxes');
    fs.mkdirSync(path.join(projectDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(projectDir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(projectDir, 'node_modules', 'dep'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'src', 'main.js'), 'export const version = 1;\n');
    fs.writeFileSync(path.join(projectDir, 'src', 'obsolete.js'), 'export const old = true;\n');
    fs.writeFileSync(path.join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(projectDir, 'node_modules', 'dep', 'index.js'), 'module.exports = 1;\n');

    seedLocalSession(dshHome, {
      sessionId: 'ses_code_local_1',
      cwd: projectDir,
      title: 'Code Sync Session',
      turns: [{ text: 'Initial local coding turn' }],
    });

    /** @type {Map<string, string>} */
    const cloudSessionWorkspaces = new Map();
    let simulateUnsupportedServer = false;

    const cp = await startMockControlPlane({
      onRequest: async (req, res, body, ctx) => {
        const prepMatch = /^\/api\/v1\/spaces\/([^/]+)\/switches\/([^/]+)\/prepare$/.exec(req.url || '');
        if (req.method === 'POST' && prepMatch) {
          const spaceId = decodeURIComponent(prepMatch[1]);
          const opId = decodeURIComponent(prepMatch[2]);
          const record = ctx.ops.get(opId);
          if (record && record.targetHost.kind === 'cloud-sandbox') {
            const rawSessionId = record.preallocatedTargetIds.rawSessionId;
            const bundle = body.bundle;
            const uncompressed = zlib.gunzipSync(Buffer.from(bundle.eventsGzipBase64, 'base64')).toString('utf8');
            const parsedEvents = uncompressed.split('\n').filter(Boolean).map((l) => JSON.parse(l));
            ctx.cloudSessions.set(rawSessionId, {
              bundle,
              events: parsedEvents,
              attachments: bundle.manifest.attachments || [],
              blobs: { ...(bundle.blobs || {}) },
              title: bundle.manifest.title,
              agentPreset: bundle.manifest.lineage?.agentPreset || undefined,
            });
            let wsReceipt = {};
            if (!simulateUnsupportedServer && body.workspaceSnapshot) {
              const sbxWsDir = path.join(cloudSandboxRoot, rawSessionId, body.workspaceSnapshot.workspaceSlug);
              const unpacked = verifyAndUnpackWorkspaceSnapshot(body.workspaceSnapshot, sbxWsDir);
              cloudSessionWorkspaces.set(rawSessionId, sbxWsDir);
              wsReceipt = {
                workspaceSynced: true,
                workspaceDigest: unpacked.workspaceDigest,
                workspaceFileCount: unpacked.fileCount,
              };
            }
            record.verifiedReceipt = {
              ok: true,
              verified: true,
              operationId: opId,
              rawSessionId,
              sessionId: rawSessionId,
              rootDigest: body.rootDigest,
              targetMode: record.targetHost.kind,
              targetInstanceId: record.targetInstanceId,
              cwd: `/home/wisle/.dsh/workspaces/${spaceId}/${body.workspaceSnapshot?.workspaceSlug || 'default'}`,
              staged: true,
              ...wsReceipt,
            };
            record.state = 'PREPARED';
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, data: { ...record, verifiedReceipt: record.verifiedReceipt } }));
            return true;
          }
        }
        const exportMatch = /^\/api\/v1\/spaces\/([^/]+)\/sessions\/([^/]+)\/export-active$/.exec(req.url || '');
        if (req.method === 'POST' && exportMatch) {
          const spaceId = decodeURIComponent(exportMatch[1]);
          const sessionId = decodeURIComponent(exportMatch[2]);
          const live = ctx.cloudSessions.get(sessionId);
          if (!live) return false;
          const freshBundle = buildCloudBundle({
            sessionId,
            spaceId,
            title: live.title,
            events: live.events,
            attachments: live.attachments,
            blobs: live.blobs,
            agentPreset: live.agentPreset,
          });
          const sbxWsDir = cloudSessionWorkspaces.get(sessionId);
          const workspaceSnapshot = body.includeWorkspace && sbxWsDir
            ? packLocalWorkspace(sbxWsDir).snapshot
            : undefined;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            data: {
              bundle: freshBundle,
              tailSeq: live.events.length - 1,
              eventCount: live.events.length,
              ...(workspaceSnapshot ? { workspaceSnapshot } : {}),
            },
          }));
          return true;
        }
        return false;
      },
    });

    try {
      const engine = createExecutionSwitchEngine({
        apiClient: createCloudApiClient(),
        getDefaultDshHome: () => dshHome,
        getActiveSession: () => ({ serverOrigin: cp.origin, accessToken: 'tok-ws', userId: 'u_ws' }),
        getActiveSpaceId: () => 'spc_ws',
        getDeviceId: () => 'dev_ws_1',
      });

      // 1) Fail-closed when cloud server does not confirm workspaceSynced: true
      simulateUnsupportedServer = true;
      await assert.rejects(
        () => engine.startSwitch({
          requestId: 'sw_ws_unsupported',
          resourceId: 'ses_code_local_1',
          spaceId: 'spc_ws',
          target: 'cloud-sandbox',
          cwd: projectDir,
        }),
        (/** @type {any} */ err) => err?.code === CONTRACT.errorCodes.workspaceSyncUnsupported,
      );
      assert.equal(engine.isResourceFrozen('session', 'ses_code_local_1'), false, 'unsupported abort must unfreeze local source');

      // 2) Full local -> cloud switch syncs project source files (without .git / node_modules)
      simulateUnsupportedServer = false;
      const toCloud = await engine.startSwitch({
        requestId: 'sw_ws_l2c_1',
        resourceId: 'ses_code_local_1',
        spaceId: 'spc_ws',
        target: 'cloud-sandbox',
        cwd: projectDir,
      });
      assert.equal(toCloud.state, 'COMMITTED');
      assert.equal(toCloud.workspaceSync?.synced, true);
      assert.equal(toCloud.workspaceSync?.localCwd, path.resolve(projectDir));
      const cloudSessionId = toCloud.verifiedReceipt.rawSessionId;
      const sbxDir = cloudSessionWorkspaces.get(cloudSessionId);
      assert.ok(sbxDir, 'cloud sandbox must materialize workspace snapshot');
      assert.equal(fs.readFileSync(path.join(sbxDir, 'src', 'main.js'), 'utf8'), 'export const version = 1;\n');
      assert.equal(fs.existsSync(path.join(sbxDir, '.git')), false);
      assert.equal(fs.existsSync(path.join(sbxDir, 'node_modules')), false);

      // 3) Simulate edits in cloud sandbox (modify main.js, delete obsolete.js, add feature.js)
      fs.writeFileSync(path.join(sbxDir, 'src', 'main.js'), 'export const version = 2;\n');
      fs.rmSync(path.join(sbxDir, 'src', 'obsolete.js'));
      fs.writeFileSync(path.join(sbxDir, 'src', 'feature.js'), 'export const feat = "cloud";\n');

      // 4) Local concurrent edit triggers fail-closed WORKSPACE_LOCAL_CONFLICT before commit
      //    and sends unfreezeSessionId = sourceRawSessionId (NOT logical resourceId) to /abort
      fs.writeFileSync(path.join(projectDir, 'src', 'main.js'), 'export const version = 999;\n');
      await assert.rejects(
        () => engine.startSwitch({
          requestId: 'sw_ws_c2l_conflict',
          resourceId: 'ses_code_local_1',
          sourceRawSessionId: cloudSessionId,
          spaceId: 'spc_ws',
          source: 'cloud-sandbox',
          target: 'local',
        }),
        (/** @type {any} */ err) => err?.code === CONTRACT.errorCodes.workspaceLocalConflict,
      );
      const conflictAbortCall = cp.callLog.find((c) => c.method === 'POST' && c.url.endsWith('/sw_ws_c2l_conflict/abort'));
      assert.equal(conflictAbortCall?.body?.unfreezeSessionId, cloudSessionId, 'cloud-to-local abort must pass unfreezeSessionId = sourceRawSessionId');
      // Local files remain completely intact after aborted conflict
      assert.equal(fs.readFileSync(path.join(projectDir, 'src', 'main.js'), 'utf8'), 'export const version = 999;\n');
      assert.equal(fs.existsSync(path.join(projectDir, 'src', 'obsolete.js')), true);

      // 5) Restore clean baseline locally (and add an untracked local note), then cloud -> local WITHOUT targetCwd
      fs.writeFileSync(path.join(projectDir, 'src', 'main.js'), 'export const version = 1;\n');
      fs.writeFileSync(path.join(projectDir, 'local-untracked.md'), 'do not delete\n');
      const toLocal = await engine.startSwitch({
        requestId: 'sw_ws_c2l_1',
        resourceId: cloudSessionId,
        sourceRawSessionId: cloudSessionId,
        spaceId: 'spc_ws',
        source: 'cloud-sandbox',
        target: 'local',
      });
      assert.equal(toLocal.state, 'COMMITTED');
      assert.equal(toLocal.workspaceSync?.synced, true);
      assert.equal(path.resolve(toLocal.verifiedReceipt.cwd), path.resolve(projectDir), 'original localCwd must be auto-restored from workspaceBindings');
      assert.equal(fs.readFileSync(path.join(projectDir, 'src', 'main.js'), 'utf8'), 'export const version = 2;\n');
      assert.equal(fs.readFileSync(path.join(projectDir, 'src', 'feature.js'), 'utf8'), 'export const feat = "cloud";\n');
      assert.equal(fs.existsSync(path.join(projectDir, 'src', 'obsolete.js')), false);
      assert.equal(fs.readFileSync(path.join(projectDir, 'local-untracked.md'), 'utf8'), 'do not delete\n');
      assert.equal(fs.readFileSync(path.join(projectDir, '.git', 'HEAD'), 'utf8'), 'ref: refs/heads/main\n');
      assert.equal(fs.readFileSync(path.join(projectDir, 'node_modules', 'dep', 'index.js'), 'utf8'), 'module.exports = 1;\n');

      // 6) Second round-trip: edit locally and switch back to cloud using the restored local session
      fs.writeFileSync(path.join(projectDir, 'src', 'main.js'), 'export const version = 3;\n');
      const toCloud2 = await engine.startSwitch({
        requestId: 'sw_ws_l2c_2',
        resourceId: toLocal.verifiedReceipt.rawSessionId,
        spaceId: 'spc_ws',
        target: 'cloud-sandbox',
        cwd: projectDir,
      });
      assert.equal(toCloud2.state, 'COMMITTED');
      assert.equal(toCloud2.workspaceSync?.synced, true);
      const sbxDir2 = cloudSessionWorkspaces.get(toCloud2.verifiedReceipt.rawSessionId);
      assert.ok(sbxDir2);
      assert.equal(fs.readFileSync(path.join(sbxDir2, 'src', 'main.js'), 'utf8'), 'export const version = 3;\n');
    } finally {
      await cp.close();
    }
  });
});

test('Phase 2 P0-1: bot switch terminal outcomes synchronize bots.db placement fencing (retire / unfreeze / activate)', async () => {
  await withOwnedTempDir('wisle-switch-bot-fence-', async (tmpDir) => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    const botHomeDir = path.join(tmpDir, 'bot-home');
    fs.mkdirSync(botHomeDir, { recursive: true });
    seedLocalSession(dshHome, { sessionId: 'ses_bot_home_1', cwd: botHomeDir, turns: [{ text: 'Bot turn 1' }] });

    const fenceEvents = [];
    const whaleCodec = {
      async sealBotDomainState(ctx) {
        fenceEvents.push({ op: 'seal', botId: ctx.botId, operationId: ctx.operationId });
        return { version: 1, botId: ctx.botId, files: {} };
      },
      async hydrateBotDomainState(ctx) {
        fenceEvents.push({ op: 'hydrate', botId: ctx.botId, operationId: ctx.operationId, staging: ctx.staging });
        return { ok: true };
      },
      async retireBotAfterSwitch(ctx) {
        fenceEvents.push({ op: 'retire', botId: ctx.botId, operationId: ctx.operationId, nextEpoch: ctx.nextEpoch, activeHostKind: ctx.activeHostKind });
        return { retired: true };
      },
      async unfreezeBotIfAborted(ctx) {
        fenceEvents.push({ op: 'unfreeze', botId: ctx.botId, operationId: ctx.operationId, sourceEpoch: ctx.sourceEpoch });
        return { unfrozen: true };
      },
      async activateBotPlacement(ctx) {
        fenceEvents.push({ op: 'activate', botId: ctx.botId, operationId: ctx.operationId, leaseEpoch: ctx.leaseEpoch, activeHostKind: ctx.activeHostKind });
        return { retired: false, frozenOperationId: null };
      },
    };

    let failPrepareOnce = true;
    const cp = await startMockControlPlane({
      onPrepare: async (_req, res) => {
        if (failPrepareOnce) {
          failPrepareOnce = false;
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: { code: 'SANDBOX_PREPARE_FAILED', message: 'boom' } }));
          return true;
        }
        return false;
      },
    });

    try {
      const engine = createExecutionSwitchEngine({
        apiClient: createCloudApiClient(),
        getDefaultDshHome: () => dshHome,
        getActiveSession: () => ({ serverOrigin: cp.origin, accessToken: 'tok-bot', userId: 'u_bot' }),
        getActiveSpaceId: () => 'spc_bot',
        whaleCodec,
      });

      // 1. Aborted local-to-cloud bot switch must call unfreezeBotIfAborted
      await assert.rejects(() => engine.startSwitch({
        requestId: 'sw_bot_abort_1',
        resourceKind: 'bot',
        resourceId: 'bot_fence_1',
        sourceRawSessionId: 'ses_bot_home_1',
        spaceId: 'spc_bot',
        target: 'cloud-sandbox',
        cwd: botHomeDir,
      }));
      assert.equal(fenceEvents.some((e) => e.op === 'unfreeze' && e.botId === 'bot_fence_1' && e.operationId === 'sw_bot_abort_1'), true);

      // 2. Committed local-to-cloud bot switch must call retireBotAfterSwitch
      const toCloud = await engine.startSwitch({
        requestId: 'sw_bot_l2c_1',
        resourceKind: 'bot',
        resourceId: 'bot_fence_1',
        sourceRawSessionId: 'ses_bot_home_1',
        spaceId: 'spc_bot',
        target: 'cloud-sandbox',
        cwd: botHomeDir,
      });
      assert.equal(toCloud.state, 'COMMITTED');
      assert.equal(fenceEvents.some((e) => e.op === 'retire' && e.botId === 'bot_fence_1' && e.activeHostKind === 'cloud-sandbox'), true);

      // 3. Committed cloud-to-local bot switch must call activateBotPlacement
      const cloudSid = toCloud.verifiedReceipt.rawSessionId;
      const toLocal = await engine.startSwitch({
        requestId: 'sw_bot_c2l_1',
        resourceKind: 'bot',
        resourceId: 'bot_fence_1',
        sourceRawSessionId: cloudSid,
        spaceId: 'spc_bot',
        source: 'cloud-sandbox',
        target: 'local',
        targetCwd: botHomeDir,
      });
      assert.equal(toLocal.state, 'COMMITTED');
      assert.equal(toLocal.activated, true);
      assert.equal(fenceEvents.some((e) => e.op === 'activate' && e.botId === 'bot_fence_1' && e.activeHostKind === 'local'), true);
    } finally {
      await cp.close();
    }
  });
});

test('BUG-008: deterministic commit rejection (409 STALE_LEASE_EPOCH) aborts the PREPARED op and releases server + local freeze', async () => {
  await withOwnedTempDir('wisle-switch-stale-commit-', async (tmpDir) => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    const sourceCwd = path.join(tmpDir, 'repo');
    fs.mkdirSync(sourceCwd, { recursive: true });
    seedLocalSession(dshHome, { sessionId: 'ses_stale_1', cwd: sourceCwd, turns: [{ text: 'hello' }] });
    const cp = await startMockControlPlane({
      onCommit: async (_req, res) => {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: { code: CONTRACT.errorCodes.staleLeaseEpoch, message: 'Stale lease epoch' } }));
        return true;
      },
    });
    try {
      const engine = createExecutionSwitchEngine({
        apiClient: createCloudApiClient(),
        getDefaultDshHome: () => dshHome,
        getActiveSession: () => ({ serverOrigin: cp.origin, accessToken: 'tok', userId: 'usr' }),
        getActiveSpaceId: () => 'spc_stale',
        getDeviceId: () => 'dev_stale',
      });
      await assert.rejects(
        () => engine.startSwitch({ requestId: 'sw_stale_commit', resourceId: 'ses_stale_1', spaceId: 'spc_stale', target: 'cloud-sandbox', cwd: sourceCwd, allowSessionOnlyFallback: true }),
        (/** @type {any} */ err) => err?.code === CONTRACT.errorCodes.staleLeaseEpoch,
      );
      assert.equal(cp.ops.get('sw_stale_commit')?.state, 'ABORTED', 'server-side op must be aborted, not left PREPARED');
      assert.ok(cp.callLog.some((c) => c.method === 'POST' && c.url.endsWith('/sw_stale_commit/abort')), 'engine must call /abort');
      assert.equal(engine.isResourceFrozen('session', 'ses_stale_1'), false, 'local source must be unfrozen after confirmed abort');
      assert.equal(engine.store.getOperation('sw_stale_commit')?.state, 'ABORTED');
    } finally {
      await cp.close();
    }
  });
});

test('BUG-009: concurrent startSwitch with the same requestId shares one in-flight run (no drift abort)', async () => {
  await withOwnedTempDir('wisle-switch-inflight-', async (tmpDir) => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    const sourceCwd = path.join(tmpDir, 'repo');
    fs.mkdirSync(sourceCwd, { recursive: true });
    seedLocalSession(dshHome, { sessionId: 'ses_inflight_1', cwd: sourceCwd, turns: [{ text: 'hello' }] });
    const cp = await startMockControlPlane();
    try {
      const engine = createExecutionSwitchEngine({
        apiClient: createCloudApiClient(),
        getDefaultDshHome: () => dshHome,
        getActiveSession: () => ({ serverOrigin: cp.origin, accessToken: 'tok', userId: 'usr' }),
        getActiveSpaceId: () => 'spc_inflight',
        getDeviceId: () => 'dev_inflight',
      });
      const payload = { requestId: 'sw_inflight_same', resourceId: 'ses_inflight_1', spaceId: 'spc_inflight', target: 'cloud-sandbox', cwd: sourceCwd, allowSessionOnlyFallback: true };
      const [a, b] = await Promise.all([engine.startSwitch(payload), engine.startSwitch({ ...payload })]);
      assert.equal(a.state, 'COMMITTED');
      assert.equal(b.state, 'COMMITTED');
      assert.equal(a.operationId, b.operationId);
      const creates = cp.callLog.filter((c) => c.method === 'POST' && c.url === '/api/v1/spaces/spc_inflight/switches');
      const seals = cp.callLog.filter((c) => c.method === 'POST' && c.url.endsWith('/sw_inflight_same/seal'));
      assert.equal(creates.length, 1, 'only one create');
      assert.equal(seals.length, 1, 'only one freeze/seal pass');
      // conflicting spec on the same in-flight id is rejected, not merged
      seedLocalSession(dshHome, { sessionId: 'ses_inflight_2', cwd: sourceCwd, turns: [{ text: 'second' }] });
      const slow = engine.startSwitch({ ...payload, requestId: 'sw_inflight_other', resourceId: 'ses_inflight_2' });
      await assert.rejects(
        () => engine.startSwitch({ ...payload, requestId: 'sw_inflight_other', resourceId: 'ses_other_resource' }),
        (/** @type {any} */ err) => err?.code === CONTRACT.errorCodes.idempotencyDigestMismatch,
      );
      await slow;
    } finally {
      await cp.close();
    }
  });
});

test('BUG-010: cloud->local fails closed (WORKSPACE_TARGET_CWD_MISSING) when the bound local project dir was renamed/deleted, before touching the cloud session', async () => {
  await withOwnedTempDir('wisle-switch-missing-cwd-', async (tmpDir) => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    fs.mkdirSync(dshHome, { recursive: true });
    const cp = await startMockControlPlane();
    try {
      const engine = createExecutionSwitchEngine({
        apiClient: createCloudApiClient(),
        getDefaultDshHome: () => dshHome,
        getActiveSession: () => ({ serverOrigin: cp.origin, accessToken: 'tok', userId: 'usr' }),
        getActiveSpaceId: () => 'spc_missing',
        getDeviceId: () => 'dev_missing',
      });
      const goneDir = path.join(tmpDir, 'project-renamed-away');
      engine.store.saveWorkspaceBinding({
        spaceId: 'spc_missing', localCwd: goneDir, workspaceSlug: 'project-12345678', baselineFiles: { 'a.js': '1'.repeat(64) },
        workspaceDigest: '2'.repeat(64), cloudRawSessionId: 'cloud_ses_gone', logicalSessionId: 'lses_gone', localSessionId: 'ses_local_gone', updatedAtMs: 1,
      });
      await assert.rejects(
        () => engine.startSwitch({ requestId: 'sw_missing_cwd', resourceId: 'cloud_ses_gone', sourceRawSessionId: 'cloud_ses_gone', logicalSessionId: 'lses_gone', spaceId: 'spc_missing', source: 'cloud-sandbox', target: 'local' }),
        (/** @type {any} */ err) => err?.code === 'WORKSPACE_TARGET_CWD_MISSING' && String(err.message).includes(path.resolve(goneDir)),
      );
      assert.equal(cp.callLog.length, 0, 'must fail before any control-plane call: cloud session untouched, nothing frozen or created');
      assert.equal(engine.store.getOperation('sw_missing_cwd'), null);
      // A binding pointing at a regular file is equally rejected
      const fileNotDir = path.join(tmpDir, 'now-a-file');
      fs.writeFileSync(fileNotDir, 'x');
      engine.store.saveWorkspaceBinding({
        spaceId: 'spc_missing', localCwd: fileNotDir, baselineFiles: {}, workspaceDigest: '3'.repeat(64),
        cloudRawSessionId: 'cloud_ses_file', logicalSessionId: 'lses_file', localSessionId: 'ses_local_file', updatedAtMs: 2,
      });
      await assert.rejects(
        () => engine.startSwitch({ requestId: 'sw_missing_cwd_file', resourceId: 'cloud_ses_file', sourceRawSessionId: 'cloud_ses_file', logicalSessionId: 'lses_file', spaceId: 'spc_missing', source: 'cloud-sandbox', target: 'local' }),
        (/** @type {any} */ err) => err?.code === 'WORKSPACE_TARGET_CWD_MISSING',
      );
      assert.equal(cp.callLog.length, 0);
    } finally {
      await cp.close();
    }
  });
});

test('BUG-012: re-targeting cloud->local to a different directory never reuses the old directory baseline (no bogus conflicts); same directory keeps it', async () => {
  const { normalizeStartSwitchRequest } = require('./execution-switch');
  await withOwnedTempDir('wisle-switch-retarget-', async (tmpDir) => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    const oldDir = path.join(tmpDir, 'old-project');
    const newDir = path.join(tmpDir, 'new-project');
    fs.mkdirSync(oldDir, { recursive: true });
    fs.mkdirSync(newDir, { recursive: true });
    const binding = { spaceId: 'spc_rt', localCwd: oldDir, baselineFiles: { 'src/a.js': 'a'.repeat(64), 'README.md': 'b'.repeat(64) }, cloudRawSessionId: 'cloud_ses_rt', logicalSessionId: 'lses_rt' };
    const deps = { getActiveSpaceId: () => 'spc_rt', getWorkspaceBinding: () => ({ ...binding }), getDshHome: () => dshHome };
    const base = { requestId: 'sw_rt_1', resourceId: 'cloud_ses_rt', sourceRawSessionId: 'cloud_ses_rt', logicalSessionId: 'lses_rt', spaceId: 'spc_rt', source: 'cloud-sandbox', target: 'local' };
    const retargeted = normalizeStartSwitchRequest({ ...base, targetCwd: newDir }, deps);
    assert.equal(path.resolve(retargeted.targetCwd), path.resolve(newDir));
    assert.deepEqual(retargeted.workspaceBinding.baselineFiles, {}, 'old-dir baseline must not leak into a different target directory');
    const sameDir = normalizeStartSwitchRequest({ ...base, requestId: 'sw_rt_2', targetCwd: oldDir }, deps);
    assert.deepEqual(Object.keys(sameDir.workspaceBinding.baselineFiles).sort(), ['README.md', 'src/a.js']);
    const implicit = normalizeStartSwitchRequest({ ...base, requestId: 'sw_rt_3' }, deps);
    assert.equal(path.resolve(implicit.targetCwd), path.resolve(oldDir));
    assert.deepEqual(Object.keys(implicit.workspaceBinding.baselineFiles).sort(), ['README.md', 'src/a.js']);
  });
});

test('BUG-019: bot cloud-to-local without explicit targetCwd derives authoritative <dshHome>/data/bots/<folder>', async () => {
  await withOwnedTempDir('wisle-switch-bot-c2l-', async (tmpDir) => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    fs.mkdirSync(dshHome, { recursive: true });
    const transport = new LocalDesktopHostTransport({ store: /** @type {any} */ ({ getDshHome: () => dshHome }) });
    const botId = '87b19849-dc7b-4288-b99e-a55eea1e55c8';
    const rawSessionId = 'ses_bot_home_local_1';
    const bundle = buildCloudBundle({
      sessionId: 'ses_bot_cloud_1',
      spaceId: 'spc_bot_1',
      title: 'TaskPulse-QA',
      events: [{ type: 'session/title', seq: 0, time: 1700000001000, data: { title: 'TaskPulse-QA' } }],
    });
    const rootManifest = {
      specVersion: CONTRACT.rootManifest.specVersion,
      resourceKind: 'bot',
      resourceId: botId,
      bundleSha256: computeBundleSha256(bundle.manifest),
      whaleDomain: { folder: botId, name: 'TaskPulse-QA' },
    };
    const rootDigest = sha256Hex(JSON.stringify(rootManifest));
    let hydrated = false;
    const receipt = await transport.prepareAndVerify({
      operationId: 'sw_bot_c2l_bug019',
      resourceKind: 'bot',
      resourceId: botId,
      bundle,
      rootManifest,
      rootDigest,
      preallocatedTargetIds: { rawSessionId, botFolder: botId },
      targetHost: { kind: 'local', hostId: 'dev_local' },
      targetCwd: undefined,
      compression: 'none',
      whaleCodec: {
        hydrateBotDomainState: async () => { hydrated = true; },
      },
    });
    assert.equal(hydrated, true);
    const normalizedCwd = String(receipt.cwd || '').replace(/\\/g, '/');
    assert.ok(
      normalizedCwd.endsWith(`/data/bots/${botId}`),
      `expected bot targetCwd to end with /data/bots/${botId}, got ${receipt.cwd}`,
    );
  });
});
