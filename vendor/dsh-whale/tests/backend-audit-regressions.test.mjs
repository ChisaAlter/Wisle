import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createBotsRuntime } from '../lib/bots/runtime.js';
import { mountBotsLazy } from '../lib/bots/host-mount.js';
import { READ_ONLY_RPC_METHODS, buildBotsHttpHandler } from '../lib/bots/rpc-http.js';
import { buildRpcDispatchTable } from '../lib/bots/rpc-router.js';
import { createBotsEventBus } from '../lib/bots/event-bus.js';
import {
  botMetaDir,
  botsRootDir,
  readBotToolCredentials,
  readImRoutes,
  readWebhookCredentials,
  teamMemoryPath,
  writeHomeFile,
} from '../lib/bots/fs-home.js';
import { botPackagePartOf } from '../src/shared/bot-package.js';
import { createHandleBoundBotFsTools } from '../lib/bots/bot-tools-fs.js';
import { BOT_OWNER_AUTOMATION } from '../lib/bots/session-runtime.js';

function makeReq({ method = 'POST', url = '/dsh-bots/rpc', headers = {}, body = null } = {}) {
  const chunks = body === null
    ? []
    : [Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8')];
  const listeners = new Map();
  return {
    method,
    url,
    headers,
    on(event, fn) {
      listeners.set(event, fn);
    },
    emitClose() {
      listeners.get('close')?.();
    },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
  };
}

function makeRes() {
  let status = 0;
  let headers = {};
  let chunks = [];
  let ended = false;
  const listeners = new Map();
  return {
    get writableEnded() { return ended; },
    get destroyed() { return false; },
    on(event, fn) { listeners.set(event, fn); },
    writeHead(s, h = {}) {
      status = s;
      headers = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));
    },
    write(chunk) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
    },
    end(chunk = undefined) {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
      }
      ended = true;
      listeners.get('close')?.();
    },
    get status() { return status; },
    get headers() { return headers; },
    get buffer() { return Buffer.concat(chunks); },
    get text() { return Buffer.concat(chunks).toString('utf8'); },
    json() { return JSON.parse(Buffer.concat(chunks).toString('utf8')); },
  };
}

const OWNER_PEER = { principal: { kind: 'owner' } };

async function callRpcHttp(handler, method, params = {}, extraHeaders = {}) {
  const res = makeRes();
  await handler(
    makeReq({
      method: 'POST',
      url: '/dsh-bots/rpc',
      headers: { 'content-type': 'application/json', ...extraHeaders },
      body: JSON.stringify({ method, params }),
    }),
    res,
    OWNER_PEER,
  );
  return { status: res.status, headers: res.headers, body: res.json() };
}

function createTempRuntime(t, extraOptions = {}) {
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-backend-audit-'));
  const userHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-backend-home-'));
  const runtime = createBotsRuntime({
    dshHome,
    userHomeDir,
    allowLegacyMigration: false,
    enableSchedulers: false,
    enableFolderWatcher: false,
    installAgentPermissionSync: false,
    ...extraOptions,
  });
  t.after(() => {
    runtime.close();
    fs.rmSync(dshHome, { recursive: true, force: true });
    fs.rmSync(userHomeDir, { recursive: true, force: true });
  });
  return { runtime, dshHome, userHomeDir };
}

test('P0-1: computeBotSummary exposes top-level placement fields and STALE_LEASE_EPOCH error contract aligns data/details', async (t) => {
  const { runtime } = createTempRuntime(t);
  const created = await runtime.botsService.createBot({ name: '本地队友', skipKickoff: true });
  const botId = created.bot.id;

  const listRes = await callRpcHttp(runtime.http.handler, 'bots.list');
  assert.equal(listRes.status, 200);
  assert.equal(listRes.body.ok, true);
  assert.equal(listRes.headers['x-wisle-placement-epoch'], '1');

  const bot = listRes.body.result.bots.find((b) => b.id === botId);
  assert.ok(bot, 'created bot should appear in bots.list');
  assert.equal(bot.placementEpoch, 1);
  assert.equal(bot.snapshotRevision, 1);
  assert.equal(bot.activeHostKind, 'local');
  assert.equal(bot.activeHostId, 'local');
  assert.equal(bot.hostId, 'local');
  assert.equal(bot.hostState, 'active');
  assert.equal(bot.currentRootDigest, null);
  assert.equal(bot.placement.leaseEpoch, 1);

  // Write RPC with authoritative epoch from bots.list succeeds without 409.
  const okUpdate = await callRpcHttp(
    runtime.http.handler,
    'bots.update',
    { botId, patch: { paused: true } },
    { 'x-wisle-placement-epoch': String(bot.placementEpoch) },
  );
  assert.equal(okUpdate.status, 200);
  assert.equal(okUpdate.body.ok, true);
  assert.equal(okUpdate.body.result.paused, true);

  // Advance placement to cloud epoch 3; stale epoch 1 triggers 409 with flattened data & details.
  runtime.fencing.activateBotPlacement(botId, {
    activeHostKind: 'cloud',
    activeHostId: 'space-42',
    leaseEpoch: 3,
    snapshotRevision: 5,
    currentRootDigest: 'sha256:abc',
  });

  const getRes = await callRpcHttp(runtime.http.handler, 'bots.get', { botId });
  assert.equal(getRes.body.result.placementEpoch, 3);
  assert.equal(getRes.body.result.activeHostKind, 'cloud');
  assert.equal(getRes.body.result.activeHostId, 'space-42');
  assert.equal(getRes.body.result.snapshotRevision, 5);
  assert.equal(getRes.body.result.currentRootDigest, 'sha256:abc');

  const staleRes = await callRpcHttp(
    runtime.http.handler,
    'bots.update',
    { botId, patch: { paused: false } },
    { 'x-wisle-placement-epoch': '1' },
  );
  assert.equal(staleRes.status, 409);
  assert.equal(staleRes.headers['x-wisle-placement-epoch'], '3');
  assert.equal(staleRes.body.ok, false);
  assert.equal(staleRes.body.error.code, 'STALE_LEASE_EPOCH');
  for (const field of ['data', 'details']) {
    const payload = staleRes.body.error[field];
    assert.ok(payload, `error.${field} must exist`);
    assert.equal(payload.authoritativeEpoch, 3);
    assert.equal(payload.currentEpoch, 3);
    assert.equal(payload.activeHostKind, 'cloud');
    assert.equal(payload.activeHostId, 'space-42');
    assert.equal(payload.hostState, 'active');
  }
});

test('P1-1 & P1-2: READ_ONLY_RPC_METHODS stays synced with dispatch table, includes owner item reads, and bots.memory.forget returns method_retired', async (t) => {
  const { runtime } = createTempRuntime(t);
  const table = buildRpcDispatchTable(runtime);

  for (const method of READ_ONLY_RPC_METHODS) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(table, method),
      true,
      `READ_ONLY_RPC_METHODS entry "${method}" must exist in buildRpcDispatchTable`,
    );
  }
  for (const required of ['bots.items.owner.list', 'bots.items.owner.show', 'bots.items.detail']) {
    assert.equal(READ_ONLY_RPC_METHODS.has(required), true);
  }
  for (const stale of ['bots.items.get', 'bots.items.needsYou', 'bots.items.events', 'bots.items.links', 'bots.items.reviews']) {
    assert.equal(READ_ONLY_RPC_METHODS.has(stale), false);
  }

  const created = await runtime.botsService.createBot({ name: '只读项测试', skipKickoff: true });
  const botId = created.bot.id;
  const itemRes = await callRpcHttp(runtime.http.handler, 'bots.items.add', {
    ownerBotId: botId,
    chatId: 'chat-1',
    source: { kind: 'home' },
    title: 'Inspect me while frozen',
  });
  assert.equal(itemRes.body.ok, true);
  const uid = itemRes.body.result.item.uid;

  // Freeze bot: read-only item RPCs must still succeed with placement meta headers.
  runtime.fencing.freezeBotForSwitch(botId, 'op-freeze-read', 1);

  for (const [method, params] of [
    ['bots.items.owner.list', { botId }],
    ['bots.items.owner.show', { uid }],
    ['bots.items.detail', { uid }],
  ]) {
    const res = await callRpcHttp(runtime.http.handler, method, params, { 'x-wisle-placement-epoch': '0' });
    assert.equal(res.status, 200, `${method} must bypass write fencing`);
    assert.equal(res.body.ok, true, `${method} must succeed while frozen`);
    assert.equal(res.headers['x-wisle-placement-epoch'], '1');
    assert.ok(Number(res.headers['x-wisle-snapshot-revision']) >= 1);
  }

  // Unfreeze bot, then verify retired route returns method_retired rather than throwing TypeError.
  runtime.fencing.unfreezeBotIfAborted(botId, 'op-freeze-read', 1);
  const forgetRes = await callRpcHttp(runtime.http.handler, 'bots.memory.forget', { botId, match: 'anything' });
  assert.equal(forgetRes.status, 200);
  assert.equal(forgetRes.body.ok, false);
  assert.equal(forgetRes.body.error.code, 'method_retired');
});

test('P1-3: deleteBot cleans up folder watches, all related SQLite tables, webhook/IM meta, and mcpManager cache', async (t) => {
  const { runtime, dshHome } = createTempRuntime(t);
  const botA = (await runtime.botsService.createBot({ name: '待删除队友', skipKickoff: true })).bot;
  const botB = (await runtime.botsService.createBot({ name: '保留队友', skipKickoff: true })).bot;

  let syncFolderWatchCalls = 0;
  const origSyncFolderWatches = runtime.automationsService.syncFolderWatches;
  runtime.automationsService.syncFolderWatches = () => {
    syncFolderWatchCalls += 1;
    return origSyncFolderWatches?.();
  };

  // Seed automation, fence, cron claim, parent+child items with dependency/event/link,
  // execution, wake outbox, memory FTS, budget, usage, webhook credentials, IM route, and MCP cache.
  const watchDir = path.join(dshHome, 'watched');
  fs.mkdirSync(watchDir, { recursive: true });
  const autoA = runtime.automationsService.create({
    botId: botA.id,
    name: 'Folder watcher',
    prompt: 'Check folder',
    triggers: [{ kind: 'folder', path: watchDir }],
  });
  runtime.fencing.activateBotPlacement(botA.id, { leaseEpoch: 2, activeHostKind: 'local', activeHostId: 'local' });
  runtime.fencing.claimFencedCronSlot({
    botId: botA.id,
    automationId: autoA.id,
    slotAt: 1_700_000_000_000,
    leaseEpoch: 2,
  });

  const groupItem = runtime.itemsStore.applyItemCommand(
    { type: 'create', ownerBotId: botA.id, chatId: 'c-a', source: { kind: 'home' }, title: 'Group parent', nodeKind: 'group' },
    { kind: 'owner' },
  ).item;
  const child1 = runtime.itemsStore.applyItemCommand(
    { type: 'create', ownerBotId: botA.id, chatId: 'c-a', source: { kind: 'home' }, title: 'Child 1', parentUid: groupItem.uid },
    { kind: 'owner' },
  ).item;
  const child2 = runtime.itemsStore.applyItemCommand(
    { type: 'create', ownerBotId: botA.id, chatId: 'c-a', source: { kind: 'home' }, title: 'Child 2', parentUid: groupItem.uid },
    { kind: 'owner' },
  ).item;
  runtime.itemsStore.addDependency?.(child2.uid, child1.uid);
  runtime.itemsStore.applyItemCommand(
    { type: 'link', uid: child1.uid, links: [{ kind: 'url', ref: 'https://example.com/1' }] },
    { kind: 'owner' },
  );

  const now = Date.now();
  runtime.db.prepare(`
    INSERT INTO bot_executions (
      execution_id, dispatch_id, bot_id, parent_session_id, state, spec_digest, spec_json, cwd, original_cwd, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'queued', 'dig', '{}', '/tmp', '/tmp', ?, ?)
  `).run('exec-a', 'disp-a', botA.id, 'sess-a', now, now);
  runtime.db.prepare(`
    INSERT INTO bot_wake_outbox (
      id, execution_id, dispatch_id, bot_id, parent_session_id, payload_json, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, '{}', 'pending', ?, ?)
  `).run('wake-a', 'exec-a', 'disp-a', botA.id, 'sess-a', now, now);

  runtime.botsService.memoryAdd(botA.id, { text: 'unique-deleted-bot-memory-token-xyz' });
  runtime.budgetService.setBudget(botA.id, { dailyLimitUsd: 5 });
  runtime.db.prepare(`
    INSERT INTO bot_usage_daily (day_utc, bot_id, source_kind, input_tokens, output_tokens, cost_usd, updated_at)
    VALUES ('2026-12-17', ?, 'chat', 100, 50, 0.01, ?)
  `).run(botA.id, now);

  const hookA = runtime.connectorsService.createWebhook(botA.id, { id: 'wh_cleanup_a', name: 'Hook A' });
  const hookB = runtime.connectorsService.createWebhook(botB.id, { id: 'wh_keep_b', name: 'Hook B' });
  runtime.connectorsService.setChannelBotRoute({ channel: 'feishu', botId: botA.id });
  runtime.connectorsService.setChannelBotRoute({ channel: 'slack', botId: botB.id });
  await runtime.mcpManager.syncBotMcps(botA.id);

  assert.equal(runtime.memoryService.searchMemory({ query: 'unique-deleted-bot-memory-token-xyz' }).length, 1);

  await runtime.botsService.deleteBot(botA.id);

  assert.ok(syncFolderWatchCalls >= 1, 'deleteBot must call syncFolderWatches');
  const count = (sql, ...args) => Number(runtime.db.prepare(sql).get(...args)?.c ?? 0);
  assert.equal(count('SELECT count(*) AS c FROM bot_placement_fences WHERE bot_id = ?', botA.id), 0);
  assert.equal(count('SELECT count(*) AS c FROM bot_fenced_cron_claims WHERE bot_id = ?', botA.id), 0);
  assert.equal(count('SELECT count(*) AS c FROM bot_items WHERE owner_bot_id = ?', botA.id), 0);
  assert.equal(count('SELECT count(*) AS c FROM bot_item_events WHERE item_uid IN (?, ?, ?)', groupItem.uid, child1.uid, child2.uid), 0);
  assert.equal(count('SELECT count(*) AS c FROM bot_executions WHERE bot_id = ?', botA.id), 0);
  assert.equal(count('SELECT count(*) AS c FROM bot_wake_outbox WHERE bot_id = ?', botA.id), 0);
  assert.equal(count('SELECT count(*) AS c FROM memory_fts WHERE bot_id = ? OR scope_id = ?', botA.id, botA.id), 0);
  assert.equal(count('SELECT count(*) AS c FROM memory_index_meta WHERE bot_id = ? OR scope_id = ?', botA.id, botA.id), 0);
  assert.equal(count('SELECT count(*) AS c FROM bot_budgets WHERE bot_id = ?', botA.id), 0);
  assert.equal(count('SELECT count(*) AS c FROM bot_usage_daily WHERE bot_id = ?', botA.id), 0);
  assert.equal(runtime.memoryService.searchMemory({ query: 'unique-deleted-bot-memory-token-xyz' }).length, 0);

  const metaRoot = botMetaDir(dshHome);
  const creds = readWebhookCredentials(metaRoot);
  assert.equal(creds[hookA.webhook.id], undefined, 'deleted bot webhook credential must be removed');
  assert.ok(creds[hookB.webhook.id], 'other bot webhook credential must remain');

  const imRoutes = readImRoutes(metaRoot);
  assert.equal(imRoutes.routes.feishu, undefined, 'deleted bot IM route must be removed');
  assert.equal(imRoutes.routes.slack?.botId, botB.id, 'other bot IM route must remain');

  // mcpManager cache entry was already cleared by deleteBot.
  assert.equal(runtime.mcpManager.clearBotState(botA.id), false);
});

test('P1-4: removing/deleting a group member archives multi-thread sessions, clears coordinator marker, and cancels in-flight turns', async (t) => {
  const { runtime } = createTempRuntime(t);
  const botA = (await runtime.botsService.createBot({ name: '协调者甲', skipKickoff: true })).bot;
  const botB = (await runtime.botsService.createBot({ name: '成员乙', skipKickoff: true })).bot;
  const botC = (await runtime.botsService.createBot({ name: '成员丙', skipKickoff: true })).bot;

  const group = runtime.groupsService.create({
    name: '多话题协作群',
    botIds: [botA.id, botB.id, botC.id],
    replyMode: { kind: 'coordinator', coordinatorBotId: botA.id },
  });

  // Seed main + multi-thread member sessions for botA and botB.
  runtime.groupsStore.updateGroup(group.id, {
    memberSessionIds: {
      [botA.id]: 'sess-a-main',
      [`${botA.id}:thread-1`]: 'sess-a-t1',
      [`${botA.id}:thread-2`]: 'sess-a-t2',
      [botB.id]: 'sess-b-main',
      [`${botB.id}:thread-1`]: 'sess-b-t1',
    },
  });

  // 1. Remove coordinator botA via groupsService.update.
  const afterRemoveA = await runtime.groupsService.update({
    groupId: group.id,
    botIds: [botB.id, botC.id],
  });
  const storedAfterRemoveA = runtime.groupsStore.getGroup(group.id);
  assert.equal(storedAfterRemoveA.memberSessionIds[botA.id], undefined);
  assert.equal(storedAfterRemoveA.memberSessionIds[`${botA.id}:thread-1`], undefined);
  assert.equal(storedAfterRemoveA.memberSessionIds[`${botA.id}:thread-2`], undefined);
  assert.equal(storedAfterRemoveA.memberSessionIds.__replyModeCoordinatorBotId__, undefined);
  assert.deepEqual(
    [...(storedAfterRemoveA.formerSessionIds[botA.id] ?? [])].sort(),
    ['sess-a-main', 'sess-a-t1', 'sess-a-t2'],
  );
  assert.notEqual(afterRemoveA.replyMode.kind, 'coordinator');

  // Switch group explicitly to mentions, then re-add botA: must NOT silently hijack back to coordinator.
  await runtime.groupsService.update({
    groupId: group.id,
    replyMode: { kind: 'mentions' },
  });
  const afterReAddA = await runtime.groupsService.update({
    groupId: group.id,
    botIds: [botA.id, botB.id, botC.id],
  });
  assert.equal(afterReAddA.replyMode.kind, 'mentions');

  // 2. Delete botB via botsService.deleteBot -> routes through groupsService.update and archives multi-thread sessions.
  let groupUpdateCalledWith = null;
  const origUpdate = runtime.groupsService.update.bind(runtime.groupsService);
  runtime.groupsService.update = async (params) => {
    groupUpdateCalledWith = params;
    return origUpdate(params);
  };
  await runtime.botsService.deleteBot(botB.id);
  assert.ok(groupUpdateCalledWith, 'deleteBot must route group membership cleanup through groupsService.update');
  assert.deepEqual(groupUpdateCalledWith.botIds, [botA.id, botC.id]);

  const storedAfterDeleteB = runtime.groupsStore.getGroup(group.id);
  assert.equal(storedAfterDeleteB.memberSessionIds[botB.id], undefined);
  assert.equal(storedAfterDeleteB.memberSessionIds[`${botB.id}:thread-1`], undefined);
  assert.deepEqual(
    [...(storedAfterDeleteB.formerSessionIds[botB.id] ?? [])].sort(),
    ['sess-b-main', 'sess-b-t1'],
  );
});

test('P1-5: package and directory imports write NOTES.md and index notes + topics into FTS5 immediately', async (t) => {
  const { runtime, dshHome, userHomeDir } = createTempRuntime(t);

  // 1. Package import with legacy MEMORY.md + topic file.
  const pkg = {
    manifest: {
      schemaVersion: 1,
      name: '包导入队友',
      purpose: 'Imported from package',
      agentHint: 'deepseek-harness',
      skills: [],
      tools: [],
      connectors: [],
      schedules: [],
      eventSuggestions: [],
      memory: [{ topic: 'release-playbook' }],
    },
    files: {
      'SOUL.md': '# 包导入队友\n\nHelps with releases.\n',
      'MEMORY.md': '# Memory\n\n- 2026-12-01 pkg-note-searchable-alpha\n',
      'memory/release-playbook.md': '# Playbook\n\n- pkg-topic-searchable-beta\n',
    },
  };
  const pkgImported = await runtime.shareImportService.executeImport({
    packageJson: pkg,
    skipKickoff: true,
  });
  const pkgHome = path.join(botsRootDir(dshHome), pkgImported.bot.folder);
  assert.equal(fs.existsSync(path.join(pkgHome, 'NOTES.md')), true);
  assert.equal(fs.existsSync(path.join(pkgHome, 'MEMORY.md')), false);

  const pkgMemList = runtime.botsService.memoryList(pkgImported.bot.id);
  assert.match(pkgMemList.content, /pkg-note-searchable-alpha/);
  assert.equal(
    runtime.memoryService.searchMemory({ botId: pkgImported.bot.id, query: 'pkg-note-searchable-alpha' }).length,
    1,
  );
  assert.equal(
    runtime.memoryService.searchMemory({ botId: pkgImported.bot.id, query: 'pkg-topic-searchable-beta' }).length,
    1,
  );

  // 2. External directory import preferring NOTES.md over MEMORY.md + topic file.
  const srcDir = path.join(userHomeDir, '.orca', 'bots', 'external-helper');
  fs.mkdirSync(path.join(srcDir, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'SOUL.md'), '# External Helper\n\nImported from directory.\n', 'utf8');
  fs.writeFileSync(path.join(srcDir, 'NOTES.md'), '# Notes\n\n- 2026-12-02 dir-notes-priority-gamma\n', 'utf8');
  fs.writeFileSync(path.join(srcDir, 'MEMORY.md'), '# Memory\n\n- 2026-12-02 stale-legacy-memory-delta\n', 'utf8');
  fs.writeFileSync(path.join(srcDir, 'memory', 'ops.md'), '# Ops\n\n- dir-topic-searchable-epsilon\n', 'utf8');

  const sources = runtime.shareImportService.scanImportSources();
  const matched = sources.find((s) => path.resolve(s.path) === path.resolve(srcDir));
  assert.ok(matched && matched.hasMemory === true);

  const dirImported = await runtime.shareImportService.executeImport({
    sourceId: matched.id,
    skipKickoff: true,
  });
  const dirHome = path.join(botsRootDir(dshHome), dirImported.bot.folder);
  assert.equal(fs.existsSync(path.join(dirHome, 'NOTES.md')), true);
  assert.equal(fs.existsSync(path.join(dirHome, 'MEMORY.md')), false);

  const dirMemList = runtime.botsService.memoryList(dirImported.bot.id);
  assert.match(dirMemList.content, /dir-notes-priority-gamma/);
  assert.doesNotMatch(dirMemList.content, /stale-legacy-memory-delta/);
  assert.equal(
    runtime.memoryService.searchMemory({ botId: dirImported.bot.id, query: 'dir-notes-priority-gamma' }).length,
    1,
  );
  assert.equal(
    runtime.memoryService.searchMemory({ botId: dirImported.bot.id, query: 'dir-topic-searchable-epsilon' }).length,
    1,
  );
});

test('P2: sendRunAgain fencing order, batch owner.status HTTP fencing, event-bus async rejection cleanup, and webhook delete validation', async (t) => {
  const { runtime } = createTempRuntime(t);
  const bot1 = (await runtime.botsService.createBot({ name: '边界一', skipKickoff: true })).bot;
  const bot2 = (await runtime.botsService.createBot({ name: '边界二', skipKickoff: true })).bot;

  // 1. sendRunAgain must check lease fencing before recording runId in bot_run_resends.
  const auto = runtime.automationsService.create({
    botId: bot1.id,
    name: 'Manual retry job',
    prompt: 'Ping',
  });
  runtime.fencing.freezeBotForSwitch(bot1.id, 'op-freeze-run-again', 1);

  const frozenHttpRes = await callRpcHttp(runtime.http.handler, 'bots.sendRunAgain', {
    runId: 'run-preserve-1',
    automationId: auto.id,
  });
  assert.equal(frozenHttpRes.status, 409);
  assert.equal(frozenHttpRes.body.error.code, 'STALE_LEASE_EPOCH');

  await assert.rejects(
    () => runtime.automationsService.sendRunAgain({ runId: 'run-preserve-1', automationId: auto.id }),
    (err) => err?.code === 'STALE_LEASE_EPOCH',
  );
  const resendRows = runtime.db.prepare('SELECT count(*) AS c FROM bot_run_resends WHERE run_id = ?').get('run-preserve-1');
  assert.equal(Number(resendRows.c), 0, 'frozen sendRunAgain must not burn runId deduplication slot');

  // Unfreeze and verify the same runId can now execute cleanly (not deduplicated).
  runtime.fencing.unfreezeBotIfAborted(bot1.id, 'op-freeze-run-again', 1);
  const unfrozenRes = await runtime.automationsService.sendRunAgain({ runId: 'run-preserve-1', automationId: auto.id });
  assert.equal(unfrozenRes.deduplicated, false);

  // 2. Batch bots.items.owner.status must enforce fencing for every target item owner bot.
  const item1 = runtime.itemsStore.applyItemCommand(
    { type: 'create', ownerBotId: bot1.id, chatId: 'c1', source: { kind: 'home' }, title: 'Item 1' },
    { kind: 'owner' },
  ).item;
  const item2 = runtime.itemsStore.applyItemCommand(
    { type: 'create', ownerBotId: bot2.id, chatId: 'c2', source: { kind: 'home' }, title: 'Item 2' },
    { kind: 'owner' },
  ).item;
  runtime.fencing.freezeBotForSwitch(bot2.id, 'op-freeze-batch', 1);

  const batchRes = await callRpcHttp(runtime.http.handler, 'bots.items.owner.status', {
    uids: [item1.uid, item2.uid],
    status: 'canceled',
  });
  assert.equal(batchRes.status, 409);
  assert.equal(batchRes.body.error.code, 'STALE_LEASE_EPOCH');
  assert.equal(runtime.itemsStore.get(item1.uid).status, 'planned', 'batch rejection must abort before mutating any item');

  // 3. webhooks.delete must not fall back botId to p.id when botId is omitted.
  const hook = runtime.connectorsService.createWebhook(bot1.id, { id: 'wh_strict_1', name: 'Strict Hook' });
  const badDelRes = await callRpcHttp(runtime.http.handler, 'bots.connectors.webhooks.delete', {
    id: hook.webhook.id,
  });
  assert.equal(badDelRes.status, 200);
  assert.equal(badDelRes.body.ok, false);
  assert.equal(badDelRes.body.error.code, 'invalid_argument');

  const okDelRes = await callRpcHttp(runtime.http.handler, 'bots.connectors.webhooks.delete', {
    botId: bot1.id,
    id: hook.webhook.id,
  });
  assert.equal(okDelRes.status, 200);
  assert.equal(okDelRes.body.ok, true);
  assert.equal(okDelRes.body.result.deleted, true);

  // 4. event-bus async getNeedsYou rejection must clean up SSE client without unhandledRejection.
  let unhandled = null;
  const onUnhandled = (err) => { unhandled = err; };
  process.once('unhandledRejection', onUnhandled);
  t.after(() => process.removeListener('unhandledRejection', onUnhandled));

  const bus = createBotsEventBus({
    getNeedsYou: () => Promise.reject(new Error('boom')),
  });
  t.after(() => bus.close());

  const sseRes = makeRes();
  bus.handleStream(makeReq({ method: 'GET', url: '/dsh-bots/events' }), sseRes);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(unhandled, null);
  assert.equal(bus.clientCount(), 0);
  assert.equal(sseRes.writableEnded, true);
});

test('Mascot static assets: mountBotsLazy serves GET and HEAD fast-path without booting runtime, and rpc-http supports HEAD', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-mascot-fast-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const routes = [];
  const disposers = [];
  t.after(() => {
    for (const d of disposers.reverse()) d();
  });
  const ctx = {
    on: () => () => {},
    webServer: { register: (route) => { routes.push(route); return () => {}; } },
    inject() {},
    provide() {},
    effect: (start) => {
      const dispose = start();
      if (typeof dispose === 'function') disposers.push(dispose);
      return () => {};
    },
  };
  const mounted = mountBotsLazy(ctx, { home, allowLegacyMigration: false });
  const route = routes.find((r) => r.kind === 'prefix' && r.path === '/dsh-bots');
  assert.ok(route);

  const getRes = makeRes();
  await route.handler(makeReq({ method: 'GET', url: '/dsh-bots/assets/mascots/W1.webp' }), getRes);
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers['content-type'], 'image/webp');
  assert.ok(getRes.buffer.byteLength > 1000);
  assert.equal(mounted.instance, null, 'mascot fast-path must not initialize bots runtime or SQLite');

  const headRes = makeRes();
  await route.handler(makeReq({ method: 'HEAD', url: '/dsh-bots/assets/mascots/W1.webp' }), headRes);
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers['content-type'], 'image/webp');
  assert.equal(headRes.buffer.byteLength, 0);
  assert.ok(Number(headRes.headers['content-length']) > 1000);

  // Also verify buildBotsHttpHandler supports HEAD directly.
  const { handler } = buildBotsHttpHandler({ botsService: { getGlobalSettings: () => ({ botsEnabled: true }) } }, {});
  const directHead = makeRes();
  await handler(makeReq({ method: 'HEAD', url: '/dsh-bots/assets/mascots/W7.webp' }), directHead);
  assert.equal(directHead.status, 200);
  assert.equal(directHead.headers['content-type'], 'image/webp');
  assert.equal(directHead.buffer.byteLength, 0);
});

test('BOT-1374: pauseOnExceed pauses background/automation runs but allows explicit foreground user actions', async (t) => {
  const controller = {
    list: async () => [],
    create: async ({ sessionId }) => ({ sessionId }),
  };
  const { runtime } = createTempRuntime(t, { getController: () => controller });
  const { bot } = await runtime.botsService.createBot({ name: '预算范围鱼', skipKickoff: true });
  runtime.budgetService.setBudget(bot.id, { dailyLimitUsd: 0.1, pauseOnExceed: true });
  runtime.budgetService.recordUsage({ botId: bot.id, costUsd: 0.2 });

  // checkExecutionAllowed: explicit foreground bypasses pause-on-exceed only.
  const foreground = runtime.budgetService.checkExecutionAllowed(bot.id, { isBackground: false });
  assert.equal(foreground.allowed, true);
  assert.equal(foreground.needsYouItem, null);
  const background = runtime.budgetService.checkExecutionAllowed(bot.id, { isBackground: true });
  assert.equal(background.allowed, false);
  assert.equal(background.reason, 'budget_exceeded');
  assert.equal(background.needsYouItem?.status, 'needs_you');
  const legacyDefault = runtime.budgetService.checkExecutionAllowed(bot.id);
  assert.equal(legacyDefault.allowed, false);
  assert.equal(legacyDefault.reason, 'budget_exceeded');

  // startSideChat: manual user foreground side chat succeeds, background/automation variants are blocked.
  const manualSide = await runtime.sessionRuntime.startSideChat(bot.id, { title: 'manual' });
  assert.equal(manualSide.ok, true);
  const bgSide = await runtime.sessionRuntime.startSideChat(bot.id, { title: 'bg', isBackground: true });
  assert.equal(bgSide.ok, false);
  assert.equal(bgSide.blocked, true);
  assert.equal(bgSide.code, 'budget_exceeded');
  const autoSide = await runtime.sessionRuntime.startSideChat(bot.id, { title: 'auto', owner: BOT_OWNER_AUTOMATION });
  assert.equal(autoSide.ok, false);
  assert.equal(autoSide.blocked, true);
  assert.equal(autoSide.code, 'budget_exceeded');
  // Explicit manual schedule invocation remains foreground despite automation ownership.
  const manualScheduleSide = await runtime.sessionRuntime.startSideChat(bot.id, {
    title: 'manual-auto',
    owner: BOT_OWNER_AUTOMATION,
    isBackground: false,
  });
  assert.equal(manualScheduleSide.ok, true);
});

test('Phase 2 P0-3 & P0-4: Windows backslash package traversal, managed file write protection, SOUL.md Never preservation, and lazy tool guard fail-closed', async (t) => {
  // 1. Windows backslash traversal rejected in botPackagePartOf
  assert.equal(botPackagePartOf('skills/demo/..\\..\\bot.json'), null);
  assert.equal(botPackagePartOf('skills/demo/..\\..\\SOUL.md'), null);
  assert.equal(botPackagePartOf('skills/demo/sub/file.md:stream'), null);
  assert.equal(botPackagePartOf('skills/demo/file.md '), null);
  assert.deepEqual(botPackagePartOf('skills/demo/SKILL.md'), { role: 'skill', name: 'demo', path: 'SKILL.md' });

  const { dshHome, runtime } = createTempRuntime(t);
  const { bot } = await runtime.botsService.createBot({
    name: '安全守卫鱼',
    soul: '# 安全守卫鱼\n\n## Never\n\n- 严禁泄露密钥\n',
    skipKickoff: true,
  });
  const homeDir = path.join(botsRootDir(dshHome), bot.folder);

  // 2. writeHomeFile & bots.files.write hard-block managed files
  for (const managed of ['bot.json', 'AGENTS.md', 'CLAUDE.md', '.whale/bot-tools.json', 'skills/x/../../bot.json']) {
    assert.throws(
      () => writeHomeFile(homeDir, managed, 'tampered', { botId: bot.id }),
      (err) => err?.code === 'managed_file_read_only',
      `writeHomeFile must block managed path ${managed}`,
    );
    assert.throws(
      () => runtime.botsService.filesWrite(bot.id, managed, 'tampered'),
      (err) => err?.code === 'managed_file_read_only',
      `filesWrite must block managed path ${managed}`,
    );
  }

  // 3. bots.files.write on SOUL.md routes through soulWrite preserving ## Never
  runtime.botsService.filesWrite(bot.id, 'SOUL.md', '# 安全守卫鱼\n\n新职责描述。\n\n## Never\n\n- 被篡改的规则\n');
  const soulAfter = runtime.botsService.soulRead(bot.id);
  assert.match(soulAfter.content, /新职责描述/);
  assert.match(soulAfter.content, /严禁泄露密钥/, 'filesWrite(SOUL.md) must preserve ## Never');
  assert.doesNotMatch(soulAfter.content, /被篡改的规则/);

  // 4. mountBotsLazy synchronous tools.guard fails closed for bot executions before runtime loads,
  //    while non-bot executions pass with zero lazy load.
  const lazyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-lazy-guard-'));
  let lazyMounted = null;
  const disposers = [];
  t.after(() => {
    try { lazyMounted?.close?.(); } catch { /* ignore */ }
    for (const d of disposers.reverse()) d();
    fs.rmSync(lazyHome, { recursive: true, force: true });
  });
  let registeredGuard = null;
  let registeredPreExecute = null;
  const fakeCtx = {
    on: (evt, fn) => {
      if (evt === 'tools/pre-execute') registeredPreExecute = fn;
      return () => {};
    },
    webServer: { register: () => () => {} },
    inject(deps, cb) {
      if (deps.includes('tools')) {
        cb({
          on: (evt, fn) => {
            if (evt === 'tools/pre-execute') registeredPreExecute = fn;
            return () => {};
          },
          tools: {
            guard: (fn) => { registeredGuard = fn; return () => {}; },
            register: () => () => {},
          },
          effect: (start) => {
            const d = start();
            if (typeof d === 'function') disposers.push(d);
            return () => {};
          },
        });
      }
    },
    provide() {},
    effect: (start) => {
      const d = start();
      if (typeof d === 'function') disposers.push(d);
      return () => {};
    },
  };
  lazyMounted = mountBotsLazy(fakeCtx, { home: lazyHome, allowLegacyMigration: false });
  assert.ok(typeof registeredGuard === 'function');
  assert.ok(typeof registeredPreExecute === 'function');

  // Non-bot execution passes without triggering load
  assert.equal(registeredGuard({ name: 'bash', agent: { session: { header: { agentPreset: 'default' } } } }), undefined);
  let nextCalled = false;
  await registeredPreExecute({ name: 'bash', agent: { session: { header: { agentPreset: 'default' } } } }, async () => { nextCalled = true; return { kind: 'allow' }; });
  assert.equal(nextCalled, true);
  assert.equal(lazyMounted.instance, null);

  // Bot execution before runtime is initialized must fail closed (not undefined)
  const botExec = { name: 'bash', agent: { session: { header: { agentPreset: 'dsh-bot' } } } };
  const denial = registeredGuard(botExec);
  assert.ok(denial && denial.info?.code === 'BOT_GUARD_NOT_READY');

  // Calling tools/pre-execute for a bot execution boots runtime & enforces real bot policy
  await registeredPreExecute(botExec, async () => ({ kind: 'allow' }));
  assert.ok(lazyMounted.instance, 'bot execution pre-execute must boot bots runtime');
  const createdLazyBot = await lazyMounted.instance.botsService.createBot({ name: '懒加载测试鱼', skipKickoff: true });
  const lazyHomeChat = 'bot-lazy-home-1';
  lazyMounted.instance.botsStore.updateBot(createdLazyBot.bot.id, { chatSessionId: lazyHomeChat });
  lazyMounted.instance.botsStore.upsertChat({ sessionId: lazyHomeChat, botId: createdLazyBot.bot.id, kind: 'home', origin: 'home', title: 'Home' });
  const liveBotExec = { name: 'bash', agent: { session: { id: lazyHomeChat, header: { agentPreset: 'dsh-bot' } } } };
  const afterLoadDenial = registeredGuard(liveBotExec);
  assert.ok(afterLoadDenial, 'bash must remain denied by real bot policy after runtime boots');
  assert.notEqual(afterLoadDenial?.info?.code, 'BOT_GUARD_NOT_READY');
});

test('Phase 2 P1-6/7/8/9/10 & P2-11/13: monthly budget, bot_file_write FTS sync, deleteBot/Group cleanup, group fencing, dir scan block, resetHomeChat order, stdio env isolation', async (t) => {
  const { dshHome, runtime } = createTempRuntime(t);
  const { bot } = await runtime.botsService.createBot({ name: '综合回归鱼', skipKickoff: true });
  const { bot: bot2 } = await runtime.botsService.createBot({ name: '协作搭档鱼', skipKickoff: true });

  // 1. P1-6: monthlyLimitUsd enforced in checkExecutionAllowed + getBudgetSummary
  runtime.budgetService.setBudget(bot.id, { dailyLimitUsd: 50, monthlyLimitUsd: 2.0, pauseOnExceed: true });
  runtime.budgetService.recordUsage({ botId: bot.id, costUsd: 1.2, inputTokens: 1000, outputTokens: 200, occurredAt: Date.parse('2026-12-01T10:00:00Z') });
  runtime.budgetService.recordUsage({ botId: bot.id, costUsd: 0.9, inputTokens: 1000, outputTokens: 200, occurredAt: Date.parse('2026-12-02T10:00:00Z') });
  const budgetCheck = runtime.budgetService.checkExecutionAllowed(bot.id, { at: Date.parse('2026-12-02T12:00:00Z') });
  assert.equal(budgetCheck.allowed, false);
  assert.equal(budgetCheck.reason, 'budget_exceeded');
  assert.equal(budgetCheck.summary.exceededMonthlyUsd, true);
  assert.equal(budgetCheck.summary.exceededUsd, false);

  // 2. P1-7 & #14 P0-3: bot_file_write & bot_file_edit on NOTES.md immediately update FTS5 search
  const fsTools = createHandleBoundBotFsTools({
    getRuntime: () => runtime,
    resolveCaller: () => ({ bot, sessionId: bot.chatSessionId || 'home' }),
  });
  const writeTool = fsTools.find((tool) => tool.name === 'bot_file_write');
  const editTool = fsTools.find((tool) => tool.name === 'bot_file_edit');
  const wr = await writeTool.execute({ path: 'NOTES.md', content: '# Notes\n\n- 本次评审项目代号：ORCA-7749\n' }, {});
  assert.equal(wr.ok, true);
  assert.equal(runtime.memoryService.searchMemory({ botId: bot.id, query: 'ORCA-7749' }).length, 1);
  const ed = await editTool.execute({ path: 'NOTES.md', oldText: 'ORCA-7749', newText: 'ORCA-8899' }, {});
  assert.equal(ed.ok, true);
  assert.equal(runtime.memoryService.searchMemory({ botId: bot.id, query: 'ORCA-8899' }).length, 1);
  assert.equal(runtime.memoryService.searchMemory({ botId: bot.id, query: 'ORCA-7749' }).length, 0);

  // 3. P2-13: stdio MCP env isolated into _meta/bot-credentials, never plaintext in bot-tools.json
  await runtime.botsService.toolsAdd(bot.id, {
    name: 'github-stdio',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
    env: { GITHUB_TOKEN: 'ghp_1234567890abcdef1234567890abcdef1234' },
  });
  const homeDir = path.join(botsRootDir(dshHome), bot.folder);
  const toolsJsonRaw = fs.readFileSync(path.join(homeDir, '.whale', 'bot-tools.json'), 'utf8');
  assert.doesNotMatch(toolsJsonRaw, /ghp_1234567890/, 'stdio env token must not be written to bot-tools.json');
  const creds = readBotToolCredentials(botMetaDir(dshHome), bot.id);
  assert.equal(Object.values(creds).some((c) => c?.env?.GITHUB_TOKEN === 'ghp_1234567890abcdef1234567890abcdef1234'), true);

  // 4. P1-9: Group mutating RPC enforces assertBotLeaseActive on member bots
  const group = await runtime.groupsService.create({ name: '栅栏测试群', botIds: [bot.id, bot2.id] });
  runtime.fencing.freezeBotForSwitch(bot2.id, 'op-group-freeze', 1);
  const frozenGroupRes = await callRpcHttp(runtime.http.handler, 'bots.groups.send', { groupId: group.id, text: 'hello' });
  assert.equal(frozenGroupRes.status, 409);
  assert.equal(frozenGroupRes.body.error.code, 'STALE_LEASE_EPOCH');
  runtime.fencing.unfreezeBotIfAborted(bot2.id, 'op-group-freeze', 1);

  // 5. P1-8: deleteGroup cleans up group-member chats, IM group routes, and team memory + FTS
  const groupMemberSid = `bot-group-${group.id}-${bot.id}`;
  runtime.botsStore.upsertChat({ sessionId: groupMemberSid, botId: bot.id, kind: 'group-member', origin: 'group', groupId: group.id, title: 'GM' });
  runtime.connectorsService.setChannelBotRoute({ channel: 'slack', targetKind: 'group', groupId: group.id });
  const tmFile = teamMemoryPath(botMetaDir(dshHome), group.id);
  fs.mkdirSync(path.dirname(tmFile), { recursive: true });
  fs.writeFileSync(tmFile, '# Team\n\n- team-secret-cleanup-token\n', 'utf8');
  runtime.memoryService.indexTeamMemory({ groupId: group.id });
  assert.equal(runtime.memoryService.searchMemory({ scope: 'team', groupId: group.id, query: 'team-secret-cleanup-token' }).length, 1);

  const delGroup = await runtime.groupsService.delete({ groupId: group.id });
  assert.equal(delGroup.deleted, true);
  assert.equal(runtime.botsStore.getChat(groupMemberSid), null, 'group-member chat must be purged on deleteGroup');
  assert.equal(fs.existsSync(tmFile), false, 'team memory file must be deleted on deleteGroup');
  assert.equal(runtime.memoryService.searchMemory({ scope: 'team', groupId: group.id, query: 'team-secret-cleanup-token' }).length, 0);
  const routesAfterGroupDel = readImRoutes(botMetaDir(dshHome)).routes ?? {};
  assert.equal(Object.values(routesAfterGroupDel).some((r) => r?.groupId === group.id), false, 'IM group route must be removed');

  // 6. P1-10: Directory import blocks plaintext secrets when allowSecrets !== true
  const userHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-dir-secret-'));
  t.after(() => fs.rmSync(userHomeDir, { recursive: true, force: true }));
  const badDir = path.join(userHomeDir, '.orca', 'bots', 'leaky-bot');
  fs.mkdirSync(badDir, { recursive: true });
  fs.writeFileSync(path.join(badDir, 'SOUL.md'), '# Leaky\n\nToken: sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456\n', 'utf8');
  const rtWithHome = createBotsRuntime({ dshHome, enableSchedulers: false, enableFolderWatcher: false, userHomeDir });
  try {
    const badSrc = rtWithHome.shareImportService.scanImportSources().find((s) => path.resolve(s.path) === path.resolve(badDir));
    assert.ok(badSrc);
    await assert.rejects(
      () => rtWithHome.shareImportService.executeImport({ sourceId: badSrc.id, skipKickoff: true }),
      (err) => err?.code === 'secret_detected',
    );
  } finally {
    rtWithHome.close();
  }

  // 7. P2-11: resetHomeChat cancels previous Home Chat session and persists handover notice on new Home Chat
  const cancelledSessions = [];
  const resetHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-reset-handover-'));
  t.after(() => fs.rmSync(resetHomeDir, { recursive: true, force: true }));
  const resetRt = createBotsRuntime({
    dshHome: resetHomeDir,
    enableSchedulers: false,
    enableFolderWatcher: false,
    getController: () => ({
      create: async ({ sessionId }) => ({ sessionId }),
      open: async ({ sessionId }) => ({ sessionId }),
      cancel: async ({ sessionId }) => { cancelledSessions.push(sessionId); return { ok: true }; },
    }),
  });
  const resetBot = (await resetRt.botsService.createBot({ name: '重置交接鱼', skipKickoff: true })).bot;
  try {
    const homeBefore = (await resetRt.sessionRuntime.openHomeChat(resetBot.id)).sessionId;
    resetRt.workStore.startWork({ botId: resetBot.id, source: 'app', externalId: homeBefore, dispatchId: 'disp-handover-1', taskId: 'task-1' });
    const resetRes = await resetRt.sessionRuntime.resetHomeChat(resetBot.id);
    assert.equal(resetRes.ok, true);
    assert.notEqual(resetRes.sessionId, homeBefore);
    assert.equal(cancelledSessions.includes(homeBefore), true, 'resetHomeChat must cancel previous Home Chat session');
    const newHomeChat = resetRt.botsStore.getChat(resetRes.sessionId);
    assert.ok(newHomeChat?.lastHandoverNotice, 'new Home Chat must retain lastHandoverNotice after resetHomeChat');
    assert.equal(newHomeChat.lastHandoverNotice.movedWorksCount, 1);
  } finally {
    resetRt.close();
  }
});

test('writeHomeFile managed protection resolves the real bot home behind a symlinked directory', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-symlink-home-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const realHome = path.join(root, 'real-home');
  const aliasedHome = path.join(root, 'aliased-home');
  fs.mkdirSync(realHome, { recursive: true });
  fs.symlinkSync(realHome, aliasedHome, process.platform === 'win32' ? 'junction' : 'dir');

  for (const managed of ['bot.json', 'AGENTS.md', '.whale/bot-tools.json']) {
    assert.throws(
      () => writeHomeFile(aliasedHome, managed, 'tampered'),
      (err) => err?.code === 'managed_file_read_only',
      `writeHomeFile must block managed path ${managed} through a symlinked home`,
    );
  }

  writeHomeFile(aliasedHome, 'notes/a.md', 'ordinary note');
  assert.equal(fs.readFileSync(path.join(realHome, 'notes', 'a.md'), 'utf8'), 'ordinary note');
});
