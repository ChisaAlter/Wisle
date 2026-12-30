import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fetchOlderTimeline,
  mergeOlderEntries,
  resolveLogAnchor,
  timelinePageInfo,
} from './timeline.js';

test('timelinePageInfo extracts the older edge and requires a usable cursor', () => {
  assert.deepEqual(
    timelinePageInfo({ startCursor: { epoch: 'e1', seq: 12 }, hasOlder: true }),
    { startCursor: { epoch: 'e1', seq: 12 }, hasOlder: true },
  );
  // hasOlder without a valid cursor cannot be paged — report done.
  assert.deepEqual(
    timelinePageInfo({ startCursor: null, hasOlder: true }),
    { startCursor: null, hasOlder: false },
  );
  assert.deepEqual(
    timelinePageInfo({ startCursor: { epoch: 'e1', seq: -1 }, hasOlder: true }),
    { startCursor: null, hasOlder: false },
  );
  assert.deepEqual(timelinePageInfo(undefined), { startCursor: null, hasOlder: false });
});

test('fetchOlderTimeline requests the before-window with the cursor', async () => {
  const calls = [];
  const client = {
    async fetchAgentTimeline(agentId, options) {
      calls.push([agentId, options]);
      return { entries: [], hasOlder: false, startCursor: null };
    },
  };
  await fetchOlderTimeline(client, 'a1', { epoch: 'e1', seq: 30 }, { limit: 50 });
  assert.deepEqual(calls, [['a1', {
    direction: 'before',
    cursor: { epoch: 'e1', seq: 30 },
    limit: 50,
    projection: 'projected',
  }]]);
});

test('fetchOlderTimeline rejects a missing cursor and surfaces payload errors', async () => {
  await assert.rejects(() => fetchOlderTimeline({}, 'a1', null), /没有更多历史记录/);
  const client = {
    async fetchAgentTimeline() {
      return { error: 'agent not loaded' };
    },
  };
  await assert.rejects(
    () => fetchOlderTimeline(client, 'a1', { epoch: 'e1', seq: 3 }),
    /agent not loaded/,
  );
});

test('mergeOlderEntries prepends and drops seq ranges already rendered', () => {
  const current = [
    { seqStart: 10, seqEnd: 10, item: { type: 'user_message', text: 'kept-current' } },
    { seqStart: 11, seqEnd: 12 },
  ];
  const older = [
    { seqStart: 8, seqEnd: 8 },
    { seqStart: 10, seqEnd: 10, item: { type: 'user_message', text: 'dup' } },
    { seqStart: 9, seqEnd: 9 },
  ];
  const merged = mergeOlderEntries(older, current);
  assert.deepEqual(merged.map((entry) => entry.seqStart), [8, 9, 10, 11]);
  // The newer projection wins on the duplicate seq.
  assert.equal(merged[2].item.text, 'kept-current');
});

test('mergeOlderEntries keeps keyless entries instead of hiding rows', () => {
  const merged = mergeOlderEntries([{ item: { type: 'error' } }], [{ seqStart: 5 }]);
  assert.equal(merged.length, 2);
});

test('resolveLogAnchor passes explicit anchors through', () => {
  assert.equal(resolveLogAnchor({ anchor: 'bottom', scrollTop: 0, scrollHeight: 900, clientHeight: 300 }), 'bottom');
  assert.equal(resolveLogAnchor({ anchor: 'preserve', scrollTop: 800, scrollHeight: 900, clientHeight: 300 }), 'preserve');
  assert.equal(resolveLogAnchor({ anchor: 'hold', scrollTop: 0, scrollHeight: 900, clientHeight: 300 }), 'hold');
});

test('resolveLogAnchor auto sticks to bottom only when already near it', () => {
  // Pinned exactly at the bottom.
  assert.equal(resolveLogAnchor({ scrollTop: 600, scrollHeight: 900, clientHeight: 300 }), 'bottom');
  // Within the slack threshold still counts as "at bottom".
  assert.equal(resolveLogAnchor({ scrollTop: 560, scrollHeight: 900, clientHeight: 300 }), 'bottom');
  // Reading history above the threshold must hold the position.
  assert.equal(resolveLogAnchor({ scrollTop: 120, scrollHeight: 900, clientHeight: 300 }), 'hold');
  assert.equal(resolveLogAnchor({ scrollTop: 551, scrollHeight: 900, clientHeight: 300, threshold: 48 }), 'hold');
});

test('resolveLogAnchor treats an empty or non-overflowing log as bottom', () => {
  assert.equal(resolveLogAnchor({ scrollTop: 0, scrollHeight: 0, clientHeight: 0 }), 'bottom');
  assert.equal(resolveLogAnchor({ scrollTop: 0, scrollHeight: 200, clientHeight: 300 }), 'bottom');
  assert.equal(resolveLogAnchor(), 'bottom');
});

test('a card can grow before the resize callback or a concurrent message render', () => {
  const grown = { previousScrollHeight: 13067, scrollHeight: 13347, clientHeight: 657 };
  assert.equal(resolveLogAnchor({ ...grown, scrollTop: 12362 }), 'bottom');
  assert.equal(resolveLogAnchor({ ...grown, scrollTop: 12361 }), 'hold');
  assert.equal(resolveLogAnchor({ ...grown, scrollTop: 12560 }), 'hold');
});

test('a brief height clamp can restore the old bottom without a user scroll', () => {
  const restored = { previousScrollHeight: 12865, scrollHeight: 13205, clientHeight: 657, clampedFrom: 12268 };
  assert.equal(resolveLogAnchor({ ...restored, scrollTop: 12268 }), 'bottom');
  assert.equal(resolveLogAnchor({ ...restored, scrollTop: 12268, clampedFrom: null }), 'hold');
  assert.equal(resolveLogAnchor({ ...restored, scrollTop: 12088 }), 'hold');
  assert.equal(resolveLogAnchor({ ...restored, scrollTop: 12410 }), 'hold');
});
