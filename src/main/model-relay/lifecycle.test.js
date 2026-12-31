'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { once } = require('node:events');
const { createModelRelay } = require('./index');
const { attachRelayCredential } = require('./harness');
const { resolveLocalShareEnabled, createLocalSharePreference } = require('./settings');

const target = { origin: 'https://cloud.example', userId: 'owner', spaceId: 'personal' };
const prompt = { messages: [{ role: 'user', content: 'hi' }] };

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-relay-life-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeHome(t, label, models) {
  const home = path.join(tempDir(t), label);
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'settings.yaml'), JSON.stringify({ 'llm-pi-ai': { providers: models } }));
  return home;
}

async function fakeDaemon(t) {
  let revision = 1;
  const userProviders = { keep: { api: 'openai-completions' } };
  const daemon = http.createServer(async (req, res) => {
    let text = '';
    for await (const part of req) text += part;
    const { method, payload } = JSON.parse(text);
    res.setHeader('Content-Type', 'application/json');
    if (method === 'settings/describe') {
      res.end(JSON.stringify({ result: { ok: true, value: { namespaces: [{ ns: 'llm-pi-ai', revision, user: { providers: userProviders } }] } } }));
      return;
    }
    for (const op of payload.args.ops) {
      if (op.op === 'set') userProviders[op.path[1]] = op.value;
      else delete userProviders[op.path[1]];
    }
    revision += 1;
    res.end(JSON.stringify({ result: { ok: true, value: {} } }));
  });
  daemon.listen(0, '127.0.0.1');
  await once(daemon, 'listening');
  t.after(() => { daemon.close(); daemon.closeAllConnections(); });
  const credEnv = {};
  attachRelayCredential(credEnv);
  return {
    userProviders,
    baseUrl: `http://127.0.0.1:${daemon.address().port}`,
    token: Object.values(credEnv)[0],
  };
}

async function fakeUpstream(t, replyText) {
  const upstream = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: replyText } }] }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => { upstream.close(); upstream.closeAllConnections(); });
  return `http://127.0.0.1:${upstream.address().port}/v1`;
}

async function bridgePost(baseURL, token, stream = false) {
  const res = await fetch(`${baseURL}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ model: 'chat', messages: prompt.messages, stream }),
  });
  return { status: res.status, body: await res.json() };
}

test('local share preference defaults ON and persists explicit OFF per device', async t => {
  assert.equal(resolveLocalShareEnabled(undefined), true);
  assert.equal(resolveLocalShareEnabled(null), true);
  assert.equal(resolveLocalShareEnabled(false), false);
  assert.equal(resolveLocalShareEnabled(true), true);

  const dir = tempDir(t);
  const initial = createLocalSharePreference(dir);
  assert.equal(initial.get(), true);
  initial.set(false);
  assert.equal(fs.existsSync(path.join(dir, 'model-relay-preference.json')), true);
  assert.equal(createLocalSharePreference(dir).get(), false);
  createLocalSharePreference(dir).set(true);
  assert.equal(createLocalSharePreference(dir).get(), true);

  const daemon = await fakeDaemon(t);
  const home = makeHome(t, 'relay-pref', {});
  const relay = createModelRelay({
    dshHome: home, userDataDir: dir, primaryOrigin: target.origin,
    getDaemonBaseUrl: () => daemon.baseUrl, getDaemonCookie: () => '',
  });
  t.after(() => relay.dispose());
  let vaultEnabled = false;
  relay.bindSettings({ isEnabled: () => vaultEnabled, isLocalOnlyProvider: () => true, subscribe: () => () => {} });
  assert.equal(relay.isEnabled(), true, 'relay sharing defaults ON independent of vault sync initial state');
  await relay.setEnabled(false);
  assert.equal(relay.isEnabled(), false);
  const reopened = createModelRelay({ dshHome: home, userDataDir: dir, primaryOrigin: target.origin });
  t.after(() => reopened.dispose());
  assert.equal(reopened.isEnabled(), false, 'explicit OFF survives restart');
});

test('source offline, relayList absence and caller tunnel gaps keep old session adapter and bridge route alive', async t => {
  const upstreamBase = await fakeUpstream(t, 'pong-source');
  const sourceHome = makeHome(t, 'source', {
    magpie: { api: 'openai-completions', baseURL: upstreamBase, models: [{ id: 'chat', name: 'Chat' }] },
  });
  const clientHome = makeHome(t, 'client', {});
  const daemon = await fakeDaemon(t);
  const source = createModelRelay({ dshHome: sourceHome, primaryOrigin: target.origin });
  const client = createModelRelay({
    dshHome: clientHome, primaryOrigin: target.origin,
    getDaemonBaseUrl: () => daemon.baseUrl, getDaemonCookie: () => '',
  });
  t.after(() => { source.dispose(); client.dispose(); });

  /** @type {Array<Record<string, any>>} */
  let serverCatalog = [];
  const deliverToSource = frame => {
    if (frame.type === 'modelRelayRequest') {
      void source.receive({ ...frame, targetDeviceId: 'src-dev', actorUserId: target.userId, spaceId: target.spaceId });
    }
  };
  source.connect(target, 'src-dev', frame => {
    if (frame.type === 'modelRelayRegister') serverCatalog = frame.models.map(m => ({ ...m, execution: 'relay' }));
    else client.receive(frame);
    return true;
  });
  const clientSend = frame => {
    if (frame.type === 'modelRelayList') client.receive({ ...frame, models: serverCatalog });
    if (frame.type === 'modelRelayRequest') {
      if (!serverCatalog.some(m => m.relayKey === frame.relayKey)) {
        client.receive({ type: 'modelRelayResponse', requestId: frame.requestId, done: true, error: 'MODEL_SOURCE_OFFLINE' });
      } else deliverToSource(frame);
    }
    return true;
  };
  client.connect(target, 'cli-dev', clientSend);

  const [entry] = await client.list();
  assert.ok(entry, 'default-on source model listed');
  const route = await client.resolveHarnessRoute(entry);
  assert.ok(daemon.userProviders[route.provider], 'relay provider injected into harness');
  const proxyBase = daemon.userProviders[route.provider].baseURL;

  const online = await bridgePost(proxyBase, daemon.token);
  assert.equal(online.status, 200);
  assert.equal(online.body.choices[0].message.content, 'pong-source');

  // Source temporarily disappears from relayList / disables local share.
  await source.setEnabled(false);
  assert.equal((await client.list()).length, 0);
  assert.ok(daemon.userProviders[route.provider], 'adapter survives source absence from relayList');
  const offline = await bridgePost(proxyBase, daemon.token);
  assert.equal(offline.status, 502);
  assert.deepEqual(offline.body, { error: { code: 'MODEL_SOURCE_OFFLINE', message: '来源设备当前离线' } });

  // Caller tunnel drops and reconnects (heartbeat gap) without touching the switch.
  client.disconnect();
  assert.ok(daemon.userProviders[route.provider], 'adapter survives tunnel disconnect');
  client.connect(target, 'cli-dev', clientSend);
  assert.ok(daemon.userProviders[route.provider], 'adapter survives reconnect');

  // Source returns: previously resolved adapter works immediately without re-resolving.
  await source.setEnabled(true);
  const recovered = await bridgePost(proxyBase, daemon.token);
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body.choices[0].message.content, 'pong-source');
  client.dispose();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(daemon.userProviders[route.provider], undefined, 'dispose still cleans up local relay provider');
  assert.ok(daemon.userProviders.keep, 'unrelated provider untouched');
});

test('one device stopping local sharing only unregisters its own models and never wipes peer or caller adapters', async t => {
  const upstreamABase = await fakeUpstream(t, 'from-A');
  const upstreamBBase = await fakeUpstream(t, 'from-B');
  const daemon = await fakeDaemon(t);
  const sourceA = createModelRelay({ dshHome: makeHome(t, 'src-a', { magpie: { api: 'openai-completions', baseURL: upstreamABase, models: ['chat'] } }), primaryOrigin: target.origin });
  const sourceB = createModelRelay({ dshHome: makeHome(t, 'src-b', { magpie: { api: 'openai-completions', baseURL: upstreamBBase, models: ['chat'] } }), primaryOrigin: target.origin });
  const caller = createModelRelay({
    dshHome: makeHome(t, 'caller', {}), primaryOrigin: target.origin,
    getDaemonBaseUrl: () => daemon.baseUrl, getDaemonCookie: () => '',
  });
  t.after(() => { sourceA.dispose(); sourceB.dispose(); caller.dispose(); });

  const catalogs = new Map();
  const sources = { 'src-a': sourceA, 'src-b': sourceB };
  for (const [deviceId, svc] of Object.entries(sources)) {
    svc.connect(target, deviceId, frame => {
      if (frame.type === 'modelRelayRegister') {
        if (frame.models.length) catalogs.set(deviceId, frame.models.map(m => ({ ...m, execution: 'relay' })));
        else catalogs.delete(deviceId);
      } else if (frame.type === 'modelRelayList') {
        svc.receive({ ...frame, models: [...catalogs.values()].flat() });
      } else caller.receive(frame);
      return true;
    });
  }
  caller.connect(target, 'caller-dev', frame => {
    if (frame.type === 'modelRelayList') {
      const all = [...catalogs.values()].flat();
      caller.receive({ ...frame, models: all });
    }
    if (frame.type === 'modelRelayRequest') {
      const targetSvc = sources[frame.targetDeviceId];
      const hasModel = (catalogs.get(frame.targetDeviceId) || []).some(m => m.relayKey === frame.relayKey);
      if (!targetSvc || !hasModel) {
        caller.receive({ type: 'modelRelayResponse', requestId: frame.requestId, done: true, error: 'MODEL_SOURCE_OFFLINE' });
      } else {
        targetSvc.receive({ ...frame, targetDeviceId: frame.targetDeviceId, actorUserId: target.userId, spaceId: target.spaceId });
      }
    }
    return true;
  });

  const all = await caller.list();
  assert.equal(all.length, 2);
  const entryA = all.find(m => m.sourceDeviceId === 'src-a');
  const entryB = all.find(m => m.sourceDeviceId === 'src-b');
  const routeA = await caller.resolveHarnessRoute(entryA);
  const routeB = await caller.resolveHarnessRoute(entryB);
  const baseA = daemon.userProviders[routeA.provider].baseURL;
  const baseB = daemon.userProviders[routeB.provider].baseURL;
  assert.equal((await bridgePost(baseB, daemon.token)).body.choices[0].message.content, 'from-B');

  // Windows (A) turns off model cloud switch locally via modelRelay.setEnabled(false).
  await sourceA.setEnabled(false);
  assert.equal(catalogs.has('src-a'), false, 'A unregisters its own server catalog');
  assert.equal(catalogs.has('src-b'), true, 'B server catalog preserved');
  const afterList = await caller.list();
  assert.deepEqual(afterList.map(m => m.sourceDeviceId), ['src-b'], 'caller list still sees B models');
  assert.ok(daemon.userProviders[routeA.provider], 'caller old session A adapter not destroyed');
  assert.ok(daemon.userProviders[routeB.provider], 'caller B adapter not destroyed');
  assert.equal((await bridgePost(baseB, daemon.token)).body.choices[0].message.content, 'from-B');

  const staleA = await bridgePost(baseA, daemon.token);
  assert.equal(staleA.status, 502);
  assert.deepEqual(staleA.body, { error: { code: 'MODEL_SOURCE_OFFLINE', message: '来源设备当前离线' } });

  // A can still consume B's model even while not sharing its own.
  const aToB = await sourceA.list();
  assert.deepEqual(aToB.map(m => m.sourceDeviceId), ['src-b']);

  await sourceA.setEnabled(true);
  assert.equal(catalogs.has('src-a'), true);
  assert.equal((await bridgePost(baseA, daemon.token)).body.choices[0].message.content, 'from-A');
});
