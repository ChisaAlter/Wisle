'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { once } = require('node:events');
const { createModelRelay } = require('./index');

const target = { origin: 'https://cloud.example', userId: 'owner', spaceId: 'personal' };
const prompt = { messages: [{ role: 'user', content: 'Hello' }] };

function settings() {
  let enabled = false;
  const listeners = new Set();
  return {
    isEnabled: () => enabled,
    isLocalOnlyProvider: () => true,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    set(value) {
      enabled = value;
      for (const listener of listeners) listener();
    },
  };
}

async function pair(t, extra = {}) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let text = '';
    for await (const part of req) text += part;
    const body = JSON.parse(text);
    calls.push({ body, path: req.url, auth: req.headers.authorization });
    if (body.model === 'broken') {
      res.writeHead(403);
      return res.end(req.headers.authorization);
    }
    if (!body.stream) return res.end(JSON.stringify({ choices: [{ message: { content: 'Hello' } }] }));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const bytes = Buffer.from('data: {"choices":[{"delta":{"content":"欢迎"}}]}\r\n\r\ndata: [DONE]\n\n');
    const split = bytes.indexOf('欢') + 1;
    res.write(bytes.subarray(0, split));
    setImmediate(() => res.end(bytes.subarray(split)));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-relay-'));
  const baseURL = `http://127.0.0.1:${server.address().port}/v1`;
  const profile = { api: 'openai-completions', apiKeyEnv: 'LOCAL', baseURL, models: [{ id: 'chat', name: 'Chat' }] };
  fs.writeFileSync(path.join(dshHome, '.credentials.yaml'), 'refs:\n  LOCAL: private-value\n', { mode: 0o600 });
  fs.writeFileSync(path.join(dshHome, 'settings.yaml'), JSON.stringify({ 'llm-pi-ai': { providers: {
    magpie: profile,
    ccswitch: { ...profile, models: ['broken'] },
    public: { ...profile, baseURL: 'https://api.example.com' },
    private: { ...profile, baseURL: 'http://192.168.1.1' },
    other: { ...profile, api: 'anthropic-messages' },
  } } }));
  const source = createModelRelay({ dshHome, primaryOrigin: target.origin, ...extra });
  const client = createModelRelay({ dshHome: path.join(dshHome, 'peer'), primaryOrigin: target.origin, ...extra });
  const config = settings();
  const peerConfig = settings();
  source.bindSettings(config);
  client.bindSettings(peerConfig);
  t.after(() => {
    source.dispose();
    client.dispose();
    server.close();
    server.closeAllConnections();
    fs.rmSync(dshHome, { recursive: true, force: true });
  });
  const wire = [];
  let models = [];
  let now = 0;
  let expires = 0;
  source.connect(target, 'source', frame => {
    wire.push(frame);
    if (frame.type === 'modelRelayRegister') {
      models = frame.models.map(entry => ({ ...entry, execution: 'relay' }));
      expires = now + 180_000;
    } else client.receive(frame);
    return true;
  });
  peerConfig.set(true);
  client.connect(target, 'client', frame => {
    wire.push(frame);
    if (now >= expires) models = [];
    if (frame.type === 'modelRelayList') client.receive({ ...frame, models });
    if (frame.type === 'modelRelayRequest') {
      if (!models.some(m => m.relayKey === frame.relayKey)) {
        client.receive({ type: 'modelRelayResponse', requestId: frame.requestId, done: true, error: 'MODEL_SOURCE_OFFLINE' });
      } else source.receive({ ...frame, actorUserId: target.userId, spaceId: target.spaceId });
    }
    return true;
  });
  return { source, client, config, wire, calls, advance(ms) { now += ms; } };
}

test('publishes only loopback chat models by default and relays ordinary and streaming completions', async t => {
  const { client, source, wire, calls } = await pair(t);
  const initial = await client.list();
  assert.deepEqual(initial.map(m => m.relayKey), ['source:magpie:chat', 'source:ccswitch:broken'], 'sharing defaults ON without settings opt-in');
  await source.setEnabled(false);
  assert.deepEqual(await client.list(), []);
  await source.setEnabled(true);
  const entries = await client.list();
  assert.deepEqual(entries.map(m => m.relayKey), ['source:magpie:chat', 'source:ccswitch:broken']);
  const [chat, broken] = entries;
  const result = await client.execute(chat, { ...prompt, model: 'wrong', headers: { authorization: 'injected' } });
  assert.equal(result.choices[0].message.content, 'Hello');
  assert.deepEqual(calls[0], {
    path: '/v1/chat/completions', body: { ...prompt, model: 'chat' }, auth: 'Bearer private-value',
  });
  const chunks = [];
  await client.execute(chat, { ...prompt, stream: true }, { onDelta: chunk => chunks.push(chunk) });
  assert.equal(chunks[0].choices[0].delta.content, '欢迎');
  await assert.rejects(client.execute(broken, prompt), { code: 'MODEL_PROVIDER_ERROR' });
  await assert.rejects(client.execute({ ...chat, modelId: 'wrong' }, prompt), { code: 'MODEL_UNAVAILABLE' });
  assert.doesNotMatch(JSON.stringify(wire), /127\.0\.0\.1|private-value|injected|INTERNAL_ERROR/);
});

test('refreshes every minute; expiry, disabling and disconnect make stale selections unavailable', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { client, source, config, advance } = await pair(t);
  config.set(true);
  const [entry] = await client.list();
  advance(60_000);
  t.mock.timers.tick(60_000);
  advance(120_000);
  assert.equal((await client.list()).length, 2);
  advance(60_000);
  async function offline() {
    assert.deepEqual(await client.list(), []);
    await assert.rejects(client.execute(entry, prompt), { code: 'MODEL_SOURCE_OFFLINE', message: '来源设备当前离线' });
  }
  await offline();
  t.mock.timers.tick(60_000);
  await source.setEnabled(false);
  await offline();
  await source.setEnabled(true);
  assert.equal((await client.list()).length, 2);
  source.disconnect();
  await offline();
});

test('rejects mismatched actor, space and device before calling the provider', async t => {
  const { client, source, config, wire, calls } = await pair(t);
  config.set(true);
  const [entry] = await client.list();
  const before = wire.length;
  for (const invalid of [{ actorUserId: 'other' }, { spaceId: 'other' }, { targetDeviceId: 'other' }]) {
    source.receive({
      ...entry, type: 'modelRelayRequest', requestId: 'unauthorized', targetDeviceId: 'source',
      actorUserId: target.userId, spaceId: target.spaceId, payload: prompt, ...invalid,
    });
  }
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(wire.length, before);
  assert.deepEqual(calls, []);
});

test('resolveHarnessRoute registers an isolated Harness provider backed by a token-guarded loopback proxy', async t => {
  const daemonCalls = [];
  const daemon = http.createServer(async (req, res) => {
    let text = '';
    for await (const part of req) text += part;
    daemonCalls.push({ cookie: req.headers.cookie, frame: JSON.parse(text) });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ result: { ok: true, value: req.url.includes('settings/describe') ? { namespaces: [{ ns: 'llm-pi-ai', revision: 3 }] } : {} } }));
  });
  daemon.listen(0, '127.0.0.1');
  await once(daemon, 'listening');
  t.after(() => { daemon.close(); daemon.closeAllConnections(); });
  const daemonUrl = `http://127.0.0.1:${daemon.address().port}`;
  const { attachRelayCredential } = require('./harness');
  const credEnv = {};
  attachRelayCredential(credEnv);
  const token = Object.values(credEnv)[0];

  const { client, config } = await pair(t, {
    getDaemonBaseUrl: () => daemonUrl, getDaemonCookie: () => 'dsh_session=local',
  });
  config.set(true);
  const [entry] = await client.list();
  const route = await client.resolveHarnessRoute(entry);
  assert.match(route.provider, /^wisle-relay-[0-9a-f]{24}$/);
  assert.equal(route.model, 'chat');
  const mutate = daemonCalls.find(c => c.frame.method === 'settings/mutate');
  const profile = mutate.frame.payload.args.ops[0].value;
  assert.equal(profile.apiKeyEnv, Object.keys(credEnv)[0]);
  assert.doesNotMatch(JSON.stringify(profile), new RegExp(token));
  assert.ok(mutate.frame.payload.args.expectedRevision === 3);

  const url = `${profile.baseURL}/chat/completions`;
  const post = (headers = {}, stream = false) => fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...headers },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], stream, model: 'chat' }),
  });
  const plain = await (await post()).json();
  assert.equal(plain.choices[0].message.content, 'Hello');
  const sse = await (await post({}, true)).text();
  assert.match(sse, /欢迎/);
  assert.match(sse, /data: \[DONE\]/);
  assert.equal((await post({ Authorization: 'Bearer wrong' })).status, 403);
  assert.equal((await post({ Origin: 'http://evil.example' })).status, 403);

  // Disconnect keeps the registered adapter and loopback route; calls fail cleanly offline until reconnect.
  client.disconnect();
  const offlineRes = await post();
  assert.equal(offlineRes.status, 502);
  assert.deepEqual(await offlineRes.json(), { error: { code: 'MODEL_SOURCE_OFFLINE', message: '来源设备当前离线' } });
  await assert.rejects(client.resolveHarnessRoute(entry), { code: 'MODEL_SOURCE_OFFLINE' });
});

test('SSE stream settles on [DONE] without waiting for socket close and parses EOF tail without blank line', async t => {
  let closeTimer;
  const server = http.createServer(async (req, res) => {
    let text = '';
    for await (const part of req) text += part;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (req.url.includes('tail')) {
      res.end('data: {"choices":[{"delta":{"content":"末尾"}}]}\n');
      return;
    }
    res.write('data: {"choices":[{"delta":{"content":"立即完成"}}]}\n\ndata: [DONE]\n\n');
    closeTimer = setTimeout(() => res.end(), 8_000);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-sse-done-'));
  fs.writeFileSync(path.join(dshHome, 'settings.yaml'), JSON.stringify({ 'llm-pi-ai': { providers: {
    magpie: { api: 'openai-completions', baseURL: `http://127.0.0.1:${server.address().port}`, models: ['m'] },
  } } }));
  const source = createModelRelay({ dshHome, primaryOrigin: target.origin });
  const client = createModelRelay({ dshHome: path.join(dshHome, 'peer'), primaryOrigin: target.origin });
  const cfg = settings();
  source.bindSettings(cfg);
  client.bindSettings(cfg);
  t.after(() => {
    clearTimeout(closeTimer);
    source.dispose(); client.dispose();
    server.close(); server.closeAllConnections();
    fs.rmSync(dshHome, { recursive: true, force: true });
  });
  cfg.set(true);
  source.connect(target, 'src', frame => { client.receive(frame); return true; });
  client.connect(target, 'dst', frame => {
    source.receive({ ...frame, targetDeviceId: 'src', actorUserId: target.userId, spaceId: target.spaceId });
    return true;
  });
  client.list = async () => [{ relayKey: 'src:magpie:m', sourceDeviceId: 'src', modelId: 'm', execution: 'relay' }];
  const chunks = [];
  const started = Date.now();
  await client.execute((await client.list())[0], { ...prompt, stream: true }, { onDelta: c => chunks.push(c) });
  assert.ok(Date.now() - started < 2_000, 'resolved before the 8s socket-close timer');
  assert.equal(chunks[0].choices[0].delta.content, '立即完成');

  // EOF single-line tail event without trailing blank line
  server.removeAllListeners('request');
  server.on('request', (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: {"choices":[{"delta":{"content":"尾"}}]}');
  });
  const tailChunks = [];
  await client.execute((await client.list())[0], { ...prompt, stream: true }, { onDelta: c => tailChunks.push(c) });
  assert.equal(tailChunks.at(-1).choices[0].delta.content, '尾');
});

test('Harness route mutations are serialized, retry conflicts and reconcile orphaned wisle-relay providers', async (t) => {
  let revision = 10;
  let userProviders = { 'wisle-relay-orphan0000000000000001': { api: 'openai-completions' }, keep: {} };
  const daemon = http.createServer(async (req, res) => {
    let text = '';
    for await (const part of req) text += part;
    const { method, payload } = JSON.parse(text);
    res.setHeader('Content-Type', 'application/json');
    if (method === 'settings/describe') {
      res.end(JSON.stringify({ result: { ok: true, value: { namespaces: [{ ns: 'llm-pi-ai', revision, user: { providers: userProviders } }] } } }));
      return;
    }
    const args = payload.args;
    await new Promise(r => setTimeout(r, 15));
    if (args.expectedRevision !== revision) {
      res.end(JSON.stringify({ result: { ok: false, error: { code: 'settings/conflict', message: 'revision mismatch' } } }));
      return;
    }
    for (const op of args.ops) {
      if (op.op === 'set') userProviders[op.path[1]] = op.value;
      else delete userProviders[op.path[1]];
    }
    revision += 1;
    res.end(JSON.stringify({ result: { ok: true, value: {} } }));
  });
  daemon.listen(0, '127.0.0.1');
  await once(daemon, 'listening');
  const relay = createModelRelay({
    dshHome: '/nonexistent', primaryOrigin: target.origin,
    getDaemonBaseUrl: () => `http://127.0.0.1:${daemon.address().port}`, getDaemonCookie: () => '',
  });
  t.after(() => { relay.dispose(); daemon.close(); daemon.closeAllConnections(); });
  const settingsApi = settings();
  relay.bindSettings(settingsApi);
  settingsApi.set(true);
  relay.connect(target, 'client', frame => {
    if (frame.type === 'modelRelayList') {
      relay.receive({
        ...frame,
        models: [1, 2, 3].map(i => ({ execution: 'relay', relayKey: `src:m${i}`, sourceDeviceId: 'src', modelId: `m${i}` })),
      });
    }
    return true;
  });
  const routes = await Promise.all([1, 2, 3].map(async i =>
    relay.resolveHarnessRoute({ execution: 'relay', relayKey: `src:m${i}`, sourceDeviceId: 'src', modelId: `m${i}` })));
  assert.equal(new Set(routes.map(r => r.provider)).size, 3);
  for (const r of routes) assert.ok(userProviders[r.provider], `provider ${r.provider} registered`);
  assert.equal(userProviders['wisle-relay-orphan0000000000000001'], undefined, 'orphan removed');
  assert.ok(userProviders.keep, 'unrelated provider untouched');
  relay.dispose();
  await new Promise(r => setTimeout(r, 150));
  for (const r of routes) assert.equal(userProviders[r.provider], undefined, `provider ${r.provider} removed on dispose`);
  assert.ok(userProviders.keep);
});

test('Failed first reconcile still cleans orphans on retry and shared providers survive one failed twin', async (t) => {
  let revision = 1;
  let mutateCount = 0;
  const orphan = 'wisle-relay-orphan99999999999999999';
  let userProviders = { [orphan]: { api: 'openai-completions' } };
  const daemon = http.createServer(async (req, res) => {
    let text = '';
    for await (const part of req) text += part;
    const { method, payload } = JSON.parse(text);
    res.setHeader('Content-Type', 'application/json');
    if (method === 'settings/describe') {
      res.end(JSON.stringify({ result: { ok: true, value: { namespaces: [{ ns: 'llm-pi-ai', revision, user: { providers: userProviders } }] } } }));
      return;
    }
    mutateCount += 1;
    const seq = mutateCount;
    if (seq === 1) {
      await new Promise(r => setTimeout(r, 40));
      res.end(JSON.stringify({ result: { ok: false, error: { code: 'disk_full', message: 'injected failure' } } }));
      return;
    }
    await new Promise(r => setTimeout(r, 5));
    for (const op of payload.args.ops) {
      if (op.op === 'set') userProviders[op.path[1]] = op.value;
      else delete userProviders[op.path[1]];
    }
    revision += 1;
    res.end(JSON.stringify({ result: { ok: true, value: {} } }));
  });
  daemon.listen(0, '127.0.0.1');
  await once(daemon, 'listening');
  const relay = createModelRelay({
    dshHome: '/nonexistent', primaryOrigin: target.origin,
    getDaemonBaseUrl: () => `http://127.0.0.1:${daemon.address().port}`, getDaemonCookie: () => '',
  });
  t.after(() => { relay.dispose(); daemon.close(); daemon.closeAllConnections(); });
  const cfg = settings();
  relay.bindSettings(cfg);
  cfg.set(true);
  const targetEntry = { execution: 'relay', relayKey: 'src:magpie:shared', sourceDeviceId: 'src', modelId: 'shared' };
  relay.connect(target, 'client', frame => {
    if (frame.type === 'modelRelayList') relay.receive({ ...frame, models: [targetEntry] });
  });
  await assert.rejects(relay.resolveHarnessRoute(targetEntry), /injected failure/);
  assert.ok(userProviders[orphan], 'failed reconcile did not remove orphan yet');
  assert.equal(Object.keys(userProviders).some(k => k.startsWith('wisle-relay-') && k !== orphan), false, 'failed set not persisted');

  await relay.resolveHarnessRoute(targetEntry);
  assert.equal(userProviders[orphan], undefined, 'retry reconciled the orphan');
  relay.dispose();
  await new Promise(r => setTimeout(r, 120));

  // Fresh daemon where twin A fails and twin B succeeds for the same relayKey.
  let rev2 = 5;
  let calls2 = 0;
  const providers2 = {};
  const daemon2 = http.createServer(async (req, res) => {
    let text = '';
    for await (const part of req) text += part;
    const { method, payload } = JSON.parse(text);
    res.setHeader('Content-Type', 'application/json');
    if (method === 'settings/describe') {
      res.end(JSON.stringify({ result: { ok: true, value: { namespaces: [{ ns: 'llm-pi-ai', revision: rev2, user: { providers: providers2 } }] } } }));
      return;
    }
    calls2 += 1;
    if (calls2 === 1) {
      await new Promise(r => setTimeout(r, 30));
      res.end(JSON.stringify({ result: { ok: false, error: { code: 'io_error', message: 'twin A fails' } } }));
      return;
    }
    for (const op of payload.args.ops) {
      if (op.op === 'set') providers2[op.path[1]] = op.value;
      else delete providers2[op.path[1]];
    }
    rev2 += 1;
    res.end(JSON.stringify({ result: { ok: true, value: {} } }));
  });
  daemon2.listen(0, '127.0.0.1');
  await once(daemon2, 'listening');
  const relay2 = createModelRelay({
    dshHome: '/nonexistent', primaryOrigin: target.origin,
    getDaemonBaseUrl: () => `http://127.0.0.1:${daemon2.address().port}`, getDaemonCookie: () => '',
  });
  t.after(() => { relay2.dispose(); daemon2.close(); daemon2.closeAllConnections(); });
  relay2.bindSettings(cfg);
  relay2.connect(target, 'client', frame => {
    if (frame.type === 'modelRelayList') relay2.receive({ ...frame, models: [targetEntry] });
  });
  const results = await Promise.allSettled([relay2.resolveHarnessRoute(targetEntry), relay2.resolveHarnessRoute(targetEntry)]);
  assert.equal(results[0].status, 'rejected');
  assert.equal(results[1].status, 'fulfilled');
  const winner = results[1].value.provider;
  assert.ok(providers2[winner], 'twin B left provider registered');
  relay2.dispose();
  await new Promise(r => setTimeout(r, 120));
  assert.equal(providers2[winner], undefined, 'shared provider still owned by surviving twin and cleaned on dispose');
});
