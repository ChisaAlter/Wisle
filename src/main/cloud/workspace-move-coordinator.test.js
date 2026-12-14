'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { withOwnedTempDir } = require('../../shared/fs-safe');
const { createAuthEpochFence } = require('./cloud-handoff');
const { computeBundleSha256 } = require('./portable-bundle');
const { createWorkspaceMoveCoordinator } = require('./workspace-move-coordinator');

function makeValidBundle(sessionId = 'ses_move_1') {
  const manifest = {
    bundleVersion: '1.0',
    sessionId,
    spaceId: 'sp-1',
    title: 'Move Session',
    createdAtMs: 1700000000000,
    exportedAtMs: 1700000001000,
    sourceRuntime: { kind: 'desktop', os: 'win32', arch: 'x64', harnessFormatVersion: 4, clientVersion: '1.0.0' },
    workspaceRef: { mode: 'no-directory' },
    lineage: { origin: 'primary', parentSessionId: null, isSeeded: false, inheritedEventCount: 0, delegationDepth: 0, agentPreset: null },
    eventsDigest: {
      codec: 'gzip',
      sha256Uncompressed: '0'.repeat(64),
      sha256Compressed: '1'.repeat(64),
      uncompressedBytes: 0,
      compressedBytes: 0,
      eventCount: 0,
      firstSeq: null,
      lastSeq: null,
    },
    attachments: [],
  };
  return {
    bundleVersion: '1.0',
    bundleSha256: computeBundleSha256(manifest),
    manifest,
    eventsGzipBase64: '',
    blobs: {},
  };
}

test('workspace move without a publishing destination never packs or claims a new location', async () => {
  const coordinator = createWorkspaceMoveCoordinator({
    stagingRoot: os.tmpdir(),
    getAuthState: () => ({ authEpoch: 1, signedIn: true, serverOrigin: 'https://cloud.example' }),
    packGitSnapshot: () => assert.fail('must not capture a snapshot without a destination'),
  });
  await assert.rejects(coordinator.moveWorkspace({
    requestId: 'req-no-target', sourceMachineRef: 'local', targetMachineRef: 'cloud:space-1', workspaceRef: 'repo:demo',
  }), { code: 'MOVE_TARGET_UNAVAILABLE' });
});

test('workspace-move-coordinator commits cleanly through staging + authEpoch CAS and supports idempotent replay', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-move-ok-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const prodDir = path.join(root, 'prod-workspace');
  fs.mkdirSync(prodDir, { recursive: true });
  fs.writeFileSync(path.join(prodDir, 'live.txt'), 'original-prod-content', 'utf8');

  const events = [];
  let publishedRecord = null;
  const authState = { authEpoch: 3, signedIn: true, accountId: 'user-a', serverOrigin: 'https://cloud.example' };
  const coordinator = createWorkspaceMoveCoordinator({
    stagingRoot: root,
    getAuthState: () => ({ ...authState }),
    drainSourceWrites: async () => { events.push('drain'); },
    freezeSourceSession: async () => {
      events.push('freeze');
      return { unfreeze: async () => { events.push('unfreeze'); } };
    },
    packGitSnapshot: async () => {
      events.push('pack-git');
      return { snapshotId: 'snap-1', snapshotCommitSha: 'a'.repeat(40), packBuffer: Buffer.from('PACK_DATA_V1') };
    },
    packSessionBundle: async () => {
      events.push('pack-bundle');
      return makeValidBundle();
    },
    commitTargetLocation: async (ctx) => {
      events.push('commit');
      assert.equal(fs.existsSync(path.join(ctx.stagingDir, 'move-manifest.json')), true);
      assert.equal(fs.readFileSync(path.join(prodDir, 'live.txt'), 'utf8'), 'original-prod-content');
      publishedRecord = { generation: ctx.generation, authEpoch: ctx.authEpoch, manifestSha256: ctx.manifestSha256 };
      return { publishedPath: prodDir };
    },
  });

  const res = await coordinator.moveWorkspace({
    requestId: 'req-move-1',
    moveId: 'move-ok-1',
    sourceMachineRef: 'local',
    targetMachineRef: 'cloud:space-1',
    workspaceRef: 'repo:demo',
    expectedAuthEpoch: 3,
    expectedSourceGeneration: 1,
  });
  assert.equal(res.ok, true);
  assert.equal(res.status, 'committed');
  assert.equal(res.generation, 2);
  assert.equal(res.authEpoch, 3);
  assert.equal(res.verifiedArtifacts, 2);
  assert.deepEqual(events, ['drain', 'freeze', 'pack-git', 'pack-bundle', 'commit', 'unfreeze']);
  assert.ok(publishedRecord);
  // Staging directory is cleaned after commit
  assert.equal(fs.existsSync(coordinator.getStagingPathForMove('move-ok-1')), false);

  // Idempotent replay returns cached commit result without re-running move
  const replay = await coordinator.moveWorkspace({
    requestId: 'req-move-1',
    moveId: 'move-ok-1',
    sourceMachineRef: 'local',
    targetMachineRef: 'cloud:space-1',
    workspaceRef: 'repo:demo',
  });
  assert.equal(replay.idempotent, true);
  assert.equal(replay.generation, 2);

  // Same requestId with different spec raises REQUEST_ID_CONFLICT
  await assert.rejects(
    () => coordinator.moveWorkspace({
      requestId: 'req-move-1',
      sourceMachineRef: 'local',
      targetMachineRef: 'ssh:other',
      workspaceRef: 'repo:demo',
    }),
    { code: 'REQUEST_ID_CONFLICT' },
  );
});

test('workspace-move-coordinator aborts and cleans staging on digest tamper without touching production dir', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-move-tamper-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const prodFile = path.join(root, 'prod.txt');
  fs.writeFileSync(prodFile, 'untouched', 'utf8');

  let committed = false;
  let unfrozen = false;
  const coordinator = createWorkspaceMoveCoordinator({
    stagingRoot: root,
    getAuthState: () => ({ authEpoch: 1, signedIn: true, accountId: 'u1', serverOrigin: 'https://cloud.example' }),
    freezeSourceSession: async () => ({ unfreeze: async () => { unfrozen = true; } }),
    packGitSnapshot: async () => ({ snapshotId: 'snap-t', packBuffer: Buffer.from('CLEAN_PACK') }),
    stageToTarget: async ({ stagingDir }) => {
      // Simulate corruption/tampering in staging before digest verification
      fs.writeFileSync(path.join(stagingDir, 'git.pack'), Buffer.from('CORRUPT_PACK'));
    },
    commitTargetLocation: async () => {
      committed = true;
    },
  });

  await assert.rejects(
    () => coordinator.moveWorkspace({
      requestId: 'req-tamper',
      moveId: 'move-tamper-1',
      sourceMachineRef: 'local',
      targetMachineRef: 'paired-device:d2',
      workspaceRef: 'repo:demo',
    }),
    { code: 'MOVE_STAGING_DIGEST_MISMATCH' },
  );

  assert.equal(committed, false, 'must never commit on staging digest failure');
  assert.equal(unfrozen, true, 'must unfreeze source session on abort');
  assert.equal(fs.existsSync(coordinator.getStagingPathForMove('move-tamper-1')), false, 'staging dir must be reclaimed');
  assert.equal(fs.readFileSync(prodFile, 'utf8'), 'untouched');
});

test('workspace-move-coordinator aborts atomically and cleans staging when authEpoch or account changes concurrently before publish CAS', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-move-epoch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const authEpochFence = createAuthEpochFence();
  const authState = { authEpoch: 5, signedIn: true, accountId: 'user-a', serverOrigin: 'https://cloud.example' };
  let committed = false;
  let unfrozen = false;

  const coordinator = createWorkspaceMoveCoordinator({
    stagingRoot: root,
    authEpochFence,
    getAuthState: () => ({ ...authState }),
    freezeSourceSession: async () => ({ unfreeze: async () => { unfrozen = true; } }),
    packGitSnapshot: async () => ({ snapshotId: 'snap-e', packBuffer: Buffer.from('PACK_V2') }),
    verifyStaging: async () => {
      // Concurrent account switch / sign-out occurs after staging verification, right before publish fence CAS
      await authEpochFence.run(() => {
        authState.authEpoch += 1;
        authState.accountId = 'user-b';
      });
    },
    commitTargetLocation: async () => {
      committed = true;
    },
  });

  await assert.rejects(
    () => coordinator.moveWorkspace({
      requestId: 'req-epoch-drift',
      moveId: 'move-epoch-1',
      sourceMachineRef: 'local',
      targetMachineRef: 'cloud:space-1',
      workspaceRef: 'repo:demo',
      expectedAuthEpoch: 5,
    }),
    { code: 'MOVE_AUTH_EPOCH_CONFLICT' },
  );

  assert.equal(committed, false, 'commit must abort when authEpoch drifted');
  assert.equal(unfrozen, true, 'source session must be unfrozen on abort');
  assert.equal(fs.existsSync(coordinator.getStagingPathForMove('move-epoch-1')), false, 'staging dir must be deleted on CAS conflict');
});

test('a move cannot switch Space during staging or replay another Space’s receipt', async () => {
  await withOwnedTempDir('wisle-move-space-', async (root) => {
    let space = 'one';
    let commits = 0;
    const move = {
      requestId: 'req-scope', moveId: 'move-scope',
      sourceMachineRef: 'local', targetMachineRef: 'cloud:one', workspaceRef: 'repo:demo',
    };
    const coordinator = createWorkspaceMoveCoordinator({
      stagingRoot: root,
      getAuthState: () => ({ authEpoch: 7, accountId: 'same' }),
      getActiveSpaceId: () => space,
      verifyStaging: () => { if (space === 'one') space = 'two'; },
      commitTargetLocation: () => { commits++; },
    });
    await assert.rejects(coordinator.moveWorkspace(move), { code: 'MOVE_AUTH_EPOCH_CONFLICT' });
    assert.equal(commits, 0);
    assert.equal(fs.existsSync(coordinator.getStagingPathForMove(move.moveId)), false);
    const current = { ...move, targetMachineRef: 'cloud:two' };
    assert.equal((await coordinator.moveWorkspace(current)).status, 'committed');
    space = 'three';
    await assert.rejects(coordinator.moveWorkspace(current), { code: 'REQUEST_ID_CONFLICT' });
    assert.equal(commits, 1);
    const independent = { ...move, requestId: 'req-three', targetMachineRef: 'cloud:three', expectedGeneration: 1 };
    assert.equal((await coordinator.moveWorkspace(independent)).generation, 2);
    assert.equal(commits, 2);
  });
});

test('staging failure reclaims only this move’s directory, never an earlier retained package', async () => {
  await withOwnedTempDir('wisle-move-staging-', async (root) => {
    const move = {
      requestId: 'first', moveId: 'persisted',
      sourceMachineRef: 'local', targetMachineRef: 'cloud:one', workspaceRef: 'repo:demo',
    };
    let clockFailed = true;
    const coordinator = createWorkspaceMoveCoordinator({
      stagingRoot: root,
      getAuthState: () => ({ authEpoch: 1 }),
      now: () => {
        if (clockFailed) throw new Error('interrupted before manifest');
        return 123;
      },
      commitTargetLocation: () => ({ keepStaging: true }),
    });
    const staged = coordinator.getStagingPathForMove(move.moveId);
    await assert.rejects(coordinator.moveWorkspace(move), /interrupted before manifest/);
    assert.equal(fs.existsSync(staged), false);
    clockFailed = false;
    await coordinator.moveWorkspace(move);
    await assert.rejects(coordinator.moveWorkspace({ ...move, requestId: 'second' }), { code: 'EEXIST' });
    const saved = JSON.parse(fs.readFileSync(path.join(staged, 'move-manifest.json'), 'utf8'));
    assert.equal(saved.requestId, 'first');
  });
});

test('workspace-move-coordinator aborts and cleans staging when sourceGeneration drifts before publish CAS', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-move-gen-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  let currentGeneration = 4;
  let committed = false;
  const coordinator = createWorkspaceMoveCoordinator({
    stagingRoot: root,
    getAuthState: () => ({ authEpoch: 2, signedIn: true, accountId: 'user-a', serverOrigin: 'https://cloud.example' }),
    getSourceGeneration: () => currentGeneration,
    packGitSnapshot: async () => ({ snapshotId: 'snap-g', packBuffer: Buffer.from('PACK_V3') }),
    verifyStaging: async () => {
      currentGeneration = 5;
    },
    commitTargetLocation: async () => {
      committed = true;
    },
  });

  await assert.rejects(
    () => coordinator.moveWorkspace({
      requestId: 'req-gen-drift',
      moveId: 'move-gen-1',
      sourceMachineRef: 'local',
      targetMachineRef: 'cloud:space-1',
      workspaceRef: 'repo:demo',
      expectedSourceGeneration: 4,
    }),
    { code: 'MOVE_SOURCE_GENERATION_CONFLICT' },
  );

  assert.equal(committed, false);
  assert.equal(fs.existsSync(coordinator.getStagingPathForMove('move-gen-1')), false);
});

test('P0-6: concurrent same requestId coalesces, conflicting spec rejects, and concurrent same moveId rejects without deleting winner staging', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-move-race-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  let releaseStage;
  const stageGate = new Promise((resolve) => { releaseStage = resolve; });
  let packCount = 0;

  const coordinator = createWorkspaceMoveCoordinator({
    stagingRoot: root,
    getAuthState: () => ({ authEpoch: 1, signedIn: true, accountId: 'u1', serverOrigin: 'https://cloud.example' }),
    packGitSnapshot: async () => {
      packCount += 1;
      return { snapshotId: `snap-${packCount}`, packBuffer: Buffer.from('RACE_PACK_OK') };
    },
    stageToTarget: async () => {
      await stageGate;
    },
    commitTargetLocation: async (ctx) => {
      // Winner's staging files must still exist intact when committing
      assert.equal(fs.existsSync(path.join(ctx.stagingDir, 'git.pack')), true);
      return { committedMoveId: ctx.moveId };
    },
  });

  const p1 = coordinator.moveWorkspace({
    requestId: 'req-race-1',
    moveId: 'move-shared-id',
    sourceMachineRef: 'local',
    targetMachineRef: 'cloud:sp-1',
    workspaceRef: 'repo:alpha',
  });

  // 1. Concurrent identical requestId coalesces onto the in-flight promise
  const pCoalesced = coordinator.moveWorkspace({
    requestId: 'req-race-1',
    moveId: 'move-shared-id',
    sourceMachineRef: 'local',
    targetMachineRef: 'cloud:sp-1',
    workspaceRef: 'repo:alpha',
  });

  // 2. Concurrent same requestId with different spec rejects immediately
  await assert.rejects(
    () => coordinator.moveWorkspace({
      requestId: 'req-race-1',
      moveId: 'move-other',
      sourceMachineRef: 'local',
      targetMachineRef: 'ssh:box-2',
      workspaceRef: 'repo:alpha',
    }),
    { code: 'REQUEST_ID_CONFLICT' },
  );

  // 3. Concurrent different requestId reusing the same moveId rejects with MOVE_ID_CONFLICT and does NOT delete staging
  await assert.rejects(
    () => coordinator.moveWorkspace({
      requestId: 'req-race-2',
      moveId: 'move-shared-id',
      sourceMachineRef: 'local',
      targetMachineRef: 'cloud:sp-1',
      workspaceRef: 'repo:beta',
    }),
    { code: 'MOVE_ID_CONFLICT' },
  );

  releaseStage();
  const [res1, res2] = await Promise.all([p1, pCoalesced]);
  assert.equal(res1.ok, true);
  assert.equal(res2.ok, true);
  assert.equal(res2.idempotent, true);
  assert.equal(packCount, 1, 'coalesced concurrent requestId must pack only once');
});
