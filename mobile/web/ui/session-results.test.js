import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionResults } from './session-results.js';

function feed() {
  const results = createSessionResults();
  const notices = [];
  const record = (id, label) => notices.push([id, label]);
  return {
    ...results,
    notices,
    snapshot: (...items) => results.apply({ type: 'host/session-status-baseline', items }, record),
    change: (state) => results.apply({ type: 'host/session-unread-changed', state }, record),
  };
}

test('a first snapshot is silent, reconnect only announces missed turns and retires removed sessions', () => {
  const status = feed();
  const old = { sessionId: 'a', completedTurn: 3, readTurn: 2 };
  const read = { sessionId: 'b', completedTurn: 1, readTurn: 1 };
  status.snapshot(old, read);
  assert.deepEqual([...status.unread], ['a']);
  assert.equal(status.acknowledgeableTurn('a'), 3);
  assert.deepEqual(status.notices, []);
  const failed = { ...old, completedTurn: 4, failed: true };
  status.snapshot(failed, read);
  status.snapshot(failed, read);
  status.change(failed);
  status.change(old);
  assert.deepEqual(status.notices, [['a', '执行失败']]);
  assert.equal(status.acknowledgeableTurn('a'), 4);
  status.snapshot(read);
  assert.equal(status.unread.size, 0);
  assert.deepEqual(status.notices.at(-1), ['a', '']);
});

test('a manual reminder stays unread and a desktop read dismisses a result once', () => {
  const status = feed();
  const item = { sessionId: 's', completedTurn: 7, readTurn: 7 };
  status.snapshot(item);
  status.change({ ...item, manualUnread: true });
  assert.equal(status.unread.has('s'), true);
  assert.equal(status.acknowledgeableTurn('s'), 0);
  assert.deepEqual(status.notices, []);
  status.change({ ...item, completedTurn: 8 });
  status.change({ ...item, completedTurn: 8, readTurn: 8 });
  status.change({ ...item, completedTurn: 8, readTurn: 8 });
  assert.deepEqual(status.notices, [['s', '本轮已完成'], ['s', '']]);
  assert.equal(status.unread.has('s'), false);
});

test('abnormal exits do not announce successful completion', () => {
  const status = feed();
  status.snapshot();
  for (const [index, endKind] of ['aborted', 'interrupted', 'blocked', 'max-tokens', 'unknown'].entries()) {
    status.change({ sessionId: 's', completedTurn: index + 1, endKind });
  }
  assert.deepEqual(status.notices.map(([, label]) => label),
    ['已停止', '执行中断', '执行受阻', '已达输出上限', '本轮未完成']);
});
