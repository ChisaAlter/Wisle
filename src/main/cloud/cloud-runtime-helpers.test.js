'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { readBodyLimited } = require('../../shared/secret');
const { createCloudApiClient } = require('./cloud-api');
const {
  resolveVerifiedAccountHubSpaceId,
  formatCloudRuntimeState,
  resolveSignInProfile,
  computeNextSpacesSync,
} = require('./cloud-runtime-helpers');

test('resolveVerifiedAccountHubSpaceId strictly verifies single-owner personal hub and never falls back to spaces[0]', () => {
  const personalSpace = { id: 'sp_hub_1', name: 'Personal', kind: 'personal', role: 'owner', ownerUserId: 'usr_alice' };
  const teamSpace = { id: 'sp_team_1', name: 'Team', kind: 'team', role: 'owner', ownerUserId: 'usr_alice' };
  const spaces = [personalSpace, teamSpace];

  // Happy path: explicit personal hub owned by signed-in user.
  assert.equal(
    resolveVerifiedAccountHubSpaceId({ userId: 'usr_alice', accountHubSpaceId: ' sp_hub_1 ' }, spaces),
    'sp_hub_1',
  );

  // Supports spaceId alias and legacy space omitting ownerUserId when role === 'owner'.
  assert.equal(
    resolveVerifiedAccountHubSpaceId(
      { userId: 'usr_alice', accountHubSpaceId: 'sp_hub_2' },
      [{ spaceId: 'sp_hub_2', kind: 'personal', role: 'owner' }],
    ),
    'sp_hub_2',
  );

  // Supports personal space with matching ownerUserId and omitted role.
  assert.equal(
    resolveVerifiedAccountHubSpaceId(
      { userId: 'usr_alice', accountHubSpaceId: 'sp_hub_3' },
      [{ id: 'sp_hub_3', kind: 'personal', ownerUserId: 'usr_alice' }],
    ),
    'sp_hub_3',
  );

  // Fail-closed: NEVER falls back to spaces[0] when accountHubSpaceId is missing/empty/null.
  assert.equal(resolveVerifiedAccountHubSpaceId({ userId: 'usr_alice', accountHubSpaceId: null }, spaces), null);
  assert.equal(resolveVerifiedAccountHubSpaceId({ userId: 'usr_alice', accountHubSpaceId: '' }, spaces), null);
  assert.equal(resolveVerifiedAccountHubSpaceId({ userId: 'usr_alice' }, spaces), null);

  // Fail-closed: team space is NEVER accepted even when owned by the same user.
  assert.equal(resolveVerifiedAccountHubSpaceId({ userId: 'usr_alice', accountHubSpaceId: 'sp_team_1' }, spaces), null);

  // Fail-closed: missing kind (or wrong field name like `type`) rejected.
  assert.equal(
    resolveVerifiedAccountHubSpaceId(
      { userId: 'usr_alice', accountHubSpaceId: 'sp_notype' },
      [{ id: 'sp_notype', type: 'personal', role: 'owner', ownerUserId: 'usr_alice' }],
    ),
    null,
  );

  // Fail-closed: not found in spaces, owner mismatch, explicit null owner, non-owner role, or missing userId.
  assert.equal(resolveVerifiedAccountHubSpaceId({ userId: 'usr_alice', accountHubSpaceId: 'sp_missing' }, spaces), null);
  assert.equal(resolveVerifiedAccountHubSpaceId({ userId: 'usr_bob', accountHubSpaceId: 'sp_hub_1' }, spaces), null);
  assert.equal(resolveVerifiedAccountHubSpaceId({ accountHubSpaceId: 'sp_hub_1' }, spaces), null);
  assert.equal(
    resolveVerifiedAccountHubSpaceId(
      { userId: 'usr_alice', accountHubSpaceId: 'sp_null_owner' },
      [{ id: 'sp_null_owner', kind: 'personal', role: 'owner', ownerUserId: null }],
    ),
    null,
  );
  assert.equal(
    resolveVerifiedAccountHubSpaceId(
      { userId: 'usr_alice', accountHubSpaceId: 'sp_member' },
      [{ id: 'sp_member', kind: 'personal', role: 'member', ownerUserId: 'usr_alice' }],
    ),
    null,
  );
  assert.equal(
    resolveVerifiedAccountHubSpaceId(
      { userId: 'usr_alice', accountHubSpaceId: 'sp_unproven' },
      [{ id: 'sp_unproven', kind: 'personal' }],
    ),
    null,
  );
  assert.equal(resolveVerifiedAccountHubSpaceId(null, spaces), null);
  assert.equal(resolveVerifiedAccountHubSpaceId({ userId: 'usr_alice', accountHubSpaceId: 'sp_hub_1' }, []), null);
});

test('formatCloudRuntimeState, resolveSignInProfile, and computeNextSpacesSync preserve verified accountHubSpaceId', async () => {
  const spaces = [
    { id: 'sp_hub', name: 'Personal', kind: 'personal', role: 'owner', ownerUserId: 'usr_1' },
    { id: 'sp_team', name: 'Team', kind: 'team', role: 'member', ownerUserId: 'usr_other' },
  ];
  const baseSession = /** @type {any} */ ({
    version: 1,
    serverOrigin: 'https://wisle.net',
    serverId: 'srv_1',
    serverMode: 'official',
    userId: 'usr_1',
    email: 'a@example.com',
    username: 'alice',
    displayName: 'Alice',
    avatarUrl: '',
    hasPassword: true,
    profileUpdatedAtMs: null,
    activeSpaceId: 'sp_team',
    defaultSpaceId: 'sp_hub',
    accountHubSpaceId: 'sp_hub',
    accessToken: 'jwt-1',
    refreshToken: '',
    expiresAtMs: null,
    updatedAtMs: 1_800_000_000_000,
  });
  const baseTrust = {
    mode: 'enforce',
    effectiveMode: 'enforce',
    sealIntact: true,
    tamperDetected: false,
    keychainUnavailable: false,
    lockedToEnforce: false,
    canDowngrade: true,
    canIssueStandingGrant: true,
    reason: null,
    standingGrants: [],
  };

  const stateOk = formatCloudRuntimeState({
    activeSession: baseSession,
    signInPending: false,
    pendingAuthorizeUrl: null,
    officialOrigin: 'https://wisle.net',
    serverConfig: { mode: 'official', serverOrigin: 'https://wisle.net' },
    serverInfo: { capabilities: { cloudSharing: true } },
    spaces,
    activeSpaceId: 'sp_team',
    deviceState: { state: 'active', deviceId: 'dev_1' },
    trust: baseTrust,
    tunnelConnected: true,
    activeTunnelTasks: [],
    proxyBaseUrl: 'http://127.0.0.1:41234',
  });
  assert.equal(stateOk.activeSpaceId, 'sp_team');
  assert.equal(stateOk.accountHubSpaceId, 'sp_hub');

  // Team space in accountHubSpaceId fails closed to null in runtime state snapshot.
  const stateTeamHub = formatCloudRuntimeState({
    activeSession: { ...baseSession, accountHubSpaceId: 'sp_team' },
    signInPending: false,
    pendingAuthorizeUrl: null,
    officialOrigin: 'https://wisle.net',
    serverConfig: { mode: 'official', serverOrigin: 'https://wisle.net' },
    serverInfo: null,
    spaces,
    activeSpaceId: 'sp_team',
    deviceState: { state: 'active', deviceId: 'dev_1' },
    trust: baseTrust,
    tunnelConnected: true,
    activeTunnelTasks: [],
    proxyBaseUrl: null,
  });
  assert.equal(stateTeamHub.accountHubSpaceId, null);

  const profile = await resolveSignInProfile(
    {
      fetchCurrentUser: async () => ({
        user: { id: 'usr_1', username: 'alice', avatarUrl: '' },
        spaces,
        accountHubSpaceId: 'sp_hub',
      }),
    },
    'https://wisle.net',
    'jwt-1',
    { user: { id: 'usr_1' } },
  );
  assert.equal(profile.accountHubSpaceId, 'sp_hub');

  const synced = computeNextSpacesSync([], null, { spaces, activeSpace: spaces[1], accountHubSpaceId: 'sp_hub' });
  assert.equal(synced.activeSpaceId, 'sp_team');
  assert.equal(synced.accountHubSpaceId, 'sp_hub');
});

test('resolveSignInProfile falls through to /api/v1/auth/me when login/OAuth omits accountHubSpaceId even with complete user and spaces', async () => {
  const spaces = [
    { id: 'sp_hub', name: 'Personal', kind: 'personal', role: 'owner', ownerUserId: 'usr_1' },
    { id: 'sp_team', name: 'Team', kind: 'team', role: 'member', ownerUserId: 'usr_other' },
  ];
  const completeUser = { id: 'usr_1', username: 'alice', avatarUrl: 'https://wisle.net/a.png' };

  let meCalls = 0;
  const hydrated = await resolveSignInProfile(
    {
      fetchCurrentUser: async () => {
        meCalls += 1;
        return { user: completeUser, spaces, accountHubSpaceId: 'sp_hub' };
      },
    },
    'https://wisle.net',
    'jwt-1',
    { user: completeUser, spaces },
  );
  assert.equal(meCalls, 1, 'must call GET /api/v1/auth/me when accountHubSpaceId is omitted');
  assert.equal(hydrated.accountHubSpaceId, 'sp_hub');
  assert.equal(hydrated.resolvedSpaces.length, 2);

  // When complete user, spaces, AND accountHubSpaceId are already present, returns early without calling /auth/me.
  let earlyCalls = 0;
  const early = await resolveSignInProfile(
    {
      fetchCurrentUser: async () => {
        earlyCalls += 1;
        return { user: completeUser, spaces, accountHubSpaceId: 'sp_hub' };
      },
    },
    'https://wisle.net',
    'jwt-1',
    { user: completeUser, spaces, accountHubSpaceId: 'sp_hub' },
  );
  assert.equal(earlyCalls, 0);
  assert.equal(early.accountHubSpaceId, 'sp_hub');
});

test('createCloudApiClient supports cloudSharing serverInfo, accountHubSpaceId auth/me, setDeviceCloudShare, listCredentials envKeys, unsealCredential, and account-profile ETag endpoints', async () => {
  let serverInfoVariant = 'enabled';
  /** @type {Array<{ method: string, url: string, headers: Record<string, any>, body: any }>} */
  const seen = [];

  const server = http.createServer(async (req, res) => {
    const rawBody = req.method === 'POST' || req.method === 'PUT'
      ? /** @type {string} */ (await readBodyLimited(req, 1024 * 1024, { res }))
      : '';
    const parsedBody = rawBody ? JSON.parse(rawBody) : null;
    seen.push({ method: req.method || 'GET', url: req.url || '/', headers: req.headers, body: parsedBody });
    const send = (/** @type {number} */ status, /** @type {any} */ data, /** @type {Record<string, string>} */ extraHeaders = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...extraHeaders });
      res.end(JSON.stringify(status < 400 ? { ok: true, data } : { ok: false, error: data }));
    };

    if (req.method === 'GET' && req.url === '/api/v1/server-info') {
      if (serverInfoVariant === 'legacy') return send(200, { serverId: 'srv_old', capabilities: { billing: false } });
      if (serverInfoVariant === 'string-truthy') return send(200, { serverId: 'srv_bad', capabilities: { cloudSharing: 'true' } });
      return send(200, { serverId: 'srv_new', capabilities: { cloudSharing: true, billing: true } });
    }
    if (req.method === 'GET' && req.url === '/api/v1/auth/me') {
      return send(200, {
        user: { id: 'usr_1', username: 'alice' },
        spaces: [{ id: 'sp_hub', kind: 'personal', role: 'owner', ownerUserId: 'usr_1' }],
        activeSpace: { id: 'sp_hub', kind: 'personal', role: 'owner', ownerUserId: 'usr_1' },
        accountHubSpaceId: ' sp_hub ',
      });
    }
    if (req.method === 'PUT' && req.url === '/api/v1/spaces/sp_hub/devices/dev_1/cloud-share') {
      return send(200, { deviceId: 'dev_1', enabled: parsedBody.enabled, machineId: parsedBody.machineId ?? null });
    }
    if (req.method === 'GET' && req.url?.startsWith('/api/v1/credentials')) {
      return send(200, {
        items: [
          {
            id: 'cred_mcp',
            provider: 'mcp-github',
            authKind: 'api_key',
            envKeys: [' GITHUB_TOKEN ', 'GITHUB_TOKEN', 'BAD=SECRET', '123INVALID', 'MCP_ORG'],
          },
          { id: 'cred_legacy', provider: 'deepseek', authKind: 'api_key' },
        ],
      });
    }
    if (req.method === 'POST' && req.url === '/api/v1/credentials/cred_mcp/unseal') {
      return send(200, {
        credentialId: 'cred_mcp',
        provider: 'mcp-github',
        secret: { env: { GITHUB_TOKEN: 'ghp_live_1' } },
      });
    }
    if (req.method === 'GET' && req.url === '/api/v1/spaces/sp_hub/account-profile/settings') {
      return send(200, { domain: 'settings', data: { theme: 'dark' } }, { ETag: '"prof-v1"' });
    }
    if (req.method === 'PUT' && req.url === '/api/v1/spaces/sp_hub/account-profile/settings') {
      if (req.headers['if-match'] === '"stale"') {
        return send(412, { code: 'ETAG_CONFLICT', message: 'Stale ETag' }, { ETag: '"prof-v2"' });
      }
      return send(200, { domain: 'settings', data: parsedBody }, { ETag: '"prof-v2"' });
    }
    send(404, { code: 'NOT_FOUND', message: 'Not found' });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
  const origin = `http://127.0.0.1:${addr.port}`;
  const api = createCloudApiClient();

  try {
    // 1. getServerInfo strict boolean capabilities.cloudSharing normalization.
    const infoNew = await api.getServerInfo(origin);
    assert.equal(infoNew.capabilities.cloudSharing, true);
    assert.equal(infoNew.capabilities.billing, true);

    serverInfoVariant = 'legacy';
    const infoOld = await api.getServerInfo(origin);
    assert.equal(infoOld.capabilities.cloudSharing, false);
    assert.equal(infoOld.capabilities.billing, false);

    serverInfoVariant = 'string-truthy';
    const infoBad = await api.getServerInfo(origin);
    assert.equal(infoBad.capabilities.cloudSharing, false);

    // 2. fetchCurrentUser / getMe preserves accountHubSpaceId + existing fields.
    const me = await api.getMe(origin, 'jwt-1');
    assert.equal(me.accountHubSpaceId, 'sp_hub');
    assert.equal(me.user.username, 'alice');
    assert.equal(me.spaces.length, 1);

    // 3. setDeviceCloudShare validation + PUT call.
    const shareOn = await api.setDeviceCloudShare(origin, 'jwt-1', 'sp_hub', 'dev_1', {
      enabled: true,
      machineId: 'mch_0123456789abcdef0123456789abcdef',
      shareCapabilities: ['sessions', 'workspaces', 'sessions'],
    });
    assert.equal(shareOn.enabled, true);
    assert.deepEqual(seen.at(-1)?.body, {
      enabled: true,
      machineId: 'mch_0123456789abcdef0123456789abcdef',
      shareCapabilities: ['sessions', 'workspaces'],
    });
    const shareOff = await api.setDeviceCloudShare(origin, 'jwt-1', 'sp_hub', 'dev_1', { enabled: false });
    assert.equal(shareOff.enabled, false);
    await assert.rejects(
      () => api.setDeviceCloudShare(origin, 'jwt-1', 'sp_hub', 'dev_1', { enabled: true }),
      (/** @type {any} */ err) => err?.code === 'VALIDATION_ERROR',
    );

    // 4. listCredentials preserves sanitized non-secret envKeys: string[].
    const creds = await api.listCredentials(origin, 'jwt-1', { spaceId: 'sp_hub' });
    assert.equal(seen.at(-1)?.url, '/api/v1/credentials?spaceId=sp_hub');
    assert.deepEqual(creds.items[0].envKeys, ['GITHUB_TOKEN', 'MCP_ORG']);
    assert.deepEqual(creds.items[1].envKeys, []);

    // 5. unsealCredential calls POST /api/v1/credentials/:id/unseal with optional spaceId/deviceId/signal.
    const unsealed = await api.unsealCredential(origin, 'jwt-1', 'cred_mcp', { spaceId: 'sp_hub', deviceId: 'dev_1' });
    assert.equal(unsealed.secret.env.GITHUB_TOKEN, 'ghp_live_1');
    assert.deepEqual(seen.at(-1)?.body, { spaceId: 'sp_hub', deviceId: 'dev_1' });

    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => api.unsealCredential(origin, 'jwt-1', 'cred_mcp', { signal: ac.signal }),
      (/** @type {any} */ err) => err?.name === 'AbortError',
    );

    // 6. Plane B account-profile GET/PUT with ETag & 412 conflict handling.
    const gotProfile = await api.getAccountProfileDomain(origin, 'jwt-1', 'sp_hub', 'settings');
    assert.equal(gotProfile.etag, '"prof-v1"');
    assert.deepEqual(gotProfile.data, { theme: 'dark' });

    const putProfile = await api.putAccountProfileDomain(
      origin,
      'jwt-1',
      'sp_hub',
      'settings',
      { theme: 'light' },
      { expectedEtag: '"prof-v1"' },
    );
    assert.equal(seen.at(-1)?.headers['if-match'], '"prof-v1"');
    assert.equal(putProfile.etag, '"prof-v2"');

    await assert.rejects(
      () => api.putAccountProfileDomain(origin, 'jwt-1', 'sp_hub', 'settings', { theme: 'light' }, { expectedEtag: '"stale"' }),
      (/** @type {any} */ err) => err?.code === 'ETAG_CONFLICT' && err?.status === 412 && err?.currentEtag === '"prof-v2"',
    );
    await assert.rejects(
      () => api.getAccountProfileDomain(origin, 'jwt-1', 'sp_hub', '../evil'),
      (/** @type {any} */ err) => err?.code === 'VALIDATION_ERROR',
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
