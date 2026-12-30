'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { TARGET_KINDS } = require('../../../shared/env-contract/target-ref');
const { verifyDpopProof, exportEd25519PublicJwk, computeJwkThumbprint } = require('../auth/oauth-pkce');
const { createProviderRegistry } = require('./cloud-provider');
const { createWisleCloudProvider } = require('./wisle-cloud-provider');
const { createCloudV2Foundation } = require('../index');

/**
 * Helper to read JSON body in local test HTTP server.
 * @param {http.IncomingMessage} req
 */
async function readJsonBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

describe('provider/wisle-cloud-provider & registry', () => {
  it('reads back a lost wake without repeating the write or accepting the wrong space', async t => {
    const calls = [];
    let mode = 'running';
    const server = http.createServer((req, res) => {
      const wake = req.url.endsWith('/wake');
      calls.push([req.method, req.url.split('/').at(-1)]);
      if (wake && mode === 'reject') {
        res.writeHead(409);
        return res.end(JSON.stringify({ ok: false, error: { code: 'ECONNRESET', message: 'Launch denied' } }));
      }
      if (wake) return req.socket.destroy();
      res.end(JSON.stringify({ ok: true, data: {
        spaceId: mode === 'mismatch' ? 'another' : 'space', state: mode === 'offline' ? 'stopped' : 'running',
      } }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const provider = createWisleCloudProvider({
      origin: `http://127.0.0.1:${server.address().port}`, ssrfPolicy: { allowLoopbackDev: true },
    });
    const wake = () => provider.ensureRuntimeAwake({ accessToken: 'test', spaceId: 'space' }, 'space');
    assert.equal((await wake()).state, 'running');
    assert.deepEqual(calls.splice(0), [['POST', 'wake'], ['GET', 'status']]);
    mode = 'offline';
    await assert.rejects(wake, { code: 'ECONNRESET' });
    assert.deepEqual(calls.splice(0), [['POST', 'wake'], ['GET', 'status']]);
    mode = 'mismatch';
    await assert.rejects(wake, { code: 'PROVIDER_SCHEMA_INVALID' });
    assert.deepEqual(calls.splice(0), [['POST', 'wake'], ['GET', 'status']]);
    mode = 'reject';
    await assert.rejects(wake, { code: 'ECONNRESET', status: 409 });
    assert.deepEqual(calls, [['POST', 'wake']]);
  });

  it('negotiates v2 capabilities, falls back to v1, validates headers & schemas, and exercises probe/tokens/credits/cold-export', async () => {
    let serverMode = 'v2';
    /** @type {Array<{ url: string, tenantHeader: string | undefined, spaceHeader: string | undefined }>} */
    const recordedHeaders = [];

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      recordedHeaders.push({
        url: url.pathname,
        tenantHeader: /** @type {string | undefined} */ (req.headers['x-wisle-tenant-id']),
        spaceHeader: /** @type {string | undefined} */ (req.headers['x-wisle-space-id']),
      });

      const send = (/** @type {number} */ status, /** @type {unknown} */ body) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };

      if (url.pathname === '/api/v1/capabilities') {
        if (serverMode === 'v1') return send(404, { error: 'NOT_FOUND' });
        if (serverMode === 'explicit-read') {
          return send(200, { protocolVersion: '2.0', sessionReadMode: 'readOpen', features: { stagedRead: true } });
        }
        if (serverMode === 'malformed') return send(200, { apiVersion: 'v99', capabilities: 'bad' });
        if (serverMode === 'bad-proto') return send(200, { protocolVersion: 'garbage', capabilities: { stagedRead: true } });
        return send(200, {
          apiVersion: 'v2',
          protocolVersion: 2,
          tenantId: 'tenant-123',
          capabilities: {
            sessionReadMode: 'readOpen',
            stagedRead: true,
            bots: true,
            worktrees: true,
            streamingTransfer: true,
            creditsLedger: true,
            coldExport: true,
            handoffCert: true,
          },
        });
      }

      if (url.pathname === '/api/v1/auth/me') {
        if (serverMode === 'revoked') return send(401, { code: 'DEVICE_REVOKED', message: 'Revoked' });
        return send(200, { userId: 'u-1', displayName: 'Alice', tenantId: 'tenant-123', authEpoch: 2 });
      }
      if (url.pathname === '/api/v1/spaces') {
        return send(200, { spaces: [{ id: 'sp-1', name: 'Main Space', status: 'active' }] });
      }
      if (url.pathname === '/api/v1/spaces/sp-1/runtime/status') {
        return send(200, { spaceId: 'sp-1', state: 'running', protocolVersion: 2 });
      }
      if (url.pathname === '/api/v1/spaces/sp-1/runtime/wake') {
        return send(200, { spaceId: 'sp-1', state: 'running', protocolVersion: 2 });
      }
      if (url.pathname === '/api/v1/spaces/sp-1/runtime/probe') {
        return send(200, {
          state: 'ready',
          compatible: true,
          protocolVersion: '2.0',
          sessionReadMode: 'readOpen',
          modelCatalogReady: true,
          defaultModelId: 'deepseek-chat',
        });
      }
      if (url.pathname === '/api/v1/spaces/sp-1/switches/op-1/prepare') {
        const body = await readJsonBody(req);
        return send(200, { opId: body.opId || 'op-1', status: 'PREPARED', serverEpoch: 4 });
      }
      if (url.pathname === '/api/v1/spaces/sp-1/switches/op-1/commit') {
        return send(200, {
          opId: 'op-1',
          status: 'COMMITTED',
          serverEpoch: 5,
          activation: { status: 'activated', botStateStatus: 'activated' },
        });
      }
      if (url.pathname === '/api/v1/spaces/sp-1/switches/op-1') {
        return send(200, { opId: 'op-1', status: 'COMMITTED', serverEpoch: 5 });
      }
      if (url.pathname === '/api/v1/spaces/sp-1/data-plane-token') {
        return send(200, {
          token: 'dp-scoped-token',
          tokenType: 'Bearer',
          aud: 'sandbox:sp-1',
          scope: 'session:read session:write',
          expiresAtMs: Date.now() + 300_000,
        });
      }
      if (url.pathname === '/api/v1/credits/balance') {
        if (serverMode === 'v1') return send(404, { error: 'NOT_FOUND' });
        return send(200, {
          currency: 'milliCredits',
          cycleId: '2026-12',
          cycleGrantRemaining: 500_000,
          prepaidRemaining: 100_000,
          heldMilliCredits: 10_000,
          totalAvailable: 590_000,
          overrunReceivable: 0,
          frozen: false,
        });
      }
      if (url.pathname === '/api/v1/billing/subscription') {
        return send(200, { plan: 'pro', status: 'active', remainingCredits: 42_000 });
      }
      if (url.pathname === '/api/v1/credits/ledger') {
        return send(200, {
          entries: [{ id: 'le-1', account: 'cycle_grant:t1:2026-12', amountSigned: -5000, opId: 'op-1', reason: 'compute', createdAtMs: 1750000000000 }],
          nextCursor: null,
        });
      }
      if (url.pathname === '/api/v1/credits/holds') {
        const body = await readJsonBody(req);
        if (body.purpose === 'insufficient') return send(402, { code: 'INSUFFICIENT_CREDITS', message: 'Out of credits' });
        if (body.purpose === 'conflict') return send(409, { code: 'HOLD_CONFLICT', message: 'Duplicate opId' });
        return send(200, { holdId: 'hold-1', opId: body.opId, status: 'HELD', amountMilliCredits: body.estimatedMilliCredits, version: 1 });
      }
      if (url.pathname === '/api/v1/credits/holds/hold-1/settle') {
        return send(200, { holdId: 'hold-1', opId: 'op-1', status: 'SETTLED', amountMilliCredits: 1000, settledMilliCredits: 800, version: 2 });
      }
      if (url.pathname === '/api/v1/credits/holds/hold-1/refund') {
        return send(200, { holdId: 'hold-1', opId: 'op-1', status: 'REFUNDED', amountMilliCredits: 1000, refundReceiptId: 'rr-999', version: 2 });
      }
      if (url.pathname === '/api/v1/credits/redeem') {
        return send(200, { redeemed: true, creditedMilliCredits: 50_000, receiptId: 'rcpt-1' });
      }
      if (url.pathname === '/api/v1/spaces/sp-1/cold-export' || url.pathname === '/api/v1/spaces/sp-1/sessions/sess-1/export-cold') {
        if (serverMode === 'v1') return send(404, { error: 'NOT_FOUND' });
        return send(200, {
          exportId: 'exp-1',
          snapshotDigest: 'f'.repeat(64),
          downloadUrl: 'https://cold.wisle.ai/exports/exp-1.tar.zst',
          sizeBytes: 123456,
          expiresAtMs: Date.now() + 600_000,
          fromColdStorage: true,
          wakeAvoided: true,
          billedMilliCredits: 0,
        });
      }
      return send(404, { error: 'NOT_FOUND' });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
    const origin = `http://127.0.0.1:${addr.port}`;

    let revokedFlag = false;
    const provider = createWisleCloudProvider({
      id: 'wisle-cloud-test',
      kind: TARGET_KINDS.PRIMARY_CLOUD,
      origin,
      ssrfPolicy: { allowLoopbackDev: true },
      onDeviceRevoked: () => { revokedFlag = true; },
    });
    const registry = createProviderRegistry();
    registry.register(provider);
    assert.equal(registry.has('wisle-cloud-test'), true);
    assert.equal(registry.get('wisle-cloud-test'), provider);

    const ctxV2 = { accessToken: 'tok-v2', tenantId: 'tenant-123', spaceId: 'sp-1' };
    try {
      // 1. v2 capability negotiation
      const capsV2 = await provider.negotiateCapabilities(ctxV2);
      assert.equal(capsV2.apiVersion, 'v2');
      assert.equal(capsV2.capabilities.stagedRead, true);
      assert.equal(capsV2.capabilities.sessionReadMode, 'readOpen');
      serverMode = 'explicit-read';
      assert.equal((await provider.negotiateCapabilities(ctxV2)).capabilities.sessionReadMode, 'readOpen');
      serverMode = 'v2';
      assert.equal(capsV2.capabilities.coldExport, true);
      assert.equal(recordedHeaders[0].tenantHeader, 'tenant-123');
      assert.equal(recordedHeaders[0].spaceHeader, 'sp-1');

      // 2. Auth, spaces, runtime, probe, switches, scoped data-plane token
      const auth = await provider.getAuthStatus(ctxV2);
      assert.equal(auth.userId, 'u-1');
      const spaces = await provider.listSpaces(ctxV2);
      assert.equal(spaces.spaces.length, 1);
      const rt = await provider.ensureRuntimeAwake(ctxV2, 'sp-1');
      assert.equal(rt.state, 'running');
      const probe = await provider.probeSpace(ctxV2, 'sp-1');
      assert.equal(probe.state, 'ready');
      assert.equal(probe.defaultModelId, 'deepseek-chat');

      const prep = await provider.prepareSwitch(ctxV2, { opId: 'op-1', spaceId: 'sp-1' });
      assert.equal(prep.status, 'PREPARED');
      const comm = await provider.commitSwitch(ctxV2, 'op-1', {});
      assert.equal(comm.activation?.botStateStatus, 'activated');
      const st = await provider.getSwitchStatus(ctxV2, 'op-1');
      assert.equal(st.status, 'COMMITTED');

      const dpTok = await provider.issueDataPlaneToken(ctxV2, 'sp-1', { scope: 'session:read' });
      assert.equal(dpTok.aud, 'sandbox:sp-1');

      // 3. Credits: balance, ledger, hold/settle/refund/402/409, redeem
      const bal = await provider.getCreditsBalance(ctxV2);
      assert.equal(bal.totalAvailable, 590_000);
      const ledger = await provider.getCreditsLedger(ctxV2, { limit: 10 });
      assert.equal(ledger.entries.length, 1);

      const hold = await provider.createCreditHold(ctxV2, { opId: 'op-1', estimatedMilliCredits: 1000, purpose: 'compute' });
      assert.equal(hold.status, 'HELD');
      const settled = await provider.settleCreditHold(ctxV2, 'hold-1', { actualMilliCredits: 800, idempotencyKey: 'ik-1' });
      assert.equal(settled.status, 'SETTLED');
      const refunded = await provider.refundCreditHold(ctxV2, 'hold-1', { reason: 'pre-commit-abort', idempotencyKey: 'ik-2' });
      assert.equal(refunded.refundReceiptId, 'rr-999');

      await assert.rejects(
        () => provider.createCreditHold(ctxV2, { opId: 'op-2', estimatedMilliCredits: 999999, purpose: 'insufficient' }),
        { code: 'INSUFFICIENT_CREDITS' },
      );
      await assert.rejects(
        () => provider.createCreditHold(ctxV2, { opId: 'op-1', estimatedMilliCredits: 1000, purpose: 'conflict' }),
        { code: 'CREDIT_HOLD_CONFLICT' },
      );

      const redeemed = await provider.redeemCreditCode(ctxV2, 'GIFT-2026');
      assert.equal(redeemed.creditedMilliCredits, 50_000);

      // 4. Cold export (v2 session-scoped + space-scoped)
      const cold = await provider.requestColdExport(ctxV2, 'sp-1', { format: 'tar.zst', sessionId: 'sess-1' });
      assert.equal(cold.fromColdStorage, true);
      assert.equal(cold.wakeAvoided, true);

      // 5. v1 fallback mode (tenantId: null -> NO X-Wisle-Tenant-Id header!)
      serverMode = 'v1';
      recordedHeaders.length = 0;
      const ctxV1 = { accessToken: 'tok-v1', tenantId: null, spaceId: 'sp-1' };
      const capsV1 = await provider.negotiateCapabilities(ctxV1);
      assert.equal(capsV1.apiVersion, 'v1');
      assert.equal(capsV1.capabilities.stagedRead, false);
      assert.equal(capsV1.capabilities.sessionReadMode, 'legacyFollow');
      assert.equal(recordedHeaders[0].tenantHeader, undefined);

      const balV1 = await provider.getCreditsBalance(ctxV1);
      assert.equal(balV1.readOnlyFallback, true);
      assert.equal(balV1.totalAvailable, 42_000);

      await assert.rejects(
        () => provider.requestColdExport(ctxV1, 'sp-1'),
        { code: 'COLD_EXPORT_UNSUPPORTED' },
      );

      // 6. Malformed payload & invalid protocolVersion string fail closed with PROVIDER_SCHEMA_INVALID
      serverMode = 'malformed';
      await assert.rejects(
        () => provider.negotiateCapabilities(ctxV2),
        { code: 'PROVIDER_SCHEMA_INVALID' },
      );
      serverMode = 'bad-proto';
      await assert.rejects(
        () => provider.negotiateCapabilities(ctxV2),
        { code: 'PROVIDER_SCHEMA_INVALID' },
      );

      // 7. DEVICE_REVOKED triggers callback
      serverMode = 'revoked';
      await assert.rejects(
        () => provider.getAuthStatus(ctxV2),
        { code: 'DEVICE_REVOKED' },
      );
      assert.equal(revokedFlag, true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('runs concurrent Primary Cloud + Other Cloud providers with isolated DPoP & scoped revocation', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-dual-origin-'));
    const primaryKeys = crypto.generateKeyPairSync('ed25519');
    const otherKeys = crypto.generateKeyPairSync('ed25519');
    const primaryJkt = computeJwkThumbprint(exportEd25519PublicJwk(primaryKeys.publicKey));
    const otherJkt = computeJwkThumbprint(exportEd25519PublicJwk(otherKeys.publicKey));

    /** @type {Array<{ auth: string, dpop: string, tenant: string | undefined, url: string }>} */
    const primaryHits = [];
    /** @type {Array<{ auth: string, dpop: string, tenant: string | undefined, url: string }>} */
    const otherHits = [];

    const primaryServer = http.createServer((req, res) => {
      primaryHits.push({
        auth: String(req.headers.authorization || ''),
        dpop: String(req.headers.dpop || ''),
        tenant: /** @type {string | undefined} */ (req.headers['x-wisle-tenant-id']),
        url: req.url || '/',
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ userId: 'alice-primary', tenantId: 't-primary' }));
    });
    const otherServer = http.createServer((req, res) => {
      otherHits.push({
        auth: String(req.headers.authorization || ''),
        dpop: String(req.headers.dpop || ''),
        tenant: /** @type {string | undefined} */ (req.headers['x-wisle-tenant-id']),
        url: req.url || '/',
      });
      if (req.url === '/api/v1/auth/me' && req.headers.authorization === 'Bearer revoked-user-tok') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'DEVICE_REVOKED', message: 'Revoked user B' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ userId: 'alice-other', tenantId: null }));
    });

    await new Promise((resolve) => primaryServer.listen(0, '127.0.0.1', resolve));
    await new Promise((resolve) => otherServer.listen(0, '127.0.0.1', resolve));
    const primaryOrigin = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (primaryServer.address()).port}`;
    const otherOrigin = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (otherServer.address()).port}`;

    try {
      const p1 = createWisleCloudProvider({
        id: 'primary-test',
        kind: TARGET_KINDS.PRIMARY_CLOUD,
        origin: primaryOrigin,
        ssrfPolicy: { allowLoopbackDev: true },
        getDpopKeyPair: () => primaryKeys,
      });
      const p2 = createWisleCloudProvider({
        id: 'other-test',
        kind: TARGET_KINDS.OTHER_CLOUD,
        origin: otherOrigin,
        ssrfPolicy: { allowLoopbackDev: true },
        getDpopKeyPair: () => otherKeys,
      });

      const [r1, r2] = await Promise.all([
        p1.getAuthStatus({ accessToken: 'tok-primary', tenantId: 't-primary' }),
        p2.getAuthStatus({ accessToken: 'tok-other', tenantId: null }),
      ]);
      assert.equal(r1.userId, 'alice-primary');
      assert.equal(r2.userId, 'alice-other');

      // Isolated Authorization, Tenant, and DPoP proofs bound to distinct device keys
      assert.equal(primaryHits[0].auth, 'DPoP tok-primary');
      assert.equal(primaryHits[0].tenant, 't-primary');
      verifyDpopProof(primaryHits[0].dpop, {
        htm: 'GET',
        htu: `${primaryOrigin}/api/v1/auth/me`,
        expectedJkt: primaryJkt,
        accessToken: 'tok-primary',
      });

      assert.equal(otherHits[0].auth, 'DPoP tok-other');
      assert.equal(otherHits[0].tenant, undefined);
      verifyDpopProof(otherHits[0].dpop, {
        htm: 'GET',
        htu: `${otherOrigin}/api/v1/auth/me`,
        expectedJkt: otherJkt,
        accessToken: 'tok-other',
      });

      // Scoped revocation in createCloudV2Foundation: revoking user B on shared origin preserves user A!
      const foundation = createCloudV2Foundation({ userDataDir: tmpDir, safeStorage: null });
      const otherRegistered = foundation.registerOtherCloudProvider({
        id: 'shared-other',
        origin: otherOrigin,
        allowLoopbackDev: true,
      });
      const connA = foundation.multiOriginStore.upsertConnection({
        kind: TARGET_KINDS.OTHER_CLOUD,
        origin: otherOrigin,
        userId: 'user-a',
        allowLoopbackDev: true,
        tokens: { accessToken: 'tok-user-a' },
      });
      const connB = foundation.multiOriginStore.upsertConnection({
        kind: TARGET_KINDS.OTHER_CLOUD,
        origin: otherOrigin,
        userId: 'user-b',
        allowLoopbackDev: true,
        tokens: { accessToken: 'revoked-user-tok' },
      });

      await assert.rejects(
        () => otherRegistered.getAuthStatus({
          accessToken: 'revoked-user-tok',
          connectionId: connB.connectionId,
          userId: 'user-b',
        }),
        { code: 'DEVICE_REVOKED' },
      );
      assert.equal(foundation.multiOriginStore.getConnection(connB.connectionId), null);
      assert.equal(foundation.multiOriginStore.getCredentials(connA.connectionId)?.accessToken, 'tok-user-a');
      foundation.dispose();
    } finally {
      await new Promise((resolve) => primaryServer.close(resolve));
      await new Promise((resolve) => otherServer.close(resolve));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('initializes inert createCloudV2Foundation cleanly and disposes without error', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-foundation-'));
    try {
      const foundation = createCloudV2Foundation({ userDataDir: tmpDir, safeStorage: null });
      assert.equal(foundation.providerRegistry.has('wisle-cloud'), true);
      assert.equal(foundation.vault.getStatus().mode, 'ram-only');
      const other = foundation.registerOtherCloudProvider({
        origin: 'https://selfhosted.example.org',
        allowPrivateNetwork: false,
      });
      assert.equal(foundation.providerRegistry.has(other.id), true);
      foundation.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('listDevices preserves optional machineId, cloudShareEnabled, cloudSharing, shareCapabilities, ed25519PublicKey, keyFingerprint, current, and isCurrent while stripping deviceSecret', async (t) => {
    const samplePubKey = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' }).toString();
    const server = http.createServer((req, res) => {
      if (req.url?.includes('/devices')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          items: [{
            id: 'd1',
            deviceId: 'dev-1',
            spaceId: 'sp-1',
            ownerUserId: 'u-1',
            name: 'MacBook',
            alias: 'Work',
            platform: 'darwin',
            online: true,
            state: 'active',
            lastSeenAtMs: 1750000000000,
            status: 'online',
            capabilities: ['share'],
            machineId: 'mch_abc123',
            cloudShareEnabled: true,
            cloudSharing: true,
            shareCapabilities: ['bots'],
            ed25519PublicKey: samplePubKey,
            keyFingerprint: 'f'.repeat(64),
            deviceSecret: 'dsec_SHOULD_STRIP',
            current: true,
            isCurrent: true,
          }],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const provider = createWisleCloudProvider({
      origin: `http://127.0.0.1:${server.address().port}`,
      ssrfPolicy: { allowLoopbackDev: true },
    });
    const devices = await provider.listDevices({ accessToken: 'tok', userId: 'u-1', spaceId: 'sp-1' });
    assert.equal(devices.length, 1);
    assert.equal(devices[0].machineId, 'mch_abc123');
    assert.equal(devices[0].cloudShareEnabled, true);
    assert.equal(devices[0].cloudSharing, true);
    assert.deepEqual(devices[0].shareCapabilities, ['bots']);
    assert.equal(devices[0].ed25519PublicKey, samplePubKey);
    assert.equal(devices[0].keyFingerprint, 'f'.repeat(64));
    assert.equal('deviceSecret' in devices[0], false);
    assert.equal(devices[0].current, true);
    assert.equal(devices[0].isCurrent, true);
  });

  it('negotiates crossCloudSwitches/peerDeviceSwitches/deviceTunnelRpc defaulting false, strips deviceSecret on registerDevice, and validates challenge & rpc responses', async (t) => {
    let omitNewFlags = false;
    let badRpcShape = false;
    let wrongChallengeDevice = false;

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const send = (status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (url.pathname === '/api/v1/capabilities') {
        return send(200, {
          ok: true,
          data: {
            apiVersion: 'v2',
            protocolVersion: 2,
            capabilities: omitNewFlags
              ? { executionSwitches: true }
              : { executionSwitches: true, crossCloudSwitches: true, peerDeviceSwitches: true, deviceTunnelRpc: true },
          },
        });
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/devices/register') {
        const body = await readJsonBody(req);
        return send(201, {
          ok: true,
          data: {
            id: body.deviceId,
            deviceId: body.deviceId,
            spaceId: body.spaceId,
            ownerUserId: 'u-1',
            name: body.name,
            alias: null,
            platform: body.platform,
            online: false,
            state: 'active',
            lastSeenAtMs: null,
            status: 'paired_offline',
            capabilities: body.capabilities || [],
            machineId: body.machineId || null,
            keyFingerprint: 'a'.repeat(64),
            deviceSecret: 'dsec_SUPER_SECRET_MUST_BE_STRIPPED',
          },
        });
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/devices/dev_abc/challenge') {
        return send(201, {
          ok: true,
          data: {
            challengeId: 'dch_1',
            deviceId: wrongChallengeDevice ? 'dev_other' : 'dev_abc',
            nonce: 'nonce_1',
            messageToSign: 'wisle-device-auth-v2:dev_abc:dch_1:nonce_1',
            expiresAtMs: Date.now() + 60_000,
            keyFingerprint: 'a'.repeat(64),
          },
        });
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/devices/dev_abc/rpc') {
        if (badRpcShape) return send(200, { ok: true, data: { unexpected: 123 } });
        return send(200, { ok: true, data: { result: { sessionId: 's-1' } } });
      }
      return send(404, { error: 'NOT_FOUND' });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));

    const provider = createWisleCloudProvider({
      origin: `http://127.0.0.1:${server.address().port}`,
      ssrfPolicy: { allowLoopbackDev: true },
    });
    const ctx = { accessToken: 'tok', userId: 'u-1', spaceId: 'sp-1', tenantId: 't-1' };

    const withFlags = await provider.negotiateCapabilities(ctx);
    assert.equal(withFlags.capabilities.crossCloudSwitches, true);
    assert.equal(withFlags.capabilities.peerDeviceSwitches, true);
    assert.equal(withFlags.capabilities.deviceTunnelRpc, true);

    omitNewFlags = true;
    const withoutFlags = await provider.negotiateCapabilities(ctx);
    assert.equal(withoutFlags.capabilities.crossCloudSwitches, false);
    assert.equal(withoutFlags.capabilities.peerDeviceSwitches, false);
    assert.equal(withoutFlags.capabilities.deviceTunnelRpc, false);

    const registered = await provider.registerDevice(ctx, {
      deviceId: 'dev_abc',
      name: 'Mac',
      platform: 'darwin',
      arch: 'arm64',
      clientVersion: '0.3.19',
      capabilities: ['session:create'],
      machineId: 'mch_' + 'b'.repeat(32),
    });
    assert.equal(registered.deviceId, 'dev_abc');
    assert.equal('deviceSecret' in registered, false);
    assert.equal(JSON.stringify(registered).includes('dsec_SUPER_SECRET_MUST_BE_STRIPPED'), false);

    const ch = await provider.createDeviceChallenge(ctx, 'dev_abc');
    assert.equal(ch.challengeId, 'dch_1');
    wrongChallengeDevice = true;
    await assert.rejects(() => provider.createDeviceChallenge(ctx, 'dev_abc'), { code: 'DEVICE_MISMATCH' });

    const rpc = await provider.dispatchDeviceRpc(ctx, 'dev_abc', { method: 'host.session.create', params: { title: 'x' } });
    assert.deepEqual(rpc, { result: { sessionId: 's-1' } });
    badRpcShape = true;
    await assert.rejects(() => provider.dispatchDeviceRpc(ctx, 'dev_abc', { method: 'host.session.create' }), { code: 'PROVIDER_SCHEMA_INVALID' });
  });

  it('probeSpace preserves runtimeState and cross-target capability flags without stripping them', async (t) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        data: {
          spaceId: 'sp-1',
          tenantId: 't-1',
          state: 'waiting',
          runtimeState: 'running',
          protocolVersion: '2.0',
          compatible: true,
          capabilities: {
            stagedRead: true,
            executionSwitches: true,
            crossCloudSwitches: true,
            peerDeviceSwitches: true,
            deviceTunnelRpc: true,
            creditHold: true,
            coldSnapshotExport: true,
          },
          modelCatalogReady: false,
          defaultModelId: null,
          modelIds: [],
          reasonCode: 'MODEL_CATALOG_NOT_READY',
        },
      }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));

    const provider = createWisleCloudProvider({
      origin: `http://127.0.0.1:${server.address().port}`,
      ssrfPolicy: { allowLoopbackDev: true },
    });
    const probe = await provider.probeSpace({ accessToken: 'tok', spaceId: 'sp-1', tenantId: 't-1' }, 'sp-1');
    assert.equal(probe.state, 'waiting');
    assert.equal(probe.runtimeState, 'running');
    assert.equal(probe.reasonCode, 'MODEL_CATALOG_NOT_READY');
    assert.equal(probe.capabilities.crossCloudSwitches, true);
    assert.equal(probe.capabilities.peerDeviceSwitches, true);
    assert.equal(probe.capabilities.deviceTunnelRpc, true);
    assert.equal(probe.capabilities.executionSwitches, true);
  });
});
