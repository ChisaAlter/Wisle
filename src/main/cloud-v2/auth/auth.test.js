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
    // Control-plane attach MUST NOT falsely claim runtimeState is 'active'/'Connected' before probing.
    networkOnline = true;
    const rec = await f2.accounts.reconnectAll();
    assert.equal(Array.isArray(rec), true);
    assert.equal(rec.length, 1);
    assert.equal(rec[0].authenticated, true);
    assert.equal(rec[0].authState, 'authenticated');
    assert.equal(rec[0].linkState, 'online');
    assert.equal(rec[0].runtimeState, 'unknown');
    assert.deepEqual(rec[0].accessGates, { known: true, canControl: true, canDispatch: false });
    assert.equal(viewOf().authenticated, true);
    assert.equal(viewOf().connectionState, 'Probing');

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

    // c2 initially fails with 401 AUTH_REQUIRED and refresh confirms INVALID_GRANT
    let c2Allow = false;
    let c2Attempts = 0;
    let c2Refreshes = 0;
    t.mock.method(pOther, 'getAuthStatus', async () => {
      c2Attempts += 1;
      if (!c2Allow) throw Object.assign(new Error('Unauthorized'), { status: 401, code: 'AUTH_REQUIRED' });
      return { userId: 'u-other' };
    });
    t.mock.method(pOther, 'refresh', async () => {
      c2Refreshes += 1;
      throw Object.assign(new Error('Invalid grant'), { status: 401, code: 'INVALID_GRANT' });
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
    assert.equal(c2Refreshes, 1, 'server HTTP 401 + AUTH_REQUIRED must attempt reactive refresh once before auth_expired');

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
    assert.equal(f.accounts.view(c1).authState, 'auth_expired');
    assert.equal(f.accounts.view(c1).connectionState, 'Disconnected');
  });

  it('Phase 1: narrows auth-terminal errors (never detaches on generic 403), isolates sibling same-origin revocation, supports per-id restore(connectionId) with restoring barrier, and passive notifyPowerRecovery', async (t) => {
    const { isAuthTerminalError } = require('./account-sessions');
    assert.equal(isAuthTerminalError(Object.assign(new Error('WAF 403'), { status: 403 })), false);
    assert.equal(isAuthTerminalError(Object.assign(new Error('Forbidden'), { code: 'FORBIDDEN', status: 403 })), false);
    assert.equal(isAuthTerminalError(Object.assign(new Error('Space denied'), { code: 'SPACE_ACCESS_DENIED', status: 403 })), false);
    assert.equal(isAuthTerminalError(Object.assign(new Error('Non-auth 401'), { status: 401 })), false);
    assert.equal(isAuthTerminalError(Object.assign(new Error('Auth 401'), { status: 401 }), { fromAuthoritativeAuth: true }), true);
    assert.equal(isAuthTerminalError(Object.assign(new Error('Revoked'), { code: 'DEVICE_REVOKED' })), true);
    assert.equal(isAuthTerminalError(Object.assign(new Error('Refresh revoked'), { code: 'OAUTH_REFRESH_REVOKED' })), true);
    assert.equal(isAuthTerminalError(Object.assign(new Error('Invalid grant'), { code: 'INVALID_GRANT' })), true);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-p1-auth-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const safeStorage = createMockSafeStorage();
    const f = createCloudV2Foundation({
      userDataDir: tmpDir,
      dshHome: tmpDir,
      safeStorage,
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    t.after(() => f.dispose());

    const pPrimary = f.providerRegistry.get('wisle-cloud');
    const cAlice = f.multiOriginStore.upsertConnection({
      kind: TARGET_KINDS.PRIMARY_CLOUD,
      origin: f.primaryOrigin,
      userId: 'u-alice',
      tenantId: 'ten-a',
      spaceId: 'spc-a',
      displayName: 'Alice',
      tokens: { accessToken: 'at-alice', refreshToken: 'rt-alice', expiresAtMs: Date.now() + 120_000 },
    });
    const cBob = f.multiOriginStore.upsertConnection({
      kind: TARGET_KINDS.PRIMARY_CLOUD,
      origin: f.primaryOrigin,
      userId: 'u-bob',
      tenantId: 'ten-b',
      spaceId: 'spc-b',
      displayName: 'Bob',
      tokens: { accessToken: 'at-bob', refreshToken: 'rt-bob', expiresAtMs: Date.now() + 120_000 },
    });

    // Before restore runs, unattached stored accounts report 'restoring' (never 'signed_out' / AUTH_REQUIRED)
    const preView = f.accounts.view(cAlice);
    assert.equal(preView.authState, 'restoring');
    assert.equal(preView.accessGates.known, true);
    assert.equal(preView.disabledReason, null);

    let wakeCalls = 0;
    /** @type {Array<any>} */
    const refreshMetas = [];
    t.mock.method(pPrimary, 'ensureRuntimeAwake', async () => {
      wakeCalls += 1;
      return { state: 'running' };
    });
    t.mock.method(pPrimary, 'getAuthStatus', async (ctx) => ({
      userId: ctx.accessToken.includes('alice') ? 'u-alice' : 'u-bob',
    }));
    t.mock.method(pPrimary, 'listSpaces', async (ctx) => ({
      spaces: [ctx.accessToken.includes('alice') ? { id: 'spc-a', tenantId: 'ten-a' } : { id: 'spc-b', tenantId: 'ten-b' }],
    }));
    t.mock.method(pPrimary, 'listDevices', async () => []);
    t.mock.method(pPrimary, 'negotiateCapabilities', async () => ({ capabilities: { protocolVersion: 1 } }));
    t.mock.method(pPrimary, 'issueDataPlaneToken', async (ctx, id, { audience, endpoint }) => ({
      aud: audience, scope: endpoint, spaceId: id, tenantId: ctx.tenantId,
      token: `dp-${ctx.userId}`, expiresAtMs: Date.now() + 60_000,
    }));
    t.mock.method(pPrimary, 'refresh', async (_rt, meta) => {
      refreshMetas.push(meta);
      throw Object.assign(new Error('WAF blocked'), { status: 403, code: 'FORBIDDEN' });
    });

    // Per-connectionId restore restores ONLY Alice; Bob remains 'restoring'
    await f.accounts.restore(cAlice.connectionId);
    assert.equal(f.accounts.view(cAlice).authState, 'authenticated');
    assert.equal(f.accounts.view(cBob).authState, 'restoring');
    await f.accounts.restore(cBob.connectionId);
    assert.equal(f.accounts.view(cBob).authState, 'authenticated');

    // Generic HTTP 403 during refresh passes scoped meta (connectionId, userId) and MUST NOT detach Alice
    const sessAlice = f.accounts.requireSession(cAlice.connectionId);
    f.multiOriginStore.updateTokens(cAlice.connectionId, {
      accessToken: 'at-alice-exp',
      refreshToken: 'rt-alice',
      expiresAtMs: Date.now() - 1000,
    });
    await assert.rejects(() => f.accounts.requestContext(sessAlice), { code: 'FORBIDDEN' });
    assert.equal(refreshMetas.at(-1)?.connectionId, cAlice.connectionId);
    assert.equal(refreshMetas.at(-1)?.userId, 'u-alice');
    assert.equal(f.accounts.view(cAlice).authState, 'authenticated');
    assert.equal(f.accounts.view(cAlice).connectionState, 'Degraded');
    assert.ok(f.accounts.requireSession(cAlice.connectionId), 'HTTP 403 must never detach active session');

    // notifyPowerRecovery() probes passively without ever waking sleeping sandboxes
    f.accounts.reportReadinessState(cBob.connectionId, 'Sleeping', 'idle');
    t.mock.method(pPrimary, 'refresh', async (_rt, meta) => {
      refreshMetas.push(meta);
      return {
        accessToken: 'at-alice-renewed',
        refreshToken: 'rt-alice-2',
        expiresAtMs: Date.now() + 300_000,
        user: { id: 'u-alice' },
      };
    });
    await f.accounts.notifyPowerRecovery();
    assert.equal(wakeCalls, 0, 'notifyPowerRecovery must never wake sleeping sandboxes');
    assert.equal(f.accounts.view(cBob).runtimeState, 'sleeping');
    assert.equal(f.accounts.view(cAlice).authState, 'authenticated');

    // Verify server-confirmed DEVICE_REVOKED on Alice via pinnedFetch/refresh scopes strictly to Alice, never Bob!
    const fakeServer = http.createServer((_req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'DEVICE_REVOKED', message: 'revoked' } }));
    });
    await new Promise((r) => fakeServer.listen(0, '127.0.0.1', r));
    const revPort = /** @type {import('node:net').AddressInfo} */ (fakeServer.address()).port;
    const revOrigin = `http://127.0.0.1:${revPort}`;
    const sibDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-sib-'));
    const fSib = createCloudV2Foundation({
      userDataDir: sibDir,
      dshHome: tmpDir,
      primaryOrigin: revOrigin,
      safeStorage,
    });
    t.after(() => {
      fSib.dispose();
      fakeServer.close();
      fs.rmSync(sibDir, { recursive: true, force: true });
    });
    const sibA = fSib.multiOriginStore.upsertConnection({
      kind: TARGET_KINDS.PRIMARY_CLOUD, origin: revOrigin, allowLoopbackDev: true,
      userId: 'sib-a', tenantId: 'ten-sa', spaceId: 'spc-sa',
      displayName: 'Sib A', tokens: { accessToken: 'at-sa', refreshToken: 'rt-sa', expiresAtMs: Date.now() + 60_000 },
    });
    const sibB = fSib.multiOriginStore.upsertConnection({
      kind: TARGET_KINDS.PRIMARY_CLOUD, origin: revOrigin, allowLoopbackDev: true,
      userId: 'sib-b', tenantId: 'ten-sb', spaceId: 'spc-sb',
      displayName: 'Sib B', tokens: { accessToken: 'at-sb', refreshToken: 'rt-sb', expiresAtMs: Date.now() + 60_000 },
    });
    const pSib = fSib.providerRegistry.get('wisle-cloud');
    await assert.rejects(
      () => pSib.refresh('rt-sa', { connectionId: sibA.connectionId, userId: 'sib-a', tenantId: 'ten-sa', spaceId: 'spc-sa' }),
      { code: 'DEVICE_REVOKED' },
    );
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(fSib.multiOriginStore.getConnection(sibA.connectionId), null, 'revoked sibling A must be removed');
    assert.ok(fSib.multiOriginStore.getConnection(sibB.connectionId), 'sibling B on same origin must stay intact');
  });

  it('Phase 1 review fixes: 401+AUTH_REQUIRED refresh recovery, probeAndRecover error marking + retry timer, unlock-screen quietness, and SPACE_ACCESS_DENIED gates', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-p1rev-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const safeStorage = createMockSafeStorage();
    const f = createCloudV2Foundation({
      userDataDir: tmpDir,
      dshHome: tmpDir,
      safeStorage,
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    t.after(() => f.dispose());

    const pPrimary = f.providerRegistry.get('wisle-cloud');
    const c1 = f.multiOriginStore.upsertConnection({
      kind: TARGET_KINDS.PRIMARY_CLOUD,
      origin: f.primaryOrigin,
      userId: 'u-rev',
      tenantId: 'ten-r',
      spaceId: 'spc-r',
      displayName: 'Rev',
      tokens: { accessToken: 'at-old', refreshToken: 'rt-1', expiresAtMs: Date.now() + 120_000 },
    });

    // 1. Server HTTP 401 with code AUTH_REQUIRED triggers single-flight refresh + retry and succeeds
    let authRefreshes = 0;
    let authChecks = 0;
    t.mock.method(pPrimary, 'refresh', async () => {
      authRefreshes += 1;
      return {
        accessToken: 'at-renewed',
        refreshToken: 'rt-2',
        expiresAtMs: Date.now() + 300_000,
        user: { id: 'u-rev' },
      };
    });
    t.mock.method(pPrimary, 'getAuthStatus', async (ctx) => {
      authChecks += 1;
      if (ctx.accessToken === 'at-old') {
        throw Object.assign(new Error('Auth required'), { status: 401, code: 'AUTH_REQUIRED' });
      }
      return { userId: 'u-rev' };
    });
    let denySpace = true;
    t.mock.method(pPrimary, 'listSpaces', async () => ({
      spaces: denySpace ? [] : [{ id: 'spc-r', tenantId: 'ten-r' }],
    }));
    t.mock.method(pPrimary, 'listDevices', async () => []);
    t.mock.method(pPrimary, 'negotiateCapabilities', async () => ({ capabilities: { protocolVersion: 1 } }));
    t.mock.method(pPrimary, 'issueDataPlaneToken', async (ctx, id, { audience, endpoint }) => ({
      aud: audience, scope: endpoint, spaceId: id, tenantId: ctx.tenantId,
      token: 'dp-rev', expiresAtMs: Date.now() + 60_000,
    }));

    // 2. verifyAccount succeeds, selectMemberSpace throws SPACE_ACCESS_DENIED -> verified, generationId 0, linkState 'reconnecting', canControl false, available false
    await f.accounts.restore(c1.connectionId);
    assert.equal(authRefreshes, 1, 'HTTP 401 + AUTH_REQUIRED must perform reactive refresh');
    assert.equal(authChecks, 2);
    const deniedView = f.accounts.view(c1);
    assert.equal(deniedView.authState, 'authenticated');
    assert.equal(deniedView.connectionState, 'Degraded');
    assert.equal(deniedView.linkState, 'reconnecting');
    assert.equal(deniedView.generationId, 0);
    assert.equal(deniedView.available, false);
    assert.deepEqual(deniedView.accessGates, { known: true, canControl: false, canDispatch: false });
    assert.equal(deniedView.disabledReason, 'SPACE_ACCESS_DENIED');

    // Now allow space and restore cleanly
    denySpace = false;
    await f.accounts.restore(c1.connectionId, true);
    assert.equal(f.accounts.view(c1).available, true);
    const sess = f.accounts.requireSession(c1.connectionId);

    // 3. unlock-screen does NOT clear grants or reset streams for healthy sessions with fresh tokens
    const client = f.envRegistry.get(sess.target.targetKey);
    let streamResets = 0;
    const origReset = client.rpc.resetStreams.bind(client.rpc);
    t.mock.method(client.rpc, 'resetStreams', () => {
      streamResets += 1;
      origReset();
    });
    const grantsBefore = sess.grants.size;
    assert.ok(grantsBefore >= 1);
    await f.accounts.notifyPowerRecovery('unlock-screen');
    assert.equal(streamResets, 0, 'unlock-screen must NOT reset healthy streams');
    assert.equal(sess.grants.size, grantsBefore, 'unlock-screen must NOT clear healthy grants');
    await f.accounts.notifyPowerRecovery('resume');
    assert.equal(streamResets, 1, 'resume must recycle streams');
    assert.equal(sess.grants.size, 0, 'resume must clear cached grants');

    // 4. probeAndRecoverActiveSession failing transiently schedules FSM reconnect timer (never strands in Reconnecting)
    f.accounts.reportReadinessState(c1.connectionId, 'Degraded', 'net_blip');
    t.mock.method(pPrimary, 'getAuthStatus', async () => {
      throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
    });
    await f.accounts.reconnectAll();
    assert.equal(f.accounts.view(c1).connectionState, 'Reconnecting');
    // Confirm a real reconnect retry fires automatically (timer is scheduled, not stranded!)
    let retried = false;
    t.mock.method(pPrimary, 'getAuthStatus', async () => {
      retried = true;
      return { userId: 'u-rev' };
    });
    const startWait = Date.now();
    while (!retried && Date.now() - startWait < 1200) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(retried, true, 'probeAndRecoverActiveSession must schedule reconnect retry timer');

    // 5. probeAndRecoverActiveSession receiving terminal 401 from getAuthStatus (without refresh token) marks auth_expired and detaches
    f.multiOriginStore.updateTokens(c1.connectionId, {
      accessToken: 'at-noref',
      refreshToken: null,
      expiresAtMs: Date.now() + 300_000,
    });
    f.accounts.reportReadinessState(c1.connectionId, 'Degraded', 'check_auth');
    t.mock.method(pPrimary, 'getAuthStatus', async () => {
      throw Object.assign(new Error('Unauthorized'), { status: 401, code: 'AUTH_REQUIRED' });
    });
    await f.accounts.reconnectAll();
    assert.equal(f.accounts.view(c1).authState, 'auth_expired');
    assert.equal(f.accounts.view(c1).connectionState, 'Disconnected');
    assert.throws(() => f.accounts.requireSession(c1.connectionId), { code: 'AUTH_REQUIRED' });
  });
});

describe('auth/browser-oauth', () => {
  const { createBrowserOAuthManager } = require('./browser-oauth');

  it('completes loopback OAuth PKCE callback, sends CSP-locked static HTML, focuses window, and cleans up', async (t) => {
    let openedUrl = '';
    let focused = 0;
    let exchanged = null;
    let completed = null;
    const provider = {
      getServerInfo: async () => ({ authMethods: ['password', 'pkce'], oauth: { enabled: true } }),
      exchangeAuthorizationCode: async (params) => {
        exchanged = params;
        return {
          accessToken: 'at-oauth',
          refreshToken: 'rt-oauth',
          expiresAtMs: Date.now() + 3600_000,
          user: { id: 'u-oauth' },
          defaultSpace: { id: 'sp-oauth' },
        };
      },
    };
    const mgr = createBrowserOAuthManager({
      openExternal: async (url) => { openedUrl = url; return true; },
      onFocusMainWindow: () => { focused += 1; },
    });
    t.after(() => mgr.dispose());

    const started = await mgr.start({
      kind: 'primary-cloud',
      origin: 'https://wisle.net',
      provider,
      completeLogin: async (issued) => { completed = issued; },
    });
    assert.equal(started.ok, true);
    assert.equal(started.pending, true);
    assert.equal('authorizeUrl' in started, false);
    assert.equal(mgr.getSnapshot().pendingOAuth?.flowId, started.flowId);
    assert.equal('state' in mgr.getSnapshot().pendingOAuth, false);
    assert.equal('codeVerifier' in mgr.getSnapshot().pendingOAuth, false);

    const authUrl = new URL(openedUrl);
    const state = authUrl.searchParams.get('state');
    const redirectUri = authUrl.searchParams.get('redirect_uri');
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(redirectUri?.startsWith('http://127.0.0.1:'));

    const res = await fetch(`${redirectUri}?code=code-123&state=${encodeURIComponent(state)}&xss=<script>1</script>`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; style-src 'unsafe-inline'");
    assert.equal(res.headers.get('cache-control'), 'no-store, max-age=0');
    const html = await res.text();
    assert.equal(html.includes('<script>'), false);

    const deadline = Date.now() + 1000;
    while (mgr.getSnapshot().pendingOAuth && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(mgr.getSnapshot().pendingOAuth, null);
    assert.equal(mgr.getSnapshot().oauthError, null);
    assert.equal(exchanged?.code, 'code-123');
    assert.equal(completed?.user?.id, 'u-oauth');
    assert.equal(focused, 1);
  });

  it('stops offering browser authorization once the callback has been consumed', async (t) => {
    let openedUrl;
    const exchange = Promise.withResolvers();
    const commit = Promise.withResolvers();
    const mgr = createBrowserOAuthManager({
      enableLoopback: false,
      openExternal: async (url) => { openedUrl = url; return true; },
    });
    t.after(() => mgr.dispose());
    const phases = [];
    mgr.subscribe(() => phases.push(mgr.getSnapshot().pendingOAuth?.phase));
    const { flowId } = await mgr.start({
      kind: 'primary-cloud', origin: 'https://wisle.net',
      provider: {
        getServerInfo: async () => ({ authMethods: ['pkce'], oauth: { enabled: true } }),
        exchangeAuthorizationCode: () => exchange.promise,
      },
      completeLogin: () => commit.promise,
    });
    const state = new URL(openedUrl).searchParams.get('state');
    assert.equal(mgr.consumeDeepLink(`wisle://auth/callback?code=test&state=${state}`), true);
    await assert.rejects(mgr.reopen(flowId), { code: 'OAUTH_NO_PENDING_FLOW' });
    exchange.resolve({});
    await new Promise(setImmediate);
    commit.resolve();
    await new Promise(setImmediate);
    assert.deepEqual(phases.slice(-4), ['waiting', 'exchanging', 'committing', undefined]);
  });

  it('handles wisle://auth/callback deep-link, rejects replay, wrong state, and bare JWTs', async (t) => {
    let openedUrl = '';
    let completed = null;
    const mgr = createBrowserOAuthManager({
      enableLoopback: false,
      openExternal: async (url) => { openedUrl = url; return true; },
    });
    t.after(() => mgr.dispose());

    await mgr.start({
      kind: 'primary-cloud',
      origin: 'https://wisle.net',
      provider: {
        getServerInfo: async () => { throw Object.assign(new Error('not found'), { status: 404 }); },
        exchangeAuthorizationCode: async () => ({
          accessToken: 'at-dl', refreshToken: 'rt-dl', expiresAtMs: Date.now() + 3600_000,
          user: { id: 'u-dl' }, defaultSpace: { id: 'sp-dl' },
        }),
      },
      completeLogin: async (issued) => { completed = issued; },
    });
    const state = new URL(openedUrl).searchParams.get('state');
    assert.throws(() => mgr.consumeDeepLink(`wisle://auth/callback?code=c&state=${state}&access_token=bad`), { code: 'JWT_IN_QUERY_FORBIDDEN' });
    assert.throws(() => mgr.consumeDeepLink('wisle://auth/callback?code=c&state=wrong-state'), { code: 'OAUTH_STATE_INVALID' });
    assert.equal(mgr.consumeDeepLink(`wisle://auth/callback?code=dl-code&state=${encodeURIComponent(state)}`), true);
    assert.throws(() => mgr.consumeDeepLink(`wisle://auth/callback?code=dl-code&state=${encodeURIComponent(state)}`), { code: 'OAUTH_STATE_REPLAYED' });

    const deadline = Date.now() + 1000;
    while (mgr.getSnapshot().pendingOAuth && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(completed?.user?.id, 'u-dl');
  });

  it('rejects OAUTH_UNSUPPORTED, cross-origin authorizationEndpoint, and supports reopen/cancel', async (t) => {
    const opened = [];
    const mgr = createBrowserOAuthManager({
      enableLoopback: false,
      openExternal: async (url) => { opened.push(url); return true; },
    });
    t.after(() => mgr.dispose());

    await assert.rejects(() => mgr.start({
      kind: 'other-cloud',
      origin: 'https://team.example.com',
      provider: { getServerInfo: async () => ({ authMethods: ['password'], oauth: { enabled: false } }) },
      completeLogin: async () => {},
    }), { code: 'OAUTH_UNSUPPORTED' });

    await assert.rejects(() => mgr.start({
      kind: 'other-cloud',
      origin: 'https://team.example.com',
      provider: {
        getServerInfo: async () => ({ authMethods: ['pkce'], oauth: { enabled: true, authorizationEndpoint: 'https://evil.example.net/auth' } }),
      },
      completeLogin: async () => {},
    }), { code: 'OAUTH_ORIGIN_MISMATCH' });

    const started = await mgr.start({
      kind: 'primary-cloud',
      origin: 'https://wisle.net',
      provider: { getServerInfo: async () => ({ authMethods: ['pkce'], oauth: { enabled: true } }) },
      completeLogin: async () => {},
    });
    assert.equal(opened.length, 1);
    const reopened = await mgr.reopen(started.flowId);
    assert.equal(reopened.ok, true);
    assert.equal(opened.length, 2);
    const cancelled = await mgr.cancel(started.flowId);
    assert.equal(cancelled.ok, true);
    assert.equal(mgr.getSnapshot().pendingOAuth, null);
    await assert.rejects(() => mgr.reopen(started.flowId), { code: 'OAUTH_NO_PENDING_FLOW' });
  });

  it('NIT #5: concurrent start() calls supersede older in-flight start without overwriting activeFlow or leaking loopback listeners', async (t) => {
    const opened = [];
    const mgr = createBrowserOAuthManager({
      enableLoopback: true,
      openExternal: async (url) => { opened.push(url); return true; },
    });
    t.after(() => mgr.dispose());

    const slowProbe = Promise.withResolvers();
    const firstPromise = mgr.start({
      kind: 'primary-cloud',
      origin: 'https://slow.example.com',
      provider: { getServerInfo: async () => slowProbe.promise },
      completeLogin: async () => {},
    });

    // Second start() wins immediately while first start() is still awaiting getServerInfo
    const secondRes = await mgr.start({
      kind: 'primary-cloud',
      origin: 'https://fast.example.com',
      provider: { getServerInfo: async () => ({ authMethods: ['pkce'], oauth: { enabled: true } }) },
      completeLogin: async () => {},
    });
    assert.equal(secondRes.ok, true);
    assert.equal(mgr.getSnapshot().pendingOAuth?.flowId, secondRes.flowId);

    // Now unblock the older first start() -> must reject with OAUTH_CANCELLED and NOT overwrite second flow!
    slowProbe.resolve({ authMethods: ['pkce'], oauth: { enabled: true } });
    await assert.rejects(() => firstPromise, { code: 'OAUTH_CANCELLED' });
    assert.equal(mgr.getSnapshot().pendingOAuth?.flowId, secondRes.flowId);
    assert.equal(mgr.getSnapshot().pendingOAuth?.origin, 'https://fast.example.com');
    assert.equal(opened.length, 1, 'superseded start() must never open browser');
  });
});
