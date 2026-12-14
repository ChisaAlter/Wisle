'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const {
  startDesktopInstallControl,
  stopDesktopInstallControl,
  mintPluginToken,
  mintCaptainCloudControlToken,
} = require('../desktop-install-control');
const { createDecisionLedgerService } = require('../approval-monitor/decision-ledger-service');
const { createPhase2CloudOps } = require('./cloud-phase2-ops');
const { createSpaceDriveSyncClient } = require('./space-drive-sync');
const { createCloudWorkerMeteringController } = require('./cloud-worker-metering');
const { createWorkspaceMoveCoordinator } = require('./workspace-move-coordinator');
const { createCloudRuntime } = require('./cloud-runtime');

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function readReqBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function startHttpServer(handler, t) {
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
      }
      res.end(JSON.stringify({ ok: false, error: { code: 'SERVER_ERROR', message: err.message } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  const addr = server.address();
  return `http://127.0.0.1:${addr.port}`;
}

test('Wave 3B Space Drive: manifest SHA-256 check, Range resumable download, chunked upload, ETag 412 conflict, and SSRF guard', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-drive-sync-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const payloadBytes = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ--WAVE3B-DRIVE-CONTENT--');
  const payloadSha = sha256Hex(payloadBytes);
  const objects = new Map([
    ['artifacts/report.bin', { data: payloadBytes, etag: '"etag-v1"', sha256: payloadSha }],
  ]);
  const uploadChunks = new Map();
  const receivedRanges = [];
  const receivedContentRanges = [];

  const serverOrigin = await startHttpServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/api/v1/spaces/sp-drive/drive/manifest') {
      const entries = [...objects.entries()].map(([p, obj]) => ({
        path: p,
        sha256: obj.sha256,
        size: obj.data.byteLength,
        etag: obj.etag,
      }));
      const manifestBody = { spaceId: 'sp-drive', entries };
      const manifestSha256 = sha256Hex(Buffer.from(JSON.stringify(manifestBody), 'utf8'));
      res.writeHead(200, { 'content-type': 'application/json', etag: '"manifest-v1"' });
      res.end(JSON.stringify({ ok: true, data: { ...manifestBody, manifestSha256 } }));
      return;
    }

    const artMatch = /^\/api\/v1\/spaces\/sp-drive\/drive\/artifacts\/(.+)$/.exec(url.pathname);
    if (artMatch && req.method === 'GET') {
      const key = artMatch[1].split('/').map(decodeURIComponent).join('/');
      const obj = objects.get(key);
      if (!obj) { res.writeHead(404); res.end(); return; }
      const ifMatch = req.headers['if-match'];
      if (ifMatch && ifMatch !== obj.etag) {
        res.writeHead(412, { 'content-type': 'application/json', etag: obj.etag });
        res.end(JSON.stringify({ ok: false, error: { code: 'DRIVE_ETAG_CONFLICT', message: 'ETag mismatch' }, currentEtag: obj.etag }));
        return;
      }
      const rangeHeader = req.headers.range;
      if (rangeHeader) {
        receivedRanges.push(rangeHeader);
        const m = /^bytes=(\d+)-(\d*)$/.exec(String(rangeHeader));
        const start = Number(m[1]);
        const end = m[2] ? Math.min(Number(m[2]), obj.data.byteLength - 1) : (obj.data.byteLength - 1);
        const slice = obj.data.subarray(start, end + 1);
        res.writeHead(206, {
          'content-type': 'application/octet-stream',
          'content-range': `bytes ${start}-${end}/${obj.data.byteLength}`,
          etag: obj.etag,
          'x-content-sha256': obj.sha256,
        });
        res.end(slice);
        return;
      }
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        etag: obj.etag,
        'x-content-sha256': obj.sha256,
      });
      res.end(obj.data);
      return;
    }

    if (artMatch && req.method === 'PUT') {
      const key = artMatch[1].split('/').map(decodeURIComponent).join('/');
      const existing = objects.get(key);
      const ifMatch = req.headers['if-match'];
      if (ifMatch && existing && ifMatch !== existing.etag) {
        res.writeHead(412, { 'content-type': 'application/json', etag: existing.etag });
        res.end(JSON.stringify({ ok: false, error: { code: 'DRIVE_ETAG_CONFLICT', message: 'Precondition failed' }, currentEtag: existing.etag }));
        return;
      }
      const body = await readReqBody(req);
      const cr = req.headers['content-range'];
      if (cr) {
        receivedContentRanges.push(String(cr));
        const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(cr));
        const start = Number(m[1]);
        const end = Number(m[2]);
        const total = Number(m[3]);
        const buf = uploadChunks.get(key) || Buffer.alloc(total);
        body.copy(buf, start);
        uploadChunks.set(key, buf);
        if (end + 1 < total) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, data: { receivedEnd: end } }));
          return;
        }
        const nextEtag = '"etag-v2"';
        const sha = sha256Hex(buf);
        objects.set(key, { data: buf, etag: nextEtag, sha256: sha });
        uploadChunks.delete(key);
        res.writeHead(200, { 'content-type': 'application/json', etag: nextEtag });
        res.end(JSON.stringify({ ok: true, data: { etag: nextEtag, sha256: sha, size: total } }));
        return;
      }
      const nextEtag = '"etag-v3"';
      const sha = sha256Hex(body);
      objects.set(key, { data: body, etag: nextEtag, sha256: sha });
      res.writeHead(200, { 'content-type': 'application/json', etag: nextEtag });
      res.end(JSON.stringify({ ok: true, data: { etag: nextEtag, sha256: sha, size: body.byteLength } }));
      return;
    }

    res.writeHead(404);
    res.end();
  }, t);

  const client = createSpaceDriveSyncClient({
    getSession: () => ({ serverOrigin, accessToken: 'drive-token', activeSpaceId: 'sp-drive' }),
  });

  // 1. Fetch & SHA-256 verify manifest
  const manifest = await client.fetchManifest({ spaceId: 'sp-drive' });
  assert.equal(manifest.ok, true);
  assert.equal(manifest.entries.length, 1);
  assert.equal(manifest.entries[0].sha256, payloadSha);

  // 2. Resumable Range download starting from a pre-existing 20-byte .part file
  const targetFile = path.join(tmpDir, 'report.bin');
  fs.writeFileSync(`${targetFile}.part`, payloadBytes.subarray(0, 20));
  const dl = await client.downloadArtifact({
    spaceId: 'sp-drive',
    artifactPath: 'artifacts/report.bin',
    targetFile,
    expectedSha256: payloadSha,
    expectedEtag: '"etag-v1"',
    chunkSize: 25,
  });
  assert.equal(dl.ok, true);
  assert.equal(dl.resumedFromBytes, 20);
  assert.ok(dl.rangeRequests >= 3);
  assert.equal(receivedRanges[0], 'bytes=20-44');
  assert.deepEqual(fs.readFileSync(targetFile), payloadBytes);
  assert.equal(fs.existsSync(`${targetFile}.part`), false);

  // 3. Conditional If-Match ETag 412 conflict on stale ETag upload
  await assert.rejects(
    () => client.uploadArtifact({
      spaceId: 'sp-drive',
      artifactPath: 'artifacts/report.bin',
      data: Buffer.from('stale-write'),
      expectedEtag: '"etag-stale"',
    }),
    (err) => err.code === 'DRIVE_ETAG_CONFLICT' && err.status === 412 && err.currentEtag === '"etag-v1"',
  );

  // 4. Chunked Content-Range upload with matching If-Match ETag succeeds
  const nextData = Buffer.from('CHUNKED-UPLOAD-PAYLOAD-0123456789-ABCDEFGHIJKLMNOPQRSTUVWXYZ');
  const up = await client.uploadArtifact({
    spaceId: 'sp-drive',
    artifactPath: 'artifacts/report.bin',
    data: nextData,
    expectedEtag: '"etag-v1"',
    chunkSize: 20,
  });
  assert.equal(up.ok, true);
  assert.equal(up.chunksSent, 3);
  assert.equal(up.etag, '"etag-v2"');
  assert.equal(up.sha256, sha256Hex(nextData));
  assert.equal(receivedContentRanges.length, 3);
  assert.equal(receivedContentRanges[0], `bytes 0-19/${nextData.byteLength}`);

  // 5. Digest mismatch on download cleans up .part and never promotes target
  const badTarget = path.join(tmpDir, 'bad.bin');
  await assert.rejects(
    () => client.downloadArtifact({
      spaceId: 'sp-drive',
      artifactPath: 'artifacts/report.bin',
      targetFile: badTarget,
      expectedSha256: '0'.repeat(64),
    }),
    { code: 'DRIVE_DIGEST_MISMATCH' },
  );
  assert.equal(fs.existsSync(badTarget), false);
  assert.equal(fs.existsSync(`${badTarget}.part`), false);

  // 6. SSRF guard blocks registered desktop control origin
  const control = startDesktopInstallControl({ desktop: {} });
  t.after(() => stopDesktopInstallControl());
  const { url: controlUrl } = await control.ready;
  await assert.rejects(
    () => client.fetchManifest({ spaceId: 'sp-drive', serverOrigin: controlUrl }),
    { code: 'SSRF_CONTROL_ORIGIN_BLOCKED' },
  );
});

test('Wave 3B Cloud Worker Metering: real-time metering triggers idempotent HTTP stop RPC and billing settlement at hard cap', async (t) => {
  const stopRequests = [];
  const serverOrigin = await startHttpServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/api/v1/spaces/sp-meter/sessions/ses-w1/stop') {
      const body = JSON.parse((await readReqBody(req)).toString('utf8'));
      stopRequests.push({
        idempotencyKey: req.headers['idempotency-key'],
        body,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, data: { stopped: true, sessionId: 'ses-w1' } }));
      return;
    }
    res.writeHead(404);
    res.end();
  }, t);

  const phase2 = createPhase2CloudOps({
    apiClient: {},
    runBrowserSignIn: async () => ({}),
    getServerOrigin: () => serverOrigin,
    getActiveSession: () => null,
    getActiveSpaceId: () => 'sp-meter',
    getDefaultDshHome: () => null,
    getBudgetLimitUsd: () => 20,
    clientVersion: '1.0.0',
    now: () => 1_700_000_000_000,
  });

  const hardCapCallbacks = [];
  const metering = createCloudWorkerMeteringController({
    handleCloudBilling: phase2.handleCloudBilling,
    getSession: () => ({ serverOrigin, accessToken: 'tok-meter', activeSpaceId: 'sp-meter' }),
    onHardCapTriggered: (info) => hardCapCallbacks.push(info),
  });

  // Track run & reserve $5 hard cap
  const tracked = metering.trackRun({
    dispatchId: 'disp-w1',
    sessionId: 'ses-w1',
    machineRef: 'cloud:sp-meter',
    hardCapUsd: 5,
    reserveBilling: true,
  });
  assert.equal(tracked.ok, true);
  assert.equal(tracked.run.hardCapUsd, 5);

  // Event 1: $2.25 -> still running
  const e1 = await metering.ingestMeteringEvent({ dispatchId: 'disp-w1', usageEventId: 'u-1', deltaUsd: 2.25 });
  assert.equal(e1.tripped, false);
  assert.equal(e1.run.cumulativeUsd, 2.25);

  // Duplicate event u-1 -> idempotent, no double counting
  const e1Dup = await metering.ingestMeteringEvent({ dispatchId: 'disp-w1', usageEventId: 'u-1', deltaUsd: 2.25 });
  assert.equal(e1Dup.duplicate, true);
  assert.equal(e1Dup.run.cumulativeUsd, 2.25);
  assert.equal(stopRequests.length, 0);

  // Event 2: +$2.80 -> cumulative $5.05 >= $5.00 hard cap -> immediate stop RPC + settle!
  const e2 = await metering.ingestMeteringEvent({ dispatchId: 'disp-w1', usageEventId: 'u-2', deltaUsd: 2.8 });
  assert.equal(e2.tripped, true);
  assert.equal(e2.stopTriggered, true);
  assert.equal(e2.settled, true);
  assert.equal(e2.run.status, 'hard_stopped');
  assert.equal(stopRequests.length, 1);
  assert.equal(stopRequests[0].idempotencyKey, 'stop:disp-w1');
  assert.equal(stopRequests[0].body.reason, 'hard_cap_exceeded');
  assert.equal(e2.settlement.settledUsd, 5.05);
  assert.equal(e2.settlement.reservedUsd, 0);
  assert.equal(hardCapCallbacks.length, 1);

  // Late Event 3 after hard stop -> never fires a second stop RPC or double-settles
  const e3 = await metering.ingestMeteringEvent({ dispatchId: 'disp-w1', usageEventId: 'u-3', deltaUsd: 0.5 });
  assert.equal(e3.tripped, true);
  assert.equal(e3.stopTriggered, false);
  assert.equal(e3.alreadyStopped, true);
  assert.equal(stopRequests.length, 1);
});

test('Wave 3B Multi-Host Takeover Location CAS: carries expectedHostId/expectedGeneration/authEpoch and atomically rolls back local staging on HTTP 409', async (t) => {
  const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-move-cas-'));
  t.after(() => fs.rmSync(stagingRoot, { recursive: true, force: true }));

  const locationState = { hostId: 'host-a', generation: 4, authEpoch: 7 };
  const casRequests = [];

  const serverOrigin = await startHttpServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/api/v1/spaces/sp-cas/workspaces/location-cas') {
      const body = JSON.parse((await readReqBody(req)).toString('utf8'));
      casRequests.push(body);
      if (body.requestId === 'req-no-cas') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<title>Service overview</title>');
        return;
      }
      if (
        body.expectedHostId !== locationState.hostId
        || body.expectedGeneration !== locationState.generation
        || body.authEpoch !== locationState.authEpoch
      ) {
        res.writeHead(409, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: false,
          error: { code: 'LOCATION_CAS_CONFLICT', message: 'Another host already took over workspace' },
          currentLocation: { ...locationState },
        }));
        return;
      }
      locationState.hostId = body.targetHostId;
      locationState.generation = body.nextGeneration;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, data: { ...locationState } }));
      return;
    }
    res.writeHead(404);
    res.end();
  }, t);

  let unfrozenCount = 0;
  const coordinator = createWorkspaceMoveCoordinator({
    stagingRoot,
    getAuthState: () => ({
      authEpoch: 7,
      signedIn: true,
      accountId: 'user-cas',
      serverOrigin,
      accessToken: 'tok-cas',
    }),
    getActiveSpaceId: () => 'sp-cas',
    getSourceGeneration: () => 4,
    freezeSourceSession: async () => ({
      unfreeze: async () => { unfrozenCount += 1; },
    }),
    packGitSnapshot: async () => ({ snapshotId: 'snap-cas', packBuffer: Buffer.from('PACK-CAS-BYTES') }),
  });

  // 1. Stale expectedHostId triggers remote HTTP 409 -> MOVE_LOCATION_CAS_CONFLICT + local staging atomically deleted
  await assert.rejects(
    () => coordinator.moveWorkspace({
      requestId: 'req-cas-409',
      moveId: 'move-cas-409',
      sourceMachineRef: 'local',
      targetMachineRef: 'cloud:sp-cas',
      workspaceRef: 'repo:cas-demo',
      expectedHostId: 'host-stale',
      targetHostId: 'host-b',
      expectedGeneration: 4,
      expectedAuthEpoch: 7,
    }),
    (err) => err.code === 'MOVE_LOCATION_CAS_CONFLICT' && err.status === 409 && err.currentLocation?.hostId === 'host-a',
  );
  assert.equal(fs.existsSync(coordinator.getStagingPathForMove('move-cas-409')), false, 'staging must be rolled back on 409');
  assert.equal(unfrozenCount, 1, 'source session must be unfrozen on 409');
  assert.equal(locationState.hostId, 'host-a');

  // 2. Matching expectedHostId + expectedGeneration + authEpoch commits cleanly
  const okMove = await coordinator.moveWorkspace({
    requestId: 'req-cas-200',
    moveId: 'move-cas-200',
    sourceMachineRef: 'local',
    targetMachineRef: 'cloud:sp-cas',
    workspaceRef: 'repo:cas-demo',
    expectedHostId: 'host-a',
    targetHostId: 'host-b',
    expectedGeneration: 4,
    expectedAuthEpoch: 7,
  });
  assert.equal(okMove.ok, true);
  assert.equal(okMove.remoteCommitted, true);
  assert.equal(okMove.hostId, 'host-b');
  assert.equal(okMove.generation, 5);
  assert.equal(locationState.hostId, 'host-b');
  assert.equal(locationState.generation, 5);
  assert.equal(casRequests[1].expectedHostId, 'host-a');
  assert.equal(casRequests[1].expectedGeneration, 4);
  assert.equal(casRequests[1].authEpoch, 7);

  // A self-hosted node without this API may serve its landing page for unknown routes.
  await assert.rejects(coordinator.moveWorkspace({
    requestId: 'req-no-cas', moveId: 'move-no-cas', sourceMachineRef: 'local',
    targetMachineRef: 'cloud:sp-cas', workspaceRef: 'repo:other', expectedHostId: 'host-a',
  }), { code: 'MOVE_TARGET_REJECTED' });
  assert.equal(fs.existsSync(coordinator.getStagingPathForMove('move-no-cas')), false);

  // 3. Wired cloudRuntime exposes spaceDriveSync, workerMetering, and moveWorkspace
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-rt-w3b-'));
  t.after(() => fs.rmSync(runtimeDir, { recursive: true, force: true }));
  const runtime = createCloudRuntime({ userDataDir: runtimeDir });
  t.after(() => runtime.stop());
  assert.equal(typeof runtime.spaceDriveSync.fetchManifest, 'function');
  assert.equal(typeof runtime.spaceDriveSync.uploadArtifact, 'function');
  assert.equal(typeof runtime.spaceDriveSync.downloadArtifact, 'function');
  assert.equal(typeof runtime.workerMetering.ingestMeteringEvent, 'function');
  assert.equal(typeof runtime.moveWorkspace, 'function');
});

test('POST /desktop/decision-ledger enforces captain/host auth, rejects third-party plugins, and serves all 7 actions', async (t) => {
  const service = createDecisionLedgerService();
  t.after(() => service.close());

  const control = startDesktopInstallControl({
    hasPluginCapability: () => true,
    desktop: {
      decisionLedger: (payload) => service.handleAction(payload),
    },
  });
  t.after(() => stopDesktopInstallControl());
  const { url, token: hostToken } = await control.ready;
  const captainToken = mintCaptainCloudControlToken('dsh-whale-host');
  const pluginToken = mintPluginToken('@third-party/untrusted');

  const post = async (tok, body) => {
    const r = await fetch(`${url}/desktop/decision-ledger`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
      body: JSON.stringify(body),
    });
    return { status: r.status, json: await r.json() };
  };

  // Third-party plugin token MUST be denied even if hasPluginCapability returns true
  const denied = await post(pluginToken, { action: 'get', decisionId: 'd-1' });
  assert.equal(denied.status, 403);
  assert.equal(denied.json.code, 'captain_scope_required');

  // 1. register (via host token)
  const reg = await post(hostToken, {
    action: 'register',
    decisionId: 'dec-bridge-1',
    kind: 'needs_you',
    objectId: 'dec-bridge-1',
    sessionId: 'sess-bridge',
    summary: 'Confirm migration',
  });
  assert.equal(reg.status, 200);
  assert.equal(reg.json.ok, true);
  assert.equal(reg.json.decision.revision, 1);

  // 2. bump-revision (via captain token)
  const bumped = await post(captainToken, {
    action: 'bump-revision',
    decisionId: 'dec-bridge-1',
    nextPayload: { step: 2 },
    summary: 'Confirm migration v2',
  });
  assert.equal(bumped.status, 200);
  assert.equal(bumped.json.ok, true);
  assert.equal(bumped.json.revision, 2);

  // 3. claim-send + complete-send
  const claim = await post(captainToken, {
    action: 'claim-send',
    decisionId: 'dec-bridge-1',
    channel: 'feishu',
    targetUserId: 'u-owner',
    revision: 2,
  });
  assert.equal(claim.status, 200);
  assert.equal(claim.json.allowed, true);
  assert.ok(claim.json.claimId);
  assert.equal(claim.json.fencingToken, 1);

  const completed = await post(captainToken, {
    action: 'complete-send',
    claimId: claim.json.claimId,
    fencingToken: claim.json.fencingToken,
    outcome: { delivered: true, messageId: 'om_bridge_1' },
  });
  assert.equal(completed.status, 200);
  assert.equal(completed.json.ok, true);
  assert.equal(completed.json.status, 'sent');

  // 4. observe + get
  const obs = await post(captainToken, {
    action: 'observe',
    userId: 'u-owner',
    decisionId: 'dec-bridge-1',
    exactRevision: 2,
    state: 'seen',
  });
  assert.equal(obs.status, 200);
  assert.equal(obs.json.ok, true);

  const got = await post(captainToken, { action: 'get', decisionId: 'dec-bridge-1' });
  assert.equal(got.status, 200);
  assert.equal(got.json.decision.revision, 2);
  assert.equal(got.json.claims.length, 1);

  // 5. act
  const acted = await post(captainToken, {
    action: 'act',
    decisionId: 'dec-bridge-1',
    expectedRevision: 2,
    decisionAction: 'allow-once',
    actionId: 'act-bridge-1',
    actor: { userId: 'u-owner', channel: 'feishu' },
  });
  assert.equal(acted.status, 200);
  assert.equal(acted.json.ok, true);
  assert.equal(acted.json.decision.status, 'resolved');
});

test('P0-1 regression: Space Drive, Cloud Worker stop RPC, and Workspace Move CAS fail closed on 3xx redirects without following to control origin', async (t) => {
  let controlHits = 0;
  const controlOrigin = await startHttpServer((_req, res) => {
    controlHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, secret: 'should-never-reach' }));
  }, t);

  const redirectOrigin = await startHttpServer((_req, res) => {
    res.writeHead(302, { location: `${controlOrigin}/desktop/config` });
    res.end();
  }, t);

  // 1. Space Drive rejects 302 on manifest, upload, and download
  const drive = createSpaceDriveSyncClient({
    getSession: () => ({ serverOrigin: redirectOrigin, accessToken: 'tok-drive', activeSpaceId: 'sp-1' }),
  });
  await assert.rejects(() => drive.fetchManifest({ spaceId: 'sp-1' }), { code: 'SSRF_REDIRECT_BLOCKED', status: 302 });
  await assert.rejects(
    () => drive.uploadArtifact({ spaceId: 'sp-1', artifactPath: 'a.txt', data: Buffer.from('hi') }),
    { code: 'SSRF_REDIRECT_BLOCKED', status: 302 },
  );
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-p0-1-redir-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  await assert.rejects(
    () => drive.downloadArtifact({ spaceId: 'sp-1', artifactPath: 'a.txt', targetFile: path.join(tmpDir, 'out.txt') }),
    { code: 'SSRF_REDIRECT_BLOCKED', status: 302 },
  );

  // 2. Cloud Worker Metering stop RPC rejects 302
  const metering = createCloudWorkerMeteringController({
    getSession: () => ({ serverOrigin: redirectOrigin, accessToken: 'tok-m', activeSpaceId: 'sp-1' }),
  });
  metering.trackRun({ dispatchId: 'disp-redir', sessionId: 'ses-r1', hardCapUsd: 1 });
  await assert.rejects(
    () => metering.ingestMeteringEvent({ dispatchId: 'disp-redir', usageEventId: 'u-redir', deltaUsd: 1.5 }),
    { code: 'SSRF_REDIRECT_BLOCKED', status: 302 },
  );

  // 3. Workspace Move Location CAS rejects 302 and rolls back staging
  const moveCoord = createWorkspaceMoveCoordinator({
    stagingRoot: tmpDir,
    getAuthState: () => ({
      authEpoch: 1,
      signedIn: true,
      accountId: 'u-1',
      serverOrigin: redirectOrigin,
      accessToken: 'tok-move',
    }),
    getActiveSpaceId: () => 'sp-1',
    packGitSnapshot: async () => ({ snapshotId: 'snap-r', packBuffer: Buffer.from('PACK') }),
  });
  await assert.rejects(
    () => moveCoord.moveWorkspace({
      requestId: 'req-redir-1',
      moveId: 'move-redir-1',
      sourceMachineRef: 'local',
      targetMachineRef: 'cloud:sp-1',
      workspaceRef: 'repo:redir',
      expectedHostId: 'host-a',
      targetHostId: 'host-b',
    }),
    { code: 'SSRF_REDIRECT_BLOCKED', status: 302 },
  );
  assert.equal(fs.existsSync(moveCoord.getStagingPathForMove('move-redir-1')), false);
  assert.equal(controlHits, 0, 'redirect target control origin must never receive any request');
});

test('P0-2 regression: /desktop/cloud-billing reserve binds authoritative cap for meter without hardCapUsd and blocks cap tampering', async (t) => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-p0-2-billing-'));

  const runtime = createCloudRuntime({
    userDataDir: runtimeDir,
    getBudgetLimitUsd: () => 25,
  });
  t.after(async () => {
    stopDesktopInstallControl();
    await runtime.stop();
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  });

  const control = startDesktopInstallControl({
    desktop: {
      cloudBilling: (payload) => runtime.handleCloudBilling(payload),
      cloudWorkerMetering: (payload) => runtime.workerMetering.ingestMeteringEvent(payload),
    },
  });
  const { url } = await control.ready;
  const captainToken = mintCaptainCloudControlToken('captain-p0-2');

  const post = async (body) => {
    const r = await fetch(`${url}/desktop/cloud-billing`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${captainToken}` },
      body: JSON.stringify(body),
    });
    return { status: r.status, json: await r.json() };
  };

  // Unreserved dispatch cannot invent its own hardCapUsd via meter event
  const unreserved = await post({
    action: 'meter',
    dispatchId: 'disp-unreserved',
    usageEventId: 'u-unres-1',
    deltaUsd: 1,
    hardCapUsd: 1000,
  });
  assert.equal(unreserved.status, 400);
  assert.equal(unreserved.json.code, 'METERING_RUN_NOT_FOUND');

  // 1. Reserve $4 via cloud-billing
  const resv = await post({ action: 'reserve', dispatchId: 'disp-auth-cap', estimatedUsd: 4 });
  assert.equal(resv.status, 200);
  assert.equal(resv.json.ok, true);

  // 2. First meter event WITHOUT hardCapUsd binds directly to authoritative $4 cap
  const m1 = await post({
    action: 'meter',
    dispatchId: 'disp-auth-cap',
    usageEventId: 'u-auth-1',
    deltaUsd: 2.5,
  });
  assert.equal(m1.status, 200);
  assert.equal(m1.json.tripped, false);
  assert.equal(m1.json.run.hardCapUsd, 4);
  assert.equal(m1.json.run.cumulativeUsd, 2.5);

  // 3. The forged larger cap is ignored. No Space is signed in here, so a stop is not confirmed.
  const m2 = await post({
    action: 'meter',
    dispatchId: 'disp-auth-cap',
    usageEventId: 'u-auth-2',
    deltaUsd: 1.75,
    hardCapUsd: 9999,
  });
  assert.equal(m2.status, 400);
  assert.equal(m2.json.code, 'CLOUD_NOT_SIGNED_IN');
  const run = runtime.workerMetering.getRunState('disp-auth-cap');
  assert.equal(run.tripped, true);
  assert.equal(run.hardCapUsd, 4);
  assert.equal(run.cumulativeUsd, 4.25);
  assert.equal(run.status, 'stopping');
  assert.equal(run.stopConfirmed, false);
  assert.equal(runtime.handleCloudBilling({ action: 'reserve', dispatchId: 'disp-auth-cap', estimatedUsd: 4 }).reservedUsd, 4);
});

test('P0-3 regression: transient 503 stop failure and transient settle failure stay retryable with original idempotency keys without locking run', async (t) => {
  const stopAttempts = [];
  let failStopFirst = true;
  const serverOrigin = await startHttpServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/api/v1/spaces/sp-retry/sessions/ses-r/stop') {
      const body = JSON.parse((await readReqBody(req)).toString('utf8'));
      stopAttempts.push({ key: req.headers['idempotency-key'], body });
      if (failStopFirst) {
        failStopFirst = false;
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: { code: 'SERVICE_UNAVAILABLE', message: 'temporary 503' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, data: { stopped: true } }));
      return;
    }
    res.writeHead(404);
    res.end();
  }, t);

  const settleAttempts = [];
  let failSettleOnce = true;
  const phase2 = createPhase2CloudOps({
    apiClient: {},
    runBrowserSignIn: async () => ({}),
    getServerOrigin: () => serverOrigin,
    getActiveSession: () => null,
    getActiveSpaceId: () => 'sp-retry',
    getDefaultDshHome: () => null,
    getBudgetLimitUsd: () => 20,
    clientVersion: '1.0.0',
    now: () => 1_700_000_000_000,
  });

  const metering = createCloudWorkerMeteringController({
    handleCloudBilling: (payload) => {
      if (payload.action === 'settle') {
        settleAttempts.push({ ...payload });
        if (failSettleOnce) {
          failSettleOnce = false;
          throw Object.assign(new Error('transient billing write error'), { code: 'BILLING_TEMP_UNAVAILABLE' });
        }
      }
      return phase2.handleCloudBilling(payload);
    },
    getAuthoritativeReservation: phase2.getDispatchReservation,
    getSession: () => ({ serverOrigin, accessToken: 'tok-r', activeSpaceId: 'sp-retry' }),
  });

  phase2.handleCloudBilling({ action: 'reserve', dispatchId: 'disp-retry', estimatedUsd: 3 });

  // Attempt 1: hits hard cap ($3.20 >= $3.00), stop RPC fails with 503 -> status stays 'stopping' (NOT 'hard_stopped')
  await assert.rejects(
    () => metering.ingestMeteringEvent({
      dispatchId: 'disp-retry',
      sessionId: 'ses-r',
      usageEventId: 'u-trip-1',
      deltaUsd: 3.2,
    }),
    { code: 'SERVICE_UNAVAILABLE', status: 503 },
  );
  const afterStopFail = metering.getRunState('disp-retry');
  assert.equal(afterStopFail.status, 'stopping');
  assert.equal(afterStopFail.stopConfirmed, false);
  assert.equal(afterStopFail.settlement, null);
  assert.equal(afterStopFail.cumulativeUsd, 3.2);
  assert.equal(stopAttempts.length, 1);

  // Attempt 2: replay same usageEventId 'u-trip-1' -> does NOT double-count, stop succeeds (200), settle fails transiently
  await assert.rejects(
    () => metering.ingestMeteringEvent({
      dispatchId: 'disp-retry',
      sessionId: 'ses-r',
      usageEventId: 'u-trip-1',
      deltaUsd: 3.2,
    }),
    { code: 'BILLING_TEMP_UNAVAILABLE' },
  );
  const afterSettleFail = metering.getRunState('disp-retry');
  assert.equal(afterSettleFail.status, 'stopping');
  assert.equal(afterSettleFail.stopConfirmed, true);
  assert.equal(afterSettleFail.settlement, null);
  assert.equal(afterSettleFail.cumulativeUsd, 3.2);
  assert.equal(stopAttempts.length, 2);
  assert.equal(stopAttempts[1].key, stopAttempts[0].key);
  assert.equal(stopAttempts[1].body.usageEventId, 'u-trip-1');
  assert.equal(settleAttempts.length, 1);

  // Attempt 3: replay 'u-trip-1' again -> skips already-confirmed stop RPC, retries ONLY settle with original key, transitions to 'hard_stopped'!
  const recovered = await metering.ingestMeteringEvent({
    dispatchId: 'disp-retry',
    sessionId: 'ses-r',
    usageEventId: 'u-trip-1',
    deltaUsd: 3.2,
  });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.tripped, true);
  assert.equal(recovered.settled, true);
  assert.equal(recovered.run.status, 'hard_stopped');
  assert.equal(recovered.run.cumulativeUsd, 3.2);
  assert.equal(stopAttempts.length, 2, 'already-confirmed stop RPC must NOT be called again during settle retry');
  assert.equal(settleAttempts.length, 2);
  assert.equal(settleAttempts[1].usageEventId, settleAttempts[0].usageEventId);
  assert.equal(settleAttempts[1].actualUsd, 3.2);
});
