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

test('staging quarantine hides in-flight cloud destination until COMPLETED, reveals atomically with linkedWorkspaceId + restored title, and leaves zero ghosts on abort', async t => {
  const events = [];
  const bindings = new Map();
  const shown = new Map();
  const removed = [];
  const removedViews = [];
  const state = { items: [], archivedSessionIds: [], pinnedSessionIds: [] };
  const list = {
    getSnapshot: () => state,
    upsertView(row) { state.items = state.items.filter((x) => x.workspaceId !== row.workspaceId).concat(row); },
    removeView(id) { removedViews.push(id); state.items = state.items.filter((x) => x.workspaceId !== id); },
    replacePinned(ids) { state.pinnedSessionIds = ids; },
    replaceArchived(ids) { state.archivedSessionIds = ids; },
  };
  const targetKey = 'cloud-alpha';
  const stagedNative = 'ses_staged_cloud';
  const stagedKey = clientKey(targetKey, stagedNative);
  const abortedNative = 'ses_aborted_cloud';
  const abortedKey = clientKey(targetKey, abortedNative);
  const localSource = 'session-local-wisle';
  const cloudCwd = '/workspace/project-1234567890abcdef12345678';
  const cwdKey = clientKey(targetKey, 'cwd:' + cloudCwd);
  let sessionListItems = [];
  let wsEmit;

  const client = {
    targetKey,
    generationId: 1,
    targetRef: { kind: 'primary-cloud', spaceId: 'sp-1', connectionId: 'conn-1', displayName: 'Wisle 云端' },
    setState() {},
    updateCapabilities() {},
    rpc: {
      async call(_path, method) {
        if (method === 'session/list') return { ok: true, value: { items: sessionListItems } };
        return { ok: true, value: {} };
      },
      async *open(_path, method, _req, signal) {
        if (method === 'workspace/follow') {
          yield { type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [], scratchCwd: '/scratch' } };
          while (!signal.aborted) {
            const next = Promise.withResolvers();
            wsEmit = next.resolve;
            const frame = await Promise.race([
              next.promise,
              new Promise((r) => signal.addEventListener('abort', () => r(null), { once: true })),
            ]);
            if (!frame || signal.aborted) break;
            yield frame;
          }
          return;
        }
        if (method === '$events') {
          while (!signal.aborted) {
            const next = Promise.withResolvers();
            events.push(next.resolve);
            const frame = await Promise.race([
              next.promise,
              new Promise((r) => signal.addEventListener('abort', () => r(null), { once: true })),
            ]);
            if (!frame || signal.aborted) break;
            yield frame;
          }
          return;
        }
        if (!signal.aborted) await new Promise((r) => signal.addEventListener('abort', () => r(), { once: true }));
      },
    },
  };

  const router = createTargetRouter({
    registry: {
      requireClient: (k) => (k === targetKey ? client : null),
      get: (k) => (k === targetKey ? client : null),
      unregister() {},
      bindSession(id, k, native) { bindings.set(id, { k, native }); },
      resolveSessionTarget: (id) => bindings.get(id)?.k ?? null,
      nativeSessionId: (id) => bindings.get(id)?.native ?? null,
    },
    getState: () => ({ targets: [{ kind: 'local', targetKey: 'local' }, { kind: 'primary-cloud', targetKey }] }),
    bridge: { ensureReady: async () => ({ ok: true, probe: { capabilities: {} } }) },
    host: {
      workspaces: { list },
      sessions: {
        handleSessionAdded(row) { shown.set(row.sessionId, row); },
        handleSessionRemoved(id) { shown.delete(id); removed.push(id); },
      },
    },
  });
  router.attach(client);
  t.after(() => router.detach(targetKey));
  await settle();
  await settle();

  // 1. Mark both destinations as pending (in-flight staging) BEFORE sandbox publishes them.
  router.reconcileRetired({
    movedLocalIds: [],
    movedCloudIds: [],
    pendingDestinationIds: [stagedKey, abortedKey],
    abortedDestinationIds: [],
    workspaceBindings: [],
  });

  // Sandbox emits api-session/added (even with blank title!) + workspace/follow upsert while staged.
  sessionListItems = [
    { sessionId: stagedNative, title: '', cwd: cloudCwd },
    { sessionId: abortedNative, title: '', cwd: '/scratch' },
  ];
  events.shift()?.({ type: 'emit', event: 'api-session/added', args: [{ sessionId: stagedNative, title: '', cwd: cloudCwd }] });
  wsEmit?.({
    type: 'upsert',
    workspace: { workspaceId: 'ws-cloud-1', path: cloudCwd, title: 'project-1234567890abcdef12345678', sessionIds: [stagedNative] },
  });
  await settle();

  // Neither staged session nor its premature cloud workspace may appear in the sidebar!
  assert.equal(shown.has(stagedKey), false, 'staged cloud session must not appear in sidebar before COMPLETED');
  assert.equal(state.items.length, 0, 'cloud workspace holding only staged session must stay hidden before COMPLETED');
  assert.deepEqual(removedViews, [], 'must never call removeView on a never-published workspace (would tombstone WorkspaceListModel)');

  // 2. prepareDestination injects hidden `dsh-cloud-v2:staging` presentation so sessions.retain() works
  //    while tree.ts keeps the sidebar completely free of duplicates.
  sessionListItems = [
    { sessionId: stagedNative, title: '鹈鹕骑车', cwd: cloudCwd },
    { sessionId: abortedNative, title: '已取消会话', cwd: '/scratch' },
  ];
  const prepared = await router.prepareDestination({
    entityKind: 'session',
    targetKey,
    clientSessionKey: stagedKey,
    nativeSessionId: stagedNative,
    verifiedCloudCwdKey: cwdKey,
  });
  assert.equal(prepared.sessionId, stagedKey);
  assert.equal(shown.get(stagedKey)?.presentation?.owner, 'dsh-cloud-v2:staging',
    'prepareDestination must quarantine row under hidden dsh-cloud-v2:staging presentation');
  assert.equal(state.items.length, 0, 'workspace remains hidden until COMPLETED');

  // Also hydrate aborted destination, then cancel/rollback it -> must be removed with zero ghosts!
  await router.prepareDestination({
    entityKind: 'session',
    targetKey,
    clientSessionKey: abortedKey,
    nativeSessionId: abortedNative,
  });
  assert.equal(shown.get(abortedKey)?.presentation?.owner, 'dsh-cloud-v2:staging');

  router.reconcileRetired({
    movedLocalIds: [],
    movedCloudIds: [],
    pendingDestinationIds: [stagedKey],
    abortedDestinationIds: [abortedKey],
    workspaceBindings: [],
  });
  assert.equal(shown.has(abortedKey), false, 'rolled-back staged destination must be evicted immediately');
  assert.ok(removed.includes(abortedKey));

  // 3. COMPLETED arrives: in ONE synchronous tick, localSource is evicted, stagedKey is revealed clean,
  //    and the cloud workspace gets linkedWorkspaceId + restored title "Wisle"!
  router.reconcileRetired({
    movedLocalIds: [localSource],
    movedCloudIds: [],
    pendingDestinationIds: [],
    abortedDestinationIds: [abortedKey],
    workspaceBindings: [{
      sessionId: stagedKey,
      targetKey,
      workspaceId: 'ws-local-wisle',
      title: 'Wisle',
      verifiedCloudCwdKey: cwdKey,
    }],
  });
  assert.ok(removed.includes(localSource), 'retired local source must be evicted synchronously on COMPLETED');
  assert.equal(shown.get(stagedKey)?.presentation, undefined, 'revealed destination must strip staging presentation');
  assert.equal(shown.get(stagedKey)?.title, '鹈鹕骑车');
  assert.equal(state.items.length, 1);
  assert.equal(state.items[0].linkedWorkspaceId, 'ws-local-wisle');
  assert.equal(state.items[0].title, 'Wisle');
  assert.deepEqual(state.items[0].sessionIds, [stagedKey]);
});

test('empty local workspace migrated to cloud scratchCwd synthesizes linkedWorkspaceId view and cleans up on return', async t => {
  const bindings = new Map();
  const state = { items: [], archivedSessionIds: [], pinnedSessionIds: [] };
  const list = {
    getSnapshot: () => state,
    upsertView(row) { state.items = state.items.filter((x) => x.workspaceId !== row.workspaceId).concat(row); },
    removeView(id) { state.items = state.items.filter((x) => x.workspaceId !== id); },
    replacePinned(ids) { state.pinnedSessionIds = ids; },
    replaceArchived(ids) { state.archivedSessionIds = ids; },
  };
  const targetKey = 'cloud-empty-ws';
  const nativeId = 'ses_empty_wisle_cloud';
  const cloudKey = clientKey(targetKey, nativeId);
  const client = {
    targetKey,
    generationId: 1,
    targetRef: { kind: 'primary-cloud', spaceId: 'sp-1', connectionId: 'conn-1' },
    setState() {},
    updateCapabilities() {},
    rpc: {
      async call(_path, method) {
        if (method === 'session/list') return { ok: true, value: { items: [{ sessionId: nativeId, cwd: '/scratch', title: '空目录对话' }] } };
        return { ok: true, value: {} };
      },
      async *open(_path, method, _req, signal) {
        if (method === 'workspace/follow') {
          yield { type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [], scratchCwd: '/scratch' } };
        }
        if (!signal.aborted) await new Promise((r) => signal.addEventListener('abort', () => r(), { once: true }));
      },
    },
  };
  const router = createTargetRouter({
    registry: {
      requireClient: (k) => (k === targetKey ? client : null),
      get: (k) => (k === targetKey ? client : null),
      unregister() {},
      bindSession(id, k, native) { bindings.set(id, { k, native }); },
      resolveSessionTarget: (id) => bindings.get(id)?.k ?? null,
      nativeSessionId: (id) => bindings.get(id)?.native ?? null,
    },
    getState: () => ({ targets: [] }),
    bridge: { ensureReady: async () => ({ ok: true, probe: { capabilities: {} } }) },
    host: { workspaces: { list }, sessions: { handleSessionAdded() {}, handleSessionRemoved() {} } },
  });
  router.attach(client);
  t.after(() => router.detach(targetKey));
  await settle();
  await settle();

  // Binding links the scratch-landed cloud session back to local Wisle workspace
  router.reconcileRetired({
    movedLocalIds: ['local-orig'],
    movedCloudIds: [],
    pendingDestinationIds: [],
    abortedDestinationIds: [],
    workspaceBindings: [{ sessionId: cloudKey, targetKey, workspaceId: 'ws-local-wisle', title: 'Wisle' }],
  });
  assert.equal(state.items.length, 1);
  assert.equal(state.items[0].linkedWorkspaceId, 'ws-local-wisle');
  assert.equal(state.items[0].title, 'Wisle');
  assert.deepEqual(state.items[0].sessionIds, [cloudKey]);

  // Returning to local clears binding & retires cloud session -> synthetic workspace is removed
  router.reconcileRetired({
    movedLocalIds: [],
    movedCloudIds: [cloudKey],
    pendingDestinationIds: [],
    abortedDestinationIds: [],
    workspaceBindings: [],
  });
  assert.equal(state.items.length, 0);
});
