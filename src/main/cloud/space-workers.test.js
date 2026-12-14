'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSpaceWorkers } = require('./space-workers');

const spaceId = 'space-one';
const caller = { spaceId, principalKind: 'owner' };
const stub = (getSpaceRuntime, role = 'owner') => createSpaceWorkers({
  apiClient: { getSpaceRuntime, dispatchSpaceWorker: () => assert.fail('must not dispatch') },
  withFreshAuth: fn => fn({}),
  getContext: () => ({ spaceId, epoch: 1, role }),
});

test('the machine label distinguishes missing API, temporary failure and a projection-only node', async () => {
  for (const [get, label] of [
    [() => { throw Object.assign(new Error('API missing'), { status: 404 }); }, /服务端未提供运行状态接口/],
    [() => { throw new Error('Network unreachable'); }, /暂时无法连接/],
    [() => ({ spaceId, state: 'starting', statusReason: 'recovering' }), /正在恢复/],
    [() => ({ spaceId, state: 'error', statusReason: 'runner_entry_missing' }), /未找到执行器入口/],
    [() => ({ spaceId, state: 'sleeping' }), /已休眠/],
    [() => ({ spaceId, state: 'running', workerDispatch: false }), /不支持委派/],
    [() => ({ spaceId, state: 'running', workerDispatch: 'false' }), /不支持委派/],
  ]) {
    const worker = stub(get);
    assert.equal((await worker.cloudMachines({ caller })).length, 1);
    const list = await worker.cloudMachines({ caller, includeOffline: true });
    assert.equal(list[1].online, false);
    assert.match(list[1].label, label);
    assert.deepEqual(list[1].capabilities, []);
  }
});

test('a late runtime error cannot insert the previous Space as an offline machine', async () => {
  const pending = Promise.withResolvers();
  let active = spaceId;
  const workers = createSpaceWorkers({
    apiClient: { getSpaceRuntime: () => pending.promise },
    withFreshAuth: fn => fn({}),
    getContext: () => ({ spaceId: active, epoch: 1, role: 'owner' }),
  });
  const list = workers.cloudMachines({ caller, includeOffline: true });
  active = 'space-two';
  pending.reject(new Error('first node no longer reachable'));
  assert.deepEqual((await list).map(row => row.machineRef), ['local']);
});

test('admission uses the same capability verdict and cannot switch Space while awaiting status', async () => {
  for (const workerDispatch of [undefined, 'false', 1, false]) {
    const workers = stub(() => ({ state: 'running', spaceId, workerDispatch }));
    const result = await workers.cloudSpaceSession({ action: 'start', machineRef: 'cloud:' + spaceId, dispatchId: 'local-qa' });
    assert.equal(result.code, 'WORKER_UNAVAILABLE');
    assert.match(result.error, /不支持委派/);
  }
  let epoch = 1;
  const workers = createSpaceWorkers({
    apiClient: { getSpaceRuntime: () => { epoch++; return { spaceId, state: 'running', workerDispatch: true }; } },
    withFreshAuth: fn => fn({}),
    getContext: () => ({ spaceId, epoch, role: 'owner' }),
  });
  assert.equal((await workers.cloudMachines({ caller, includeOffline: true })).length, 1);
});
