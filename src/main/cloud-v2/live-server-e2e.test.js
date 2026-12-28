'use strict';

/**
 * Provider and gateway contracts, billing, isolation and fault injection
 * against the compiled server. The adapter test uses a simulated renderer
 * and daemon. See desktop-switch-e2e.test.js for UI and data verification.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { WebSocket, WebSocketServer } = require('ws');
const esbuild = require('esbuild');

const { computeTargetKey, computeClientSessionKey, TARGET_KINDS, COMPUTE_BILLING, MODEL_BILLING } = require('../../shared/env-contract/target-ref');
const { createEnvironmentRegistry } = require('../../shared/env-client/environment-registry');
const { createWisleCloudProvider } = require('./provider/wisle-cloud-provider');
const { createEnvironmentGateway } = require('./gateway/environment-gateway');
const { createWalJournal, WAL_STATES } = require('./transfer/wal-journal');
const { createDaemonPlacementBridge } = require('./daemon-placement-bridge');
const { createTransferEngine } = require('./transfer/transfer-engine');
const { transferResult } = require('./transfer/transfer-view');

const {
  REPO_ROOT, WISLE_CLOUD_SERVER_PATH, LIVE_SERVER_AVAILABLE, startLiveWisleCloudProcess,
  rawApiJson, seedRedemptionCode,
} = require('../test-fixtures/cloud-live');

/**
 * Wait for a WebSocket close event with code + reason.
 * @param {WebSocket} ws
 */
function waitForWsClose(ws) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for WS close')), 5000);
    ws.once('close', (code, reasonBuf) => {
      clearTimeout(timer);
      resolve({ code, reason: reasonBuf.toString('utf8') });
    });
    ws.once('error', () => {
      // Let close event deliver the close code, or fall back if handshake rejected.
    });
  });
}

/**
 * Load the real Stage 5 `dsh-cloud-v2` renderer stack (`createCloudV2Store`,
 * `createSwitchTransactionController`, `useSwitchTransaction`) in a Node VM sandbox
 * bundled straight from `vendor/dsh-cloud-v2/src/client/index.jsx`.
 */
async function loadStage5RendererStack() {
  const built = await esbuild.build({
    absWorkingDir: REPO_ROOT,
    entryPoints: [path.join(REPO_ROOT, 'vendor', 'dsh-cloud-v2', 'src', 'client', 'index.jsx')],
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: ['chrome120', 'es2022'],
    jsx: 'automatic',
    external: ['react', 'react/jsx-runtime'],
    alias: { '@deepseek-ai/dsh-client-ui-primitives': path.resolve(REPO_ROOT, 'vendor/deepseek-harness/packages/client/ui-primitives/src/client/icons/index.tsx') },
    plugins: [
      {
        name: 'ignore-css',
        setup(b) {
          b.onLoad({ filter: /\.css$/ }, () => ({ contents: 'export default "";', loader: 'js' }));
        },
      },
    ],
    write: false,
  });

  const Fragment = Symbol('Fragment');
  const miniReact = {
    Fragment,
    createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
    useRef: (init) => ({ current: init }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useEffect: () => {},
    useLayoutEffect: () => {},
    useSyncExternalStore: (_sub, getSnap) => getSnap(),
  };

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    URL,
    URLSearchParams,
    AbortController,
    Response,
    Headers,
    fetch: globalThis.fetch,
    window: { innerWidth: 1280, innerHeight: 800, shell: {} },
  };
  sandbox.globalThis = sandbox;

  const mod = { exports: {} };
  vm.runInNewContext(`(function(require, module, exports) { ${built.outputFiles[0].text} })`, sandbox)(
    (id) => {
      if (id === 'react') return miniReact;
      if (id === 'react/jsx-runtime') return { Fragment, jsx: miniReact.createElement, jsxs: miniReact.createElement };
      throw new Error(`Unexpected require in Stage 5 VM: ${id}`);
    },
    mod,
    mod.exports,
  );

  // Also load useSwitchTransaction directly via esbuild from switch-transaction.js
  const txBuilt = await esbuild.build({
    absWorkingDir: REPO_ROOT,
    entryPoints: [path.join(REPO_ROOT, 'vendor', 'dsh-cloud-v2', 'src', 'client', 'switch-transaction.js')],
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: ['chrome120', 'es2022'],
    external: ['react'],
    write: false,
  });
  const txMod = { exports: {} };
  vm.runInNewContext(`(function(require, module, exports) { ${txBuilt.outputFiles[0].text} })`, sandbox)(
    (id) => {
      if (id === 'react') return miniReact;
      throw new Error(`Unexpected require in switch-transaction VM: ${id}`);
    },
    txMod,
    txMod.exports,
  );

  return {
    ...mod.exports,
    useSwitchTransaction: txMod.exports.useSwitchTransaction,
    sandbox,
  };
}

describe(
  'Stage 6 Live-Server E2E: Wisle Desktop Stage 1-5 <-> Real Compiled Wisle-Cloud v2 Server',
  { skip: LIVE_SERVER_AVAILABLE ? false : `Wisle-Cloud dist/server.js not found at ${WISLE_CLOUD_SERVER_PATH}` },
  () => {
    /** @type {Awaited<ReturnType<typeof startLiveWisleCloudProcess>>} */
    let liveServer;
    /** @type {ReturnType<typeof createWisleCloudProvider>} */
    let provider;

    /** @type {{ token: string, userId: string, tenantId: string, spaceId: string }} */
    let userA;
    /** @type {{ token: string, userId: string, tenantId: string, spaceId: string }} */
    let userB;
    /** @type {{ token: string, userId: string, tenantId: string, spaceId: string, sessionId: string }} */
    let userZero;

    before(async () => {
      liveServer = await startLiveWisleCloudProcess();
      provider = createWisleCloudProvider({
        id: 'wisle-cloud-live-e2e',
        kind: TARGET_KINDS.PRIMARY_CLOUD,
        origin: liveServer.baseUrl,
        ssrfPolicy: { allowLoopbackDev: true },
      });

      // Register & log in User A
      const regA = await rawApiJson(liveServer.baseUrl, '/api/v1/auth/register', {
        method: 'POST',
        body: { username: 'e2e_alice', email: 'e2e_alice@wisle.test', password: 'Password123!' },
      });
      assert.equal(regA.status, 201, `User A register failed: ${JSON.stringify(regA.json)}`);

      const loginA = await rawApiJson(liveServer.baseUrl, '/api/v1/auth/login', {
        method: 'POST',
        body: { usernameOrEmail: 'e2e_alice@wisle.test', password: 'Password123!' },
      });
      assert.equal(loginA.status, 200, `User A login failed: ${JSON.stringify(loginA.json)}`);
      userA = {
        token: loginA.json.data.accessToken,
        userId: loginA.json.data.user.id,
        tenantId: loginA.json.data.user.tenantId,
        spaceId: regA.json.data.defaultSpace.id,
      };

      // Register User B (separate tenant for multi-tenant isolation checks)
      const regB = await rawApiJson(liveServer.baseUrl, '/api/v1/auth/register', {
        method: 'POST',
        body: { username: 'e2e_bob', email: 'e2e_bob@wisle.test', password: 'Password123!' },
      });
      assert.equal(regB.status, 201);
      userB = {
        token: regB.json.data.accessToken,
        userId: regB.json.data.user.id,
        tenantId: regB.json.data.user.tenantId,
        spaceId: regB.json.data.defaultSpace.id,
      };
      assert.notEqual(userA.tenantId, userB.tenantId);

      // Register User Zero (permanently stays at 0 credits to verify lossless cold-snapshot escape hatch)
      const regZ = await rawApiJson(liveServer.baseUrl, '/api/v1/auth/register', {
        method: 'POST',
        body: { username: 'e2e_zero', email: 'e2e_zero@wisle.test', password: 'Password123!' },
      });
      assert.equal(regZ.status, 201);
      const zeroToken = regZ.json.data.accessToken;
      const zeroSpaceId = regZ.json.data.defaultSpace.id;

      const sesRes = await rawApiJson(liveServer.baseUrl, `/api/v1/spaces/${zeroSpaceId}/sessions`, {
        method: 'POST',
        token: zeroToken,
        body: { title: 'Zero-Credit Cold Escape Session' },
      });
      assert.equal(sesRes.status, 201, `Create session failed: ${JSON.stringify(sesRes.json)}`);

      userZero = {
        token: zeroToken,
        userId: regZ.json.data.user.id,
        tenantId: regZ.json.data.user.tenantId,
        spaceId: zeroSpaceId,
        sessionId: sesRes.json.data.sessionId,
      };
    });

    after(async () => {
      if (liveServer) await liveServer.stop();
    });

    it('1. Negotiates protocol 2.0 capabilities, auth/me, runtime/probe, and scoped data-plane-token against live Wisle-Cloud', async () => {
      const ctxA = { accessToken: userA.token, tenantId: userA.tenantId, spaceId: userA.spaceId };

      const caps = await provider.negotiateCapabilities(ctxA);
      assert.equal(caps.apiVersion, 'v2');
      assert.equal(caps.capabilities.protocolVersion, 2);
      const advertised = await rawApiJson(liveServer.baseUrl, '/api/v1/capabilities', { token: userA.token });
      assert.equal(advertised.status, 200);
      assert.equal(advertised.json.data.sessionReadMode, 'legacyFollow');
      assert.equal(caps.capabilities.sessionReadMode, advertised.json.data.sessionReadMode);
      assert.equal(caps.capabilities.executionSwitches, true);
      assert.equal(caps.capabilities.stagedRead, true);
      assert.equal(caps.capabilities.coldExport, true);
      assert.equal(caps.capabilities.creditsLedger, true);

      const authStatus = await provider.getAuthStatus(ctxA);
      assert.equal(authStatus.userId, userA.userId);
      assert.equal(authStatus.tenantId, userA.tenantId);

      const probe = await provider.probeSpace(ctxA, userA.spaceId);
      assert.equal(probe.compatible, true);
      assert.equal(probe.protocolVersion, 2);
      assert.equal(probe.sessionReadMode, 'legacyFollow');
      assert.equal(probe.capabilities.executionSwitches, true);
      assert.ok(['waiting', 'ready'].includes(probe.state));

      const dpToken = await provider.issueDataPlaneToken(ctxA, userA.spaceId, {
        audience: 'wisle-data-plane',
        endpoint: '/api',
        ttlSec: 120,
      });
      assert.ok(dpToken.token.split('.').length === 3, 'Data-plane token must be a signed JWT');
      assert.equal(dpToken.aud, 'wisle-data-plane');
      assert.equal(dpToken.scope, '/api');
      assert.equal(dpToken.spaceId, userA.spaceId);
      assert.equal(dpToken.tenantId, userA.tenantId);
      assert.ok((dpToken.ttlSec ?? 0) <= 300);
    });

    it('2. Hardens EnvironmentGateway (127.0.0.1:0, X-Wisle-Gateway-Token, WS wisle.v2, DNS-rebinding 403, query-token 401/4001) proxying to live server', async () => {
      const ctxA = { accessToken: userA.token, tenantId: userA.tenantId, spaceId: userA.spaceId };
      const dpToken = await provider.issueDataPlaneToken(ctxA, userA.spaceId, {
        audience: 'wisle-data-plane',
        endpoint: '/api',
        ttlSec: 120,
      });

      // Local WS echo upstream to verify EnvironmentGateway WS subprotocol negotiation
      const wsUpstream = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      const wsUpstreamWss = new WebSocketServer({ noServer: true });
      wsUpstream.on('upgrade', (req, socket, head) => {
        wsUpstreamWss.handleUpgrade(req, socket, head, (ws) => {
          ws.send(JSON.stringify({ type: 'gateway_ws_connected', authHeaderPresent: Boolean(req.headers.authorization) }));
        });
      });
      await new Promise((resolve) => wsUpstream.listen(0, '127.0.0.1', resolve));
      const wsUpstreamAddr = /** @type {import('node:net').AddressInfo} */ (wsUpstream.address());

      const gateway = createEnvironmentGateway({ trustedOrigins: ['http://127.0.0.1'] });
      const { origin: gwOrigin, port: gwPort, gatewayToken: gwToken } = await gateway.start();

      try {
        assert.ok(gwOrigin.startsWith('http://127.0.0.1:'), 'Gateway must bind literal 127.0.0.1');

        // Route 1: Proxies HTTP to live Wisle-Cloud control-plane APIs (/env/:tk/api/* -> /api/v1/*)
        gateway.registerTarget('tk-live-http', {
          upstreamOrigin: liveServer.baseUrl,
          spaceId: userA.spaceId,
          tenantId: userA.tenantId,
          kind: TARGET_KINDS.PRIMARY_CLOUD,
          ssrfPolicy: { allowLoopbackDev: true },
          upstreamAuth: { token: userA.token, tokenType: 'Bearer' },
          mapUpstreamPath: (subPath, search) => `${subPath.replace(/^\/api/, '/api/v1')}${search}`,
        });

        // Route 2: Proxies WS with scoped data-plane token
        gateway.registerTarget('tk-live-ws', {
          upstreamOrigin: `http://127.0.0.1:${wsUpstreamAddr.port}`,
          spaceId: userA.spaceId,
          tenantId: userA.tenantId,
          kind: TARGET_KINDS.PRIMARY_CLOUD,
          ssrfPolicy: { allowLoopbackDev: true },
          upstreamAuth: { token: dpToken.token, tokenType: 'Bearer' },
        });

        // 2a. Authenticated HTTP proxy through EnvironmentGateway AND EnvironmentRegistry -> live Wisle-Cloud /api/v1/capabilities
        const envRegistry = createEnvironmentRegistry();
        const envClient = envRegistry.register({
          targetKey: 'tk-live-http',
          targetRef: { kind: TARGET_KINDS.PRIMARY_CLOUD, spaceId: userA.spaceId, displayName: 'Wisle 云端' },
          gatewayOrigin: gwOrigin,
          gatewayToken: gwToken,
          capabilities: { protocolVersion: 2, sessionReadMode: 'readOpen', stagedRead: true },
        });
        assert.equal(envClient.getSessionReadMode(), 'readOpen');

        const proxiedRes = await envClient.fileUpload.fetch(`${envClient.baseUrl}/api/capabilities`);
        assert.equal(proxiedRes.status, 200);
        const proxiedJson = await proxiedRes.json();
        assert.equal(proxiedJson.ok, true);
        assert.equal(proxiedJson.data.protocolVersion, '2.0');

        // 2b. DNS-rebinding Host header -> 403
        const dnsRebindStatus = await new Promise((resolve, reject) => {
          const req = http.request({
            host: '127.0.0.1',
            port: gwPort,
            path: '/env/tk-live-http/api/capabilities',
            method: 'GET',
            headers: {
              Host: `evil.rebind.invalid:${gwPort}`,
              'X-Wisle-Gateway-Token': gwToken,
            },
          }, (res) => {
            res.resume();
            resolve(res.statusCode);
          });
          req.on('error', reject);
          req.end();
        });
        assert.equal(dnsRebindStatus, 403, 'DNS-rebinding Host header MUST be rejected with 403');

        // 2c. Query-string token -> 401 on EnvironmentGateway AND 401 on live Wisle-Cloud
        const gwQueryRes = await fetch(`${gwOrigin}/env/tk-live-http/api/capabilities?token=${encodeURIComponent(gwToken)}`, {
          headers: { 'X-Wisle-Gateway-Token': gwToken },
        });
        assert.equal(gwQueryRes.status, 401, 'Gateway MUST reject query-string token with 401');

        const serverQueryRes = await rawApiJson(
          liveServer.baseUrl,
          `/api/v1/credits/balance?token=${encodeURIComponent(userA.token)}`,
        );
        assert.equal(serverQueryRes.status, 401);
        assert.equal(serverQueryRes.json.error.code, 'JWT_IN_QUERY_FORBIDDEN');

        // 2d. WebSocket query-string token -> 4001 on BOTH EnvironmentGateway and live Wisle-Cloud
        const gwWsOrigin = gwOrigin.replace(/^http:/, 'ws:');
        const badGwWs = new WebSocket(
          `${gwWsOrigin}/env/tk-live-ws/api/remote.mux?token=${encodeURIComponent(gwToken)}`,
          ['wisle.v2', `wisle-auth.${gwToken}`],
        );
        const badGwClose = await waitForWsClose(badGwWs);
        assert.equal(badGwClose.code, 4001, 'Gateway WS MUST close 4001 on query-string token');

        const badServerWs = new WebSocket(
          `${liveServer.wsBaseUrl}/spaces/${userA.spaceId}/api/remote.mux?token=${encodeURIComponent(userA.token)}`,
          'wisle.v2',
        );
        const badServerClose = await waitForWsClose(badServerWs);
        assert.equal(badServerClose.code, 4001);
        assert.equal(badServerClose.reason, 'JWT_IN_QUERY_FORBIDDEN');

        // 2e. Authenticated WS via Sec-WebSocket-Protocol: wisle.v2, wisle-auth.<token>
        //     echoes ONLY wisle.v2 and delivers upstream frame with injected Authorization header
        const okWs = new WebSocket(
          `${gwWsOrigin}/env/tk-live-ws/api/remote.mux`,
          ['wisle.v2', `wisle-auth.${gwToken}`],
        );
        const firstMsg = await new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('WS open/message timeout')), 5000);
          okWs.once('message', (data) => {
            clearTimeout(t);
            resolve(JSON.parse(data.toString('utf8')));
          });
          okWs.once('error', (err) => {
            clearTimeout(t);
            reject(err);
          });
        });
        assert.equal(okWs.protocol, 'wisle.v2', 'Gateway MUST echo ONLY wisle.v2 subprotocol');
        assert.equal(firstMsg.type, 'gateway_ws_connected');
        assert.equal(firstMsg.authHeaderPresent, true);
        okWs.close();
      } finally {
        await gateway.stop();
        await new Promise((resolve) => wsUpstreamWss.close(() => resolve(undefined)));
        await new Promise((resolve) => wsUpstream.close(() => resolve(undefined)));
      }
    });

    it('3. Exercises full Capy/Amp milliCredits lifecycle (redeem, idempotent hold, 409 hash tamper, 402 insufficient, 100% rollback refund, settle & ledger)', async () => {
      const ctxA = { accessToken: userA.token, tenantId: userA.tenantId, spaceId: userA.spaceId };

      // Initially 0 credits -> hold fails with 402 INSUFFICIENT_CREDITS
      const initBal = await provider.getCreditsBalance(ctxA);
      assert.equal(initBal.totalAvailable, 0);
      await assert.rejects(
        () => provider.createCreditHold(ctxA, {
          opId: 'op-zero-fail',
          estimatedMilliCredits: 1_000,
          purpose: 'zero-balance-check',
        }),
        { code: 'INSUFFICIENT_CREDITS' },
      );

      // Seed & redeem a real 10,000 milliCredits code through WisleCloudProvider
      const redeemCode = 'WSL-STAGE6-LIVE-10K';
      seedRedemptionCode(liveServer.sqlitePath, { code: redeemCode, amountMilliCredits: 10_000 });
      const redeemed = await provider.redeemCreditCode(ctxA, redeemCode);
      assert.equal(redeemed.redeemed, true);
      assert.equal(redeemed.creditedMilliCredits, 10_000);

      const fundedBal = await provider.getCreditsBalance(ctxA);
      assert.equal(fundedBal.totalAvailable, 10_000);

      // Hold 4,000 milliCredits
      const h1 = await provider.createCreditHold(ctxA, {
        opId: 'op-live-idem-1',
        estimatedMilliCredits: 4_000,
        purpose: 'switch-compute',
      });
      assert.equal(h1.status, 'HELD');
      assert.equal(h1.amountMilliCredits, 4_000);

      // Idempotent replay with same opId & identical amount -> returns same holdId without double deduction
      const h1Replay = await provider.createCreditHold(ctxA, {
        opId: 'op-live-idem-1',
        estimatedMilliCredits: 4_000,
        purpose: 'switch-compute',
      });
      assert.equal(h1Replay.holdId, h1.holdId);
      assert.equal(h1Replay.replayed, true);

      // Tampered amount with same idempotency key -> 409 CREDIT_HOLD_CONFLICT
      await assert.rejects(
        () => provider.createCreditHold(ctxA, {
          opId: 'op-live-idem-1',
          estimatedMilliCredits: 3_500,
          purpose: 'switch-compute',
        }),
        { code: 'CREDIT_HOLD_CONFLICT' },
      );

      // Insufficient balance (remaining 6,000 < requested 50,000) -> 402 INSUFFICIENT_CREDITS
      await assert.rejects(
        () => provider.createCreditHold(ctxA, {
          opId: 'op-live-overdraft',
          estimatedMilliCredits: 50_000,
          purpose: 'overdraft-test',
        }),
        { code: 'INSUFFICIENT_CREDITS' },
      );

      // Pre-commit rollback -> 100% refund verified in balance AND double-entry /credits/ledger
      const refunded = await provider.refundCreditHold(ctxA, h1.holdId, {
        reason: 'pre-commit-rollback-e2e',
        idempotencyKey: 'ik-refund-live-1',
      });
      assert.equal(refunded.status, 'REFUNDED');
      assert.match(String(refunded.refundReceiptId), /^rfd_/);

      const balAfterRefund = await provider.getCreditsBalance(ctxA);
      assert.equal(balAfterRefund.totalAvailable, 10_000);
      assert.equal(balAfterRefund.heldMilliCredits, 0);

      // New hold (4,000) + settle actual (2,500) -> 1,500 refunded, net balance = 7,500
      const h2 = await provider.createCreditHold(ctxA, {
        opId: 'op-live-settle-1',
        estimatedMilliCredits: 4_000,
        purpose: 'switch-commit-settle',
      });
      const settled = await provider.settleCreditHold(ctxA, h2.holdId, {
        actualMilliCredits: 2_500,
        idempotencyKey: 'ik-settle-live-1',
      });
      assert.equal(settled.status, 'SETTLED');
      assert.equal(settled.settledMilliCredits, 2_500);

      const balAfterSettle = await provider.getCreditsBalance(ctxA);
      assert.equal(balAfterSettle.totalAvailable, 7_500);

      const ledger = await provider.getCreditsLedger(ctxA, { limit: 20 });
      const kinds = new Set(ledger.entries.map((e) => e.entryKind));
      assert.ok(kinds.has('redeem'), 'Ledger must record redemption');
      assert.ok(kinds.has('hold'), 'Ledger must record holds');
      assert.ok(kinds.has('refund'), 'Ledger must record 100% rollback refund');
      assert.ok(kinds.has('settle'), 'Ledger must record switch settlement');
    });

    it('4. Guarantees 0-credit lossless cold-snapshot escape hatch (billedMilliCredits: 0) at 0 credits', async () => {
      const ctxZero = { accessToken: userZero.token, tenantId: userZero.tenantId, spaceId: userZero.spaceId };

      // Confirm userZero genuinely has 0 credits
      const zeroBal = await provider.getCreditsBalance(ctxZero);
      assert.equal(zeroBal.totalAvailable, 0);

      // Cold-snapshot export MUST succeed at 0 credits with billedMilliCredits === 0
      const exported = await provider.requestColdExport(ctxZero, userZero.spaceId, {
        sessionId: userZero.sessionId,
      });
      assert.equal(exported.billedMilliCredits, 0);
      assert.equal(exported.wakeAvoided, true);
      assert.equal(exported.fromColdStorage, true);
      assert.match(exported.snapshotDigest, /^[0-9a-f]{64}$/);
      assert.ok(exported.exportId.length > 0);
    });

    it('5. Enforces strict multi-tenant cross-tenant isolation (User B rejected 403 against User A resources)', async () => {
      const ctxA = { accessToken: userA.token, tenantId: userA.tenantId, spaceId: userA.spaceId };
      const ctxB = { accessToken: userB.token, tenantId: userB.tenantId, spaceId: userB.spaceId };

      // Create an active hold for User A so we can test cross-tenant hold refund/settle denial
      const holdA = await provider.createCreditHold(ctxA, {
        opId: 'op-tenant-iso-a',
        estimatedMilliCredits: 500,
        purpose: 'tenant-isolation-target',
      });

      try {
        await assert.rejects(
          () => provider.probeSpace(ctxB, userA.spaceId),
          (err) => err.status === 403 && err.code === 'RBAC_SPACE_ACCESS_DENIED',
        );
        await assert.rejects(
          () => provider.issueDataPlaneToken(ctxB, userA.spaceId, { ttlSec: 60 }),
          (err) => err.status === 403 && err.code === 'RBAC_SPACE_ACCESS_DENIED',
        );
        await assert.rejects(
          () => provider.requestColdExport(ctxB, userA.spaceId, { sessionId: userZero.sessionId }),
          (err) => err.status === 403 && err.code === 'RBAC_SPACE_ACCESS_DENIED',
        );
        await assert.rejects(
          () => provider.refundCreditHold(ctxB, holdA.holdId, { reason: 'cross-tenant-attack', idempotencyKey: 'ik-evil' }),
          (err) => err.status === 403 && err.code === 'RBAC_SPACE_ACCESS_DENIED',
        );

        const crossBal = await rawApiJson(
          liveServer.baseUrl,
          `/api/v1/credits/balance?spaceId=${encodeURIComponent(userA.spaceId)}`,
          { token: userB.token },
        );
        assert.equal(crossBal.status, 403);
        assert.equal(crossBal.json.error.code, 'RBAC_SPACE_ACCESS_DENIED');
      } finally {
        await provider.refundCreditHold(ctxA, holdA.holdId, { reason: 'cleanup', idempotencyKey: 'ik-iso-cleanup' });
      }
    });

    it('6. Injects staging failures and verifies refunds and scoped cold return with daemon and renderer doubles', async () => {
      const ctxA = { accessToken: userA.token, tenantId: userA.tenantId, spaceId: userA.spaceId };
      const stage5 = await loadStage5RendererStack();
      const walDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-stage6-wal-'));
      const wal = createWalJournal({ dshHome: walDir });

      const model = { provider: 'deepseek-official', model: 'deepseek-flash' };
      let cloudSessionId;
      const localSessionId = 'sess-source';
      const selection = { type: 'model/selection', data: { next: model } };
      const payloads = [
        selection,
        ...Array.from({ length: 11 }, (_, i) => ({ type: 'user/message', data: { text: 'Round trip ' + i } })),
        { type: 'assistant/message', data: { role: 'assistant', content: [{ type: 'text', text: 'ready for cloud' }] } },
      ];
      const sessionLog = payloads.map((ev, seq) => JSON.stringify({ ...ev, seq, time: seq + 1 })).join('\n') + '\n';
      // Only the deliberately failed pre-commit open uses a staging double.
      // The successful outbound and return legs share the real scoped switch API.
      const staged = new Map();
      let localReceipt;
      let committedSession;
      const coldReceipts = [];
      const liveProvider = {
        ...provider,
        requestColdExport: async (...args) => {
          const result = await provider.requestColdExport(...args);
          coldReceipts.push(result);
          return result;
        },
      };

      const daemonBridge = createDaemonPlacementBridge({
        rpcTransport: async (method, params) => {
          if (method === 'freezeEntity') {
            return {
              ok: true,
              localGen: 1,
              snapshot: {
                workspace: { isGit: false, entries: [{ path: 'notes.txt', content: 'hello live cloud' }] },
                session: {
                  sessionId: localSessionId,
                  throughSeq: 12,
                  jsonl: sessionLog,
                  metadata: { title: '鱼鱼' },
                },
              },
            };
          }
          if (method === 'importShadowSnapshot') {
            const events = params.bundle.session.jsonl.trim().split('\n').map((line) => JSON.parse(line));
            assert.deepEqual(events.map(({ type, data }) => ({ type, data })), payloads);
            assert.equal(fs.readFileSync(path.join(params.worktreePath, 'notes.txt'), 'utf8'), 'hello live cloud');
            assert.equal(fs.readdirSync(params.worktreePath).length, 1);
            localReceipt = {
              ok: true, verified: true, staged: true, operationId: params.opId, rootDigest: params.rootDigest,
              workspaceSynced: true, workspaceDigest: params.workspaceDigest, workspaceFileCount: 1,
              rawSessionId: params.rawSessionId, targetInstanceId: params.targetInstanceId, targetMode: 'local',
              cwd: walDir, eventCount: events.length, targetThroughSeq: events.length - 1, attachmentCount: 0,
            };
            return localReceipt;
          }
          if (method === 'commitPlacement') {
            if (params.state !== 'ACTIVE') return { ok: true, committed: true };
            assert.equal(params.opId, localReceipt.operationId);
            assert.equal(params.v1Receipt.rootDigest, localReceipt.rootDigest);
            committedSession = { ...localReceipt, state: 'ACTIVE', activated: true };
            return committedSession;
          }
          if (method === 'getPlacement') return committedSession;
          if (method === 'retireLease') return { ok: true, retired: true };
          assert.fail('Unexpected placement RPC ' + method);
        },
      });

      /** @type {Array<(snap: Record<string, unknown>) => void>} */
      const stateListeners = [];
      const emitToStore = (snap) => {
        for (const fn of [...stateListeners]) fn(snap);
      };

      const engineOptions = {
        wal,
        daemonBridge,
        primaryOrigin: liveServer.baseUrl,
        hydrationTimeoutMs: 5000,
        resolveCloudAccess: () => ({ provider: liveProvider, reqCtx: ctxA }),
        onStateChanged: (entry, ev) => {
          emitToStore({
            signedIn: true,
            connections: [
              {
                connectionId: 'conn-primary-live',
                kind: 'primary-cloud',
                origin: liveServer.baseUrl,
                userId: userA.userId,
                spaceId: userA.spaceId,
                displayName: 'Wisle 云端',
                targetKey: `primary-cloud:${userA.spaceId}`,
              },
            ],
            activeTransfers: [{ ...ev, sourceSessionId: entry.entityKind === 'bot' ? localSessionId : entry.entityId }],
            pendingPrompt: ev.pendingPrompt,
          });
        },
      };
      let engine = createTransferEngine({
        ...engineOptions,
        uploadBundle: async (entry, bundle) => {
          assert.equal(entry.rootDigest, bundle.rootDigest);
          staged.set(entry.opId, bundle);
          return { ok: true };
        },
        stageV2Shadow: async (entry, bundle) => {
          assert.equal(staged.get(entry.opId), bundle);
          return { targetThroughSeq: 12, targetClientSessionKey: computeClientSessionKey(computeTargetKey(cloudEndpoint), 'uncommitted') };
        },
        abortRemoteShadow: async ({ opId }) => {
          staged.delete(opId);
          return { ok: true, opId, discarded: !staged.has(opId) };
        },
        probeDataPlane: async entry => ({ ok: staged.has(entry.opId) }),
        activateV2Destination: async () => assert.fail('Failed hydration cannot activate a destination'),
      });

      const localEndpoint = {
        connectionId: 'local',
        kind: TARGET_KINDS.LOCAL,
        providerId: 'local',
        endpointId: 'local',
        nodeId: 'node-desktop-e2e',
        spaceId: 'local',
        origin: 'local',
        computeBilling: COMPUTE_BILLING.UNMETERED_USER,
        modelBilling: MODEL_BILLING.PROVIDER_DIRECT,
        displayName: '本机',
        capabilities: { stagedRead: true, handoffCert: true, readOpen: true, sessionReadMode: 'readOpen' },
      };
      const cloudEndpoint = {
        connectionId: 'conn-primary-live',
        gatewayOrigin: liveServer.baseUrl,
        kind: TARGET_KINDS.PRIMARY_CLOUD,
        providerId: 'wisle-cloud-live-e2e',
        endpointId: userA.spaceId,
        nodeId: `cloud-${userA.spaceId}`,
        spaceId: userA.spaceId,
        origin: liveServer.baseUrl,
        computeBilling: COMPUTE_BILLING.METERED_OFFICIAL,
        modelBilling: MODEL_BILLING.METERED_OFFICIAL,
        displayName: 'Wisle 云端',
        capabilities: {
          stagedRead: true,
          handoffCert: true,
          readOpen: true,
          sessionReadMode: 'readOpen',
          creditsLedger: true,
          coldExport: true,
        },
      };


      const targets = [localEndpoint, cloudEndpoint].map((endpoint) => ({
        ...endpoint, targetKey: computeTargetKey(endpoint), available: true,
      }));
      const bridge = {
        getState: async () => ({
          signedIn: true,
          connections: [
            {
              connectionId: 'conn-primary-live',
              kind: 'primary-cloud',
              origin: liveServer.baseUrl,
              userId: userA.userId,
              spaceId: userA.spaceId,
              displayName: 'Wisle 云端',
              targetKey: `primary-cloud:${userA.spaceId}`,
            },
          ],
        }),
        listTargets: async () => targets,
        transferStart: async (req) => {
          const src = req.srcTarget?.connectionId === 'local' ? localEndpoint : cloudEndpoint;
          const dst = req.dstTarget?.connectionId === 'local' ? localEndpoint : cloudEndpoint;
          if (req.coldExport) assert.equal(req.sourceNativeSessionId, cloudSessionId);
          return transferResult(await engine.startTransfer({
            opId: req.opId,
            sourceNativeSessionId: req.sourceNativeSessionId,
            entityId: req.entityId,
            entityKind: req.entityKind,
            srcTarget: src,
            dstTarget: dst,
            coldExport: Boolean(req.coldExport),
            estimatedMilliCredits: 1_500,
          }));
        },
        transferRespond: async (payload) => engine.respondTransfer(payload),
        transferCancel: async (p) => engine.cancelTransfer(p.opId),
        transferRecover: async (p) => engine.recoverTransfer(p),
        onStateChanged: (fn) => {
          stateListeners.push(fn);
          return () => {
            const idx = stateListeners.indexOf(fn);
            if (idx >= 0) stateListeners.splice(idx, 1);
          };
        },
      };

      /** @type {'error' | 'ok'} */
      let hydrationMode = 'error';
      const activatedTabs = [];
      const retiredTabs = [];

      const store = stage5.createCloudV2Store({ bridge });
      const controller = stage5.createSwitchTransactionController(store, {
        retainSession: (sid, meta) => ({
          release() {},
          ready: Promise.resolve({
            boundTargetKey: meta.targetKey,
            boundClientSessionKey: sid,
            appliedSeq: 12,
            session: {
              getSnapshot: () => (hydrationMode === 'error'
                ? { openState: 'error', openError: { code: 'E_SYNTH_OPEN_FAIL' }, modelSelection: null }
                : {
                    openState: 'open',
                    openError: null,
                    modelSelection: {
                      next: meta.model ?? model,
                    },
                  }),
            },
          }),
        }),
        resolveTargetCatalog: async () => ({
          status: 'ready',
          value: { groups: [{ id: model.provider, models: [{ id: model.model }] }] },
          defaultModelId: model.provider + '/' + model.model,
        }),
        activateSessionTab: (sid) => activatedTabs.push(sid),
        retireSessionTab: (sid) => retiredTabs.push(sid),
      });

      store.start();
      await store.refresh();

      try {
        // A failed open leaves the original tab active and displays the verified refund inline.
        const balBeforeFail = await provider.getCreditsBalance(ctxA);
        hydrationMode = 'error';
        const failRes = await controller.switchEntity({
          entityId: 'bot_yuyu',
          entityKind: 'bot',
          displayName: '鱼鱼',
          srcTarget: { kind: 'local', connectionId: 'local' },
          dstTarget: { kind: 'primary-cloud', connectionId: 'conn-primary-live' },
        });
        assert.equal(failRes.ok, false, 'Pre-commit hydration failure MUST fail & roll back');
        assert.equal(activatedTabs.length, 0, 'MUST NOT switch tab on hydration failure');
        assert.equal(failRes.state, WAL_STATES.ROLLED_BACK, failRes.errorCode);
        const rollback = wal.getEntry(failRes.opId);
        assert.equal(rollback.creditState, 'refunded');
        assert.match(rollback.creditRefundReceiptId, /^rfd_/);
        assert.match(rollback.lastErrorCode, /^HYDRATION_/);
        assert.equal(staged.size, 0);
        assert.equal('toast' in store.getState(), false);
        assert.match(store.getState().issues.bot_yuyu.text, /未扣除点数/);

        const balAfterFail = await provider.getCreditsBalance(ctxA);
        assert.equal(balAfterFail.totalAvailable, balBeforeFail.totalAvailable, 'Live Wisle-Cloud credit hold MUST be 100% refunded on hydration failure');

        // --- Phase B: Successful Local -> Cloud switch with verified Hydration Barrier I1-I5 ---
        engine = createTransferEngine(engineOptions);
        hydrationMode = 'ok';
        cloudEndpoint.capabilities = (await provider.negotiateCapabilities(ctxA)).capabilities;
        const txHook = stage5.useSwitchTransaction(store, controller, localSessionId);
        const cloudSwitchRes = await txHook.switchEntity({
          entityId: localSessionId,
          entityKind: 'session',
          displayName: '鱼鱼',
          srcTarget: { kind: 'local', connectionId: 'local' },
          dstTarget: { kind: 'primary-cloud', connectionId: 'conn-primary-live' },
        });
        assert.equal(cloudSwitchRes.ok, true, cloudSwitchRes.errorCode);
        assert.equal(cloudSwitchRes.state, WAL_STATES.COMPLETED);
        const outbound = wal.getEntry(cloudSwitchRes.opId);
        assert.equal(outbound.creditState, 'settled');
        assert.equal(outbound.cloudRequested, true);
        assert.ok(outbound.targetNativeSessionId);
        cloudSessionId = outbound.targetNativeSessionId;
        const cloudKey = computeClientSessionKey(computeTargetKey(cloudEndpoint), cloudSessionId);
        assert.equal(store.getState().issues[localSessionId], undefined);
        assert.equal(store.getState().entityTargets[cloudKey].targetKey, computeTargetKey(cloudEndpoint));
        assert.equal(store.getState().entityTargets[localSessionId], undefined);
        const probeAtSuccess = await provider.probeSpace(ctxA, userA.spaceId);
        assert.equal(probeAtSuccess.state, 'ready');
        assert.equal(probeAtSuccess.compatible, true);
        const cloudEvents = await rawApiJson(liveServer.baseUrl,
          '/api/v1/spaces/' + userA.spaceId + '/sessions/' + cloudSessionId + '/events', { token: userA.token });
        assert.equal(cloudEvents.status, 200);
        assert.deepEqual(cloudEvents.json.data.items.map(({ type, data }) => ({ type, data })), payloads);
        assert.deepEqual(activatedTabs, [cloudKey]);
        assert.deepEqual(retiredTabs, [localSessionId]);

        // Live server hold was settled cleanly (heldMilliCredits back to 0 and settle journal entry persisted)
        const balAfterCloudCommit = await provider.getCreditsBalance(ctxA);
        assert.equal(balAfterCloudCommit.heldMilliCredits, 0, 'Live Wisle-Cloud hold must settle on COMPLETED');
        const ledgerAfterCloud = await provider.getCreditsLedger(ctxA, { limit: 10 });
        assert.ok(
          ledgerAfterCloud.entries.some((e) => e.entryKind === 'settle'),
          'Live Wisle-Cloud ledger must record settlement entry on COMPLETED',
        );

        // --- Phase C: Successful Cloud -> Local return via live 0-credit export-cold ---
        activatedTabs.length = 0;
        retiredTabs.length = 0;
        // Return the actual session via its opaque client key. The server
        // allocates a fresh local id, leaving the original history fenced.
        store.registry.bindSession(cloudKey, computeTargetKey(cloudEndpoint), cloudSessionId);
        const localReturnRes = await controller.switchEntity({
          entityId: cloudKey,
          entityKind: 'session',
          displayName: '鱼鱼',
          srcTarget: { kind: 'primary-cloud', connectionId: 'conn-primary-live' },
          dstTarget: { kind: 'local', connectionId: 'local' },
          coldExport: true,
          fromEscapeHatch: true,
        });
        const returned = wal.getEntry(localReturnRes.opId);
        assert.equal(localReturnRes.ok, true, [localReturnRes.errorCode, returned?.lastErrorMessage].join(' '));
        assert.equal(localReturnRes.state, WAL_STATES.COMPLETED);
        assert.equal(coldReceipts.length, 1);
        assert.equal(coldReceipts[0].billedMilliCredits, 0);
        assert.equal(coldReceipts[0].wakeAvoided, true);
        assert.equal(returned.targetThroughSeq, 12);
        assert.equal(returned.targetNativeSessionId, committedSession.rawSessionId);
        assert.notEqual(returned.targetNativeSessionId, localSessionId);
        assert.equal(store.getState().issues[cloudKey], undefined);
        assert.equal(store.getState().entityTargets[returned.targetNativeSessionId].kind, 'local');
        assert.deepEqual(activatedTabs, [returned.targetNativeSessionId]);
        assert.deepEqual(retiredTabs, [cloudKey]);

        // Balance unchanged by 0-credit cold-snapshot return!
        const balAfterReturn = await provider.getCreditsBalance(ctxA);
        assert.equal(balAfterReturn.totalAvailable, balAfterCloudCommit.totalAvailable, 'Cold-snapshot return must bill 0 credits');
      } finally {
        controller.dispose();
        store.stop();
        fs.rmSync(walDir, { recursive: true, force: true });
      }
    });
  },
);
