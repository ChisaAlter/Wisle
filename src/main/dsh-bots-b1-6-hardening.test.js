'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const BOTS_LIB_DIR = path.resolve(__dirname, '../../vendor/dsh-whale/lib/bots');

function importBots(file) {
  return import(pathToFileURL(path.join(BOTS_LIB_DIR, file)).href);
}

async function withTempDir(prefix, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `whale-b16-${prefix}-`));
  const closers = [];
  const onClose = (cb) => closers.push(cb);
  try {
    return await fn({ root, onClose });
  } finally {
    for (let i = closers.length - 1; i >= 0; i -= 1) {
      try { await closers[i](); } catch { /* Best-effort test teardown. */ }
    }
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false, `Temp root leaked: ${root}`);
  }
}

test('B1-6 [P1-20]: concurrent preClaimed runs + async budgetGuard serialize strictly without premature runningIds release', async () => {
  const { openBotsDatabase } = await importBots('db.js');
  const { createWorkStore } = await importBots('work-store.js');
  const { createBotsEventBus } = await importBots('event-bus.js');
  const { createAutomationsService } = await importBots('automations-service.js');

  await withTempDir('p1-20-serial', async ({ root, onClose }) => {
    const dbHandle = openBotsDatabase({ dshHome: root });
    onClose(() => dbHandle.close());
    const workStore = createWorkStore(dbHandle.db);
    const eventBus = createBotsEventBus();
    onClose(() => eventBus.close());

    const bot = dbHandle.bots.insertBot({ id: 'bot-s', name: 'SerialBot', folder: 'serial-bot' });
    let activeCount = 0;
    let maxOverlap = 0;
    const timeline = [];

    const sessionRuntime = {
      async openHomeChat(botId) { return { ok: true, sessionId: `home-${botId}` }; },
      async startSideChat(botId) { return { ok: true, sessionId: `side-${botId}` }; },
      async runSingleTurn(_sid, prompt) {
        activeCount += 1;
        maxOverlap = Math.max(maxOverlap, activeCount);
        const tag = prompt.includes('ev-1') ? 'ev-1' : 'ev-2';
        timeline.push(`start:${tag}`);
        await new Promise((r) => setTimeout(r, 40));
        timeline.push(`end:${tag}`);
        activeCount -= 1;
        return { ok: true, reply: `ok:${tag}` };
      },
    };

    const budgetGuard = async () => {
      await new Promise((r) => setTimeout(r, 20));
      return { allowed: true };
    };

    const svc = createAutomationsService({
      botsStore: dbHandle.bots,
      workStore,
      sessionRuntime,
      eventBus,
      budgetGuard,
      enableScheduler: false,
      enableFolderWatcher: false,
      autoRecover: false,
    });
    onClose(() => svc.close());

    const auto = svc.create({
      botId: bot.id,
      name: 'Serialized Webhook Auto',
      prompt: 'Run serialized task',
      triggers: [{ kind: 'webhook', webhookId: 'wh-serial' }],
    });

    const c1 = workStore.claimAutomationSlot({
      automationId: auto.id, botId: bot.id, slotAt: 1001, triggerKind: 'webhook',
    }, 1001).claim;
    const c2 = workStore.claimAutomationSlot({
      automationId: auto.id, botId: bot.id, slotAt: 1002, triggerKind: 'webhook',
    }, 1002).claim;

    const p1 = svc.runNow(auto.id, {
      triggerKind: 'webhook',
      preClaimed: c1,
      triggerContext: { webhookId: 'wh-serial', eventId: 'ev-1', payload: { n: 1 } },
    });
    const p2 = svc.runNow(auto.id, {
      triggerKind: 'webhook',
      preClaimed: c2,
      triggerContext: { webhookId: 'wh-serial', eventId: 'ev-2', payload: { n: 2 } },
    });
    // Non-preClaimed concurrent manual trigger while preClaimed queue is active must see alreadyRunning immediately.
    const manualDuring = await svc.runNow(auto.id, { triggerKind: 'manual' });
    assert.equal(manualDuring.alreadyRunning, true);

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(maxOverlap, 1, `Expected strict serial execution (maxOverlap=1), got ${maxOverlap}`);
    assert.deepEqual(timeline, ['start:ev-1', 'end:ev-1', 'start:ev-2', 'end:ev-2']);

    // Once both finish, runningIds is released so a subsequent manual run succeeds.
    const afterAll = await svc.runNow(auto.id, { triggerKind: 'manual' });
    assert.equal(afterAll.ok, true);
    assert.notEqual(afterAll.alreadyRunning, true);
  });
});

test('B1-6 [P1-20 & P1-19]: recoverInterrupted protects active bootEpoch/claimIds while restoring persisted webhook triggerContext for old-epoch crashes', async () => {
  const { openBotsDatabase } = await importBots('db.js');
  const { createWorkStore } = await importBots('work-store.js');
  const { createBotsEventBus } = await importBots('event-bus.js');
  const { createAutomationsService } = await importBots('automations-service.js');

  await withTempDir('p1-20-epoch-recover', async ({ root, onClose }) => {
    const dbHandle = openBotsDatabase({ dshHome: root });
    onClose(() => dbHandle.close());
    const workStore = createWorkStore(dbHandle.db);
    const eventBus = createBotsEventBus();
    onClose(() => eventBus.close());

    const bot = dbHandle.bots.insertBot({ id: 'bot-rec', name: 'RecBot', folder: 'rec-bot' });
    const baseNow = 1_760_000_000_000;
    const prompts = [];
    let releaseSlowTurn = () => {};
    let slowTurnStarted = () => {};
    const slowStartedPromise = new Promise((r) => { slowTurnStarted = r; });

    const sessionRuntime = {
      async openHomeChat(botId) { return { ok: true, sessionId: `home-${botId}` }; },
      async startSideChat(botId) { return { ok: true, sessionId: `side-${botId}` }; },
      async runSingleTurn(_sid, prompt) {
        prompts.push(prompt);
        if (prompt.includes('SLOW_JOB')) {
          slowTurnStarted();
          await new Promise((r) => { releaseSlowTurn = r; });
          return { ok: true, reply: 'slow done' };
        }
        return { ok: true, reply: 'recovered ok' };
      },
    };

    const svc = createAutomationsService({
      botsStore: dbHandle.bots,
      workStore,
      sessionRuntime,
      eventBus,
      enableScheduler: false,
      enableFolderWatcher: false,
      autoRecover: false,
      now: () => baseNow,
    });
    onClose(() => svc.close());

    const slowAuto = svc.create({ botId: bot.id, name: 'Slow Auto', prompt: 'SLOW_JOB work' });
    const crashAuto = svc.create({
      botId: bot.id,
      name: 'Webhook Crash Auto',
      prompt: 'Handle recovered webhook',
      triggers: [{ kind: 'webhook', webhookId: 'wh-crash' }],
    });

    // Simulate a committed webhook claim left behind by a PREVIOUS process (old boot_epoch) with persisted trigger_context.
    const oldCrashIngest = workStore.ingestWebhookEventAtomic({
      botId: bot.id,
      webhookId: 'wh-crash',
      eventId: 'evt-crash-99',
      signatureTs: Math.floor(baseNow / 1000),
      payloadSha256: 'b'.repeat(64),
      automationId: crashAuto.id,
      status: 'dispatched',
      claims: [{
        automationId: crashAuto.id,
        botId: bot.id,
        slotAt: baseNow - 10_000,
        bootEpoch: 'boot-old-dead-process',
        triggerContext: {
          webhookId: 'wh-crash',
          eventId: 'evt-crash-99',
          payload: { releaseTag: 'v9.9.9', critical: true },
        },
      }],
    }, baseNow - 10_000);
    const oldClaimId = oldCrashIngest.claims[0].claim.claimId;

    // Start a slow active job in the CURRENT bootEpoch.
    const slowRunPromise = svc.runNow(slowAuto.id, { now: baseNow, triggerKind: 'manual' });
    await slowStartedPromise;

    const activeSlowClaim = workStore.listAutomationClaims({ automationId: slowAuto.id })[0];
    assert.equal(activeSlowClaim.status, 'running');

    // Run recoverInterrupted WHILE slowAuto is actively running!
    const recRes = await svc.recoverInterrupted({ now: baseNow + 1000 });
    assert.equal(recRes.rerunCount, 1);

    // Active slow job in current bootEpoch MUST NOT be marked interrupted!
    assert.equal(workStore.getAutomationClaim(activeSlowClaim.claimId).status, 'running');
    // Old-process claim MUST be marked interrupted & recovered with full persisted webhook triggerContext restored in prompt!
    assert.equal(workStore.getAutomationClaim(oldClaimId).status, 'interrupted');
    const recoveredPrompt = prompts.find((p) => p.includes('Handle recovered webhook'));
    assert.ok(recoveredPrompt, 'Expected recovered webhook automation to run');
    assert.match(recoveredPrompt, /webhookId="wh-crash"/);
    assert.match(recoveredPrompt, /eventId="evt-crash-99"/);
    assert.match(recoveredPrompt, /v9\.9\.9/);

    // Release slow turn and verify it completes cleanly.
    releaseSlowTurn();
    const slowOutcome = await slowRunPromise;
    assert.equal(slowOutcome.ok, true);
    assert.equal(workStore.getAutomationClaim(activeSlowClaim.claimId).status, 'completed');
  });
});

test('B1-6 [P1-21 & P2-10 #10]: runPeriodicSweeps prunes expired governance rows safely and autoSlot avoids false manual dedup', async () => {
  const { createBotsRuntime } = await importBots('runtime.js');

  await withTempDir('p1-21-sweep-autoslot', async ({ root, onClose }) => {
    const rt = createBotsRuntime({
      dshHome: root,
      allowLegacyMigration: false,
      enableSchedulers: false,
      enableFolderWatcher: false,
      autoRecovery: false,
    });
    onClose(() => rt.close());

    rt.sessionRuntime.openHomeChat = async (botId) => ({ ok: true, sessionId: `home-${botId}` });
    rt.sessionRuntime.startSideChat = async (botId) => ({ ok: true, sessionId: `side-${botId}` });
    rt.sessionRuntime.runSingleTurn = async () => ({ ok: true, reply: 'done' });

    const bot = (await rt.http.invokeRpc('bots.create', { name: 'GovBot', skipKickoff: true })).bot;
    const auto = rt.automationsService.create({
      botId: bot.id,
      name: 'SlotTest',
      prompt: 'Check slot',
      triggers: [{ kind: 'webhook', webhookId: 'wh-slot' }],
    });

    // P2-10 #10: DB already has a higher slot_at (and webhook autoSlot advances slot); same-ms manual runNow must NOT falsely deduplicate,
    // while explicit slotAt still deduplicates strictly.
    const sameMs = 1_760_100_000_000;
    rt.workStore.claimAutomationSlot({
      automationId: auto.id, botId: bot.id, slotAt: sameMs + 5, triggerKind: 'webhook',
    }, sameMs);
    const manualRes = await rt.automationsService.runNow(auto.id, { now: sameMs, triggerKind: 'manual' });
    assert.equal(manualRes.ok, true);
    assert.notEqual(manualRes.deduplicated, true);

    const explicit1 = await rt.automationsService.runNow(auto.id, { now: sameMs, slotAt: sameMs + 100, triggerKind: 'schedule' });
    const explicit2 = await rt.automationsService.runNow(auto.id, { now: sameMs, slotAt: sameMs + 100, triggerKind: 'schedule' });
    assert.equal(explicit1.ok, true);
    assert.equal(explicit2.deduplicated, true);

    // P1-21: runtime.runPeriodicSweeps prunes expired webhook_events / terminal automation_claims / settled tool_wal
    // without touching active claimed/running claims or intent tool_wal rows.
    const oldTs = 1_700_000_000_000;
    const nowTs = oldTs + 10 * 86_400_000;
    rt.workStore.recordWebhookEvent({
      botId: bot.id, webhookId: 'wh-old', eventId: 'ev-old', signatureTs: Math.floor(oldTs / 1000), payloadSha256: '1'.repeat(64),
    }, oldTs);
    rt.workStore.recordWebhookEvent({
      botId: bot.id, webhookId: 'wh-fresh', eventId: 'ev-fresh', signatureTs: Math.floor(nowTs / 1000), payloadSha256: '2'.repeat(64),
    }, nowTs - 60_000);

    const oldDoneClaim = rt.workStore.claimAutomationSlot({
      automationId: auto.id, botId: bot.id, slotAt: oldTs, triggerKind: 'manual',
    }, oldTs).claim;
    rt.workStore.updateAutomationClaim(oldDoneClaim.claimId, { status: 'completed' }, oldTs + 10);

    const oldActiveClaim = rt.workStore.claimAutomationSlot({
      automationId: auto.id, botId: bot.id, slotAt: oldTs + 1, triggerKind: 'manual',
    }, oldTs).claim;
    rt.workStore.updateAutomationClaim(oldActiveClaim.claimId, { status: 'running' }, oldTs + 10);

    const oldWalCommitted = rt.workStore.appendToolWalIntent({
      botId: bot.id, sessionId: 's1', toolName: 'bot_reply', action: 'reply', effect: 'external', argsDigest: 'd1',
    }, oldTs).entry;
    rt.workStore.resolveToolWal(oldWalCommitted.walId, { status: 'committed', resultSummary: 'ok' }, oldTs + 10);

    const oldWalIntent = rt.workStore.appendToolWalIntent({
      botId: bot.id, sessionId: 's1', toolName: 'bot_reply', action: 'reply', effect: 'external', argsDigest: 'd2',
    }, oldTs).entry;

    const sweepRes = await rt.runPeriodicSweeps({ now: nowTs });
    assert.equal(sweepRes.ok, true);
    assert.equal(sweepRes.governance.webhookEventsPruned, 1);
    assert.ok(sweepRes.governance.automationClaimsPruned >= 1);
    assert.equal(sweepRes.governance.toolWalPruned, 1);

    assert.equal(rt.workStore.listWebhookEvents({ webhookId: 'wh-old' }).length, 0);
    assert.equal(rt.workStore.listWebhookEvents({ webhookId: 'wh-fresh' }).length, 1);
    assert.equal(rt.workStore.getAutomationClaim(oldDoneClaim.claimId), null);
    assert.equal(rt.workStore.getAutomationClaim(oldActiveClaim.claimId)?.status, 'running');
    assert.equal(rt.workStore.getToolWal(oldWalCommitted.walId), null);
    assert.equal(rt.workStore.getToolWal(oldWalIntent.walId)?.status, 'intent');
  });
});
