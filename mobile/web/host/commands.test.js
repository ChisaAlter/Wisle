import test from 'node:test';
import assert from 'node:assert/strict';
import { harnessWorkspace, requirePrerequisite } from '../../../scripts/lib/test-prerequisites.cjs';
import { hostRpcPayload } from '../../../src/shared/dshd-host-tunnel.js';
import {
  admitCommandResult,
  commandExecutePayload,
  commandListPayload,
  isSlashSubmitLine,
  mapHostSlashList,
} from './commands.js';

test('command payloads always include submittedAttachments and only send encoded image fields', () => {
  assert.deepEqual(commandListPayload('session-1'), { args: { agentId: 'session-1' } });
  assert.deepEqual(
    commandExecutePayload('session-1', '/permission read-only'),
    { args: { agentId: 'session-1', line: '/permission read-only', submittedAttachments: [] } },
  );
  assert.deepEqual(
    commandExecutePayload('session-1', '/inspect', [{ mediaType: 'image/png', data: 'YWJj', preview: 'blob:local' }]),
    { args: { agentId: 'session-1', line: '/inspect', submittedAttachments: [{ type: 'image', mediaType: 'image/png', data: 'YWJj' }] } },
  );
});

test('mobile commands forwarded by the desktop satisfy the generated Harness execute schema', async (t) => {
  const entries = ['packages/interaction/commands/lib/typert.host.js'];
  if (!requirePrerequisite(t, harnessWorkspace({ entries }))) return;
  const { TYPERT } = await import('../../../vendor/deepseek-harness/packages/interaction/commands/lib/typert.host.js');
  const schema = TYPERT.invocations.find((method) => method.method === 'execute').input().create();
  for (const images of [null, [], [{ mediaType: 'image/png', data: 'YWJj' }]]) {
    const payload = commandExecutePayload('session-1', '/inspect', images);
    const { args } = hostRpcPayload('commands/execute', payload);
    assert.deepEqual(schema.parse(args), payload.args);
  }
});

test('mapHostSlashList copies host descriptors into the popup rows', () => {
  assert.deepEqual(
    mapHostSlashList([
      { name: 'permission', description: 'Switch preset', input: { hint: '<preset>' } },
      { name: 'compact', description: 'Compact' },
    ]),
    [
      { name: 'permission', argumentHint: '<preset>', description: 'Switch preset' },
      { name: 'compact', argumentHint: '', description: 'Compact' },
    ],
  );
  assert.deepEqual(mapHostSlashList(undefined), []);
});

test('isSlashSubmitLine is leading-/ after trim, not a mid-sentence slash', () => {
  assert.equal(isSlashSubmitLine('/permission read-only'), true);
  assert.equal(isSlashSubmitLine('  /plan off'), true);
  assert.equal(isSlashSubmitLine('hello /permission'), false);
  assert.equal(isSlashSubmitLine(''), false);
});

test('admitCommandResult requires a commandId and surfaces handler errors', () => {
  assert.deepEqual(
    admitCommandResult({ commandId: 'cmd-1', result: { kind: 'success', text: 'preset read-only' } }, '/permission read-only'),
    { commandId: 'cmd-1', result: { kind: 'success', text: 'preset read-only' } },
  );
  assert.throws(() => admitCommandResult(undefined, '/permission nope'), /未知命令：\/permission nope/);
  assert.throws(() => admitCommandResult({ commandId: ' ', result: { kind: 'success' } }, '/inspect'), /未知命令/);
  assert.throws(() => admitCommandResult({ commandId: 'cmd-2' }, '/inspect'), /未能确认命令执行结果/);
  assert.throws(() => admitCommandResult({ commandId: 'cmd-3', result: { kind: 'pending' } }, '/inspect'), /未能确认命令执行结果/);
  assert.throws(
    () => admitCommandResult({ commandId: 'cmd-2', result: { kind: 'error', text: 'unknown preset' } }, '/permission x'),
    /unknown preset/,
  );
});
