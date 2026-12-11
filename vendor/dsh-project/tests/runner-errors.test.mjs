import test from 'node:test';
import assert from 'node:assert/strict';
import './harness-runtime.mjs';

const { createRunner } = await import('../lib/runner.js');

function makeRunnerWithReads(reads) {
  let readIndex = 0;
  const store = {
    async readProject() {
      const idx = Math.min(readIndex, reads.length - 1);
      readIndex += 1;
      return structuredClone(reads[idx]);
    },
    async withProjectLock(_projectId, fn) {
      return await fn();
    },
    async writeProject() {},
    emitChange() {},
  };
  const memory = { memoryDir: () => '' };
  const worktree = {};
  const ctx = { get: () => undefined };
  return createRunner({ ctx, store, memory, worktree, notifyBatchMs: 0 });
}

test('stopTask raises 404/409 httpError across missing task, idle task, and lock-race removal', async () => {
  // 1) stopTask: missing task on initial read (404 task_not_found)
  const runnerMissing = makeRunnerWithReads([{ id: 'p1', tasks: [] }]);
  await assert.rejects(
    () => runnerMissing.stopTask('p1', 't1'),
    (error) => error instanceof Error && !(error instanceof ReferenceError) && error.status === 404 && error.message === 'task_not_found',
  );

  // 2) stopTask: task exists but is not live (409 task_not_running)
  const runnerIdle = makeRunnerWithReads([
    { id: 'p1', tasks: [{ id: 't1', status: 'queued', dependsOn: [] }] },
  ]);
  await assert.rejects(
    () => runnerIdle.stopTask('p1', 't1'),
    (error) => error instanceof Error && !(error instanceof ReferenceError) && error.status === 409 && error.message === 'task_not_running',
  );

  // 3) stopTask: task disappears before locked write (404 task_not_found inside withProjectLock)
  const runnerLockRace = makeRunnerWithReads([
    { id: 'p1', tasks: [{ id: 't1', status: 'running', childSessionId: 'child-1', dependsOn: [] }] },
    { id: 'p1', tasks: [] },
  ]);
  await assert.rejects(
    () => runnerLockRace.stopTask('p1', 't1'),
    (error) => error instanceof Error && !(error instanceof ReferenceError) && error.status === 404 && error.message === 'task_not_found',
  );
});

test('retryTask raises 404/409/400 httpError across missing, running, and resolved tasks', async () => {
  // 4) retryTask: missing task (404 task_not_found)
  const runnerMissing = makeRunnerWithReads([{ id: 'p1', tasks: [] }]);
  await assert.rejects(
    () => runnerMissing.retryTask('p1', 't1'),
    (error) => error instanceof Error && !(error instanceof ReferenceError) && error.status === 404 && error.message === 'task_not_found',
  );

  // 5) retryTask: running task (409 task_already_running)
  const runnerRunning = makeRunnerWithReads([
    { id: 'p1', tasks: [{ id: 't1', status: 'running', dependsOn: [] }] },
  ]);
  await assert.rejects(
    () => runnerRunning.retryTask('p1', 't1'),
    (error) => error instanceof Error && !(error instanceof ReferenceError) && error.status === 409 && error.message === 'task_already_running',
  );

  // 6) retryTask: resolved task (400 task_already_resolved)
  const runnerResolved = makeRunnerWithReads([
    { id: 'p1', tasks: [{ id: 't1', status: 'resolved', dependsOn: [] }] },
  ]);
  await assert.rejects(
    () => runnerResolved.retryTask('p1', 't1'),
    (error) => error instanceof Error && !(error instanceof ReferenceError) && error.status === 400 && error.message === 'task_already_resolved',
  );
});

test('settleWorker skips listProjects on primed store for unknown subagent/end events', async () => {
  let listCalls = 0;
  let workerLookups = 0;
  const store = {
    isPrimed: () => true,
    getWorkerInfo() {
      workerLookups += 1;
      return null;
    },
    async listProjects() {
      listCalls += 1;
      return [];
    },
    async withProjectLock(_projectId, fn) {
      return await fn();
    },
    async readProject() {
      throw new Error('unexpected readProject');
    },
    async writeProject() {},
    emitChange() {},
  };
  const runner = createRunner({
    ctx: { get: () => undefined },
    store,
    memory: { memoryDir: () => '' },
    worktree: {},
    notifyBatchMs: 0,
  });

  await runner.settleWorker({ id: 'unrelated-subagent-1', stopReason: 'completed' });
  await runner.settleWorker({ id: 'unrelated-subagent-2', stopReason: 'completed' });

  assert.equal(workerLookups, 2);
  assert.equal(listCalls, 0);
});

test('settleWorker falls back to listProjects when store is unprimed or omits getWorkerInfo', async () => {
  // 1) Unprimed store with getWorkerInfo returning null
  let unprimedListCalls = 0;
  const written = [];
  const project = {
    id: 'p-11111111',
    name: 'Fallback Project',
    tasks: [
      { id: 't-11111111', title: 'Task 1', status: 'running', childSessionId: 'worker-unprimed', dependsOn: [] },
    ],
  };
  const unprimedStore = {
    isPrimed: () => false,
    getWorkerInfo: () => null,
    async listProjects() {
      unprimedListCalls += 1;
      return [structuredClone(project)];
    },
    async withProjectLock(_projectId, fn) {
      return await fn();
    },
    async readProject() {
      return structuredClone(project);
    },
    async writeProject(next) {
      written.push(structuredClone(next));
    },
    emitChange() {},
  };
  const unprimedRunner = createRunner({
    ctx: { get: () => undefined },
    store: unprimedStore,
    memory: { memoryDir: () => '' },
    worktree: {},
    notifyBatchMs: 0,
  });

  await unprimedRunner.settleWorker({
    id: 'worker-unprimed',
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'done' }],
  });
  assert.equal(unprimedListCalls, 1);
  assert.equal(written.length, 1);
  assert.equal(written[0].tasks[0].status, 'review');

  // 2) Minimal mock store omitting getWorkerInfo
  let minimalListCalls = 0;
  const minimalWritten = [];
  const minimalProject = {
    id: 'p-22222222',
    name: 'Minimal Store Project',
    tasks: [
      { id: 't-22222222', title: 'Task 2', status: 'running', childSessionId: 'worker-minimal', dependsOn: [] },
    ],
  };
  const minimalStore = {
    async listProjects() {
      minimalListCalls += 1;
      return [structuredClone(minimalProject)];
    },
    async withProjectLock(_projectId, fn) {
      return await fn();
    },
    async readProject() {
      return structuredClone(minimalProject);
    },
    async writeProject(next) {
      minimalWritten.push(structuredClone(next));
    },
    emitChange() {},
  };
  const minimalRunner = createRunner({
    ctx: { get: () => undefined },
    store: minimalStore,
    memory: { memoryDir: () => '' },
    worktree: {},
    notifyBatchMs: 0,
  });

  await minimalRunner.settleWorker({
    id: 'worker-minimal',
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'done minimal' }],
  });
  assert.equal(minimalListCalls, 1);
  assert.equal(minimalWritten.length, 1);
  assert.equal(minimalWritten[0].tasks[0].status, 'review');
});

