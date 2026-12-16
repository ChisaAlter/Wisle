import assert from 'node:assert/strict';
import test from 'node:test';
import { conversationTurns, readHistoricalTurn } from './turn-outline.js';

function user(seq) {
  return { event: { type: 'user/message', seq, data: {
    id: `u${seq}`, source: { kind: 'user' }, content: [{ type: 'text', text: `提问 ${seq}` }],
  } } };
}

test('turn anchors require a loaded start and a visible user message inside the same turn', () => {
  const outline = [{ seq: 10 }, { seq: 20 }, { seq: 30 }, { seq: 40 }];
  const turns = conversationTurns([user(14), user(21), user(41)], outline);
  assert.deepEqual(turns.map((entry) => entry.key), ['', 'user:u21', '', 'user:u41']);
  assert.deepEqual(turns.map((entry) => entry.beforeSeq), [20, 30, 40, undefined]);
});

test('old hosts without an outline can navigate loaded raw events and projected messages', () => {
  const events = [
    user(2),
    { seqStart: 3, item: { type: 'assistant_message', text: '回答' } },
    { seqStart: 4, item: { type: 'user_message', messageId: 'second', text: '第二轮' } },
  ];
  assert.deepEqual(conversationTurns(events), [
    { prompt: '提问 2', response: '回答', key: 'user:u2' },
    { prompt: '第二轮', response: '', key: 'user:second' },
  ]);
});

test('older pages are read backwards and folded forwards within exclusive turn boundaries', async () => {
  const requested = [];
  const rows = await readHistoricalTurn({ seq: 30, beforeSeq: 90 }, async (before) => {
    requested.push(before);
    const events = before === 90 ? [user(67), user(80), user(90)] : [user(25), user(32), user(67)];
    return { events, hasMore: true };
  });
  assert.deepEqual(requested, [90, 67]);
  assert.deepEqual(rows.map((row) => row.id), ['u32', 'u67', 'u80']);
});

test('a host whose first visible seq is 1 needs no additional request for turn 0', async () => {
  const rows = await readHistoricalTurn({ seq: 0 }, async (before) => {
    assert.equal(before, undefined);
    return { events: [user(1)], hasMore: false };
  });
  assert.equal(rows[0].text, '提问 1');
});

test('missing pages, a stalled cursor and a turn with no visible rows fail explicitly', async () => {
  const target = { seq: 10, beforeSeq: 20 };
  for (const events of [[], [user(20)], [user(9)]]) {
    await assert.rejects(readHistoricalTurn(target, async () => ({ events, hasMore: true })), /该轮/);
  }
});
