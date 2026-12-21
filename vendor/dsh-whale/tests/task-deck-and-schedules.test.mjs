import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import { RPC_METHODS } from '../src/shared/bot-rpc-methods.js';
import { createBotsRuntime } from '../lib/bots/runtime.js';
import { buildBotToolDefinitions } from '../lib/bots/bot-tools-registry.js';
import { buildRpcDispatchTable } from '../lib/bots/rpc-router.js';
import {
  createSchedulesBridge,
  isMigratedToDshSchedule,
  migrateLegacyBotAutomationsToSchedule,
  resolveScheduleService,
} from '../lib/bots/schedules-bridge.js';
import { formatScheduleCadenceLabel } from '../lib/bots/schedules-timing.js';
import {
  formatLocalizedSafetyPolicy,
  formatLocalizedStandingCadence,
  formatLocalizedStandingSummary,
  formatLocalizedStandingTitle,
} from '../src/shared/standing-labels.js';

/**
 * Faithful in-memory Harness Cordis `ctx` + `@deepseek-ai/dsh-schedule` mock
 * implementing metadata filtering, optimistic `expectedUpdatedAt`, delivery history,
 * and `schedule/before-deliver` waterfall semantics.
 */
function createMockHarnessCtx({ nowFn = () => Date.now(), sessionController = null } = {}) {
  /** @type {Map<string, Set<Function>>} */
  const listeners = new Map();
  /** @type {Map<string, any>} */
  const tasks = new Map();
  /** @type {Map<string, any[]>} */
  const historyById = new Map();
  /** @type {Set<string>} */
  const executing = new Set();
  /** @type {Map<string, any>} */
  const agents = new Map();
  /** @type {Array<{ taskId: string, sessionId: string, prompt: string, kind: string }>} */
  const delivered = [];
  let revCounter = 1;

  function emit(event, ...args) {
    for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
  }

  async function waterfall(event, ...args) {
    const fallback = args.pop();
    const stack = [...(listeners.get(event) ?? [])];
    const dispatch = async (idx) => {
      if (idx >= stack.length) return fallback();
      return stack[idx](...args, () => dispatch(idx + 1));
    };
    return dispatch(0);
  }

  function matchesMetadata(meta, filter) {
    if (!meta || typeof meta !== 'object') return false;
    return Object.entries(filter).every(([k, v]) => Object.hasOwn(meta, k) && isDeepStrictEqual(meta[k], v));
  }

  function buildRecord(id, req, now) {
    const { timing } = req;
    const base = { id, title: req.title.trim(), prompt: req.prompt.trim() };
    if (timing.kind === 'every') {
      return { ...base, kind: 'every', everySeconds: timing.every_seconds, scheduledAt: new Date(now + timing.every_seconds * 1000).toISOString() };
    }
    if (timing.kind === 'after') {
      return { ...base, kind: 'after', afterSeconds: timing.after_seconds, scheduledAt: new Date(now + timing.after_seconds * 1000).toISOString() };
    }
    if (timing.kind === 'at') {
      const iso = typeof timing.at === 'string' ? timing.at : new Date(now + 60_000).toISOString();
      if (Date.parse(iso) <= now) throw Object.assign(new Error('not future'), { code: 'not_future' });
      return { ...base, kind: 'at', scheduledAt: iso };
    }
    if (timing.kind === 'daily') {
      return { ...base, kind: 'daily', time: timing.daily.time, timeZone: timing.daily.time_zone, scheduledAt: new Date(now + 3_600_000).toISOString() };
    }
    if (timing.kind === 'weekly') {
      return { ...base, kind: 'weekly', time: timing.weekly.time, timeZone: timing.weekly.time_zone, weekdays: [...timing.weekly.weekdays], scheduledAt: new Date(now + 3_600_000).toISOString() };
    }
    if (timing.kind === 'cron') {
      return { ...base, kind: 'cron', expression: timing.cron.expression, timeZone: timing.cron.time_zone, scheduledAt: new Date(now + 3_600_000).toISOString() };
    }
    if (timing.kind === 'rrule') {
      return { ...base, kind: 'rrule', rrule: timing.rrule, scheduledAt: new Date(now + 3_600_000).toISOString() };
    }
    throw Object.assign(new Error(`invalid timing ${timing?.kind}`), { code: 'invalid_rule' });
  }

  function toEntry(task) {
    return {
      ...task.record,
      target: structuredClone(task.target),
      involvedSessionIds: [...task.involvedSessionIds],
      status: task.status,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      ...(executing.has(task.record.id) ? { executionActive: true } : {}),
      ...(task.lastDelivery ? { lastDelivery: { ...task.lastDelivery } } : {}),
      ...(task.metadata !== undefined ? { metadata: structuredClone(task.metadata) } : {}),
    };
  }

  async function deliverTask(id, kind = 'timed', occurrenceAt = new Date(nowFn()).toISOString()) {
    const task = tasks.get(id);
    if (!task) return { id, code: 'schedule_not_found' };
    const snapshot = structuredClone(task);
    const decision = await waterfall(
      'schedule/before-deliver',
      snapshot,
      { kind, occurrenceAt },
      async () => ({ action: 'allow' }),
    );
    if (decision.action === 'skip') {
      return { skipped: true, reason: decision.reason ?? null, task: toEntry(task) };
    }
    const targetSessionId = decision.targetSessionIdOverride
      ?? (task.target.kind === 'new' ? `orphan-${crypto.randomUUID().slice(0, 8)}` : task.target.sessionId);
    const effectivePrompt = decision.promptOverride ?? task.record.prompt;
    const deliveredAt = new Date(nowFn()).toISOString();
    const receipt = {
      scheduledAt: occurrenceAt,
      deliveredAt,
      messageId: `msg-${crypto.randomUUID().slice(0, 8)}`,
      targetSessionId,
    };
    task.lastDelivery = receipt;
    task.updatedAt = new Date(nowFn() + revCounter++).toISOString();
    const list = historyById.get(id) ?? [];
    list.unshift({ ...receipt, prompt: effectivePrompt });
    historyById.set(id, list);
    delivered.push({ taskId: id, sessionId: targetSessionId, prompt: effectivePrompt, kind });
    emit('schedule/changed');
    return { skipped: false, decision, receipt, task: toEntry(task) };
  }

  const schedule = {
    async create(req) {
      const now = nowFn();
      const id = `schedule-${crypto.randomUUID().slice(0, 10)}`;
      const record = buildRecord(id, req, now);
      const createdAt = new Date(now + revCounter++).toISOString();
      const target = req.target ?? { kind: 'new_once', sessionId: `session-${crypto.randomUUID().slice(0, 8)}`, create: {} };
      const task = {
        record,
        target: structuredClone(target),
        involvedSessionIds: target.kind === 'session' ? [target.sessionId] : [],
        status: 'active',
        createdAt,
        updatedAt: createdAt,
        ...(req.metadata !== undefined ? { metadata: structuredClone(req.metadata) } : {}),
      };
      tasks.set(id, task);
      historyById.set(id, []);
      emit('schedule/changed');
      return toEntry(task);
    },
    async list(req = {}) {
      const limit = req.limit ?? 100;
      const offset = req.offset ?? 0;
      const all = [...tasks.values()]
        .map(toEntry)
        .filter((e) => (req.active === undefined || (e.status === 'active') === req.active)
          && (req.metadata === undefined || matchesMetadata(e.metadata, req.metadata)));
      const items = all.slice(offset, offset + limit);
      return { items, shown: items.length, total: all.length, limit, offset };
    },
    async catalog() {
      return [...tasks.values()].map(toEntry);
    },
    async view({ id }) {
      const task = tasks.get(id);
      return task ? toEntry(task) : { id, code: 'schedule_not_found' };
    },
    async history({ id, limit = 10, before }) {
      if (!tasks.has(id)) return { id, code: 'schedule_not_found' };
      const all = historyById.get(id) ?? [];
      let start = 0;
      if (before) {
        const idx = all.findIndex((r) => r.messageId === before);
        if (idx === -1) return { id, code: 'delivery_cursor_not_found' };
        start = idx + 1;
      }
      const records = all.slice(start, start + limit);
      return {
        id,
        records,
        earlierRecordsUnavailable: false,
        earlierRecordsPruned: false,
        retention: { days: 30, records: 200 },
        ...(start + limit < all.length ? { nextBefore: records[records.length - 1]?.messageId } : {}),
      };
    },
    async edit(req) {
      const task = tasks.get(req.id);
      if (!task) return { id: req.id, code: 'schedule_not_found' };
      if (req.expectedUpdatedAt !== undefined && req.expectedUpdatedAt !== (task.updatedAt ?? null)) {
        return { id: req.id, code: 'schedule_conflict' };
      }
      if (req.action === 'delete') {
        tasks.delete(req.id);
        historyById.delete(req.id);
        emit('schedule/changed');
        return { id: req.id, deleted: true };
      }
      const patch = req.patch ?? {};
      if (patch.title !== undefined) task.record = { ...task.record, title: patch.title.trim() };
      if (patch.prompt !== undefined) task.record = { ...task.record, prompt: patch.prompt.trim() };
      if (patch.active === false) task.status = 'paused';
      if (patch.active === true) task.status = 'active';
      if (patch.metadata !== undefined) {
        if (patch.metadata === null) delete task.metadata;
        else task.metadata = structuredClone(patch.metadata);
      }
      task.updatedAt = new Date(nowFn() + revCounter++).toISOString();
      emit('schedule/changed');
      return toEntry(task);
    },
    async run({ id }) {
      if (!tasks.has(id)) return { id, code: 'schedule_not_found' };
      if (executing.has(id)) return { id, code: 'schedule_execution_pending' };
      const outcome = await deliverTask(id, 'manual');
      if (outcome.skipped) return { id, code: 'schedule_execution_pending' };
      return outcome.task;
    },
    _deliverDue: (id, occurrenceAt) => deliverTask(id, 'timed', occurrenceAt),
    _setExecuting: (id, active) => {
      if (active) executing.add(id);
      else executing.delete(id);
    },
    _seedHistory: (id, records) => {
      historyById.set(id, [...records]);
    },
    _delivered: delivered,
  };

  const services = new Map([
    ['schedule', schedule],
    ...(sessionController ? [['sessionController', sessionController]] : []),
  ]);

  return {
    schedule,
    agents,
    get: (name) => services.get(name),
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    },
    emit,
    waterfall,
  };
}

function createMockSessionController() {
  /** @type {Array<{ sessionId: string, cwd?: string, presentation?: any }>} */
  const sessions = [];
  return {
    sessions,
    async list() {
      return sessions.map((s) => ({ sessionId: s.sessionId, cwd: s.cwd }));
    },
    async create(spec) {
      sessions.push({ sessionId: spec.sessionId, cwd: spec.cwd, presentation: spec.presentation });
      return { sessionId: spec.sessionId };
    },
    async setPresentation() {
      return { ok: true };
    },
    async prompt() {
      return { accepted: true };
    },
  };
}

function removeTempDirSync(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function createRuntimeFixture(t, { nowFn = () => Date.now(), withController = true, runLookAroundSweep = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-taskdeck-'));
  let runtime = null;
  t.after(() => {
    try {
      runtime?.close?.();
    } finally {
      removeTempDirSync(root);
    }
  });
  const controller = withController ? createMockSessionController() : null;
  const ctx = createMockHarnessCtx({ nowFn, sessionController: controller });
  runtime = createBotsRuntime({
    ctx,
    dshHome: path.join(root, 'home'),
    allowLegacyMigration: false,
    enableSchedulers: false,
    enableFolderWatcher: false,
    autoRecovery: false,
    _skipImActionBinding: true,
    installAgentPermissionSync: false,
    ...(controller ? { getController: () => controller } : {}),
    ...(runLookAroundSweep ? { runLookAroundSweep } : {}),
  });
  return { root, ctx, controller, runtime, rpc: buildRpcDispatchTable(runtime) };
}

function initGitRepo(repoPath) {
  fs.mkdirSync(repoPath, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repoPath, encoding: 'utf8', stdio: 'pipe' }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'TaskDeck Test');
  git('config', 'user.email', 'taskdeck@example.com');
  git('config', 'core.autocrlf', 'false');
  git('config', 'core.eol', 'lf');
  fs.writeFileSync(path.join(repoPath, 'README.md'), '# Wisle\nline-1\n');
  git('add', 'README.md');
  git('commit', '-m', 'initial commit');
  const excludeFile = path.join(repoPath, '.git', 'info', 'exclude');
  fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
  fs.appendFileSync(excludeFile, '\n/.agents/worktrees/\n/.agent-worktrees/\n');
  return { git, baseOid: git('rev-parse', 'HEAD') };
}

function createHarnessStyleSubagentWorktree(repoPath, slug, branchName) {
  const worktreePath = path.join(repoPath, '.agents', 'worktrees', slug);
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  execFileSync('git', ['worktree', 'add', '-b', branchName, '--', worktreePath, 'HEAD'], {
    cwd: repoPath,
    encoding: 'utf8',
    stdio: 'pipe',
  });
  return worktreePath;
}

test('schedules-bridge scopes tasks strictly by metadata.botId without leaking cross-bot or personal schedules', async (t) => {
  const { ctx, runtime } = createRuntimeFixture(t);
  const botA = (await runtime.botsService.createBot({ name: 'Alpha' })).bot;
  const botB = (await runtime.botsService.createBot({ name: 'Beta' })).bot;

  const aSched = await runtime.schedulesBridge.createForBot(botA.id, {
    title: 'Alpha hourly check',
    prompt: 'Check Alpha PRs',
    everySeconds: 3600,
    workspaceId: 'ws-alpha',
  });
  const bSched = await runtime.schedulesBridge.createForBot(botB.id, {
    title: 'Beta daily digest',
    prompt: 'Summarize Beta backlog',
    daily: { time: '09:00', time_zone: 'UTC' },
  });
  const personal = await ctx.schedule.create({
    title: 'Personal water reminder',
    prompt: 'Drink water',
    timing: { kind: 'every', every_seconds: 1800 },
    target: { kind: 'session', sessionId: 'personal-home' },
  });

  assert.equal(aSched.metadata.botId, botA.id);
  assert.equal(aSched.metadata.kind, 'bot-automation');
  assert.equal(aSched.metadata.workspaceId, 'ws-alpha');

  const listA = await runtime.schedulesBridge.listForBot(botA.id);
  const listB = await runtime.schedulesBridge.listForBot(botB.id);
  assert.deepEqual(listA.map((s) => s.id), [aSched.id]);
  assert.deepEqual(listB.map((s) => s.id), [bSched.id]);

  // Cross-bot & personal views/mutations are strictly isolated.
  assert.equal(await runtime.schedulesBridge.getForBot(botA.id, bSched.id), null);
  assert.equal(await runtime.schedulesBridge.getForBot(botA.id, personal.id), null);
  await assert.rejects(() => runtime.schedulesBridge.historyForBot(botA.id, bSched.id), { code: 'not_found' });
  await assert.rejects(() => runtime.schedulesBridge.toggleForBot(botA.id, personal.id, false), { code: 'not_found' });
  await assert.rejects(() => runtime.schedulesBridge.deleteForBot(botA.id, bSched.id), { code: 'not_found' });

  // Optimistic CAS conflict detection & metadata botId preservation.
  await assert.rejects(
    () => runtime.schedulesBridge.editForBot(botA.id, aSched.id, { title: 'Stale write' }, '1999-01-01T00:00:00.000Z'),
    { code: 'schedule_conflict' },
  );
  const edited = await runtime.schedulesBridge.editForBot(botA.id, aSched.id, {
    title: 'Alpha renamed',
    metadata: { botId: botB.id, customTag: 'kept' },
  }, aSched.updatedAt);
  assert.equal(edited.title, 'Alpha renamed');
  assert.equal(edited.metadata.botId, botA.id);
  assert.equal(edited.metadata.customTag, 'kept');
});

test('schedule/before-deliver enforces pause, lease fence, budget/off-peak, home/new bot_chats routing, and personal passthrough', async (t) => {
  const { ctx, runtime } = createRuntimeFixture(t);
  const bot = (await runtime.botsService.createBot({ name: 'Sentinel' })).bot;
  const opened = await runtime.sessionRuntime.openHomeChat(bot.id);
  assert.equal(opened.ok, true);
  const homeSessionId = opened.sessionId;

  const homeTask = await runtime.schedulesBridge.createForBot(bot.id, {
    title: 'Home pulse',
    prompt: 'Check status',
    everySeconds: 300,
  });
  const newChatTask = await runtime.schedulesBridge.createForBot(bot.id, {
    title: 'Fresh thread audit',
    prompt: 'Audit repo in fresh chat',
    everySeconds: 300,
    runsIn: 'new',
  });
  const personalTask = await ctx.schedule.create({
    title: 'Personal alarm',
    prompt: 'Stretch',
    timing: { kind: 'every', every_seconds: 300 },
    target: { kind: 'session', sessionId: 'user-personal-session' },
  });

  // 1. Personal schedule passes through untouched.
  const personalOutcome = await ctx.schedule._deliverDue(personalTask.id);
  assert.equal(personalOutcome.skipped, false);
  assert.equal(personalOutcome.receipt.targetSessionId, 'user-personal-session');

  // 2. Active bot home schedule routes cleanly to bot home session via targetSessionIdOverride.
  const homeOutcome = await ctx.schedule._deliverDue(homeTask.id);
  assert.equal(homeOutcome.skipped, false);
  assert.equal(homeOutcome.decision.targetSessionIdOverride, homeSessionId);
  assert.equal(homeOutcome.receipt.targetSessionId, homeSessionId);

  // 3. `target.kind === 'new'` creates a tracked `bot_chats` entry (zero orphan sessions!).
  const newOutcome = await ctx.schedule._deliverDue(newChatTask.id);
  assert.equal(newOutcome.skipped, false);
  const createdSid = newOutcome.decision.targetSessionIdOverride;
  assert.ok(createdSid && !createdSid.startsWith('orphan-'));
  const chatRow = runtime.botsStore.getChat(createdSid);
  assert.ok(chatRow, 'new-chat schedule delivery must register a bot_chats row');
  assert.equal(chatRow.botId, bot.id);
  assert.equal(chatRow.kind, 'automation');

  // 4. Paused bot skips with reason `bot_paused`.
  runtime.botsStore.updateBot(bot.id, { paused: true });
  const pausedOutcome = await ctx.schedule._deliverDue(homeTask.id);
  assert.equal(pausedOutcome.skipped, true);
  assert.equal(pausedOutcome.reason, 'bot_paused');
  runtime.botsStore.updateBot(bot.id, { paused: false });

  // 5. Resident placement fencing lease blocks frozen bot.
  runtime.fencing.freezeBotForSwitch(bot.id, 'op-switch-1', 1);
  const frozenOutcome = await ctx.schedule._deliverDue(homeTask.id);
  assert.equal(frozenOutcome.skipped, true);
  assert.equal(frozenOutcome.reason, 'bot_frozen');
  runtime.fencing.unfreezeBotIfAborted(bot.id, 'op-switch-1', 1);

  // 6. Budget off-peak gate skips timed background runs during Beijing peak (Wed 10:00 UTC+8 = 02:00 UTC),
  //    while allowing manual runs.
  const wedPeakIso = '2026-09-16T02:00:00.000Z';
  runtime.budgetService.setBudget(bot.id, { offPeakOnly: true, dailyLimitUsd: 10, pauseOnExceed: true });
  const peakSkip = await ctx.schedule._deliverDue(homeTask.id, wedPeakIso);
  assert.equal(peakSkip.skipped, true);
  assert.equal(peakSkip.reason, 'off_peak_only');
  const manualDuringPeak = await ctx.schedule.run({ id: homeTask.id });
  assert.equal(manualDuringPeak.id, homeTask.id);
  assert.ok(!('code' in manualDuringPeak));

  // 7. Daily USD budget exhausted skips timed delivery with `budget_exceeded`.
  runtime.budgetService.setBudget(bot.id, { offPeakOnly: false, dailyLimitUsd: 1, pauseOnExceed: true });
  runtime.budgetService.recordUsage({
    botId: bot.id,
    occurredAt: Date.parse('2026-09-16T14:00:00.000Z'),
    costUsd: 2.5,
    inputTokens: 500,
    outputTokens: 500,
  });
  const budgetSkip = await ctx.schedule._deliverDue(homeTask.id, '2026-09-16T15:00:00.000Z');
  assert.equal(budgetSkip.skipped, true);
  assert.equal(budgetSkip.reason, 'budget_exceeded');
});

test('migrateLegacyBotAutomationsToSchedule is idempotent and automations-service skips migrated rows while keeping webhook/folder intact', async (t) => {
  const fixedNow = Date.parse('2026-09-16T00:00:00.000Z');
  const { ctx, runtime } = createRuntimeFixture(t, { nowFn: () => fixedNow });
  const bot = (await runtime.botsService.createBot({ name: 'Migrator' })).bot;
  await runtime.sessionRuntime.openHomeChat(bot.id);

  // Seed legacy time-based + event-driven automations in `bot_automations`.
  const cronAuto = runtime.automationsService.create({
    botId: bot.id,
    name: 'Weekday standup',
    prompt: 'Post standup digest',
    schedule: '0 9 * * 1-5',
    timezone: 'Asia/Shanghai',
  }, fixedNow);
  const rrulePausedAuto = runtime.automationsService.create({
    botId: bot.id,
    name: 'Paused RRULE report',
    prompt: 'Draft weekly summary',
    schedule: 'FREQ=DAILY;BYHOUR=10;BYMINUTE=0',
    timezone: 'UTC',
    enabled: false,
  }, fixedNow);
  const intervalAuto = runtime.automationsService.create({
    botId: bot.id,
    name: 'Queue poller',
    prompt: 'Check build queue',
    intervalMinutes: 15,
  }, fixedNow);
  const futureOnceAuto = runtime.automationsService.create({
    botId: bot.id,
    name: 'Release reminder',
    prompt: 'Tag v2.0',
    once: { by: fixedNow + 3_600_000 },
  }, fixedNow);
  const expiredOnceAuto = runtime.automationsService.create({
    botId: bot.id,
    name: 'Past reminder',
    prompt: 'Already expired',
    once: { by: fixedNow - 60_000 },
    enabled: false,
  }, fixedNow);
  const webhookAuto = runtime.automationsService.create({
    botId: bot.id,
    name: 'CI webhook handler',
    prompt: 'Inspect CI failure payload',
    triggers: [{ kind: 'webhook', webhookId: 'wh-ci' }],
  }, fixedNow);
  const folderAuto = runtime.automationsService.create({
    botId: bot.id,
    name: 'Inbox folder watcher',
    prompt: 'Triage new drop files',
    triggers: [{ kind: 'folder', path: path.join(os.tmpdir(), 'drop-dir') }],
  }, fixedNow);

  // First migration pass migrates the 4 active/paused time-based rows.
  const first = await migrateLegacyBotAutomationsToSchedule(runtime, { now: fixedNow });
  assert.equal(first.ok, true);
  assert.equal(first.migrated, 4);
  assert.equal(first.alreadyMigrated, 0);
  assert.equal(first.skippedRows, 3); // expiredOnce + webhook + folder

  const migratedList = await runtime.schedulesBridge.listForBot(bot.id);
  assert.equal(migratedList.length, 4);
  const byLegacy = new Map(migratedList.map((s) => [s.metadata.legacyAutomationId, s]));
  assert.equal(byLegacy.get(cronAuto.id)?.kind, 'cron');
  assert.equal(byLegacy.get(cronAuto.id)?.status, 'active');
  assert.equal(byLegacy.get(rrulePausedAuto.id)?.kind, 'rrule');
  assert.equal(byLegacy.get(rrulePausedAuto.id)?.status, 'paused');
  assert.equal(byLegacy.get(intervalAuto.id)?.kind, 'every');
  assert.equal(byLegacy.get(intervalAuto.id)?.everySeconds, 900);
  assert.equal(byLegacy.get(futureOnceAuto.id)?.kind, 'at');
  assert.equal(byLegacy.has(expiredOnceAuto.id), false);
  assert.equal(byLegacy.has(webhookAuto.id), false);
  assert.equal(byLegacy.has(folderAuto.id), false);

  assert.equal(isMigratedToDshSchedule(runtime.workStore.getAutomation(cronAuto.id)), true);
  assert.equal(isMigratedToDshSchedule(runtime.workStore.getAutomation(webhookAuto.id)), false);
  assert.equal(isMigratedToDshSchedule(runtime.workStore.getAutomation(folderAuto.id)), false);

  // Second migration pass is completely idempotent (0 duplicates!).
  const second = await migrateLegacyBotAutomationsToSchedule(runtime, { now: fixedNow });
  assert.equal(second.ok, true);
  assert.equal(second.migrated, 0);
  assert.equal(second.alreadyMigrated, 4);
  assert.equal((await runtime.schedulesBridge.listForBot(bot.id)).length, 4);

  // automationsService.tick() skips migrated rows so they NEVER double-fire!
  const dueAt = fixedNow + 2 * 3_600_000;
  const tickRes = await runtime.automationsService.tick(dueAt);
  assert.deepEqual(tickRes.triggered, []);

  // Thin webhook & folder-watch adapters remain completely intact!
  const originalRunTurn = runtime.sessionRuntime.runSingleTurn;
  const ranPrompts = [];
  runtime.sessionRuntime.runSingleTurn = async (_sid, prompt) => {
    ranPrompts.push(prompt);
    return { ok: true, reply: 'handled' };
  };
  try {
    const whRes = await runtime.automationsService.triggerWebhook({
      botId: bot.id,
      webhookId: 'wh-ci',
      payload: { status: 'failed' },
      now: fixedNow + 1000,
    });
    assert.equal(whRes.matched, 1);
    const folderRes = await runtime.automationsService.handleFolderEvent({
      automationId: folderAuto.id,
      botId: bot.id,
      watchPath: '/tmp/drop-dir',
      changedPaths: ['spec.md'],
      eventTypes: ['rename'],
      detectedAt: fixedNow + 2000,
    });
    assert.equal(folderRes.ok, true);
    assert.equal(ranPrompts.length, 2);
  } finally {
    runtime.sessionRuntime.runSingleTurn = originalRunTurn;
  }
  assert.equal(ctx.schedule._delivered.length, 0);
});

test('task-deck-service unifies schedule + look-around + webhook/folder cards, detail history, and mutations via bots.taskDeck.* RPCs', async (t) => {
  const { ctx, runtime, rpc } = createRuntimeFixture(t, {
    runLookAroundSweep: async () => ({ ok: true, summary: 'Found 2 review items' }),
  });
  const bot = (await runtime.botsService.createBot({ name: 'DeckMate' })).bot;
  await runtime.sessionRuntime.openHomeChat(bot.id);

  // Arm Look Around and record a real sweep run.
  runtime.lookAroundService.markFirstOwnerChat(bot.id);
  const sweepRes = await runtime.lookAroundService.lookNow(bot.id);
  assert.equal(sweepRes.ok, true);

  // Create a scheduled task and an event-driven webhook + folder-watch via Task Deck RPCs.
  const createdSched = await rpc[RPC_METHODS.TASK_DECK_STANDING_CREATE]({
    botId: bot.id,
    title: 'Morning triage',
    prompt: 'Review overnight alerts and summarize blockers for the team.',
    cron: { expression: '0 9 * * 1-5', time_zone: 'UTC' },
  });
  assert.equal(createdSched.ok, true);
  assert.equal(createdSched.card.kind, 'schedule');
  assert.equal(createdSched.card.cadenceLabel, 'Weekdays at 09:00 (UTC)');

  // Seed 12 deliveries so detail history proves limit=10 capping.
  const schedRawId = createdSched.card.sourceId;
  ctx.schedule._seedHistory(
    schedRawId,
    Array.from({ length: 12 }, (_, idx) => ({
      scheduledAt: new Date(Date.UTC(2026, 8, 16, 9, idx)).toISOString(),
      deliveredAt: new Date(Date.UTC(2026, 8, 16, 9, idx, 2)).toISOString(),
      targetSessionId: bot.chatSessionId,
      messageId: `msg-${idx}`,
      prompt: 'Review overnight alerts and summarize blockers for the team.',
    })),
  );
  ctx.schedule._setExecuting(schedRawId, true);

  const createdWebhook = await rpc[RPC_METHODS.TASK_DECK_STANDING_CREATE]({
    botId: bot.id,
    kind: 'webhook',
    name: 'GitHub PR hook',
    prompt: 'Check PR review comments',
    triggers: [{ kind: 'webhook', webhookId: 'wh-pr' }],
  });
  assert.equal(createdWebhook.card.kind, 'webhook');

  const createdFolder = await rpc[RPC_METHODS.TASK_DECK_STANDING_CREATE]({
    botId: bot.id,
    kind: 'folder-watch',
    name: 'Design drop watcher',
    prompt: 'Audit new mocks',
    triggers: [{ kind: 'folder', path: '/workspace/mocks' }],
  });
  assert.equal(createdFolder.card.kind, 'folder-watch');
  assert.equal(createdFolder.card.cadenceLabel, 'Folder watch: mocks');

  // Unified standing list returns all 4 cards with accurate counts and capability flags.
  const standing = await rpc[RPC_METHODS.TASK_DECK_STANDING_LIST]({ botId: bot.id });
  assert.equal(standing.counts.total, 4);
  assert.equal(standing.counts.schedule, 1);
  assert.equal(standing.counts.lookAround, 1);
  assert.equal(standing.counts.event, 2);

  const schedCard = standing.items.find((i) => i.kind === 'schedule');
  const laCard = standing.items.find((i) => i.kind === 'look-around');
  const whCard = standing.items.find((i) => i.kind === 'webhook');
  assert.equal(schedCard.runningNow, true);
  assert.equal(schedCard.canDelete, true);
  assert.equal(laCard.canDelete, false);
  assert.equal(laCard.canToggle, true);
  assert.equal(laCard.canRunNow, true);
  assert.ok(whCard.promptPreview.includes('PR review comments'));

  // Standing detail: schedule (history capped at 10 + safetyPolicy + liveExecution).
  const schedDetail = await rpc[RPC_METHODS.TASK_DECK_STANDING_DETAIL]({ botId: bot.id, cardId: schedCard.id });
  assert.equal(schedDetail.prompt, 'Review overnight alerts and summarize blockers for the team.');
  assert.equal(schedDetail.safetyPolicy.mode, 'read-only');
  assert.equal(schedDetail.liveExecution.active, true);
  assert.equal(schedDetail.history.length, 10);

  // Standing detail: Look Around.
  const laDetail = await rpc[RPC_METHODS.TASK_DECK_STANDING_DETAIL]({ botId: bot.id, cardId: 'look-around' });
  assert.equal(laDetail.kind, 'look-around');
  assert.equal(laDetail.history.length, 1);
  assert.equal(laDetail.history[0].summary, 'Found 2 review items');
  assert.equal(laDetail.safetyPolicy.mode, 'read-only');

  // Standing detail: Webhook with claims history.
  runtime.workStore.claimAutomationSlot({
    automationId: whCard.sourceId,
    botId: bot.id,
    slotAt: Date.now(),
    triggerKind: 'webhook',
  });
  const whDetail = await rpc[RPC_METHODS.TASK_DECK_STANDING_DETAIL]({ botId: bot.id, cardId: whCard.id });
  assert.equal(whDetail.history.length, 1);
  assert.equal(whDetail.history[0].triggerKind, 'webhook');

  // Toggle schedule with optimistic expectedUpdatedAt, runNow, and delete.
  ctx.schedule._setExecuting(schedRawId, false);
  const paused = await rpc[RPC_METHODS.TASK_DECK_STANDING_TOGGLE]({
    botId: bot.id,
    cardId: schedCard.id,
    enabled: false,
    expectedUpdatedAt: schedCard.expectedUpdatedAt,
  });
  assert.equal(paused.card.enabled, false);
  assert.equal(paused.card.status, 'paused');

  const ranSched = await rpc[RPC_METHODS.TASK_DECK_STANDING_RUN_NOW]({ botId: bot.id, cardId: schedCard.id });
  assert.equal(ranSched.ok, true);
  assert.equal(ranSched.admitted, true);

  // Toggle Look Around off and verify deleting Look Around is refused.
  const laPaused = await rpc[RPC_METHODS.TASK_DECK_STANDING_TOGGLE]({
    botId: bot.id,
    cardId: laCard.id,
    enabled: false,
  });
  assert.equal(laPaused.card.enabled, false);
  await assert.rejects(
    () => rpc[RPC_METHODS.TASK_DECK_STANDING_DELETE]({ botId: bot.id, cardId: laCard.id }),
    { code: 'invalid_argument' },
  );

  // Delete schedule & webhook cards cleanly.
  const delSched = await rpc[RPC_METHODS.TASK_DECK_STANDING_DELETE]({ botId: bot.id, cardId: schedCard.id });
  assert.equal(delSched.deleted, true);
  const delWh = await rpc[RPC_METHODS.TASK_DECK_STANDING_DELETE]({ botId: bot.id, cardId: whCard.id });
  assert.equal(delWh.deleted, true);
  const afterDelete = await rpc[RPC_METHODS.TASK_DECK_STANDING_LIST]({ botId: bot.id });
  assert.equal(afterDelete.counts.total, 2); // look-around + folder-watch
});

test('getTaskDetail enriches remote/local executions and native subagents with briefAggregator steps, receipt, inlineAnchor, and worktree metadata', async (t) => {
  const { root, ctx, runtime, rpc } = createRuntimeFixture(t);
  const bot = (await runtime.botsService.createBot({ name: 'DetailBot' })).bot;
  const home = await runtime.sessionRuntime.openHomeChat(bot.id);

  // 1. Remote/ACP execution with bot_executions receipt, spec, and briefAggregator live steps.
  const repoPath = path.join(root, 'repo-detail');
  initGitRepo(repoPath);
  const wtPath = createHarnessStyleSubagentWorktree(repoPath, 'subagent-exec-1', 'subagent/exec-1');
  fs.writeFileSync(path.join(wtPath, 'feature.js'), 'export const ok = true;\n');

  const reserved = runtime.workStore.reserveExecutionAtomic({
    dispatchId: 'disp-101',
    executionId: 'exec-101',
    botId: bot.id,
    parentSessionId: home.sessionId,
    workerSessionId: 'worker-sess-101',
    specDigest: 'sha256:abc',
    cwd: wtPath,
    originalCwd: repoPath,
    isolatedWorktree: true,
    repoRoot: repoPath,
    worktreePath: wtPath,
    branchName: 'subagent/exec-1',
    machineKind: 'cloud',
    spec: { prompt: 'Implement feature X', inlineCallId: 'call-inline-99' },
  });
  runtime.workStore.upsertWorktreeRecord({
    dispatchId: 'disp-101',
    executionId: 'exec-101',
    botId: bot.id,
    repoRoot: repoPath,
    worktreePath: wtPath,
    branchName: 'subagent/exec-1',
    status: 'retained',
  });
  runtime.workStore.settleExecutionConditional({
    dispatchId: 'disp-101',
    terminalState: 'succeeded',
    receipt: { summary: 'Feature X passed unit tests', exitCode: 0 },
  });
  runtime.briefAggregator.ingest({
    rootRunId: home.sessionId,
    runId: reserved.execution.executionId,
    generation: 1,
    seq: 1,
    state: 'working',
    summary: 'Running npm test in worktree',
  });
  runtime.briefAggregator.ingest({
    rootRunId: home.sessionId,
    runId: reserved.execution.executionId,
    generation: 1,
    seq: 2,
    state: 'final',
    outcome: 'succeeded',
    summary: 'All 12 tests passed',
  });

  const execDetail = await rpc[RPC_METHODS.TASK_DECK_TASK_DETAIL]({ botId: bot.id, dispatchId: 'disp-101' });
  assert.equal(execDetail.kind, 'remote-execution');
  assert.equal(execDetail.prompt, 'Implement feature X');
  assert.equal(execDetail.receipt.summary, 'Feature X passed unit tests');
  assert.equal(execDetail.inlineAnchor.callId, 'call-inline-99');
  assert.equal(execDetail.inlineAnchor.parentSessionId, home.sessionId);
  assert.equal(execDetail.brief.latestStepSummary, 'All 12 tests passed');
  assert.equal(execDetail.brief.steps.length, 2);
  assert.equal(execDetail.worktree.branch, 'subagent/exec-1');
  assert.equal(execDetail.worktree.reviewReady, true);
  assert.equal(execDetail.worktree.changedFilesCount, 1);

  // 2. Native Harness subagent (zero bot_items, zero bot_executions) discovered via live agent cwd.
  const childId = 'subagent-child-77';
  const subWtPath = createHarnessStyleSubagentWorktree(repoPath, 'subagent-77', 'subagent/child-77');
  fs.writeFileSync(path.join(subWtPath, 'notes.md'), 'findings\n');
  ctx.agents.set(childId, {
    id: childId,
    cwd: subWtPath,
    status: 'running',
    session: { header: { cwd: subWtPath, parentSessionId: home.sessionId } },
  });
  runtime.briefAggregator.ingest({
    rootRunId: home.sessionId,
    runId: childId,
    generation: 0,
    seq: 1,
    state: 'working',
    summary: 'Inspecting AST imports',
  });

  const subDetail = await rpc[RPC_METHODS.TASK_DECK_TASK_DETAIL]({ botId: bot.id, childSessionId: childId });
  assert.equal(subDetail.kind, 'subagent');
  assert.equal(subDetail.status, 'running');
  assert.equal(subDetail.brief.latestStepSummary, 'Inspecting AST imports');
  assert.equal(subDetail.worktree.worktreePath, subWtPath);
  assert.equal(subDetail.worktree.repoRoot, fs.realpathSync(repoPath));
  assert.equal(subDetail.worktree.branch, 'subagent/child-77');
  assert.equal(subDetail.worktree.reviewReady, true);
});

test('subagent worktree outcome bridge enforces CAS expectedTargetOid + expectedSourceTreeOid + mergePreview.clean without bot_items', async (t) => {
  const { root, runtime, rpc } = createRuntimeFixture(t);
  const bot = (await runtime.botsService.createBot({ name: 'Coder' })).bot;
  const repoPath = path.join(root, 'repo-cas');
  const { git, baseOid } = initGitRepo(repoPath);

  // Worktree 1: clean merge path (including uncommitted edit!) + CAS drift rejections.
  const wtMerge = createHarnessStyleSubagentWorktree(repoPath, 'subagent-merge-1', 'subagent/merge-1');
  fs.writeFileSync(path.join(wtMerge, 'added.txt'), 'hello from subagent\n');

  const diff1 = await rpc[RPC_METHODS.TASK_DECK_WORK_DIFF]({
    botId: bot.id,
    taskId: 'child-merge-1',
    worktreePath: wtMerge,
    targetRef: 'main',
  });
  assert.equal(diff1.ok, true);
  assert.equal(diff1.branch, 'subagent/merge-1');
  assert.equal(diff1.expectedTargetOid, baseOid);
  assert.equal(diff1.mergePreview.clean, true);
  assert.equal(diff1.reviewReady, true);
  assert.match(diff1.diff, /added\.txt/);

  // Wrong expectedTargetOid -> rejected with target_ref_drifted.
  await assert.rejects(
    () => rpc[RPC_METHODS.TASK_DECK_WORK_MERGE]({
      botId: bot.id,
      worktreePath: wtMerge,
      targetRef: 'main',
      expectedTargetOid: '0'.repeat(40),
      expectedSourceTreeOid: diff1.expectedSourceTreeOid,
    }),
    { code: 'target_ref_drifted' },
  );

  // Wrong expectedSourceTreeOid -> rejected with source_tree_mismatch.
  await assert.rejects(
    () => rpc[RPC_METHODS.TASK_DECK_WORK_MERGE]({
      botId: bot.id,
      worktreePath: wtMerge,
      targetRef: 'main',
      expectedTargetOid: diff1.expectedTargetOid,
      expectedSourceTreeOid: 'f'.repeat(40),
    }),
    { code: 'source_tree_mismatch' },
  );

  // Matching CAS tokens + clean preview -> merges cleanly into main and reclaims worktree + branch!
  const merged = await rpc[RPC_METHODS.TASK_DECK_WORK_MERGE]({
    botId: bot.id,
    worktreePath: wtMerge,
    targetRef: 'main',
    expectedTargetOid: diff1.expectedTargetOid,
    expectedSourceTreeOid: diff1.expectedSourceTreeOid,
  });
  assert.equal(merged.ok, true);
  assert.equal(merged.merged, true);
  assert.equal(fs.readFileSync(path.join(repoPath, 'added.txt'), 'utf8'), 'hello from subagent\n');
  assert.equal(fs.existsSync(wtMerge), false);
  assert.equal(git('branch', '--list', 'subagent/merge-1'), '');

  // Worktree 2: conflict preview check blocks merge when mergePreview.clean === false.
  const wtConflict = createHarnessStyleSubagentWorktree(repoPath, 'subagent-conflict-2', 'subagent/conflict-2');
  fs.writeFileSync(path.join(wtConflict, 'README.md'), '# Wisle\nsubagent-change\n');
  execFileSync('git', ['add', 'README.md'], { cwd: wtConflict });
  execFileSync('git', ['commit', '-m', 'subagent edit'], { cwd: wtConflict });

  // Advance main with a conflicting edit on README.md.
  fs.writeFileSync(path.join(repoPath, 'README.md'), '# Wisle\nmain-conflicting-change\n');
  git('add', 'README.md');
  git('commit', '-m', 'main conflicting edit');
  const latestMainOid = git('rev-parse', 'HEAD');

  const diffConflict = await rpc[RPC_METHODS.TASK_DECK_WORK_DIFF]({
    botId: bot.id,
    worktreePath: wtConflict,
    targetRef: 'main',
  });
  assert.equal(diffConflict.mergePreview.clean, false);
  await assert.rejects(
    () => rpc[RPC_METHODS.TASK_DECK_WORK_MERGE]({
      botId: bot.id,
      worktreePath: wtConflict,
      targetRef: 'main',
      expectedTargetOid: latestMainOid,
      expectedSourceTreeOid: diffConflict.expectedSourceTreeOid,
    }),
    { code: 'merge_conflict' },
  );

  // Worktree 2 discard: refuses stale expectedSourceTreeOid, refuses main repo boundary, succeeds with exact treeOid.
  await assert.rejects(
    () => rpc[RPC_METHODS.TASK_DECK_WORK_DISCARD]({
      botId: bot.id,
      worktreePath: repoPath,
      repoRoot: repoPath,
    }),
    { code: 'invalid_worktree_boundary' },
  );
  await assert.rejects(
    () => rpc[RPC_METHODS.TASK_DECK_WORK_DISCARD]({
      botId: bot.id,
      worktreePath: wtConflict,
      expectedSourceTreeOid: 'a'.repeat(40),
    }),
    { code: 'source_tree_mismatch' },
  );
  const discarded = await rpc[RPC_METHODS.TASK_DECK_WORK_DISCARD]({
    botId: bot.id,
    worktreePath: wtConflict,
    expectedSourceTreeOid: diffConflict.expectedSourceTreeOid,
  });
  assert.equal(discarded.ok, true);
  assert.equal(discarded.discarded, true);
  assert.equal(fs.existsSync(wtConflict), false);
  assert.equal(git('branch', '--list', 'subagent/conflict-2'), '');
  // Confirm zero bot_items rows were ever created!
  assert.equal(runtime.itemsStore.list({ ownerBotId: bot.id }).items.length, 0);
});

test('RPC_METHODS.TASK_DECK_* constants stay aligned with rpc-router and HTTP read-only vs write fencing', async (t) => {
  const { runtime, rpc } = createRuntimeFixture(t);
  const bot = (await runtime.botsService.createBot({ name: 'HttpBot' })).bot;

  const expectedMethods = [
    RPC_METHODS.TASK_DECK_STANDING_LIST,
    RPC_METHODS.TASK_DECK_STANDING_DETAIL,
    RPC_METHODS.TASK_DECK_STANDING_TOGGLE,
    RPC_METHODS.TASK_DECK_STANDING_RUN_NOW,
    RPC_METHODS.TASK_DECK_STANDING_CREATE,
    RPC_METHODS.TASK_DECK_STANDING_DELETE,
    RPC_METHODS.TASK_DECK_TASK_DETAIL,
    RPC_METHODS.TASK_DECK_WORK_DIFF,
    RPC_METHODS.TASK_DECK_WORK_MERGE,
    RPC_METHODS.TASK_DECK_WORK_DISCARD,
  ];
  for (const method of expectedMethods) {
    assert.equal(typeof rpc[method], 'function', `Expected RPC handler for ${method}`);
  }
  // Verify legacy ITEMS_* RPCs stay intact for Mobile Companion / Group Rooms / IM Needs-You.
  assert.equal(typeof rpc[RPC_METHODS.ITEMS_OWNER_LIST], 'function');
  assert.equal(typeof rpc[RPC_METHODS.ITEMS_OWNER_SHOW], 'function');

  // Freeze bot: read-only standing.list succeeds via HTTP invokeRpc, write standing.toggle rejects STALE_LEASE_EPOCH.
  runtime.fencing.freezeBotForSwitch(bot.id, 'op-http-1', 1);
  const listRes = await runtime.http.invokeRpc(RPC_METHODS.TASK_DECK_STANDING_LIST, { botId: bot.id });
  assert.equal(listRes.botId, bot.id);
  await assert.rejects(
    () => runtime.http.invokeRpc(RPC_METHODS.TASK_DECK_STANDING_TOGGLE, {
      botId: bot.id,
      cardId: 'look-around',
      enabled: false,
    }),
    { code: 'STALE_LEASE_EPOCH' },
  );
});

test('bot-scoped schedule_* tools auto-stamp metadata.botId, appear in Task Deck, isolate cross-bot/personal tasks, and honor bot.paused + turn guards', async (t) => {
  const { ctx, runtime } = createRuntimeFixture(t);
  const botA = (await runtime.botsService.createBot({ name: 'AlphaSched', permissionMode: 'workspace-write' })).bot;
  const botB = (await runtime.botsService.createBot({ name: 'BetaSched', permissionMode: 'workspace-write' })).bot;
  const homeA = await runtime.sessionRuntime.openHomeChat(botA.id);
  const homeB = await runtime.sessionRuntime.openHomeChat(botB.id);

  // Seed a personal schedule (no botId) and a schedule owned by Bot B.
  const personal = await ctx.schedule.create({
    title: 'Personal dentist reminder',
    prompt: 'Call dentist',
    timing: { kind: 'every', every_seconds: 3600 },
    target: { kind: 'session', sessionId: 'personal-home' },
  });
  const betaTask = await runtime.schedulesBridge.createForBot(botB.id, {
    title: 'Beta secret audit',
    prompt: 'Audit Beta private repo',
    everySeconds: 1800,
  });

  const tools = new Map(buildBotToolDefinitions(() => runtime).map((d) => [d.name, d]));
  const createTool = tools.get('schedule_create');
  const listTool = tools.get('schedule_list');
  const viewTool = tools.get('schedule_view');
  const editTool = tools.get('schedule_edit');
  assert.ok(createTool && listTool && viewTool && editTool);

  const makeExec = (sid, events = null) => ({
    agent: {
      id: sid,
      ctx,
      session: {
        id: sid,
        header: { agentPreset: 'dsh-bot' },
        ...(events ? { snapshotEvents: () => events } : {}),
      },
    },
  });

  // 1. Bot A calls schedule_create -> auto-stamps metadata.botId + appears in Task Deck listStandingTasks!
  const createdRes = await createTool.execute({
    title: 'Alpha PR Digest',
    prompt: 'Summarize open PRs for Alpha',
    rrule: 'DTSTART;TZID=UTC:20260901T080000\nRRULE:FREQ=DAILY',
    target: 'this_session',
  }, makeExec(homeA.sessionId));
  assert.equal(createdRes.ok, true, createdRes.detail);
  const created = JSON.parse(createdRes.detail);
  assert.equal(created.metadata.botId, botA.id);
  assert.equal(created.metadata.kind, 'bot-automation');

  const deckA = await runtime.taskDeckService.listStandingTasks(botA.id);
  assert.ok(deckA.items.some((card) => card.source === 'dsh-schedule' && card.sourceId === created.id));

  // 2. schedule_list returns ONLY Bot A's task (never personal or Bot B's tasks).
  const listRes = await listTool.execute({}, makeExec(homeA.sessionId));
  assert.equal(listRes.ok, true);
  const listData = JSON.parse(listRes.detail);
  assert.equal(listData.total, 1);
  assert.deepEqual(listData.items.map((item) => item.id), [created.id]);

  // 3. Bot A can view & edit its own task, but CANNOT view or edit personal or Bot B's tasks.
  const ownView = await viewTool.execute({ id: created.id }, makeExec(homeA.sessionId));
  assert.equal(ownView.ok, true);
  assert.equal(JSON.parse(ownView.detail).title, 'Alpha PR Digest');

  const crossViewB = await viewTool.execute({ id: betaTask.id }, makeExec(homeA.sessionId));
  assert.equal(crossViewB.ok, false);
  assert.equal(JSON.parse(crossViewB.detail).code, 'schedule_not_found');

  const crossViewPersonal = await viewTool.execute({ id: personal.id }, makeExec(homeA.sessionId));
  assert.equal(crossViewPersonal.ok, false);
  assert.equal(JSON.parse(crossViewPersonal.detail).code, 'schedule_not_found');

  const crossEditB = await editTool.execute({ id: betaTask.id, action: 'update', title: 'Hijacked' }, makeExec(homeA.sessionId));
  assert.equal(crossEditB.ok, false);
  assert.equal(JSON.parse(crossEditB.detail).code, 'schedule_not_found');

  const crossDeletePersonal = await editTool.execute({ id: personal.id, action: 'delete' }, makeExec(homeA.sessionId));
  assert.equal(crossDeletePersonal.ok, false);
  assert.equal(JSON.parse(crossDeletePersonal.detail).code, 'schedule_not_found');

  const ownEdit = await editTool.execute({
    id: created.id,
    action: 'update',
    title: 'Alpha PR Digest v2',
    expectedUpdatedAt: created.updatedAt,
  }, makeExec(homeA.sessionId));
  assert.equal(ownEdit.ok, true, ownEdit.detail);
  assert.equal(JSON.parse(ownEdit.detail).title, 'Alpha PR Digest v2');
  assert.equal(JSON.parse(ownEdit.detail).metadata.botId, botA.id);

  // 4. schedule/before-deliver respects bot.paused on tasks created via schedule_create!
  runtime.botsStore.updateBot(botA.id, { paused: true });
  const pausedDelivery = await ctx.schedule._deliverDue(created.id);
  assert.equal(pausedDelivery.skipped, true);
  assert.equal(pausedDelivery.reason, 'bot_paused');
  runtime.botsStore.updateBot(botA.id, { paused: false });
  const activeDelivery = await ctx.schedule._deliverDue(created.id);
  assert.equal(activeDelivery.skipped, false);
  assert.equal(activeDelivery.receipt.targetSessionId, homeA.sessionId);

  // 5. Non-owner IM, tainted session, and unattended pulse turns remain blocked.
  const guestEvents = [
    { seq: 1, type: 'turn/start', data: {} },
    { seq: 2, type: 'user/message', data: { source: { kind: 'dsh-im:inbound', rpcId: 'feishu-guest-private-1111' } } },
  ];
  assert.equal((await listTool.execute({}, makeExec(homeA.sessionId, guestEvents))).ok, false);
  const pulseEvents = [
    { seq: 1, type: 'turn/start', data: {} },
    { seq: 2, type: 'user/message', data: { source: { kind: 'schedule' } } },
  ];
  const pulseCreate = await createTool.execute({
    title: 'Pulse loop', prompt: 'Loop', everySeconds: 120,
  }, makeExec(homeA.sessionId, pulseEvents));
  assert.equal(pulseCreate.ok, false);
  assert.equal(JSON.parse(pulseCreate.detail).code, 'BOT_PULSE_BLOCKED');

  // 6. Read-only bot can list/view own schedules, while create/edit are refused.
  runtime.botsStore.updateBot(botB.id, { permissionMode: 'read-only' });
  assert.equal((await listTool.execute({}, makeExec(homeB.sessionId))).ok, true);
  assert.equal((await viewTool.execute({ id: betaTask.id }, makeExec(homeB.sessionId))).ok, true);
  assert.equal((await createTool.execute({ title: 'Blocked', prompt: 'No', everySeconds: 120 }, makeExec(homeB.sessionId))).ok, false);
  assert.equal((await editTool.execute({ id: betaTask.id, action: 'delete' }, makeExec(homeB.sessionId))).ok, false);
});

test('task-deck-worktree enforces strict worktree boundary & tracked precedence on diff/merge/discard and reads header.parentSession + delegationLinks', async (t) => {
  const { root, ctx, runtime, rpc } = createRuntimeFixture(t);
  const bot = (await runtime.botsService.createBot({ name: 'SecBot' })).bot;
  const home = await runtime.sessionRuntime.openHomeChat(bot.id);

  const repoPath = path.join(root, 'repo-sec');
  const otherRepoPath = path.join(root, 'repo-other');
  initGitRepo(repoPath);
  initGitRepo(otherRepoPath);
  const wtTracked = createHarnessStyleSubagentWorktree(repoPath, 'subagent-sec-1', 'subagent/sec-1');
  fs.writeFileSync(path.join(wtTracked, 'tracked.txt'), 'legit change\n');

  const outsideDir = path.join(root, 'arbitrary-victim-dir');
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, 'precious.txt'), 'do not touch\n');

  // Register a valid tracked taskId in workStore.
  runtime.workStore.reserveExecutionAtomic({
    dispatchId: 'disp-sec-1',
    executionId: 'exec-sec-1',
    botId: bot.id,
    parentSessionId: home.sessionId,
    workerSessionId: 'worker-sec-1',
    specDigest: 'sha256:sec1',
    cwd: wtTracked,
    originalCwd: repoPath,
    isolatedWorktree: true,
    repoRoot: repoPath,
    worktreePath: wtTracked,
    branchName: 'subagent/sec-1',
    machineKind: 'local',
    spec: { prompt: 'Tracked fix' },
  });
  runtime.workStore.upsertWorktreeRecord({
    dispatchId: 'disp-sec-1',
    executionId: 'exec-sec-1',
    botId: bot.id,
    repoRoot: repoPath,
    worktreePath: wtTracked,
    branchName: 'subagent/sec-1',
    status: 'retained',
  });

  // 1. Valid tracked taskId + arbitrary worktreePath MUST be REJECTED on diff, merge, AND discard!
  for (const method of [
    RPC_METHODS.TASK_DECK_WORK_DIFF,
    RPC_METHODS.TASK_DECK_WORK_MERGE,
    RPC_METHODS.TASK_DECK_WORK_DISCARD,
  ]) {
    await assert.rejects(
      () => rpc[method]({ botId: bot.id, taskId: 'disp-sec-1', worktreePath: outsideDir, targetRef: 'main' }),
      { code: 'invalid_worktree_boundary' },
      `${method} must reject valid taskId + arbitrary worktreePath`,
    );
    await assert.rejects(
      () => rpc[method]({ botId: bot.id, taskId: 'disp-sec-1', worktreePath: repoPath, targetRef: 'main' }),
      { code: 'invalid_worktree_boundary' },
      `${method} must reject valid taskId + primary repoRoot as worktreePath`,
    );
    await assert.rejects(
      () => rpc[method]({ botId: bot.id, taskId: 'disp-sec-1', repoRoot: otherRepoPath, targetRef: 'main' }),
      { code: 'invalid_worktree_boundary' },
      `${method} must reject valid taskId + mismatched repoRoot`,
    );
    // 2. Untracked arbitrary worktreePath or cross-repo mismatch MUST be REJECTED on diff, merge, AND discard!
    await assert.rejects(
      () => rpc[method]({ botId: bot.id, worktreePath: outsideDir, targetRef: 'main' }),
      { code: 'invalid_worktree_boundary' },
      `${method} must reject untracked arbitrary path`,
    );
    await assert.rejects(
      () => rpc[method]({ botId: bot.id, worktreePath: repoPath, repoRoot: repoPath, targetRef: 'main' }),
      { code: 'invalid_worktree_boundary' },
      `${method} must reject untracked primary repo path`,
    );
    await assert.rejects(
      () => rpc[method]({ botId: bot.id, worktreePath: wtTracked, repoRoot: otherRepoPath, targetRef: 'main' }),
      { code: 'invalid_worktree_boundary' },
      `${method} must reject mismatched repoRoot for isolated worktree`,
    );
  }
  assert.equal(fs.existsSync(path.join(outsideDir, 'precious.txt')), true);

  // 3. Symlink escape placed inside .agents/worktrees pointing to primary repo MUST be REJECTED on diff/merge/discard!
  const escapeLink = path.join(repoPath, '.agents', 'worktrees', 'symlink-escape');
  fs.symlinkSync(repoPath, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');
  for (const method of [
    RPC_METHODS.TASK_DECK_WORK_DIFF,
    RPC_METHODS.TASK_DECK_WORK_MERGE,
    RPC_METHODS.TASK_DECK_WORK_DISCARD,
  ]) {
    await assert.rejects(
      () => rpc[method]({ botId: bot.id, worktreePath: escapeLink, targetRef: 'main' }),
      { code: 'invalid_worktree_boundary' },
      `${method} must reject symlink escape inside worktrees pool`,
    );
  }

  // 4. P1-2: header.parentSession (without header.parentSessionId) + runtime.delegationLinks populate inlineAnchor.callId & worktree metadata!
  const wtLocalDel = createHarnessStyleSubagentWorktree(repoPath, 'subagent-del-1', 'subagent/del-1');
  fs.writeFileSync(path.join(wtLocalDel, 'local-del.txt'), 'delegated output\n');
  const childId = 'child-local-del-1';
  ctx.agents.set(childId, {
    id: childId,
    cwd: wtLocalDel,
    status: 'running',
    session: { header: { cwd: wtLocalDel, parentSession: home.sessionId } },
  });
  runtime.delegationLinks = new Map([
    [childId, {
      callId: 'call-del-42',
      childId,
      botId: bot.id,
      parentSessionId: home.sessionId,
      description: 'Refactor auth handler',
      effectiveCwd: wtLocalDel,
      isolation: 'worktree',
      worktree: {
        path: wtLocalDel,
        branch: 'subagent/del-1',
        baseCommit: 'HEAD',
        repoRoot: repoPath,
        status: 'retained',
      },
    }],
  ]);

  const detail = await rpc[RPC_METHODS.TASK_DECK_TASK_DETAIL]({ botId: bot.id, taskId: childId });
  assert.equal(detail.parentSessionId, home.sessionId);
  assert.equal(detail.inlineAnchor.callId, 'call-del-42');
  assert.equal(detail.description, 'Refactor auth handler');
  assert.equal(detail.worktree.worktreePath, wtLocalDel);
  assert.equal(detail.worktree.branch, 'subagent/del-1');
  assert.equal(detail.worktree.reviewReady, true);

  // Legitimate diff by taskId alone works through delegationLinks!
  const delDiff = await rpc[RPC_METHODS.TASK_DECK_WORK_DIFF]({ botId: bot.id, taskId: childId, targetRef: 'main' });
  assert.equal(delDiff.ok, true);
  assert.equal(delDiff.branch, 'subagent/del-1');
  assert.match(delDiff.diff, /local-del\.txt/);
});

test('strict throwing Cordis Proxy: inspectLiveAgentContext (P1-D), taskDeck workspace lookup, and schedules-bridge never read uninjected properties', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-strict-td-cordis-'));
  let runtime = null;
  t.after(() => {
    try {
      runtime?.close?.();
    } finally {
      removeTempDirSync(root);
    }
  });
  const dshHome = path.join(root, 'dsh');
  const repoPath = path.join(root, 'strict-td-repo');
  initGitRepo(repoPath);
  const wtLive = createHarnessStyleSubagentWorktree(repoPath, 'subagent-live-1', 'subagent/live-1');
  fs.writeFileSync(path.join(wtLive, 'live-change.txt'), 'live subagent edit\n');

  const rawHarness = createMockHarnessCtx();
  const liveAgents = new Map();
  const childId = 'strict-live-agent-1';
  const workspaces = [{ id: 'ws-strict', name: 'StrictRepo', path: repoPath }];

  const services = new Map([
    ['schedule', rawHarness.schedule],
    ['agents', liveAgents],
    ['workspaceRegistry', { list: () => workspaces, get: (id) => workspaces.find((w) => w.id === id) ?? null }],
  ]);

  const unauthorizedReads = [];
  const allowed = new Set(['get', 'on', 'once', 'emit', 'effect', 'provide', 'inject', 'logger']);
  const strictCtx = new Proxy({
    [Symbol.for('cordis.is')]: true,
    get: (key) => services.get(key),
    on: (ev, fn) => rawHarness.on(ev, fn),
    emit: (ev, ...args) => rawHarness.emit(ev, ...args),
    logger: { warn: () => {}, error: () => {}, info: () => {} },
  }, {
    get(target, prop, receiver) {
      if (typeof prop === 'symbol' || prop === 'then' || prop === 'prototype') {
        return Reflect.get(target, prop, receiver);
      }
      if (allowed.has(prop)) return Reflect.get(target, prop, receiver);
      unauthorizedReads.push(String(prop));
      throw new Error(`cannot get property "${String(prop)}" without inject`);
    },
  });

  // Confirm the strict Proxy really throws on bare uninjected property reads like real Cordis!
  assert.throws(() => strictCtx.agents, /cannot get property "agents" without inject/);
  assert.throws(() => strictCtx.schedule, /cannot get property "schedule" without inject/);
  assert.throws(() => strictCtx.workspaceRegistry, /cannot get property "workspaceRegistry" without inject/);
  unauthorizedReads.length = 0;

  runtime = createBotsRuntime({
    ctx: strictCtx,
    dshHome,
    allowLegacyMigration: false,
    enableSchedulers: false,
    enableFolderWatcher: false,
    autoRecovery: false,
    _skipImActionBinding: true,
    installAgentPermissionSync: false,
  });

  const { bot } = await runtime.botsService.createBot({ name: 'StrictDeckBot', skipKickoff: true });
  const homeSid = 'bot-home-strict-deck-1';
  runtime.botsStore.updateBot(bot.id, { chatSessionId: homeSid, handedPairedWorkspaces: [{ worktreeId: repoPath }] });
  runtime.botsStore.upsertChat({ sessionId: homeSid, botId: bot.id, kind: 'home', origin: 'home', title: 'Home Chat' });
  const rpc = buildRpcDispatchTable(runtime);

  // P1-D: Only live `agents` (via `ctx.get('agents')`) knows about `childId` — NO execution/delegationLinks/chat record!
  liveAgents.set(childId, {
    id: childId,
    cwd: wtLive,
    status: 'running',
    session: { header: { cwd: wtLive, parentSession: homeSid } },
  });

  const detail = await rpc[RPC_METHODS.TASK_DECK_TASK_DETAIL]({ botId: bot.id, taskId: childId });
  assert.equal(detail.status, 'running', 'inspectLiveAgentContext must read running state via ctx.get("agents")');
  assert.equal(detail.parentSessionId, homeSid, 'inspectLiveAgentContext must read parentSession via ctx.get("agents")');
  assert.equal(detail.worktree.worktreePath, wtLive, 'inspectLiveAgentContext must surface live isolated worktree cwd');
  assert.equal(detail.worktree.reviewReady, true);

  // schedules-bridge + Task Deck standing flows on strict Proxy WITH schedule registered ONLY via ctx.get('schedule').
  assert.equal(resolveScheduleService(strictCtx), rawHarness.schedule);
  const created = await rpc[RPC_METHODS.TASK_DECK_STANDING_CREATE]({
    botId: bot.id,
    title: 'Strict proxy standing task',
    prompt: 'Inspect status safely',
    everySeconds: 3600,
  });
  assert.equal(created.ok, true);
  const standingDetail = await rpc[RPC_METHODS.TASK_DECK_STANDING_DETAIL]({
    botId: bot.id,
    cardId: created.card.id,
  });
  assert.equal(standingDetail.title, 'Strict proxy standing task');
  assert.equal(standingDetail.workspace.name, 'StrictRepo');

  // schedules-bridge on strict Proxy WITHOUT schedule registered must NOT fall through to ctx.schedule!
  const missingScheduleReads = [];
  const noScheduleCtx = new Proxy({
    [Symbol.for('cordis.is')]: true,
    get: () => undefined,
    on: () => () => {},
  }, {
    get(target, prop, receiver) {
      if (typeof prop === 'symbol' || prop === 'then' || prop === 'prototype') {
        return Reflect.get(target, prop, receiver);
      }
      if (allowed.has(prop)) return Reflect.get(target, prop, receiver);
      missingScheduleReads.push(String(prop));
      throw new Error(`cannot get property "${String(prop)}" without inject`);
    },
  });
  assert.equal(resolveScheduleService(noScheduleCtx), null);
  const unavailableBridge = createSchedulesBridge({ ...runtime, ctx: noScheduleCtx });
  assert.equal(unavailableBridge.isAvailable(), false);
  assert.deepEqual(await unavailableBridge.listForBot(bot.id), []);
  assert.deepEqual(missingScheduleReads, []);

  assert.deepEqual(unauthorizedReads, [], 'strictCtx must never experience uninjected property reads');
});

test('P2-3: bot_work running cards inherit human title + startedAt from bot_executions and standing labels localize cleanly in zh-CN & en-US', async (t) => {
  const { root, runtime, rpc } = createRuntimeFixture(t);
  const bot = (await runtime.botsService.createBot({ name: 'PolishBot' })).bot;
  const home = await runtime.sessionRuntime.openHomeChat(bot.id);
  const repoPath = path.join(root, 'repo-polish');
  initGitRepo(repoPath);
  const wtPath = createHarnessStyleSubagentWorktree(repoPath, 'subagent-polish-1', 'subagent/polish-1');

  // 1a. Execution with explicit spec.title
  const res1 = runtime.workStore.reserveExecutionAtomic({
    dispatchId: 'disp-titled-1',
    executionId: 'exec-titled-1',
    botId: bot.id,
    parentSessionId: home.sessionId,
    workerSessionId: 'worker-titled-1',
    specDigest: 'sha256:titled',
    cwd: wtPath,
    originalCwd: repoPath,
    isolatedWorktree: true,
    repoRoot: repoPath,
    worktreePath: wtPath,
    branchName: 'subagent/polish-1',
    spec: {
      title: '排查并修复 Task Deck 样式回归',
      summary: '正在核对 5 项实时巡检缺陷',
      prompt: 'Fix all 5 issues caught by Electron soak v2.',
    },
  });

  // 1b. Execution with prompt only (no title/summary -> derives readable prompt excerpt, NOT raw dispatchId)
  const res2 = runtime.workStore.reserveExecutionAtomic({
    dispatchId: 'disp-prompt-only-2',
    executionId: 'exec-prompt-only-2',
    botId: bot.id,
    parentSessionId: home.sessionId,
    workerSessionId: 'worker-prompt-2',
    specDigest: 'sha256:prompt',
    cwd: repoPath,
    spec: {
      prompt: 'Audit SQLite migrations for missing indexes\nSecond detail line',
    },
  });

  // Backdate SQLite timestamps by 54s/64s to prove startedAt comes from real DB timestamps, never Date.now().
  const earlierMs = Date.now() - 54_000;
  runtime.db.prepare('UPDATE bot_work SET created_at = ? WHERE dispatch_id = ?').run(earlierMs, 'disp-titled-1');
  runtime.db.prepare('UPDATE bot_executions SET created_at = ? WHERE dispatch_id = ?').run(earlierMs, 'disp-titled-1');
  runtime.db.prepare('UPDATE bot_work SET created_at = ? WHERE dispatch_id = ?').run(earlierMs - 10_000, 'disp-prompt-only-2');
  runtime.db.prepare('UPDATE bot_executions SET created_at = ? WHERE dispatch_id = ?').run(earlierMs - 10_000, 'disp-prompt-only-2');
  assert.ok(res1.execution.createdAt > 0 && res2.execution.createdAt > 0);

  // Verify bots.chatTree (and bots.chats) project enriched human title, startedAt, worktreePath & branch on running workers.
  const listed = await rpc['bots.chatTree']({ botId: bot.id });
  const homeChat = listed.chats.find((c) => c.sessionId === home.sessionId);
  assert.ok(homeChat, 'home chat must be returned by bots.chatTree');
  const titledWorker = homeChat.running.find((w) => w.dispatchId === 'disp-titled-1');
  const promptWorker = homeChat.running.find((w) => w.dispatchId === 'disp-prompt-only-2');
  assert.ok(titledWorker, 'titled bot_work worker must appear in homeChat.running');
  assert.equal(titledWorker.title, '排查并修复 Task Deck 样式回归');
  assert.equal(titledWorker.statusText, '正在核对 5 项实时巡检缺陷');
  assert.equal(titledWorker.startedAt, earlierMs);
  assert.equal(titledWorker.worktreePath, wtPath);
  assert.equal(titledWorker.branch, 'subagent/polish-1');

  assert.ok(promptWorker, 'prompt-only bot_work worker must appear in homeChat.running');
  assert.equal(promptWorker.title, 'Audit SQLite migrations for missing indexes');
  assert.equal(promptWorker.startedAt, earlierMs - 10_000);

  // Verify bots.taskDeck.task.detail also surfaces human title + startedAt.
  const titledDetail = await rpc[RPC_METHODS.TASK_DECK_TASK_DETAIL]({ botId: bot.id, dispatchId: 'disp-titled-1' });
  assert.equal(titledDetail.title, '排查并修复 Task Deck 样式回归');
  assert.equal(titledDetail.startedAt, earlierMs);

  const promptDetail = await rpc[RPC_METHODS.TASK_DECK_TASK_DETAIL]({ botId: bot.id, dispatchId: 'disp-prompt-only-2' });
  assert.equal(promptDetail.title, 'Audit SQLite migrations for missing indexes');
  assert.equal(promptDetail.startedAt, earlierMs - 10_000);

  // 2. Verify zh-CN & en-US localization SSOT across schedule cadences, Look Around, and safety banners.
  assert.equal(formatScheduleCadenceLabel({ kind: 'every', everySeconds: 3600 }, 'zh-CN'), '每小时');
  assert.equal(formatScheduleCadenceLabel({ kind: 'every', everySeconds: 3600 }, 'en-US'), 'Every hour');
  assert.equal(formatScheduleCadenceLabel({ kind: 'daily', time: '09:00' }, 'zh-CN'), '每天 09:00');
  assert.equal(formatScheduleCadenceLabel({ kind: 'daily', time: '09:00' }, 'en-US'), 'Daily at 09:00');
  assert.equal(formatScheduleCadenceLabel({ kind: 'cron', expression: '0 18 * * 1-5' }, 'zh-CN'), '工作日 18:00');
  assert.equal(formatScheduleCadenceLabel({ kind: 'cron', expression: '0 18 * * 1-5' }, 'en-US'), 'Weekdays at 18:00');
  assert.equal(formatScheduleCadenceLabel({ kind: 'cron', expression: '0 9 * * 1' }, 'zh-CN'), '每周一 09:00');
  assert.equal(formatScheduleCadenceLabel({ kind: 'cron', expression: '0 9 * * 1' }, 'en-US'), 'Mon at 09:00');

  const laCard = {
    kind: 'look-around',
    title: 'Look Around',
    cadenceLabel: 'Every 4 hours, 8 AM to 8 PM (weekdays)',
    cadence: { kind: 'look-around', every: 'every-4h', weekdaysOnly: true },
    promptPreview: 'Read-only proactive sweep for open items, pending reviews, and workspace updates.',
    metadata: { hasCustomFocus: false, focus: '' },
  };
  assert.equal(formatLocalizedStandingTitle(laCard, 'zh-CN'), '主动巡检');
  assert.equal(formatLocalizedStandingTitle(laCard, 'en-US'), 'Look Around');
  assert.equal(formatLocalizedStandingCadence(laCard, 'zh-CN'), '每 4 小时（08:00–20:00，工作日）');
  assert.equal(formatLocalizedStandingCadence(laCard, 'en-US'), 'Every 4 hours, 8 AM to 8 PM (weekdays)');
  assert.match(formatLocalizedStandingSummary(laCard, 'zh-CN'), /^只读主动巡检/);
  assert.match(formatLocalizedStandingSummary(laCard, 'en-US'), /^Read-only proactive sweep/);

  assert.equal(
    formatLocalizedSafetyPolicy({ mode: 'read-only' }, 'schedule', 'zh-CN')?.label,
    '无人值守巡检 · 仅只读，不执行破坏性操作',
  );
  assert.equal(
    formatLocalizedSafetyPolicy({ mode: 'read-only' }, 'schedule', 'en-US')?.label,
    'Unattended pulse · Read-only / no destructive actions',
  );
  assert.equal(
    formatLocalizedSafetyPolicy({ mode: 'read-only' }, 'look-around', 'zh-CN')?.label,
    '只读主动巡检 · 免打扰，不弹窗请求审批',
  );
});
