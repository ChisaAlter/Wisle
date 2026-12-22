import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ContinuousModeService } from '../index.js';

const OWNERSHIP_REGISTRY = Symbol.for('dsh.continuous-mode.ownership.v1');

function makeMinimalCtx() {
  const agentsMap = new Map();
  return {
    agents: {
      get: (id) => agentsMap.get(id),
      list: () => [...agentsMap.values()],
      create: async () => { throw new Error('unused in ownership test'); },
      add(id) {
        const agent = { id, session: { id, events: [], snapshotEvents: () => [] } };
        agentsMap.set(id, agent);
        return agent;
      },
    },
    goals: { get: () => undefined },
    systemPrompt: { getSectionOrder: () => 0, section: () => () => {} },
    webServer: { register: () => () => {} },
    tools: { register: () => () => {} },
    logger: { warn: () => {}, info: () => {} },
    on: () => () => {},
    get: () => undefined,
  };
}

test('ownership registry tracks enabled sessions across Symbol.for and unregisters on dispose', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'dsh-cm-ownership-'));
  const ctx = makeMinimalCtx();
  ctx.agents.add('s-own-1');
  const service = new ContinuousModeService(ctx, { stateDir, autoEnable: false });
  t.after(async () => {
    service.dispose();
    await service.writeChain.catch(() => { /* cleanup drain */ });
    await rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  service.start();
  await service.ready;

  const registry = globalThis[OWNERSHIP_REGISTRY];
  assert.ok(registry instanceof Set);
  assert.equal(registry.has(service), true);
  assert.equal(service.ownsSession('s-own-1'), false);

  await service.setEnabled('s-own-1', true);
  assert.equal(service.ownsSession('s-own-1'), true);
  assert.equal([...registry].some((entry) => entry.ownsSession('s-own-1')), true);

  await service.setEnabled('s-own-1', false);
  assert.equal(service.ownsSession('s-own-1'), false);

  service.dispose();
  assert.equal(registry.has(service), false);
  assert.equal(service.ownsSession('s-own-1'), false);
});

test('strict Cordis Context proxy rejects uninjected property access yet service activates via ctx.get', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'dsh-cm-strict-ctx-'));
  const raw = makeMinimalCtx();
  raw.agents.add('s-strict-1');
  const injected = new Set(['agents', 'goals', 'systemPrompt', 'webServer', 'tools', 'on', 'get', 'effect']);
  const strictCtx = new Proxy(raw, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && !injected.has(prop)) {
        throw new Error(`cannot get property "${prop}" without inject`);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const service = new ContinuousModeService(strictCtx, { stateDir, autoEnable: false });
  t.after(async () => {
    service.dispose();
    await service.writeChain.catch(() => { /* cleanup drain */ });
    await rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  service.start();
  await service.ready;

  assert.equal(service.isTeamEnabled(raw.agents.get('s-strict-1')), false);
  assert.equal(service.isDesktopAdmissionOpen(), true);
  assert.equal((await service.status('s-strict-1')).reasoningBoosted, false);
});
