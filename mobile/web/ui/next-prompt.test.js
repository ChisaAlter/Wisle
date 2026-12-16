import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NEXT_PROMPT_DEBOUNCE_MS,
  createNextPromptController,
  isManagedComposer,
  turnSeqFromEvents,
} from './next-prompt.js';

function fakeTimers() {
  let nextId = 1;
  const scheduled = new Map();
  return {
    setTimer(fn, ms) {
      const id = nextId++;
      scheduled.set(id, { fn, ms });
      return id;
    },
    clearTimer(id) {
      scheduled.delete(id);
    },
    get count() {
      return scheduled.size;
    },
    lastDelay() {
      const entries = [...scheduled.values()];
      return entries.length ? entries[entries.length - 1].ms : null;
    },
    flushAll() {
      const entries = [...scheduled.entries()];
      scheduled.clear();
      for (const [, entry] of entries) entry.fn();
    },
  };
}

function flushMicrotasks() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function baseSnapshot(overrides = {}) {
  return {
    sessionId: 'sess-1',
    epoch: 1,
    client: { id: 'client-1' },
    enabled: true,
    running: false,
    eligible: true,
    draftBlank: true,
    sourceSeq: 8,
    ...overrides,
  };
}

test('isManagedComposer detects managed presentation on session values or row projections', () => {
  assert.equal(isManagedComposer(null, null), false);
  assert.equal(isManagedComposer({ projections: { values: { presentation: { owner: 'dsh-whale:assistant' } } } }), false);
  assert.equal(
    isManagedComposer({ projections: { values: { presentation: { owner: 'dsh-whale:task', composer: 'managed' } } } }),
    true,
  );
  assert.equal(
    isManagedComposer({ projections: { values: { sessionListMetadata: { presentation: { composer: 'managed' } } } } }),
    true,
  );
  assert.equal(
    isManagedComposer({ sessionId: 's1' }, { presentation: { composer: 'managed' } }),
    true,
  );
});

test('turnSeqFromEvents tracks meaningful turn events and ignores next-prompt audit events', () => {
  assert.equal(turnSeqFromEvents([]), 0);
  const events = [
    { event: { seq: 5, type: 'user/message' } },
    { event: { seq: 8, type: 'turn/end' } },
    { event: { seq: 9, type: 'conversation/next-prompt-request' } },
  ];
  assert.equal(turnSeqFromEvents(events), 8);
  assert.equal(turnSeqFromEvents([...events, { event: { seq: 10, type: 'turn/end' } }]), 10);
});

test('debounces ~180ms, caches per {sessionId, seq}, hides on typing and re-shows on clear without re-fetching', async () => {
  const timers = fakeTimers();
  const calls = [];
  let updates = 0;
  const controller = createNextPromptController({
    fetchNextPrompt: async (_client, sessionId) => {
      calls.push(sessionId);
      return { turn: 2, seq: 8, text: '  继续运行单元测试  ' };
    },
    onUpdate: () => { updates += 1; },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  // Initial idle empty draft schedules debounced fetch.
  assert.equal(controller.sync(baseSnapshot()), null);
  assert.equal(timers.count, 1);
  assert.equal(timers.lastDelay(), NEXT_PROMPT_DEBOUNCE_MS);
  assert.equal(calls.length, 0);

  // Typing before debounce fires cancels the pending fetch.
  assert.equal(controller.sync(baseSnapshot({ draftBlank: false })), null);
  assert.equal(timers.count, 0);
  timers.flushAll();
  await flushMicrotasks();
  assert.equal(calls.length, 0);

  // Clearing draft schedules debounce again; once settled, fetches and notifies.
  assert.equal(controller.sync(baseSnapshot({ draftBlank: true })), null);
  assert.equal(timers.count, 1);
  timers.flushAll();
  await flushMicrotasks();
  assert.deepEqual(calls, ['sess-1']);
  assert.equal(updates, 1);

  // Visible immediately from cache.
  assert.deepEqual(controller.sync(baseSnapshot()), {
    sessionId: 'sess-1',
    seq: 8,
    text: '继续运行单元测试',
  });

  // Typing hides the pill without clearing cache.
  assert.equal(controller.sync(baseSnapshot({ draftBlank: false })), null);

  // Clearing draft re-shows immediately with ZERO additional RPCs.
  assert.deepEqual(controller.sync(baseSnapshot({ draftBlank: true })), {
    sessionId: 'sess-1',
    seq: 8,
    text: '继续运行单元测试',
  });
  assert.equal(calls.length, 1);
  assert.equal(timers.count, 0);
});

test('accept and dismiss settle {sessionId, seq} so clearing draft does not re-show until a new turn', async () => {
  const timers = fakeTimers();
  let replySeq = 8;
  let replyText = 'First suggestion';
  const calls = [];
  const controller = createNextPromptController({
    fetchNextPrompt: async (_client, sessionId) => {
      calls.push(sessionId);
      return { turn: 2, seq: replySeq, text: replyText };
    },
    onUpdate: () => {},
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  controller.sync(baseSnapshot({ sourceSeq: 8 }));
  timers.flushAll();
  await flushMicrotasks();
  assert.equal(controller.sync(baseSnapshot({ sourceSeq: 8 }))?.text, 'First suggestion');

  // Accept -> even if draft is later cleared, it never re-shows for seq 8.
  controller.accept('sess-1', 8);
  assert.equal(controller.sync(baseSnapshot({ sourceSeq: 8, draftBlank: false })), null);
  assert.equal(controller.sync(baseSnapshot({ sourceSeq: 8, draftBlank: true })), null);
  assert.equal(calls.length, 1);

  // New turn starts (running=true) -> invalidates cache; then settles at seq 14 -> fetches fresh suggestion.
  assert.equal(controller.sync(baseSnapshot({ running: true, sourceSeq: 12 })), null);
  replySeq = 14;
  replyText = 'Second suggestion';
  assert.equal(controller.sync(baseSnapshot({ running: false, sourceSeq: 14 })), null);
  timers.flushAll();
  await flushMicrotasks();
  assert.equal(calls.length, 2);
  assert.equal(controller.sync(baseSnapshot({ sourceSeq: 14 }))?.text, 'Second suggestion');

  // Dismiss -> hidden permanently for seq 14 even across typing/clearing.
  controller.dismiss('sess-1', 14);
  assert.equal(controller.sync(baseSnapshot({ sourceSeq: 14 })), null);
  assert.equal(controller.sync(baseSnapshot({ sourceSeq: 14, draftBlank: false })), null);
  assert.equal(controller.sync(baseSnapshot({ sourceSeq: 14, draftBlank: true })), null);
  assert.equal(calls.length, 2);
});

test('suppresses fetch when disabled or ineligible and discards stale responses after session switch', async () => {
  const timers = fakeTimers();
  let resolveFetch;
  const calls = [];
  let updates = 0;
  const controller = createNextPromptController({
    fetchNextPrompt: (_client, sessionId) => {
      calls.push(sessionId);
      return new Promise((resolve) => { resolveFetch = resolve; });
    },
    onUpdate: () => { updates += 1; },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  assert.equal(controller.sync(baseSnapshot({ enabled: false })), null);
  assert.equal(controller.sync(baseSnapshot({ eligible: false })), null);
  assert.equal(timers.count, 0);

  // Start fetch for sess-1, then switch to sess-2 before response arrives.
  controller.sync(baseSnapshot({ sessionId: 'sess-1', epoch: 1 }));
  timers.flushAll();
  assert.deepEqual(calls, ['sess-1']);

  controller.sync(baseSnapshot({ sessionId: 'sess-2', epoch: 2, eligible: false }));
  resolveFetch({ turn: 1, seq: 8, text: 'Stale suggestion' });
  await flushMicrotasks();

  assert.equal(updates, 0);
  assert.equal(controller.sync(baseSnapshot({ sessionId: 'sess-2', epoch: 2, eligible: false })), null);
});
