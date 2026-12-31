'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const YAML = require('yaml');
const { createModelVaultSync, isLocalOnlyProvider } = require('./index');
const { canonicalJsonSha256 } = require('../device-tunnel/device-rpc-handler');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-vault-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeCreds(dshHome, refs) {
  fs.writeFileSync(path.join(dshHome, '.credentials.yaml'),
    YAML.stringify({ version: 1, refs }), { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(path.join(dshHome, '.credentials.yaml'), 0o600);
}

function createFakeHarness(dshHome, initialProviders = {}, initialRefs = {}) {
  const state = { revision: 1, user: { providers: { ...initialProviders } }, refs: { ...initialRefs }, calls: [] };
  const persist = () => writeCreds(dshHome, state.refs);
  persist();
  return {
    state,
    rpc: async (method, args) => {
      state.calls.push({ method, args });
      if (method === 'settings/describe') {
        const pi = {
          ns: 'llm-pi-ai', revision: state.revision,
          value: { providers: { ...state.user.providers } }, user: { providers: { ...state.user.providers } },
        };
        return { namespaces: [pi] };
      }
      if (method === 'credentials/set') {
        state.refs[args.ref] = args.value;
        persist();
        return {};
      }
      if (method === 'credentials/unset') {
        delete state.refs[args.ref];
        persist();
        return {};
      }
      if (method === 'settings/mutate') {
        assert.equal(args.expectedRevision, state.revision, 'optimistic concurrency revision');
        for (const op of args.ops) {
          assert.deepEqual(op.path[0], 'providers');
          if (op.op === 'set') state.user.providers[op.path[1]] = structuredClone(op.value);
          else if (op.op === 'unset') delete state.user.providers[op.path[1]];
        }
        state.revision += 1;
        return {};
      }
      throw new Error(`Unexpected RPC ${method}`);
    },
  };
}

function createMockServer(seedSpaces = {}) {
  const spaces = new Map(Object.entries(seedSpaces));
  const requests = [];
  const ensure = (userId, spaceId) => {
    const key = `${userId}/${spaceId}`;
    if (!spaces.has(key)) spaces.set(key, { enabled: false, version: 1, models: new Map(), tombstones: new Map() });
    return spaces.get(key);
  };
  const transport = async (url, init) => {
    const parsed = new URL(url);
    const headers = init.headers;
    const userId = headers.Authorization === 'Bearer token-alice' ? 'alice' : null;
    const spaceId = parsed.pathname.split('/')[4];
    requests.push({ method: init.method, path: parsed.pathname, query: parsed.search, spaceId, body: init.body ? JSON.parse(init.body) : undefined });
    const json = (status, data) => ({ ok: status >= 200 && status < 300, status, json: () => ({ data }) });
    if (!userId || !spaceId || headers['X-Wisle-Space-Id'] !== spaceId) return json(403, { code: 'FORBIDDEN' });
    const s = spaces.get(`${userId}/${spaceId}`);
    if (!s) return json(403, { code: 'SPACE_FORBIDDEN' });
    if (parsed.pathname.endsWith('/models/settings')) {
      if (init.method === 'PUT') {
        s.enabled = init.body ? JSON.parse(init.body).enabled : false;
      }
      return json(200, { enabled: s.enabled });
    }
    if (!s.enabled && !parsed.pathname.match(/\/models\/[^/]+$/)) return json(403, { code: 'VAULT_DISABLED' });
    if (parsed.pathname.endsWith('/models')) {
      const since = Number(parsed.searchParams.get('sinceVersion') || 0);
      return json(200, {
        version: s.version,
        models: [...s.models.values()].map(({ apiKey, ...row }) => ({ ...row, hasCredential: true })),
        deleted: since ? [...s.tombstones.values()].filter(item => item.version > since) : [],
      });
    }
    if (parsed.pathname.endsWith('/credential')) {
      if (!s.enabled) return json(403, { code: 'VAULT_DISABLED' });
      const id = decodeURIComponent(parsed.pathname.split('/').at(-2));
      const row = s.models.get(id);
      if (!row) return json(404, { code: 'NOT_FOUND' });
      return json(200, { id, version: row.version, apiKey: row.apiKey });
    }
    if (parsed.pathname.includes('/models/')) {
      const id = decodeURIComponent(parsed.pathname.split('/').at(-1));
      s.version += 1;
      const existing = s.models.get(id);
      const body = JSON.parse(init.body);
      s.models.set(id, { ...existing, ...body, id, version: s.version });
      s.tombstones.delete(id);
      const { apiKey: _key, ...row } = s.models.get(id);
      return json(200, { ...row, hasCredential: true });
    }
    return json(404, {});
  };
  return { spaces, requests, ensure, transport };
}

function makeSession({ connectionId = 'conn-1', origin = 'https://cloud.example.test', userId = 'alice', spaceId = 'sp-1' } = {}) {
  return { generationId: 1, conn: { connectionId, kind: 'primary-cloud', origin, userId, spaceId, tenantId: null } };
}

function createAccounts(initialSession) {
  let active = initialSession;
  const listeners = new Set();
  return {
    current: () => active,
    set(session) { active = session; for (const fn of listeners) fn(); },
    requestContext: async session => ({
      accessToken: session.conn.userId === 'alice' ? 'token-alice' : 'token-bob',
      connectionId: session.conn.connectionId, userId: session.conn.userId, spaceId: session.conn.spaceId, signal: new AbortController().signal,
    }),
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
}

async function settle() {
  for (let i = 0; i < 8; i += 1) await new Promise(resolve => setImmediate(resolve));
}

test('isLocalOnlyProvider rejects loopback, private and non-HTTPS endpoints while allowing public HTTPS', () => {
  for (const url of ['http://127.0.0.1:3425/v1', 'https://localhost:11434/v1', 'https://192.168.1.10/v1',
    'https://10.0.0.8/v1', 'http://magpie.internal/v1', 'http://api.example.com/v1', 'not-a-url']) {
    assert.equal(isLocalOnlyProvider(url), true, url);
  }
  assert.equal(isLocalOnlyProvider(''), false, 'omitted baseURL uses built-in default endpoint');
  assert.equal(isLocalOnlyProvider('https://openrouter.ai/api/v1'), false);
  assert.equal(isLocalOnlyProvider('https://api.deepseek.com/anthropic'), false);
});

test('default OFF: never pulls or publishes until enabled; cross-space calls are refused by server', async (t) => {
  const root = tempDir(t);
  const dshHome = path.join(root, 'dsh');
  fs.mkdirSync(dshHome, { recursive: true });
  writeCreds(dshHome, { OR_KEY: 'sk-local-openrouter' });
  const harness = createFakeHarness(dshHome, {
    'my-openrouter': {
      displayName: 'OpenRouter', api: 'openai-completions', baseURL: 'https://openrouter.ai/api/v1',
      apiKeyEnv: 'OR_KEY', models: [{ id: 'vendor/model-a', name: 'Model A' }],
    },
    magpie: {
      displayName: 'Magpie', api: 'openai-completions', baseURL: 'http://127.0.0.1:3425/v1',
      apiKeyEnv: 'OR_KEY', models: [{ id: 'magpie-local', name: 'Magpie' }],
    },
  }, { OR_KEY: 'sk-local-openrouter' });
  const server = createMockServer();
  server.ensure('alice', 'sp-1');
  const accounts = createAccounts(makeSession());
  const svc = createModelVaultSync({
    accounts, primaryOrigin: 'https://cloud.example.test', userDataDir: root, dshHome, machineId: 'dev-a',
    rpc: harness.rpc, transport: server.transport, publicEndpoint: async url => !isLocalOnlyProvider(url), pollIntervalMs: 60_000,
  });
  t.after(() => svc.dispose());
  await settle();
  assert.equal(svc.isEnabled(), false);
  assert.equal(server.requests.filter(r => r.path.endsWith('/models') || r.path.includes('credential')).length, 0);
  assert.equal(harness.state.calls.some(c => c.method === 'settings/mutate'), false);

  await svc.setEnabled(true);
  assert.equal(svc.isEnabled(), true);
  const upserts = server.requests.filter(r => r.method === 'PUT' && r.path.includes('/models/network-'));
  assert.equal(upserts.length, 1, 'only public HTTPS provider published');
  assert.equal(upserts[0].body.label, 'OpenRouter');
  assert.equal(upserts[0].body.apiKey, 'sk-local-openrouter');
  assert.equal(upserts[0].body.models[0].id, 'vendor/model-a');

  const otherSpace = await server.transport('https://cloud.example.test/api/v1/spaces/sp-2/models?sinceVersion=0', {
    method: 'GET', headers: { Authorization: 'Bearer token-alice', 'X-Wisle-Space-Id': 'sp-2' },
  });
  assert.equal(otherSpace.status, 403, 'server rejects space without membership');
  const spoofedHeader = await server.transport('https://cloud.example.test/api/v1/spaces/sp-2/models?sinceVersion=0', {
    method: 'GET', headers: { Authorization: 'Bearer token-alice', 'X-Wisle-Space-Id': 'sp-1' },
  });
  assert.equal(spoofedHeader.status, 403, 'path and header space mismatch rejected');
});

test('pulls peer models into native catalog, skips self-published echo, syncs deletes, and cleans up on disable', async (t) => {
  const root = tempDir(t);
  const dshHome = path.join(root, 'dsh');
  fs.mkdirSync(dshHome, { recursive: true });
  writeCreds(dshHome, {});
  const harness = createFakeHarness(dshHome, {
    mine: {
      displayName: 'Mine', api: 'anthropic', baseURL: 'https://api.anthropic.com', apiKeyEnv: 'ANTHROPIC_KEY',
      models: [{ id: 'claude-test', name: 'Claude Test' }],
    },
  }, { ANTHROPIC_KEY: 'sk-ant-local-secret' });
  const server = createMockServer();
  const s1 = server.ensure('alice', 'sp-1');
  s1.enabled = true;
  s1.version = 4;
  s1.models.set('peer-entry', {
    id: 'peer-entry', version: 4, label: 'Peer Claude', baseUrl: 'https://peer-gateway.example.com/anthropic',
    apiFormat: 'anthropic', enabled: true, models: [{ id: 'claude-peer', label: 'Claude Peer', contextWindow: 200000 }],
    apiKey: 'sk-peer-key-should-never-log',
  });

  const originalConsole = [console.log, console.warn, console.error];
  const logged = [];
  for (const name of ['log', 'warn', 'error']) {
    console[name] = (...args) => logged.push(args.map(String).join(' '));
  }
  t.after(() => { ['log', 'warn', 'error'].forEach((k, i) => { console[k] = originalConsole[i]; }); });

  const accounts = createAccounts(makeSession());
  const svc = createModelVaultSync({
    accounts, primaryOrigin: 'https://cloud.example.test', userDataDir: root, dshHome, machineId: 'dev-b',
    rpc: harness.rpc, transport: server.transport, publicEndpoint: async url => !isLocalOnlyProvider(url), pollIntervalMs: 60_000,
  });
  t.after(() => svc.dispose());
  await settle();

  // Enable and pull peer model into llm-pi-ai.
  await svc.setEnabled(true);
  const injectedRoute = Object.keys(harness.state.user.providers).find(key => key.startsWith('wisle-vault-'));
  assert.ok(injectedRoute, 'peer provider injected under wisle-vault-* route');
  const injected = harness.state.user.providers[injectedRoute];
  assert.equal(injected.api, 'anthropic-messages');
  assert.equal(injected.baseURL, 'https://peer-gateway.example.com/anthropic');
  assert.equal(injected.models[0].contextWindow, 200000);
  assert.match(injected.apiKeyEnv, /^WISLE_VAULT_/);
  assert.equal(harness.state.refs[injected.apiKeyEnv], 'sk-peer-key-should-never-log');

  // Manual provider is still published, but pulled wisle-vault provider is never re-published (loop prevention).
  const upsertBodies = server.requests.filter(r => r.method === 'PUT').map(r => r.body.baseUrl);
  assert.ok(upsertBodies.includes('https://api.anthropic.com'));
  assert.ok(!upsertBodies.includes('https://peer-gateway.example.com/anthropic'));

  // Incremental refresh: no extra credential fetches when version unchanged.
  const credCallsBefore = server.requests.filter(r => r.path.endsWith('/credential')).length;
  await svc.refresh();
  assert.equal(server.requests.filter(r => r.path.endsWith('/credential')).length, credCallsBefore);
  assert.ok(server.requests.some(r => /sinceVersion=\d+/.test(r.query || '') && !r.query.endsWith('sinceVersion=0')));

  // Remote tombstone removes only our injected route and credential; manual provider survives.
  s1.models.delete('peer-entry');
  s1.version += 1;
  s1.tombstones.set('peer-entry', { id: 'peer-entry', version: s1.version });
  await svc.refresh();
  assert.equal(harness.state.user.providers[injectedRoute], undefined);
  assert.equal(harness.state.refs[injected.apiKeyEnv], undefined);
  assert.ok(harness.state.user.providers.mine, 'user manual provider untouched');
  assert.equal(harness.state.refs.ANTHROPIC_KEY, 'sk-ant-local-secret');

  // Disable cleans everything injected while preserving manual configuration, and stops future pulls.
  s1.version += 1;
  s1.models.set('later-entry', {
    id: 'later-entry', version: s1.version, label: 'Later', baseUrl: 'https://later.example.com/v1',
    apiFormat: 'openai', enabled: true, models: [{ id: 'm2', label: 'M2' }], apiKey: 'sk-later',
  });
  await svc.refresh();
  assert.equal(Object.keys(harness.state.user.providers).some(k => k.startsWith('wisle-vault-')), true);
  await svc.setEnabled(false);
  assert.equal(svc.isEnabled(), false);
  assert.equal(s1.enabled, false, 'server preference disabled');
  assert.equal(Object.keys(harness.state.user.providers).some(k => k.startsWith('wisle-vault-')), false);
  assert.ok(harness.state.user.providers.mine);
  const listCallsBefore = server.requests.filter(r => r.query?.includes('sinceVersion')).length;
  await svc.refresh();
  assert.equal(server.requests.filter(r => r.query?.includes('sinceVersion')).length, listCallsBefore, 'no further list pulls while off');
  assert.equal(Object.keys(harness.state.user.providers).some(k => k.startsWith('wisle-vault-')), false);

  // Re-enabled from another client in the same space: this client converges on the next sync cycle.
  s1.enabled = true;
  await svc.refresh();
  assert.equal(svc.isEnabled(), true);
  assert.equal(Object.keys(harness.state.user.providers).some(k => k.startsWith('wisle-vault-')), true);

  assert.deepEqual(logged, [], 'nothing logged at all');
  assert.ok(!fs.readFileSync(path.join(root, 'model-vault-index.json'), 'utf8').includes('sk-'));
});

test('switching space or account removes previous space injections and never crosses space scope', async (t) => {
  const root = tempDir(t);
  const dshHome = path.join(root, 'dsh');
  fs.mkdirSync(dshHome, { recursive: true });
  writeCreds(dshHome, {});
  const harness = createFakeHarness(dshHome);
  const server = createMockServer();
  server.ensure('alice', 'sp-1').enabled = true;
  const sp1 = server.spaces.get('alice/sp-1');
  sp1.models.set('m-sp1', {
    id: 'm-sp1', version: 1, label: 'Space One', baseUrl: 'https://sp1.example.com/v1', apiFormat: 'openai',
    enabled: true, models: [{ id: 'm1', label: 'M1' }], apiKey: 'sk-space-one',
  });
  sp1.version = 1;
  const sp2 = server.ensure('alice', 'sp-2');
  sp2.enabled = true;
  sp2.version = 1;
  sp2.models.set('m-sp2', {
    id: 'm-sp2', version: 1, label: 'Space Two', baseUrl: 'https://sp2.example.com/v1', apiFormat: 'openai',
    enabled: true, models: [{ id: 'm2', label: 'M2' }], apiKey: 'sk-space-two',
  });

  const accounts = createAccounts(makeSession({ spaceId: 'sp-1' }));
  const svc = createModelVaultSync({
    accounts, primaryOrigin: 'https://cloud.example.test', userDataDir: root, dshHome, machineId: 'dev-c',
    rpc: harness.rpc, transport: server.transport, publicEndpoint: async url => !isLocalOnlyProvider(url), pollIntervalMs: 60_000,
  });
  t.after(() => svc.dispose());
  await settle();
  await svc.setEnabled(true);
  assert.deepEqual(Object.values(harness.state.user.providers).map(p => p.displayName), ['Space One']);

  accounts.set(makeSession({ connectionId: 'conn-1', spaceId: 'sp-2' }));
  await svc.refresh();
  assert.deepEqual(Object.values(harness.state.user.providers).map(p => p.displayName), ['Space Two']);
  assert.ok(Object.values(harness.state.refs).includes('sk-space-two'));
  assert.ok(!Object.values(harness.state.refs).includes('sk-space-one'));

  accounts.set(null);
  await svc.refresh();
  assert.deepEqual(harness.state.user.providers, {});
  assert.deepEqual(harness.state.refs, {});
});

test('disabled remote entry or loopback remote baseUrl is never injected', async (t) => {
  const root = tempDir(t);
  const dshHome = path.join(root, 'dsh');
  fs.mkdirSync(dshHome, { recursive: true });
  const harness = createFakeHarness(dshHome);
  const server = createMockServer();
  const s = server.ensure('alice', 'sp-1');
  s.enabled = true;
  s.version = 2;
  s.models.set('off', {
    id: 'off', version: 1, label: 'Disabled', baseUrl: 'https://ok.example.com/v1', apiFormat: 'openai',
    enabled: false, models: [{ id: 'x', label: 'X' }], apiKey: 'sk-off',
  });
  s.models.set('relay-like', {
    id: 'relay-like', version: 2, label: 'Localhost Relay', baseUrl: 'http://127.0.0.1:3425/v1', apiFormat: 'openai',
    enabled: true, models: [{ id: 'y', label: 'Y' }], apiKey: 'sk-local',
  });
  const svc = createModelVaultSync({
    accounts: createAccounts(makeSession()), primaryOrigin: 'https://cloud.example.test', userDataDir: root, dshHome, machineId: 'dev-d',
    rpc: harness.rpc, transport: server.transport, publicEndpoint: async url => !isLocalOnlyProvider(url), pollIntervalMs: 60_000,
  });
  t.after(() => svc.dispose());
  await settle();
  await svc.setEnabled(true);
  assert.deepEqual(harness.state.user.providers, {});
  assert.equal(Object.keys(harness.state.refs).length, 0);
  assert.ok(canonicalJsonSha256(svc.isLocalOnlyProvider('http://127.0.0.1:1')));
});

test('preserves user-edited injected profile on cleanup and rejects mismatched session context', async (t) => {
  const root = tempDir(t);
  const dshHome = path.join(root, 'dsh');
  fs.mkdirSync(dshHome, { recursive: true });
  writeCreds(dshHome, {});
  const harness = createFakeHarness(dshHome);
  const server = createMockServer();
  const s = server.ensure('alice', 'sp-1');
  s.enabled = true;
  s.version = 1;
  s.models.set('m1', {
    id: 'm1', version: 1, label: 'Remote Model', baseUrl: 'https://remote.example.com/v1', apiFormat: 'openai',
    enabled: true, models: [{ id: 'r1', label: 'R1' }], apiKey: 'sk-remote-secret',
  });

  const session = makeSession();
  const accounts = createAccounts(session);
  const svc = createModelVaultSync({
    accounts, primaryOrigin: 'https://cloud.example.test', userDataDir: root, dshHome, machineId: 'dev-e',
    rpc: harness.rpc, transport: server.transport, publicEndpoint: async url => !isLocalOnlyProvider(url), pollIntervalMs: 60_000,
  });
  t.after(() => svc.dispose());
  await settle();
  await svc.setEnabled(true);
  const route = Object.keys(harness.state.user.providers).find(k => k.startsWith('wisle-vault-'));
  assert.ok(route);

  // User takes over the route manually; cleanup must not strip its profile or credential.
  harness.state.user.providers[route] = { ...harness.state.user.providers[route], displayName: 'Customized by me' };
  await svc.setEnabled(false);
  assert.equal(harness.state.user.providers[route].displayName, 'Customized by me');
  assert.equal(Object.values(harness.state.refs).some(v => v === 'sk-remote-secret'), true);

  // Cross-space session context mismatch fails closed before transport call.
  accounts.requestContext = async () => ({ accessToken: 'token-alice', userId: 'alice', spaceId: 'different-space', signal: new AbortController().signal });
  const callsBefore = server.requests.length;
  await assert.rejects(svc.refresh(true), /session changed/);
  assert.equal(server.requests.length, callsBefore);
});

test('remote version updates replace injected provider and credentials, and remote disable cleans up and restores on re-enable', async (t) => {
  const root = tempDir(t);
  const dshHome = path.join(root, 'dsh');
  fs.mkdirSync(dshHome, { recursive: true });
  writeCreds(dshHome, {});
  const harness = createFakeHarness(dshHome);
  const server = createMockServer();
  const s = server.ensure('alice', 'sp-1');
  s.enabled = true;
  s.version = 1;
  s.models.set('up', {
    id: 'up', version: 1, label: 'Updatable', baseUrl: 'https://v1.example.com/v1', apiFormat: 'openai',
    enabled: true, models: [{ id: 'm1', label: 'M1' }], apiKey: 'sk-version-one',
  });
  const svc = createModelVaultSync({
    accounts: createAccounts(makeSession()), primaryOrigin: 'https://cloud.example.test', userDataDir: root, dshHome, machineId: 'dev-up',
    rpc: harness.rpc, transport: server.transport, publicEndpoint: async url => !isLocalOnlyProvider(url), pollIntervalMs: 60_000,
  });
  t.after(() => svc.dispose());
  await svc.setEnabled(true);
  const route = Object.keys(harness.state.user.providers).find(k => k.startsWith('wisle-vault-'));
  assert.equal(harness.state.user.providers[route].baseURL, 'https://v1.example.com/v1');

  // Remote update arrives only as incremental delta (version > since) -> must replace, not drop.
  s.version = 2;
  s.models.set('up', { ...s.models.get('up'), version: 2, baseUrl: 'https://v2.example.com/v1', apiKey: 'sk-version-two' });
  await svc.refresh();
  assert.equal(harness.state.user.providers[route].baseURL, 'https://v2.example.com/v1', 'updated endpoint installed');
  assert.equal(harness.state.refs[harness.state.user.providers[route].apiKeyEnv], 'sk-version-two', 'rotated credential installed');

  // Another device disables the space setting -> this device removes injected providers and keys and resets cursor.
  s.enabled = false;
  await svc.refresh();
  assert.equal(svc.isEnabled(), false);
  assert.equal(Object.keys(harness.state.user.providers).some(k => k.startsWith('wisle-vault-')), false);
  assert.equal(Object.values(harness.state.refs).includes('sk-version-two'), false);

  // Remote re-enable -> full pull restores the model cleanly.
  s.enabled = true;
  s.version = 3;
  await svc.refresh();
  assert.equal(svc.isEnabled(), true);
  assert.equal(harness.state.user.providers[route].baseURL, 'https://v2.example.com/v1');
});

test('publishes default-backed deepseek and inherited pi-ai routes using saved credentials without ambient env keys', async (t) => {
  const root = tempDir(t);
  const dshHome = path.join(root, 'dsh');
  fs.mkdirSync(dshHome, { recursive: true });
  process.env.AMBIENT_ONLY_SECRET = 'sk-ambient-should-not-publish';
  t.after(() => { delete process.env.AMBIENT_ONLY_SECRET; });
  const harness = createFakeHarness(dshHome, {}, { DEEPSEEK_API_KEY: 'sk-saved-deepseek', INHERIT_KEY: 'sk-saved-inherit' });
  harness.rpc = async (method) => {
    if (method === 'settings/describe') {
      return {
        namespaces: [
          {
            ns: 'llm-pi-ai', revision: 1,
            base: { providers: {} },
            user: { providers: { inherit: { apiKeyEnv: 'INHERIT_KEY', displayName: 'Inherit', models: [{ id: 'im', name: 'IM' }] } } },
            value: { providers: {
              inherit: { apiKeyEnv: 'INHERIT_KEY', displayName: 'Inherit', api: 'openai-completions', baseURL: 'https://inherit.example.com/v1', models: [{ id: 'im', name: 'IM' }] },
              ambient: { apiKeyEnv: 'AMBIENT_ONLY_SECRET', displayName: 'Ambient', api: 'openai-completions', baseURL: 'https://ambient.example.com/v1', models: [{ id: 'a', name: 'A' }] },
            } },
          },
          {
            ns: 'llm-deepseek', revision: 1,
            user: {},
            value: { apiKeyEnv: 'DEEPSEEK_API_KEY', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] },
          },
        ],
      };
    }
    throw new Error(`Unexpected ${method}`);
  };
  const server = createMockServer();
  server.ensure('alice', 'sp-1');
  const svc = createModelVaultSync({
    accounts: createAccounts(makeSession()), primaryOrigin: 'https://cloud.example.test', userDataDir: root, dshHome, machineId: 'dev-def',
    rpc: harness.rpc, transport: server.transport, publicEndpoint: async url => !isLocalOnlyProvider(url), pollIntervalMs: 60_000,
  });
  t.after(() => svc.dispose());
  await svc.setEnabled(true);
  const bodies = server.requests.filter(r => r.method === 'PUT' && !r.path.endsWith('/models/settings')).map(r => r.body);
  const urls = bodies.map(b => b.baseUrl).sort();
  assert.deepEqual(urls, ['https://api.deepseek.com/anthropic', 'https://inherit.example.com/v1']);
  assert.ok(bodies.some(b => b.label === 'DeepSeek API' && b.apiFormat === 'anthropic-messages' && b.models[0].id === 'deepseek-chat'));
  assert.ok(!JSON.stringify(bodies).includes('sk-ambient-should-not-publish'));
});

test('default ON from server settings: background initial poll syncs without setEnabled call and manual opt-out survives client restart', async (t) => {
  const root = tempDir(t);
  const dshHome = path.join(root, 'dsh');
  fs.mkdirSync(dshHome, { recursive: true });
  writeCreds(dshHome, { OR_KEY: 'sk-default-on-key' });
  const initialProviders = {
    'my-openrouter': {
      displayName: 'OpenRouter', api: 'openai-completions', baseURL: 'https://openrouter.ai/api/v1',
      apiKeyEnv: 'OR_KEY', models: [{ id: 'vendor/model-on', name: 'Model ON' }],
    },
  };
  const server = createMockServer();
  // Server row absent / default enabled = true (never explicitly set by user).
  server.ensure('alice', 'sp-1').enabled = true;
  const makeSvc = (home) => {
    const harness = createFakeHarness(home, initialProviders, { OR_KEY: 'sk-default-on-key' });
    const svc = createModelVaultSync({
      accounts: createAccounts(makeSession()), primaryOrigin: 'https://cloud.example.test',
      userDataDir: home, dshHome: home, machineId: 'dev-default-on',
      rpc: harness.rpc, transport: server.transport, publicEndpoint: async url => !isLocalOnlyProvider(url),
      initialDelayMs: 5, pollIntervalMs: 40,
    });
    return { svc, harness };
  };
  const s1 = makeSvc(dshHome);
  t.after(() => s1.svc.dispose());
  const deadline = Date.now() + 5000;
  while (!s1.svc.isEnabled() && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(s1.svc.isEnabled(), true, 'client enables automatically when server default GET settings is true');
  assert.ok(!server.requests.some(r => r.method === 'PUT' && r.path.endsWith('/models/settings')), 'client never PUTs settings on default sync');
  assert.ok(server.requests.some(r => r.method === 'PUT' && r.path.includes('/models/network-')), 'network model published automatically');
  s1.svc.dispose();

  // User explicitly disables -> server stores explicit false; a fresh client instance must not turn it back on.
  await new Promise(resolve => setTimeout(resolve, 50));
  const dshHome2 = path.join(root, 'dsh2');
  fs.mkdirSync(dshHome2, { recursive: true });
  const accounts2 = createAccounts(makeSession());
  const s2HarnessFixed = createFakeHarness(dshHome2, initialProviders, { OR_KEY: 'sk-default-on-key' });
  const svc2 = createModelVaultSync({
    accounts: accounts2, primaryOrigin: 'https://cloud.example.test',
    userDataDir: dshHome2, dshHome: dshHome2, machineId: 'dev-default-on',
    rpc: s2HarnessFixed.rpc, transport: server.transport, publicEndpoint: async url => !isLocalOnlyProvider(url),
    initialDelayMs: 5, pollIntervalMs: 40,
  });
  t.after(() => svc2.dispose());
  await svc2.refresh();
  await svc2.setEnabled(false);
  assert.equal(svc2.isEnabled(), false);
  await svc2.refresh();
  assert.equal(svc2.isEnabled(), false, 'explicit opt-out respected on subsequent refreshes');
  const s3Harness = createFakeHarness(dshHome, initialProviders, { OR_KEY: 'sk-default-on-key' });
  const svc3 = createModelVaultSync({
    accounts: createAccounts(makeSession()), primaryOrigin: 'https://cloud.example.test',
    userDataDir: root, dshHome, machineId: 'dev-default-on',
    rpc: s3Harness.rpc, transport: server.transport, publicEndpoint: async url => !isLocalOnlyProvider(url),
    initialDelayMs: 5, pollIntervalMs: 40,
  });
  t.after(() => svc3.dispose());
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(svc3.isEnabled(), false, 'new client after manual off stays OFF');
});
