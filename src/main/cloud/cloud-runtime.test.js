'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { withOwnedTempDir } = require('../../shared/fs-safe');
const { readBodyLimited } = require('../../shared/secret');
const { createWorkspaceAuthority } = require('../workspace-authority');
const { DEVICE_STATES } = require('./device-store');
const { createDeviceTrustManager } = require('./device-trust');
const { createCloudRuntime } = require('./cloud-runtime');

function createFakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (/** @type {string} */ s) => Buffer.from(`dpapi:${s}`, 'utf8'),
    decryptString: (/** @type {Buffer} */ buf) => {
      const text = buf.toString('utf8');
      if (!text.startsWith('dpapi:')) throw new Error('Bad seal ciphertext');
      return text.slice('dpapi:'.length);
    },
  };
}

/** @param {string} cwd @param {string[]} args */
function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

test('cloud-runtime coordinates server switch, password sign-in, foreign device confirmation, native trust prompts, and end-to-end git handoff', async () => {
  await withOwnedTempDir('wisle-cloud-rt-', async (tmpDir) => {
    const userDataDir = path.join(tmpDir, 'userdata');
    const sourceRepo = path.join(tmpDir, 'source-repo');
    const targetRepo = path.join(tmpDir, 'target-repo');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(sourceRepo, { recursive: true });
    fs.mkdirSync(targetRepo, { recursive: true });

    git(sourceRepo, ['init']);
    git(sourceRepo, ['config', 'core.autocrlf', 'false']);
    git(sourceRepo, ['config', 'user.email', 'test@example.com']);
    git(sourceRepo, ['config', 'user.name', 'Test User']);
    fs.writeFileSync(path.join(sourceRepo, 'app.js'), 'console.log("base");\n', 'utf8');
    git(sourceRepo, ['add', '.']);
    git(sourceRepo, ['commit', '-m', 'init']);
    const baseSha = git(sourceRepo, ['rev-parse', 'HEAD']);

    // Clone clean targetRepo sharing baseSha before adding dirty/untracked work in sourceRepo.
    execFileSync('git', ['clone', '--quiet', '-c', 'core.autocrlf=false', sourceRepo, targetRepo]);
    git(targetRepo, ['config', 'core.autocrlf', 'false']);
    fs.writeFileSync(path.join(sourceRepo, 'app.js'), 'console.log("handoff-ok");\n', 'utf8');
    fs.writeFileSync(path.join(sourceRepo, 'new-file.txt'), 'untracked-ok', 'utf8');

    /** @type {Map<string, any>} */
    const handoffs = new Map();
    let deviceCounter = 0;

    const cloudServer = http.createServer(async (req, res) => {
      const raw = req.method === 'POST' || req.method === 'PUT'
        ? /** @type {string} */ (await readBodyLimited(req, 8 * 1024 * 1024, { res }))
        : '';
      const body = raw ? JSON.parse(raw) : {};
      const ok = (/** @type {any} */ data, /** @type {number} */ status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data }));
      };

      if (req.url === '/api/v1/server-info') {
        return ok({ serverId: 'srv_test', serverMode: 'self-hosted', displayName: 'Self Hosted Test' });
      }
      if (req.method === 'POST' && req.url === '/api/v1/auth/login') {
        const isSecondUser = body.usernameOrEmail === 'bob@example.com';
        return ok({
          tokenType: 'Bearer',
          accessToken: isSecondUser ? 'jwt-bob' : 'jwt-alice',
          refreshToken: isSecondUser ? 'ref-bob' : 'ref-alice',
          expiresInSec: 3600,
          user: isSecondUser
            ? { id: 'u_bob', email: 'bob@example.com', displayName: 'Bob' }
            : { id: 'u_alice', email: 'alice@example.com', displayName: 'Alice' },
          defaultSpace: { id: 'sp_1', name: 'Main Space', role: 'owner' },
        });
      }
      if (req.method === 'POST' && req.url === '/api/v1/devices/register') {
        deviceCounter += 1;
        return ok({
          deviceId: body.deviceId || `dev_${deviceCounter}`,
          deviceSecret: `dev-secret-${deviceCounter}`,
          serverId: 'srv_test',
        }, 201);
      }
      if (req.method === 'POST' && req.url === '/api/v1/auth/logout') {
        return ok({ loggedOut: true });
      }
      if (req.method === 'DELETE' && req.url === '/api/v1/spaces/sp_1/standing-grants/grant_remote_1') {
        return ok({ revoked: true });
      }
      if (req.method === 'POST' && req.url === '/api/v1/spaces/sp_1/standing-grants') {
        return ok({ id: 'grant_remote_1' }, 201);
      }
      if (req.method === 'POST' && req.url === '/api/v1/spaces/sp_1/handoffs') {
        const expectedCanonical = JSON.stringify({
          baseCommitSha: body.baseCommitSha,
          patchPayload: body.patchPayload,
          untrackedFiles: body.untrackedFiles ?? [],
        });
        const computedSha = crypto.createHash('sha256').update(expectedCanonical, 'utf8').digest('hex');
        if (body.bundleSha256 !== computedSha) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: { code: 'VALIDATION_ERROR', message: 'Handoff bundleSha256 mismatch' } }));
          return;
        }
        const id = 'hoff_1';
        handoffs.set(id, { handoffId: id, untrackedFiles: [], ...body });
        return ok({ handoffId: id, ...body }, 201);
      }
      if (req.method === 'GET' && req.url === '/api/v1/spaces/sp_1/handoffs/hoff_1') {
        return ok(handoffs.get('hoff_1'));
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: req.url } }));
    });

    await new Promise((resolve) => cloudServer.listen(0, '127.0.0.1', resolve));
    const addr = cloudServer.address();
    const origin = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

    /** @type {any[]} */
    const nativePrompts = [];
    let allowNative = false;
    /** @type {any} */
    let activeSocket = null;
    /** @type {any[]} */
    const socketSent = [];
    /** @type {Set<() => void>} */
    const socketWaiters = new Set();
    /**
     * @param {string} rpcId
     * @param {number} [timeoutMs]
     * @returns {Promise<any>}
     */
    const waitForRpcReply = (rpcId, timeoutMs = 3000) => {
      const existing = socketSent.find((m) => m.rpcId === rpcId);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          socketWaiters.delete(check);
          reject(new Error(`Timed out waiting for RPC reply: ${rpcId}`));
        }, timeoutMs);
        const check = () => {
          const found = socketSent.find((m) => m.rpcId === rpcId);
          if (!found) return;
          clearTimeout(timer);
          socketWaiters.delete(check);
          resolve(found);
        };
        socketWaiters.add(check);
      });
    };
    const authority = createWorkspaceAuthority({ workspace: sourceRepo, extraWorkspaces: [targetRepo] });

    const runtime = createCloudRuntime({
      userDataDir,
      safeStorage: createFakeSafeStorage(),
      clientVersion: '1.0.0',
      workspaceAuthority: authority,
      webSocketFactory: () => {
        const EventEmitter = require('node:events');
        const ws = new EventEmitter();
        activeSocket = ws;
        /** @type {any} */ (ws).readyState = 1;
        /** @type {any} */ (ws).send = (/** @type {string} */ raw) => {
          socketSent.push(JSON.parse(raw));
          for (const notify of socketWaiters) notify();
        };
        /** @type {any} */ (ws).close = () => ws.emit('close', 1000, 'closed');
        setImmediate(() => {
          ws.emit('open');
          ws.emit('message', JSON.stringify({ type: 'device.hello_ack' }));
        });
        return ws;
      },
      presentNativeMessageBox: async (dialogOptions) => {
        nativePrompts.push(dialogOptions);
        return { response: allowNative ? 1 : 0 };
      },
    });

    try {
      const initial = await runtime.start();
      assert.equal(initial.signedIn, false);
      assert.equal(initial.trustMode.effectiveMode, 'enforce');

      await runtime.setServer({ mode: 'self-hosted', serverOrigin: origin });
      const signedIn = await runtime.signInPassword({ email: 'alice@example.com', password: 'pw' });
      assert.equal(signedIn.signedIn, true);
      assert.equal(signedIn.activeSpaceId, 'sp_1');
      assert.equal(signedIn.deviceState.state, DEVICE_STATES.ACTIVE);
      assert.match(String(signedIn.proxyBaseUrl), /^http:\/\/127\.0\.0\.1:\d+\/cloud-proxy\/[0-9a-f]{64}$/);

      // Native dialog defaults to Cancel (`defaultId: 0`, `cancelId: 0`); declining refuses downgrade & grant.
      allowNative = false;
      await assert.rejects(
        () => runtime.setTrustMode({ mode: 'observe', reason: 'test-decline' }),
        /TRUST_DOWNGRADE_DENIED|confirmation/i,
      );
      assert.equal(nativePrompts.at(-1).defaultId, 0);
      assert.equal(nativePrompts.at(-1).cancelId, 0);

      // Approving via native dialog grants <=30d standing grant and persists in trust state.
      allowNative = true;
      const grantRes = await runtime.grantStanding({
        scope: 'run',
        workspacePath: targetRepo,
        ttlDays: 7,
      });
      assert.equal(grantRes.state.standingGrants.length, 1);
      assert.equal(grantRes.state.standingGrants[0].workspacePath, fs.realpathSync(targetRepo));
      assert.equal(grantRes.state.standingGrants[0].remoteGrantId, 'grant_remote_1');
      assert.ok(nativePrompts.at(-1).detail.includes(targetRepo));
      assert.equal(nativePrompts.at(-1).defaultId, 0);
      assert.equal(nativePrompts.at(-1).cancelId, 0);

      // Full handoffToCloud -> handoffToLocal with allowlisted build command (`npm --version`) requiring native confirmation.
      const toCloud = await runtime.handoffToCloud({
        spaceId: 'sp_1',
        sessionId: 'sess_1',
        sourceRepoPath: sourceRepo,
      });
      assert.equal(toCloud.ok, true);
      assert.equal(toCloud.handoffId, 'hoff_1');

      const promptCountBeforeHandoff = nativePrompts.length;
      const toLocal = await runtime.handoffToLocal({
        spaceId: 'sp_1',
        sessionId: 'sess_1',
        snapshotId: 'hoff_1',
        targetRepoPath: targetRepo,
        runBuildCommand: 'npm --version',
      });
      assert.equal(nativePrompts.length, promptCountBeforeHandoff + 1);
      assert.equal(nativePrompts.at(-1).defaultId, 0);
      assert.equal(nativePrompts.at(-1).cancelId, 0);
      assert.match(String(nativePrompts.at(-1).detail || ''), /npm --version/);
      assert.equal(toLocal.applied, true);
      assert.equal(git(targetRepo, ['rev-parse', 'HEAD']), baseSha);
      assert.equal(fs.readFileSync(path.join(targetRepo, 'app.js'), 'utf8'), 'console.log("handoff-ok");\n');
      assert.equal(fs.readFileSync(path.join(targetRepo, 'new-file.txt'), 'utf8'), 'untracked-ok');
      assert.equal(toLocal.buildResult?.exitCode, 0);
      assert.match(toLocal.buildResult?.stdout || '', /\d+\.\d+/);

      // Inbound rpc.request with actorUserId='u_alice' (no botId) must hit default grantStanding('space-actor')
      // even when native fallback is declined; explicit wrong botId must remain denied.
      allowNative = false;
      activeSocket.emit('message', JSON.stringify({
        type: 'rpc.request',
        rpcId: 'rpc-sg-ok',
        spaceId: 'sp_1',
        actorUserId: 'u_alice',
        method: 'fs.write',
        params: { workspacePath: targetRepo, targetPath: 'sg-ok.txt', content: 'from-standing-grant' },
      }));
      activeSocket.emit('message', JSON.stringify({
        type: 'rpc.request',
        rpcId: 'rpc-sg-wrong-bot',
        spaceId: 'sp_1',
        actorUserId: 'u_alice',
        botId: 'bot_other',
        method: 'fs.write',
        params: { workspacePath: targetRepo, targetPath: 'sg-nope.txt', content: 'blocked' },
      }));
      activeSocket.emit('message', JSON.stringify({
        type: 'rpc.request', rpcId: 'rpc-sg-wrong-workspace', spaceId: 'sp_1', actorUserId: 'u_alice', method: 'fs.write',
        params: { workspacePath: sourceRepo, targetPath: 'sg-nope.txt', content: 'blocked' },
      }));
      const [sgOkReply, sgDeniedReply, otherWorkspace] = await Promise.all([
        waitForRpcReply('rpc-sg-ok'),
        waitForRpcReply('rpc-sg-wrong-bot'),
        waitForRpcReply('rpc-sg-wrong-workspace'),
      ]);
      assert.equal(sgOkReply?.ok, true);
      assert.equal(fs.readFileSync(path.join(targetRepo, 'sg-ok.txt'), 'utf8'), 'from-standing-grant');
      assert.equal(sgDeniedReply?.ok, false);
      assert.equal(sgDeniedReply?.error?.code, 'DEVICE_TRUST_DENIED');
      assert.equal(otherWorkspace?.error?.code, 'DEVICE_TRUST_DENIED');
      assert.equal(fs.existsSync(path.join(sourceRepo, 'sg-nope.txt')), false);
      const revoked = await runtime.revokeStanding({ grantId: grantRes.grant.grantId });
      assert.deepEqual(revoked.standingGrants, []);

      // Sign out clears proxy + session while keeping slot, then another user triggers `foreign`.
      const signedOut = await runtime.signOut();
      assert.equal(signedOut.signedIn, false);
      assert.equal(signedOut.proxyBaseUrl, null);

      const bobSignedIn = await runtime.signInPassword({ email: 'bob@example.com', password: 'pw2' });
      assert.equal(bobSignedIn.deviceState.state, DEVICE_STATES.FOREIGN);

      const replaced = await runtime.confirmForeignDevice({ spaceId: 'sp_1', action: 'replace' });
      assert.equal(replaced.deviceState.state, DEVICE_STATES.ACTIVE);
    } finally {
      await runtime.stop();
      await new Promise((resolve) => cloudServer.close(resolve));
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});

test('cloud-runtime Phase 2 supports listAuthProviders, external OAuth PKCE, billing summary, and bundle export/import', async () => {
  await withOwnedTempDir('wisle-cloud-p2-', async (tmpDir) => {
    const userDataDir = path.join(tmpDir, 'userdata');
    const importUserDataDir = path.join(tmpDir, 'import-userdata');
    const dshHome = path.join(tmpDir, 'dsh-home');
    const importHome = path.join(tmpDir, 'import-dsh-home');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(importUserDataDir, { recursive: true });
    fs.mkdirSync(dshHome, { recursive: true });
    fs.mkdirSync(importHome, { recursive: true });

    const { encodeSegment, encodeSessionLogZstd } = require('./portable-bundle');
    const sesDir = path.join(dshHome, 'sessions', '_no-cwd', encodeSegment('ses_local_p2'));
    fs.mkdirSync(sesDir, { recursive: true });
    fs.writeFileSync(
      path.join(sesDir, 'session.v4.jsonl.zstd'),
      encodeSessionLogZstd(
        JSON.stringify({ type: 'session', version: 4, id: 'ses_local_p2', createdAt: 1700000100000, isSeeded: false, delegationDepth: 0 }),
        `${JSON.stringify({ type: 'session/title', seq: 0, time: 1700000101000, data: { title: 'Phase 2 Cloud Sync' } })}\n`,
      ),
    );

    /** @type {any} */
    let uploadedBundle = null;
    /** @type {string[]} */
    const openedUrls = [];

    const cloudServer = http.createServer(async (req, res) => {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      const raw = req.method === 'POST'
        ? /** @type {string} */ (await readBodyLimited(req, 8 * 1024 * 1024, { res }))
        : '';
      const body = raw ? JSON.parse(raw) : {};
      const ok = (/** @type {any} */ data, /** @type {number} */ status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data }));
      };

      if (parsed.pathname === '/api/v1/server-info') {
        return ok({ serverId: 'srv_p2', serverMode: 'official', oauth: { tokenEndpoint: '/oauth/token' } });
      }
      if (req.method === 'GET' && parsed.pathname === '/api/v1/auth/providers') {
        return ok({ providers: [{ id: 'github', name: 'GitHub', kind: 'github', startUrl: '/api/v1/auth/external/github/start' }] });
      }
      if (req.method === 'POST' && parsed.pathname === '/oauth/token') {
        return ok({
          tokenType: 'Bearer',
          accessToken: 'jwt-github-user',
          refreshToken: 'ref-github-user',
          expiresInSec: 3600,
          user: { id: 'u_gh', email: 'gh@example.com', displayName: 'GH User' },
          defaultSpace: { id: 'sp_p2', name: 'GH Space', role: 'owner' },
        });
      }
      if (req.method === 'POST' && parsed.pathname === '/api/v1/devices/register') {
        return ok({ deviceId: body.deviceId || 'dev_p2', deviceSecret: 'sec_p2', serverId: 'srv_p2' }, 201);
      }
      if (req.method === 'GET' && parsed.pathname === '/api/v1/billing/account') {
        const spaceId = parsed.searchParams.get('spaceId');
        if (spaceId === 'sp_partial') return ok({ accountId: 'acc_partial', balanceCents: 0 });
        if (spaceId === 'sp_disabled' || spaceId === 'sp_missing') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: { code: spaceId === 'sp_disabled' ? 'BILLING_DISABLED' : 'NOT_FOUND' } }));
          return;
        }
        return ok({ accountId: 'acc_1', balanceCents: 4200, currency: 'USD', quotaLimitCents: 10000, usedThisPeriodCents: 800, status: 'active' });
      }
      if (req.method === 'GET' && parsed.pathname === '/api/v1/billing/ledger') {
        return ok({ items: [{ id: 'led_1', kind: 'topup', amountCents: 5000, balanceAfterCents: 5000 }], total: 1, limit: 20, offset: 0 });
      }
      if (req.method === 'POST' && parsed.pathname === '/api/v1/spaces/sp_p2/sessions/import') {
        uploadedBundle = body;
        return ok({ sessionId: 'ses_cloud_p2', bundleId: 'bnd_1', importedEventCount: 1, importedAttachmentCount: 0 }, 201);
      }
      if (req.method === 'POST' && parsed.pathname === '/api/v1/spaces/sp_p2/sessions/ses_cloud_p2/export') {
        return ok({
          bundleId: 'bnd_1',
          bundleVersion: '1.0',
          spaceId: 'sp_p2',
          sessionId: 'ses_cloud_p2',
          bundleSha256: uploadedBundle.bundleSha256,
          manifest: uploadedBundle.manifest,
          eventsCodec: 'gzip',
          eventsGzipBase64: uploadedBundle.eventsGzipBase64,
          blobs: uploadedBundle.blobs,
        });
      }
      res.writeHead(404);
      res.end(JSON.stringify({ ok: false }));
    });

    await new Promise((resolve) => cloudServer.listen(0, '127.0.0.1', resolve));
    const port = /** @type {import('node:net').AddressInfo} */ (cloudServer.address()).port;
    const serverOrigin = `http://127.0.0.1:${port}`;

    const createTestSocket = () => {
      const sock = new (require('node:events'))();
      /** @type {any} */ (sock).send = () => {};
      /** @type {any} */ (sock).close = () => {};
      setTimeout(() => sock.emit('open'), 1);
      return sock;
    };
    const openExternal = async (/** @type {string} */ url) => {
      openedUrls.push(url);
      const parsed = new URL(url);
      const redirectUri = parsed.searchParams.get('redirect_uri');
      const state = parsed.searchParams.get('state');
      assert.ok(parsed.pathname.endsWith('/api/v1/auth/external/github/start'));
      assert.equal(parsed.searchParams.get('redirect'), 'true');
      const cb = await fetch(`${redirectUri}?code=gh-one-time-code&state=${encodeURIComponent(state || '')}`);
      assert.equal(cb.status, 200);
      return true;
    };

    const runtime = createCloudRuntime({
      userDataDir,
      dshHome,
      officialServerOrigin: serverOrigin,
      safeStorage: createFakeSafeStorage(),
      workspaceAuthority: createWorkspaceAuthority({ userDataDir }),
      openExternal,
      socketFactory: createTestSocket,
    });
    const importRuntime = createCloudRuntime({
      userDataDir: importUserDataDir,
      dshHome: importHome,
      officialServerOrigin: serverOrigin,
      safeStorage: createFakeSafeStorage(),
      workspaceAuthority: createWorkspaceAuthority({ userDataDir: importUserDataDir }),
      openExternal,
      socketFactory: createTestSocket,
    });

    try {
      await runtime.start();
      await importRuntime.start();

      const providers = await runtime.listAuthProviders({ serverOrigin });
      assert.equal(providers.providers.length, 1);
      assert.equal(providers.providers[0].id, 'github');

      const signedIn = await runtime.signInExternalOAuth({ provider: 'github', serverOrigin });
      assert.equal(signedIn.signedIn, true);
      assert.equal(signedIn.user?.email, 'gh@example.com');
      assert.equal(openedUrls.length, 1);

      const billing = await runtime.getBillingSummary({ spaceId: 'sp_p2' });
      assert.equal(billing.balanceCents, 4200);
      assert.equal(billing.usedThisPeriodCents, 800);
      assert.equal(billing.items.length, 1);
      assert.equal(billing.subscription, null);
      const partial = await runtime.getBillingSummary({ spaceId: 'sp_partial' });
      assert.equal(partial.balanceCents, 0);
      assert.equal(partial.usedThisPeriodCents, null);
      assert.equal(partial.quotaLimitCents, undefined);
      assert.equal(partial.status, '');
      const disabled = await runtime.getBillingSummary({ spaceId: 'sp_disabled' });
      assert.deepEqual(disabled, { ok: false, enabled: false, code: 'BILLING_DISABLED' });
      await assert.rejects(runtime.getBillingSummary({ spaceId: 'sp_missing' }), { code: 'NOT_FOUND' });

      const exported = await runtime.exportSessionToCloud({ sessionId: 'ses_local_p2', spaceId: 'sp_p2' });
      assert.equal(exported.ok, true);
      assert.equal(exported.sessionId, 'ses_cloud_p2');
      assert.ok(uploadedBundle);

      const importSignedIn = await importRuntime.signInExternalOAuth({ provider: 'github', serverOrigin });
      assert.equal(importSignedIn.signedIn, true);

      const imported = await importRuntime.importSessionFromCloud({
        spaceId: 'sp_p2',
        sessionId: 'ses_cloud_p2',
      });
      assert.equal(imported.ok, true);
      assert.equal(imported.eventCount, 1);
      assert.ok(fs.existsSync(imported.sessionPath));
      assert.ok(path.resolve(imported.sessionPath).startsWith(path.resolve(importHome) + path.sep));
    } finally {
      await importRuntime.stop();
      await runtime.stop();
      await new Promise((resolve) => cloudServer.close(resolve));
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});

test('the previous Wisle host stays official only for the built-in service', () => {
  const { resolveSessionServerMode } = require('./official-origin');
  const previous = 'https://whaleisle.net';
  assert.equal(resolveSessionServerMode(previous, 'https://wisle.net'), 'official');
  assert.equal(resolveSessionServerMode(previous, 'https://custom.example'), 'self-hosted');
  assert.equal(resolveSessionServerMode(previous, ''), 'self-hosted');
});

test('cloud-runtime defaults to https://wisle.net, migrates stale prefs, supports officialServerOrigin override, fails fast on unreachable OAuth, cancels pending flow, and sanitizes Chinese registration username', async () => {
  await withOwnedTempDir('wisle-cloud-ux-', async (tmpDir) => {
    const staleDir = path.join(tmpDir, 'stale-pref');
    fs.mkdirSync(staleDir, { recursive: true });
    fs.writeFileSync(
      path.join(staleDir, 'cloud-server.json'),
      JSON.stringify({ mode: 'official', serverOrigin: 'https://cloud.wisle.ai' }),
      'utf8',
    );

    let openExternalCount = 0;
    const staleRuntime = createCloudRuntime({
      userDataDir: staleDir,
      safeStorage: createFakeSafeStorage(),
      workspaceAuthority: createWorkspaceAuthority({ userDataDir: staleDir }),
      openExternal: async () => { openExternalCount += 1; return true; },
    });
    await staleRuntime.start();
    const migrated = staleRuntime.getState();
    assert.equal(migrated.serverMode, 'official');
    assert.equal(migrated.serverOrigin, 'https://wisle.net');
    assert.equal(migrated.officialAvailable, true);
    assert.equal(migrated.signInPending, false);
    await staleRuntime.stop();

    const emptySelfDir = path.join(tmpDir, 'empty-self-pref');
    fs.mkdirSync(emptySelfDir, { recursive: true });
    fs.writeFileSync(
      path.join(emptySelfDir, 'cloud-server.json'),
      JSON.stringify({ mode: 'self-hosted', serverOrigin: '' }),
      'utf8',
    );
    const emptySelfRuntime = createCloudRuntime({
      userDataDir: emptySelfDir,
      safeStorage: createFakeSafeStorage(),
      workspaceAuthority: createWorkspaceAuthority({ userDataDir: emptySelfDir }),
      openExternal: async () => true,
    });
    await emptySelfRuntime.start();
    assert.equal(emptySelfRuntime.getState().serverMode, 'official');
    assert.equal(emptySelfRuntime.getState().serverOrigin, 'https://wisle.net');
    await emptySelfRuntime.stop();

    const freshDir = path.join(tmpDir, 'fresh');
    fs.mkdirSync(freshDir, { recursive: true });
    /** @type {any} */
    let registeredBody = null;
    const probeServer = http.createServer(async (req, res) => {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      const raw = req.method === 'POST'
        ? /** @type {string} */ (await readBodyLimited(req, 1024 * 1024, { res }))
        : '';
      const body = raw ? JSON.parse(raw) : {};
      const ok = (/** @type {any} */ data, /** @type {number} */ status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data }));
      };
      if (parsed.pathname === '/api/v1/server-info') {
        return ok({ serverId: 'srv_ux', serverMode: 'self-hosted', serverName: 'UX Test Node', oauth: { enabled: false } });
      }
      if (req.method === 'POST' && parsed.pathname === '/api/v1/auth/register') {
        registeredBody = body;
        return ok({
          tokenType: 'Bearer',
          accessToken: 'jwt-cn-user',
          refreshToken: 'ref-cn-user',
          expiresInSec: 3600,
          user: { id: 'u_cn', email: body.email, username: body.username, displayName: body.displayName },
          defaultSpace: { id: 'sp_cn', name: 'Personal', role: 'owner' },
        }, 201);
      }
      if (req.method === 'POST' && parsed.pathname === '/api/v1/devices/register') {
        return ok({ deviceId: body.deviceId || 'dev_cn', deviceSecret: 'sec_cn', serverId: 'srv_ux' }, 201);
      }
      res.writeHead(404).end();
    });
    await new Promise((resolve) => probeServer.listen(0, '127.0.0.1', resolve));
    const port = /** @type {import('node:net').AddressInfo} */ (probeServer.address()).port;
    const serverOrigin = `http://127.0.0.1:${port}`;

    // Find a closed port to test fast-fail unreachable probe
    const closedProbe = http.createServer();
    await new Promise((resolve) => closedProbe.listen(0, '127.0.0.1', resolve));
    const deadPort = /** @type {import('node:net').AddressInfo} */ (closedProbe.address()).port;
    await new Promise((resolve) => closedProbe.close(resolve));
    const deadOrigin = `http://127.0.0.1:${deadPort}`;

    const runtime = createCloudRuntime({
      userDataDir: freshDir,
      officialServerOrigin: '',
      safeStorage: createFakeSafeStorage(),
      workspaceAuthority: createWorkspaceAuthority({ userDataDir: freshDir }),
      openExternal: async () => { openExternalCount += 1; return true; },
      socketFactory: () => {
        const sock = new (require('node:events'))();
        /** @type {any} */ (sock).send = () => {};
        /** @type {any} */ (sock).close = () => {};
        setTimeout(() => sock.emit('open'), 1);
        return sock;
      },
    });
    await runtime.start();
    try {
      // Blank origin fails fast without calling openExternal
      await assert.rejects(() => runtime.signInOAuth({}), (/** @type {any} */ err) => err?.code === 'SERVER_ORIGIN_REQUIRED');
      assert.equal(openExternalCount, 0);

      // setServer({ verify: true }) fails fast on dead port
      await assert.rejects(
        () => runtime.setServer({ mode: 'self-hosted', serverOrigin: deadOrigin, verify: true }),
        (/** @type {any} */ err) => err?.code === 'SERVER_UNREACHABLE',
      );

      // signInOAuth fails fast before opening browser on unreachable server
      await assert.rejects(() => runtime.signInOAuth({ serverOrigin: deadOrigin }), (/** @type {any} */ err) => err?.code === 'SERVER_UNREACHABLE');
      assert.equal(openExternalCount, 0);

      // Verify reachable server & cancelSignIn works cleanly
      const verified = await runtime.setServer({ mode: 'self-hosted', serverOrigin, verify: true });
      assert.equal(verified.serverInfo?.serverName, 'UX Test Node');
      const cancelled = await runtime.cancelSignIn();
      assert.equal(cancelled.signInPending, false);
      assert.equal(runtime.getState().signInPending, false);

      // Chinese displayName registration produces valid ASCII username and keeps raw Chinese displayName
      const regRes = await runtime.signInPassword({
        email: '中文名@example.com',
        password: 'Password123!',
        displayName: '鲸屿用户',
        register: true,
        serverOrigin,
      });
      assert.equal(regRes.signedIn, true);
      assert.equal(regRes.user?.displayName, '鲸屿用户');
      assert.match(String(registeredBody?.username || ''), /^[a-zA-Z0-9._-]+$/);
      assert.equal(registeredBody?.displayName, '鲸屿用户');
    } finally {
      await runtime.stop();
      await new Promise((resolve) => probeServer.close(resolve));
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});

test('cloud-runtime signOut emits signed-out state and drains proxy WebSocket before remote logout teardown', async () => {
  await withOwnedTempDir('wisle-cloud-signout-drain-', async (freshDir) => {
    /** @type {string[]} */
    const sequence = [];
    const server = http.createServer(async (req, res) => {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      const ok = (/** @type {any} */ data, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data }));
      };
      if (req.method === 'GET' && parsed.pathname === '/api/v1/server-info') {
        return ok({ serverId: 'srv_so', serverMode: 'self-hosted', displayName: 'SignOut Drain Node' });
      }
      if (req.method === 'POST' && parsed.pathname === '/api/v1/auth/login') {
        return ok({
          tokenType: 'Bearer',
          accessToken: 'jwt-so-user',
          refreshToken: 'ref-so-user',
          expiresInSec: 3600,
          user: { id: 'u_so', email: 'so@example.com', displayName: 'SignOut User' },
          defaultSpace: { id: 'sp_so', name: 'SO Space', role: 'owner' },
        });
      }
      if (req.method === 'POST' && parsed.pathname === '/api/v1/devices/register') {
        return ok({ deviceId: 'dev_so', deviceSecret: 'sec_so', serverId: 'srv_so' }, 201);
      }
      if (req.method === 'POST' && parsed.pathname === '/api/v1/auth/logout') {
        sequence.push('http:logout');
        return ok({ loggedOut: true });
      }
      res.writeHead(404).end();
    });

    server.on('upgrade', (req, socket) => {
      if (!String(req.url || '').startsWith('/spaces/sp_so/api/remote.mux')) {
        socket.destroy();
        return;
      }
      const key = String(req.headers['sec-websocket-key'] || '');
      const accept = crypto
        .createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: wisle.v1\r\n\r\n`,
      );
      socket.on('data', (chunk) => {
        if ((chunk[0] & 0x0f) === 0x08) {
          socket.end(Buffer.from([0x88, 0x02, 0x03, 0xe8]));
        }
      });
      socket.once('error', () => {
        if (!socket.destroyed) socket.destroy();
      });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
    const serverOrigin = `http://127.0.0.1:${port}`;

    const runtime = createCloudRuntime({
      userDataDir: freshDir,
      officialServerOrigin: '',
      safeStorage: createFakeSafeStorage(),
      workspaceAuthority: createWorkspaceAuthority({ userDataDir: freshDir }),
      socketFactory: () => {
        const sock = new (require('node:events'))();
        /** @type {any} */ (sock).send = () => {};
        /** @type {any} */ (sock).close = () => {};
        setTimeout(() => sock.emit('open'), 1);
        return sock;
      },
    });
    await runtime.start();
    try {
      const signedIn = await runtime.signInPassword({
        email: 'so@example.com',
        password: 'Password123!',
        serverOrigin,
      });
      assert.equal(signedIn.signedIn, true);
      assert.ok(signedIn.proxyBaseUrl);

      const wsUrl = `${signedIn.proxyBaseUrl.replace(/^http:/, 'ws:')}/sp_so/spaces/sp_so/api/remote.mux`;
      /** @type {unknown[]} */
      const wsErrors = [];
      let wsCloseInfo = null;
      const ws = new WebSocket(wsUrl, ['wisle.v1']);
      const wsClosedPromise = new Promise((resolve) => {
        ws.addEventListener('error', (err) => wsErrors.push(err));
        ws.addEventListener('close', (evt) => {
          wsCloseInfo = { code: evt.code, wasClean: evt.wasClean };
          sequence.push(`ws:closed:${evt.code}:${evt.wasClean}`);
          resolve(undefined);
        });
      });
      await new Promise((resolve, reject) => {
        ws.addEventListener('open', () => resolve(undefined), { once: true });
        ws.addEventListener('error', reject, { once: true });
      });

      const unsub = runtime.onStateChanged((st) => {
        if (!st.signedIn) {
          sequence.push(`state:signedOut:${st.proxyBaseUrl === null}`);
          if (ws.readyState === WebSocket.OPEN) {
            ws.close(1000, 'detachMux');
          }
        }
      });

      const signedOut = await runtime.signOut();
      unsub();
      await wsClosedPromise;

      assert.equal(signedOut.signedIn, false);
      assert.equal(signedOut.proxyBaseUrl, null);
      assert.equal(wsErrors.length, 0);
      assert.deepEqual(wsCloseInfo, { code: 1000, wasClean: true });
      const idxState = sequence.indexOf('state:signedOut:true');
      const idxWs = sequence.indexOf('ws:closed:1000:true');
      const idxLogout = sequence.indexOf('http:logout');
      assert.ok(idxState >= 0, `Expected signedOut event, got ${JSON.stringify(sequence)}`);
      assert.ok(idxWs > idxState, `Expected ws close after signedOut event, got ${JSON.stringify(sequence)}`);
      assert.ok(idxLogout > idxWs, `Expected remote logout after ws drain, got ${JSON.stringify(sequence)}`);
    } finally {
      await runtime.stop();
      await new Promise((resolve) => server.close(resolve));
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});

test('cloud-runtime subscription system normalizes billing subscription, redeems codes, and updates space sandboxMachineSize', async () => {
  await withOwnedTempDir('wisle-cloud-sub-', async (tmpDir) => {
    let activeSubscription = {
      subscriptionId: 'sub_free',
      ownerUserId: 'u_sub',
      planId: 'free',
      planName: 'Free',
      status: 'active',
      billingCycle: 'monthly',
      source: 'default',
      includedComputeMinutes: 0,
      usedComputeMinutes: 0,
      remainingComputeMinutes: 0,
      currentPeriodStartMs: null,
      currentPeriodEndMs: null,
      activeSandboxes: 0,
      maxConcurrentSandboxes: 0,
      allowedMachineSizes: [],
      defaultMachineSize: null,
      sandboxDiskGb: 0,
      bundleStorageGb: 0,
      allowCloudSandbox: false,
      allowHandoff: false,
      allowBundleSync: false,
      maxSyncedCredentials: 10,
      enforcementEnabled: true,
    };
    let spaces = [
      {
        id: 'sp_sub',
        name: 'Sub Workspace',
        ownerUserId: 'u_sub',
        role: 'owner',
        sandboxMachineSize: 's_1c2g',
        sandboxMachineSizeExplicit: false,
        sandboxConfigAllowed: false,
      },
      { id: 'sp_legacy', name: 'Legacy Space', role: 'member' },
    ];
    /** @type {any[]} */
    const apiRequests = [];
    /** @type {(() => void) | null} */
    let releaseDelayedSandboxPatch = null;
    /** @type {'arm' | (() => void) | null} */
    let holdNextAuthMe = null;
    /** @type {any[] | null} */
    let holdNextAuthMeSpaces = null;
    let failNextDevices = false;

    const cloudServer = http.createServer(async (req, res) => {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      const raw = req.method === 'POST' || req.method === 'PATCH'
        ? /** @type {string} */ (await readBodyLimited(req, 1024 * 1024, { res }))
        : '';
      const body = raw ? JSON.parse(raw) : {};
      apiRequests.push({ method: req.method, path: parsed.pathname, body });
      const ok = (/** @type {any} */ data, /** @type {number} */ status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data }));
      };

      if (req.method === 'GET' && parsed.pathname === '/api/v1/server-info') {
        return ok({ serverId: 'srv_sub', serverMode: 'official' });
      }
      if (req.method === 'POST' && parsed.pathname === '/api/v1/auth/login') {
        return ok({
          tokenType: 'Bearer',
          accessToken: 'jwt-sub',
          refreshToken: 'ref-sub',
          expiresInSec: 3600,
          user: { id: 'u_sub', email: 'sub@example.com', displayName: 'Sub User' },
          spaces,
          defaultSpace: spaces[0],
        });
      }
      if (req.method === 'GET' && parsed.pathname === '/api/v1/auth/me') {
        if (holdNextAuthMe === 'arm') {
          const overrideSpaces = holdNextAuthMeSpaces;
          holdNextAuthMeSpaces = null;
          await new Promise((resolve) => {
            holdNextAuthMe = resolve;
          });
          if (overrideSpaces) {
            return ok({
              user: { id: 'u_sub', email: 'sub@example.com', displayName: 'Sub User' },
              spaces: overrideSpaces,
              activeSpace: overrideSpaces[0],
            });
          }
        }
        return ok({
          user: { id: 'u_sub', email: 'sub@example.com', displayName: 'Sub User' },
          spaces,
          activeSpace: spaces[0],
        });
      }
      if (req.method === 'GET' && parsed.pathname === '/api/v1/devices') {
        if (failNextDevices) {
          failNextDevices = false;
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: { code: 'DEVICES_DOWN', message: 'Devices temporarily unavailable' } }));
          return;
        }
        return ok({ items: [] });
      }
      if (req.method === 'POST' && parsed.pathname === '/api/v1/devices/register') {
        return ok({ deviceId: body.deviceId || 'dev_sub', deviceSecret: 'sec_sub', serverId: 'srv_sub' }, 201);
      }
      if (req.method === 'POST' && parsed.pathname === '/api/v1/auth/logout') {
        return ok({ loggedOut: true });
      }
      if (req.method === 'GET' && parsed.pathname === '/api/v1/billing/account') {
        return ok({
          accountId: 'acc_sub',
          balanceCents: 990,
          currency: 'USD',
          quotaLimitCents: null,
          usedThisPeriodCents: 0,
          status: 'active',
          subscription: activeSubscription,
        });
      }
      if (req.method === 'GET' && parsed.pathname === '/api/v1/billing/ledger') {
        return ok({ items: [], total: 0, limit: 20, offset: 0 });
      }
      if (req.method === 'POST' && parsed.pathname === '/api/v1/billing/redeem') {
        if (body.code === 'BAD-CODE') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: { code: 'REDEMPTION_CODE_INVALID', message: 'Invalid redemption code' } }));
          return;
        }
        if (body.code === 'EMPTY-200') {
          return ok({});
        }
        if (body.code === 'MISSING-REDEMPTION') {
          return ok({ subscription: { subscriptionId: 'sub_1', planId: 'pro' } });
        }
        if (body.code === 'MISSING-SUBSCRIPTION-ID') {
          return ok({ subscription: { planId: 'pro' }, redemption: { id: 'red_1', planId: 'pro' } });
        }
        if (body.code === 'MISSING-REDEMPTION-ID') {
          return ok({ subscription: { subscriptionId: 'sub_1', planId: 'pro' }, redemption: { planId: 'pro' } });
        }
        if (body.code === 'INVALID-RED-PLAN') {
          return ok({ subscription: { subscriptionId: 'sub_1', planId: 'pro' }, redemption: { id: 'red_1', planId: 'free', action: 'activate' } });
        }
        if (body.code === 'MISMATCHED-PLAN') {
          return ok({ subscription: { subscriptionId: 'sub_1', planId: 'free' }, redemption: { id: 'red_1', planId: 'max', action: 'upgrade' } });
        }
        if (body.code === 'INVALID-ACTION') {
          return ok({ subscription: { subscriptionId: 'sub_1', planId: 'pro' }, redemption: { id: 'red_1', planId: 'pro', action: 'grant' } });
        }
        if (body.code === 'STRING-BOOL-FLAG') {
          return ok({ subscription: { subscriptionId: 'sub_1', planId: 'pro', allowCloudSandbox: 'true' }, redemption: { id: 'red_1', planId: 'pro', action: 'activate' } });
        }
        if (body.code === 'NEGATIVE-MINUTES') {
          return ok({ subscription: { subscriptionId: 'sub_1', planId: 'pro', remainingComputeMinutes: -5 }, redemption: { id: 'red_1', planId: 'pro', action: 'activate' } });
        }
        if (body.code === 'STRING-MINUTES') {
          return ok({ subscription: { subscriptionId: 'sub_1', planId: 'pro', includedComputeMinutes: '18000' }, redemption: { id: 'red_1', planId: 'pro', action: 'activate', grantedMinutes: 18000, durationDays: 30 } });
        }
        if (body.code === 'TRIMMED-PLAN') {
          return ok({
            subscription: { ...activeSubscription, planId: ' PRO ' },
            redemption: { id: 'red_1', planId: ' PRO ', action: 'activate', grantedMinutes: 18000, durationDays: 30 },
          });
        }
        if (body.code === 'MIXED-CASE-ACTION') {
          return ok({
            subscription: { ...activeSubscription, planId: 'pro' },
            redemption: { id: 'red_1', planId: 'pro', action: 'Activate', grantedMinutes: 18000, durationDays: 30 },
          });
        }
        if (body.code === 'STRING-GRANTED-MINUTES') {
          return ok({
            subscription: { ...activeSubscription, planId: 'pro' },
            redemption: { id: 'red_1', planId: 'pro', action: 'activate', grantedMinutes: '18000', durationDays: 30 },
          });
        }
        if (body.code === 'ZERO-DURATION-DAYS') {
          return ok({
            subscription: { ...activeSubscription, planId: 'pro' },
            redemption: { id: 'red_1', planId: 'pro', action: 'activate', grantedMinutes: 18000, durationDays: 0 },
          });
        }
        if (body.code === 'MISSING-ENFORCEMENT-BOOL') {
          const { enforcementEnabled: _omit, ...withoutBool } = activeSubscription;
          return ok({
            subscription: { ...withoutBool, planId: 'pro' },
            redemption: { id: 'red_1', planId: 'pro', action: 'activate', grantedMinutes: 18000, durationDays: 30 },
          });
        }
        if (body.code === 'MISSING-USED-MINUTES') {
          const { usedComputeMinutes: _omit, ...withoutMin } = activeSubscription;
          return ok({
            subscription: { ...withoutMin, planId: 'pro' },
            redemption: { id: 'red_1', planId: 'pro', action: 'activate', grantedMinutes: 18000, durationDays: 30 },
          });
        }
        if (body.code === 'WHITESPACE-SUB-ID') {
          return ok({
            subscription: { ...activeSubscription, subscriptionId: ' sub_1 ', planId: 'pro' },
            redemption: { id: 'red_1', planId: 'pro', action: 'activate', grantedMinutes: 18000, durationDays: 30 },
          });
        }
        if (body.code === 'WHITESPACE-RED-ID') {
          return ok({
            subscription: { ...activeSubscription, planId: 'pro' },
            redemption: { id: ' red_1 ', planId: 'pro', action: 'activate', grantedMinutes: 18000, durationDays: 30 },
          });
        }
        spaces = spaces.map((sp) => (sp.id === 'sp_sub' ? { ...sp, sandboxConfigAllowed: true } : sp));
        activeSubscription = {
          ...activeSubscription,
          subscriptionId: 'sub_pro',
          planId: 'pro',
          planName: 'Pro',
          source: 'redemption',
          includedComputeMinutes: 18000,
          usedComputeMinutes: 0,
          remainingComputeMinutes: 18000,
          currentPeriodStartMs: 1700000000000,
          currentPeriodEndMs: 1702592000000,
          maxConcurrentSandboxes: 1,
          allowedMachineSizes: ['s_1c2g', 'm_2c4g'],
          defaultMachineSize: 's_1c2g',
          sandboxDiskGb: 20,
          bundleStorageGb: 5,
          allowCloudSandbox: true,
          allowHandoff: true,
          allowBundleSync: true,
          maxSyncedCredentials: 100,
        };
        return ok({
          subscription: activeSubscription,
          redemption: {
            id: 'red_1',
            code: body.code,
            planId: 'pro',
            action: 'activate',
            grantedMinutes: 18000,
            durationDays: 30,
          },
        });
      }
      if (req.method === 'PATCH' && parsed.pathname === '/api/v1/spaces/sp_sub/sandbox-config') {
        if (req.headers['x-test-empty'] === '1') {
          return ok({});
        }
        if (spaces[0].sandboxMachineSize === 'trigger-invalid-200') {
          return ok({});
        }
        if (spaces[0].sandboxMachineSize === 'trigger-wrong-id') {
          return ok({ id: 'sp_other', sandboxMachineSize: body.machineSize, sandboxMachineSizeExplicit: true, sandboxConfigAllowed: true, ownerUserId: 'u_sub' });
        }
        if (spaces[0].sandboxMachineSize === 'trigger-array-size') {
          return ok({ id: 'sp_sub', sandboxMachineSize: [body.machineSize], sandboxMachineSizeExplicit: true, sandboxConfigAllowed: true, ownerUserId: 'u_sub' });
        }
        if (spaces[0].sandboxMachineSize === 'trigger-whitespace-size') {
          return ok({ id: 'sp_sub', sandboxMachineSize: ` ${body.machineSize} `, sandboxMachineSizeExplicit: true, sandboxConfigAllowed: true, ownerUserId: 'u_sub' });
        }
        if (spaces[0].sandboxMachineSize === 'trigger-string-allowed') {
          return ok({ id: 'sp_sub', sandboxMachineSize: body.machineSize, sandboxMachineSizeExplicit: true, sandboxConfigAllowed: 'true', ownerUserId: 'u_sub' });
        }
        if (spaces[0].sandboxMachineSize === 'trigger-string-explicit') {
          return ok({ id: 'sp_sub', sandboxMachineSize: body.machineSize, sandboxMachineSizeExplicit: 'false', sandboxConfigAllowed: true, ownerUserId: 'u_sub' });
        }
        if (spaces[0].sandboxMachineSize === 'trigger-bad-owner') {
          return ok({ id: 'sp_sub', sandboxMachineSize: body.machineSize, sandboxMachineSizeExplicit: true, sandboxConfigAllowed: true, ownerUserId: 123 });
        }
        if (spaces[0].sandboxMachineSize === 'trigger-missing-explicit') {
          return ok({ id: 'sp_sub', sandboxMachineSize: body.machineSize, sandboxConfigAllowed: true, ownerUserId: 'u_sub' });
        }
        if (spaces[0].sandboxMachineSize === 'trigger-missing-allowed') {
          return ok({ id: 'sp_sub', sandboxMachineSize: body.machineSize, sandboxMachineSizeExplicit: true, ownerUserId: 'u_sub' });
        }
        if (spaces[0].sandboxMachineSize === 'trigger-missing-owner') {
          return ok({ id: 'sp_sub', sandboxMachineSize: body.machineSize, sandboxMachineSizeExplicit: true, sandboxConfigAllowed: true });
        }
        if (spaces[0].sandboxMachineSize === 'trigger-null-allowed') {
          return ok({ id: 'sp_sub', sandboxMachineSize: body.machineSize, sandboxMachineSizeExplicit: true, sandboxConfigAllowed: null, ownerUserId: null });
        }
        if (spaces[0].sandboxMachineSize === 'trigger-malformed-space-wrap') {
          return ok({ id: 'sp_sub', sandboxMachineSize: body.machineSize, sandboxMachineSizeExplicit: true, sandboxConfigAllowed: true, ownerUserId: 'u_sub', space: 'bad' });
        }
        if (spaces[0].sandboxMachineSize === 'trigger-whitespace-owner') {
          return ok({ id: 'sp_sub', sandboxMachineSize: body.machineSize, sandboxMachineSizeExplicit: true, sandboxConfigAllowed: true, ownerUserId: ' usr_a ' });
        }
        if (spaces[0].sandboxMachineSize === 'trigger-null-owner-ok') {
          return ok({ id: 'sp_sub', sandboxMachineSize: body.machineSize, sandboxMachineSizeExplicit: true, sandboxConfigAllowed: true, ownerUserId: null });
        }
        if (spaces[0].sandboxMachineSize === 'trigger-delay') {
          await new Promise((resolve) => { releaseDelayedSandboxPatch = resolve; });
        }
        spaces = spaces.map((sp) => (sp.id === 'sp_sub'
          ? { ...sp, sandboxMachineSize: body.machineSize, sandboxMachineSizeExplicit: true }
          : sp));
        return ok(spaces[0]);
      }
      res.writeHead(404).end();
    });

    await new Promise((resolve) => cloudServer.listen(0, '127.0.0.1', resolve));
    const port = /** @type {import('node:net').AddressInfo} */ (cloudServer.address()).port;
    const serverOrigin = `http://127.0.0.1:${port}`;

    const runtime = createCloudRuntime({
      userDataDir: tmpDir,
      officialServerOrigin: serverOrigin,
      safeStorage: createFakeSafeStorage(),
      workspaceAuthority: createWorkspaceAuthority({ userDataDir: tmpDir }),
    });
    /** @type {any[]} */
    const stateEvents = [];
    const unsub = runtime.onStateChanged((snap) => stateEvents.push(snap));

    try {
      await runtime.start();
      const signedIn = await runtime.signInPassword({ email: 'sub@example.com', password: 'pw', serverOrigin });
      assert.equal(signedIn.spaces.length, 2);
      assert.equal(signedIn.spaces[0].sandboxMachineSize, 's_1c2g');
      assert.equal(signedIn.spaces[0].sandboxConfigAllowed, false);
      assert.equal(signedIn.spaces[1].sandboxMachineSize, 's_1c2g');
      assert.equal(signedIn.spaces[1].sandboxConfigAllowed, null);

      const initialBill = await runtime.getBillingSummary({ spaceId: 'sp_sub' });
      assert.equal(initialBill.subscription?.planId, 'free');
      assert.equal(initialBill.subscription?.enforcementEnabled, true);
      assert.equal(initialBill.subscription?.includedComputeMinutes, 0);

      await assert.rejects(
        () => runtime.redeemSubscriptionCode({ code: 'bad-code', spaceId: 'sp_sub' }),
        (/** @type {any} */ err) => err?.code === 'REDEMPTION_CODE_INVALID',
      );
      assert.equal(apiRequests.at(-1)?.body.code, 'BAD-CODE');

      // P2-5: HTTP 200 missing/empty/partial/type-invalid receipt must throw INVALID_RESPONSE
      for (const badCode of [
        'empty-200',
        'missing-redemption',
        'missing-subscription-id',
        'missing-redemption-id',
        'invalid-red-plan',
        'mismatched-plan',
        'invalid-action',
        'string-bool-flag',
        'negative-minutes',
        'string-minutes',
        'trimmed-plan',
        'mixed-case-action',
        'string-granted-minutes',
        'zero-duration-days',
        'missing-enforcement-bool',
        'missing-used-minutes',
        'whitespace-sub-id',
        'whitespace-red-id',
      ]) {
        await assert.rejects(
          () => runtime.redeemSubscriptionCode({ code: badCode }),
          (/** @type {any} */ err) => err?.code === 'INVALID_RESPONSE',
        );
      }

      // P2-2: Start an older listDevices /auth/me (seeing Free sandboxConfigAllowed: false), redeem Pro first, then release stale /auth/me
      holdNextAuthMe = 'arm';
      holdNextAuthMeSpaces = JSON.parse(JSON.stringify(spaces));
      const stalePreRedeemDevicesPromise = runtime.listDevices();
      while (typeof holdNextAuthMe !== 'function') {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const releaseStalePreRedeemMe = holdNextAuthMe;
      holdNextAuthMe = null;

      // P2-4 & P2-3: omitting spaceId preserves personal redemption semantics and refreshes spaces/sandboxConfigAllowed
      const redeemed = await runtime.redeemSubscriptionCode({ code: ' wisle-pro-2026 ' });
      assert.equal(redeemed.ok, true);
      assert.equal(redeemed.subscription?.planId, 'pro');
      assert.equal(redeemed.subscription?.remainingComputeMinutes, 18000);
      assert.equal(redeemed.redemption?.id, 'red_1');
      const redeemReq = apiRequests.filter((r) => r.path === '/api/v1/billing/redeem').at(-1);
      assert.equal(redeemReq?.body.code, 'WISLE-PRO-2026');
      assert.equal('spaceId' in (redeemReq?.body || {}), false);
      assert.equal(runtime.getState().spaces[0].sandboxConfigAllowed, true);
      assert.equal(stateEvents.at(-1)?.spaces[0].sandboxConfigAllowed, true);

      // Delayed pre-redeem listDevices /auth/me MUST NOT overwrite newer redeemed spaces due to profileSyncSeq
      releaseStalePreRedeemMe();
      await stalePreRedeemDevicesPromise;
      assert.equal(runtime.getState().spaces[0].sandboxConfigAllowed, true);

      // listDevices also syncs updated space fields & emits stateChanged when spaces change
      spaces = spaces.map((sp) => (sp.id === 'sp_legacy' ? { ...sp, sandboxConfigAllowed: false } : sp));
      await runtime.listDevices();
      assert.equal(runtime.getState().spaces[1].sandboxConfigAllowed, false);

      // P2-2 decoupled listDevices: devices endpoint failure still preserves /auth/me spaces sync & throws original error
      spaces = spaces.map((sp) => (sp.id === 'sp_legacy' ? { ...sp, sandboxConfigAllowed: true } : sp));
      failNextDevices = true;
      await assert.rejects(
        () => runtime.listDevices(),
        (/** @type {any} */ err) => err?.code === 'DEVICES_DOWN',
      );
      assert.equal(runtime.getState().spaces[1].sandboxConfigAllowed, true);

      const afterBill = await runtime.getBillingSummary({ spaceId: 'sp_sub' });
      assert.equal(afterBill.subscription?.planId, 'pro');
      assert.equal(afterBill.subscription?.maxConcurrentSandboxes, 1);

      await assert.rejects(
        () => runtime.setSpaceSandboxConfig({ spaceId: 'sp_sub', machineSize: /** @type {any} */ ('xl_8c16g') }),
        (/** @type {any} */ err) => err?.code === 'VALIDATION_ERROR',
      );

      // P2-5: invalid HTTP 200 sandbox-config receipt rejects with INVALID_RESPONSE without updating spaces
      const eventsBeforeBadPatch = stateEvents.length;
      for (const badMarker of [
        'trigger-invalid-200',
        'trigger-wrong-id',
        'trigger-array-size',
        'trigger-whitespace-size',
        'trigger-string-allowed',
        'trigger-string-explicit',
        'trigger-bad-owner',
        'trigger-missing-explicit',
        'trigger-missing-allowed',
        'trigger-missing-owner',
        'trigger-null-allowed',
        'trigger-malformed-space-wrap',
        'trigger-whitespace-owner',
      ]) {
        spaces[0].sandboxMachineSize = badMarker;
        await assert.rejects(
          () => runtime.setSpaceSandboxConfig({ spaceId: 'sp_sub', machineSize: 'm_2c4g' }),
          (/** @type {any} */ err) => err?.code === 'INVALID_RESPONSE',
        );
      }
      assert.equal(stateEvents.length, eventsBeforeBadPatch);
      assert.equal(runtime.getState().spaces[0].sandboxMachineSize, 's_1c2g');

      // Explicit ownerUserId: null remains valid while non-null IDs forbid surrounding whitespace
      spaces[0].sandboxMachineSize = 'trigger-null-owner-ok';
      const nullOwnerRes = await runtime.setSpaceSandboxConfig({ spaceId: 'sp_sub', machineSize: 's_1c2g' });
      assert.equal(nullOwnerRes.ok, true);
      assert.equal(nullOwnerRes.space.ownerUserId, null);

      spaces[0].sandboxMachineSize = 's_1c2g';
      const updatedSpace = await runtime.setSpaceSandboxConfig({ spaceId: 'sp_sub', machineSize: 'm_2c4g' });
      assert.equal(updatedSpace.ok, true);
      assert.equal(updatedSpace.sandboxMachineSize, 'm_2c4g');
      assert.equal(runtime.getState().spaces[0].sandboxMachineSize, 'm_2c4g');
      assert.equal(stateEvents.at(-1)?.spaces[0].sandboxMachineSize, 'm_2c4g');

      // P1-1 & P1-2: stale in-flight sandbox-config AND delayed listDevices /auth/me completing after signOut
      holdNextAuthMe = 'arm';
      const slowDevicesPromise = runtime.listDevices();
      while (typeof holdNextAuthMe !== 'function') {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const releaseMe = holdNextAuthMe;
      holdNextAuthMe = null;
      spaces[0].sandboxMachineSize = 'trigger-delay';
      const delayedPatchPromise = runtime.setSpaceSandboxConfig({ spaceId: 'sp_sub', machineSize: 's_1c2g' });
      while (!releaseDelayedSandboxPatch) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await runtime.signOut();
      const eventsAfterSignOut = stateEvents.length;
      releaseMe();
      await slowDevicesPromise;
      releaseDelayedSandboxPatch();
      await assert.rejects(
        () => delayedPatchPromise,
        (/** @type {any} */ err) => err?.code === 'CLOUD_SESSION_CHANGED',
      );
      assert.equal(runtime.getState().signedIn, false);
      assert.equal(runtime.getState().spaces.length, 0);
      assert.equal(stateEvents.length, eventsAfterSignOut);
    } finally {
      unsub();
      await runtime.stop();
      await new Promise((resolve) => cloudServer.close(resolve));
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});

test('cloud-runtime enforces auth attempt generation across password override, /me, /server-info preflight, and external OAuth', async () => {
  await withOwnedTempDir('wisle-cloud-oauth-token-', async (tmpDir) => {
    /** @type {(() => void) | null} */
    let releaseServerInfoA = null;
    /** @type {(() => void) | null} */
    let resolveServerInfoHitA = null;
    const serverInfoHitA = new Promise((resolve) => { resolveServerInfoHitA = () => resolve(undefined); });
    let gateServerInfoA = false;

    /** @type {(() => void) | null} */
    let releaseMeA = null;
    /** @type {(() => void) | null} */
    let resolveMeHitA = null;
    const meHitA = new Promise((resolve) => { resolveMeHitA = () => resolve(undefined); });
    let gateMeA = false;

    const serverA = http.createServer(async (req, res) => {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      const ok = (/** @type {any} */ data) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data }));
      };
      if (req.method === 'GET' && parsed.pathname === '/api/v1/server-info') {
        if (gateServerInfoA) {
          resolveServerInfoHitA?.();
          await new Promise((resolve) => { releaseServerInfoA = () => resolve(undefined); });
        }
        return ok({ serverId: 'srv_a', serverMode: 'self-hosted', displayName: 'Node A', oauth: { enabled: true } });
      }
      if (req.method === 'POST' && parsed.pathname === '/api/v1/auth/oauth/token') {
        return ok({ tokenType: 'Bearer', accessToken: 'jwt-a', expiresInSec: 3600 });
      }
      if (req.method === 'GET' && parsed.pathname === '/api/v1/auth/me') {
        if (gateMeA) {
          resolveMeHitA?.();
          await new Promise((resolve) => { releaseMeA = () => resolve(undefined); });
        }
        return ok({ user: { id: 'u_a', email: 'a@example.com' }, spaces: [{ id: 'sp_a', name: 'Space A' }] });
      }
      if (req.method === 'POST' && parsed.pathname === '/api/v1/devices/register') {
        return ok({ deviceId: 'dev_a', deviceSecret: 'sec_a', serverId: 'srv_a' });
      }
      res.writeHead(404).end();
    });

    const serverB = http.createServer((req, res) => {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      const ok = (/** @type {any} */ data) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data }));
      };
      if (req.method === 'GET' && parsed.pathname === '/api/v1/server-info') {
        return ok({ serverId: 'srv_b', serverMode: 'self-hosted', displayName: 'Node B', oauth: { enabled: true } });
      }
      if (req.method === 'POST' && parsed.pathname === '/api/v1/auth/login') {
        return ok({
          tokenType: 'Bearer',
          accessToken: 'jwt-b',
          refreshToken: 'ref-b',
          expiresInSec: 3600,
          user: { id: 'u_b', email: 'b@example.com' },
          defaultSpace: { id: 'sp_b', name: 'Space B', role: 'owner' },
        });
      }
      if (req.method === 'POST' && parsed.pathname === '/api/v1/devices/register') {
        return ok({ deviceId: 'dev_b', deviceSecret: 'sec_b', serverId: 'srv_b' });
      }
      res.writeHead(404).end();
    });

    await new Promise((resolve) => serverA.listen(0, '127.0.0.1', resolve));
    await new Promise((resolve) => serverB.listen(0, '127.0.0.1', resolve));
    const originA = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (serverA.address()).port}`;
    const originB = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (serverB.address()).port}`;

    let openCount = 0;
    let completeNextOpen = false;
    /** @type {string | null} */
    let lastOpenedUrl = null;
    const runtime = createCloudRuntime({
      userDataDir: tmpDir,
      officialServerOrigin: originA,
      safeStorage: createFakeSafeStorage(),
      workspaceAuthority: createWorkspaceAuthority({ userDataDir: tmpDir }),
      openExternal: async (url) => {
        openCount += 1;
        lastOpenedUrl = url;
        if (completeNextOpen) {
          completeNextOpen = false;
          const parsed = new URL(url);
          const cb = new URL(parsed.searchParams.get('redirect_uri') || '');
          cb.searchParams.set('code', 'oauth-code-a');
          cb.searchParams.set('state', parsed.searchParams.get('state') || '');
          void fetch(cb.toString()).catch(() => undefined);
        }
        return true;
      },
      webSocketFactory: () => {
        const sock = new (require('node:events'))();
        /** @type {any} */ (sock).send = () => {};
        /** @type {any} */ (sock).close = () => {};
        setTimeout(() => sock.emit('open'), 1);
        return sock;
      },
    });
    await runtime.start();
    try {
      const waitForPending = async (/** @type {string} */ expectedUrlPart) => {
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline) {
          const st = runtime.getState();
          if (st.signInPending && typeof st.authorizeUrl === 'string' && st.authorizeUrl.includes(expectedUrlPart)) {
            return st;
          }
          await new Promise((r) => setTimeout(r, 5));
        }
        throw new Error(`Timed out waiting for signInPending (${expectedUrlPart}), state=${JSON.stringify(runtime.getState())}`);
      };

      // 1) Switching server during /server-info preflight aborts stale OAuth before openExternal runs.
      gateServerInfoA = true;
      const preflightSignIn = runtime.signInOAuth({ serverOrigin: originA });
      preflightSignIn.catch(() => undefined);
      await serverInfoHitA;
      assert.equal(openCount, 0);
      await runtime.setServer({ mode: 'self-hosted', serverOrigin: originB, verify: true });
      gateServerInfoA = false;
      releaseServerInfoA?.();
      await assert.rejects(() => preflightSignIn, (/** @type {any} */ err) => err?.code === 'OAUTH_CANCELLED');
      assert.equal(openCount, 0);
      assert.equal(runtime.getState().serverOrigin, originB);

      // 2) Switching server while /me is still pending keeps signInPending true until commit and discards late A profile.
      gateMeA = true;
      completeNextOpen = true;
      const meRaceSignIn = runtime.signInOAuth({ serverOrigin: originA });
      meRaceSignIn.catch(() => undefined);
      await meHitA;
      assert.equal(runtime.getState().signInPending, true);
      assert.equal(runtime.getState().signedIn, false);
      await runtime.setServer({ mode: 'self-hosted', serverOrigin: originB, verify: true });
      assert.equal(runtime.getState().signInPending, false);
      gateMeA = false;
      releaseMeA?.();
      await assert.rejects(() => meRaceSignIn, (/** @type {any} */ err) => err?.code === 'OAUTH_CANCELLED');
      assert.equal(runtime.getState().signedIn, false);
      assert.equal(runtime.getState().user, null);
      assert.equal(runtime.getState().serverOrigin, originB);

      // 3) Submitting password sign-in on B while A OAuth waits supersedes A and rejects late callback.
      const pendingOAuthA = runtime.signInOAuth({ serverOrigin: originA });
      pendingOAuthA.catch(() => undefined);
      await waitForPending('/auth/authorize');
      const staleAuthUrl = new URL(lastOpenedUrl || '');
      const pwSignedIn = await runtime.signInPassword({
        email: 'b@example.com',
        password: 'Password123!',
        serverOrigin: originB,
      });
      assert.equal(pwSignedIn.signedIn, true);
      assert.equal(pwSignedIn.user?.id, 'u_b');
      assert.equal(pwSignedIn.serverOrigin, originB);
      const probe = await runtime.setServer({ mode: 'self-hosted', serverOrigin: originA, verify: true });
      assert.equal(probe.serverOrigin, originB);
      assert.equal(probe.user.id, 'u_b');
      assert.equal(probe.serverInfo.serverId, pwSignedIn.serverInfo.serverId);
      assert.notEqual(probe.probedServerInfo.serverId, probe.serverInfo.serverId);
      assert.equal(pwSignedIn.signInPending, false);
      await assert.rejects(() => pendingOAuthA, (/** @type {any} */ err) => err?.code === 'OAUTH_CANCELLED');

      const staleCb = new URL(staleAuthUrl.searchParams.get('redirect_uri') || '');
      staleCb.searchParams.set('code', 'stale-code-a');
      staleCb.searchParams.set('state', staleAuthUrl.searchParams.get('state') || '');
      await fetch(staleCb.toString()).catch(() => undefined);
      assert.equal(runtime.getState().user?.id, 'u_b');
      assert.equal(runtime.getState().serverOrigin, originB);

      await runtime.signOut();

      // 4) External OAuth enters signInPending with authorizeUrl and cancels cleanly.
      const extSignIn = runtime.signInExternalOAuth({ provider: 'github', serverOrigin: originA });
      extSignIn.catch(() => undefined);
      const extState = await waitForPending('/api/v1/auth/external/github/start');
      assert.equal(extState.signInPending, true);
      const extCancelled = await runtime.cancelSignIn();
      assert.equal(extCancelled.signInPending, false);
      assert.equal(extCancelled.authorizeUrl, null);
      await assert.rejects(() => extSignIn, (/** @type {any} */ err) => err?.code === 'OAUTH_CANCELLED');
    } finally {
      releaseServerInfoA?.();
      releaseMeA?.();
      await runtime.stop();
      await new Promise((resolve) => serverA.close(resolve));
      await new Promise((resolve) => serverB.close(resolve));
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});

test('cloudRuntime recovers broken(unauthorized) device via explicit repairDevice and reconnects tunnel', async () => {
  await withOwnedTempDir('wisle-cloud-repair-rt-', async (tmpDir) => {
    let registerCalls = 0;
    const server = http.createServer(async (req, res) => {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      const ok = (/** @type {any} */ data) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data }));
      };
      if (req.method === 'GET' && parsed.pathname === '/api/v1/server-info') {
        return ok({ serverId: 'srv_repair', displayName: 'Repair Cloud', oauth: { enabled: true } });
      }
      if (req.method === 'POST' && parsed.pathname === '/api/v1/auth/login') {
        return ok({
          accessToken: 'tok_repair_1',
          refreshToken: 'ref_repair_1',
          expiresInSec: 3600,
          user: { id: 'u_repair', email: 'repair@example.com', username: 'repair', displayName: 'Repair User', avatarUrl: null },
          spaces: [{ id: 'sp_repair', name: 'Repair Space', role: 'owner' }],
          defaultSpace: { id: 'sp_repair', name: 'Repair Space', role: 'owner' },
        });
      }
      if (req.method === 'POST' && parsed.pathname === '/api/v1/devices/register') {
        registerCalls += 1;
        return ok({
          deviceId: `dev_repair_${registerCalls}`,
          deviceSecret: `dsec_repair_${registerCalls}`,
          serverId: 'srv_repair',
        });
      }
      res.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;

    /** @type {any[]} */
    const sockets = [];
    const runtime = createCloudRuntime({
      userDataDir: tmpDir,
      officialServerOrigin: origin,
      safeStorage: createFakeSafeStorage(),
      workspaceAuthority: createWorkspaceAuthority({ userDataDir: tmpDir }),
      webSocketFactory: (_url, opts) => {
        const sock = new (require('node:events'))();
        /** @type {any} */ (sock).headers = opts.headers;
        /** @type {any} */ (sock).readyState = 1;
        /** @type {any} */ (sock).send = (/** @type {string} */ raw) => {
          const frame = JSON.parse(raw);
          if (frame.type === 'device.hello') {
            if (frame.deviceSecret === 'dsec_repair_1') {
              sock.emit('message', JSON.stringify({ type: 'device.hello_error', code: 'UNAUTHORIZED', message: 'stale secret' }));
              sock.emit('close', 4001, 'unauthorized');
            } else {
              sock.emit('message', JSON.stringify({ type: 'device.hello_ack', deviceId: frame.deviceId }));
            }
          }
        };
        /** @type {any} */ (sock).close = () => {};
        sockets.push(sock);
        setTimeout(() => sock.emit('open'), 1);
        return sock;
      },
    });
    await runtime.start();
    try {
      await runtime.signInPassword({ email: 'repair@example.com', password: 'Password123!', serverOrigin: origin });
      await new Promise((r) => setTimeout(r, 25));

      const brokenState = runtime.getState();
      assert.equal(brokenState.deviceState.state, 'broken');
      assert.equal(brokenState.deviceState.reason, 'unauthorized');
      assert.equal(brokenState.tunnelConnected, false);

      await assert.rejects(
        () => runtime.repairDevice({ spaceId: 'sp_repair', confirmed: false }),
        (/** @type {any} */ err) => err?.code === 'CONFIRMATION_REQUIRED',
      );

      const repairedState = await runtime.repairDevice({ spaceId: 'sp_repair', confirmed: true });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(repairedState.deviceState.state, 'active');
      assert.equal(repairedState.deviceState.deviceId, 'dev_repair_2');
      assert.equal(runtime.getState().tunnelConnected, true);
      assert.equal(registerCalls, 2);
    } finally {
      await runtime.stop();
      await new Promise((resolve) => server.close(resolve));
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});

test('resetTrustAfterTamper surfaces macOS rebrand key mismatch dialog and exits lockedToEnforce after native approval', async () => {
  await withOwnedTempDir('wisle-cloud-reset-trust-', async (tmpDir) => {
    const legacyStorage = {
      isEncryptionAvailable: () => true,
      encryptString: (/** @type {string} */ text) => Buffer.from(`legacy:${text}`, 'utf8'),
      decryptString: (/** @type {Buffer} */ buf) => {
        const text = buf.toString('utf8');
        if (!text.startsWith('legacy:')) throw new Error('legacy key mismatch');
        return text.slice(7);
      },
    };
    const currentStorage = createFakeSafeStorage();

    // Seed sealed trust under legacy key so currentStorage sees seal-decrypt-failed / lockedToEnforce
    const legacyTrust = createDeviceTrustManager({
      userDataDir: tmpDir,
      safeStorage: legacyStorage,
      confirmNative: async () => true,
    });
    legacyTrust.ensureInitialized();

    /** @type {Array<Record<string, any>>} */
    const prompts = [];
    let approve = false;
    const runtime = createCloudRuntime({
      userDataDir: tmpDir,
      safeStorage: currentStorage,
      workspaceAuthority: createWorkspaceAuthority({ userDataDir: tmpDir }),
      presentNativeMessageBox: async (opts) => {
        prompts.push(opts);
        return { response: approve ? 1 : 0 };
      },
    });

    try {
      const lockedState = runtime.getState();
      assert.equal(lockedState.trustMode.lockedToEnforce, true);
      assert.equal(lockedState.trustMode.tamperDetected, true);

      // Declining native dialog keeps lockedToEnforce intact
      approve = false;
      await assert.rejects(
        () => runtime.resetTrustAfterTamper({ reason: 'macos-rebrand-key-mismatch' }),
        (/** @type {any} */ err) => err?.code === 'NATIVE_CONFIRMATION_REQUIRED',
      );
      assert.equal(prompts.length, 1);
      assert.equal(prompts[0].defaultId, 0);
      assert.equal(prompts[0].cancelId, 0);
      assert.match(String(prompts[0].message), /Wisle/);
      assert.match(String(prompts[0].detail), /device-trust\.json\.seal|钥匙串/);
      assert.equal(runtime.getState().trustMode.lockedToEnforce, true);

      // Approving native dialog resets seal under currentStorage and clears lockedToEnforce
      approve = true;
      const recovered = await runtime.resetTrustAfterTamper({ reason: 'macos-rebrand-key-mismatch' });
      assert.equal(recovered.trustMode.lockedToEnforce, false);
      assert.equal(recovered.trustMode.tamperDetected, false);
      assert.equal(recovered.trustMode.sealIntact, true);
      assert.equal(recovered.trustMode.effectiveMode, 'enforce');
    } finally {
      await runtime.stop();
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});

test('cloudRuntime retries startup transient 5xx/network failures bound to sessionEpoch and cancels retry on signOut', async () => {
  await withOwnedTempDir('wisle-cloud-startup-retry-', async (tmpDir) => {
    const EventEmitter = require('node:events');
    let failStartupRequests = true;
    let meHits = 0;
    let registerHits = 0;

    const server = http.createServer((req, res) => {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      const ok = (/** @type {any} */ data, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data }));
      };
      if (req.method === 'GET' && parsed.pathname === '/api/v1/auth/me') {
        meHits += 1;
        if (failStartupRequests) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: { code: 'SERVICE_UNAVAILABLE', message: 'booting' } }));
          return;
        }
        return ok({
          user: { id: 'u_boot', email: 'boot@example.com', displayName: 'Boot User' },
          spaces: [{ id: 'sp_boot', name: 'Boot Space', role: 'owner' }],
          activeSpace: { id: 'sp_boot', name: 'Boot Space', role: 'owner' },
        });
      }
      if (req.method === 'POST' && parsed.pathname === '/api/v1/devices/register') {
        registerHits += 1;
        if (failStartupRequests) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: { code: 'SERVICE_UNAVAILABLE', message: 'booting' } }));
          return;
        }
        return ok({ deviceId: `dev_boot_${registerHits}`, deviceSecret: `sec_boot_${registerHits}`, serverId: 'srv_boot' }, 201);
      }
      if (req.method === 'POST' && parsed.pathname === '/api/v1/auth/logout') {
        return ok({ loggedOut: true });
      }
      res.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;

    const safeStorage = createFakeSafeStorage();
    const { createCloudSessionStore } = require('./session-store');
    const seedStore = createCloudSessionStore({ userDataDir: tmpDir, safeStorage });
    seedStore.save({
      serverOrigin: origin,
      userId: 'u_boot',
      email: 'boot@example.com',
      displayName: 'Boot User',
      accessToken: 'tok_boot',
      refreshToken: 'ref_boot',
      expiresAtMs: Date.now() + 3_600_000,
      activeSpaceId: '',
    });

    const runtime = createCloudRuntime({
      userDataDir: tmpDir,
      officialServerOrigin: origin,
      safeStorage,
      workspaceAuthority: createWorkspaceAuthority({ userDataDir: tmpDir }),
      startupRetryBaseMs: 25,
      startupRetryMaxMs: 60,
      webSocketFactory: () => {
        const ws = new EventEmitter();
        /** @type {any} */ (ws).readyState = 1;
        /** @type {any} */ (ws).send = () => {};
        /** @type {any} */ (ws).close = () => ws.emit('close', 1000, 'closed');
        /** @type {any} */ (ws).terminate = () => { /** @type {any} */ (ws).readyState = 3; };
        setImmediate(() => {
          ws.emit('open');
          ws.emit('message', JSON.stringify({ type: 'device.hello_ack' }));
        });
        return ws;
      },
    });

    try {
      const initial = await runtime.start();
      assert.equal(initial.signedIn, true);
      assert.equal(initial.deviceState.state, DEVICE_STATES.UNPAIRED);
      assert.equal(initial.tunnelConnected, false);

      // Flip server healthy and wait for sessionEpoch-bound startup retry to recover automatically.
      failStartupRequests = false;
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && !runtime.getState().tunnelConnected) {
        await new Promise((r) => setTimeout(r, 15));
      }
      const recovered = runtime.getState();
      assert.equal(recovered.activeSpaceId, 'sp_boot');
      assert.equal(recovered.deviceState.state, DEVICE_STATES.ACTIVE);
      assert.equal(recovered.tunnelConnected, true);
      assert.equal(recovered.tunnelState, 'connected');
      assert.ok(meHits >= 2);
      assert.ok(registerHits >= 1);

      // Second runtime instance: signOut while startup retry is pending must cancel retry cleanly.
      await runtime.stop();
      fs.rmSync(path.join(tmpDir, 'cloud-devices.json'), { force: true });
      failStartupRequests = true;
      const hitsBeforeSecondStart = registerHits;
      const runtime2 = createCloudRuntime({
        userDataDir: tmpDir,
        officialServerOrigin: origin,
        safeStorage,
        workspaceAuthority: createWorkspaceAuthority({ userDataDir: tmpDir }),
        startupRetryBaseMs: 40,
        startupRetryMaxMs: 80,
      });
      try {
        await runtime2.start();
        // The restored space lets startup try device registration even while /me returns 503.
        assert.equal(runtime2.getState().activeSpaceId, 'sp_boot');
        assert.equal(registerHits, hitsBeforeSecondStart + 1);
        const hitsBeforeSignOut = { meHits, registerHits };
        await runtime2.signOut();
        failStartupRequests = false;
        await new Promise((r) => setTimeout(r, 90));
        assert.equal(runtime2.getState().signedIn, false);
        assert.deepEqual({ meHits, registerHits }, hitsBeforeSignOut, 'signOut must cancel pending startup retry');
      } finally {
        await runtime2.stop();
      }
    } finally {
      await runtime.stop();
      await new Promise((resolve) => {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        server.close(resolve);
      });
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});

test('cloudRuntime reconnect() and handleSystemResume() recover active/unpaired tunnels while strictly preserving security gates', async () => {
  await withOwnedTempDir('wisle-cloud-reconnect-resume-', async (tmpDir) => {
    const EventEmitter = require('node:events');
    let meCalls = 0;
    let registerCalls = 0;
    let failFirstRegister = true;

    const server = http.createServer((req, res) => {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      const ok = (/** @type {any} */ data, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data }));
      };
      if (req.method === 'GET' && parsed.pathname === '/api/v1/server-info') {
        return ok({ serverId: 'srv_rec', displayName: 'Reconnect Cloud' });
      }
      if (req.method === 'POST' && parsed.pathname === '/api/v1/auth/login') {
        return ok({
          accessToken: 'tok_rec',
          refreshToken: 'ref_rec',
          expiresInSec: 3600,
          user: { id: 'u_rec', email: 'rec@example.com', username: 'rec', displayName: 'Rec User', avatarUrl: null },
          spaces: [{ id: 'sp_rec', name: 'Rec Space', role: 'owner' }],
          defaultSpace: { id: 'sp_rec', name: 'Rec Space', role: 'owner' },
        });
      }
      if (req.method === 'GET' && parsed.pathname === '/api/v1/auth/me') {
        meCalls += 1;
        return ok({
          user: { id: 'u_rec', email: 'rec@example.com', username: 'rec', displayName: 'Rec User', avatarUrl: null },
          spaces: [{ id: 'sp_rec', name: 'Rec Space', role: 'owner' }],
          activeSpace: { id: 'sp_rec', name: 'Rec Space', role: 'owner' },
        });
      }
      if (req.method === 'POST' && parsed.pathname === '/api/v1/devices/register') {
        registerCalls += 1;
        if (failFirstRegister) {
          failFirstRegister = false;
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: { code: 'SERVICE_UNAVAILABLE', message: 'try later' } }));
          return;
        }
        return ok({ deviceId: `dev_rec_${registerCalls}`, deviceSecret: `sec_rec_${registerCalls}`, serverId: 'srv_rec' }, 201);
      }
      res.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;

    let clockMs = 1_750_000_000_000;
    /** @type {any[]} */
    const sockets = [];
    const runtime = createCloudRuntime({
      userDataDir: tmpDir,
      officialServerOrigin: origin,
      safeStorage: createFakeSafeStorage(),
      workspaceAuthority: createWorkspaceAuthority({ userDataDir: tmpDir }),
      now: () => clockMs,
      startupRetryBaseMs: 60_000,
      resumeThrottleMs: 2_000,
      tunnelOptions: { baseReconnectMs: 5_000, maxReconnectMs: 30_000 },
      webSocketFactory: () => {
        const ws = new EventEmitter();
        /** @type {any} */ (ws).readyState = 1;
        /** @type {any} */ (ws).terminated = false;
        /** @type {any} */ (ws).send = () => {};
        /** @type {any} */ (ws).close = (/** @type {number} */ code = 1000, /** @type {string} */ reason = '') => {
          /** @type {any} */ (ws).readyState = 3;
          ws.emit('close', code, Buffer.from(reason, 'utf8'));
        };
        /** @type {any} */ (ws).terminate = () => {
          /** @type {any} */ (ws).terminated = true;
          /** @type {any} */ (ws).readyState = 3;
        };
        sockets.push(ws);
        setImmediate(() => {
          if (/** @type {any} */ (ws).readyState === 1) {
            ws.emit('open');
            ws.emit('message', JSON.stringify({ type: 'device.hello_ack' }));
          }
        });
        return ws;
      },
    });

    try {
      await runtime.start();
      // 1) Initial sign-in hits transient 503 during device register -> unpaired; reconnect() recovers immediately.
      const afterSignIn = await runtime.signInPassword({ email: 'rec@example.com', password: 'pw', serverOrigin: origin });
      assert.equal(afterSignIn.deviceState.state, DEVICE_STATES.UNPAIRED);
      assert.equal(sockets.length, 0);

      const reconnected = await runtime.reconnect();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(reconnected.deviceState.state, DEVICE_STATES.ACTIVE);
      assert.equal(sockets.length, 1);
      assert.equal(runtime.getState().tunnelState, 'connected');
      assert.equal(runtime.getState().tunnelConnected, true);
      assert.equal(runtime.getState().tunnelError, '');
      assert.equal(runtime.getState().tunnelReconnectAttempt, 0);

      // 2) Put tunnel into backoff (4008) -> reconnect() resets backoff and opens a new socket immediately.
      sockets[0].close(4008, 'session replaced');
      assert.equal(runtime.getState().tunnelState, 'reconnecting');
      assert.equal(runtime.getState().tunnelError, 'session-replaced');
      assert.equal(runtime.getState().tunnelReconnectAttempt, 1);
      await runtime.reconnect();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sockets.length, 2);
      assert.equal(runtime.getState().tunnelState, 'connected');
      assert.equal(runtime.getState().tunnelReconnectAttempt, 0);

      // 3) handleSystemResume() forces reconnect on half-open socket and throttles duplicate unlock-screen within 2s.
      const meBeforeResume = meCalls;
      const firstResume = await runtime.handleSystemResume();
      assert.equal(firstResume.handled, true);
      assert.equal(sockets[1].terminated, true, 'resume must terminate potentially half-open socket');
      assert.equal(sockets.length, 3);
      assert.ok(meCalls > meBeforeResume);

      const throttledResume = await runtime.handleSystemResume();
      assert.equal(throttledResume.handled, false);
      assert.equal(throttledResume.throttled, true);
      assert.equal(sockets.length, 3);

      // Advancing clock past 2s allows next resume.
      clockMs += 2_500;
      const secondResume = await runtime.handleSystemResume();
      assert.equal(secondResume.handled, true);
      assert.equal(sockets.length, 4);

      // 4) Security gates: broken(unauthorized), stopped, tombstone, and corrupt-store MUST NEVER be bypassed by reconnect() or resume.
      runtime.deviceStore.markBroken({ serverOrigin: origin, spaceId: 'sp_rec', reason: 'unauthorized' });
      await assert.rejects(() => runtime.reconnect(), (/** @type {any} */ err) => err?.code === 'CONFIRMATION_REQUIRED');
      clockMs += 2_500;
      const resumeOnBroken = await runtime.handleSystemResume();
      assert.equal(resumeOnBroken.handled, false);
      assert.equal(resumeOnBroken.reason, DEVICE_STATES.BROKEN);
      assert.equal(sockets.length, 4);

      runtime.deviceStore.markStopped({ serverOrigin: origin, spaceId: 'sp_rec', reason: 'update-required', minClientVersion: '9.9.9' });
      await assert.rejects(() => runtime.reconnect(), (/** @type {any} */ err) => err?.code === 'INVALID_TRANSITION');

      runtime.deviceStore.markTombstone({ serverOrigin: origin, spaceId: 'sp_rec', reason: 'revoked' });
      await assert.rejects(() => runtime.reconnect(), (/** @type {any} */ err) => err?.code === 'DEVICE_TOMBSTONED');

      // Corrupt store file -> broken(corrupt-store) -> reconnect() rejects with CORRUPT_STORE.
      fs.writeFileSync(path.join(tmpDir, 'cloud-devices.json'), '{not-valid-json', 'utf8');
      await assert.rejects(() => runtime.reconnect(), (/** @type {any} */ err) => err?.code === 'CORRUPT_STORE');
    } finally {
      await runtime.stop();
      await new Promise((resolve) => {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        server.close(resolve);
      });
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});

test('cloud-runtime and cloud IPC reject payload.dshHome overrides on export/import and never read or write outside configured dshHome', async () => {
  await withOwnedTempDir('wisle-cloud-dshhome-guard-', async (tmpDir) => {
    const userDataDir = path.join(tmpDir, 'userdata');
    const allowedDshHome = path.join(tmpDir, 'allowed-dsh-home');
    const outsideImportDir = path.join(tmpDir, 'outside-import');
    const outsideExportDir = path.join(tmpDir, 'outside-export');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(allowedDshHome, { recursive: true });
    fs.mkdirSync(outsideImportDir, { recursive: true });
    fs.mkdirSync(outsideExportDir, { recursive: true });

    const { encodeSegment, encodeSessionLogZstd, packLocalSessionToBundle } = require('./portable-bundle');
    const { registerCloudIpc } = require('./cloud-ipc');
    const { IPC_CONTRACT } = require('../../shared/ipc-contract');

    // Create a session outside allowedDshHome to construct a valid inline bundle and test export isolation.
    const outsideSesDir = path.join(outsideExportDir, 'sessions', '_no-cwd', encodeSegment('ses_outside'));
    fs.mkdirSync(outsideSesDir, { recursive: true });
    fs.writeFileSync(
      path.join(outsideSesDir, 'session.v4.jsonl.zstd'),
      encodeSessionLogZstd(
        JSON.stringify({ type: 'session', version: 4, id: 'ses_outside', createdAt: 1700000100000, isSeeded: false, delegationDepth: 0 }),
        `${JSON.stringify({ type: 'session/title', seq: 0, time: 1700000101000, data: { title: 'Outside Session' } })}\n`,
      ),
    );
    const validBundle = packLocalSessionToBundle({
      dshHome: outsideExportDir,
      sessionId: 'ses_outside',
      spaceId: 'sp_guard',
    });

    const runtime = createCloudRuntime({
      userDataDir,
      dshHome: allowedDshHome,
      safeStorage: createFakeSafeStorage(),
      workspaceAuthority: createWorkspaceAuthority({ userDataDir }),
      openExternal: async () => true,
    });

    /** @type {Map<string, Function>} */
    const handlers = new Map();
    const unsubscribe = registerCloudIpc({
      cloudRuntime: runtime,
      registerChannel: ({ channel, handler }) => handlers.set(channel, handler),
    });

    const importContract = IPC_CONTRACT.find((row) => row.channel === 'shell:cloud-session-import' && row.kind === 'invoke');
    const exportContract = IPC_CONTRACT.find((row) => row.channel === 'shell:cloud-session-export' && row.kind === 'invoke');
    assert.ok(importContract?.validate, 'shell:cloud-session-import validator must exist');
    assert.ok(exportContract?.validate, 'shell:cloud-session-export validator must exist');

    const importHandler = handlers.get('shell:cloud-session-import');
    const exportHandler = handlers.get('shell:cloud-session-export');
    assert.ok(importHandler && exportHandler);

    try {
      await runtime.start();
      assert.equal(runtime.getState().signedIn, false);

      // 1) IPC contract validator rejects dshHome (string and non-string) and inline bundle.
      for (const badDshHome of [outsideImportDir, '', null, 123, [outsideImportDir], { path: outsideImportDir }]) {
        assert.throws(
          () => importContract.validate?.([{ bundle: validBundle, dshHome: badDshHome, localSessionId: 'inert_traversal_test', compression: 'none' }]),
          (/** @type {any} */ err) => err?.code === 'VALIDATION_ERROR',
        );
        assert.throws(
          () => exportContract.validate?.([{ sessionId: 'ses_outside', spaceId: 'sp_guard', dshHome: badDshHome }]),
          (/** @type {any} */ err) => err?.code === 'VALIDATION_ERROR',
        );
      }
      assert.throws(
        () => importContract.validate?.([{ bundle: validBundle }]),
        (/** @type {any} */ err) => err?.code === 'VALIDATION_ERROR',
      );

      // 2) IPC handler rejects dshHome and inline bundle even if called directly without ipc-register.
      await assert.rejects(
        () => importHandler({}, { bundle: validBundle, dshHome: outsideImportDir, localSessionId: 'inert_traversal_test', compression: 'none' }),
        (/** @type {any} */ err) => err?.code === 'VALIDATION_ERROR',
      );
      await assert.rejects(
        () => importHandler({}, { bundle: validBundle }),
        (/** @type {any} */ err) => err?.code === 'VALIDATION_ERROR',
      );
      await assert.rejects(
        () => exportHandler({}, { sessionId: 'ses_outside', spaceId: 'sp_guard', dshHome: outsideExportDir }),
        (/** @type {any} */ err) => err?.code === 'VALIDATION_ERROR',
      );

      // 3) Direct runtime calls reject payload.dshHome (string and non-string) even when signed out with inline bundle.
      for (const badDshHome of [outsideImportDir, '', null, [outsideImportDir], { path: outsideImportDir }]) {
        await assert.rejects(
          () => runtime.importSessionFromCloud({
            bundle: validBundle,
            dshHome: badDshHome,
            localSessionId: 'inert_traversal_test',
            compression: 'none',
          }),
          (/** @type {any} */ err) => err?.code === 'VALIDATION_ERROR',
        );
        await assert.rejects(
          () => runtime.exportSessionToCloud({
            sessionId: 'ses_outside',
            spaceId: 'sp_guard',
            dshHome: badDshHome,
          }),
          (/** @type {any} */ err) => err?.code === 'VALIDATION_ERROR',
        );
      }

      // Verify neither outsideImportDir nor allowedDshHome received any written files.
      assert.deepEqual(fs.readdirSync(outsideImportDir), []);
      assert.deepEqual(fs.readdirSync(allowedDshHome), []);
    } finally {
      unsubscribe();
      await runtime.stop();
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});

test('handoff build commands enforce strict allowlist and native confirmation', async () => {
  const { parseSafeBuildCommand, runLocalBuildCommand } = require('./cloud-api');
  const { performHandoffToLocal, runNativeTrustDialog } = require('./cloud-handoff');
  const handoffSnapshot = require('./handoff-snapshot');

  await withOwnedTempDir('wisle-handoff-build-allowlist-', async (tmpDir) => {
    const sourceRepo = path.join(tmpDir, 'source');
    const targetRepo = path.join(tmpDir, 'target');
    fs.mkdirSync(sourceRepo, { recursive: true });
    fs.mkdirSync(targetRepo, { recursive: true });

    git(sourceRepo, ['init']);
    git(sourceRepo, ['config', 'core.autocrlf', 'false']);
    git(sourceRepo, ['config', 'user.email', 'test@example.com']);
    git(sourceRepo, ['config', 'user.name', 'Test User']);
    fs.writeFileSync(path.join(sourceRepo, 'index.js'), 'module.exports = 1;\n', 'utf8');
    git(sourceRepo, ['add', '.']);
    git(sourceRepo, ['commit', '-m', 'init']);
    execFileSync('git', ['clone', '--quiet', '-c', 'core.autocrlf=false', sourceRepo, targetRepo]);
    git(targetRepo, ['config', 'core.autocrlf', 'false']);
    fs.writeFileSync(path.join(sourceRepo, 'index.js'), 'module.exports = 2;\n', 'utf8');

    const authority = createWorkspaceAuthority({ workspace: sourceRepo, extraWorkspaces: [targetRepo] });
    const captured = await handoffSnapshot.captureSnapshot({
      repoPath: sourceRepo,
      snapshotId: 'snap-verify-1',
      workspaceAuthority: authority,
    });
    const envelope = JSON.stringify({
      format: 'wisle-git-pack-v1',
      snapshotId: captured.snapshotId,
      refName: captured.refName,
      baseSha: captured.baseSha,
      snapshotCommitSha: captured.snapshotCommitSha,
      bundleSha256: captured.bundleSha256,
      fingerprint: captured.fingerprint,
      packBase64: captured.packBuffer.toString('base64'),
    });
    const baseCommitSha = captured.baseSha || 'unborn';
    const stageBundleSha256 = crypto.createHash('sha256').update(
      JSON.stringify({
        baseCommitSha,
        patchPayload: envelope,
        untrackedFiles: [],
      }),
      'utf8',
    ).digest('hex');
    const remoteSnapshot = {
      baseCommitSha,
      patchPayload: envelope,
      bundleSha256: stageBundleSha256,
      untrackedFiles: [],
    };

    const disallowedCommands = [
      'sh -c "echo INERT_CONTROL"',
      '/bin/dash -c "echo INERT_DASH_BYPASS"',
      '/usr/bin/env sh -c "echo INERT_HANDOFF_BYPASS"',
      'zsh -c "echo bypass"',
      'fish -c "echo bypass"',
      'ksh -c "echo bypass"',
      'pwsh -Command "echo bypass"',
      'wsl.exe echo bypass',
      'sudo npm test',
      'xargs echo',
      'node -e "console.log(1)"',
      `"${process.execPath}" -e "console.log(1)"`,
      '/usr/bin/npm --version',
      'npm.cmd --version',
      'gradle.bat --version',
      'npm exec -- sh',
      'pnpm dlx cowsay',
      'yarn explore pkg',
      'npm --script-shell=/bin/sh test',
      'make --eval="$(shell id)"',
      'go test -exec=/bin/sh ./...',
      'cmake -P evil.cmake',
      'npm "unterminated',
    ];
    for (const cmd of disallowedCommands) {
      assert.throws(
        () => parseSafeBuildCommand(cmd),
        (/** @type {any} */ err) => err?.code === 'VALIDATION_ERROR',
        `expected parseSafeBuildCommand to reject: ${cmd}`,
      );
      await assert.rejects(
        () => runLocalBuildCommand(targetRepo, cmd),
        (/** @type {any} */ err) => err?.code === 'VALIDATION_ERROR',
        `expected runLocalBuildCommand to reject: ${cmd}`,
      );
    }

    for (const allowed of [
      'npm --version',
      'pnpm test',
      'yarn build',
      'cargo.exe test',
      'go test ./...',
      'dotnet build',
      'mvn test',
      'gradle test',
      'make test',
      'cmake --build .',
      'pytest -q',
    ]) {
      const parsed = parseSafeBuildCommand(allowed);
      assert.ok(parsed.command.length > 0);
    }

    let fetchCount = 0;
    const baseCtx = {
      session: { serverOrigin: 'https://cloud.example', accessToken: 'tok-verify', userId: 'u_verify', sessionEpoch: 1 },
      sessionEpoch: 1,
      authority,
      apiClient: {
        fetchHandoff: async () => {
          fetchCount += 1;
          return remoteSnapshot;
        },
      },
      trackTask: () => () => {},
    };

    // Bypass 1: unconfirmed performHandoffToLocal with /usr/bin/env sh must be rejected before fetch.
    await assert.rejects(
      () => performHandoffToLocal(baseCtx, {
        spaceId: 'sp_verify',
        sessionId: 'sess_verify',
        snapshotId: 'snap-verify-1',
        targetRepoPath: targetRepo,
        runBuildCommand: '/usr/bin/env sh -c "echo INERT_HANDOFF_BYPASS"',
      }),
      (/** @type {any} */ err) => err?.code === 'VALIDATION_ERROR',
    );
    assert.equal(fetchCount, 0);

    // Allowlisted command without confirmNative must fail closed with CLOUD_ACTION_DENIED.
    await assert.rejects(
      () => performHandoffToLocal(baseCtx, {
        spaceId: 'sp_verify',
        sessionId: 'sess_verify',
        snapshotId: 'snap-verify-1',
        targetRepoPath: targetRepo,
        runBuildCommand: 'npm --version',
      }),
      (/** @type {any} */ err) => err?.code === 'CLOUD_ACTION_DENIED',
    );
    assert.equal(fetchCount, 0);

    // Allowlisted command declined by native confirmation must fail closed with CLOUD_ACTION_DENIED.
    /** @type {any[]} */
    const dialogCalls = [];
    await assert.rejects(
      () => performHandoffToLocal({
        ...baseCtx,
        confirmNative: (prompt) => runNativeTrustDialog(async (opts) => {
          dialogCalls.push(opts);
          return { response: 0 };
        }, prompt),
      }, {
        spaceId: 'sp_verify',
        sessionId: 'sess_verify',
        snapshotId: 'snap-verify-1',
        targetRepoPath: targetRepo,
        runBuildCommand: 'npm --version',
      }),
      (/** @type {any} */ err) => err?.code === 'CLOUD_ACTION_DENIED',
    );
    assert.equal(dialogCalls.length, 1);
    assert.equal(dialogCalls[0].defaultId, 0);
    assert.equal(dialogCalls[0].cancelId, 0);
    assert.ok(String(dialogCalls[0].detail).includes(targetRepo));
    assert.ok(String(dialogCalls[0].detail).includes('npm --version'));

    // Reset targetRepo clean, then confirm handoff without runBuildCommand does not prompt.
    git(targetRepo, ['checkout', '--', '.']);
    let unexpectedPrompt = 0;
    const noBuild = await performHandoffToLocal({
      ...baseCtx,
      confirmNative: async () => {
        unexpectedPrompt += 1;
        return true;
      },
    }, {
      spaceId: 'sp_verify',
      sessionId: 'sess_verify',
      snapshotId: 'snap-verify-1',
      targetRepoPath: targetRepo,
    });
    assert.equal(noBuild.applied, true);
    assert.equal(noBuild.buildResult, null);
    assert.equal(unexpectedPrompt, 0);

    // Reset targetRepo clean, then allowlisted command succeeds after native confirmation is granted.
    git(targetRepo, ['checkout', '--', '.']);
    /** @type {any[]} */
    const approvedPrompts = [];
    const withBuild = await performHandoffToLocal({
      ...baseCtx,
      confirmNative: (prompt) => runNativeTrustDialog(async (opts) => {
        approvedPrompts.push(opts);
        return { response: 1 };
      }, prompt),
    }, {
      spaceId: 'sp_verify',
      sessionId: 'sess_verify',
      snapshotId: 'snap-verify-1',
      targetRepoPath: targetRepo,
      runBuildCommand: 'npm --version',
    });
    assert.equal(approvedPrompts.length, 1);
    assert.equal(withBuild.applied, true);
    assert.equal(withBuild.buildResult?.exitCode, 0);
    assert.match(withBuild.buildResult?.stdout || '', /\d+\.\d+/);
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});

test('warm cloudRuntime.getState() and burst of 50 inbound tunnel RPCs perform zero disk reads and zero keychain decrypts', async () => {
  await withOwnedTempDir('wisle-cloud-runtime-cache-', async (tmpDir) => {
    const ws = path.join(tmpDir, 'workspace');
    fs.mkdirSync(ws, { recursive: true });

    const server = http.createServer((req, res) => {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      const ok = (/** @type {any} */ body) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.method === 'GET' && parsed.pathname === '/api/v1/server-info') {
        return ok({ serverId: 'srv_cache', serverMode: 'self-hosted', displayName: 'Cache Node', oauth: { enabled: false } });
      }
      if (req.method === 'POST' && parsed.pathname === '/api/v1/auth/login') {
        return ok({
          tokenType: 'Bearer',
          accessToken: 'jwt-cache',
          refreshToken: 'ref-cache',
          expiresInSec: 3600,
          user: { id: 'u_cache', email: 'cache@example.com' },
          defaultSpace: { id: 'sp_cache', name: 'Cache Space', role: 'owner' },
        });
      }
      if (req.method === 'POST' && parsed.pathname === '/api/v1/devices/register') {
        return ok({ deviceId: 'dev_cache_1', deviceSecret: 'sec_cache_1', serverId: 'srv_cache' });
      }
      res.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;

    let decryptCalls = 0;
    const countingStorage = {
      isEncryptionAvailable: () => true,
      encryptString: (text) => Buffer.from(`dpapi:${text}`, 'utf8'),
      decryptString: (buffer) => {
        decryptCalls += 1;
        const raw = buffer.toString('utf8');
        if (!raw.startsWith('dpapi:')) throw new Error('corrupt ciphertext');
        return raw.slice('dpapi:'.length);
      },
    };

    /** @type {any[]} */
    const sentFrames = [];
    /** @type {any} */
    let activeSocket = null;
    const runtime = createCloudRuntime({
      userDataDir: tmpDir,
      officialServerOrigin: origin,
      safeStorage: countingStorage,
      workspaceAuthority: createWorkspaceAuthority({ workspace: ws }),
      confirmNative: async () => ({ approved: true }),
      webSocketFactory: () => {
        const sock = new (require('node:events'))();
        /** @type {any} */ (sock).readyState = 1;
        /** @type {any} */ (sock).send = (/** @type {string} */ raw) => {
          const frame = JSON.parse(raw);
          sentFrames.push(frame);
          if (frame.type === 'device.hello') {
            sock.emit('message', JSON.stringify({ type: 'device.hello_ack', deviceId: frame.deviceId }));
          }
        };
        /** @type {any} */ (sock).close = () => {};
        activeSocket = sock;
        setTimeout(() => sock.emit('open'), 1);
        return sock;
      },
    });
    await runtime.start();

    const origReadFileSync = fs.readFileSync;
    let readFileCalls = 0;
    fs.readFileSync = /** @type {typeof fs.readFileSync} */ ((...args) => {
      const target = String(args[0] || '');
      if (target.startsWith(tmpDir)) readFileCalls += 1;
      return origReadFileSync.apply(fs, args);
    });

    try {
      await runtime.signInPassword({ email: 'cache@example.com', password: 'Password123!', serverOrigin: origin });
      await new Promise((r) => setTimeout(r, 25));
      await runtime.setTrustMode({ mode: 'enforce' });

      // Warm up getState() and one inbound RPC.
      const warmState = runtime.getState();
      assert.equal(warmState.deviceState.state, 'active');
      assert.equal(warmState.tunnelConnected, true);

      const sendRpcAndWait = (/** @type {string} */ rpcId) => new Promise((resolve, reject) => {
        const deadline = Date.now() + 2000;
        const beforeLen = sentFrames.length;
        activeSocket.emit('message', JSON.stringify({
          type: 'rpc.request',
          rpcId,
          spaceId: 'sp_cache',
          actorUserId: 'u_cache',
          method: 'drive_status',
          params: {},
        }));
        const poll = () => {
          for (let i = beforeLen; i < sentFrames.length; i += 1) {
            if (sentFrames[i]?.rpcId === rpcId) {
              resolve(sentFrames[i]);
              return;
            }
          }
          if (Date.now() > deadline) {
            reject(new Error(`Timed out waiting for rpc response ${rpcId}`));
            return;
          }
          setTimeout(poll, 2);
        };
        poll();
      });

      const warmupRes = await sendRpcAndWait('rpc_warmup');
      assert.equal(warmupRes.type, 'rpc.response');

      // Steady-state getState() must perform 0 disk reads and 0 keychain decrypts.
      readFileCalls = 0;
      decryptCalls = 0;
      for (let i = 0; i < 10; i += 1) {
        const st = runtime.getState();
        assert.equal(st.deviceState.state, 'active');
        assert.equal(st.trustMode.sealIntact, true);
      }
      assert.equal(readFileCalls, 0);
      assert.equal(decryptCalls, 0);

      // Burst of 50 inbound tunnel RPCs must perform 0 disk reads and 0 keychain decrypts.
      readFileCalls = 0;
      decryptCalls = 0;
      for (let i = 0; i < 50; i += 1) {
        const res = await sendRpcAndWait(`rpc_burst_${i}`);
        assert.equal(res.type, 'rpc.response');
      }
      assert.equal(readFileCalls, 0);
      assert.equal(decryptCalls, 0);
    } finally {
      fs.readFileSync = origReadFileSync;
      await runtime.stop();
      await new Promise((resolve) => server.close(resolve));
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});

test('cloud-runtime maintains dedicated accountHubSpaceId partition, reconnects both partitions on resume, flushes sleep going_offline, and gates cloudShareSet with DPAPI grant + exclusions', async () => {
  await withOwnedTempDir('wisle-cloud-wave1b-hub-', async (tmpDir) => {
    const userDataDir = path.join(tmpDir, 'userdata');
    const pubRepo = path.join(tmpDir, 'pub-repo');
    const privRepo = path.join(tmpDir, 'priv-repo');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(pubRepo, { recursive: true });
    fs.mkdirSync(privRepo, { recursive: true });
    fs.writeFileSync(path.join(pubRepo, 'a.txt'), 'public-ok', 'utf8');
    fs.writeFileSync(path.join(privRepo, 'b.txt'), 'private-secret', 'utf8');

    /** @type {Array<{ url: string, method: string, body: any }>} */
    const cloudSharePatchCalls = [];
    const server = http.createServer(async (req, res) => {
      const raw = req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH'
        ? /** @type {string} */ (await readBodyLimited(req, 1024 * 1024, { res }))
        : '';
      const body = raw ? JSON.parse(raw) : {};
      const ok = (/** @type {any} */ data, /** @type {number} */ status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data }));
      };
      if (req.url === '/api/v1/server-info') {
        return ok({ serverId: 'srv_hub', serverMode: 'self-hosted', displayName: 'Hub Server', capabilities: { cloudSharing: true } });
      }
      if (req.method === 'POST' && req.url === '/api/v1/auth/login') {
        return ok({
          tokenType: 'Bearer',
          accessToken: 'jwt-hub-1',
          refreshToken: 'ref-hub-1',
          expiresInSec: 3600,
          user: { id: 'u_hub_owner', email: 'owner@example.com', displayName: 'Owner' },
          accountHubSpaceId: 'sp_hub_personal',
          defaultSpace: { id: 'sp_team', name: 'Team Alpha', role: 'owner', kind: 'team' },
          spaces: [
            { id: 'sp_hub_personal', name: 'Personal Hub', role: 'owner', kind: 'personal', isPersonal: true, ownerUserId: 'u_hub_owner' },
            { id: 'sp_team', name: 'Team Alpha', role: 'owner', kind: 'team' },
          ],
        });
      }
      if (req.method === 'GET' && req.url === '/api/v1/auth/me') {
        return ok({
          user: { id: 'u_hub_owner', email: 'owner@example.com', displayName: 'Owner' },
          accountHubSpaceId: 'sp_hub_personal',
          spaces: [
            { id: 'sp_hub_personal', name: 'Personal Hub', role: 'owner', kind: 'personal', isPersonal: true, ownerUserId: 'u_hub_owner' },
            { id: 'sp_team', name: 'Team Alpha', role: 'owner', kind: 'team' },
          ],
        });
      }
      if (req.method === 'POST' && req.url === '/api/v1/devices/register') {
        const spaceId = String(body.spaceId || 'sp_unknown');
        return ok({
          deviceId: `dev_${spaceId}`,
          deviceSecret: `sec_${spaceId}`,
          serverId: 'srv_hub',
        }, 201);
      }
      if (req.method === 'PUT' && String(req.url).includes('/cloud-share')) {
        cloudSharePatchCalls.push({ url: String(req.url), method: 'PUT', body });
        return ok({ updated: true });
      }
      if (req.method === 'POST' && req.url === '/api/v1/auth/logout') return ok({ loggedOut: true });
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: req.url } }));
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const origin = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

    const EventEmitter = require('node:events');
    /** @type {Map<string, any[]>} */
    const socketsByDevice = new Map();
    let allowNative = false;
    /** @type {any[]} */
    const nativePrompts = [];
    const authority = createWorkspaceAuthority({ workspace: pubRepo, extraWorkspaces: [privRepo] });

    const runtime = createCloudRuntime({
      userDataDir,
      safeStorage: createFakeSafeStorage(),
      clientVersion: '1.0.0',
      workspaceAuthority: authority,
      tunnelOptions: { baseReconnectMs: 15, maxReconnectMs: 25, randomFn: () => 0.5 },
      webSocketFactory: (_url, wsOptions) => {
        const ws = new EventEmitter();
        const did = String(wsOptions?.headers?.['X-Wisle-Device-Id'] || 'unknown');
        /** @type {any} */ (ws).deviceId = did;
        /** @type {any} */ (ws).readyState = 1;
        /** @type {any} */ (ws).bufferedAmount = 0;
        /** @type {any} */ (ws).sent = [];
        /** @type {any} */ (ws).terminated = false;
        /** @type {any} */ (ws).send = (/** @type {string} */ raw, /** @type {Function} */ cb) => {
          const parsed = JSON.parse(raw);
          /** @type {any} */ (ws).sent.push(parsed);
          if (parsed.type === 'device.hello') {
            setImmediate(() => ws.emit('message', JSON.stringify({ type: 'device.hello_ack', deviceId: did })));
          }
          if (typeof cb === 'function') cb();
        };
        /** @type {any} */ (ws).close = (/** @type {number} */ code = 1000, /** @type {string} */ reason = '') => {
          if (/** @type {any} */ (ws).readyState === 3) return;
          /** @type {any} */ (ws).readyState = 3;
          ws.emit('close', code, Buffer.from(reason, 'utf8'));
        };
        /** @type {any} */ (ws).terminate = () => {
          /** @type {any} */ (ws).terminated = true;
          /** @type {any} */ (ws).close(1006, 'terminated');
        };
        if (!socketsByDevice.has(did)) socketsByDevice.set(did, []);
        socketsByDevice.get(did)?.push(ws);
        setImmediate(() => ws.emit('open'));
        return ws;
      },
      presentNativeMessageBox: async (dialogOptions) => {
        nativePrompts.push(dialogOptions);
        return { response: allowNative ? 1 : 0 };
      },
    });

    const waitFor = async (/** @type {() => boolean} */ pred, timeoutMs = 2000) => {
      const deadline = Date.now() + timeoutMs;
      while (!pred()) {
        if (Date.now() > deadline) throw new Error('waitFor timed out');
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    try {
      await runtime.start();
      const signedIn = await runtime.signInPassword({ email: 'owner@example.com', password: 'pw', serverOrigin: origin });
      assert.equal(signedIn.activeSpaceId, 'sp_team');
      assert.equal(signedIn.accountHubSpaceId, 'sp_hub_personal');
      assert.match(String(signedIn.machineId), /^mch_[0-9a-f]{32}$/);
      assert.equal(signedIn.cloudShareState.enabled, false);
      assert.equal(signedIn.cloudShare.enabled, false);

      // Both active Team Space AND dedicated Account Hub Space partitions connect simultaneously!
      await waitFor(() => (socketsByDevice.get('dev_sp_hub_personal')?.length || 0) >= 1
        && (socketsByDevice.get('dev_sp_team')?.length || 0) >= 1);
      const hubWs1 = socketsByDevice.get('dev_sp_hub_personal')?.[0];
      const teamWs1 = socketsByDevice.get('dev_sp_team')?.[0];
      assert.ok(hubWs1 && teamWs1);
      await waitFor(() => hubWs1.sent.some((/** @type {any} */ f) => f.type === 'device.hello')
        && teamWs1.sent.some((/** @type {any} */ f) => f.type === 'device.hello'));

      // Declining native prompt refuses cloudShareSet({ enabled: true }) and leaves sharing OFF!
      allowNative = false;
      await assert.rejects(
        () => runtime.cloudShareSet({ enabled: true, preventSuspendWhenSharing: true }),
        { code: 'NATIVE_CONFIRMATION_REQUIRED' },
      );
      assert.equal(runtime.cloudShareGet().enabled, false);
      assert.equal(runtime.deviceTrust.load().ownerLiveShareRunGrant, null);

      // Approving native prompt mints DPAPI-sealed ownerLiveShareRunGrant and publishes device.cloud_share ONLY on sp_hub_personal.
      allowNative = true;
      const enabledRes = await runtime.cloudShareSet({ enabled: true, preventSuspendWhenSharing: true });
      assert.equal(enabledRes.enabled, true);
      assert.equal(enabledRes.online, true);
      assert.ok(runtime.deviceTrust.load().ownerLiveShareRunGrant);
      assert.equal(runtime.deviceTrust.load().ownerLiveShareRunGrant?.spaceId, 'sp_hub_personal');
      assert.ok(hubWs1.sent.some((/** @type {any} */ f) => f.type === 'device.cloud_share' && f.enabled === true));
      assert.equal(teamWs1.sent.some((/** @type {any} */ f) => f.type === 'device.cloud_share'), false);
      assert.ok(cloudSharePatchCalls.some((c) => c.url.includes('/sp_hub_personal/') && c.body.enabled === true));

      // Adding a workspace exclusion immediately emits share.evict on hub tunnel AND blocks inbound fs.read on privRepo!
      const exclRes = await runtime.cloudShareSetExclusion({ kind: 'workspace', workspaceId: 'ws_priv', path: privRepo, excluded: true });
      assert.ok(exclRes.exclusions.excludedWorkspaceIds.includes('ws_priv'));
      assert.ok(hubWs1.sent.some((/** @type {any} */ f) => f.type === 'share.evict' && f.workspaceIds.includes('ws_priv')));

      hubWs1.emit('message', JSON.stringify({
        type: 'rpc.request',
        rpcId: 'rpc_priv_blocked',
        spaceId: 'sp_hub_personal',
        actorUserId: 'u_hub_owner',
        method: 'fs.read',
        params: { workspacePath: privRepo, targetPath: 'b.txt' },
      }));
      await waitFor(() => hubWs1.sent.some((/** @type {any} */ f) => f.rpcId === 'rpc_priv_blocked'));
      const blockedReply = hubWs1.sent.find((/** @type {any} */ f) => f.rpcId === 'rpc_priv_blocked');
      assert.equal(blockedReply.ok, false);
      assert.match(String(blockedReply.error?.code || blockedReply.error?.message || ''), /EXCLUDED_LOCAL_ONLY|DEVICE_TRUST_DENIED/i);

      // handleSystemSuspend flushes device.going_offline { reason: 'sleep' } on sp_hub_personal.
      const suspendRes = await runtime.handleSystemSuspend();
      assert.equal(suspendRes.sent, true);
      assert.ok(hubWs1.sent.some((/** @type {any} */ f) => f.type === 'device.going_offline' && f.reason === 'sleep'));

      // handleSystemResume reconnects BOTH sp_hub_personal AND sp_team partitions!
      const hubCountBefore = socketsByDevice.get('dev_sp_hub_personal')?.length || 0;
      const teamCountBefore = socketsByDevice.get('dev_sp_team')?.length || 0;
      await runtime.handleSystemResume();
      await waitFor(() => (socketsByDevice.get('dev_sp_hub_personal')?.length || 0) > hubCountBefore
        && (socketsByDevice.get('dev_sp_team')?.length || 0) > teamCountBefore);

      // Disabling cloud share revokes DPAPI ownerLiveShareRunGrant and publishes enabled:false.
      const disabledRes = await runtime.cloudShareSet({ enabled: false });
      assert.equal(disabledRes.enabled, false);
      assert.equal(runtime.deviceTrust.load().ownerLiveShareRunGrant, null);
      const hubLatest = socketsByDevice.get('dev_sp_hub_personal')?.at(-1);
      assert.ok(hubLatest.sent.some((/** @type {any} */ f) => f.type === 'device.cloud_share' && f.enabled === false));
    } finally {
      await runtime.stop();
      await new Promise((resolve) => server.close(resolve));
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});

test('cloud-runtime wires credentialBroker unseal + safeStorage + getDeviceId and wipes offline cache on credential.revoked, tombstone, setServer switch, and signOut', async () => {
  await withOwnedTempDir('wisle-cloud-wave1b-cred-', async (tmpDir) => {
    const userDataDir = path.join(tmpDir, 'userdata');
    fs.mkdirSync(userDataDir, { recursive: true });
    const sealFilePath = path.join(userDataDir, 'cloud-synced-secrets.seal');
    /** @type {any[]} */
    const unsealBodies = [];

    const server = http.createServer(async (req, res) => {
      const raw = req.method === 'POST' || req.method === 'PUT'
        ? /** @type {string} */ (await readBodyLimited(req, 1024 * 1024, { res }))
        : '';
      const body = raw ? JSON.parse(raw) : {};
      const ok = (/** @type {any} */ data, /** @type {number} */ status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data }));
      };
      if (req.url === '/api/v1/server-info') {
        return ok({ serverId: 'srv_cred', serverMode: 'self-hosted', displayName: 'Cred Server' });
      }
      if (req.method === 'POST' && req.url === '/api/v1/auth/login') {
        const isSecond = body.usernameOrEmail === 'bob@example.com';
        return ok({
          tokenType: 'Bearer',
          accessToken: isSecond ? 'jwt-cred-2' : 'jwt-cred-1',
          refreshToken: isSecond ? 'ref-cred-2' : 'ref-cred-1',
          expiresInSec: 3600,
          user: isSecond
            ? { id: 'u_cred_bob', email: 'bob@example.com', displayName: 'Bob' }
            : { id: 'u_cred', email: 'cred@example.com', displayName: 'Cred' },
          defaultSpace: { id: isSecond ? 'sp_cred_bob' : 'sp_cred', name: 'Personal', role: 'owner', kind: 'personal', isPersonal: true },
        });
      }
      if (req.method === 'POST' && req.url === '/api/v1/devices/register') {
        return ok({ deviceId: 'dev_cred_1', deviceSecret: 'sec_cred_1', serverId: 'srv_cred' }, 201);
      }
      if (req.method === 'POST' && req.url === '/api/v1/credentials/cred_1/unseal') {
        unsealBodies.push(body);
        return ok({
          credentialId: 'cred_1',
          provider: 'openai',
          apiKey: 'sk-test-unsealed-secret-1234',
          env: { OPENAI_API_KEY: 'sk-test-unsealed-secret-1234' },
          ttlSec: 3600,
        });
      }
      if (req.method === 'GET' && String(req.url).startsWith('/api/v1/credentials')) {
        return ok({ items: [] });
      }
      if (req.method === 'POST' && req.url === '/api/v1/auth/logout') return ok({ loggedOut: true });
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: req.url } }));
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const origin = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

    const EventEmitter = require('node:events');
    /** @type {any} */
    let activeSocket = null;
    const runtime = createCloudRuntime({
      userDataDir,
      safeStorage: createFakeSafeStorage(),
      clientVersion: '1.0.0',
      workspaceAuthority: createWorkspaceAuthority({ workspace: tmpDir }),
      resolveRefValue: async (ref) => (ref === 'CUSTOM_EXTERNAL_KEY' ? 'ext-resolved-val' : undefined),
      webSocketFactory: () => {
        const ws = new EventEmitter();
        /** @type {any} */ (ws).readyState = 1;
        /** @type {any} */ (ws).send = (/** @type {string} */ raw) => {
          const parsed = JSON.parse(raw);
          if (parsed.type === 'device.hello') {
            setImmediate(() => ws.emit('message', JSON.stringify({ type: 'device.hello_ack', deviceId: 'dev_cred_1' })));
          }
        };
        /** @type {any} */ (ws).close = (/** @type {number} */ code = 1000, /** @type {string} */ reason = '') => {
          if (/** @type {any} */ (ws).readyState === 3) return;
          /** @type {any} */ (ws).readyState = 3;
          ws.emit('close', code, Buffer.from(reason, 'utf8'));
        };
        /** @type {any} */ (ws).terminate = () => /** @type {any} */ (ws).close(1006, 'terminated');
        activeSocket = ws;
        setImmediate(() => ws.emit('open'));
        return ws;
      },
    });

    try {
      await runtime.start();
      await runtime.signInPassword({ email: 'cred@example.com', password: 'pw', serverOrigin: origin });
      await new Promise((r) => setTimeout(r, 25));

      // 1) credentialBroker is wired with safeStorage, getDeviceId, userId, and resolveRefValue!
      const unsealed = await runtime.credentialBroker.unsealApiKey('cred_1');
      assert.equal(unsealed.apiKey, 'sk-test-unsealed-secret-1234');
      assert.equal(unsealBodies.at(-1)?.deviceId, 'dev_cred_1');
      assert.equal(fs.existsSync(sealFilePath), true, 'DPAPI offline secret seal file must be persisted');
      const extRes = await runtime.handleDesktopCredentialRequest({ action: 'resolve-ref', ref: 'CUSTOM_EXTERNAL_KEY' });
      assert.equal(extRes.hit, true);
      assert.equal(extRes.value, 'ext-resolved-val');

      // 2) Tunnel credential.revoked frame immediately wipes offline cache file!
      activeSocket.emit('message', JSON.stringify({ type: 'credential.revoked', credentialId: 'cred_1' }));
      assert.equal(fs.existsSync(sealFilePath), false, 'credential.revoked must wipe offline cache');

      // 3) Re-populate offline cache, then trigger terminal tombstone (4003) -> wipes offline cache!
      await runtime.credentialBroker.unsealApiKey('cred_1', { forceRefresh: true });
      assert.equal(fs.existsSync(sealFilePath), true);
      activeSocket.emit('close', 4003, Buffer.from('device revoked', 'utf8'));
      assert.equal(fs.existsSync(sealFilePath), false, 'tombstone terminal state must wipe offline cache');

      // 4) Re-populate offline cache, then signOut() -> wipes offline cache!
      await runtime.credentialBroker.unsealApiKey('cred_1', { forceRefresh: true });
      assert.equal(fs.existsSync(sealFilePath), true);
      await runtime.signOut();
      assert.equal(fs.existsSync(sealFilePath), false, 'signOut must wipe offline cache');

      // 5) Sign back in, re-populate offline cache, then switch account -> wipes offline cache!
      await runtime.signInPassword({ email: 'cred@example.com', password: 'pw', serverOrigin: origin });
      await new Promise((r) => setTimeout(r, 20));
      await runtime.credentialBroker.unsealApiKey('cred_1', { forceRefresh: true });
      assert.equal(fs.existsSync(sealFilePath), true);
      await runtime.signInPassword({ email: 'bob@example.com', password: 'pw', serverOrigin: origin });
      assert.equal(fs.existsSync(sealFilePath), false, 'account switch must wipe offline cache');
    } finally {
      await runtime.stop();
      await new Promise((resolve) => server.close(resolve));
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});

test('cloud-runtime stamps Account Hub deviceId (not active Team Space deviceId) on catalog frames and wires inbound host.events.result to forwardRemoteApprovalDecision', async () => {
  await withOwnedTempDir('wisle-cloud-p1-4-hub-dev-', async (tmpDir) => {
    const userDataDir = path.join(tmpDir, 'userdata');
    const pubRepo = path.join(tmpDir, 'pub-repo');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(pubRepo, { recursive: true });

    /** @type {Array<{ url: string, body: any }>} */
    const harnessPosts = [];
    const server = http.createServer(async (req, res) => {
      const raw = req.method === 'POST' || req.method === 'PUT'
        ? /** @type {string} */ (await readBodyLimited(req, 1024 * 1024, { res }))
        : '';
      const body = raw ? JSON.parse(raw) : {};
      const ok = (/** @type {any} */ data, /** @type {number} */ status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data }));
      };
      if (req.url === '/api/v1/server-info') {
        return ok({ serverId: 'srv_hub', serverMode: 'self-hosted', displayName: 'Hub Server', capabilities: { cloudSharing: true } });
      }
      if (req.method === 'POST' && req.url === '/api/v1/auth/login') {
        return ok({
          tokenType: 'Bearer',
          accessToken: 'jwt-hub-dev',
          refreshToken: 'ref-hub-dev',
          expiresInSec: 3600,
          user: { id: 'u_owner', email: 'owner@example.com', username: 'owner', avatarUrl: '' },
          accountHubSpaceId: 'sp_hub_personal',
          defaultSpace: { id: 'sp_team_active', name: 'Team Active', role: 'owner', kind: 'team' },
          spaces: [
            { id: 'sp_hub_personal', name: 'Personal Hub', role: 'owner', kind: 'personal', isPersonal: true, ownerUserId: 'u_owner' },
            { id: 'sp_team_active', name: 'Team Active', role: 'owner', kind: 'team' },
          ],
        });
      }
      if (req.method === 'POST' && req.url === '/api/v1/devices/register') {
        const spaceId = String(body.spaceId || 'sp_unknown');
        return ok({ deviceId: `dev_${spaceId}`, deviceSecret: `sec_${spaceId}`, serverId: 'srv_hub' }, 201);
      }
      if (req.method === 'PUT' && String(req.url).includes('/cloud-share')) return ok({ updated: true });
      if (req.method === 'POST' && req.url === '/api/v1/auth/logout') return ok({ loggedOut: true });
      res.writeHead(404).end();
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
    const origin = `http://127.0.0.1:${addr.port}`;

    const EventEmitter = require('node:events');
    const { createSharedLoopbackMux } = require('../approval-monitor/shared-mux');
    /** @type {any[]} */
    const loopbackSockets = [];
    class FakeHarnessWs extends EventEmitter {
      constructor(/** @type {string} */ url) {
        super();
        this.url = url;
        this.readyState = 1;
        /** @type {Array<{ id: string, endpoint: string }>} */
        this.opens = [];
        loopbackSockets.push(this);
        setImmediate(() => this.emit('open'));
      }
      send(/** @type {string} */ raw) {
        const msg = JSON.parse(raw);
        if (msg.type === 'open') this.opens.push({ id: msg.streamId, endpoint: msg.endpoint });
      }
      close() { this.readyState = 3; }
    }
    const sharedMux = createSharedLoopbackMux({ WebSocketImpl: FakeHarnessWs });

    /** @type {Map<string, any[]>} */
    const socketsByDevice = new Map();
    const realFetch = globalThis.fetch;
    /** @type {typeof fetch} */
    const routedFetch = /** @type {any} */ (async (/** @type {string | URL} */ rawUrl, /** @type {any} */ init = {}) => {
      const url = String(rawUrl);
      if (url.startsWith('http://127.0.0.1:43199')) {
        if (url.includes('/dsh-bots/events?client=external')) {
          const stream = new ReadableStream({ start() {} });
          return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        }
        const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : {};
        harnessPosts.push({ url, body });
        const okRpc = (/** @type {any} */ value) => new Response(JSON.stringify({
          type: 'server-response', rpcId: body.rpcId, result: { ok: true, value },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        if (url.endsWith('/api/workspace/list')) {
          return okRpc({ items: [{ workspaceId: 'ws_pub', title: 'Pub', path: pubRepo, sessionIds: ['s_pub'] }] });
        }
        if (url.endsWith('/api/session/list')) {
          return okRpc({ items: [{ sessionId: 's_pub', workspaceId: 'ws_pub', cwd: pubRepo, updatedAtMs: 5000 }] });
        }
        if (url.endsWith('/dsh-bots/rpc')) {
          return new Response(JSON.stringify({ ok: true, result: { bots: [] } }), { status: 200 });
        }
        if (url.endsWith('/api/$events/result')) {
          return okRpc({ settled: true });
        }
        return new Response(JSON.stringify({ ok: false }), { status: 404 });
      }
      return await realFetch(rawUrl, init);
    });

    const runtime = createCloudRuntime({
      userDataDir,
      safeStorage: createFakeSafeStorage(),
      clientVersion: '1.0.0',
      workspaceAuthority: createWorkspaceAuthority({ workspace: pubRepo }),
      getHarnessOrigin: () => 'http://127.0.0.1:43199',
      getHarnessCookie: () => 'dsh_auth=tok',
      sharedMux,
      fetchImpl: routedFetch,
      presentNativeMessageBox: async () => ({ response: 1 }),
      webSocketFactory: (_url, wsOptions) => {
        const ws = new EventEmitter();
        const did = String(wsOptions?.headers?.['X-Wisle-Device-Id'] || 'unknown');
        /** @type {any} */ (ws).deviceId = did;
        /** @type {any} */ (ws).readyState = 1;
        /** @type {any} */ (ws).bufferedAmount = 0;
        /** @type {any} */ (ws).sent = [];
        /** @type {any} */ (ws).send = (/** @type {string} */ raw, /** @type {Function} */ cb) => {
          const parsed = JSON.parse(raw);
          /** @type {any} */ (ws).sent.push(parsed);
          if (parsed.type === 'device.hello') {
            setImmediate(() => ws.emit('message', JSON.stringify({ type: 'device.hello_ack', deviceId: did })));
          }
          if (typeof cb === 'function') cb();
        };
        /** @type {any} */ (ws).close = () => { /** @type {any} */ (ws).readyState = 3; };
        /** @type {any} */ (ws).terminate = () => { /** @type {any} */ (ws).readyState = 3; };
        if (!socketsByDevice.has(did)) socketsByDevice.set(did, []);
        socketsByDevice.get(did)?.push(ws);
        setImmediate(() => ws.emit('open'));
        return ws;
      },
    });

    const waitFor = async (/** @type {() => boolean} */ pred, timeoutMs = 2000) => {
      const deadline = Date.now() + timeoutMs;
      while (!pred()) {
        if (Date.now() > deadline) throw new Error('waitFor timed out');
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    try {
      await runtime.start();
      const st = await runtime.signInPassword({ email: 'owner@example.com', password: 'pw', serverOrigin: origin });
      // Active space is Team Space (`dev_sp_team_active`), while Account Hub is `sp_hub_personal` (`dev_sp_hub_personal`)!
      assert.equal(st.activeSpaceId, 'sp_team_active');
      assert.equal(st.accountHubSpaceId, 'sp_hub_personal');
      assert.equal(st.deviceState.deviceId, 'dev_sp_team_active');

      await waitFor(() => (socketsByDevice.get('dev_sp_hub_personal')?.length || 0) >= 1);
      const hubWs = socketsByDevice.get('dev_sp_hub_personal')?.[0];
      await waitFor(() => hubWs.sent.some((/** @type {any} */ f) => f.type === 'device.hello'));

      await runtime.cloudShareSet({ enabled: true });
      await waitFor(() => hubWs.sent.some((/** @type {any} */ f) => f.type === 'share.catalog_sync'));
      const syncFrame = hubWs.sent.find((/** @type {any} */ f) => f.type === 'share.catalog_sync');
      assert.equal(syncFrame.deviceId, 'dev_sp_hub_personal', 'share.catalog_sync MUST carry Account Hub deviceId, NOT Team Space deviceId');
      assert.notEqual(syncFrame.deviceId, 'dev_sp_team_active');

      // Also verify share.catalog_delta stamps Account Hub deviceId when activeSpaceId is Team Space!
      await waitFor(() => loopbackSockets.length >= 1 && loopbackSockets[0].opens.some((/** @type {any} */ o) => o.endpoint === 'workspace/follow'));
      const lbWs = loopbackSockets[0];
      const wsOpen = lbWs.opens.find((/** @type {any} */ o) => o.endpoint === 'workspace/follow');
      const evOpen = lbWs.opens.find((/** @type {any} */ o) => o.endpoint === '$events');
      lbWs.emit('message', JSON.stringify({ type: 'item', streamId: evOpen.id, value: { type: 'ready', clientId: 'mux_cli_rt' } }));
      lbWs.emit('message', JSON.stringify({
        type: 'item', streamId: wsOpen.id,
        value: { type: 'upsert', workspace: { workspaceId: 'ws_delta', title: 'Delta', path: pubRepo } },
      }));
      await waitFor(() => hubWs.sent.some((/** @type {any} */ f) => f.type === 'share.catalog_delta'));
      const deltaFrame = hubWs.sent.find((/** @type {any} */ f) => f.type === 'share.catalog_delta');
      assert.equal(deltaFrame.deviceId, 'dev_sp_hub_personal', 'share.catalog_delta MUST carry Account Hub deviceId, NOT Team Space deviceId');

      // End-to-end P1-3: inbound host.events.result over Account Hub tunnel forwards to local Harness /api/$events/result!
      lbWs.emit('message', JSON.stringify({
        type: 'item', streamId: evOpen.id,
        value: { type: 'waterfall', event: 'approval/request', eventId: 'ev_rt_1', agentId: 's_pub', request: { toolName: 'Bash' } },
      }));
      hubWs.emit('message', JSON.stringify({
        type: 'rpc.request',
        rpcId: 'rpc_evt_rt_1',
        spaceId: 'sp_hub_personal',
        actorUserId: 'u_owner',
        permissionTier: 'run',
        method: 'host.events.result',
        params: { eventId: 'ev_rt_1', outcome: { kind: 'result', value: 'allowed-once' }, action: 'allow-once' },
      }));
      await waitFor(() => hubWs.sent.some((/** @type {any} */ f) => f.rpcId === 'rpc_evt_rt_1'));
      const evReply = hubWs.sent.find((/** @type {any} */ f) => f.rpcId === 'rpc_evt_rt_1');
      assert.equal(evReply.ok, true);
      const posted = harnessPosts.find((p) => p.url.endsWith('/api/$events/result'));
      assert.ok(posted, 'host.events.result must forward decision to local Harness /api/$events/result');
      assert.equal(posted.body.payload?.args?.eventId, 'ev_rt_1');
      assert.equal(posted.body.payload?.args?.clientId, 'mux_cli_rt');
      assert.deepEqual(posted.body.payload?.args?.outcome, { kind: 'result', value: 'allowed-once' });
    } finally {
      await runtime.stop();
      sharedMux.dispose();
      await new Promise((resolve) => server.close(resolve));
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});

test('BUG-04 & BUG-02 regressions: switching to unconnected Team Space keeps Account Hub socket and active streams uninterrupted, and wires harnessWebSocketImpl into catalog WS fallback', async () => {
  await withOwnedTempDir('wisle-cloud-bug04-bug02-', async (tmpDir) => {
    const userDataDir = path.join(tmpDir, 'userdata');
    const pubRepo = path.join(tmpDir, 'pub-repo');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(pubRepo, { recursive: true });

    const server = http.createServer(async (req, res) => {
      const raw = req.method === 'POST' || req.method === 'PUT'
        ? /** @type {string} */ (await readBodyLimited(req, 1024 * 1024, { res }))
        : '';
      const body = raw ? JSON.parse(raw) : {};
      const ok = (/** @type {any} */ data, /** @type {number} */ status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data }));
      };
      const userObj = { id: 'u_owner', email: 'owner@example.com', username: 'owner', avatarUrl: '' };
      const spacesList = [
        { id: 'sp_hub_personal', name: 'Personal Hub', role: 'owner', kind: 'personal', isPersonal: true, ownerUserId: 'u_owner' },
        { id: 'sp_team_new', name: 'Unconnected Team', role: 'owner', kind: 'team' },
      ];
      if (req.url === '/api/v1/server-info') {
        return ok({ serverId: 'srv_hub', serverMode: 'self-hosted', displayName: 'Hub Server', capabilities: { cloudSharing: true } });
      }
      if (req.method === 'POST' && req.url === '/api/v1/auth/login') {
        return ok({
          tokenType: 'Bearer',
          accessToken: 'jwt-hub',
          refreshToken: 'ref-hub',
          expiresInSec: 3600,
          user: userObj,
          accountHubSpaceId: 'sp_hub_personal',
          defaultSpace: spacesList[0],
          spaces: spacesList,
        });
      }
      if (req.method === 'GET' && req.url === '/api/v1/auth/me') {
        return ok({ user: userObj, accountHubSpaceId: 'sp_hub_personal', defaultSpace: spacesList[0], spaces: spacesList });
      }
      if (req.method === 'POST' && req.url === '/api/v1/devices/register') {
        const spaceId = String(body.spaceId || 'sp_unknown');
        return ok({ deviceId: `dev_${spaceId}`, deviceSecret: `sec_${spaceId}`, serverId: 'srv_hub' }, 201);
      }
      if (req.method === 'PUT' && String(req.url).includes('/cloud-share')) return ok({ updated: true });
      if (req.method === 'POST' && req.url === '/api/v1/auth/logout') return ok({ loggedOut: true });
      res.writeHead(404).end();
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
    const origin = `http://127.0.0.1:${addr.port}`;

    const EventEmitter = require('node:events');
    const { createSharedLoopbackMux } = require('../approval-monitor/shared-mux');
    /** @type {any[]} */
    const loopbackSockets = [];
    class FakeHarnessMuxWs extends EventEmitter {
      constructor(/** @type {string} */ url) {
        super();
        this.url = url;
        this.readyState = 1;
        /** @type {Array<{ id: string, endpoint: string }>} */
        this.opens = [];
        loopbackSockets.push(this);
        setImmediate(() => this.emit('open'));
      }
      send(/** @type {string} */ raw) {
        const msg = JSON.parse(raw);
        if (msg.type === 'open') this.opens.push({ id: msg.streamId, endpoint: msg.endpoint });
      }
      close() { this.readyState = 3; }
    }
    const sharedMux = createSharedLoopbackMux({ WebSocketImpl: FakeHarnessMuxWs });

    // BUG-02: Fake WebSocket constructor used specifically when /api/workspace/list returns 404 (WS fallback).
    let fallbackWsCreations = 0;
    class FakeFallbackWs {
      /** @param {string} url @param {any} opts */
      constructor(url, opts) {
        fallbackWsCreations += 1;
        this.url = url;
        this.opts = opts;
        this.readyState = 1;
        /** @type {Map<string, Set<Function>>} */
        this.listeners = new Map();
        setImmediate(() => this.dispatch('open', {}));
      }
      /** @param {string} type @param {Function} fn */
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)?.add(fn);
      }
      /** @param {string} type @param {any} ev */
      dispatch(type, ev) {
        for (const fn of [...(this.listeners.get(type) || [])]) fn(ev);
      }
      /** @param {string} raw */
      send(raw) {
        const msg = JSON.parse(raw);
        if (msg.type === 'open' && msg.endpoint === 'workspace/follow') {
          setImmediate(() => this.dispatch('message', {
            data: JSON.stringify({
              type: 'item',
              streamId: msg.streamId,
              value: {
                type: 'baseline',
                value: { items: [{ workspaceId: 'ws_ws_fallback', title: 'Fallback WS', path: pubRepo, sessionIds: ['s_live'] }] },
              },
            }),
          }));
        }
      }
      close() { this.readyState = 3; }
    }

    const realFetch = globalThis.fetch;
    /** @type {typeof fetch} */
    const routedFetch = /** @type {any} */ (async (/** @type {string | URL} */ rawUrl, /** @type {any} */ init = {}) => {
      const url = String(rawUrl);
      if (url.startsWith('http://127.0.0.1:43201')) {
        if (url.includes('/dsh-bots/events?client=external')) {
          return new Response(new ReadableStream({ start() {} }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        }
        const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : {};
        const okRpc = (/** @type {any} */ value) => new Response(JSON.stringify({
          type: 'server-response', rpcId: body.rpcId, result: { ok: true, value },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        // Return 404 on /api/workspace/list to exercise BUG-02 WS fallback via harnessWebSocketImpl!
        if (url.endsWith('/api/workspace/list')) return new Response('not found', { status: 404 });
        if (url.endsWith('/api/session/list')) {
          return okRpc({ items: [{ sessionId: 's_live', workspaceId: 'ws_ws_fallback', cwd: pubRepo, updatedAtMs: 5000 }] });
        }
        if (url.endsWith('/dsh-bots/rpc')) return new Response(JSON.stringify({ ok: true, result: { bots: [] } }), { status: 200 });
        return new Response(JSON.stringify({ ok: false }), { status: 404 });
      }
      return await realFetch(rawUrl, init);
    });

    /** @type {Map<string, any[]>} */
    const socketsByDevice = new Map();
    let hubTeardowns = 0;

    const runtime = createCloudRuntime({
      userDataDir,
      safeStorage: createFakeSafeStorage(),
      clientVersion: '1.0.0',
      workspaceAuthority: createWorkspaceAuthority({ workspace: pubRepo }),
      getHarnessOrigin: () => 'http://127.0.0.1:43201',
      getHarnessCookie: () => 'dsh_auth=tok_ws',
      sharedMux,
      harnessWebSocketImpl: FakeFallbackWs,
      fetchImpl: routedFetch,
      presentNativeMessageBox: async () => ({ response: 1 }),
      webSocketFactory: (_url, wsOptions) => {
        const ws = new EventEmitter();
        const did = String(wsOptions?.headers?.['X-Wisle-Device-Id'] || 'unknown');
        /** @type {any} */ (ws).deviceId = did;
        /** @type {any} */ (ws).readyState = 1;
        /** @type {any} */ (ws).bufferedAmount = 0;
        /** @type {any} */ (ws).sent = [];
        /** @type {any} */ (ws).send = (/** @type {string} */ raw, /** @type {Function} */ cb) => {
          const parsed = JSON.parse(raw);
          /** @type {any} */ (ws).sent.push(parsed);
          if (parsed.type === 'device.hello') {
            setImmediate(() => ws.emit('message', JSON.stringify({ type: 'device.hello_ack', deviceId: did })));
          }
          if (typeof cb === 'function') cb();
        };
        /** @type {any} */ (ws).close = () => {
          if (/** @type {any} */ (ws).readyState === 3) return;
          if (did === 'dev_sp_hub_personal') hubTeardowns += 1;
          /** @type {any} */ (ws).readyState = 3;
          ws.emit('close', 1000, Buffer.from('closed', 'utf8'));
        };
        /** @type {any} */ (ws).terminate = () => /** @type {any} */ (ws).close();
        if (!socketsByDevice.has(did)) socketsByDevice.set(did, []);
        socketsByDevice.get(did)?.push(ws);
        setImmediate(() => ws.emit('open'));
        return ws;
      },
    });

    const waitFor = async (/** @type {() => boolean} */ pred, timeoutMs = 2000) => {
      const deadline = Date.now() + timeoutMs;
      while (!pred()) {
        if (Date.now() > deadline) throw new Error('waitFor timed out');
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    try {
      await runtime.start();
      // Start signed in on Personal Account Hub (`sp_hub_personal`); Team Space (`sp_team_new`) is NOT yet connected!
      const st = await runtime.signInPassword({ email: 'owner@example.com', password: 'pw', serverOrigin: origin });
      assert.equal(st.activeSpaceId, 'sp_hub_personal');
      assert.equal(st.accountHubSpaceId, 'sp_hub_personal');
      await waitFor(() => runtime.tunnelPool.getActivePartitionState({
        serverOrigin: origin, subject: 'u_owner', spaceId: 'sp_hub_personal',
      }).connected === true);
      assert.equal(socketsByDevice.get('dev_sp_hub_personal')?.length, 1);
      assert.equal(socketsByDevice.get('dev_sp_team_new')?.length || 0, 0);

      // Enable Cloud Share -> exercises BUG-02 WS fallback via harnessWebSocketImpl!
      await runtime.cloudShareSet({ enabled: true });
      const hubWs = socketsByDevice.get('dev_sp_hub_personal')?.[0];
      await waitFor(() => hubWs.sent.some((/** @type {any} */ f) => f.type === 'share.catalog_sync'));
      assert.ok(fallbackWsCreations >= 1, 'BUG-02: harnessWebSocketImpl must be wired into fetchLoopbackCatalogSnapshot WS fallback');
      const syncFrame = hubWs.sent.find((/** @type {any} */ f) => f.type === 'share.catalog_sync');
      assert.deepEqual(syncFrame.workspaces.map((/** @type {any} */ w) => w.workspaceId), ['ws_ws_fallback']);

      // Open an active peer session/follow stream on the Account Hub tunnel!
      await waitFor(() => loopbackSockets.length >= 1);
      hubWs.emit('message', JSON.stringify({
        type: 'stream.open',
        streamId: 'st_peer_live_1',
        endpoint: 'session/follow',
        params: { sessionId: 's_live' },
      }));
      assert.equal(runtime.cloudShareBridge.getActiveStreamCount(), 1);
      const lbWs = loopbackSockets[0];
      const followOpen = lbWs.opens.find((/** @type {any} */ o) => o.endpoint === 'session/follow');
      assert.ok(followOpen);

      // BUG-04: Switch Source Device A to the unconnected Team Space (`sp_team_new`)!
      await runtime.syncProfile({ spaceId: 'sp_team_new' });
      await waitFor(() => runtime.tunnelPool.getActivePartitionState({
        serverOrigin: origin, subject: 'u_owner', spaceId: 'sp_team_new',
      }).connected === true);

      // Account Hub WS socket & active peer stream MUST stay 100% uninterrupted (0 teardowns)!
      assert.equal(hubTeardowns, 0, 'Account Hub WS must suffer 0 teardowns on Team Space switch');
      assert.equal(socketsByDevice.get('dev_sp_hub_personal')?.length, 1, 'Account Hub must keep its exact original WS socket');
      assert.equal(hubWs.readyState, 1);
      assert.equal(runtime.cloudShareBridge.getActiveStreamCount(), 1, 'Active peer stream must remain alive across Team Space switch');

      // Verify stream still actively relays chunks over the original hubWs!
      lbWs.emit('message', JSON.stringify({
        type: 'item',
        streamId: followOpen.id,
        value: { type: 'event', event: { type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text: 'still-alive' } } } },
      }));
      await waitFor(() => hubWs.sent.some((/** @type {any} */ f) => f.type === 'stream.item' && f.streamId === 'st_peer_live_1'));

      // Switching back to Personal Hub and back to Team Space also causes 0 Hub teardowns!
      await runtime.syncProfile({ spaceId: 'sp_hub_personal' });
      await runtime.syncProfile({ spaceId: 'sp_team_new' });
      assert.equal(hubTeardowns, 0);
      assert.equal(socketsByDevice.get('dev_sp_hub_personal')?.length, 1);
      assert.equal(runtime.cloudShareBridge.getActiveStreamCount(), 1);
    } finally {
      await runtime.stop();
      sharedMux.dispose();
      await new Promise((resolve) => server.close(resolve));
    }
  }, { rmOptions: { maxRetries: 10, retryDelay: 50 } });
});
