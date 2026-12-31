'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { once } = require('node:events');
const { DesktopHostProcess } = require('../desktop-host-process');
const { isolatedEnvironment } = require('../test-fixtures/cloud-live');
const { createModelRelay } = require('./index');
const { attachRelayCredential } = require('./harness');

const harnessRoot = path.resolve(__dirname, '..', '..', '..', 'vendor', 'deepseek-harness');
const available = fs.existsSync(path.join(harnessRoot, 'apps', 'cli', 'lib', 'bin.js'));

test('Harness selectModel + prompt executes through the loopback adapter and modelRelay end-to-end', {
  skip: available ? false : 'Harness CLI bundle is not built',
}, async () => {
  const home = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'wisle-relay-harness-'));
  fs.writeFileSync(path.join(home, '.credentials.yaml'), 'refs:\n  LOCAL_MAGPIE: local-secret\n', { mode: 0o600 });
  const upstream = http.createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    assert.equal(req.headers.authorization, 'Bearer local-secret');
    assert.equal(body.model, 'chat');
    res.setHeader('Content-Type', 'text/event-stream');
    res.end('data: {"id":"x","object":"chat.completion.chunk","created":1,"choices":[{"index":0,"delta":{"role":"assistant","content":"来自本地代理的真实回复"}}]}\n\ndata: {"id":"x","object":"chat.completion.chunk","created":1,"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');

  const srcHome = path.join(home, 'source');
  fs.mkdirSync(srcHome, { recursive: true });
  fs.writeFileSync(path.join(srcHome, '.credentials.yaml'), 'refs:\n  LOCAL_MAGPIE: local-secret\n', { mode: 0o600 });
  fs.mkdirSync(path.join(srcHome, 'profiles', 'web'), { recursive: true });
  fs.writeFileSync(path.join(srcHome, 'profiles', 'web', 'cordis.patch.yml'), [
    '- id: llm-pi-ai', '  config:', '    providers:', '      magpie:', '        api: openai-completions',
    `        baseURL: http://127.0.0.1:${upstream.address().port}/v1`, '        apiKeyEnv: LOCAL_MAGPIE',
    '        models:', '          - id: chat', '            name: Chat', '',
  ].join('\n'));

  const env = isolatedEnvironment(home);
  attachRelayCredential(env);
  const host = new DesktopHostProcess({
    harnessRoot, workspace: home, dshHome: home, profile: 'web', patchFiles: [],
    host: '127.0.0.1', port: 0, env, nodeExecutable: process.execPath,
  });
  const ready = await host.start();
  const headers = { Cookie: ready.authenticationCookie, 'Content-Type': 'application/json' };
  const rpc = async (method, args) => {
    const r = await fetch(`${ready.baseUrl}/api/${method}`, {
      method: 'POST', headers,
      body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method, payload: { args } }),
    });
    return (await r.json()).result;
  };

  const sourceRelay = createModelRelay({ dshHome: srcHome, primaryOrigin: 'http://cloud.local' });
  const clientRelay = createModelRelay({
    dshHome: path.join(home, 'client'), primaryOrigin: 'http://cloud.local',
    getDaemonBaseUrl: () => ready.baseUrl, getDaemonCookie: () => ready.authenticationCookie,
  });
  try {
    const settings = { isEnabled: () => true, subscribe: () => () => {} };
    sourceRelay.bindSettings(settings);
    clientRelay.bindSettings(settings);
    sourceRelay.connect({ origin: 'http://cloud.local', userId: 'u', spaceId: 's' }, 'dev1', frame => {
      clientRelay.receive(frame);
      return true;
    });
    const entry = {
      relayKey: 'dev1:magpie:chat', label: 'Chat', modelId: 'chat', sourceDeviceId: 'dev1',
      providerKind: 'magpie', capabilities: { stream: true }, execution: 'relay',
    };
    clientRelay.connect({ origin: 'http://cloud.local', userId: 'u', spaceId: 's' }, 'dev2', frame => {
      if (frame.type === 'modelRelayList') clientRelay.receive({ ...frame, models: [entry] });
      if (frame.type === 'modelRelayRequest') {
        sourceRelay.receive({ ...frame, targetDeviceId: 'dev1', actorUserId: 'u', spaceId: 's' });
      }
      return true;
    });

    const route = await clientRelay.resolveHarnessRoute(entry);
    const session = await rpc('session/create', { request: { cwd: home } });
    assert.equal(session.ok, true, JSON.stringify(session.error));
    const sessionId = session.value.sessionId;
    const selected = await rpc('session/selectModel', { request: { sessionId, provider: route.provider, model: route.model } });
    assert.equal(selected.ok, true, JSON.stringify(selected.error));
    const prompted = await rpc('session/prompt', {
      request: { sessionId, requestId: crypto.randomUUID(), mode: 'queue', content: [{ type: 'text', text: '你好' }] },
    });
    assert.equal(prompted.ok, true, JSON.stringify(prompted.error));

    const sessionDir = path.join(home, 'storages', 'session_projcache', 'sessions');
    const hasReply = () => {
      if (!fs.existsSync(sessionDir)) return false;
      return fs.readdirSync(sessionDir).some(file => {
        if (!file.endsWith('.json')) return false;
        try { return fs.readFileSync(path.join(sessionDir, file), 'utf8').includes('来自本地代理的真实回复'); }
        catch { return false; }
      });
    };
    const deadline = Date.now() + 20_000;
    while (!hasReply() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 200));
    assert.ok(hasReply(), 'Harness persisted the relayed assistant completion');

    clientRelay.dispose();
    const cleanupDeadline = Date.now() + 15_000;
    let present = true;
    while (present && Date.now() < cleanupDeadline) {
      await new Promise(resolve => setTimeout(resolve, 200));
      const catalog = await rpc('models/catalog', {});
      assert.equal(catalog.ok, true);
      present = catalog.value.groups.some(g => g.id === route.provider);
    }
    assert.equal(present, false, 'internal adapter cleaned on dispose');
  } finally {
    sourceRelay.dispose();
    clientRelay.dispose();
    await host.stop(false);
    upstream.close();
    upstream.closeAllConnections();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Old relay session prompt maps offline source and missing adapter to clean offline copy without NO_ADAPTER', {
  skip: available ? false : 'Harness CLI bundle is not built',
}, async () => {
  const home = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'wisle-relay-offline-daemon-'));
  const upstream = http.createServer(async (req, res) => {
    for await (const _part of req) { /* drain */ }
    res.setHeader('Content-Type', 'text/event-stream');
    res.end('data: {"id":"x","object":"chat.completion.chunk","created":1,"choices":[{"index":0,"delta":{"role":"assistant","content":"ONLINE_OK"}}]}\n\ndata: {"id":"x","object":"chat.completion.chunk","created":1,"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');

  const srcHome = path.join(home, 'source');
  fs.mkdirSync(srcHome, { recursive: true });
  fs.writeFileSync(path.join(srcHome, '.credentials.yaml'), 'refs:\n  LOCAL_MAGPIE: local-secret\n', { mode: 0o600 });
  fs.mkdirSync(path.join(srcHome, 'profiles', 'web'), { recursive: true });
  fs.writeFileSync(path.join(srcHome, 'profiles', 'web', 'cordis.patch.yml'), [
    '- id: llm-pi-ai', '  config:', '    providers:', '      magpie:', '        api: openai-completions',
    `        baseURL: http://127.0.0.1:${upstream.address().port}/v1`, '        apiKeyEnv: LOCAL_MAGPIE',
    '        models:', '          - id: chat', '            name: Chat', '',
  ].join('\n'));

  const env = isolatedEnvironment(home);
  attachRelayCredential(env);
  const host = new DesktopHostProcess({
    harnessRoot, workspace: home, dshHome: home, profile: 'web', patchFiles: [],
    host: '127.0.0.1', port: 0, env, nodeExecutable: process.execPath,
  });
  const ready = await host.start();
  const headers = { Cookie: ready.authenticationCookie, 'Content-Type': 'application/json' };
  const rpc = async (method, args) => {
    const r = await fetch(`${ready.baseUrl}/api/${method}`, {
      method: 'POST', headers,
      body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method, payload: { args } }),
    });
    return (await r.json()).result;
  };

  const sourceRelay = createModelRelay({ dshHome: srcHome, primaryOrigin: 'http://cloud.local' });
  const clientRelay = createModelRelay({
    dshHome: path.join(home, 'client'), primaryOrigin: 'http://cloud.local',
    getDaemonBaseUrl: () => ready.baseUrl, getDaemonCookie: () => ready.authenticationCookie,
  });
  const sessionDir = path.join(home, 'sessions');
  const logFiles = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? logFiles(full) : entry.name.endsWith('.jsonl.zstd') ? [full] : [];
  });
  const readErrors = () => {
    if (!fs.existsSync(sessionDir)) return [];
    const out = [];
    for (const file of logFiles(sessionDir)) {
      try {
        const lines = zlib.zstdDecompressSync(fs.readFileSync(file)).toString('utf8').split('\n');
        for (const line of lines) {
          if (!line) continue;
          const event = JSON.parse(line);
          if (event.type === 'turn/end' && event.data?.reason?.kind === 'error') out.push(event.data.reason.error);
        }
      } catch { /* snapshot torn read while appending */ }
    }
    return out;
  };
  const promptAndWaitError = async (sessionId, text, expectedCount) => {
    const res = await rpc('session/prompt', {
      request: { sessionId, requestId: crypto.randomUUID(), mode: 'queue', content: [{ type: 'text', text }] },
    });
    assert.equal(res.ok, true, JSON.stringify(res.error));
    const deadline = Date.now() + 20_000;
    while (readErrors().length < expectedCount && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    const errors = readErrors();
    assert.equal(errors.length, expectedCount, JSON.stringify(errors));
    return errors.at(-1);
  };

  try {
    const settings = { isEnabled: () => true, subscribe: () => () => {} };
    sourceRelay.bindSettings(settings);
    clientRelay.bindSettings(settings);
    let sourceOffline = false;
    const entry = {
      relayKey: 'dev1:magpie:chat', label: 'Chat', modelId: 'chat', sourceDeviceId: 'dev1',
      providerKind: 'magpie', capabilities: { stream: true }, execution: 'relay',
    };
    sourceRelay.connect({ origin: 'http://cloud.local', userId: 'u', spaceId: 's' }, 'dev1', frame => {
      if (frame.type === 'modelRelayResponse' && !sourceOffline) clientRelay.receive(frame);
      return true;
    });
    clientRelay.connect({ origin: 'http://cloud.local', userId: 'u', spaceId: 's' }, 'dev2', frame => {
      if (frame.type === 'modelRelayList') clientRelay.receive({ ...frame, models: sourceOffline ? [] : [entry] });
      if (frame.type === 'modelRelayRequest') {
        if (sourceOffline) {
          clientRelay.receive({ type: 'modelRelayResponse', requestId: frame.requestId, done: true, error: 'MODEL_SOURCE_OFFLINE' });
        } else {
          sourceRelay.receive({ ...frame, targetDeviceId: 'dev1', actorUserId: 'u', spaceId: 's' });
        }
      }
      return true;
    });

    const route = await clientRelay.resolveHarnessRoute(entry);
    const session = await rpc('session/create', { request: { cwd: home } });
    assert.equal(session.ok, true, JSON.stringify(session.error));
    const sessionId = session.value.sessionId;
    const selected = await rpc('session/selectModel', { request: { sessionId, provider: route.provider, model: route.model } });
    assert.equal(selected.ok, true, JSON.stringify(selected.error));

    // Baseline online prompt succeeds so old session is genuinely bound to wisle-relay-*.
    const onlinePrompt = await rpc('session/prompt', {
      request: { sessionId, requestId: crypto.randomUUID(), mode: 'queue', content: [{ type: 'text', text: 'ONLINE_FIRST' }] },
    });
    assert.equal(onlinePrompt.ok, true);
    const onlineDeadline = Date.now() + 20_000;
    const hasOnlineReply = () => fs.existsSync(sessionDir) && logFiles(sessionDir).some(file =>
      zlib.zstdDecompressSync(fs.readFileSync(file)).toString('utf8').includes('ONLINE_OK'));
    while (!hasOnlineReply() && Date.now() < onlineDeadline) await new Promise(resolve => setTimeout(resolve, 200));
    assert.ok(hasOnlineReply(), 'initial online relay turn completed');

    // 1) Source offline / absent from relayList while provider adapter remains registered.
    sourceOffline = true;
    const first = await promptAndWaitError(sessionId, 'OFFLINE_SOURCE_PROMPT', 1);
    assert.deepEqual({ code: first.code, message: first.message }, { code: 'MODEL_SOURCE_OFFLINE', message: '来源设备当前离线' });

    // 2) Provider adapter removed from Harness settings (legacy bridge.clear condition).
    const described = await rpc('settings/describe', {});
    assert.equal(described.ok, true);
    const ns = described.value.namespaces.find(item => item.ns === 'llm-pi-ai');
    const removed = await rpc('settings/mutate', {
      ns: 'llm-pi-ai', expectedRevision: ns.revision,
      ops: [{ op: 'unset', path: ['providers', route.provider] }],
    });
    assert.equal(removed.ok, true, JSON.stringify(removed.error));
    const catalogDeadline = Date.now() + 10_000;
    let adapterGone = false;
    while (!adapterGone && Date.now() < catalogDeadline) {
      const catalog = await rpc('models/catalog', {});
      adapterGone = catalog.ok && !catalog.value.groups.some(g => g.id === route.provider);
      if (!adapterGone) await new Promise(resolve => setTimeout(resolve, 150));
    }
    assert.ok(adapterGone, 'relay adapter unregistered from harness before prompt');
    sourceOffline = false;

    const second = await promptAndWaitError(sessionId, 'MISSING_ADAPTER_PROMPT', 2);
    assert.deepEqual({ code: second.code, message: second.message }, { code: 'MODEL_SOURCE_OFFLINE', message: '来源设备当前离线' });
    assert.doesNotMatch(JSON.stringify([first, second]), /no adapter registered|NO_ADAPTER|INTERNAL_ERROR|502/u);
  } finally {
    sourceRelay.dispose();
    clientRelay.dispose();
    await host.stop(false);
    upstream.close();
    upstream.closeAllConnections();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
