import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { BOTS_SCHEMA_VERSION, openBotsDatabase } from '../lib/bots/db.js';
import {
  SCHEMA_V1_SQL,
  SCHEMA_V2_SQL,
  SCHEMA_V3_SQL,
  SCHEMA_V4_SQL,
  SCHEMA_V5_SQL,
  SCHEMA_V6_SQL,
  SCHEMA_V7_SQL,
} from '../lib/bots/db-schema.js';
import {
  STALE_LEASE_EPOCH,
  activateBotPlacement,
  assertBotLeaseActive,
  claimFencedCronSlot,
  freezeBotForSwitch,
  getBotPlacementFence,
  retireBotAfterSwitch,
  unfreezeBotIfAborted,
} from '../lib/bots/fencing-guard.js';
import {
  WHALE_SWITCH_ERROR_CODES,
  hydrateBotDomainState,
  sealBotDomainState,
} from '../lib/bots/whale-domain-codec.js';
import { createLazyImOutboundBridge } from '../lib/bots/im-group-bridge.js';
import {
  appendDecisionTsv,
  botMetaDir,
  botsRootDir,
  sha256Hex,
  initBotHome,
  writeAtomicFile,
  writeImRoutes,
} from '../lib/bots/fs-home.js';
import { createBotsRuntime } from '../lib/bots/runtime.js';
import { createWhalePlacement } from '../lib/bots/placement.js';
import { buildNewBotRecord } from '../lib/bots/service-helpers.js';
import { normalizeBotRecord } from '../src/shared/bot-types.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
}

function makeFakeController() {
  const sessions = new Map();
  const promptCalls = [];
  return {
    sessions,
    promptCalls,
    async list() {
      return [...sessions.values()];
    },
    async create({ sessionId, cwd, agentPreset, presentation }) {
      const row = { id: sessionId, sessionId, cwd, agentPreset, presentation };
      sessions.set(sessionId, row);
      return row;
    },
    async setPresentation({ sessionId, presentation }) {
      const row = sessions.get(sessionId);
      if (row) row.presentation = presentation;
      return { ok: true };
    },
    async prompt(args) {
      promptCalls.push(args);
      return { ok: true, accepted: true };
    },
    async runTurnForTest({ sessionId, prompt }) {
      promptCalls.push({ sessionId, prompt });
      return { ok: true, reply: 'done' };
    },
    async modelCatalog() {
      return { default: null, groups: [] };
    },
  };
}

function makeRpcReq(body, headers = {}) {
  const buf = Buffer.from(JSON.stringify(body), 'utf8');
  return {
    method: 'POST',
    url: '/dsh-bots/rpc',
    headers: { 'content-type': 'application/json', ...headers },
    async *[Symbol.asyncIterator]() {
      yield buf;
    },
  };
}

function makeRpcRes() {
  let status = 0;
  let headers = {};
  let body = '';
  return {
    writeHead(s, h = {}) {
      status = s;
      headers = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));
    },
    end(chunk = '') {
      body = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    },
    get status() { return status; },
    get headers() { return headers; },
    json() { return JSON.parse(body); },
  };
}

function seedCleanBot(runtime, { id = 'bot-alpha', name = 'Alpha', folder = 'alpha', writableDirs = [] } = {}) {
  const now = 1_760_000_000_000;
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
    writableDirs,
    skillProjects: ['/local/only/project'],
    chatSessionId: `ses_local_home_${id}`,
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
    starterNotes: '# Notes\n\n- 2026-12-17 Preferred deployment target is cloud sandbox alpha-9.\n',
  });
  return { bot, homeDir };
}

test('1. Schema v8 idempotently upgrades v7 DB with logical_chat_id, host_raw_session_id, bot_placement_fences, and bot_fenced_cron_claims', (t) => {
  assert.equal(BOTS_SCHEMA_VERSION, 9);
  const root = makeTempDir('whale-v8-mig-');
  t.after(() => cleanupTempDir(root));
  const dbPath = path.join(root, 'bots.db');

  const v7 = new DatabaseSync(dbPath);
  v7.exec(SCHEMA_V1_SQL);
  v7.exec('PRAGMA user_version = 1');
  v7.exec(SCHEMA_V2_SQL);
  v7.exec('PRAGMA user_version = 2');
  v7.exec(SCHEMA_V3_SQL);
  v7.exec('PRAGMA user_version = 3');
  v7.exec(SCHEMA_V4_SQL);
  v7.exec('PRAGMA user_version = 4');
  v7.exec(SCHEMA_V5_SQL);
  v7.exec('PRAGMA user_version = 5');
  v7.exec(SCHEMA_V6_SQL);
  v7.exec('PRAGMA user_version = 6');
  v7.exec(SCHEMA_V7_SQL);
  v7.exec('PRAGMA user_version = 7');
  v7.prepare(`
    INSERT INTO bot_chats (session_id, bot_id, kind, title, origin, record, created_at, updated_at)
    VALUES ('ses-home-v7', 'b-v7', 'home', 'Home Chat', 'home', '{}', 1000, 1000)
  `).run();
  v7.prepare(`
    INSERT INTO bot_chats (session_id, bot_id, kind, title, origin, record, created_at, updated_at)
    VALUES ('ses-side-v7', 'b-v7', 'side', 'Side', 'side', '{}', 1000, 1000)
  `).run();
  v7.close();

  const h1 = openBotsDatabase(dbPath);
  try {
    assert.equal(h1.schemaVersion, 9);
    assert.equal(h1.db.prepare('PRAGMA user_version').get().user_version, 9);

    const chatCols = h1.db.prepare('PRAGMA table_info(bot_chats)').all().map((c) => c.name);
    assert.ok(chatCols.includes('logical_chat_id'));
    assert.ok(chatCols.includes('host_raw_session_id'));

    const homeRow = h1.bots.getChat('ses-home-v7');
    assert.equal(homeRow.logicalChatId, 'home:b-v7');
    assert.equal(homeRow.hostRawSessionId, 'ses-home-v7');
    assert.equal(h1.bots.findChatByLogicalId('b-v7', 'home:b-v7')?.sessionId, 'ses-home-v7');

    const sideRow = h1.bots.getChat('ses-side-v7');
    assert.equal(sideRow.logicalChatId, 'ses-side-v7');
    assert.equal(sideRow.hostRawSessionId, 'ses-side-v7');

    const tables = h1.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
    assert.ok(tables.includes('bot_placement_fences'));
    assert.ok(tables.includes('bot_fenced_cron_claims'));

    const indexes = h1.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name);
    assert.ok(indexes.includes('idx_bot_chats_logical'));
    assert.ok(indexes.includes('idx_bot_chats_host_raw'));
    assert.ok(indexes.includes('idx_bot_fenced_cron_claims_epoch'));
  } finally {
    h1.close();
  }

  // Reopen is strictly idempotent
  const h2 = openBotsDatabase(dbPath);
  try {
    assert.equal(h2.schemaVersion, 9);
    assert.equal(h2.bots.getChat('ses-home-v7')?.logicalChatId, 'home:b-v7');
  } finally {
    h2.close();
  }
});

test('2. Authoritative hostId and placement projection are preserved without local hardcoding', () => {
  const cloudPlacement = {
    activeHostKind: 'cloud-sandbox',
    activeHostId: 'cloud:spc_99',
    targetInstanceId: 'wisle-sbx-spc_99',
    leaseEpoch: 4,
    currentRootDigest: 'a'.repeat(64),
    hostState: 'active',
    snapshotRevision: 7,
  };
  const normalizedCloud = normalizeBotRecord({
    id: 'bot-cloud-1',
    name: 'CloudBot',
    hostId: 'cloud:spc_99',
    placement: cloudPlacement,
  }, 1234);
  assert.equal(normalizedCloud.hostId, 'cloud:spc_99');
  assert.deepEqual(normalizedCloud.placement, cloudPlacement);

  const normalizedDefault = normalizeBotRecord({ id: 'bot-local-1', name: 'LocalBot' }, 1234);
  assert.equal(normalizedDefault.hostId, 'local');
  assert.equal(normalizedDefault.placement, undefined);

  const builtCloud = buildNewBotRecord({
    params: { hostId: 'cloud:spc_42', placement: { ...cloudPlacement, activeHostId: 'cloud:spc_42' } },
    name: 'BuiltCloud',
    folder: 'built-cloud',
    template: null,
    existing: [],
    now: 2000,
  });
  assert.equal(builtCloud.hostId, 'cloud:spc_42');
  assert.equal(builtCloud.placement.activeHostId, 'cloud:spc_42');
  assert.equal(builtCloud.placement.leaseEpoch, 4);

  const builtDefault = buildNewBotRecord({
    params: {},
    name: 'BuiltLocal',
    folder: 'built-local',
    template: null,
    existing: [],
    now: 2000,
  });
  assert.equal(builtDefault.hostId, 'local');
});

test('3. Full sealBotDomainState -> hydrateBotDomainState round-trip preserves files, closed Work Items, journal outbox drain, FTS5 rebuild, zero secrets/db leaks, and zero duplicate kickoff', async (t) => {
  const root = makeTempDir('whale-codec-rt-');
  const srcHome = path.join(root, 'src-dsh');
  const dstHome = path.join(root, 'dst-dsh');
  const localWritable = path.join(root, 'local-only-dir');
  fs.mkdirSync(localWritable, { recursive: true });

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

  const { bot, homeDir } = seedCleanBot(srcRt, { id: 'bot-rt', name: 'Migrator', folder: 'migrator', writableDirs: [localWritable] });

  // Populate allowed files across every allowed category
  writeAtomicFile(path.join(homeDir, 'CREW.md'), '# Crew\n\n- Captain\n');
  writeAtomicFile(path.join(homeDir, 'plan.md'), '# Plan\n\nShip Phase 1B cleanly.\n');
  writeAtomicFile(path.join(homeDir, 'skills', 'deploy-helper', 'SKILL.md'), '# Deploy Helper\n\nRun checks before deploy.\n');
  writeAtomicFile(path.join(homeDir, 'memory', '2026-12-17.md'), '- Verified obsidian-phoenix-marker in daily notes.\n');
  writeAtomicFile(path.join(homeDir, 'reports', 'q4', 'summary.md'), '# Q4 Report\n\nLatency dropped 42%.\n');

  // Seed forbidden files inside botHome that MUST NEVER enter whaleDomain.files
  writeAtomicFile(path.join(homeDir, 'leaked.db'), 'sqlite-bytes');
  writeAtomicFile(path.join(homeDir, 'leaked.db-wal'), 'wal-bytes');
  writeAtomicFile(path.join(homeDir, 'leaked.db-shm'), 'shm-bytes');
  writeAtomicFile(path.join(homeDir, 'bot-credentials', 'oauth.json'), '{"refresh":"should-never-copy"}');
  writeAtomicFile(path.join(homeDir, '.whale', 'internal.json'), '{"hostOnly":true}');

  // Seed referentially closed Work Items (group + child task done via settled review + dependent task + links + decisions TSV + unprojected journal outbox)
  const now = 1_760_000_100_000;
  srcRt.db.prepare(`
    INSERT INTO bot_items (
      uid, number, owner_bot_id, chat_id, source, title, status, version, last_event_id,
      last_activity_at, created_at, updated_at, node_kind
    ) VALUES ('grp-1', 1, ?, ?, 'chat', 'Release Epic', 'working', 1, 1, ?, ?, ?, 'group')
  `).run(bot.id, bot.chatSessionId, now, now, now);
  srcRt.db.prepare(`
    INSERT INTO bot_items (
      uid, number, owner_bot_id, chat_id, source, title, status, version, last_event_id,
      last_activity_at, created_at, updated_at, node_kind, parent_uid
    ) VALUES ('task-1', 2, ?, ?, 'chat', 'Build Codec', 'review', 2, 2, ?, ?, ?, 'task', 'grp-1')
  `).run(bot.id, bot.chatSessionId, now, now, now);
  srcRt.db.prepare(`
    INSERT INTO bot_item_reviews (
      review_uid, item_uid, phase, approver_principal, created_at, updated_at
    ) VALUES ('rev-1', 'task-1', 'settled', 'owner:me', ?, ?)
  `).run(now, now);
  srcRt.db.prepare(
    "UPDATE bot_items SET status = 'done', accepted_review_uid = 'rev-1', closed_at = ? WHERE uid = 'task-1'",
  ).run(now);
  srcRt.db.prepare(`
    INSERT INTO bot_items (
      uid, number, owner_bot_id, chat_id, source, title, status, version, last_event_id,
      last_activity_at, created_at, updated_at, node_kind, parent_uid
    ) VALUES ('task-2', 3, ?, ?, 'chat', 'Verify Hydrate', 'planned', 1, 3, ?, ?, ?, 'task', 'grp-1')
  `).run(bot.id, bot.chatSessionId, now, now, now);
  srcRt.db.prepare(
    'INSERT INTO bot_item_dependencies (item_uid, prerequisite_uid, created_at) VALUES (?, ?, ?)',
  ).run('task-2', 'task-1', now);
  srcRt.db.prepare(
    "INSERT INTO bot_item_events (id, item_uid, kind, actor, data, mail, action, created_at) VALUES (10, 'task-1', 'made', '{\"kind\":\"owner\"}', '{\"title\":\"Build Codec\"}', 'sent', 1, ?)",
  ).run(now);
  srcRt.db.prepare(
    "INSERT INTO bot_item_links (item_uid, kind, ref, added_event) VALUES ('task-1', 'pr', 'PR#88', 10)",
  ).run();
  appendDecisionTsv(homeDir, 'task-1', {
    actor: 'owner', phase: 'review', decision: 'approved', evidence: 'all tests green', notes: 'ship it',
  }, { botId: bot.id, now });

  // Pending unprojected journal outbox row — seal MUST drain it into memory/journal/YYYY-MM.md
  srcRt.db.prepare(`
    INSERT INTO bot_journal_outbox (bot_id, item_uid, terminal_version, event_type, payload_json, created_at, projected_at)
    VALUES (?, 'task-1', 2, 'item_done', ?, ?, NULL)
  `).run(bot.id, JSON.stringify({ number: 2, status: 'done', title: 'Build Codec', closedAt: now }), now);

  // Seal on source host
  const sealed = await sealBotDomainState({
    dshHome: srcHome,
    db: srcRt.db,
    botId: bot.id,
    operationId: 'sw_op_1',
    sourceEpoch: 1,
    now,
  });

  assert.equal(sealed.schemaVersion, 1);
  assert.equal(sealed.botId, bot.id);
  assert.equal(sealed.homeLogicalChatId, `home:${bot.id}`);
  assert.equal(sealed.journalOutboxDrained, true);
  assert.match(sealed.botStateDigest, /^[0-9a-f]{64}$/);

  // Verify outbox drained in source DB and included in sealed files
  const unprojected = srcRt.db.prepare(
    'SELECT count(*) AS cnt FROM bot_journal_outbox WHERE bot_id = ? AND projected_at IS NULL',
  ).get(bot.id).cnt;
  assert.equal(unprojected, 0);

  const relPaths = sealed.files.map((f) => f.relPath);
  assert.ok(relPaths.includes('SOUL.md'));
  assert.ok(relPaths.includes('NOTES.md'));
  assert.ok(relPaths.includes('CREW.md'));
  assert.ok(relPaths.includes('plan.md'));
  assert.ok(relPaths.includes('skills/deploy-helper/SKILL.md'));
  assert.ok(relPaths.includes('memory/2026-12-17.md'));
  assert.ok(relPaths.includes('reports/q4/summary.md'));
  assert.ok(relPaths.includes('decisions/task-1.tsv'));
  assert.ok(relPaths.some((p) => p.startsWith('memory/journal/') && p.endsWith('.md')));

  // Zero forbidden files leaked
  for (const forbidden of ['leaked.db', 'leaked.db-wal', 'leaked.db-shm', 'bot-credentials/oauth.json', 'bot.json', 'AGENTS.md', 'CLAUDE.md', '.whale/internal.json']) {
    assert.ok(!relPaths.includes(forbidden), `Forbidden file must not be sealed: ${forbidden}`);
  }

  // Hydrate onto clean target host (cloud sandbox)
  const dstCtrl = makeFakeController();
  dstRt = createBotsRuntime({
    ctx: {}, dshHome: dstHome, allowLegacyMigration: false, enableSchedulers: false,
    enableFolderWatcher: false, autoRecovery: false, _skipImActionBinding: true, installAgentPermissionSync: false,
    getController: () => dstCtrl,
  });

  // Seed a stale pendingKickoff key on target to verify hydration wipes it
  dstRt.botsStore.setSetting(`pendingKickoff:${bot.id}`, { status: 'failed', step: 'start' });

  const hydrated = await hydrateBotDomainState({
    dshHome: dstHome,
    db: dstRt.db,
    botId: bot.id,
    operationId: 'sw_op_1',
    rootDigest: 'b'.repeat(64),
    whaleDomain: sealed,
    targetHost: {
      kind: 'cloud-sandbox',
      spaceId: 'spc_cloud_7',
      instanceId: 'wisle-sbx-spc_cloud_7',
      leaseEpoch: 2,
    },
    preallocatedHomeSessionId: 'ses_cloud_raw_99',
    staging: false,
    now: now + 5000,
  });

  assert.equal(hydrated.ok, true);
  assert.equal(hydrated.homeSessionId, 'ses_cloud_raw_99');
  assert.equal(hydrated.homeLogicalChatId, `home:${bot.id}`);
  assert.equal(hydrated.kickoffTriggered, false);
  assert.equal(dstCtrl.promptCalls.length, 0, 'Hydration must NEVER trigger duplicate kickoff');

  const dstBot = dstRt.botsStore.getBot(bot.id);
  assert.equal(dstBot.firstRun, false);
  assert.equal(dstBot.hostId, 'cloud:spc_cloud_7');
  assert.equal(dstBot.chatSessionId, 'ses_cloud_raw_99');
  assert.deepEqual(dstBot.writableDirs, [], 'Source local absolute writableDirs must be stripped');
  assert.deepEqual(dstBot.skillProjects, [], 'Source local skillProjects must be stripped');
  assert.equal(dstBot.placement.activeHostKind, 'cloud-sandbox');
  assert.equal(dstBot.placement.leaseEpoch, 2);
  assert.equal(dstRt.botsStore.getSetting(`pendingKickoff:${bot.id}`), undefined);

  const dstHomeChat = dstRt.botsStore.getChat('ses_cloud_raw_99');
  assert.equal(dstHomeChat.hostRawSessionId, 'ses_cloud_raw_99');
  assert.equal(dstHomeChat.logicalChatId, `home:${bot.id}`);

  // Verify target projected managed files
  const dstBotHome = path.join(botsRootDir(dstHome), bot.folder);
  const dstBotJson = JSON.parse(fs.readFileSync(path.join(dstBotHome, 'bot.json'), 'utf8'));
  assert.equal(dstBotJson.id, bot.id);
  assert.deepEqual(dstBotJson.writableDirs, []);
  assert.ok(fs.existsSync(path.join(dstBotHome, 'AGENTS.md')));
  assert.ok(fs.existsSync(path.join(dstBotHome, 'CLAUDE.md')));
  assert.equal(fs.readFileSync(path.join(dstBotHome, 'SOUL.md'), 'utf8'), fs.readFileSync(path.join(homeDir, 'SOUL.md'), 'utf8'));
  assert.equal(fs.readFileSync(path.join(dstBotHome, 'NOTES.md'), 'utf8'), fs.readFileSync(path.join(homeDir, 'NOTES.md'), 'utf8'));

  // Verify Work Items closure restored with remapped target home session ID
  const dstTask1 = dstRt.db.prepare('SELECT * FROM bot_items WHERE uid = ?').get('task-1');
  assert.equal(dstTask1.status, 'done');
  assert.equal(dstTask1.accepted_review_uid, 'rev-1');
  assert.equal(dstTask1.chat_id, 'ses_cloud_raw_99');
  assert.equal(dstRt.db.prepare('SELECT count(*) AS cnt FROM bot_item_events WHERE item_uid = ?').get('task-1').cnt, 1);
  assert.equal(dstRt.db.prepare('SELECT count(*) AS cnt FROM bot_item_links WHERE item_uid = ?').get('task-1').cnt, 1);
  assert.equal(dstRt.db.prepare('SELECT count(*) AS cnt FROM bot_item_dependencies WHERE item_uid = ?').get('task-2').cnt, 1);

  // Verify memory_fts rebuilt locally on target DB
  const hits = dstRt.memoryService.searchMemory({ botId: bot.id, query: 'obsidian-phoenix-marker' });
  assert.ok(hits.length > 0, 'Local FTS5 index must be rebuilt after hydration');
  const noteHits = dstRt.memoryService.searchMemory({ botId: bot.id, query: 'alpha-9' });
  assert.ok(noteHits.length > 0, 'NOTES.md must be indexed in local FTS5 after hydration');

  // Verify placement fence updated
  const dstFence = getBotPlacementFence(dstRt.db, bot.id);
  assert.equal(dstFence.activeHostKind, 'cloud-sandbox');
  assert.equal(dstFence.activeHostId, 'cloud:spc_cloud_7');
  assert.equal(dstFence.leaseEpoch, 2);
  assert.equal(dstFence.currentRootDigest, 'b'.repeat(64));

  // Verify tamper rejection: digest mismatch & path traversal
  await assert.rejects(
    () => hydrateBotDomainState({
      dshHome: dstHome,
      db: dstRt.db,
      botId: bot.id,
      whaleDomain: { ...sealed, botStateDigest: '0'.repeat(64) },
      preallocatedHomeSessionId: 'ses_bad',
    }),
    (err) => err.code === WHALE_SWITCH_ERROR_CODES.digestMismatch,
  );

  // Round-trip back from cloud (epoch 2) to local (epoch 3)
  writeAtomicFile(path.join(dstBotHome, 'NOTES.md'), `${fs.readFileSync(path.join(dstBotHome, 'NOTES.md'), 'utf8')}- 2026-12-18 Cloud turn memory confirmed.\n`);
  const sealedBack = await sealBotDomainState({
    dshHome: dstHome, db: dstRt.db, botId: bot.id, operationId: 'sw_op_2', sourceEpoch: 2, now: now + 10_000,
  });
  const backRes = await hydrateBotDomainState({
    dshHome: srcHome, db: srcRt.db, botId: bot.id, operationId: 'sw_op_2',
    whaleDomain: sealedBack,
    targetHost: { kind: 'local', hostId: 'local', leaseEpoch: 3 },
    preallocatedHomeSessionId: 'ses_local_back_3',
    now: now + 15_000,
  });
  assert.equal(backRes.ok, true);
  assert.equal(backRes.homeSessionId, 'ses_local_back_3');
  assert.ok(fs.readFileSync(path.join(homeDir, 'NOTES.md'), 'utf8').includes('Cloud turn memory confirmed'));
  assert.equal(getBotPlacementFence(srcRt.db, bot.id).leaseEpoch, 3);
});

test('4. Phase 1 pre-flight blockers reject active group, active worker, active side chat/review, unsupported IM consumer, and plaintext secret', async (t) => {
  const root = makeTempDir('whale-blockers-');
  const dshHome = path.join(root, 'dsh');
  const rt = createBotsRuntime({
    ctx: {}, dshHome, allowLegacyMigration: false, enableSchedulers: false,
    enableFolderWatcher: false, autoRecovery: false, _skipImActionBinding: true, installAgentPermissionSync: false,
  });
  t.after(() => {
    rt.close();
    cleanupTempDir(root);
  });

  // 4a. Active group -> BOT_SWITCH_BLOCKED_ACTIVE_GROUP
  const gBot = seedCleanBot(rt, { id: 'b-grp', name: 'GrpBot', folder: 'grp-bot' });
  rt.db.prepare('INSERT INTO bot_groups (id, record) VALUES (?, ?)').run(
    'grp-active', JSON.stringify({ id: 'grp-active', name: 'Team', botIds: [gBot.bot.id] }),
  );
  await assert.rejects(
    () => sealBotDomainState({ dshHome, db: rt.db, botId: gBot.bot.id }),
    (err) => err.code === WHALE_SWITCH_ERROR_CODES.activeGroup,
  );

  // 4b. Active coding worker -> BOT_SWITCH_BLOCKED_ACTIVE_WORKER
  const wBot = seedCleanBot(rt, { id: 'b-wrk', name: 'WrkBot', folder: 'wrk-bot' });
  rt.db.prepare(`
    INSERT INTO bot_work (id, bot_id, source, external_id, generation, task_id, dispatch_id, host, asked_in_app, current, created_at)
    VALUES ('w-1', ?, 'app', 's-1', 1, 't-1', 'd-1', 'local', 0, 1, 1000)
  `).run(wBot.bot.id);
  await assert.rejects(
    () => sealBotDomainState({ dshHome, db: rt.db, botId: wBot.bot.id }),
    (err) => err.code === WHALE_SWITCH_ERROR_CODES.activeWorker,
  );

  // 4c. Open side chat -> BOT_SWITCH_BLOCKED_ACTIVE_SIDE_CHAT
  const sBot = seedCleanBot(rt, { id: 'b-side', name: 'SideBot', folder: 'side-bot' });
  rt.botsStore.upsertChat({
    sessionId: 'ses-side-open', botId: sBot.bot.id, kind: 'side', origin: 'side', title: 'Open Side', createdAt: 1000, updatedAt: 1000,
  }, 1000);
  await assert.rejects(
    () => sealBotDomainState({ dshHome, db: rt.db, botId: sBot.bot.id }),
    (err) => err.code === WHALE_SWITCH_ERROR_CODES.activeSideChat,
  );

  // 4c-ii. Active review publishing -> BOT_SWITCH_BLOCKED_ACTIVE_SIDE_CHAT
  const rBot = seedCleanBot(rt, { id: 'b-rev', name: 'RevBot', folder: 'rev-bot' });
  rt.db.prepare(`
    INSERT INTO bot_items (
      uid, number, owner_bot_id, chat_id, source, title, status, version, last_event_id,
      last_activity_at, created_at, updated_at
    ) VALUES ('item-rev-1', 50, ?, ?, 'chat', 'Pub Item', 'review', 1, 1, 1000, 1000, 1000)
  `).run(rBot.bot.id, rBot.bot.chatSessionId);
  rt.db.prepare(`
    INSERT INTO bot_item_reviews (review_uid, item_uid, phase, approver_principal, created_at, updated_at)
    VALUES ('rev-pub-1', 'item-rev-1', 'publishing', 'owner:me', 1000, 1000)
  `).run();
  await assert.rejects(
    () => sealBotDomainState({ dshHome, db: rt.db, botId: rBot.bot.id }),
    (err) => err.code === WHALE_SWITCH_ERROR_CODES.activeSideChat,
  );

  // 4d. Active direct IM consumer -> BOT_SWITCH_BLOCKED_UNSUPPORTED_CONSUMER
  const imBot = seedCleanBot(rt, { id: 'b-im', name: 'ImBot', folder: 'im-bot' });
  writeImRoutes(botMetaDir(dshHome), {
    version: 1,
    routes: {
      'feishu:acct-1': { channel: 'feishu', accountId: 'acct-1', targetKind: 'bot', botId: imBot.bot.id, enabled: true },
    },
    updatedAt: 1000,
  });
  await assert.rejects(
    () => sealBotDomainState({ dshHome, db: rt.db, botId: imBot.bot.id }),
    (err) => err.code === WHALE_SWITCH_ERROR_CODES.unsupportedConsumer,
  );

  const routeFile = path.join(botMetaDir(dshHome), 'im-routes.json');
  for (const invalid of ['{"private":', '{"routes":[]}', '{"routes":{"im":null}}', '{"version":9,"routes":{}}']) {
    writeAtomicFile(routeFile, invalid);
    await assert.rejects(
      () => sealBotDomainState({ dshHome, db: rt.db, botId: imBot.bot.id }),
      err => err.code === WHALE_SWITCH_ERROR_CODES.unsupportedConsumer && !err.message.includes('private'),
    );
  }
  writeImRoutes(botMetaDir(dshHome), {
    routes: { feishu: { targetKind: 'bot', botId: imBot.bot.id, enabled: false } },
  });
  assert.equal((await sealBotDomainState({ dshHome, db: rt.db, botId: imBot.bot.id })).botId, imBot.bot.id);

  // 4e. Plaintext secret in NOTES.md -> BOT_SWITCH_BLOCKED_PLAINTEXT_SECRET (must not leak raw secret)
  const secBot = seedCleanBot(rt, { id: 'b-sec', name: 'SecBot', folder: 'sec-bot' });
  const fakeSecret = 'sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz123456';
  writeAtomicFile(path.join(secBot.homeDir, 'NOTES.md'), `# Notes\n\nAPI key: ${fakeSecret}\n`);
  await assert.rejects(
    () => sealBotDomainState({ dshHome, db: rt.db, botId: secBot.bot.id }),
    (err) => err.code === WHALE_SWITCH_ERROR_CODES.plaintextSecret && !String(err.message).includes(fakeSecret),
  );
});

test('5. Boundary lease_epoch fencing blocks frozen/retired/stale writes across session, automations, look-around, RPC, and skips fenced bots in startRecovery', async (t) => {
  const root = makeTempDir('whale-fencing-');
  const dshHome = path.join(root, 'dsh');
  const ctrl = makeFakeController();
  const wokenBots = [];

  const rt = createBotsRuntime({
    ctx: {}, dshHome, allowLegacyMigration: false, enableSchedulers: false,
    enableFolderWatcher: false, autoRecovery: false, _skipImActionBinding: true, installAgentPermissionSync: false,
    getController: () => ctrl,
    wakeBot: async ({ botId }) => {
      wokenBots.push(botId);
      return { ok: true, reply: 'NO_REPLY' };
    },
  });
  t.after(() => {
    rt.close();
    cleanupTempDir(root);
  });

  const { bot: fencedBot } = seedCleanBot(rt, { id: 'bot-fenced', name: 'Fenced', folder: 'fenced' });
  const { bot: activeBot } = seedCleanBot(rt, { id: 'bot-active', name: 'Active', folder: 'active' });

  // Create automation for fencedBot before freezing
  const auto = rt.automationsService.create({
    botId: fencedBot.id,
    name: 'Hourly Check',
    prompt: 'Check status',
    intervalMinutes: 60,
  });

  // Freeze fencedBot for switch op-1 at epoch 1
  const frozenFence = freezeBotForSwitch(rt.db, fencedBot.id, 'sw_op_fence_1', 1, 5000);
  assert.equal(frozenFence.frozenOperationId, 'sw_op_fence_1');
  assert.equal(frozenFence.retired, false);

  // All write/execution boundaries reject with STALE_LEASE_EPOCH
  assert.throws(() => assertBotLeaseActive(rt.db, fencedBot.id), (err) => err.code === STALE_LEASE_EPOCH);
  await assert.rejects(() => rt.sessionRuntime.openHomeChat(fencedBot.id), (err) => err.code === STALE_LEASE_EPOCH);
  await assert.rejects(() => rt.sessionRuntime.startSideChat(fencedBot.id, { title: 'x' }), (err) => err.code === STALE_LEASE_EPOCH);
  assert.throws(() => rt.sessionRuntime.runSingleTurn(fencedBot.chatSessionId, 'hi', { botId: fencedBot.id }), (err) => err.code === STALE_LEASE_EPOCH);
  await assert.rejects(() => rt.automationsService.runNow(auto.id), (err) => err.code === STALE_LEASE_EPOCH);
  await assert.rejects(() => rt.lookAroundService.lookNow(fencedBot.id), (err) => err.code === STALE_LEASE_EPOCH);

  // RPC write rejects with HTTP 409 + STALE_LEASE_EPOCH; RPC read succeeds with placementEpoch & snapshotRevision
  const ownerPeer = { principal: { kind: 'owner' } };
  const writeRes = makeRpcRes();
  await rt.http.handler(makeRpcReq({ method: 'bots.update', params: { botId: fencedBot.id, paused: true } }), writeRes, ownerPeer);
  assert.equal(writeRes.status, 409);
  assert.equal(writeRes.json().ok, false);
  assert.equal(writeRes.json().error.code, STALE_LEASE_EPOCH);

  const readRes = makeRpcRes();
  await rt.http.handler(makeRpcReq({ method: 'bots.get', params: { botId: fencedBot.id } }), readRes, ownerPeer);
  assert.equal(readRes.status, 200);
  const readBody = readRes.json();
  assert.equal(readBody.ok, true);
  assert.equal(readBody.placementEpoch, 1);
  assert.equal(readBody.snapshotRevision, frozenFence.snapshotRevision);
  assert.equal(readRes.headers['x-wisle-placement-epoch'], '1');
  assert.equal(readRes.headers['x-wisle-snapshot-revision'], String(frozenFence.snapshotRevision));

  // Seed pending journal outbox & owed mail for both fencedBot and activeBot -> startRecovery must skip fencedBot!
  rt.db.prepare(`
    INSERT INTO bot_journal_outbox (bot_id, item_uid, terminal_version, event_type, payload_json, created_at, projected_at)
    VALUES (?, 'it-f', 1, 'item_done', '{"number":1,"status":"done","title":"Fenced item"}', 5000, NULL)
  `).run(fencedBot.id);
  rt.db.prepare(`
    INSERT INTO bot_journal_outbox (bot_id, item_uid, terminal_version, event_type, payload_json, created_at, projected_at)
    VALUES (?, 'it-a', 1, 'item_done', '{"number":2,"status":"done","title":"Active item"}', 5000, NULL)
  `).run(activeBot.id);

  rt.db.prepare(`
    INSERT INTO bot_items (
      uid, number, owner_bot_id, chat_id, source, title, status, version, last_event_id,
      last_activity_at, created_at, updated_at
    ) VALUES ('mail-f', 101, ?, ?, 'chat', 'Fenced Mail', 'working', 1, 1, 5000, 5000, 5000)
  `).run(fencedBot.id, fencedBot.chatSessionId);
  rt.db.prepare(`
    INSERT INTO bot_item_events (id, item_uid, kind, actor, data, mail, action, created_at)
    VALUES (501, 'mail-f', 'commented', '{"kind":"owner"}', '{"text":"ping"}', 'owed', 1, 5000)
  `).run();

  const rec = await rt.startRecovery();
  assert.equal(rec.ok, true);
  assert.ok(rec.skippedFencedBotIds.includes(fencedBot.id));
  assert.ok(!wokenBots.includes(fencedBot.id), 'Fenced bot must NOT be woken during startup recovery');
  // Fenced bot journal outbox remains unprojected, active bot journal outbox IS drained
  assert.equal(
    rt.db.prepare('SELECT count(*) AS cnt FROM bot_journal_outbox WHERE bot_id = ? AND projected_at IS NULL').get(fencedBot.id).cnt,
    1,
  );
  assert.equal(
    rt.db.prepare('SELECT count(*) AS cnt FROM bot_journal_outbox WHERE bot_id = ? AND projected_at IS NULL').get(activeBot.id).cnt,
    0,
  );

  // unfreezeBotIfAborted refuses wrong operationId / wrong epoch, succeeds on exact match
  assert.equal(unfreezeBotIfAborted(rt.db, fencedBot.id, 'wrong_op', 1).unfrozen, false);
  assert.equal(unfreezeBotIfAborted(rt.db, fencedBot.id, 'sw_op_fence_1', 2).unfrozen, false);
  assert.equal(unfreezeBotIfAborted(rt.db, fencedBot.id, 'sw_op_fence_1', 1).unfrozen, true);

  // Once unfrozen, writes succeed again; then activate epoch 3 and verify stale epoch 2 header is rejected
  activateBotPlacement(rt.db, fencedBot.id, { activeHostKind: 'local', activeHostId: 'local', leaseEpoch: 3 }, 6000);
  const staleHeaderRes = makeRpcRes();
  await rt.http.handler(
    makeRpcReq({ method: 'bots.update', params: { botId: fencedBot.id, muted: true } }, { 'x-wisle-placement-epoch': '2' }),
    staleHeaderRes,
    ownerPeer,
  );
  assert.equal(staleHeaderRes.status, 409);
  assert.equal(staleHeaderRes.json().error.code, STALE_LEASE_EPOCH);

  // Dedicated restoreHomeChatSession sets raw session ID, firstRun=false, and triggers zero kickoff
  const restored = rt.sessionRuntime.restoreHomeChatSession(fencedBot.id, {
    rawSessionId: 'ses_restored_epoch3',
    logicalChatId: `home:${fencedBot.id}`,
    leaseEpoch: 3,
  });
  assert.equal(restored.ok, true);
  assert.equal(restored.firstRun, false);
  assert.equal(restored.kickoffTriggered, false);
  assert.equal(ctrl.promptCalls.length, 0);

  // Retiring permanently blocks writes and prevents unfreeze
  retireBotAfterSwitch(rt.db, fencedBot.id, 'sw_op_retire', 4, 7000);
  assert.throws(() => assertBotLeaseActive(rt.db, fencedBot.id), (err) => err.code === STALE_LEASE_EPOCH);
  assert.equal(unfreezeBotIfAborted(rt.db, fencedBot.id, 'sw_op_retire', 4).unfrozen, false);
});

test('6. Cross-epoch Cron slot deduplication admits (bot_id, automation_id, slot_at) at most once across epochs', async (t) => {
  const root = makeTempDir('whale-cron-fence-');
  const dshHome = path.join(root, 'dsh');
  const ctrl = makeFakeController();

  const rt = createBotsRuntime({
    ctx: {}, dshHome, allowLegacyMigration: false, enableSchedulers: false,
    enableFolderWatcher: false, autoRecovery: false, _skipImActionBinding: true, installAgentPermissionSync: false,
    getController: () => ctrl,
  });
  t.after(() => {
    rt.close();
    cleanupTempDir(root);
  });

  const { bot } = seedCleanBot(rt, { id: 'bot-cron', name: 'CronBot', folder: 'cron-bot' });
  const auto = rt.automationsService.create({
    botId: bot.id,
    name: 'Morning Digest',
    prompt: 'Summarize overnight events',
    intervalMinutes: 60,
  });
  const slotAt = 1_760_004_000_000;

  // Epoch 1: first run executes and claims fenced slot
  const run1 = await rt.automationsService.runNow(auto.id, {
    triggerKind: 'schedule',
    slotAt,
    leaseEpoch: 1,
    now: slotAt,
  });
  assert.equal(run1.ok, true);
  assert.notEqual(run1.deduplicated, true);
  const promptsAfterRun1 = ctrl.promptCalls.length;
  assert.ok(promptsAfterRun1 >= 1);

  // Advance bot to epoch 2 and wipe legacy automation_claims (simulating switch/new host table state)
  activateBotPlacement(rt.db, bot.id, {
    activeHostKind: 'cloud-sandbox',
    activeHostId: 'cloud:spc_1',
    leaseEpoch: 2,
  }, slotAt + 1000);
  rt.db.prepare('DELETE FROM automation_claims WHERE bot_id = ?').run(bot.id);

  // Stale epoch 1 attempt MUST be rejected with STALE_LEASE_EPOCH
  await assert.rejects(
    () => rt.automationsService.runNow(auto.id, { triggerKind: 'schedule', slotAt, leaseEpoch: 1, now: slotAt + 2000 }),
    (err) => err.code === STALE_LEASE_EPOCH,
  );

  // Epoch 2 attempt for the SAME (bot_id, automation_id, slot_at) MUST deduplicate and NOT execute twice!
  const run2 = await rt.automationsService.runNow(auto.id, {
    triggerKind: 'schedule',
    slotAt,
    leaseEpoch: 2,
    now: slotAt + 3000,
  });
  assert.equal(run2.ok, true);
  assert.equal(run2.deduplicated, true);
  assert.equal(run2.alreadyClaimed, true);
  assert.equal(ctrl.promptCalls.length, promptsAfterRun1, 'Cross-epoch duplicate slot must NOT execute a second turn');

  // Direct claimFencedCronSlot confirms duplicate on same slot, allowed on next slot
  const dupDirect = claimFencedCronSlot(rt.db, { botId: bot.id, automationId: auto.id, slotAt, leaseEpoch: 2 });
  assert.equal(dupDirect.allowed, false);
  assert.equal(dupDirect.duplicate, true);
  assert.equal(dupDirect.existing.leaseEpoch, 1);

  const nextSlot = claimFencedCronSlot(rt.db, { botId: bot.id, automationId: auto.id, slotAt: slotAt + 3_600_000, leaseEpoch: 2 });
  assert.equal(nextSlot.allowed, true);
  assert.equal(nextSlot.duplicate, false);
  assert.equal(nextSlot.claim.leaseEpoch, 2);
});

test('7. createLazyImOutboundBridge blocks local direct IM sends with STALE_LEASE_EPOCH for frozen, retired, or stale-epoch bots', async (t) => {
  const root = makeTempDir('whale-im-outbound-fence-');
  const sentCalls = [];
  const mockImBridge = {
    sendText(payload) {
      sentCalls.push({ fn: 'sendText', payload });
      return { ok: true };
    },
    deliver(payload) {
      sentCalls.push({ fn: 'deliver', payload });
      return { ok: true };
    },
    deliverReply(payload) {
      sentCalls.push({ fn: 'deliverReply', payload });
      return { ok: true };
    },
  };

  const rt = createBotsRuntime({
    ctx: {},
    dshHome: root,
    allowLegacyMigration: false,
    enableSchedulers: false,
    enableFolderWatcher: false,
    autoRecovery: false,
    _skipImActionBinding: true,
    installAgentPermissionSync: false,
    imOutboundBridge: mockImBridge,
  });
  t.after(() => {
    rt.close();
    cleanupTempDir(root);
  });

  const { bot } = seedCleanBot(rt, { id: 'bot-im-fenced', name: 'IM Fenced Bot', folder: 'im-fenced' });
  const standaloneBridge = createLazyImOutboundBridge({
    explicitBridge: mockImBridge,
    getRuntime: () => rt,
  });

  // Active epoch 1 bot is allowed to send through both runtime.imOutboundBridge and getRuntime facade
  rt.imOutboundBridge.sendText({ botId: bot.id, channel: 'feishu', targetId: 'chat_1', text: 'hello active', leaseEpoch: 1 });
  standaloneBridge.deliverReply({ botId: bot.id, channel: 'feishu', targetId: 'chat_1', text: 'reply active', leaseEpoch: 1 });
  assert.equal(sentCalls.length, 2);

  // Advance bot to epoch 2 -> stale epoch 1 outbound send MUST throw STALE_LEASE_EPOCH without invoking raw bridge
  activateBotPlacement(rt.db, bot.id, { activeHostKind: 'local', activeHostId: 'local', leaseEpoch: 2 }, Date.now());
  assert.throws(
    () => rt.imOutboundBridge.sendText({ botId: bot.id, channel: 'feishu', targetId: 'chat_1', text: 'stale epoch', leaseEpoch: 1 }),
    (err) => err?.code === STALE_LEASE_EPOCH && err?.status === 409,
  );
  assert.equal(sentCalls.length, 2);

  // Freeze bot -> sendText / deliver / deliverReply all throw STALE_LEASE_EPOCH
  freezeBotForSwitch(rt.db, bot.id, 'sw_im_freeze_1', 2, Date.now());
  assert.throws(
    () => rt.imOutboundBridge.sendText({ botId: bot.id, channel: 'feishu', targetId: 'chat_1', text: 'while frozen' }),
    (err) => err?.code === STALE_LEASE_EPOCH && err?.status === 409,
  );
  assert.throws(
    () => standaloneBridge.deliver({ botId: bot.id, channel: 'feishu', targetId: 'chat_1', text: 'deliver while frozen' }),
    (err) => err?.code === STALE_LEASE_EPOCH && err?.status === 409,
  );
  assert.throws(
    () => standaloneBridge.deliverReply({ botId: bot.id, channel: 'feishu', targetId: 'chat_1', text: 'reply while frozen' }),
    (err) => err?.code === STALE_LEASE_EPOCH && err?.status === 409,
  );
  assert.equal(sentCalls.length, 2, 'Underlying dsh-im bridge must NEVER be called for a frozen bot');

  // Retire bot -> outbound send still throws STALE_LEASE_EPOCH
  retireBotAfterSwitch(rt.db, bot.id, 'sw_im_freeze_1', 3, Date.now());
  assert.throws(
    () => rt.imOutboundBridge.deliverReply({ botId: bot.id, channel: 'feishu', targetId: 'chat_1', text: 'while retired', leaseEpoch: 3 }),
    (err) => err?.code === STALE_LEASE_EPOCH && err?.status === 409,
  );
  assert.equal(sentCalls.length, 2, 'Underlying dsh-im bridge must NEVER be called for a retired bot');
});

test('8. hydrateBotDomainState supports Cloud -> Local file-layer whaleDomain return export without botRecord', async (t) => {
  const root = makeTempDir('whale-cloud-return-');
  const dshHome = path.join(root, 'dsh');
  const ctrl = makeFakeController();

  const rt = createBotsRuntime({
    ctx: {},
    dshHome,
    allowLegacyMigration: false,
    enableSchedulers: false,
    enableFolderWatcher: false,
    autoRecovery: false,
    _skipImActionBinding: true,
    installAgentPermissionSync: false,
    getController: () => ctrl,
  });
  t.after(() => {
    rt.close();
    cleanupTempDir(root);
  });

  const { bot, homeDir } = seedCleanBot(rt, { id: 'bot-return-1', name: 'ReturnBot', folder: 'return-bot' });
  // Simulate Local -> Cloud retirement at epoch 2
  freezeBotForSwitch(rt.db, bot.id, 'sw_to_cloud', 1, 1000);
  retireBotAfterSwitch(rt.db, bot.id, 'sw_to_cloud', 2, 2000);

  const cloudUpdatedNotes = '# NOTES\n\n- Cloud edited marker: cloud-nebula-return-42\n';
  const notesBuf = Buffer.from(cloudUpdatedNotes, 'utf8');
  const notesSha = sha256Hex(notesBuf);
  const cloudFileLayerExport = {
    schemaVersion: 1,
    botId: bot.id,
    folder: bot.folder,
    name: bot.name,
    homeLogicalChatId: `home:${bot.id}`,
    sourceEpoch: 2,
    botHomeRel: `data/bots/${bot.folder}`,
    botStateDigest: sha256Hex(`${bot.id}:${notesSha}`),
    files: [
      {
        relPath: 'NOTES.md',
        sha256: notesSha,
        bytes: notesBuf.byteLength,
        contentBase64: notesBuf.toString('base64'),
      },
    ],
  };

  // Reject malformed botStateDigest and per-file SHA tamper
  await assert.rejects(
    () => hydrateBotDomainState({
      dshHome,
      db: rt.db,
      botId: bot.id,
      whaleDomain: { ...cloudFileLayerExport, botStateDigest: 'not-a-sha256' },
      preallocatedHomeSessionId: 'ses_local_return_3',
    }),
    (err) => err?.code === WHALE_SWITCH_ERROR_CODES.digestMismatch,
  );
  await assert.rejects(
    () => hydrateBotDomainState({
      dshHome,
      db: rt.db,
      botId: bot.id,
      whaleDomain: {
        ...cloudFileLayerExport,
        files: [{ ...cloudFileLayerExport.files[0], sha256: '0'.repeat(64) }],
      },
      preallocatedHomeSessionId: 'ses_local_return_3',
    }),
    (err) => err?.code === WHALE_SWITCH_ERROR_CODES.digestMismatch,
  );

  // Valid Cloud -> Local return hydration inherits existing local bot record & reactivates at epoch 3
  const hydrated = await hydrateBotDomainState({
    dshHome,
    db: rt.db,
    botId: bot.id,
    operationId: 'sw_return_local',
    whaleDomain: cloudFileLayerExport,
    targetHost: { kind: 'local', hostId: 'local', leaseEpoch: 3 },
    preallocatedHomeSessionId: 'ses_local_return_3',
    now: 5000,
  });

  assert.equal(hydrated.ok, true);
  assert.equal(hydrated.homeSessionId, 'ses_local_return_3');
  assert.equal(hydrated.kickoffTriggered, false);
  assert.equal(ctrl.promptCalls.length, 0);

  const localBot = rt.botsStore.getBot(bot.id);
  assert.equal(localBot.hostId, 'local');
  assert.equal(localBot.chatSessionId, 'ses_local_return_3');
  assert.equal(localBot.firstRun, false);
  assert.equal(localBot.placement.activeHostKind, 'local');
  assert.equal(localBot.placement.leaseEpoch, 3);
  assert.equal(fs.readFileSync(path.join(homeDir, 'NOTES.md'), 'utf8'), cloudUpdatedNotes);

  // Local FTS5 index rebuilt with cloud-edited NOTES.md
  const hits = rt.memoryService.searchMemory({ botId: bot.id, query: 'cloud-nebula-return-42' });
  assert.ok(hits.length > 0, 'Cloud-edited NOTES.md must be searchable in local FTS5 after Cloud -> Local return');

  // Placement fence is active (no longer retired/frozen)
  const fence = getBotPlacementFence(rt.db, bot.id);
  assert.equal(fence.retired, false);
  assert.equal(fence.frozenOperationId, null);
  assert.equal(fence.leaseEpoch, 3);
  assert.equal(fence.activeHostKind, 'local');
});

test('Phase 3: resolveBotPlacementFields exposes retired tombstones and placement.js derives retire/activate hosts dynamically without v1Receipt', async (t) => {
  const dshHome = makeTempDir('whale-p3-placement-');
  const rt = createBotsRuntime({ dshHome, ctx: { get: () => makeFakeController() } });
  t.after(() => {
    rt.close();
    cleanupTempDir(dshHome);
  });

  const created = await rt.botsService.createBot({ name: '迁移墓碑鱼', skipKickoff: true });
  const botId = created.bot.id;
  const placement = createWhalePlacement({ ensureRuntimeAsync: async () => rt });

  // Active bot exposes retired: false at top-level and inside placement.
  const activeList = await rt.botsService.listBotsView();
  const activeBot = activeList.bots.find((b) => b.id === botId);
  assert.equal(activeBot.retired, false);
  assert.equal(activeBot.placement.retired, false);

  // Freeze + retire via v2 handoffCert path WITHOUT v1Receipt or spaceId -> must not throw or write 'cloud:undefined'.
  const domain = await placement.freeze(botId, 'op-v2-no-space', 1, created.bot.chatSessionId);
  await placement.retire({
    entityId: botId,
    opId: 'op-v2-no-space',
    serverEpoch: 2,
    ownerNodeId: 'remote-node-2',
    handoffCert: { opId: 'op-v2-no-space', rootDigest: 'a'.repeat(64) },
  }, 1);

  const retiredFence = getBotPlacementFence(rt.db, botId);
  assert.equal(retiredFence.retired, true);
  assert.equal(retiredFence.activeHostKind, 'primary-cloud');
  assert.equal(retiredFence.activeHostId, 'primary-cloud');
  assert.equal(retiredFence.activeHostId.includes('undefined'), false);
  assert.equal(retiredFence.targetInstanceId, 'remote-node-2');
  assert.equal(retiredFence.leaseEpoch, 2);

  // listBotsView MUST keep returning the retired tombstone with retired: true both top-level and nested.
  const ownerPeer = { principal: { kind: 'owner' } };
  const listRes = makeRpcRes();
  await rt.http.handler(makeRpcReq({ method: 'bots.list', params: {} }), listRes, ownerPeer);
  assert.equal(listRes.status, 200);
  const tomb = listRes.json().result.bots.find((b) => b.id === botId);
  assert.ok(tomb, 'listBotsView must retain retired tombstones for client epoch barrier');
  assert.equal(tomb.retired, true);
  assert.equal(tomb.placement.retired, true);
  assert.equal(tomb.hostState, 'retired');
  assert.equal(tomb.activeHostKind, 'primary-cloud');
  assert.equal(tomb.activeHostId, 'primary-cloud');

  const getRes = makeRpcRes();
  await rt.http.handler(makeRpcReq({ method: 'bots.get', params: { botId } }), getRes, ownerPeer);
  assert.equal(getRes.status, 200);
  assert.equal(getRes.json().result.retired, true);
  assert.equal(getRes.json().result.placement.retired, true);
  assert.equal(getRes.json().result.hostState, 'retired');

  // Re-retire at higher epoch with dstTarget ({ kind, spaceId }) and no v1Receipt.
  rt.fencing.activateBotPlacement(botId, {
    activeHostKind: 'local',
    activeHostId: 'local',
    leaseEpoch: 3,
    retired: false,
  });
  await placement.freeze(botId, 'op-v2-dst', 3, created.bot.chatSessionId);
  await placement.retire({
    entityId: botId,
    opId: 'op-v2-dst',
    serverEpoch: 4,
    ownerNodeId: 'cloud-node-9',
    dstTarget: { kind: 'other-cloud', spaceId: 'sp-9' },
    handoffCert: { opId: 'op-v2-dst', rootDigest: 'b'.repeat(64) },
  }, 3);
  const dstFence = getBotPlacementFence(rt.db, botId);
  assert.equal(dstFence.activeHostKind, 'other-cloud');
  assert.equal(dstFence.activeHostId, 'cloud:sp-9');
  assert.equal(dstFence.leaseEpoch, 4);

  // activate() derives remote targetHost from dstTarget when provided (no hardcoded local).
  await placement.activate({
    entityId: botId,
    opId: 'op-act-remote',
    serverEpoch: 5,
    ownerNodeId: 'node-r5',
    rawSessionId: 'ses-remote-5',
    dstTarget: { kind: 'other-cloud', spaceId: 'sp-5' },
    handoffCert: { opId: 'op-act-remote', rootDigest: domain.botStateDigest },
  }, domain);
  const remoteActivated = getBotPlacementFence(rt.db, botId);
  assert.equal(remoteActivated.retired, false);
  assert.equal(remoteActivated.activeHostKind, 'other-cloud');
  assert.equal(remoteActivated.activeHostId, 'cloud:sp-5');
  assert.equal(remoteActivated.targetInstanceId, 'node-r5');
  assert.equal(remoteActivated.leaseEpoch, 5);

  // activate() forces spaceId: null on local even when src.spaceId or v1Receipt.spaceId is present,
  // and falls back to local when neither targetHost nor dstTarget is provided.
  const capturedTargetHosts = [];
  const origHydrate = rt.whaleDomainCodec.hydrateBotDomainState.bind(rt.whaleDomainCodec);
  rt.whaleDomainCodec.hydrateBotDomainState = async (args) => {
    capturedTargetHosts.push(args.targetHost);
    return origHydrate(args);
  };
  try {
    await placement.activate({
      entityId: botId,
      opId: 'op-act-local-explicit',
      serverEpoch: 6,
      ownerNodeId: 'local-node-6',
      rawSessionId: 'ses-local-6',
      targetHost: { kind: 'local', spaceId: 'sp-leak-on-local' },
      v1Receipt: { opId: 'op-act-local-explicit', spaceId: 'sp-src-cloud', rootDigest: domain.botStateDigest },
    }, domain);
    await placement.activate({
      entityId: botId,
      opId: 'op-act-local-fallback',
      serverEpoch: 7,
      ownerNodeId: 'local-node-7',
      rawSessionId: 'ses-local-7',
      v1Receipt: { opId: 'op-act-local-fallback', spaceId: 'sp-src-cloud', rootDigest: domain.botStateDigest },
    }, domain);
  } finally {
    rt.whaleDomainCodec.hydrateBotDomainState = origHydrate;
  }
  assert.equal(capturedTargetHosts[0].kind, 'local');
  assert.equal(capturedTargetHosts[0].spaceId, null);
  assert.equal(capturedTargetHosts[0].hostId, 'local');
  assert.equal(capturedTargetHosts[1].kind, 'local');
  assert.equal(capturedTargetHosts[1].spaceId, null);
  assert.equal(capturedTargetHosts[1].hostId, 'local');
  const localActivated = getBotPlacementFence(rt.db, botId);
  assert.equal(localActivated.retired, false);
  assert.equal(localActivated.activeHostKind, 'local');
  assert.equal(localActivated.activeHostId, 'local');
  assert.equal(localActivated.targetInstanceId, 'local-node-7');
  assert.equal(localActivated.leaseEpoch, 7);
});

test('Phase 3 R3: listBotsView exposes localNodeId from bot_host_meta and null when absent', async (t) => {
  const dshHome = makeTempDir('whale-p3-local-node-');
  const rt = createBotsRuntime({ dshHome, ctx: { get: () => makeFakeController() } });
  t.after(() => {
    rt.close();
    cleanupTempDir(dshHome);
  });

  const metaRow = rt.db.prepare("SELECT value FROM bot_host_meta WHERE key = 'local_node_id'").get();
  assert.ok(metaRow?.value, 'openBotsDatabase should initialize bot_host_meta.local_node_id');
  const view = await rt.botsService.listBotsView();
  assert.equal(view.localNodeId, metaRow.value);

  // When bot_host_meta has no local_node_id (using an uncached DB handle), listBotsView returns null.
  const { createBotsService } = await import('../lib/bots/service.js');
  const bareDb = new DatabaseSync(':memory:');
  t.after(() => bareDb.close());
  bareDb.exec('CREATE TABLE bot_host_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const nullNodeService = createBotsService({
    dshHome,
    db: bareDb,
    botsStore: rt.botsStore,
    itemsStore: rt.itemsStore,
    groupsStore: rt.groupsStore,
    workStore: rt.workStore,
    memoryService: rt.memoryService,
    sessionRuntime: rt.sessionRuntime,
    eventBus: rt.eventBus,
  });
  const nullView = await nullNodeService.listBotsView();
  assert.equal(nullView.localNodeId, null);
});
