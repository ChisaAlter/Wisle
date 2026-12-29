import assert from 'node:assert/strict';
import test from 'node:test';
import { clientKey } from '../src/client/target-addresses.js';
import { createTargetRouter } from '../src/client/target-router.js';

const targetKey = 'cloud-a';
const cwd = '/projects/staged';
const sessionId = 'imported-chat';
const workspace = { workspaceId: 'registered', path: cwd, sessionIds: [sessionId] };
const prompt = {
  targetKey,
  nativeSessionId: sessionId,
  clientSessionKey: clientKey(targetKey, sessionId),
  verifiedCloudCwdKey: clientKey(targetKey, 'cwd:' + cwd),
};

function setup({ session = {}, listed = [], created = workspace, onList } = {}) {
  const calls = [], views = new Map();
  const client = {
    targetKey, targetRef: { kind: 'primary-cloud', spaceId: 'space-a' },
    rpc: {
      async *open(path, method, { args }, signal) {
        assert.equal(path, '/api');
        assert.equal(method, 'workspace/follow');
        assert.equal(signal.aborted, false);
        calls.push([method, args]);
        onList?.(() => { current = { ...client }; });
        yield { type: 'baseline', value: { items: listed } };
        assert.fail('an adoption must consume only the workspace baseline');
      },
      async call(path, method, { args }, signal) {
        assert.equal(path, '/api');
        assert.equal(signal.aborted, false);
        calls.push([method, args]);
        if (method === 'session/list') return { ok: true, value: { items: [{ sessionId, cwd, ...session }] } };
        assert.equal(method, 'workspace/create');
        return { ok: true, value: { workspace: created } };
      },
    },
  };
  let current = client;
  const router = createTargetRouter({
    registry: { get: key => key === targetKey ? current : undefined, bindSession() {} },
    getState: () => ({ targets: [] }),
    host: {
      workspaces: {
        list: {
          upsertView(row) { views.set(row.workspaceId, row); },
          removeView(id) { views.delete(id); },
        },
      },
    },
  });
  router.attach(client);
  return { router, calls, views };
}

test('opens an imported session from its registered cloud workspace without another create', async () => {
  const { router, calls, views } = setup({ session: { workspaceId: 'registered' }, listed: [workspace] });
  const row = await router.prepareDestination(prompt);
  assert.deepEqual(views.get(row.workspaceId).sessionIds, [prompt.clientSessionKey]);
  await router.prepareDestination(prompt);
  assert.deepEqual(calls.map(([method]) => method), ['session/list', 'workspace/follow', 'session/list']);
  router.detach(targetKey);
  assert.equal(views.size, 0);
});

test('an unassigned import registers only the verified directory on its original cloud connection', async () => {
  const { router, calls, views } = setup();
  await router.prepareDestination(prompt);
  assert.deepEqual(calls.at(-1), ['workspace/create', { request: { path: cwd } }]);
  assert.deepEqual([...views.values()].map(row => row.sessionIds), [[prompt.clientSessionKey]]);
});

test('a peer or a log from another destination cannot register a project', async () => {
  for (const session of [{ shareSource: 'live-peer' }, { cwd: '/projects/unrelated' }]) {
    const { router, calls, views } = setup({ session });
    await assert.rejects(router.prepareDestination(prompt), { code: 'SESSION_TARGET_MISMATCH' });
    assert.deepEqual(calls.map(([method]) => method), ['session/list']);
    assert.equal(views.size, 0);
  }
});

test('never publishes a different workspace or a create response lacking the imported session', async () => {
  const assigned = setup({ session: { workspaceId: 'other' }, listed: [workspace] });
  await assert.rejects(assigned.router.prepareDestination(prompt), { code: 'WORKSPACE_SESSION_MISSING' });
  assert.equal(assigned.calls.length, 2);
  assert.equal(assigned.views.size, 0);
  const missing = setup({ created: { ...workspace, sessionIds: ['different-chat'] } });
  await assert.rejects(missing.router.prepareDestination(prompt), { code: 'WORKSPACE_SESSION_MISSING' });
  assert.equal(missing.views.size, 0);
});

test('a workspace list from a previous login cannot register or publish on a new connection', async () => {
  const { router, calls, views } = setup({ onList: replaceClient => replaceClient() });
  await assert.rejects(router.prepareDestination(prompt), { code: 'target/offline' });
  assert.equal(calls.length, 2);
  assert.equal(views.size, 0);
});
