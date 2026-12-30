'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { createCloudV2Foundation } = require('../cloud-v2');
const { LIVE_SERVER_AVAILABLE, startLiveWisleCloudProcess, rawApiJson } = require('../test-fixtures/cloud-live');

async function waitFor(predicate, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return;
    } catch { /* retry until deadline */ }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function makeSettings() {
  let enabled = false;
  const listeners = new Set();
  return {
    isEnabled: () => enabled,
    isLocalOnlyProvider: base => new URL(base).hostname === '127.0.0.1',
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    set(value) { enabled = value; for (const fn of listeners) fn(); },
  };
}

test('live Wisle-Cloud + dual device tunnels relay local Magpie/CCSwitch inference end-to-end', {
  skip: LIVE_SERVER_AVAILABLE ? false : 'Wisle-Cloud dist/server.js is not available',
}, async () => {
  const upstreamCalls = [];
  const upstream = http.createServer(async (req, res) => {
    let text = '';
    for await (const part of req) text += part;
    const body = JSON.parse(text);
    upstreamCalls.push({ url: req.url, body, auth: req.headers.authorization });
    if (!body.stream) {
      return res.end(JSON.stringify({
        id: 'c1', object: 'chat.completion', created: 1,
        choices: [{ message: { role: 'assistant', content: 'Magpie reply' } }],
      }));
    }
    res.setHeader('Content-Type', 'text/event-stream');
    res.write('data: {"id":"c1","choices":[{"delta":{"content":"第一段"}}]}\n\n');
    setTimeout(() => res.end('data: {"id":"c1","choices":[{"delta":{"content":"第二段"}}]}\n\ndata: [DONE]\n\n'), 15);
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');

  const live = await startLiveWisleCloudProcess();
  const nodes = [];
  try {
    const username = 'relay_e2e_owner';
    const password = 'TemporaryPassword1!';
    const reg = await rawApiJson(live.baseUrl, '/api/v1/auth/register', {
      method: 'POST', body: { username, email: `${username}@example.com`, password },
    });
    assert.equal(reg.status, 201, JSON.stringify(reg.json));
    const spaceId = reg.json.data.defaultSpace.id;
    const token = reg.json.data.accessToken;
    const enabled = await rawApiJson(live.baseUrl, `/api/v1/spaces/${spaceId}/models/settings`, {
      method: 'PUT', token, body: { enabled: true }, headers: { 'x-wisle-space-id': spaceId },
    });
    assert.equal(enabled.status, 200, JSON.stringify(enabled.json));

    const makeNode = (name, withConfig) => {
      const home = fs.mkdtempSync(path.join(live.tmpRoot, `${name}-`));
      if (withConfig) {
        fs.writeFileSync(path.join(home, '.credentials.yaml'), 'refs:\n  MAGPIE_KEY: magpie-secret-key\n', { mode: 0o600 });
        fs.mkdirSync(path.join(home, 'profiles', 'web'), { recursive: true });
        fs.writeFileSync(path.join(home, 'profiles', 'web', 'cordis.patch.yml'), [
          '- id: llm-pi-ai', '  config:', '    providers:', '      magpie:', '        api: openai-completions',
          `        baseURL: http://127.0.0.1:${upstream.address().port}/v1`, '        apiKeyEnv: MAGPIE_KEY',
          '        models:', '          - id: magpie-chat', '            name: Magpie Chat',
          '      public-api:', '        api: openai-completions', '        baseURL: https://api.example.com/v1',
          '        models:', '          - id: public-model', '',
        ].join('\n'));
      }
      const node = createCloudV2Foundation({
        userDataDir: home, dshHome: home, primaryOrigin: live.baseUrl, safeStorage: null, enableDeviceTunnel: true,
      });
      nodes.push(node);
      return node;
    };
    const source = makeNode('source', true);
    const client = makeNode('client', false);

    await source.accounts.login({ action: 'login', usernameOrEmail: username, password });
    await client.accounts.login({ action: 'login', usernameOrEmail: username, password });
    await waitFor(() => source.deviceTunnel.getStatus().state === 'connected', 'source tunnel');
    await waitFor(() => client.deviceTunnel.getStatus().state === 'connected', 'client tunnel');

    const sourceSettings = makeSettings();
    const clientSettings = makeSettings();
    source.modelRelay.bindSettings(sourceSettings);
    client.modelRelay.bindSettings(clientSettings);
    clientSettings.set(true);
    assert.deepEqual(await client.modelRelay.list(), [], 'source not yet sharing');

    sourceSettings.set(true);
    let entries = [];
    await waitFor(async () => {
      entries = await client.modelRelay.list();
      return entries.length === 1;
    }, 'relay entry visible on peer');
    const [entry] = entries;
    assert.equal(entry.execution, 'relay');
    assert.equal(entry.providerKind, 'magpie');
    assert.equal(entry.modelId, 'magpie-chat');
    assert.equal(entry.relayKey, `${entry.sourceDeviceId}:magpie:magpie-chat`);
    assert.doesNotMatch(JSON.stringify(entries), /127\.0\.0\.1|baseUrl/);

    const result = await client.modelRelay.execute(entry, { messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(result.choices[0].message.content, 'Magpie reply');
    assert.equal(upstreamCalls[0].auth, 'Bearer magpie-secret-key');
    assert.equal(upstreamCalls[0].url, '/v1/chat/completions');

    const chunks = [];
    await client.modelRelay.execute(entry, { messages: [{ role: 'user', content: 'hi' }], stream: true }, {
      onDelta: chunk => chunks.push(chunk),
    });
    assert.equal(chunks.length, 2);
    assert.equal(chunks.map(c => c.choices[0].delta.content).join(''), '第一段第二段');

    sourceSettings.set(false);
    await waitFor(async () => (await client.modelRelay.list()).length === 0, 'relay cleared on switch off');
    await assert.rejects(
      client.modelRelay.execute(entry, { messages: [{ role: 'user', content: 'hi' }] }),
      err => {
        assert.equal(err.code, 'MODEL_SOURCE_OFFLINE');
        assert.equal(err.message, '来源设备当前离线');
        assert.notEqual(err.code, 'INTERNAL_ERROR');
        return true;
      },
    );

    sourceSettings.set(true);
    await waitFor(async () => (await client.modelRelay.list()).length === 1, 'relay restored');
    source.deviceTunnel.disconnect();
    await assert.rejects(
      client.modelRelay.execute(entry, { messages: [{ role: 'user', content: 'hi' }] }),
      { code: 'MODEL_SOURCE_OFFLINE' },
    );
  } finally {
    for (const node of nodes) node.dispose();
    upstream.close();
    upstream.closeAllConnections();
    await live.stop();
  }
});
