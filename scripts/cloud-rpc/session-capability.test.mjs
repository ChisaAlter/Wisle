import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertSessionCreationCalls,
  ensureBlankFromManifest,
  parseEnsureBlankEnv,
} from './session-capability.mjs';

test('ensureBlankFromManifest applies the runtime-probe capability formula and treats absent manifest as unsupported', () => {
  assert.equal(ensureBlankFromManifest(null), false);
  assert.equal(ensureBlankFromManifest(undefined), false);
  assert.equal(ensureBlankFromManifest([]), false);
  assert.equal(ensureBlankFromManifest({}), false);
  assert.equal(ensureBlankFromManifest({ capabilities: { ensureBlank: false }, adapters: [] }), false);
  assert.equal(ensureBlankFromManifest({ capabilities: { ensureBlank: true }, adapters: [] }), true);
  assert.equal(ensureBlankFromManifest({ capabilities: { ensureBlank: false }, adapters: ['session/ensureBlank'] }), true);
});

test('parseEnsureBlankEnv accepts only unset, 1 or 0 and fails closed on typos', () => {
  assert.equal(parseEnsureBlankEnv(undefined), undefined);
  assert.equal(parseEnsureBlankEnv(''), undefined);
  assert.equal(parseEnsureBlankEnv('1'), true);
  assert.equal(parseEnsureBlankEnv('0'), false);
  for (const bad of ['true', 'false', 'yes', '2', ' 1']) {
    assert.throws(() => parseEnsureBlankEnv(bad), /WISLE_IMAGE_ENSURE_BLANK/);
  }
});

test('legacy generation and undeclared/false ensureBlank require exact single probe plus single create fallback', () => {
  const ws = 'ws-1';
  for (const input of [
    { generation: 'legacy', ensureBlankSupported: true, workspaceId: ws },
    { generation: 'current', ensureBlankSupported: false, workspaceId: ws },
  ]) {
    assert.equal(
      assertSessionCreationCalls([['session/ensureBlank', ws], ['session/create', ws]], input),
      'fallback-create',
    );
    assert.throws(() => assertSessionCreationCalls([['session/ensureBlank', ws]], input), /Unexpected session creation/);
    assert.throws(
      () => assertSessionCreationCalls([['session/ensureBlank', ws], ['session/create', ws], ['session/create', ws]], input),
      /Unexpected session creation/,
    );
    assert.throws(() => assertSessionCreationCalls([['session/create', ws]], input), /Unexpected session creation/);
    assert.throws(
      () => assertSessionCreationCalls([['session/ensureBlank', ws], ['session/create', 'ws-other']], input),
      /Unexpected session creation/,
    );
  }
});

test('declared ensureBlank=true rejects fallback create and any duplicate call', () => {
  const ws = 'ws-1';
  const expected = { generation: 'current', ensureBlankSupported: true, workspaceId: ws };
  assert.equal(assertSessionCreationCalls([['session/ensureBlank', ws]], expected), 'native-ensureBlank');
  assert.throws(() => assertSessionCreationCalls([['session/ensureBlank', ws], ['session/create', ws]], expected), /Unexpected session creation/);
  assert.throws(() => assertSessionCreationCalls([['session/ensureBlank', ws], ['session/ensureBlank', ws]], expected), /Unexpected session creation/);
});

test('undeclared current capability still allows only the two exact sequences, never loose subsets or duplicates', () => {
  const ws = 'ws-1';
  const expected = { generation: 'current', workspaceId: ws };
  assert.equal(assertSessionCreationCalls([['session/ensureBlank', ws]], expected), 'native-ensureBlank');
  assert.equal(assertSessionCreationCalls([['session/ensureBlank', ws], ['session/create', ws]], expected), 'fallback-create');
  for (const bad of [
    [['session/create', ws]],
    [['session/create', ws], ['session/ensureBlank', ws]],
    [['session/ensureBlank', ws], ['session/ensureBlank', ws], ['session/create', ws]],
    [['session/ensureBlank', ws], ['session/create', ws], ['session/create', ws]],
    [['session/ensureBlank', 'other-ws']],
  ]) {
    assert.throws(() => assertSessionCreationCalls(bad, expected), /Session creation RPC calls/);
  }
});

test('invalid generation or empty workspaceId throws instead of asserting loosely', () => {
  assert.throws(() => assertSessionCreationCalls([], { generation: 'other', workspaceId: 'ws' }), /valid generation/);
  assert.throws(() => assertSessionCreationCalls([], { generation: 'current', workspaceId: '' }), /valid generation/);
});
