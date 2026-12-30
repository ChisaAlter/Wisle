'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { withOwnedTempDir } = require('../../../shared/fs-safe');
const { LIVE_SERVER_AVAILABLE, startLiveWisleCloudProcess, rawApiJson } = require('../../test-fixtures/cloud-live');
const { createCloudV2Foundation } = require('../index');

async function eventually(read) {
  const deadline = Date.now() + 8000;
  while (!await read()) {
    if (Date.now() > deadline) assert.fail('Timed out waiting for live share');
    await new Promise(resolve => setTimeout(resolve, 60));
  }
}

test('verified device shares by default, serves session history through the live gateway and evicts on disable', {
  skip: !LIVE_SERVER_AVAILABLE, timeout: 35000,
}, async t => {
  const live = await startLiveWisleCloudProcess();
  t.after(() => live.stop());
  await withOwnedTempDir('wisle-share-live-', async dir => {
    const harness = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/dsh-bots/rpc') return res.end(JSON.stringify({ ok: true, result: { bots: [] } }));
      if (req.url === '/dsh-bots/events?client=external') return res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
      const value = req.url === '/api/workspace/list'
        ? { items: [{ workspaceId: 'project', path: dir, title: 'Shared project', sessionIds: ['chat'] }] }
        : req.url === '/api/session/list'
          ? { items: [{ sessionId: 'chat', workspaceId: 'project', cwd: dir, updatedAtMs: Date.now() }] }
          : { records: [{ text: 'live answer' }] };
      res.end(JSON.stringify({ type: 'server-response', result: { ok: true, value } }));
    });
    await new Promise(resolve => harness.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + harness.address().port;
    const foundation = createCloudV2Foundation({
      userDataDir: dir, dshHome: dir, primaryOrigin: live.baseUrl, safeStorage: null,
      enableDeviceTunnel: true, getDaemonBaseUrl: () => origin,
    });
    try {
      const username = 'sharetest';
      const password = 'TestOnlyPass1!';
      const reg = await rawApiJson(live.baseUrl, '/api/v1/auth/register', {
        method: 'POST', body: { username, email: username + '@example.com', password },
      });
      assert.equal(reg.status, 201);
      await foundation.accounts.login({ action: 'login', usernameOrEmail: username, password });
      const session = foundation.accounts.current();
      const ctx = await foundation.accounts.requestContext(session);
      const spaceId = session.conn.spaceId;
      const peer = 'peer~' + foundation.selfMachineId + '~';
      const request = async (route, args) => (await rawApiJson(live.baseUrl, '/spaces/' + spaceId + '/api/' + route, {
        method: 'POST', token: ctx.accessToken, headers: { 'x-wisle-space-id': spaceId },
        body: { type: 'client-request', rpcId: 'share-test', payload: { args } },
      })).json;
      const visible = async () => {
        const reply = await request('workspace/list', {});
        return (reply.result?.value?.items ?? reply.items ?? []).some(w => w.workspaceId === peer + 'project');
      };
      await eventually(() => foundation.liveShare.snapshot()?.online);
      await eventually(visible);
      const page = await request('session/page', { request: { sessionId: peer + 'chat' } });
      assert.match(JSON.stringify(page), /live answer/);
      await foundation.liveShare.setEnabled(false);
      await eventually(async () => !await visible());
      const blocked = await request('session/page', { request: { sessionId: peer + 'chat' } });
      assert.doesNotMatch(JSON.stringify(blocked), /live answer/);
      assert.equal(foundation.liveShare.snapshot().enabled, false);
      await foundation.liveShare.setEnabled(true);
      await eventually(visible);
    } finally {
      foundation.dispose();
      harness.closeAllConnections();
      harness.close();
    }
  });
});

test('only the verified owner gets the initial default and closing survives tunnel replacement', async () => {
  await withOwnedTempDir('wisle-share-owner-', async dir => {
    const origin = 'https://wisle.net';
    const runtime = require('./runtime').createLiveShare({
      primaryOrigin: origin, userDataDir: dir, machineId: 'mch_' + 'b'.repeat(32), getHarnessOrigin: () => null,
    });
    const frames = [];
    const connect = (userId, spaceId = 'hub') => runtime.connect({
      userId, spaceId, origin, getRequestContext: async () => ({}),
      provider: { getAuthStatus: async () => ({ userId, accountHubSpaceId: 'hub' }) },
    }, 'device', frame => { frames.push(frame); return true; }, () => 0);
    try {
      await connect('alice', 'team');
      assert.equal(runtime.snapshot(), null);
      assert.equal(frames.length, 0);
      await connect('alice');
      assert.deepEqual(runtime.snapshot(), { enabled: true, online: false });
      await connect('bob');
      assert.equal(runtime.snapshot().enabled, false);
      await connect('alice');
      assert.equal(runtime.snapshot().enabled, true);
      await runtime.setEnabled(false);
      runtime.disconnect();
      await connect('alice');
      assert.equal(runtime.snapshot().enabled, false);
      assert.ok(frames.every(frame => frame.enabled === false));
    } finally {
      runtime.disconnect();
    }
  });
});

test('mobile file listing and one-based text pages preserve exclusions and byte reads', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { createWorkspaceAuthority } = require('../../workspace-authority');
  const { createCloudShareDispatchHandlers } = require('./cloud-share-dispatch');
  await withOwnedTempDir('wisle-share-files-', async dir => {
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'one\r\ntwo\nthree\n');
    fs.writeFileSync(path.join(dir, '.env'), 'hidden');
    fs.mkdirSync(path.join(dir, 'folder'));
    const exclusionsStore = require('./cloud-share-exclusions').createCloudShareExclusionsStore({ userDataDir: dir });
    const { handlers } = createCloudShareDispatchHandlers({
      getCloudShareContext: () => ({
        cloudShareEnabled: true, accountHubSpaceId: 'hub', ownerUserId: 'alice', exclusionsStore,
        resolveSessionContext: () => ({ sessionId: 'chat', cwd: dir }),
      }),
      getAuthority: () => createWorkspaceAuthority({ workspace: dir }),
      resolveAuthorizedTarget: (auth, cwd, rel) => ({ cwd, targetPath: auth.resolveInside(cwd, rel) }),
    });
    const call = (name, params) => handlers['host.workspaceFiles.' + name](
      { args: { workspaceFileScopeId: 'chat', ...params } }, { actorUserId: 'alice', spaceId: 'hub' });
    const list = await call('list', { path: '.' });
    assert.deepEqual(list.entries.map(e => [e.name, e.type]), [['folder', 'directory'], ['notes.txt', 'file']]);
    assert.equal(list.entries[1].size, 15);
    const read = range => call('read', { path: 'notes.txt', range });
    assert.deepEqual(await read({ offset: 2, limit: 1 }), { text: 'two', offset: 2, lines: 1, bytes: 3, eof: false });
    assert.equal((await read({ offset: 3 })).eof, true);
    assert.equal((await call('read', { path: 'notes.txt', offset: 0, length: 3 })).content, 'one');
    await assert.rejects(call('read', { path: '.env' }), { code: 'SENSITIVE_PATH_BLOCKED' });
  });
});
