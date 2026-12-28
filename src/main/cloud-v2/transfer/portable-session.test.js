'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { packSession, unpackSession } = require('./portable-session');

const scope = { spaceId: 'room', sessionId: 'session', scoped: true };
const options = { spaceId: scope.spaceId, opId: 'switch', nowMs: 1000 };

function compactedLog(citations, endSeq = 3) {
  const events = [
    { type: 'model/selection', data: { provider: 'deepseek-official', model: 'deepseek-flash' } },
    { type: 'user/message', surfaceOp: { kind: 'append' }, data: { text: 'First' } },
    { type: 'session/title', data: { title: 'Heading' } },
    { type: 'assistant/message', surfaceOp: 'append', data: { text: 'Second' } },
    { type: 'developer/message', data: { text: 'Summary' },
      surfaceOp: { op: 'replace', startSeq: 1, endSeq }, sourceEventSeqs: citations },
  ];
  const jsonl = events.map((row, seq) => JSON.stringify({ ...row, seq, time: 10 + seq })).join('\n') + '\n';
  return { session: { sessionId: scope.sessionId, throughSeq: events.length - 1, jsonl } };
}

test('session transfer preserves compaction boundaries, references and log-only events', () => {
  const packed = packSession(compactedLog([1, 3]), options);
  const { snapshot } = unpackSession({ ...scope, ...packed.bundle, tailSeq: 4, rootDigest: packed.rootDigest }, scope);
  const events = snapshot.session.jsonl.trim().split('\n').map(row => JSON.parse(row));
  assert.equal(events.length, 5);
  assert.equal(events[1].surfaceOp, 'append');
  assert.equal(events[2].type, 'session/title');
  assert.deepEqual(events[4].sourceEventSeqs, [1, 3]);
  assert.deepEqual(events[4].surfaceOp, { op: 'replace', startSeq: 1, endSeq: 3 });
});

test('damaged compaction cannot be sealed or silently turned into an ordinary message', () => {
  for (const citations of [undefined, [], [3], [1], [1, 1, 3], [1, 3, 4], [1, 3, 5]]) {
    assert.throws(() => packSession(compactedLog(citations), options));
  }
  assert.throws(() => packSession(compactedLog([1, 2], 2), options), /replacement/);
});
