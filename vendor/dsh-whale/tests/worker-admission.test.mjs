import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionRuntime } from '../lib/bots/session-runtime.js';

for (const mode of ['message', 'claim-error', 'foreign', 'explicit', 'ordinary']) {
  test(`controller worker deadline: ${mode}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const listeners = new Map();
    const ctx = { on(name, fn) {
      if (name !== 'session/event' && name !== 'agent/inbox/claimed') return () => {};
      listeners.set(name, fn);
      return () => listeners.delete(name);
    } };
    const emit = (type, data) => listeners.get('session/event')?.('sid', { type, data });
    let prompts = 0;
    const controller = { prompt({ source }) {
      prompts++;
      if (mode === 'claim-error') listeners.get('agent/inbox/claimed')({ agent: { id: 'sid' }, message: { source } });
      else emit('user/message', { source: mode === 'foreign' ? { rpcId: 'other' } : source });
    } };
    const runtime = createSessionRuntime({ ctx, botsStore: { getChat: () => null }, getController: () => controller });
    const pending = runtime.runSingleTurn('sid', 'test', {
      sourceKind: mode === 'ordinary' ? 'dsh-bots:turn' : 'dsh-bots:worker',
      ...(mode === 'explicit' ? { timeoutMs: 120000 } : {}),
    });
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(130000);
    assert.equal(prompts, 1);
    if (mode === 'message' || mode === 'claim-error') {
      assert.equal(listeners.size, 2);
      emit('turn/end', { reason: mode === 'message' ? { kind: 'completed' } : { kind: 'error', error: { message: 'real failure' } } });
      const result = await pending;
      assert.equal(result.ok, mode === 'message');
      if (!result.ok) assert.equal(result.error, 'real failure');
    } else assert.equal((await pending).error, 'timeout');
    assert.equal(listeners.size, 0);
  });
}
