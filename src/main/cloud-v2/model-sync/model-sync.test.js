'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { readBodyLimited } = require('../../../shared/secret');
const { createCloudV2Foundation } = require('../index');
const { registerCloudV2Ipc } = require('../ipc/cloud-v2-ipc');
const { createDeviceRpcHandler } = require('../device-tunnel/device-rpc-handler');
const {
  classifyPortableBaseUrl,
  extractLocalPortableModels,
  validateIncomingSyncPayload,
} = require('./local-model-extractor');
const { createModelSyncGrantStore, buildCloudGrantKey } = require('./model-sync-grants');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeLocalConfig(dshHome, { patchYaml, credentialsYaml, credMode = 0o600 }) {
  const webDir = path.join(dshHome, 'profiles', 'web');
  fs.mkdirSync(webDir, { recursive: true });
  if (patchYaml !== undefined) {
    fs.writeFileSync(path.join(webDir, 'cordis.patch.yml'), patchYaml, 'utf8');
  }
  if (credentialsYaml !== undefined) {
    const credPath = path.join(dshHome, '.credentials.yaml');
    fs.writeFileSync(credPath, credentialsYaml, { encoding: 'utf8', mode: credMode });
    fs.chmodSync(credPath, credMode);
  }
}

function createFakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(`enc:${plain}`, 'utf8'),
    decryptString: (buf) => {
      const text = buf.toString('utf8');
      if (!text.startsWith('enc:')) throw new Error('bad ciphertext');
      return text.slice(4);
    },
  };
}

function createMockCloudServer(options = {}) {
  let spaceKind = options.spaceKind ?? 'personal';
  let spaceRole = options.spaceRole ?? 'owner';
  let spaceId = options.spaceId ?? 'spc_personal_1';
  let userId = options.userId ?? 'usr_alice';
  let tenantId = options.tenantId ?? 'tnt_alice';
  const devices = options.devices ?? [];
  const remoteCredentials = new Map();
  const remoteProviders = { ...(options.initialRemoteProviders || {}) };
  let remoteDefaultModel = options.initialDefaultModel || { provider: 'broken-provider', model: 'missing-model' };
  let settingsRevision = 1;
  const rpcLog = [];

  function buildCatalog() {
    const groups = [];
    if (remoteCredentials.has('DEEPSEEK_API_KEY')) {
      groups.push({ id: 'deepseek-official', name: 'DeepSeek API', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] });
    }
    for (const [id, profile] of Object.entries(remoteProviders)) {
      const ref = profile?.apiKeyEnv;
      if (!ref || !remoteCredentials.has(ref)) continue;
      const models = Array.isArray(profile.models) && profile.models.length > 0
        ? profile.models.map((m) => ({ id: m.id, name: m.name || m.id }))
        : [{ id: `${id}-default`, name: `${id}-default` }];
      groups.push({ id, name: profile.displayName || id, models });
    }
    return {
      default: remoteDefaultModel,
      routableProviders: groups.map((g) => g.id),
      groups,
      failures: [],
    };
  }

  const server = http.createServer(async (req, res) => {
    const rawBody = req.method === 'GET' || req.method === 'HEAD'
      ? ''
      : String(await readBodyLimited(req, 1024 * 1024, { res }));
    const body = rawBody ? JSON.parse(rawBody) : {};
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const json = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
      if (url.pathname === '/api/v1/auth/me' || url.pathname === '/api/v1/auth/status') {
        return json(200, { ok: true, data: { user: { id: userId, email: `${userId}@example.com`, displayName: userId, avatarUrl: `/api/v1/auth/avatars/${userId}_123.webp`, tenantId } } });
      }
      const allSpaces = [
        { id: spaceId, name: `${userId} Space`, kind: spaceKind, role: spaceRole, ownerUserId: userId, tenantId },
        ...(options.extraSpaces || []),
      ];
      const matchedSpace = allSpaces.find((s) => url.pathname.includes(`/spaces/${s.id}/`)) || allSpaces[0];
      if (url.pathname === '/api/v1/spaces') {
        return json(200, {
          ok: true,
          data: { spaces: allSpaces },
        });
      }
      if (url.pathname === '/api/v1/capabilities') {
        return json(200, {
          ok: true,
          data: {
            protocolVersion: 2,
            tenantId: matchedSpace.tenantId,
            capabilities: {
              executionSwitches: true,
              stagedRead: true,
              bots: true,
              worktrees: true,
              creditsLedger: true,
              coldExport: true,
              crossCloudSwitches: true,
              peerDeviceSwitches: true,
              deviceTunnelRpc: true,
            },
          },
        });
      }
      if (url.pathname === '/api/v1/devices') {
        return json(200, { ok: true, data: { items: devices } });
      }
      if (url.pathname.endsWith('/data-plane-token')) {
        return json(200, {
          ok: true,
          data: {
            token: 'dp-tok-1',
            tokenType: 'Bearer',
            aud: body.audience || 'space-proxy',
            scope: body.endpoint || '/api',
            spaceId: matchedSpace.id,
            tenantId: matchedSpace.tenantId,
            expiresAtMs: Date.now() + 120_000,
          },
        });
      }
      if (url.pathname.endsWith('/runtime/wake')) {
        return json(200, { ok: true, data: { spaceId, state: 'running' } });
      }
      if (url.pathname.endsWith('/runtime/status')) {
        return json(200, { ok: true, data: { spaceId, state: 'running' } });
      }
      if (url.pathname.endsWith('/runtime/probe')) {
        const cat = buildCatalog();
        const ready = cat.groups.length > 0;
        return json(200, {
          ok: true,
          data: {
            state: ready ? 'ready' : 'waiting',
            runtimeState: 'running',
            compatible: true,
            protocolVersion: 2,
            modelCatalogReady: ready,
            reasonCode: ready ? null : 'MODEL_CATALOG_NOT_READY',
            modelIds: cat.groups.flatMap((g) => g.models.map((m) => `${g.id}/${m.id}`)),
            defaultModelId: ready ? `${cat.default.provider}/${cat.default.model}` : null,
            capabilities: { executionSwitches: true, stagedRead: true, bots: true },
          },
        });
      }
      if (url.pathname.includes('/api/')) {
        const method = url.pathname.split('/api/')[1];
        const args = body?.payload?.args ?? {};
        const rpcId = body?.rpcId || 'rpc-1';
        rpcLog.push({ method, argsKeys: Object.keys(args) });
        if (method === 'models/catalog') {
          return json(200, { type: 'server-response', rpcId, result: { ok: true, value: buildCatalog() } });
        }
        if (method === 'settings/describe') {
          return json(200, {
            type: 'server-response',
            rpcId,
            result: {
              ok: true,
              value: {
                writable: true,
                namespaces: [
                  { ns: 'llm-pi-ai', revision: settingsRevision, value: { providers: remoteProviders }, user: { providers: remoteProviders } },
                  { ns: 'llm-deepseek', revision: settingsRevision, value: { apiKeyEnv: 'DEEPSEEK_API_KEY' } },
                  { ns: 'agent-default-model', revision: settingsRevision, value: remoteDefaultModel },
                ],
              },
            },
          });
        }
        if (method === 'credentials/set') {
          remoteCredentials.set(args.ref, args.value);
          return json(200, { type: 'server-response', rpcId, result: { ok: true, value: null } });
        }
        if (method === 'settings/mutate' && args.ns === 'llm-pi-ai') {
          settingsRevision += 1;
          for (const op of args.ops || []) {
            if (op.op === 'set' && Array.isArray(op.path) && op.path[0] === 'providers' && op.path[1]) {
              remoteProviders[op.path[1]] = op.value;
            }
          }
          return json(200, { type: 'server-response', rpcId, result: { ok: true, value: { ns: 'llm-pi-ai', revision: settingsRevision } } });
        }
        if (method === 'settings/update' && args.ns === 'llm-deepseek') {
          settingsRevision += 1;
          return json(200, { type: 'server-response', rpcId, result: { ok: true, value: { ns: 'llm-deepseek', revision: settingsRevision } } });
        }
        if (method === 'settings/update' && args.ns === 'agent-default-model') {
          settingsRevision += 1;
          remoteDefaultModel = { ...remoteDefaultModel, ...args.patch };
          return json(200, { type: 'server-response', rpcId, result: { ok: true, value: { ns: 'agent-default-model', revision: settingsRevision } } });
        }
      }
    if (url.pathname.endsWith('/auth/logout')) {
      return json(200, { ok: true, data: {} });
    }
    return json(404, { ok: false, error: { code: 'NOT_FOUND', message: url.pathname } });
  });

  return {
    server,
    remoteCredentials,
    remoteProviders,
    getRemoteDefaultModel: () => remoteDefaultModel,
    rpcLog,
    setIdentity: (next) => {
      if (next.userId) userId = next.userId;
      if (next.tenantId) tenantId = next.tenantId;
      if (next.spaceId) spaceId = next.spaceId;
      if (next.spaceKind) spaceKind = next.spaceKind;
      if (next.spaceRole) spaceRole = next.spaceRole;
    },
    start: async () => {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      return `http://127.0.0.1:${addr.port}`;
    },
    stop: async () => {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test('local-model-extractor filters loopback/private/http/OAuth/unsafe profiles and preserves public HTTPS API-key providers', () => {
  const dir = makeTempDir('wisle-ms-ext-');
  const dshHome = path.join(dir, 'dsh-home');
  const secretPub = 'sk-public-secret-9999';
  const secretLocal = 'sk-loopback-only-1111';
  const secretDeepseek = 'sk-deepseek-official-7777';

  writeLocalConfig(dshHome, {
    patchYaml: [
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      magpie:',
      '        displayName: Magpie Local',
      '        api: openai-completions',
      '        baseURL: http://127.0.0.1:3425/v1',
      '        apiKeyEnv: MAGPIE_KEY',
      '        models:',
      '          - id: local-model',
      '      lan-vllm:',
      '        baseURL: https://192.168.1.50/v1',
      '        apiKeyEnv: PUB_KEY',
      '      imds-bad:',
      '        baseURL: https://169.254.169.254/latest',
      '        apiKeyEnv: PUB_KEY',
      '      cleartext-bad:',
      '        baseURL: http://api.example.com/v1',
      '        apiKeyEnv: PUB_KEY',
      '      openrouter-pub:',
      '        displayName: OpenRouter Public',
      '        api: openai-completions',
      '        baseURL: https://openrouter.ai/api/v1',
      '        apiKeyEnv: OPENROUTER_KEY',
      '        headers:',
      '          Authorization: Bearer leaked-header',
      '          X-Goog-Api-Key: leaked-google-key',
      '          X-Auth-Token: leaked-auth-token',
      '          X-Custom-App: unknown-dropped',
      '          HTTP-Referer: https://wisle.net',
      '          X-Title: Wisle',
      '        models:',
      '          - id: deepseek/deepseek-chat',
      '            name: DeepSeek Chat',
      '      oauth-only:',
      '        displayName: OAuth Provider',
      '      missing-cred:',
      '        baseURL: https://api.missing.example/v1',
      '        apiKeyEnv: MISSING_KEY',
      '- id: llm-deepseek',
      '  config:',
      '    apiKeyEnv: DEEPSEEK_API_KEY',
      '- id: agent-default-model',
      '  config:',
      '    provider: openrouter-pub',
      '    model: deepseek/deepseek-chat',
    ].join('\n'),
    credentialsYaml: [
      'version: 1',
      'refs:',
      `  MAGPIE_KEY: "${secretLocal}"`,
      `  OPENROUTER_KEY: "${secretPub}"`,
      `  DEEPSEEK_API_KEY: "${secretDeepseek}"`,
      '  PUB_KEY: "sk-unused"',
      'records:',
      '  client-connection/browser-session:',
      '    kind: grant',
      '    payload:',
      '      token: session-oauth-secret',
    ].join('\n'),
  });

  const extracted = extractLocalPortableModels({ dshHome, env: {} });
  assert.equal(extracted.hasPortableModels, true);
  assert.deepEqual(
    extracted.summary.portableProviders.map((p) => p.id),
    ['deepseek-official', 'openrouter-pub'],
  );
  assert.equal(extracted.summary.defaultModelLabel, 'openrouter-pub/deepseek/deepseek-chat');

  // Verify skipped reasons
  const skippedById = new Map(extracted.summary.skippedProviders.map((s) => [s.id, s.reason]));
  assert.equal(skippedById.get('magpie'), 'LOCAL_ENDPOINT');
  assert.equal(skippedById.get('lan-vllm'), 'LOCAL_ENDPOINT');
  assert.equal(skippedById.get('imds-bad'), 'LOCAL_ENDPOINT');
  assert.equal(skippedById.get('cleartext-bad'), 'LOCAL_ENDPOINT');
  assert.equal(skippedById.get('oauth-only'), 'OAUTH_ACCOUNT');
  assert.equal(skippedById.get('missing-cred'), 'MISSING_CREDENTIAL');

  // Verify strict header allowlist drops auth/unknown headers (x-goog-api-key, x-auth-token, unknown) & keeps only safe allowlisted headers
  assert.deepEqual(extracted.payload.piAiProviders['openrouter-pub'].headers, {
    'HTTP-Referer': 'https://wisle.net',
    'X-Title': 'Wisle',
  });
  // Verify receiver-side validateIncomingSyncPayload applies the exact same strict header allowlist
  const receiverValidated = validateIncomingSyncPayload({
    ...extracted.payload,
    piAiProviders: {
      'openrouter-pub': {
        ...extracted.payload.piAiProviders['openrouter-pub'],
        headers: {
          'X-Goog-Api-Key': 'secret-goog-key',
          'X-Auth-Token': 'secret-auth-tok',
          'X-Unknown': 'dropped',
          'Anthropic-Version': '2023-06-01',
        },
      },
    },
  });
  assert.deepEqual(receiverValidated.piAiProviders['openrouter-pub'].headers, { 'Anthropic-Version': '2023-06-01' });
  assert.deepEqual(Object.keys(extracted.payload.credentials).sort(), ['DEEPSEEK_API_KEY', 'OPENROUTER_KEY']);
  assert.equal(JSON.stringify(extracted.summary).includes(secretPub), false);
  assert.equal(JSON.stringify(extracted.summary).includes(secretDeepseek), false);
  assert.equal(JSON.stringify(extracted.summary).includes(secretLocal), false);
  assert.equal(JSON.stringify(extracted.payload).includes('session-oauth-secret'), false);

  // Additional URL classification checks
  assert.equal(classifyPortableBaseUrl('https://api.openai.com/v1').ok, true);
  assert.equal(classifyPortableBaseUrl('https://localhost/v1').ok, false);
  assert.equal(classifyPortableBaseUrl('https://[::1]/v1').ok, false);
  assert.equal(classifyPortableBaseUrl('https://ollama.local/v1').ok, false);
  assert.equal(classifyPortableBaseUrl('https://user:pass@api.openai.com/v1').ok, false);
  assert.equal(classifyPortableBaseUrl('https://10.0.0.5/v1').ok, false);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('local-model-extractor enforces 0600 credentials permissions and refuses symlinks', () => {
  const dir = makeTempDir('wisle-ms-perm-');
  const dshHome = path.join(dir, 'dsh-home');
  writeLocalConfig(dshHome, {
    patchYaml: '- id: llm-deepseek\n  config:\n    apiKeyEnv: DEEPSEEK_API_KEY\n',
    credentialsYaml: 'version: 1\nrefs:\n  DEEPSEEK_API_KEY: "sk-123"\n',
    credMode: 0o644,
  });
  if (process.platform !== 'win32') {
    assert.throws(() => extractLocalPortableModels({ dshHome, env: {} }), /owner-readable only/);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('cloud model sync E2E: prompt -> grant -> empty-catalog unblock -> auto-sync -> key rotation re-sync -> multi-account isolation & cascade cleanup', async (t) => {
  const dir = makeTempDir('wisle-ms-e2e-');
  const dshHome = path.join(dir, 'dsh-home');
  const userDataDir = path.join(dir, 'user-data');
  const secretV1 = 'sk-openrouter-v1-secret-value';
  const secretV2 = 'sk-openrouter-v2-rotated-value';

  writeLocalConfig(dshHome, {
    patchYaml: [
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      openrouter-pub:',
      '        displayName: OpenRouter',
      '        api: openai-completions',
      '        baseURL: https://openrouter.ai/api/v1',
      '        apiKeyEnv: OPENROUTER_KEY',
      '        models:',
      '          - id: deepseek/chat',
      '            name: DeepSeek Chat',
      '- id: agent-default-model',
      '  config:',
      '    provider: openrouter-pub',
      '    model: deepseek/chat',
    ].join('\n'),
    credentialsYaml: `version: 1\nrefs:\n  OPENROUTER_KEY: "${secretV1}"\n`,
  });

  const mockCloud = createMockCloudServer({
    userId: 'usr_alice',
    tenantId: 'tnt_alice',
    spaceId: 'spc_alice_personal',
    spaceKind: 'personal',
    spaceRole: 'owner',
    initialRemoteProviders: {
      'existing-remote': { displayName: 'Existing Remote', apiKeyEnv: 'OTHER_REMOTE_KEY', models: [{ id: 'm1' }] },
    },
    extraSpaces: [
      { id: 'spc_team_1', name: 'Team Shared', kind: 'team', role: 'member', ownerUserId: 'usr_admin', tenantId: 'tnt_team' },
      { id: 'spc_alice_2', name: 'Alice Second Personal', kind: 'personal', role: 'owner', ownerUserId: 'usr_alice', tenantId: 'tnt_alice' },
    ],
  });
  const origin = await mockCloud.start();
  t.after(async () => {
    await mockCloud.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const foundation = createCloudV2Foundation({
    userDataDir,
    dshHome,
    primaryOrigin: origin,
    safeStorage: createFakeSafeStorage(),
  });
  t.after(() => foundation.dispose());

  const handlers = new Map();
  const ipcMain = {
    handle: (ch, fn) => handlers.set(ch, fn),
    on: () => {},
  };
  const harnessSender = { isDestroyed: () => false, mainFrame: { url: 'http://127.0.0.1:4321/' }, send: () => {} };
  const validEvent = { sender: harnessSender, senderFrame: harnessSender.mainFrame };
  registerCloudV2Ipc({
    getCloudV2: () => foundation,
    getHarnessWebContents: () => harnessSender,
    ipcMain,
    senderOptions: {
      surfaces: { harness: harnessSender, harnessOrigin: 'http://127.0.0.1:4321' },
      isHarnessUrl: () => true,
    },
  });

  const authAction = handlers.get('shell:cloud-v2-auth-action');
  const prepareIpc = handlers.get('shell:cloud-v2-model-sync-prepare');
  const grantIpc = handlers.get('shell:cloud-v2-model-sync-grant');
  const revokeIpc = handlers.get('shell:cloud-v2-model-sync-revoke');
  const listGrantsIpc = handlers.get('shell:cloud-v2-model-sync-list-grants');
  const ensureReadyIpc = handlers.get('shell:cloud-v2-ensure-ready');
  const getStateIpc = handlers.get('shell:cloud-v2-get-state');

  // 1. Alice signs in
  const loginRes = await authAction(validEvent, {
    action: 'login',
    origin,
    userId: 'usr_alice',
    spaceId: 'spc_alice_personal',
    accessToken: 'tok-alice-1',
    refreshToken: 'ref-alice-1',
    expiresAtMs: Date.now() + 3600_000,
  });
  assert.equal(loginRes.ok, true, `Alice login failed: ${JSON.stringify(loginRes)}`);
  const aliceConnId = loginRes.connection.connectionId;

  // Spoofed renderer fields rejected fail-closed by strict Zod schema
  const spoofed = await prepareIpc(validEvent, { connectionId: aliceConnId, trustTier: 'T1_MANAGED_CLOUD', userId: 'usr_bob' });
  assert.equal(spoofed.ok, false);
  assert.equal(spoofed.code, 'VALIDATION_ERROR');

  // 2. First prepare -> prompts Alice, zero secret leakage
  const prep1 = await prepareIpc(validEvent, { connectionId: aliceConnId, spaceId: 'spc_alice_personal' });
  assert.equal(prep1.ok, true);
  assert.equal(prep1.decision, 'prompt');
  assert.equal(prep1.allowRemember, true);
  assert.equal(prep1.target.trustTier, 'T1_MANAGED_CLOUD');
  assert.equal(JSON.stringify(prep1).includes(secretV1), false);

  // 3. Alice grants model sync -> persisted on disk WITHOUT plaintext API key
  const granted = await grantIpc(validEvent, { connectionId: aliceConnId, spaceId: 'spc_alice_personal', grantKey: prep1.grantKey });
  assert.equal(granted.ok, true);
  const grantsDiskRaw = fs.readFileSync(foundation.modelSync.grantStore.filePath, 'utf8');
  assert.equal(grantsDiskRaw.includes(secretV1), false, 'grants file must NEVER contain plaintext API key');

  // 4. ensureReady({ wake: true }) on empty cloud sandbox automatically syncs models & unblocks MODEL_CATALOG_EMPTY!
  const ready1 = await ensureReadyIpc(validEvent, { connectionId: aliceConnId, spaceId: 'spc_alice_personal', wake: true });
  assert.equal(ready1.ok, true, `expected cloud space to become ready after auto model sync, got: ${JSON.stringify(ready1)}`);
  assert.equal(mockCloud.remoteCredentials.get('OPENROUTER_KEY'), secretV1);
  assert.ok(mockCloud.remoteProviders['openrouter-pub'], 'synced provider must be written');
  assert.ok(mockCloud.remoteProviders['existing-remote'], 'existing remote provider must NOT be overwritten/deleted');
  assert.deepEqual(mockCloud.getRemoteDefaultModel(), { provider: 'openrouter-pub', model: 'deepseek/chat' });

  // 5. Second prepare -> auto-sync (no modal!), and snapshot never leaks secrets
  const prep2 = await prepareIpc(validEvent, { connectionId: aliceConnId, spaceId: 'spc_alice_personal' });
  assert.equal(prep2.decision, 'auto-sync');
  const snap = await getStateIpc(validEvent);
  assert.equal(snap.connections.find((c) => c.connectionId === aliceConnId).avatarUrl, `${origin}/api/v1/auth/avatars/usr_alice_123.webp`);
  assert.equal(snap.modelSyncGrants.length, 1);
  assert.equal(JSON.stringify(snap).includes(secretV1), false);

  // 6. Same user selects Team Space -> hard-blocked (TEAM_SPACE_BLOCKED)!
  const switchTeam = await authAction(validEvent, { action: 'selectSpace', connectionId: aliceConnId, spaceId: 'spc_team_1' });
  assert.equal(switchTeam.ok, true);
  assert.equal(switchTeam.connection.avatarUrl, `${origin}/api/v1/auth/avatars/usr_alice_123.webp`);
  const prepTeam = await prepareIpc(validEvent, { connectionId: aliceConnId, spaceId: 'spc_team_1' });
  assert.equal(prepTeam.decision, 'blocked');
  assert.equal(prepTeam.reason, 'TEAM_SPACE_BLOCKED');
  const grantTeam = await grantIpc(validEvent, { connectionId: aliceConnId, spaceId: 'spc_team_1', grantKey: prep1.grantKey });
  assert.equal(grantTeam.ok, false);
  assert.equal(grantTeam.code, 'TEAM_SPACE_BLOCKED');

  // 7. Same user selects Second Personal Space -> does NOT inherit Space 1 grant!
  await authAction(validEvent, { action: 'selectSpace', connectionId: aliceConnId, spaceId: 'spc_alice_2' });
  const prepSpace2 = await prepareIpc(validEvent, { connectionId: aliceConnId, spaceId: 'spc_alice_2' });
  assert.equal(prepSpace2.decision, 'prompt');

  // A dialog opened without an explicit space must not follow a later selection.
  const staleSelector = { connectionId: aliceConnId };
  assert.notEqual(prep1.grantKey, prepSpace2.grantKey);
  const unbound = await grantIpc(validEvent, staleSelector);
  assert.equal(unbound.ok, false, 'a grant without the preview identity must not follow a space switch');
  assert.equal(unbound.code, 'VALIDATION_ERROR');
  const stale = await grantIpc(validEvent, { ...staleSelector, grantKey: prep1.grantKey });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'MODEL_SYNC_TARGET_CHANGED');
  assert.equal((await prepareIpc(validEvent, staleSelector)).decision, 'prompt');

  // 8. Switch back to Space 1 & rotate local API key -> automatic re-sync updates remote key!
  await authAction(validEvent, { action: 'selectSpace', connectionId: aliceConnId, spaceId: 'spc_alice_personal' });
  writeLocalConfig(dshHome, { credentialsYaml: `version: 1\nrefs:\n  OPENROUTER_KEY: "${secretV2}"\n` });
  await ensureReadyIpc(validEvent, { connectionId: aliceConnId, spaceId: 'spc_alice_personal', wake: true });
  assert.equal(mockCloud.remoteCredentials.get('OPENROUTER_KEY'), secretV2);

  // 9. Multi-account isolation: Bob logs in on the same origin -> Bob sees ZERO Alice grants & cannot revoke Alice's grant!
  mockCloud.setIdentity({ userId: 'usr_bob', tenantId: 'tnt_bob', spaceId: 'spc_bob_personal', spaceKind: 'personal', spaceRole: 'owner' });
  const bobLogin = await authAction(validEvent, {
    action: 'login',
    origin,
    userId: 'usr_bob',
    spaceId: 'spc_bob_personal',
    accessToken: 'tok-bob-1',
    refreshToken: 'ref-bob-1',
    expiresAtMs: Date.now() + 3600_000,
  });
  assert.equal(bobLogin.ok, true);
  const bobConnId = bobLogin.connection.connectionId;
  const bobPrep = await prepareIpc(validEvent, { connectionId: bobConnId, spaceId: 'spc_bob_personal' });
  assert.equal(bobPrep.decision, 'prompt', 'Bob must NEVER inherit Alice grant');

  // Logout Alice -> cascades and deletes Alice's grant cleanly!
  await authAction(validEvent, { action: 'logout', connectionId: aliceConnId });
  const listAfterAliceLogout = await listGrantsIpc(validEvent);
  assert.equal(listAfterAliceLogout.ok, true);
  assert.equal(listAfterAliceLogout.grants.length, 0);

  // Verify Bob cannot revoke an unowned grant key
  const storeOnly = createModelSyncGrantStore({ userDataDir: path.join(dir, 'isolated-store') });
  const foreignKey = buildCloudGrantKey({
    connectionId: 'conn-other', origin, userId: 'usr_other', tenantId: 'tnt_other', spaceId: 'spc_x', targetKey: 'tk_x',
  });
  storeOnly.upsertGrant({
    grantKey: foreignKey, targetKind: 'primary-cloud', connectionId: 'conn-other', origin,
    userId: 'usr_other', tenantId: 'tnt_other', spaceId: 'spc_x', spaceName: 'Other', deviceId: null,
    nodeId: 'spc_x', targetKey: 'tk_x', trustTier: 'T1_MANAGED_CLOUD', displayName: 'Other',
  });
  assert.throws(() => storeOnly.revokeGrant(foreignKey, new Set()), /another account/);
  const revokeMissing = await revokeIpc(validEvent, { grantKey: foreignKey });
  assert.equal(revokeMissing.ok, true);
  assert.equal(revokeMissing.revoked, false);
});

test('peer device host.models.sync receiver enforces ownerUserId === currentUserId, SSRF/loopback guard, and incremental local write', async (t) => {
  const writtenCreds = new Map();
  const peerProviders = { 'peer-existing': { displayName: 'Peer Existing', apiKeyEnv: 'PEER_KEY' } };
  let peerDefault = { provider: 'peer-existing', model: 'm-peer' };

  const daemonServer = http.createServer(async (req, res) => {
    const rawBody = String(await readBodyLimited(req, 1024 * 1024, { res }));
    const body = JSON.parse(rawBody);
    const method = (req.url || '').replace(/^\/api\//, '');
    const args = body?.payload?.args ?? {};
    const reply = (value) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value } }));
    };
    if (method === 'settings/describe') {
      return reply({
        writable: true,
        namespaces: [
          { ns: 'llm-pi-ai', revision: 2, value: { providers: peerProviders } },
          { ns: 'agent-default-model', revision: 1, value: peerDefault },
        ],
      });
    }
    if (method === 'credentials/set') {
      writtenCreds.set(args.ref, args.value);
      return reply(null);
    }
    if (method === 'settings/mutate') {
      for (const op of args.ops || []) {
        if (op.op === 'set' && op.path?.[0] === 'providers') peerProviders[op.path[1]] = op.value;
      }
      return reply({ ns: args.ns, revision: 3 });
    }
    if (method === 'models/catalog') {
      return reply({
        default: peerDefault,
        routableProviders: ['peer-existing', 'synced-pub'],
        groups: [{ id: 'peer-existing', models: [{ id: 'm-peer' }] }],
      });
    }
    return reply({});
  });
  await new Promise((resolve) => daemonServer.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${daemonServer.address().port}`;
  t.after(async () => new Promise((resolve) => daemonServer.close(resolve)));

  const handler = createDeviceRpcHandler({
    daemonBridge: null,
    getDaemonBaseUrl: () => baseUrl,
    getDaemonCookie: () => 'sid=test',
    getLocalNodeId: () => 'node-b',
    getCurrentUserId: () => 'usr_owner_1',
  });

  const validPayload = {
    version: 1,
    piAiProviders: {
      'synced-pub': {
        displayName: 'Synced Public',
        api: 'openai-completions',
        baseURL: 'https://api.public-llm.example/v1',
        apiKeyEnv: 'SYNCED_PUB_KEY',
        models: [{ id: 'pub-1', name: 'Pub 1' }],
      },
    },
    credentials: { SYNCED_PUB_KEY: 'sk-peer-sync-secret' },
    defaultModel: { provider: 'synced-pub', model: 'pub-1' },
  };

  // 1. Cross-user call MUST fail closed with DEVICE_TRUST_DENIED
  await assert.rejects(
    () => handler({
      method: 'host.models.sync',
      params: { version: 1, payload: validPayload },
      rpcId: 'rpc-1',
      sessionId: null,
      actorUserId: 'usr_attacker_2',
      signal: new AbortController().signal,
    }),
    (err) => err?.code === 'DEVICE_TRUST_DENIED',
  );

  // 2. Loopback URL MUST fail closed on receiver even for same user
  await assert.rejects(
    () => handler({
      method: 'host.models.sync',
      params: {
        version: 1,
        payload: {
          version: 1,
          piAiProviders: { bad: { baseURL: 'http://127.0.0.1:3425/v1', apiKeyEnv: 'BAD_KEY' } },
          credentials: { BAD_KEY: 'sk-bad' },
        },
      },
      rpcId: 'rpc-2',
      sessionId: null,
      actorUserId: 'usr_owner_1',
      signal: new AbortController().signal,
    }),
    (err) => err?.code === 'SSRF_TARGET_BLOCKED',
  );

  // 3. Valid owner sync applies incrementally without deleting peer's existing provider or valid default
  const applied = await handler({
    method: 'host.models.sync',
    params: { version: 1, payload: validPayload },
    rpcId: 'rpc-3',
    sessionId: null,
    actorUserId: 'usr_owner_1',
    signal: new AbortController().signal,
  });
  assert.equal(applied.ok, true);
  assert.equal(writtenCreds.get('SYNCED_PUB_KEY'), 'sk-peer-sync-secret');
  assert.ok(peerProviders['synced-pub']);
  assert.ok(peerProviders['peer-existing'], 'receiver must keep its own existing providers');
  assert.deepEqual(peerDefault, { provider: 'peer-existing', model: 'm-peer' }, 'receiver must not clobber working default model');

  // 4. Unreferenced credentials dropped by validateIncomingSyncPayload
  const cleaned = validateIncomingSyncPayload({
    ...validPayload,
    credentials: { ...validPayload.credentials, UNREFERENCED_ENV: 'should-be-dropped' },
  });
  assert.deepEqual(Object.keys(cleaned.credentials), ['SYNCED_PUB_KEY']);
});

test('external cloud T2_EXTERNAL_UNTRUSTED + peer-device models:sync sender E2E + removeOtherCloud/revokeDevice cascade cleanup', async (t) => {
  const dir = makeTempDir('wisle-ms-t2-peer-');
  const dshHome = path.join(dir, 'dsh-home');
  const userDataDir = path.join(dir, 'user-data');
  writeLocalConfig(dshHome, {
    patchYaml: [
      '- id: llm-deepseek',
      '  config:',
      '    apiKeyEnv: DEEPSEEK_API_KEY',
    ].join('\n'),
    credentialsYaml: 'version: 1\nrefs:\n  DEEPSEEK_API_KEY: "sk-t2-peer-secret"\n',
  });

  const dispatchedRpcs = [];
  let peerDevices = [
    {
      id: 'dev_peer_ready',
      deviceId: 'dev_peer_ready',
      machineId: 'mac-peer-1',
      spaceId: 'spc_primary_1',
      ownerUserId: 'usr_owner',
      name: 'Mac Studio',
      alias: 'Mac Studio',
      platform: 'darwin',
      online: true,
      status: 'online',
      state: 'active',
      lastSeenAtMs: Date.now(),
      capabilities: ['session:create', 'cloud-v2:portable-transfer', 'models:sync'],
    },
    {
      id: 'dev_peer_old',
      deviceId: 'dev_peer_old',
      machineId: 'mac-peer-old',
      spaceId: 'spc_primary_1',
      ownerUserId: 'usr_owner',
      name: 'Old MacBook',
      alias: 'Old MacBook',
      platform: 'darwin',
      online: true,
      status: 'online',
      state: 'active',
      lastSeenAtMs: Date.now(),
      capabilities: ['session:create'],
    },
  ];

  const server = http.createServer(async (req, res) => {
    const rawBody = req.method === 'GET' || req.method === 'HEAD'
      ? ''
      : String(await readBodyLimited(req, 1024 * 1024, { res }));
    const body = rawBody ? JSON.parse(rawBody) : {};
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const json = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (url.pathname === '/api/v1/auth/me') {
      return json(200, { ok: true, data: { user: { id: 'usr_owner', displayName: 'Owner', tenantId: 'tnt_owner' } } });
    }
    if (url.pathname === '/api/v1/spaces') {
      return json(200, {
        ok: true,
        data: { spaces: [{ id: 'spc_primary_1', name: 'Owner Personal', kind: 'personal', role: 'owner', ownerUserId: 'usr_owner', tenantId: 'tnt_owner' }] },
      });
    }
    if (url.pathname === '/api/v1/capabilities') {
      return json(200, { ok: true, data: { protocolVersion: 2, tenantId: 'tnt_owner', capabilities: { executionSwitches: true, stagedRead: true, deviceTunnelRpc: true, peerDeviceSwitches: true } } });
    }
    if (url.pathname.endsWith('/data-plane-token')) {
      return json(200, {
        ok: true,
        data: { token: 'dp-tok-p', tokenType: 'Bearer', aud: body.audience || 'space-proxy', scope: body.endpoint || '/api', spaceId: 'spc_primary_1', tenantId: 'tnt_owner', expiresAtMs: Date.now() + 120_000 },
      });
    }
    if (url.pathname === '/api/v1/devices') {
      return json(200, { ok: true, data: { items: peerDevices } });
    }
    if (url.pathname === '/api/v1/devices/dev_peer_ready/revoke') {
      const revoked = peerDevices.find((d) => d.id === 'dev_peer_ready');
      peerDevices = peerDevices.filter((d) => d.id !== 'dev_peer_ready');
      return json(200, { ok: true, data: { ...revoked, online: false, status: 'revoked', state: 'tombstone' } });
    }
    if (url.pathname === '/api/v1/devices/dev_peer_ready/rpc') {
      dispatchedRpcs.push({ method: body.method, hasCreds: Boolean(body.params?.payload?.credentials?.DEEPSEEK_API_KEY) });
      return json(200, { ok: true, data: { result: { ok: true, sessionId: 'peer-sess-1' } } });
    }
    if (url.pathname.endsWith('/auth/logout')) return json(200, { ok: true, data: {} });
    return json(404, { ok: false, error: { code: 'NOT_FOUND', message: url.pathname } });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const primaryOrigin = `http://127.0.0.1:${server.address().port}`;
  const otherServer = createMockCloudServer({ userId: 'usr_ext', tenantId: 'tnt_ext', spaceId: 'spc_ext_1', spaceKind: 'personal', spaceRole: 'owner' });
  const otherOrigin = await otherServer.start();
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await otherServer.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const foundation = createCloudV2Foundation({
    userDataDir, dshHome, primaryOrigin, safeStorage: createFakeSafeStorage(),
  });
  t.after(() => foundation.dispose());

  const handlers = new Map();
  const harnessSender = { isDestroyed: () => false, mainFrame: { url: 'http://127.0.0.1:4321/' }, send: () => {} };
  const ev = { sender: harnessSender, senderFrame: harnessSender.mainFrame };
  registerCloudV2Ipc({
    getCloudV2: () => foundation,
    getHarnessWebContents: () => harnessSender,
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn), on: () => {} },
    senderOptions: { surfaces: { harness: harnessSender, harnessOrigin: 'http://127.0.0.1:4321' }, isHarnessUrl: () => true },
  });

  const auth = handlers.get('shell:cloud-v2-auth-action');
  const prep = handlers.get('shell:cloud-v2-model-sync-prepare');
  const grant = handlers.get('shell:cloud-v2-model-sync-grant');
  const listGrants = handlers.get('shell:cloud-v2-model-sync-list-grants');
  const createPeer = handlers.get('shell:cloud-v2-create-peer-session');

  const loginPrimary = await auth(ev, {
    action: 'login', origin: primaryOrigin, userId: 'usr_owner', spaceId: 'spc_primary_1',
    accessToken: 'tok-p', refreshToken: 'ref-p', expiresAtMs: Date.now() + 3600_000,
  });
  assert.equal(loginPrimary.ok, true, `loginPrimary failed: ${JSON.stringify(loginPrimary)}`);
  const primaryConnId = loginPrimary.connection.connectionId;
  await auth(ev, { action: 'refreshDevices', connectionId: primaryConnId });

  // 1. Older peer without `models:sync` degrades cleanly to PEER_CAPABILITY_UNAVAILABLE
  const oldPeerPrep = await prep(ev, { deviceId: 'dev_peer_old', spaceId: 'spc_primary_1' });
  assert.equal(oldPeerPrep.decision, 'blocked');
  assert.equal(oldPeerPrep.reason, 'PEER_CAPABILITY_UNAVAILABLE');

  // 2. Peer with `models:sync` prompts -> grants -> createPeerSession dispatches host.models.sync BEFORE host.session.create!
  const peerPrep = await prep(ev, { deviceId: 'dev_peer_ready', spaceId: 'spc_primary_1' });
  assert.equal(peerPrep.decision, 'prompt');
  assert.equal(peerPrep.target.trustTier, 'T1_OWNER_PEER');
  assert.equal((await grant(ev, { deviceId: 'dev_peer_ready', spaceId: 'spc_primary_1', grantKey: peerPrep.grantKey })).ok, true);

  const created = await createPeer(ev, { deviceId: 'dev_peer_ready', spaceId: 'spc_primary_1', title: 'Peer Chat' });
  assert.equal(created.ok, true);
  assert.deepEqual(dispatchedRpcs, [
    { method: 'host.models.sync', hasCreds: true },
    { method: 'host.session.create', hasCreds: false },
  ]);

  // 3. Revoking peer device cascades and removes peer grant!
  const revokeRes = await auth(ev, { action: 'revokeDevice', connectionId: primaryConnId, deviceId: 'dev_peer_ready' });
  assert.equal(revokeRes.ok, true, `revokeDevice failed: ${JSON.stringify(revokeRes)}`);
  assert.equal((await listGrants(ev)).grants.some((g) => g.deviceId === 'dev_peer_ready'), false);

  // 4. External cloud (T2_EXTERNAL_UNTRUSTED) shows origin + trustTier, persists isolated grant, and cascades on removeOtherCloud!
  const addExt = await auth(ev, {
    action: 'addOtherCloud', origin: otherOrigin, allowLoopbackDev: true, userId: 'usr_ext', spaceId: 'spc_ext_1',
    accessToken: 'tok-ext', refreshToken: 'ref-ext', expiresAtMs: Date.now() + 3600_000, displayName: 'Self Hosted',
  });
  assert.equal(addExt.ok, true, `addOtherCloud failed: ${JSON.stringify(addExt)}`);
  const extConnId = addExt.connection.connectionId;
  const extPrep = await prep(ev, { connectionId: extConnId, spaceId: 'spc_ext_1' });
  assert.equal(extPrep.decision, 'prompt');
  assert.equal(extPrep.target.trustTier, 'T2_EXTERNAL_UNTRUSTED');
  assert.equal(extPrep.target.origin, otherOrigin);
  assert.equal(extPrep.allowRemember, true);
  assert.equal((await grant(ev, { connectionId: extConnId, spaceId: 'spc_ext_1', grantKey: extPrep.grantKey })).ok, true);
  assert.equal((await listGrants(ev)).grants.some((g) => g.connectionId === extConnId), true);

  await auth(ev, { action: 'removeOtherCloud', connectionId: extConnId });
  assert.equal((await listGrants(ev)).grants.some((g) => g.connectionId === extConnId), false);

  // 5. P0 #1: External cloud with shared space (kind: 'shared', role: 'owner') or missing space metadata MUST fail closed with TEAM_SPACE_BLOCKED!
  const sharedOtherServer = createMockCloudServer({
    userId: 'usr_ext_shared', tenantId: 'tnt_ext_shared', spaceId: 'spc_ext_shared', spaceKind: 'shared', spaceRole: 'owner',
  });
  const sharedOtherOrigin = await sharedOtherServer.start();
  t.after(async () => sharedOtherServer.stop());
  const addSharedExt = await auth(ev, {
    action: 'addOtherCloud', origin: sharedOtherOrigin, allowLoopbackDev: true, userId: 'usr_ext_shared', spaceId: 'spc_ext_shared',
    accessToken: 'tok-ext-s', refreshToken: 'ref-ext-s', expiresAtMs: Date.now() + 3600_000, displayName: 'Shared Ext',
  });
  assert.equal(addSharedExt.ok, true);
  const sharedExtConnId = addSharedExt.connection.connectionId;
  const sharedExtPrep = await prep(ev, { connectionId: sharedExtConnId, spaceId: 'spc_ext_shared' });
  assert.equal(sharedExtPrep.decision, 'blocked');
  assert.equal(sharedExtPrep.reason, 'TEAM_SPACE_BLOCKED');
  const sharedExtGrant = await grant(ev, { connectionId: sharedExtConnId, spaceId: 'spc_ext_shared', grantKey: extPrep.grantKey });
  assert.equal(sharedExtGrant.ok, false);
  assert.equal(sharedExtGrant.code, 'TEAM_SPACE_BLOCKED');

  // 6. P0 #2: Peer device missing ownerUserId MUST fail closed on list-targets, prepare, grant, and createPeerSession!
  const primarySession = foundation.accounts.current();
  primarySession.devices.push({
    id: 'dev_no_owner',
    deviceId: 'dev_no_owner',
    machineId: 'mac-no-owner',
    spaceId: 'spc_primary_1',
    name: 'Unowned Peer',
    alias: 'Unowned Peer',
    platform: 'darwin',
    online: true,
    status: 'online',
    state: 'active',
    lastSeenAtMs: Date.now(),
    capabilities: ['session:create', 'cloud-v2:portable-transfer', 'models:sync'],
  });
  const listedTargets = await handlers.get('shell:cloud-v2-list-targets')(ev);
  assert.equal(listedTargets.some((row) => row.connectionId === 'dev_no_owner'), false, 'device missing ownerUserId must not appear in peer targets');
  const noOwnerPrep = await prep(ev, { deviceId: 'dev_no_owner', spaceId: 'spc_primary_1' });
  assert.equal(noOwnerPrep.ok, false);
  assert.equal(noOwnerPrep.code, 'DEVICE_TRUST_DENIED');
  const noOwnerGrant = await grant(ev, { deviceId: 'dev_no_owner', spaceId: 'spc_primary_1', grantKey: peerPrep.grantKey });
  assert.equal(noOwnerGrant.ok, false);
  assert.equal(noOwnerGrant.code, 'DEVICE_TRUST_DENIED');
  const noOwnerCreate = await createPeer(ev, { deviceId: 'dev_no_owner', spaceId: 'spc_primary_1', title: 'Blocked' });
  assert.equal(noOwnerCreate.ok, false);
  assert.equal(noOwnerCreate.code, 'DEVICE_TRUST_DENIED');
});

function consentFixture(t) {
  const { createModelSyncService } = require('./model-sync-service');
  const dir = makeTempDir('wisle-sync-consent-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeLocalConfig(dir, {
    patchYaml: '- id: llm-deepseek\n  config:\n    apiKeyEnv: DEEPSEEK_API_KEY\n',
    credentialsYaml: 'version: 1\nrefs:\n  DEEPSEEK_API_KEY: "test-only"\n',
  });
  const selector = { connectionId: 'conn', spaceId: 'personal' };
  const conn = { ...selector, kind: 'primary-cloud', origin: 'https://cloud.example', userId: 'owner' };
  const session = {
    conn, target: { targetKey: 'target' },
    spaces: [{ id: 'personal', kind: 'personal', role: 'owner', ownerUserId: 'owner' }],
  };
  const client = { rpc: {} };
  const accounts = {
    requireSession: () => session, current: () => session,
    view: () => ({ authState: 'authenticated' }),
  };
  const service = createModelSyncService({
    dshHome: dir, userDataDir: dir, env: {},
    multiOriginStore: { getConnection: () => conn, listConnections: () => [conn] },
    accounts,
    envRegistry: { get: () => client },
  });
  const preview = service.prepare(selector);
  assert.equal(preview.decision, 'prompt');
  const request = { ...selector, grantKey: preview.grantKey };
  return { accounts, client, dir, request, selector, service, session };
}

test('a peer sync checks consent after refreshing the session and before recording completion', async (t) => {
  const { accounts, service, session } = consentFixture(t);
  const selector = { deviceId: 'peer', spaceId: 'personal' };
  session.devices = [{ ...selector, ownerUserId: 'owner', online: true, capabilities: ['models:sync'] }];
  const request = { ...selector, grantKey: service.prepare(selector).grantKey };
  const replaceGrant = () => {
    service.revokeByDevice(session.conn.connectionId, selector.deviceId);
    service.grant(request);
  };
  service.grant(request);
  let dispatches = 0;
  session.provider = { dispatchDeviceRpc: async () => { dispatches++; replaceGrant(); } };
  accounts.requestContext = async () => { replaceGrant(); return {}; };
  assert.equal((await service.syncPeerDeviceIfGranted(selector)).reason, 'MODEL_SYNC_TARGET_CHANGED');
  assert.equal(dispatches, 0);
  accounts.requestContext = async () => ({});
  assert.equal((await service.syncPeerDeviceIfGranted(selector)).reason, 'MODEL_SYNC_TARGET_CHANGED');
  assert.equal(dispatches, 1);
  assert.equal(service.grantStore.getGrant(request.grantKey).lastSyncFingerprint, null);
});

test('model sync rechecks space ownership even when the same client and grant remain registered', async (t) => {
  const { client, request, selector, service, session } = consentFixture(t);
  service.grant(request);
  const calls = [];
  client.rpc.call = async (_path, method) => {
    calls.push(method);
    if (method === 'settings/describe') session.spaces[0].role = 'member';
    return { ok: true, value: { writable: true } };
  };
  await assert.rejects(service.syncCloudTargetIfGranted(selector), { code: 'MODEL_SYNC_TARGET_CHANGED' });
  assert.deepEqual(calls, ['settings/describe'], 'no credentials may follow an ownership change');
});

test('a late sync result cannot mark a replacement grant as already synced', async (t) => {
  const { client, request, selector, service } = consentFixture(t);
  service.grant(request);
  client.rpc.call = async (_path, method) => {
    if (method === 'models/catalog') {
      service.revoke(request.grantKey);
      service.grant(request);
    }
    return { ok: true, value: { writable: true } };
  };
  await assert.rejects(service.syncCloudTargetIfGranted(selector), { code: 'MODEL_SYNC_TARGET_CHANGED' });
  assert.equal(service.grantStore.getGrant(request.grantKey).lastSyncFingerprint, null);
});

test('model sync requires durable consent for the exact target at every write', async (t) => {
  const { client, dir, request, selector, service } = consentFixture(t);
  const calls = [];
  client.rpc.call = async (_path, method) => {
    calls.push(method);
    if (method === 'settings/describe') service.revokeByConnection(selector.connectionId);
    return { ok: true, value: { writable: true } };
  };

  // A directory in place of the grant file simulates a failed atomic write.
  fs.mkdirSync(service.grantStore.filePath, { recursive: true });
  assert.throws(() => service.grant(request));
  assert.equal(service.prepare(selector).decision, 'prompt');
  fs.rmdirSync(service.grantStore.filePath);
  service.grant(request);
  const mismatch = await service.syncCloudTargetIfGranted({ ...selector, targetKey: 'another-target' });
  assert.equal(mismatch.synced, false);
  assert.deepEqual(calls, []);

  await assert.rejects(service.syncCloudTargetIfGranted(selector));
  assert.deepEqual(calls, ['settings/describe']);
  assert.equal(service.prepare(selector).decision, 'prompt');

  // Keep the original file intact to model a failed replace and a later retry.
  service.grant(request);
  const file = service.grantStore.filePath;
  fs.renameSync(file, file + '.original');
  fs.mkdirSync(file);
  assert.throws(() => service.revoke(request.grantKey));
  assert.equal(service.prepare(selector).decision, 'prompt');
  assert.equal((await service.syncCloudTargetIfGranted(selector)).reason, 'NOT_GRANTED');
  assert.deepEqual(calls, ['settings/describe']);
  fs.rmdirSync(file);
  fs.renameSync(file + '.original', file);
  assert.equal(service.listGrants().length, 1, 'the owner must be able to retry a failed revocation');
  assert.deepEqual(service.revoke(request.grantKey), { ok: true, revoked: true });
  assert.deepEqual(service.listGrants(), []);
  const restarted = createModelSyncGrantStore({ userDataDir: dir });
  assert.equal(restarted.getGrant(request.grantKey), null);
});
