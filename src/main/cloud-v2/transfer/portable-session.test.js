'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { packSession, unpackSession, resolveDestinationModel } = require('./portable-session');
const { encodeWorkspace } = require('./portable-workspace');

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

test('resolveDestinationModel deterministically selects exact, unique suffix, default, or first model', () => {
  const models = ['openai/gpt-4o', 'deepseek-official/deepseek-chat', 'anthropic/claude-3-7'];
  assert.deepEqual(
    resolveDestinationModel({ provider: 'openai', model: 'gpt-4o' }, models, 'deepseek-official/deepseek-chat'),
    { selection: { provider: 'openai', model: 'gpt-4o' }, remapped: false },
  );
  assert.deepEqual(
    resolveDestinationModel({ provider: 'local-ollama', model: 'deepseek-chat' }, models, 'openai/gpt-4o'),
    { selection: { provider: 'deepseek-official', model: 'deepseek-chat' }, remapped: true },
  );
  assert.deepEqual(
    resolveDestinationModel({ provider: 'local', model: 'nonexistent' }, models, 'anthropic/claude-3-7'),
    { selection: { provider: 'anthropic', model: 'claude-3-7' }, remapped: true },
  );
  assert.deepEqual(
    resolveDestinationModel({ provider: 'local', model: 'nonexistent' }, models, null),
    { selection: { provider: 'openai', model: 'gpt-4o' }, remapped: true },
  );
  assert.equal(resolveDestinationModel({ provider: 'local', model: 'x' }, [], null), null);
});

test('packSession with targetModel appends synthetic model/selection and increments both throughSeq and eventsDigest.lastSeq', () => {
  const src = compactedLog([1, 3]);
  const packed = packSession(src, {
    ...options,
    targetModel: { provider: 'wisle-cloud', model: 'deepseek-v3' },
  });
  assert.equal(packed.throughSeq, 5, 'throughSeq must advance by 1 for appended synthetic model/selection');
  assert.equal(packed.bundle.manifest.eventsDigest.lastSeq, 5, 'manifest.eventsDigest.lastSeq must match throughSeq');
  assert.deepEqual(packed.selection, { provider: 'wisle-cloud', model: 'deepseek-v3' });
  const { snapshot } = unpackSession({ ...scope, ...packed.bundle, tailSeq: 5, rootDigest: packed.rootDigest }, scope);
  const events = snapshot.session.jsonl.trim().split('\n').map((r) => JSON.parse(r));
  assert.equal(events.length, 6);
  assert.equal(events[5].seq, 5);
  assert.equal(events[5].type, 'model/selection');
  assert.deepEqual(events[5].data, { provider: 'wisle-cloud', model: 'deepseek-v3' });
});

test('encodeWorkspace surfaces offending file paths when secret scanning blocks a transfer', () => {
  const workspace = {
    entries: [
      { path: 'src/ok.js', mode: 0o644, contentBase64: Buffer.from('export const x = 1;\n').toString('base64') },
      { path: 'config/leaked.js', mode: 0o644, contentBase64: Buffer.from('const key = "AKIAIOSFODNN7EXAMPLE";\n').toString('base64') },
    ],
  };
  assert.throws(
    () => encodeWorkspace(workspace, 'op-secret'),
    (err) => err
      && err.code === 'SECRET_SCAN_BLOCKED'
      && err.message.includes('config/leaked.js')
      && Array.isArray(err.offendingPaths)
      && err.offendingPaths.includes('config/leaked.js'),
  );
});

test('P2: packSession assigns destination default model to a blank session in a single pass without throwing MODEL_SELECTION_UNAVAILABLE', () => {
  const blankEvents = [
    { seq: 0, time: 10, type: 'user/message', surfaceOp: 'append', data: { text: 'Hello blank session' } },
  ];
  const blankSnapshot = {
    session: {
      sessionId: scope.sessionId,
      throughSeq: 0,
      jsonl: blankEvents.map((e) => JSON.stringify(e)).join('\n') + '\n',
    },
  };
  // Direct packSession without catalog still rejects blank session
  assert.throws(() => packSession(blankSnapshot, options), { code: 'MODEL_SELECTION_UNAVAILABLE' });

  // Single-pass packSession with availableModelIds assigns defaultModelId cleanly
  const packed = packSession(blankSnapshot, {
    ...options,
    availableModelIds: ['wisle-cloud/deepseek-r1', 'wisle-cloud/deepseek-v3'],
    defaultModelId: 'wisle-cloud/deepseek-v3',
  });
  assert.deepEqual(packed.selection, { provider: 'wisle-cloud', model: 'deepseek-v3' });
  assert.equal(packed.throughSeq, 1);
  assert.equal(packed.bundle.manifest.eventsDigest.lastSeq, 1);
  const { snapshot } = unpackSession({ ...scope, ...packed.bundle, tailSeq: 1, rootDigest: packed.rootDigest }, scope);
  const events = snapshot.session.jsonl.trim().split('\n').map((r) => JSON.parse(r));
  assert.equal(events.length, 2);
  assert.equal(events[1].type, 'model/selection');
  assert.deepEqual(events[1].data, { provider: 'wisle-cloud', model: 'deepseek-v3' });
});
