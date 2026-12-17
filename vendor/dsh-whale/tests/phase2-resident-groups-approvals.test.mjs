import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  APPROVAL_ACTION_DIGEST_MISMATCH,
  APPROVAL_ALREADY_CONSUMED,
  APPROVAL_EXPIRED,
  ConnectionRevocationRegistry,
  GROUP_DELIVERY_DUPLICATE,
  STALE_LEASE_EPOCH,
  STANDING_GRANT_REVOKED,
  activateBotPlacement,
  exportWakeScheduleIndex,
  verifyExecutionAuthorization,
} from '../lib/bots/fencing-guard.js';
import { verifyWorkerReceiptLeaseEpoch } from '../lib/bots/execution-carriers.js';
import { submitCrossHostGroupDelivery } from '../lib/bots/groups-service.js';
import { botsRootDir, initBotHome, sha256Hex } from '../lib/bots/fs-home.js';
import { createBotsRuntime } from '../lib/bots/runtime.js';
import {
  WHALE_SWITCH_ERROR_CODES,
  hydrateBotDomainState,
  sealBotDomainState,
} from '../lib/bots/whale-domain-codec.js';
import { canonicalJson } from '../lib/bots/whale-domain-helpers.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
}

function seedBot(runtime, { id, name, folder, now = 1_760_010_000_000 }) {
  const homeDir = path.join(botsRootDir(runtime.dshHome), folder);
  const bot = {
    id,
    name,
    hostId: 'local',
    folder,
    agent: 'deepseek-harness',
    paused: false,
    muted: false,
    firstRun: false,
    writableDirs: [],
    chatSessionId: `ses_home_${id}`,
    createdAt: now,
    updatedAt: now,
  };
  runtime.botsStore.insertBot(bot, now);
  runtime.botsStore.upsertChat({
    sessionId: bot.chatSessionId,
    botId: bot.id,
    kind: 'home',
    origin: 'home',
    title: 'Home Chat',
    logicalChatId: `home:${bot.id}`,
    hostRawSessionId: bot.chatSessionId,
    createdAt: now,
    updatedAt: now,
  }, now);
  initBotHome(homeDir, bot, {
    starterSoul: `# ${name}\n\nYou are ${name}.\n\n## Never\n\n- Never leak secrets.\n`,
    starterNotes: '# Notes\n\n- Phase 2 resident test.\n',
  });
  return { bot, homeDir };
}

test('1. exportWakeScheduleIndex exports rebuildable automation schedule metadata owned by Whale', (t) => {
  const root = makeTempDir('whale-p2-wake-');
  const dshHome = path.join(root, 'dsh');
  const rt = createBotsRuntime({
    ctx: {}, dshHome, allowLegacyMigration: false, enableSchedulers: false,
    enableFolderWatcher: false, autoRecovery: false, _skipImActionBinding: true, installAgentPermissionSync: false,
  });
  t.after(() => { rt.close(); cleanupTempDir(root); });

  const { bot } = seedBot(rt, { id: 'bot-wake', name: 'WakeBot', folder: 'wake-bot' });
  const a1 = rt.automationsService.create({
    botId: bot.id,
    name: 'Daily Standup',
    prompt: 'Report status',
    intervalMinutes: 60,
  }, 1_760_010_000_000);
  const a2 = rt.automationsService.create({
    botId: bot.id,
    name: 'Weekly Digest',
    prompt: 'Summarize week',
    intervalMinutes: 1440,
    enabled: false,
  }, 1_760_010_000_500);

  const index1 = exportWakeScheduleIndex(rt.db, bot.id);
  assert.equal(index1.length, 2);
  const e1 = index1.find((e) => e.automationId === a1.id);
  const e2 = index1.find((e) => e.automationId === a2.id);
  assert.equal(e1.botId, bot.id);
  assert.equal(e1.enabled, true);
  assert.equal(typeof e1.nextRunAtMs, 'number');
  assert.ok(e1.definitionVersion >= 1);
  assert.equal(e2.enabled, false);

  // Updating automation advances definitionVersion
  rt.automationsService.update(a1.id, { prompt: 'Report detailed status' }, 1_760_010_099_000);
  const index2 = rt.fencing.exportWakeScheduleIndex(bot.id);
  const e1Updated = index2.find((e) => e.automationId === a1.id);
  assert.ok(e1Updated.definitionVersion > e1.definitionVersion);
});

test('2. Worker receipt lease_epoch fencing rejects stale epoch receipts with STALE_LEASE_EPOCH and deduplicates active epoch receipts', (t) => {
  const root = makeTempDir('whale-p2-worker-');
  const dshHome = path.join(root, 'dsh');
  const rt = createBotsRuntime({
    ctx: {}, dshHome, allowLegacyMigration: false, enableSchedulers: false,
    enableFolderWatcher: false, autoRecovery: false, _skipImActionBinding: true, installAgentPermissionSync: false,
  });
  t.after(() => { rt.close(); cleanupTempDir(root); });

  const { bot } = seedBot(rt, { id: 'bot-wrk-p2', name: 'WorkerBot', folder: 'worker-bot' });
  activateBotPlacement(rt.db, bot.id, { activeHostKind: 'cloud-sandbox', activeHostId: 'cloud:spc_2', leaseEpoch: 2 }, 2000);

  // Active epoch 2 receipt succeeds and is idempotent by dispatchId
  const r1 = rt.executionEngine.submitWorkerReceipt({
    dispatchId: 'disp-epoch2-a',
    botId: bot.id,
    leaseEpoch: 2,
    outcome: 'succeeded',
    result: { summary: 'tests green' },
    now: 2100,
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.duplicate, false);
  assert.equal(r1.receipt.leaseEpoch, 2);

  const r1Dup = rt.executionEngine.submitWorkerReceipt({
    dispatchId: 'disp-epoch2-a',
    botId: bot.id,
    leaseEpoch: 2,
    outcome: 'succeeded',
    now: 2200,
  });
  assert.equal(r1Dup.ok, true);
  assert.equal(r1Dup.duplicate, true);

  // Advance bot to epoch 3 -> old epoch 2 receipt & carrier verifier reject with 409 STALE_LEASE_EPOCH
  activateBotPlacement(rt.db, bot.id, { activeHostKind: 'local', activeHostId: 'local', leaseEpoch: 3 }, 3000);

  assert.throws(
    () => rt.executionEngine.submitWorkerReceipt({
      dispatchId: 'disp-epoch2-late',
      botId: bot.id,
      leaseEpoch: 2,
      outcome: 'succeeded',
      now: 3100,
    }),
    (err) => err.code === STALE_LEASE_EPOCH && err.status === 409,
  );

  assert.throws(
    () => verifyWorkerReceiptLeaseEpoch(rt.db, {
      dispatchId: 'disp-epoch2-late',
      botId: bot.id,
      leaseEpoch: 2,
      outcome: 'failed',
    }),
    (err) => err.code === STALE_LEASE_EPOCH && err.status === 409,
  );

  assert.throws(
    () => rt.executionEngine.settleExecutionConditional({
      dispatchId: 'disp-epoch2-late',
      botId: bot.id,
      leaseEpoch: 2,
      terminalState: 'succeeded',
    }),
    (err) => err.code === STALE_LEASE_EPOCH && err.status === 409,
  );
});

test('3. Single-writer cross-host group delivery preserves monotonic seq, deduplicates deliveryId, and enforces targetEpoch', (t) => {
  const root = makeTempDir('whale-p2-grp-');
  const dshHome = path.join(root, 'dsh');
  const rt = createBotsRuntime({
    ctx: {}, dshHome, allowLegacyMigration: false, enableSchedulers: false,
    enableFolderWatcher: false, autoRecovery: false, _skipImActionBinding: true, installAgentPermissionSync: false,
  });
  t.after(() => { rt.close(); cleanupTempDir(root); });

  const { bot: botA } = seedBot(rt, { id: 'bot-a', name: 'Alice', folder: 'alice' });
  const { bot: botB } = seedBot(rt, { id: 'bot-b', name: 'Bob', folder: 'bob' });
  const createdGroup = rt.groupsService.create({ name: 'CrossHostSquad', botIds: [botA.id, botB.id] });
  const groupId = createdGroup.id ?? createdGroup.group?.id;

  activateBotPlacement(rt.db, botA.id, { activeHostKind: 'local', activeHostId: 'local', leaseEpoch: 2 }, 2000);
  activateBotPlacement(rt.db, botB.id, { activeHostKind: 'cloud-sandbox', activeHostId: 'cloud:spc_9', leaseEpoch: 3 }, 2000);

  const p1 = { text: 'Please review PR #42' };
  const d1 = sha256Hex(canonicalJson(p1));
  const res1 = rt.groupsService.submitCrossHostDelivery({
    groupId, deliveryId: 'del-001', senderBotId: botA.id, targetBotId: botB.id, targetEpoch: 3, payload: p1, payloadDigest: d1,
  }, 2100);
  assert.equal(res1.ok, true);
  assert.equal(res1.duplicate, false);
  assert.equal(res1.delivery.seq, 1);

  // Duplicate deliveryId with same digest deduplicates without bumping seq
  const res1Dup = submitCrossHostGroupDelivery(rt.db, {
    groupId, deliveryId: 'del-001', senderBotId: botA.id, targetBotId: botB.id, targetEpoch: 3, payload: p1, payloadDigest: d1,
  }, 2150);
  assert.equal(res1Dup.ok, true);
  assert.equal(res1Dup.duplicate, true);
  assert.equal(res1Dup.code, GROUP_DELIVERY_DUPLICATE);
  assert.equal(res1Dup.delivery.seq, 1);

  // Same deliveryId with different payload rejects IDEMPOTENCY_DIGEST_MISMATCH
  const p1Tampered = { text: 'Different body' };
  assert.throws(
    () => submitCrossHostGroupDelivery(rt.db, {
      groupId, deliveryId: 'del-001', senderBotId: botA.id, targetBotId: botB.id, targetEpoch: 3,
      payload: p1Tampered, payloadDigest: sha256Hex(canonicalJson(p1Tampered)),
    }, 2160),
    (err) => err.code === 'IDEMPOTENCY_DIGEST_MISMATCH' && err.status === 409,
  );

  // Stale targetEpoch for botB (2 < 3) rejects STALE_LEASE_EPOCH
  const p2 = { text: 'Follow up' };
  assert.throws(
    () => rt.groupsService.submitCrossHostDelivery({
      groupId, deliveryId: 'del-002', senderBotId: botA.id, targetBotId: botB.id, targetEpoch: 2,
      payload: p2, payloadDigest: sha256Hex(canonicalJson(p2)),
    }, 2200),
    (err) => err.code === STALE_LEASE_EPOCH && err.status === 409,
  );

  // Valid delivery to botA at epoch 2 gets seq 2
  const res2 = rt.groupsService.submitCrossHostDelivery({
    groupId, deliveryId: 'del-002', senderBotId: botB.id, targetBotId: botA.id, targetEpoch: 2,
    payload: p2, payloadDigest: sha256Hex(canonicalJson(p2)),
  }, 2300);
  assert.equal(res2.delivery.seq, 2);

  const list = rt.groupsService.listCrossHostDeliveries(groupId);
  assert.deepEqual(list.map((d) => d.seq), [1, 2]);
  assert.deepEqual(list.map((d) => d.deliveryId), ['del-001', 'del-002']);
});

test('4. Side Chats co-migration preserves Phase 1 default blocking while Phase 2 includeClosedAndActiveSideChats migrates Side Chats & Work Item bindings losslessly', async (t) => {
  const root = makeTempDir('whale-p2-side-');
  const srcHome = path.join(root, 'src-dsh');
  const dstHome = path.join(root, 'dst-dsh');
  const srcRt = createBotsRuntime({
    ctx: {}, dshHome: srcHome, allowLegacyMigration: false, enableSchedulers: false,
    enableFolderWatcher: false, autoRecovery: false, _skipImActionBinding: true, installAgentPermissionSync: false,
  });
  let dstRt = null;
  t.after(() => {
    dstRt?.close();
    srcRt.close();
    cleanupTempDir(root);
  });

  const now = 1_760_020_000_000;
  const { bot } = seedBot(srcRt, { id: 'bot-side-p2', name: 'SideMigrator', folder: 'side-migrator', now });

  // Add an open side chat and a closed side chat
  srcRt.botsStore.upsertChat({
    sessionId: 'ses_local_side_open',
    botId: bot.id,
    kind: 'side',
    origin: 'side',
    title: 'Perf Investigation',
    logicalChatId: 'side:perf-1',
    hostRawSessionId: 'ses_local_side_open',
    createdAt: now,
    updatedAt: now,
  }, now);
  srcRt.botsStore.upsertChat({
    sessionId: 'ses_local_side_closed',
    botId: bot.id,
    kind: 'side',
    origin: 'side',
    title: 'Old Incident',
    logicalChatId: 'side:inc-old',
    hostRawSessionId: 'ses_local_side_closed',
    closedAt: now + 50,
    createdAt: now,
    updatedAt: now + 50,
  }, now + 50);

  // Attach a Work Item to the open Side Chat
  srcRt.db.prepare(`
    INSERT INTO bot_items (
      uid, number, owner_bot_id, chat_id, source, title, status, version, last_event_id,
      last_activity_at, created_at, updated_at
    ) VALUES ('item-side-1', 7, ?, 'ses_local_side_open', 'chat', 'Optimize query', 'working', 1, 1, ?, ?, ?)
  `).run(bot.id, now, now, now);

  // Phase 1 default MUST still block open side chat
  await assert.rejects(
    () => sealBotDomainState({ dshHome: srcHome, db: srcRt.db, botId: bot.id, sourceEpoch: 1, now }),
    (err) => err.code === WHALE_SWITCH_ERROR_CODES.activeSideChat,
  );

  // Phase 2 explicit includeClosedAndActiveSideChats succeeds
  const sealed = await sealBotDomainState({
    dshHome: srcHome,
    db: srcRt.db,
    botId: bot.id,
    operationId: 'sw_p2_side_1',
    sourceEpoch: 1,
    includeClosedAndActiveSideChats: true,
    now,
  });
  assert.equal(sealed.includeClosedAndActiveSideChats, true);
  assert.equal(sealed.chats.filter((c) => c.kind === 'side').length, 2);

  // Hydrate on target host with preallocated target raw IDs for both home and open side chat
  dstRt = createBotsRuntime({
    ctx: {}, dshHome: dstHome, allowLegacyMigration: false, enableSchedulers: false,
    enableFolderWatcher: false, autoRecovery: false, _skipImActionBinding: true, installAgentPermissionSync: false,
  });
  const hydrated = await hydrateBotDomainState({
    dshHome: dstHome,
    db: dstRt.db,
    botId: bot.id,
    operationId: 'sw_p2_side_1',
    whaleDomain: sealed,
    targetHost: { kind: 'cloud-sandbox', spaceId: 'spc_p2', leaseEpoch: 2 },
    preallocatedHomeSessionId: 'ses_cloud_home_p2',
    preallocatedSideSessionIds: {
      'side:perf-1': 'ses_cloud_side_perf_1',
      'side:inc-old': 'ses_cloud_side_inc_old',
    },
    now: now + 1000,
  });

  assert.equal(hydrated.ok, true);
  assert.equal(hydrated.kickoffTriggered, false);
  assert.equal(hydrated.sideChatsHydrated, 2);
  assert.equal(hydrated.sideChatSessionMap['side:perf-1'], 'ses_cloud_side_perf_1');

  const restoredSide = dstRt.botsStore.findChatByLogicalId(bot.id, 'side:perf-1');
  assert.equal(restoredSide.sessionId, 'ses_cloud_side_perf_1');
  assert.equal(restoredSide.hostRawSessionId, 'ses_cloud_side_perf_1');
  assert.equal(restoredSide.closedAt, null);

  const restoredClosed = dstRt.botsStore.findChatByLogicalId(bot.id, 'side:inc-old');
  assert.equal(restoredClosed.sessionId, 'ses_cloud_side_inc_old');
  assert.equal(restoredClosed.closedAt, now + 50);

  // Work Item chat_id cleanly remapped to the target side chat raw session ID
  const dstItem = dstRt.db.prepare('SELECT chat_id FROM bot_items WHERE uid = ?').get('item-side-1');
  assert.equal(dstItem.chat_id, 'ses_cloud_side_perf_1');
});

test('5. verifyExecutionAuthorization enforces atomic single-use approvals & expiry/digest/epoch guards, and ConnectionRevocationRegistry immediately stops writes upon revocation', (t) => {
  const root = makeTempDir('whale-p2-auth-');
  const dshHome = path.join(root, 'dsh');
  const rt = createBotsRuntime({
    ctx: {}, dshHome, allowLegacyMigration: false, enableSchedulers: false,
    enableFolderWatcher: false, autoRecovery: false, _skipImActionBinding: true, installAgentPermissionSync: false,
  });
  t.after(() => { rt.close(); cleanupTempDir(root); });

  const { bot } = seedBot(rt, { id: 'bot-auth', name: 'AuthBot', folder: 'auth-bot' });
  activateBotPlacement(rt.db, bot.id, { activeHostKind: 'cloud-sandbox', activeHostId: 'cloud:spc_3', leaseEpoch: 5 }, 5000);
  const digest = sha256Hex('git push origin main');

  // 5a. One-time approval consumes once atomically
  const firstAuth = verifyExecutionAuthorization({
    db: rt.db,
    botId: bot.id,
    requestId: 'req-approve-1',
    approval: { actionDigest: digest, leaseEpoch: 5, expiresAtMs: 10_000, consumedAtMs: null },
    actionDigest: digest,
    leaseEpoch: 5,
    now: 6000,
  });
  assert.equal(firstAuth.ok, true);
  assert.equal(firstAuth.kind, 'approval');

  // Second consumption attempt MUST fail with APPROVAL_ALREADY_CONSUMED
  assert.throws(
    () => verifyExecutionAuthorization({
      db: rt.db,
      botId: bot.id,
      requestId: 'req-approve-1',
      actionDigest: digest,
      leaseEpoch: 5,
      now: 6001,
    }),
    (err) => err.code === APPROVAL_ALREADY_CONSUMED && err.status === 409,
  );

  // Expired approval -> APPROVAL_EXPIRED
  assert.throws(
    () => verifyExecutionAuthorization({
      db: rt.db,
      botId: bot.id,
      requestId: 'req-expired',
      approval: { actionDigest: digest, leaseEpoch: 5, expiresAtMs: 5500 },
      actionDigest: digest,
      leaseEpoch: 5,
      now: 6000,
    }),
    (err) => err.code === APPROVAL_EXPIRED && err.status === 409,
  );

  // Digest mismatch -> APPROVAL_ACTION_DIGEST_MISMATCH
  assert.throws(
    () => verifyExecutionAuthorization({
      db: rt.db,
      botId: bot.id,
      requestId: 'req-mismatch',
      approval: { actionDigest: sha256Hex('other-action'), leaseEpoch: 5, expiresAtMs: 10_000 },
      actionDigest: digest,
      leaseEpoch: 5,
      now: 6000,
    }),
    (err) => err.code === APPROVAL_ACTION_DIGEST_MISMATCH && err.status === 409,
  );

  // Stale leaseEpoch -> STALE_LEASE_EPOCH
  assert.throws(
    () => verifyExecutionAuthorization({
      db: rt.db,
      botId: bot.id,
      requestId: 'req-stale',
      approval: { actionDigest: digest, leaseEpoch: 4, expiresAtMs: 10_000 },
      actionDigest: digest,
      leaseEpoch: 4,
      now: 6000,
    }),
    (err) => err.code === STALE_LEASE_EPOCH && err.status === 409,
  );

  // 5b. Standing grant verification & revocation
  const activeGrant = {
    grantId: 'grant-mcp-1',
    revokedAtMs: null,
    expiresAtMs: 20_000,
    leaseEpoch: 5,
    allowedTools: ['mcp_write'],
    allowedTargets: ['repo-a'],
  };
  const grantOk = verifyExecutionAuthorization({
    db: rt.db,
    botId: bot.id,
    actionDigest: digest,
    leaseEpoch: 5,
    standingGrant: activeGrant,
    toolName: 'mcp_write',
    target: 'repo-a',
    now: 6000,
  });
  assert.equal(grantOk.ok, true);
  assert.equal(grantOk.kind, 'standing_grant');

  assert.throws(
    () => verifyExecutionAuthorization({
      db: rt.db,
      botId: bot.id,
      actionDigest: digest,
      leaseEpoch: 5,
      standingGrant: { ...activeGrant, revokedAtMs: 5999 },
      now: 6000,
    }),
    (err) => err.code === STANDING_GRANT_REVOKED && err.status === 403,
  );

  // 5c. ConnectionRevocationRegistry immediately tears down live handles and blocks subsequent writes
  const registry = new ConnectionRevocationRegistry();
  let closedCount = 0;
  const conn = registry.registerConnection({
    connectionId: 'conn-tunnel-1',
    grantId: 'grant-mcp-1',
    botId: bot.id,
    kind: 'local-tunnel',
    close: () => { closedCount += 1; },
  });
  assert.equal(conn.isActive(), true);
  assert.equal(conn.invokeWrite(() => 'wrote-ok'), 'wrote-ok');

  const revRes = registry.revokeGrant('grant-mcp-1', { reason: 'owner_revoked' });
  assert.equal(revRes.revoked, true);
  assert.deepEqual(revRes.invalidatedConnectionIds, ['conn-tunnel-1']);
  assert.equal(closedCount, 1);
  assert.equal(conn.isActive(), false);

  assert.throws(
    () => conn.invokeWrite(() => 'must-not-write'),
    (err) => err.code === STANDING_GRANT_REVOKED && err.status === 403,
  );
  assert.throws(
    () => registry.registerConnection({ grantId: 'grant-mcp-1', botId: bot.id }),
    (err) => err.code === STANDING_GRANT_REVOKED && err.status === 403,
  );
});
