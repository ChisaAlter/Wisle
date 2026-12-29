import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { clientKey } from '../src/client/target-addresses.js';
import { createTargetRouter } from '../src/client/target-router.js';

const local = 'same-id';
const alpha = clientKey('alpha', local);
const beta = clientKey('beta', local);
function setup(t) {
  const calls = [], bindings = new Map(), clients = new Map(), shown = new Map();
  let projection;
  const state = { items: [], archivedSessionIds: [], pinnedSessionIds: [local] };
  const list = {
    getSnapshot: () => state,
    upsertView(row) { state.items = state.items.filter(x => x.workspaceId !== row.workspaceId).concat(row); },
    removeView(id) { state.items = state.items.filter(x => x.workspaceId !== id); },
    replacePinned(ids) { state.pinnedSessionIds = ids; },
    replaceArchived(ids) { state.archivedSessionIds = ids; },
  };
  const pending = new Map();
  const router = createTargetRouter({
    registry: {
      requireClient: key => clients.get(key), get: key => clients.get(key),
      unregister(key) { clients.delete(key); },
      bindSession(id, key, native) { bindings.set(id, { key, native }); },
      resolveSessionTarget: id => bindings.get(id)?.key,
      nativeSessionId: id => bindings.get(id)?.native,
    },
    getState: () => ({ targets: [] }),
    bridge: { ensureReady: () => ({ ok: true }) },
    host: {
      workspaces: {
        list,
        addFollowProjection(merge) {
          assert.equal(projection, undefined);
          projection = merge;
          return () => { projection = undefined; };
        },
      },
      sessions: {
        handleSessionAdded(row) { shown.set(row.sessionId, row); },
        handleSessionRemoved(id) { shown.delete(id); },
      },
    },
  });
  for (const key of ['alpha', 'beta']) {
    const next = Promise.withResolvers();
    pending.set(key, next);
    const client = {
      targetKey: key, targetRef: { kind: 'primary-cloud', spaceId: key, connectionId: 'owner' },
      setState() {}, updateCapabilities() {},
      rpc: {
        async call(_path, method, request) {
          if (method === 'session/list') return { ok: true, value: { items: [{ sessionId: local, cwd: '/scratch-a' }] } };
          calls.push([key, method, request.args.request.sessionId]);
          if (method === 'session/delete') {
            return { ok: true, value: { deletedSessionIds: [local, 'child'], archivedSessionIds: [] } };
          }
          if (method === 'workspace/pinSession') return next.promise;
          return { ok: true, value: { archivedSessionIds: [local] } };
        },
        async *open(_path, method, _request, signal) {
          if (method === 'workspace/follow') {
            await settle();
            yield { type: 'baseline', value: {
              items: [{ workspaceId: 'shared', sessionIds: [local] }], pinnedSessionIds: [local], scratchCwd: key === 'alpha' ? '/scratch-a' : '/scratch-b',
            } };
            if (key === 'alpha') {
              await Promise.race([frame.promise, new Promise(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))]);
              if (!signal.aborted) yield { type: 'pinned', pinnedSessionIds: [] };
            }
          }
          if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        },
      },
    };
    clients.set(key, client);
    router.attach(client);
    t.after(() => router.detach(key));
  }
  const frame = Promise.withResolvers();
  const localRpc = { call: async () => ({ ok: true, value: { archivedSessionIds: [local] } }) };
  async function call(method, sessionId) {
    const result = await router.call(localRpc, '/api', method, { args: { request: { sessionId } } });
    assert.equal(result.ok, true);
    Object.assign(state, result.value);
    return result.value;
  }
  return { router, call, calls, state, frame, pending, shown, project: input => projection?.(input) ?? input };
}

test('local and two cloud registries keep independent archive, pin and delete receipts for the same native id', async t => {
  const { router, call, calls, state, shown } = setup(t);
  await settle();
  await settle();
  assert.deepEqual(state.pinnedSessionIds, [local, alpha, beta]);
  assert.equal(shown.get(alpha).scratchCwd, '/scratch-a');
  assert.equal(shown.get(beta).scratchCwd, undefined);
  await call('workspace/archiveSession', alpha);
  await call('workspace/archiveSession', local);
  await call('workspace/archiveSession', beta);
  assert.deepEqual(state.archivedSessionIds, [local, alpha, beta]);
  const removed = await call('session/delete', alpha);
  assert.deepEqual(removed.deletedSessionIds, [alpha, clientKey('alpha', 'child')]);
  assert.deepEqual(state.archivedSessionIds, [local, beta]);
  assert.deepEqual(state.pinnedSessionIds, [local, beta]);
  assert.deepEqual([...shown.keys()], [beta]);
  assert.deepEqual(calls, [
    ['alpha', 'workspace/archiveSession', local],
    ['beta', 'workspace/archiveSession', local],
    ['alpha', 'session/delete', local],
  ]);
  router.detach('beta');
  assert.deepEqual(state.pinnedSessionIds, [local]);
  assert.deepEqual(state.archivedSessionIds, [local]);
});

test('a local follow opened before sign-in cannot erase either live workspace, archive or pin set', async t => {
  const { call, project, router, state } = setup(t);
  const home = { workspaceId: 'home', sessionIds: [local] };
  const baseline = { type: 'baseline', value: { items: [home], archivedSessionIds: [], pinnedSessionIds: [local] } };
  // An open stream may already own a decoded frame when the plugin starts.
  assert.equal(project(baseline), baseline);
  router.install();
  t.after(() => router.uninstall());
  await settle();
  await settle();
  const rowIds = () => state.items.map(row => row.sessionIds[0]);
  assert.deepEqual(rowIds(), [alpha, beta]);
  Object.assign(state, project(baseline).value);
  assert.deepEqual(rowIds(), [local, alpha, beta]);
  assert.deepEqual(state.pinnedSessionIds, [local, alpha, beta]);
  assert.deepEqual(baseline.value.items, [home]);
  await call('workspace/archiveSession', alpha);
  assert.deepEqual(project({ type: 'archived', archivedSessionIds: [local] }).archivedSessionIds, [local, alpha]);
  assert.deepEqual(project({ type: 'pinned', pinnedSessionIds: [] }).pinnedSessionIds, [alpha, beta]);
  const replacement = { type: 'replace', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } };
  Object.assign(state, project(replacement).value);
  assert.deepEqual(rowIds(), [alpha, beta]);
  assert.deepEqual(state.archivedSessionIds, [alpha]);
  router.detach('alpha');
  assert.deepEqual(rowIds(), [beta]);
  assert.deepEqual(state.archivedSessionIds, []);
  assert.deepEqual(state.pinnedSessionIds, [beta]);
  router.uninstall();
  assert.deepEqual(rowIds(), []);
  assert.deepEqual(state.pinnedSessionIds, []);
  assert.equal(project(replacement), replacement);
});

test('a local move alone hides stale pins and archives until return, even across late lists', async t => {
  const { router, state, project } = setup(t);
  router.install();
  t.after(() => router.uninstall());
  await settle();
  await settle();
  const original = { type: 'baseline', value: { items: [], pinnedSessionIds: [local], archivedSessionIds: ['archived'] } };
  const list = Promise.withResolvers();
  const delayed = router.call({ call: () => list.promise }, '/api', 'session/list', { args: { _request: {} } });
  assert.deepEqual(state.pinnedSessionIds, [local, alpha, beta]);
  router.reconcileRetired({ movedLocalIds: [local, 'archived'], movedCloudIds: [] });
  assert.deepEqual(state.pinnedSessionIds, [alpha, beta]);
  // The visible array is filtered. Returning before the next Host frame
  // must still recover the local registry's original order.
  router.reconcileRetired({ movedCloudIds: [], movedLocalIds: [] });
  assert.deepEqual(state.pinnedSessionIds, [local, alpha, beta]);
  router.reconcileRetired({ movedLocalIds: [local, 'archived'], movedCloudIds: [] });
  Object.assign(state, project(original).value);
  assert.deepEqual(state.pinnedSessionIds, [alpha, beta]);
  assert.deepEqual(state.archivedSessionIds, []);
  list.resolve({ ok: true, value: { items: [{ sessionId: local }] } });
  assert.deepEqual((await delayed).value.items.map(row => row.sessionId), [alpha, beta]);
  router.reconcileRetired({ movedCloudIds: [beta] });
  assert.deepEqual(state.pinnedSessionIds, [alpha]);
  router.reconcileRetired({ movedLocalIds: [] });
  assert.deepEqual(state.pinnedSessionIds, [local, alpha]);
  assert.deepEqual(state.archivedSessionIds, ['archived']);
});

test('a late pin response cannot restore a pin already removed by live workspace follow', async t => {
  const { call, frame, pending, state } = setup(t);
  await settle();
  await settle();
  const result = call('workspace/pinSession', alpha);
  frame.resolve();
  await settle();
  assert.deepEqual(state.pinnedSessionIds, [local, beta]);
  pending.get('alpha').resolve({ ok: true, value: { pinnedSessionIds: [local] } });
  await result;
  assert.deepEqual(state.pinnedSessionIds, [local, beta]);
});
