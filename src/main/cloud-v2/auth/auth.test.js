'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { TARGET_KINDS } = require('../../../shared/env-contract/target-ref');
const { createCloudV2Foundation } = require('../index');
const { createKeychainVault } = require('../security/keychain-vault');
const { createMultiOriginStore } = require('./multi-origin-store');
const {
  assertNoTokenInUrl,
  createPkceChallenge,
  buildAuthorizationUrl,
  exportEd25519PublicJwk,
  computeJwkThumbprint,
  createDpopProof,
  verifyDpopProof,
  rotateRefreshToken,
} = require('./oauth-pkce');

function createMockSafeStorage() {
  const key = crypto.randomBytes(32);
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (/** @type {string} */ plain) => {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), ct]);
    },
    decryptString: (/** @type {Buffer} */ blob) => {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12));
      decipher.setAuthTag(blob.subarray(12, 28));
      return Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]).toString('utf8');
    },
  };
}

describe('auth/multi-origin-store', () => {
  it('uses wisle.net by default without forwarding old primary credentials on restore, reconnect or logout', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-origin-'));
    const cloud = createCloudV2Foundation({
      userDataDir: tmpDir, dshHome: tmpDir, safeStorage: createMockSafeStorage(),
      dnsLookup: async () => { throw new Error('No remote calls expected'); },
    });
    try {
      assert.equal(cloud.primaryOrigin, 'https://wisle.net');
      assert.equal(cloud.providerRegistry.get('wisle-cloud')?.origin, cloud.primaryOrigin);
      const saved = cloud.multiOriginStore.upsertConnection({
        kind: TARGET_KINDS.PRIMARY_CLOUD, origin: 'https://cloud.wisle.ai',
        userId: 'alice', tenantId: 'personal', spaceId: 'workspace', displayName: 'Legacy',
        tokens: { accessToken: 'old-access', refreshToken: 'old-refresh', expiresAtMs: 1 },
      });
      const reads = t.mock.method(cloud.multiOriginStore, 'getCredentials');
      await cloud.accounts.restore();
      assert.equal(cloud.accounts.view(saved).disabledReason, 'PRIMARY_ORIGIN_MISMATCH');
      await assert.rejects(cloud.accounts.reconnect(saved.connectionId), { code: 'AUTH_REQUIRED' });
      const result = await cloud.accounts.logout(saved.connectionId, 'sign_out');
      assert.equal(result.serverLoggedOut, null);
      assert.equal(reads.mock.callCount(), 0);
      assert.equal(cloud.multiOriginStore.listConnections().length, 0);
    } finally {
      cloud.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('maintains Primary Cloud + N Other Clouds concurrently with zero single-origin teardown and supports v1->v2 tenant upgrade', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-auth-'));
    try {
      const storage = createMockSafeStorage();
      const vault = createKeychainVault({ userDataDir: tmpDir, safeStorage: storage, platform: 'darwin' });
      const store = createMultiOriginStore({ userDataDir: tmpDir, vault });

      const primary = store.upsertConnection({
        kind: TARGET_KINDS.PRIMARY_CLOUD,
        origin: 'https://cloud.wisle.ai',
        userId: 'user-alice',
        tenantId: null,
        spaceId: 'space-primary',
        displayName: 'Wisle Primary',
        tokens: { accessToken: 'at-primary-1', refreshToken: 'rt-primary-1', tokenType: 'DPoP' },
      });

      const corpCloud = store.upsertConnection({
        kind: TARGET_KINDS.OTHER_CLOUD,
        origin: 'https://cloud.corp.example.com',
        userId: 'corp-alice',
        tenantId: 'tenant-corp-1',
        spaceId: 'space-corp',
        displayName: 'Corp Cloud',
        tokens: { accessToken: 'at-corp-1', refreshToken: 'rt-corp-1', tokenType: 'DPoP' },
      });

      const selfHosted = store.upsertConnection({
        kind: TARGET_KINDS.OTHER_CLOUD,
        origin: 'https://home.nas.example.net:8443',
        userId: 'home-alice',
        tenantId: null,
        displayName: 'Home Self-Hosted',
        tokens: { accessToken: 'at-home-1', refreshToken: 'rt-home-1', tokenType: 'Bearer' },
      });

      assert.equal(store.listConnections().length, 3);
      assert.equal(store.getCredentials(primary.connectionId)?.accessToken, 'at-primary-1');
      assert.equal(store.getCredentials(corpCloud.connectionId)?.accessToken, 'at-corp-1');
      assert.equal(store.getCredentials(selfHosted.connectionId)?.accessToken, 'at-home-1');

      // v1 -> v2 tenant upgrade keeps connectionId immutable while re-keying vault seal
      const upgraded = store.upgradeTenantId(primary.connectionId, 'tenant-primary-v2');
      assert.equal(upgraded.connectionId, primary.connectionId);
      assert.equal(upgraded.tenantId, 'tenant-primary-v2');
      assert.equal(store.getCredentials(primary.connectionId)?.accessToken, 'at-primary-1');

      // Revoking corpCloud wipes ONLY corpCloud; primary & selfHosted stay active!
      const rev = store.revokeConnection(corpCloud.connectionId, { reason: 'sign_out' });
      assert.equal(rev.revoked, true);
      assert.equal(store.getCredentials(corpCloud.connectionId), null);
      assert.equal(store.listConnections().length, 2);
      assert.equal(store.getCredentials(primary.connectionId)?.accessToken, 'at-primary-1');
      assert.equal(store.getCredentials(selfHosted.connectionId)?.accessToken, 'at-home-1');

      // Persists cleanly across store reload
      const reloaded = createMultiOriginStore({ userDataDir: tmpDir, vault });
      assert.equal(reloaded.listConnections().length, 2);
      assert.equal(reloaded.getConnection(primary.connectionId)?.tenantId, 'tenant-primary-v2');
      const restored = reloaded.upsertConnection({
        kind: TARGET_KINDS.OTHER_CLOUD, userId: corpCloud.userId, tenantId: corpCloud.tenantId,
        origin: corpCloud.origin, spaceId: corpCloud.spaceId,
      });
      assert.equal(restored.connectionId, corpCloud.connectionId);
      assert.equal(reloaded.getCredentials(restored.connectionId), null);
      const other = reloaded.upsertConnection({
        kind: TARGET_KINDS.OTHER_CLOUD, userId: 'other', tenantId: corpCloud.tenantId,
        origin: corpCloud.origin, spaceId: corpCloud.spaceId,
      });
      assert.notEqual(other.connectionId, restored.connectionId);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('auth/oauth-pkce & DPoP', () => {
  it('generates RFC 7636 S256 PKCE challenges, verifies DPoP Ed25519 cnf.jkt proofs, and enforces JWT_IN_QUERY_FORBIDDEN', () => {
    const pkce = createPkceChallenge();
    assert.equal(pkce.codeChallengeMethod, 'S256');
    assert.ok(pkce.codeVerifier.length >= 43);
    const recomputed = crypto.createHash('sha256').update(pkce.codeVerifier, 'ascii').digest('base64url');
    assert.equal(pkce.codeChallenge, recomputed);

    const authUrl = buildAuthorizationUrl({
      authorizeEndpoint: 'https://cloud.wisle.ai/oauth/authorize',
      clientId: 'wisle-desktop',
      redirectUri: 'wisle://oauth/callback',
      scope: 'openid profile spaces',
      pkce,
    });
    assert.ok(authUrl.includes(`code_challenge=${pkce.codeChallenge}`));
    assert.ok(authUrl.includes('code_challenge_method=S256'));

    // Query-string and fragment token rejection
    assert.throws(
      () => assertNoTokenInUrl('https://cloud.wisle.ai/api/spaces?access_token=abc123'),
      { code: 'JWT_IN_QUERY_FORBIDDEN' },
    );
    assert.throws(
      () => assertNoTokenInUrl('https://cloud.wisle.ai/api/spaces?foo=eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ1MSJ9.c2lnbmF0dXJlMTIz'),
      { code: 'JWT_IN_QUERY_FORBIDDEN' },
    );
    assert.throws(
      () => assertNoTokenInUrl('https://cloud.wisle.ai/cb#id_token=eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ1MSJ9.c2lnbmF0dXJlMTIz'),
      { code: 'JWT_IN_QUERY_FORBIDDEN' },
    );
    // Bare JWT in query or fragment without key=value
    assert.throws(
      () => assertNoTokenInUrl('https://cloud.wisle.ai/api?eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ1MSJ9.c2lnbmF0dXJlMTIz'),
      { code: 'JWT_IN_QUERY_FORBIDDEN' },
    );
    assert.throws(
      () => assertNoTokenInUrl('https://cloud.wisle.ai/cb#eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ1MSJ9.c2lnbmF0dXJlMTIz'),
      { code: 'JWT_IN_QUERY_FORBIDDEN' },
    );

    // DPoP proof creation & verification bound to Ed25519 keypair
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const jwk = exportEd25519PublicJwk(publicKey);
    const jkt = computeJwkThumbprint(jwk);
    const nowSec = 1_750_000_000;
    const { proof } = createDpopProof({
      htm: 'POST',
      htu: 'https://cloud.wisle.ai/api/v1/switches/prepare?foo=bar',
      privateKey,
      publicKey,
      accessToken: 'at-bound-xyz',
      nowSec,
    });
    const verified = verifyDpopProof(proof, {
      htm: 'POST',
      htu: 'https://cloud.wisle.ai/api/v1/switches/prepare',
      expectedJkt: jkt,
      accessToken: 'at-bound-xyz',
      nowSec,
    });
    assert.equal(verified.jkt, jkt);

    // Wrong thumbprint, wrong method, wrong accessToken, or expired iat rejected
    assert.throws(
      () => verifyDpopProof(proof, { htm: 'POST', htu: 'https://cloud.wisle.ai/api/v1/switches/prepare', expectedJkt: 'wrong-jkt', accessToken: 'at-bound-xyz', nowSec }),
      { code: 'DPOP_THUMBPRINT_MISMATCH' },
    );
    assert.throws(
      () => verifyDpopProof(proof, { htm: 'GET', htu: 'https://cloud.wisle.ai/api/v1/switches/prepare', expectedJkt: jkt, accessToken: 'at-bound-xyz', nowSec }),
      { code: 'DPOP_HTM_MISMATCH' },
    );
    assert.throws(
      () => verifyDpopProof(proof, { htm: 'POST', htu: 'https://cloud.wisle.ai/api/v1/switches/prepare', expectedJkt: jkt, accessToken: 'other-token', nowSec }),
      { code: 'DPOP_ATH_MISMATCH' },
    );
    assert.throws(
      () => verifyDpopProof(proof, { htm: 'POST', htu: 'https://cloud.wisle.ai/api/v1/switches/prepare', expectedJkt: jkt, accessToken: 'at-bound-xyz', nowSec: nowSec + 120 }),
      { code: 'DPOP_EXPIRED' },
    );
  });

  it('rotates refresh tokens with DPoP, rejects reused refresh tokens, and wipes on DEVICE_REVOKED', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const jkt = computeJwkThumbprint(exportEd25519PublicJwk(publicKey));
    let mode = 'rotate';
    let lastDpopHeader = '';

    const server = http.createServer(async (req, res) => {
      lastDpopHeader = String(req.headers.dpop || '');
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      const rt = form.get('refresh_token');

      if (mode === 'nonjson') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html>not json</html>');
        return;
      }
      if (mode === 'revoked') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'DEVICE_REVOKED', error_description: 'Device has been revoked' }));
        return;
      }
      if (mode === 'reuse') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'at-new', refresh_token: rt, token_type: 'DPoP', expires_in: 300, cnf: { jkt } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'at-rotated-2', refresh_token: 'rt-rotated-2', token_type: 'DPoP', expires_in: 600, cnf: { jkt } }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
    const tokenEndpoint = `http://127.0.0.1:${addr.port}/oauth/token`;

    try {
      const rotated = await rotateRefreshToken({
        tokenEndpoint,
        clientId: 'wisle-desktop',
        currentRefreshToken: 'rt-initial-1',
        privateKey,
        publicKey,
        fetchOptions: { policy: { allowLoopbackDev: true } },
      });
      assert.equal(rotated.accessToken, 'at-rotated-2');
      assert.equal(rotated.refreshToken, 'rt-rotated-2');
      assert.equal(rotated.dpopJkt, jkt);
      verifyDpopProof(lastDpopHeader, { htm: 'POST', htu: tokenEndpoint, expectedJkt: jkt });

      // Reused refresh token rejected
      mode = 'reuse';
      await assert.rejects(
        () => rotateRefreshToken({
          tokenEndpoint,
          clientId: 'wisle-desktop',
          currentRefreshToken: 'rt-rotated-2',
          privateKey,
          publicKey,
          fetchOptions: { policy: { allowLoopbackDev: true } },
        }),
        { code: 'OAUTH_ROTATION_REUSED' },
      );

      // Non-JSON 200 response throws OAUTH_RESPONSE_INVALID
      mode = 'nonjson';
      await assert.rejects(
        () => rotateRefreshToken({
          tokenEndpoint,
          clientId: 'wisle-desktop',
          currentRefreshToken: 'rt-rotated-2',
          privateKey,
          publicKey,
          fetchOptions: { policy: { allowLoopbackDev: true } },
        }),
        { code: 'OAUTH_RESPONSE_INVALID' },
      );

      // DEVICE_REVOKED invokes onRevoked callback
      mode = 'revoked';
      let revokedReason = '';
      await assert.rejects(
        () => rotateRefreshToken({
          tokenEndpoint,
          clientId: 'wisle-desktop',
          currentRefreshToken: 'rt-rotated-2',
          privateKey,
          publicKey,
          fetchOptions: { policy: { allowLoopbackDev: true } },
          onRevoked: (reason) => { revokedReason = reason; },
        }),
        { code: 'DEVICE_REVOKED' },
      );
      assert.equal(revokedReason, 'DEVICE_REVOKED');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('auth/commercial-resilience', () => {
  it('persists selectedConnectionId across restarts and clears it when revoked', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-sel-'));
    const mockStorage = createMockSafeStorage();
    try {
      const vault1 = createKeychainVault({ userDataDir: tmpDir, safeStorage: mockStorage, platform: 'darwin' });
      const store1 = createMultiOriginStore({ userDataDir: tmpDir, vault: vault1 });
      const c1 = store1.upsertConnection({
        kind: TARGET_KINDS.PRIMARY_CLOUD, providerId: 'wisle-cloud',
        origin: 'https://cloud.wisle.net', userId: 'u1', tenantId: 't1', spaceId: 's1', displayName: 'Cloud 1',
      });
      const c2 = store1.upsertConnection({
        kind: TARGET_KINDS.OTHER_CLOUD, providerId: 'other-1',
        origin: 'https://other.example.com', userId: 'u2', tenantId: 't2', spaceId: 's2', displayName: 'Cloud 2',
      });
      store1.setSelectedConnectionId(c2.connectionId);
      assert.equal(store1.getSelectedConnectionId(), c2.connectionId);

      // Reload from disk -> selectedConnectionId survives!
      const vault2 = createKeychainVault({ userDataDir: tmpDir, safeStorage: mockStorage, platform: 'darwin' });
      const store2 = createMultiOriginStore({ userDataDir: tmpDir, vault: vault2 });
      assert.equal(store2.getSelectedConnectionId(), c2.connectionId);

      // Revoking selected connection clears selectedConnectionId cleanly
      store2.revokeConnection(c2.connectionId);
      assert.equal(store2.getSelectedConnectionId(), null);
      const vault3 = createKeychainVault({ userDataDir: tmpDir, safeStorage: mockStorage, platform: 'darwin' });
      const store3 = createMultiOriginStore({ userDataDir: tmpDir, vault: vault3 });
      assert.equal(store3.getSelectedConnectionId(), null);
      assert.ok(store3.getConnection(c1.connectionId));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('keeps credentials on offline boot restore, recovers via reconnectAll, and distinguishes transient refresh failures from AUTH_REVOKED', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-offline-boot-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const safeStorage = createMockSafeStorage();
    const mkFoundation = () => createCloudV2Foundation({
      userDataDir: tmpDir,
      dshHome: tmpDir,
      safeStorage,
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    });

    // 1. Login and persist connection + tokens
    const f1 = mkFoundation();
    t.after(() => f1.dispose());
    const p1 = f1.providerRegistry.get('wisle-cloud');
    t.mock.method(p1, 'getAuthStatus', async () => ({ userId: 'u-offline' }));
    t.mock.method(p1, 'listSpaces', async () => ({ spaces: [{ id: 'spc-off', tenantId: 'ten-off' }] }));
    t.mock.method(p1, 'listDevices', async () => []);
    t.mock.method(p1, 'negotiateCapabilities', async () => ({ capabilities: { protocolVersion: 1 } }));
    t.mock.method(p1, 'issueDataPlaneToken', async (ctx, id, { audience, endpoint }) => ({
      aud: audience, scope: endpoint, spaceId: id, tenantId: ctx.tenantId,
      token: 'dp-tok', expiresAtMs: Date.now() + 60_000,
    }));
    const loggedIn = await f1.accounts.login({
      action: 'login',
      userId: 'u-offline',
      spaceId: 'spc-off',
      accessToken: 'at-1',
      refreshToken: 'rt-1',
      expiresAtMs: Date.now() + 60_000,
    });
    const connId = loggedIn.connectionId;
    await f1.dispose();

    // 2. Restart offline -> restore() fails transiently, clears restoring, keeps credentials, marks Reconnecting
    const f2 = mkFoundation();
    t.after(() => f2.dispose());
    const p2 = f2.providerRegistry.get('wisle-cloud');
    let networkOnline = false;
    t.mock.method(p2, 'getAuthStatus', async () => {
      if (!networkOnline) throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
      return { userId: 'u-offline' };
    });
    t.mock.method(p2, 'listSpaces', async () => ({ spaces: [{ id: 'spc-off', tenantId: 'ten-off' }] }));
    t.mock.method(p2, 'listDevices', async () => []);
    t.mock.method(p2, 'negotiateCapabilities', async () => ({ capabilities: { protocolVersion: 1 } }));
    t.mock.method(p2, 'issueDataPlaneToken', async (ctx, id, { audience, endpoint }) => ({
      aud: audience, scope: endpoint, spaceId: id, tenantId: ctx.tenantId,
      token: 'dp-tok-2', expiresAtMs: Date.now() + 60_000,
    }));

    const viewOf = () => f2.accounts.view(/** @type {any} */ (f2.multiOriginStore.getConnection(connId)));

    await f2.accounts.restore();
    const afterOffline = viewOf();
    assert.equal(afterOffline.authenticated, false);
    assert.equal(afterOffline.connectionState, 'Reconnecting');

    // Network comes back -> reconnectAll() restores cleanly without forcing re-login!
    networkOnline = true;
    const rec = await f2.accounts.reconnectAll();
    assert.equal(Array.isArray(rec), true);
    assert.equal(rec.length, 1);
    assert.equal(rec[0].authenticated, true);
    assert.equal(viewOf().authenticated, true);
    assert.equal(viewOf().connectionState, 'Connected');

    // 3. Reactive single-flight 401 refresh retry via resolveAccessForTarget
    let refreshCalls = 0;
    let probeCalls = 0;
    t.mock.method(p2, 'refresh', async () => {
      refreshCalls += 1;
      return {
        accessToken: 'at-refreshed',
        refreshToken: 'rt-2',
        expiresAtMs: Date.now() + 300_000,
        user: { id: 'u-offline' },
      };
    });
    t.mock.method(p2, 'probeSpace', async (ctx) => {
      probeCalls += 1;
      if (probeCalls === 1) throw Object.assign(new Error('Unauthorized'), { status: 401 });
      return { state: 'ready', tokenSeen: ctx.accessToken };
    });

    const connMeta = /** @type {any} */ (f2.multiOriginStore.getConnection(connId));
    const access = await f2.accounts.resolveAccessForTarget({
      connectionId: connId,
      origin: connMeta.origin,
      kind: connMeta.kind,
      spaceId: 'spc-off',
      providerId: 'wisle-cloud',
      userId: 'u-offline',
      tenantId: 'ten-off',
    });
    const probeRes = await access.provider.probeSpace(access.reqCtx, 'spc-off');
    assert.equal(probeRes.state, 'ready');
    assert.equal(probeRes.tokenSeen, 'at-refreshed');
    assert.equal(refreshCalls, 1);
    assert.equal(probeCalls, 2);

    // 4. Transient refresh failure keeps session attached & transitions to Degraded; terminal AUTH_REVOKED detaches!
    const session = f2.accounts.requireSession(connId);
    f2.multiOriginStore.updateTokens(connId, { accessToken: 'at-expired', refreshToken: 'rt-2', expiresAtMs: Date.now() - 1_000 });
    t.mock.method(p2, 'refresh', async () => {
      throw Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' });
    });
    await assert.rejects(() => f2.accounts.requestContext(session), { code: 'ECONNRESET' });
    assert.equal(viewOf().connectionState, 'Degraded');
    assert.ok(f2.accounts.requireSession(connId), 'transient network failure must NOT detach session');

    t.mock.method(p2, 'refresh', async () => {
      throw Object.assign(new Error('Revoked'), { code: 'AUTH_REVOKED', status: 401 });
    });
    await assert.rejects(() => f2.accounts.requestContext(session), { code: 'AUTH_REVOKED' });
    assert.throws(() => f2.accounts.requireSession(connId), { code: 'AUTH_REQUIRED' });
    assert.equal(viewOf().connectionState, 'Disconnected');
  });

  it('P1 #2 & P2: keeps Reconnecting on transient attach failure, excludes PROXY_*/SSRF_* 403 from auth-terminal, preserves DEVICE_REVOKED, handles concurrent restore(true), deduplicates refresh, and retries dataGrant 401', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-p1p2-auth-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const safeStorage = createMockSafeStorage();
    const f = createCloudV2Foundation({
      userDataDir: tmpDir,
      dshHome: tmpDir,
      safeStorage,
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    t.after(() => f.dispose());

    /** @type {Map<string, any>} */
    const registeredRoutes = new Map();
    const origRegisterTarget = f.gateway.registerTarget.bind(f.gateway);
    t.mock.method(f.gateway, 'registerTarget', (key, cfg) => {
      registeredRoutes.set(key, cfg);
      return origRegisterTarget(key, cfg);
    });

    const pPrimary = f.providerRegistry.get('wisle-cloud');
    const c1 = f.multiOriginStore.upsertConnection({
      kind: TARGET_KINDS.PRIMARY_CLOUD,
      origin: f.primaryOrigin,
      userId: 'u-main',
      tenantId: 'ten-1',
      spaceId: 'spc-1',
      displayName: 'Primary',
      tokens: { accessToken: 'at-1', refreshToken: 'rt-1', expiresAtMs: Date.now() + 120_000 },
    });
    const otherOrigin = 'https://other.example.com';
    const pOther = f.registerOtherCloudProvider({ origin: otherOrigin });
    const c2 = f.multiOriginStore.upsertConnection({
      kind: TARGET_KINDS.OTHER_CLOUD,
      origin: otherOrigin,
      userId: 'u-other',
      tenantId: 'ten-2',
      spaceId: 'spc-2',
      displayName: 'Other',
      tokens: { accessToken: 'at-other', refreshToken: 'rt-other', expiresAtMs: Date.now() + 120_000 },
    });

    // 1. Transient failure inside attach() (negotiateCapabilities ETIMEDOUT) leaves FSM in Reconnecting, NOT Disconnected
    let c1Online = false;
    let c1Gate = null;
    t.mock.method(pPrimary, 'getAuthStatus', async () => {
      if (c1Gate) await c1Gate;
      return { userId: 'u-main' };
    });
    t.mock.method(pPrimary, 'listSpaces', async () => ({ spaces: [{ id: 'spc-1', tenantId: 'ten-1' }] }));
    t.mock.method(pPrimary, 'listDevices', async () => []);
    t.mock.method(pPrimary, 'negotiateCapabilities', async () => {
      if (!c1Online) throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
      return { capabilities: { protocolVersion: 1 } };
    });
    let failNextGrant401 = false;
    t.mock.method(pPrimary, 'issueDataPlaneToken', async (ctx, id, { audience, endpoint }) => {
      if (failNextGrant401 && ctx.accessToken === 'at-1') {
        failNextGrant401 = false;
        throw Object.assign(new Error('Token expired'), { status: 401, code: 'UNAUTHORIZED' });
      }
      return {
        aud: audience, scope: endpoint, spaceId: id, tenantId: ctx.tenantId,
        token: `dp-${ctx.accessToken}`, expiresAtMs: Date.now() + 60_000,
      };
    });

    // c2 initially fails with AUTH_REQUIRED
    let c2Allow = false;
    let c2Attempts = 0;
    t.mock.method(pOther, 'getAuthStatus', async () => {
      c2Attempts += 1;
      if (!c2Allow) throw Object.assign(new Error('Unauthorized'), { status: 401, code: 'AUTH_REQUIRED' });
      return { userId: 'u-other' };
    });
    t.mock.method(pOther, 'listSpaces', async () => ({ spaces: [{ id: 'spc-2', tenantId: 'ten-2' }] }));
    t.mock.method(pOther, 'listDevices', async () => []);
    t.mock.method(pOther, 'negotiateCapabilities', async () => ({ capabilities: { protocolVersion: 1 } }));
    t.mock.method(pOther, 'issueDataPlaneToken', async (ctx, id, { audience, endpoint }) => ({
      aud: audience, scope: endpoint, spaceId: id, tenantId: ctx.tenantId,
      token: 'dp-other', expiresAtMs: Date.now() + 60_000,
    }));

    await f.accounts.restore(false);
    assert.equal(f.accounts.view(c1).connectionState, 'Reconnecting', 'transient attach failure must stay Reconnecting');
    assert.equal(f.accounts.view(c2).connectionState, 'Disconnected', 'auth failure must be Disconnected');
    assert.equal(c2Attempts, 1);

    // 2. Concurrent restore(true) while restore(false) is running MUST NOT skip previously auth-failed c2!
    let releaseC1;
    c1Gate = new Promise((r) => { releaseC1 = r; });
    c1Online = true;
    c2Allow = true;
    const nonForced = f.accounts.restore(false);
    await new Promise((r) => setImmediate(r));
    const forced = f.accounts.restore(true);
    releaseC1();
    c1Gate = null;
    await Promise.all([nonForced, forced]);
    assert.equal(f.accounts.view(c1).authenticated, true);
    assert.equal(f.accounts.view(c2).authenticated, true, 'concurrent restore(true) must restore previously auth-failed connection');
    assert.equal(c2Attempts, 2);

    // 3. PROXY_CONNECT_FAILED with status 403 must NOT detach session as AUTH_REQUIRED
    const sess1 = f.accounts.requireSession(c1.connectionId);
    f.multiOriginStore.updateTokens(c1.connectionId, { accessToken: 'at-1', refreshToken: 'rt-1', expiresAtMs: Date.now() - 1000 });
    t.mock.method(pPrimary, 'refresh', async () => {
      throw Object.assign(new Error('Proxy 403'), { code: 'PROXY_CONNECT_FAILED', status: 403 });
    });
    await assert.rejects(() => f.accounts.requestContext(sess1), { code: 'PROXY_CONNECT_FAILED' });
    assert.equal(f.accounts.view(c1).connectionState, 'Degraded', 'proxy 403 must degrade, not disconnect');
    assert.ok(f.accounts.requireSession(c1.connectionId), 'proxy 403 must not detach session');

    // 4. Reactive 401 retry in dataGrant AND zero redundant refresh in createRefreshingProvider when already rotated
    let refreshCount = 0;
    t.mock.method(pPrimary, 'refresh', async () => {
      refreshCount += 1;
      return {
        accessToken: `at-rot-${refreshCount}`,
        refreshToken: `rt-rot-${refreshCount}`,
        expiresAtMs: Date.now() + 300_000,
        user: { id: 'u-main' },
      };
    });
    // Reset token to 'at-1' unexpired so dataGrant hits reactive 401 on '/dsh-bots/events'
    f.multiOriginStore.updateTokens(c1.connectionId, { accessToken: 'at-1', refreshToken: 'rt-1', expiresAtMs: Date.now() + 300_000 });
    failNextGrant401 = true;
    // Trigger gateway route's getUpstreamAuth (which calls dataGrant)
    const routeTarget = registeredRoutes.get(sess1.target.targetKey);
    assert.ok(routeTarget);
    const grant = await routeTarget.getUpstreamAuth({
      method: 'GET',
      url: `${f.primaryOrigin}/spaces/spc-1/dsh-bots/events`,
      targetKey: sess1.target.targetKey,
      spaceId: 'spc-1',
      tenantId: 'ten-1',
    });
    assert.equal(grant.token, 'dp-at-rot-1', 'dataGrant must retry once on reactive 401');
    assert.equal(refreshCount, 1);

    // Now test createRefreshingProvider deduplication when caller holds stale 'at-1' after token already rotated to 'at-rot-1'
    let probeCalls = 0;
    t.mock.method(pPrimary, 'probeSpace', async (ctx) => {
      probeCalls += 1;
      if (ctx.accessToken === 'at-1') throw Object.assign(new Error('Stale token'), { status: 401 });
      return { ok: true, token: ctx.accessToken };
    });
    const access = await f.accounts.resolveAccessForTarget({
      connectionId: c1.connectionId,
      origin: c1.origin,
      kind: c1.kind,
      spaceId: c1.spaceId,
      providerId: 'wisle-cloud',
      userId: c1.userId,
      tenantId: c1.tenantId,
    });
    const probeOut = await access.provider.probeSpace({ ...access.reqCtx, accessToken: 'at-1' }, 'spc-1');
    assert.equal(probeOut.token, 'at-rot-1');
    assert.equal(probeCalls, 2);
    assert.equal(refreshCount, 1, 'must reuse already-rotated token without forcing a second refresh');

    // 5. DEVICE_REVOKED / OAUTH_REFRESH_REVOKED preserves exact error code in disabledReason
    f.multiOriginStore.updateTokens(c1.connectionId, { accessToken: 'at-rot-1', refreshToken: 'rt-rot-1', expiresAtMs: Date.now() - 1000 });
    t.mock.method(pPrimary, 'refresh', async () => {
      throw Object.assign(new Error('Device revoked'), { code: 'DEVICE_REVOKED', status: 401 });
    });
    await assert.rejects(() => f.accounts.requestContext(sess1), { code: 'DEVICE_REVOKED' });
    assert.equal(f.accounts.view(c1).disabledReason, 'DEVICE_REVOKED', 'must preserve DEVICE_REVOKED instead of generic AUTH_REQUIRED');
    assert.equal(f.accounts.view(c1).connectionState, 'Disconnected');
  });
});
