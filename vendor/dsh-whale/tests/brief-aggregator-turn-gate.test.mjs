import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  BRIEF_STATES,
  DEFAULT_WINDOW_MS,
  createBriefAggregator,
} from '../lib/bots/brief-aggregator.js';
import {
  DEFAULT_TURN_STOPPING_DEADLINE_MS,
  MAX_TURN_STOPPING_INTERCEPTS,
  createTurnStoppingGate,
} from '../lib/bots/turn-stopping-gate.js';
import { installBotPromptAndTurnHooks } from '../lib/bots/prompt-engine.js';
import { createBotsRuntime } from '../lib/bots/runtime.js';
import { openBotsDatabase } from '../lib/bots/db.js';
import { createMemoryService } from '../lib/bots/memory-service.js';
import {
  BOT_QUIET_MARKER,
  isStrictlyQuietResult,
  normalizeQuietDelivery,
} from '../src/shared/bot-quiet-result.js';

function createFakeClock(start = 1_000) {
  let current = start;
  let nextId = 1;
  /** @type {Map<number, { fireAt: number, fn: () => void, cancelled: boolean }>} */
  const timers = new Map();
  return {
    now: () => current,
    setTimer(fn, ms) {
      const id = nextId++;
      timers.set(id, { fireAt: current + ms, fn, cancelled: false });
      return id;
    },
    clearTimer(id) {
      const entry = timers.get(id);
      if (entry) entry.cancelled = true;
      timers.delete(id);
    },
    advance(ms) {
      current += ms;
      for (const [id, entry] of [...timers.entries()]) {
        if (!entry.cancelled && entry.fireAt <= current) {
          timers.delete(id);
          entry.fn();
        }
      }
    },
    activeTimerCount: () => timers.size,
  };
}

test('brief-aggregator enforces fixed 1500ms non-sliding deadline and merges working facts', () => {
  assert.equal(DEFAULT_WINDOW_MS, 1500);
  assert.deepEqual([...BRIEF_STATES], ['working', 'final', 'needs_you']);

  const clock = createFakeClock(10_000);
  /** @type {any[]} */
  const batches = [];
  const agg = createBriefAggregator({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onFlush: (batch) => batches.push(batch),
  });

  const r1 = agg.ingest({
    rootRunId: 'root-1',
    runId: 'child-1',
    generation: 1,
    seq: 1,
    state: 'working',
    summary: 'Indexing repository',
  });
  assert.equal(r1.accepted, true);
  assert.equal(r1.flushed, false);
  assert.equal(r1.deadline, 11_500);
  assert.equal(clock.activeTimerCount(), 1);
  assert.equal(batches.length, 0);

  // Advance 900ms (t=10_900) and ingest second working fact — deadline MUST NOT slide to 12_400!
  clock.advance(900);
  const r2 = agg.ingest({
    rootRunId: 'root-1',
    runId: 'child-2',
    generation: 1,
    seq: 1,
    state: 'working',
    summary: 'Running tests',
  });
  assert.equal(r2.accepted, true);
  assert.equal(r2.flushed, false);
  assert.equal(r2.deadline, 11_500, 'fixed deadline must never slide forward');
  assert.equal(clock.activeTimerCount(), 1);

  // Advance another 500ms (t=11_400) — still before 11_500, third working merges into same batch
  clock.advance(500);
  const r3 = agg.ingest({
    rootRunId: 'root-1',
    runId: 'child-1',
    generation: 1,
    seq: 2,
    state: 'working',
    summary: 'Editing file',
  });
  assert.equal(r3.accepted, true);
  assert.equal(r3.flushed, false);
  assert.equal(r3.deadline, 11_500);
  assert.equal(batches.length, 0);
  assert.equal(agg.getPendingBatch('root-1')?.facts.length, 3);

  // Advance final 100ms to exact deadline (t=11_500) -> single flush with all 3 raw facts
  clock.advance(100);
  assert.equal(batches.length, 1);
  assert.equal(batches[0].reason, 'deadline');
  assert.equal(batches[0].firstAcceptedAt, 10_000);
  assert.equal(batches[0].deadline, 11_500);
  assert.equal(batches[0].flushedAt, 11_500);
  assert.equal(batches[0].facts.length, 3);
  assert.deepEqual(
    batches[0].facts.map((f) => f.summary),
    ['Indexing repository', 'Running tests', 'Editing file'],
  );

  // Parent reads raw settled facts directly without a second debounce layer
  const raw = agg.getRawSettledFacts('root-1');
  assert.equal(raw.length, 3);
  assert.equal(raw[0].runId, 'child-1');
  assert.equal(raw[1].runId, 'child-2');
  assert.equal(raw[2].seq, 2);

  // Out-of-order stale working seq for same (runId, generation) is rejected
  const stale = agg.ingest({
    rootRunId: 'root-1',
    runId: 'child-1',
    generation: 1,
    seq: 1,
    state: 'working',
    summary: 'Stale earlier step',
  });
  assert.equal(stale.accepted, false);
  assert.equal(stale.code, 'stale_seq');

  agg.close();
});

test('brief-aggregator flushes needs_you and final immediately, cancelling pending timers', () => {
  const clock = createFakeClock(20_000);
  /** @type {any[]} */
  const batches = [];
  const agg = createBriefAggregator({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onFlush: (batch) => batches.push(batch),
  });

  agg.ingest({ rootRunId: 'root-a', runId: 'c1', generation: 1, seq: 1, state: 'working', summary: 'Working' });
  assert.equal(clock.activeTimerCount(), 1);
  assert.equal(batches.length, 0);

  clock.advance(200);
  const ny = agg.ingest({
    rootRunId: 'root-a',
    runId: 'c1',
    generation: 1,
    seq: 2,
    state: 'needs_you',
    decisionId: 'dec-approve-1',
    revision: 1,
    summary: 'Approve migration?',
  });
  assert.equal(ny.accepted, true);
  assert.equal(ny.flushed, true);
  assert.equal(clock.activeTimerCount(), 0, 'pending timer must be cancelled on needs_you flush');
  assert.equal(batches.length, 1);
  assert.equal(batches[0].reason, 'needs_you');
  assert.equal(batches[0].facts.length, 2);

  // Next working starts a new fixed window, then final flushes immediately
  clock.advance(100);
  agg.ingest({ rootRunId: 'root-a', runId: 'c2', generation: 1, seq: 1, state: 'working', summary: 'c2 step' });
  assert.equal(clock.activeTimerCount(), 1);
  clock.advance(50);
  const fin = agg.ingest({
    rootRunId: 'root-a',
    runId: 'c2',
    generation: 1,
    seq: 2,
    state: 'final',
    outcome: 'succeeded',
    disposition: 'completed',
    summary: 'c2 done',
    artifacts: [{ path: 'report.md' }],
  });
  assert.equal(fin.accepted, true);
  assert.equal(fin.flushed, true);
  assert.equal(clock.activeTimerCount(), 0, 'pending timer must be cancelled on final flush');
  assert.equal(batches.length, 2);
  assert.equal(batches[1].reason, 'final');
  assert.equal(batches[1].facts.at(-1).artifacts[0].path, 'report.md');

  agg.close();
});

test('brief-aggregator enforces final absorbing state per (runId, generation) and unresolved mandatory needs_you guard', () => {
  const clock = createFakeClock(30_000);
  const agg = createBriefAggregator({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  // Open mandatory needs_you on (run-x, gen=1)
  const ny = agg.ingest({
    rootRunId: 'root-guard',
    runId: 'run-x',
    generation: 1,
    seq: 1,
    state: 'needs_you',
    decisionId: 'dec-mandatory-1',
    revision: 1,
    summary: 'Need confirmation to deploy',
  });
  assert.equal(ny.accepted, true);
  assert.equal(agg.getOpenDecisions('root-guard').length, 1);

  // Presenting to user satisfies turn-stopping presentation but MUST NOT unblock child final(succeeded)
  agg.markDecisionPresented('dec-mandatory-1');
  assert.equal(agg.getUnpresentedDecisions('root-guard').length, 0);
  assert.equal(agg.getOpenDecisions('root-guard').length, 1);

  const blockedFinal = agg.ingest({
    rootRunId: 'root-guard',
    runId: 'run-x',
    generation: 1,
    seq: 2,
    state: 'final',
    outcome: 'succeeded',
    summary: 'Claimed success without decision resolution',
  });
  assert.equal(blockedFinal.accepted, false);
  assert.equal(blockedFinal.code, 'unresolved_mandatory_decision');
  assert.deepEqual(blockedFinal.openDecisionIds, ['dec-mandatory-1']);
  assert.equal(agg.isFinalized('run-x', 1), false, 'rejected final must not enter absorbing state');

  // Non-success final (failed/cancelled) IS allowed even with open decision on another run
  agg.ingest({
    rootRunId: 'root-guard',
    runId: 'run-fail',
    generation: 1,
    seq: 1,
    state: 'needs_you',
    decisionId: 'dec-fail-1',
    summary: 'Wait on user',
  });
  const failedFinal = agg.ingest({
    rootRunId: 'root-guard',
    runId: 'run-fail',
    generation: 1,
    seq: 2,
    state: 'final',
    outcome: 'cancelled',
    summary: 'Cancelled by user',
  });
  assert.equal(failedFinal.accepted, true);
  assert.equal(agg.isFinalized('run-fail', 1), true);

  // Resolving mandatory decision unblocks final(succeeded)
  const resolved = agg.resolveDecision('dec-mandatory-1', { action: 'approve' });
  assert.equal(resolved.resolved, true);
  const okFinal = agg.ingest({
    rootRunId: 'root-guard',
    runId: 'run-x',
    generation: 1,
    seq: 3,
    state: 'final',
    outcome: 'succeeded',
    summary: 'Deploy complete',
  });
  assert.equal(okFinal.accepted, true);
  assert.equal(agg.isFinalized('run-x', 1), true);

  // Absorbing state drops late working, duplicate final, and late needs_you for same (run-x, gen=1)
  const lateWorking = agg.ingest({
    rootRunId: 'root-guard',
    runId: 'run-x',
    generation: 1,
    seq: 4,
    state: 'working',
    summary: 'Late progress',
  });
  assert.equal(lateWorking.accepted, false);
  assert.equal(lateWorking.code, 'final_absorbed');

  const dupFinal = agg.ingest({
    rootRunId: 'root-guard',
    runId: 'run-x',
    generation: 1,
    seq: 5,
    state: 'final',
    outcome: 'succeeded',
    summary: 'Duplicate final',
  });
  assert.equal(dupFinal.accepted, false);
  assert.equal(dupFinal.code, 'final_absorbed');

  // Higher generation (gen=2) and new runId are accepted normally
  const nextGen = agg.ingest({
    rootRunId: 'root-guard',
    runId: 'run-x',
    generation: 2,
    seq: 1,
    state: 'working',
    summary: 'Retry generation 2',
  });
  assert.equal(nextGen.accepted, true);

  const newRun = agg.ingest({
    rootRunId: 'root-guard',
    runId: 'run-y',
    generation: 1,
    seq: 1,
    state: 'final',
    outcome: 'succeeded',
    summary: 'Independent child run',
  });
  assert.equal(newRun.accepted, true);

  agg.close();
});

test('turn-stopping-gate intercepts compaction NOTES.md obligation and converges at 3-intercept cap and deadline', () => {
  assert.equal(MAX_TURN_STOPPING_INTERCEPTS, 3);
  assert.equal(DEFAULT_TURN_STOPPING_DEADLINE_MS, 15_000);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-whale-turn-gate-'));
  try {
    const memoryService = createMemoryService({ metaRoot: path.join(root, '_meta') });
    memoryService.recordCompaction({ botId: 'bot-1', sessionId: 'sess-1', compactionGeneration: 2 });

    const clock = createFakeClock(50_000);
    const agg = createBriefAggregator({ now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    const gate = createTurnStoppingGate({ now: clock.now });
    const runtime = { memoryService, briefAggregator: agg };
    const resolved = { bot: { id: 'bot-1' }, sessionId: 'sess-1' };

    /** @type {any[]} */
    const recordedFacts = [];
    const makePayload = (turn = 1, deadlineMs = clock.now() + 10_000) => ({
      turn,
      signal: new AbortController().signal,
      turnEnds: {
        maxIntercepts: 3,
        deadlineMs,
        requestIntercept(fact) {
          recordedFacts.push(fact);
          return { accepted: true };
        },
      },
    });

    // Intercept #1 freezes compaction obligation ID
    const r1 = gate.evaluate(makePayload(1), { runtime, resolved, sessionId: 'sess-1' });
    assert.equal(r1.intercepted, true);
    assert.equal(r1.interceptCount, 1);
    assert.equal(r1.submission.mode, 'turnEnds.requestIntercept');
    assert.deepEqual(r1.fact.obligationIds, ['compaction:notes-read:bot-1:sess-1:gen-2']);
    assert.equal(r1.fact.phase, 'compaction-recovery');

    // Adding a new unpresented needs_you after intercept #1 MUST NOT expand frozen set or reset cap
    agg.ingest({
      rootRunId: 'sess-1',
      runId: 'child-late',
      generation: 1,
      seq: 1,
      state: 'needs_you',
      decisionId: 'dec-late',
      summary: 'Late child decision',
    });

    const r2 = gate.evaluate(makePayload(1), { runtime, resolved, sessionId: 'sess-1' });
    assert.equal(r2.intercepted, true);
    assert.equal(r2.interceptCount, 2);
    assert.deepEqual(r2.fact.obligationIds, ['compaction:notes-read:bot-1:sess-1:gen-2'], 'frozen obligation set must not expand');

    const r3 = gate.evaluate(makePayload(1), { runtime, resolved, sessionId: 'sess-1' });
    assert.equal(r3.intercepted, true);
    assert.equal(r3.interceptCount, 3);

    // 4th attempt hits hard 3-intercept cap: MUST STILL submit structured fact to host collector
    // so ReactLoopAgent's TurnStoppingConvergenceGate commits `incomplete` instead of `completed`!
    const r4 = gate.evaluate(makePayload(1), { runtime, resolved, sessionId: 'sess-1' });
    assert.equal(r4.intercepted, false);
    assert.equal(r4.reportedForIncomplete, true);
    assert.equal(r4.reason, 'max_intercepts_reached');
    assert.equal(r4.incomplete, true);
    assert.equal(recordedFacts.length, 4, '4th check with unmet obligation must still report requestIntercept so host commits incomplete');
    assert.deepEqual(recordedFacts[3].obligationIds, ['compaction:notes-read:bot-1:sess-1:gen-2']);

    // Clearing NOTES.md obligation allows turn 2 to end once late decision is presented (and emits zero requestIntercept)
    memoryService.markNotesRead({ botId: 'bot-1', sessionId: 'sess-1', compactionGeneration: 2 });
    const countBeforeClear = recordedFacts.length;
    const turn1Cleared = gate.evaluate(makePayload(1), { runtime, resolved, sessionId: 'sess-1' });
    assert.equal(turn1Cleared.intercepted, false);
    assert.equal(turn1Cleared.incomplete, false);
    assert.equal(turn1Cleared.reason, 'frozen_obligations_satisfied');
    assert.equal(recordedFacts.length, countBeforeClear, 'satisfied obligation must not report requestIntercept');

    const turn2Blocked = gate.evaluate(makePayload(2), { runtime, resolved, sessionId: 'sess-1' });
    assert.equal(turn2Blocked.intercepted, true);
    assert.deepEqual(turn2Blocked.fact.obligationIds, ['needs-you:decision:dec-late']);
    assert.equal(turn2Blocked.fact.phase, 'needs-you-presentation');

    agg.markDecisionPresented('dec-late');
    const turn2Clear = gate.evaluate(makePayload(2), { runtime, resolved, sessionId: 'sess-1' });
    assert.equal(turn2Clear.intercepted, false);
    assert.equal(turn2Clear.reason, 'frozen_obligations_satisfied');

    // Deadline expiry STILL reports remaining unmet obligations to host collector so host commits `incomplete`
    memoryService.recordCompaction({ botId: 'bot-1', sessionId: 'sess-1', compactionGeneration: 3 });
    const lockedDeadline = clock.now() + 10_000;
    const d1 = gate.evaluate(makePayload(3, lockedDeadline), { runtime, resolved, sessionId: 'sess-1' });
    assert.equal(d1.intercepted, true);
    const beforeDeadlineExpiry = recordedFacts.length;
    clock.advance(10_000);
    const d2 = gate.evaluate(makePayload(3, lockedDeadline), { runtime, resolved, sessionId: 'sess-1' });
    assert.equal(d2.intercepted, false);
    assert.equal(d2.reportedForIncomplete, true);
    assert.equal(d2.reason, 'deadline_exceeded');
    assert.equal(d2.incomplete, true);
    assert.equal(recordedFacts.length, beforeDeadlineExpiry + 1, 'expired deadline with unmet obligation must still report requestIntercept');

    // Already-expired absolute host deadlineMs on first check reports remaining fact for host `incomplete`
    const beforeFirstExpired = recordedFacts.length;
    const expiredFirst = gate.evaluate(makePayload(4, clock.now() - 1), { runtime, resolved, sessionId: 'sess-1' });
    assert.equal(expiredFirst.intercepted, false);
    assert.equal(expiredFirst.reportedForIncomplete, true);
    assert.equal(expiredFirst.reason, 'deadline_exceeded');
    assert.equal(expiredFirst.incomplete, true);
    assert.equal(recordedFacts.length, beforeFirstExpired + 1);

    // Legacy agent.steer path (no requestIntercept collector) MUST stop steering at 3-intercept cap
    /** @type {any[]} */
    const legacySteers = [];
    const makeLegacyPayload = (turn) => ({
      turn,
      signal: new AbortController().signal,
      agent: { steer(msg) { legacySteers.push(msg); } },
    });
    for (let i = 0; i < 3; i += 1) {
      const lr = gate.evaluate(makeLegacyPayload(5), { runtime, resolved, sessionId: 'sess-1' });
      assert.equal(lr.intercepted, true);
    }
    const lr4 = gate.evaluate(makeLegacyPayload(5), { runtime, resolved, sessionId: 'sess-1' });
    assert.equal(lr4.intercepted, false);
    assert.equal(lr4.reportedForIncomplete, false);
    assert.equal(lr4.reason, 'max_intercepts_reached');
    assert.equal(legacySteers.length, 3, 'legacy steer must stop after 3 intercepts');

    agg.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('installBotPromptAndTurnHooks wires agent/turn-stopping (Wave 4 & legacy) and runtime exposes briefAggregator while keeping bot-quiet-result compat', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-whale-wire-'));
  const rt = createBotsRuntime({ dshHome: root, enableSchedulers: false, enableFolderWatcher: false, autoRecovery: false });
  try {
    assert.equal(typeof rt.briefAggregator?.ingest, 'function');
    assert.equal(rt.briefAggregator.windowMs, 1500);

    const handle = openBotsDatabase({ dshHome: root });
    try {
      handle.bots.insertBot({
        id: 'bot-wire',
        folder: 'wire',
        name: 'WireBot',
        chatSessionId: 'wire-sess-1',
      }, 100);
    } finally {
      handle.close();
    }

    rt.memoryService.recordCompaction({ botId: 'bot-wire', sessionId: 'wire-sess-1', compactionGeneration: 1 });

    /** @type {Map<string, Function[]>} */
    const listeners = new Map();
    const ctx = {
      on(name, fn) {
        const list = listeners.get(name) ?? [];
        list.push(fn);
        listeners.set(name, list);
        return () => {
          const cur = listeners.get(name);
          if (cur) listeners.set(name, cur.filter((f) => f !== fn));
        };
      },
      emit(name, ...args) {
        for (const fn of [...(listeners.get(name) ?? [])]) fn(...args);
      },
    };

    const dispose = installBotPromptAndTurnHooks(ctx, () => rt);
    try {
      // 1) Wave 4 turnEnds.requestIntercept path
      /** @type {any[]} */
      const wave4Facts = [];
      ctx.emit('agent/turn-stopping', {
        agent: { id: 'wire-sess-1', session: { id: 'wire-sess-1', header: {} } },
        turn: 1,
        signal: new AbortController().signal,
        turnEnds: {
          maxIntercepts: 3,
          requestIntercept(fact) {
            wave4Facts.push(fact);
          },
        },
      });
      assert.equal(wave4Facts.length, 1);
      assert.equal(wave4Facts[0].phase, 'compaction-recovery');
      assert.match(wave4Facts[0].obligationIds[0], /^compaction:notes-read:bot-wire:wire-sess-1:gen-1$/);

      // 2) Legacy host steer path (no turnEnds)
      /** @type {any[]} */
      const steered = [];
      ctx.emit('agent/turn-stopping', {
        agent: {
          id: 'wire-sess-1',
          session: { id: 'wire-sess-1', header: {} },
          steer(msg) { steered.push(msg); },
        },
        turn: 2,
        signal: new AbortController().signal,
      });
      assert.equal(steered.length, 1);
      assert.equal(steered[0].source.kind, 'dsh-bots:turn-stopping-gate');
    } finally {
      dispose();
    }

    // Backward compatibility with bot-quiet-result.js
    assert.equal(BOT_QUIET_MARKER, 'NO_REPLY');
    assert.equal(isStrictlyQuietResult('NO_REPLY'), true);
    assert.deepEqual(normalizeQuietDelivery('Real update\nNO_REPLY'), { quiet: false, text: 'Real update' });
  } finally {
    rt.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
