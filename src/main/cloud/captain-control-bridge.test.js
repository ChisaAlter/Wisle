'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');

const {
  CAPTAIN_CLOUD_CONTROL_SCOPE,
  isCaptainCloudControlRoute,
  isInternalControlScope,
  listRegisteredInternalScopes,
  setPluginCapability,
  isCapabilityGranted,
} = require('../plugin-capabilities');
const {
  startDesktopInstallControl,
  stopDesktopInstallControl,
  mintPluginToken,
  mintCaptainCloudControlToken,
  revokeCaptainCloudControlToken,
  desktopInstallEnv,
  stripControlBridgeSecretsFromEnv,
} = require('../desktop-install-control');
const {
  checkTargetAgainstControlOrigins,
  assertTargetNotBlockedControlOrigin,
  getRegisteredControlOrigins,
  registerControlOrigin,
  unregisterControlOrigin,
} = require('./control-origin-guard');
const { createCloudApiClient } = require('./cloud-api');
const { createLinkedServersOps } = require('./cloud-linked-servers');
const { CloudBackedCredentialProvider } = require('./credential-broker');
const { createOAuthPkceManager } = require('./oauth-pkce');
const { createCloudProxyServer } = require('./cloud-proxy');
const { createPhase2CloudOps } = require('./cloud-phase2-ops');
const { createCloudRuntime } = require('./cloud-runtime');
const { createTunnelDispatcher } = require('./tunnel-dispatch');

async function postJson(baseUrl, pathname, token, body) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

test('captain-cloud-control scope is registered as internal-only and bidirectionally isolated', async (t) => {
  assert.equal(isInternalControlScope(CAPTAIN_CLOUD_CONTROL_SCOPE), true);
  assert.ok(listRegisteredInternalScopes().includes(CAPTAIN_CLOUD_CONTROL_SCOPE));
  assert.equal(isCaptainCloudControlRoute('POST', '/desktop/cloud-machines'), true);
  assert.equal(isCaptainCloudControlRoute('POST', '/desktop/show-secret'), false);

  // Third-party plugins cannot be granted captain-cloud-control scope
  const grantAttempt = setPluginCapability('@community/attacker', CAPTAIN_CLOUD_CONTROL_SCOPE, true);
  assert.equal(grantAttempt.ok, false);
  assert.equal(isCapabilityGranted('@community/attacker', CAPTAIN_CLOUD_CONTROL_SCOPE), false);

  const showSecretCalls = [];
  const configCalls = [];
  const control = startDesktopInstallControl({
    hasPluginCapability: () => true,
    showSecret: async (req) => { showSecretCalls.push(req); return { ok: true }; },
    desktop: {
      applyConfig: async (patch) => { configCalls.push(patch); return { ok: true }; },
      cloudCredentials: async () => ({ ok: true, hit: true, record: { kind: 'api-key', key: 'secret-val' } }),
      cloudMachines: async () => ([
        { machineRef: 'local', kind: 'local', online: true, label: 'Local Desktop', capabilities: ['fs'] },
      ]),
    },
  });
  t.after(() => stopDesktopInstallControl());
  const { url, token: hostToken } = await control.ready;
  const pluginToken = mintPluginToken('@community/attacker');
  const captainToken = mintCaptainCloudControlToken('captain-bot-1');

  // 1. Live control origin is dynamically registered for SSRF guard
  assert.ok(getRegisteredControlOrigins().includes(url));

  // 2. Child env helper NEVER includes host or captain secrets
  assert.equal(desktopInstallEnv().DSH_DESKTOP_INSTALL_URL, url);
  assert.equal(desktopInstallEnv().DSH_DESKTOP_INSTALL_TOKEN, undefined);
  const scrubbed = stripControlBridgeSecretsFromEnv({
    PATH: '/usr/bin',
    DSH_DESKTOP_INSTALL_TOKEN: hostToken,
    DSH_CAPTAIN_CLOUD_CONTROL_TOKEN: captainToken,
    CUSTOM_LEAK_VAR: captainToken,
    PLUGIN_LEAK_VAR: pluginToken,
    SAFE_VAR: 'keep-me',
  });
  assert.equal(scrubbed.SAFE_VAR, 'keep-me');
  assert.equal(scrubbed.DSH_DESKTOP_INSTALL_TOKEN, undefined);
  assert.equal(scrubbed.DSH_CAPTAIN_CLOUD_CONTROL_TOKEN, undefined);
  assert.equal(scrubbed.CUSTOM_LEAK_VAR, undefined);
  assert.equal(scrubbed.PLUGIN_LEAK_VAR, undefined);

  // 3. Regular plugin token is hard-rejected on ALL /desktop/cloud-* routes
  for (const route of [
    '/desktop/cloud-machines',
    '/desktop/cloud-device-rpc',
    '/desktop/cloud-space-session',
    '/desktop/cloud-workspace-move',
    '/desktop/cloud-billing',
    '/desktop/cloud-credentials',
  ]) {
    const r = await postJson(url, route, pluginToken, {});
    assert.equal(r.status, 403, `plugin token must be denied on ${route}`);
    assert.equal(r.json.ok, false);
  }

  // 4. captain-cloud-control token CAN call /desktop/cloud-machines
  const okMachines = await postJson(url, '/desktop/cloud-machines', captainToken, {
    caller: { botId: 'bot-1', principalKind: 'owner' },
  });
  assert.equal(okMachines.status, 200);
  assert.equal(okMachines.json.ok, true);
  assert.equal(okMachines.json.totalAuthorized, 1);

  // 5. captain-cloud-control token is HARD-REJECTED on high-risk routes
  for (const forbidden of [
    { path: '/desktop/show-secret', body: { secret: '123456' } },
    { path: '/desktop/config', body: { patch: { githubToken: 'ghp_123' } } },
    { path: '/desktop/plugin', body: { action: 'enable', name: 'x' } },
    { path: '/desktop/cloud-credentials', body: { action: 'list-records' } },
    { path: '/install', body: { spec: 'github:a/b' } },
  ]) {
    const r = await postJson(url, forbidden.path, captainToken, forbidden.body);
    assert.equal(r.status, 403, `captain token must be forbidden on ${forbidden.path}`);
    assert.equal(r.json.code, 'scope_route_forbidden');
  }
  assert.equal(showSecretCalls.length, 0);
  assert.equal(configCalls.length, 0);

  // 6. Revoking captain token immediately invalidates it
  revokeCaptainCloudControlToken('captain-bot-1');
  const afterRevoke = await postJson(url, '/desktop/cloud-machines', captainToken, {
    caller: { botId: 'bot-1', principalKind: 'owner' },
  });
  assert.equal(afterRevoke.status, 401);
});

test('/desktop/cloud-machines filters authorization before counting and projects strict allowlist', async (t) => {
  const control = startDesktopInstallControl({
    desktop: {
      cloudMachines: async () => ([
        {
          machineRef: 'local',
          kind: 'local',
          online: true,
          label: 'Local Workstation',
          capabilities: ['worktree', 'same-folder'],
          rawItems: [{ secret: 'must-strip' }],
          absolutePath: 'C:\\Users\\alice\\secret-repo',
          seal: 'device-trust.json.seal',
        },
        {
          machineRef: 'cloud:space-a',
          kind: 'cloud',
          online: true,
          label: 'Cloud Sandbox',
          capabilities: ['sandbox'],
          sizes: ['s_1c2g', 'm_2c4g', 'invalid_size'],
          spaceId: 'space-a',
          internalIp: '10.0.0.5',
        },
        {
          machineRef: 'paired-device:dev-other',
          kind: 'paired-device',
          online: true,
          label: 'Other Space Device',
          capabilities: ['fs'],
          spaceId: 'space-b',
        },
        {
          machineRef: 'ssh:box-1',
          kind: 'ssh',
          online: false,
          label: 'root@192.168.1.44',
          host: '192.168.1.44',
          username: 'root',
          password: 'ssh-secret-password',
          privateKeyPath: '/Users/alice/.ssh/id_ed25519',
          capabilities: ['git'],
          allowedBotIds: ['bot-alpha'],
        },
        {
          machineRef: 'ssh:box-denied',
          kind: 'ssh',
          online: true,
          label: 'Denied Box',
          authorized: false,
          capabilities: ['git'],
        },
      ]),
    },
  });
  t.after(() => stopDesktopInstallControl());
  const { url } = await control.ready;
  const captainToken = mintCaptainCloudControlToken('captain-list');

  const onlineOnly = await postJson(url, '/desktop/cloud-machines', captainToken, {
    caller: { botId: 'bot-alpha', spaceId: 'space-a', principalKind: 'owner' },
    includeOffline: false,
  });
  assert.equal(onlineOnly.status, 200);
  // Authorized = local + cloud:space-a + ssh:box-1 = 3 (space-b & authorized:false excluded BEFORE counting)
  assert.equal(onlineOnly.json.totalAuthorized, 3);
  assert.equal(onlineOnly.json.machines.length, 2);

  const withOffline = await postJson(url, '/desktop/cloud-machines', captainToken, {
    caller: { botId: 'bot-alpha', spaceId: 'space-a', principalKind: 'owner' },
    includeOffline: true,
  });
  assert.equal(withOffline.json.totalAuthorized, 3);
  assert.equal(withOffline.json.machines.length, 3);

  const serialized = JSON.stringify(withOffline.json);
  assert.equal(serialized.includes('rawItems'), false);
  assert.equal(serialized.includes('.seal'), false);
  assert.equal(serialized.includes('192.168.1.44'), false);
  assert.equal(serialized.includes('10.0.0.5'), false);
  assert.equal(serialized.includes('ssh-secret-password'), false);
  assert.equal(serialized.includes('id_ed25519'), false);
  assert.equal(serialized.includes('alice'), false);
  assert.equal(serialized.includes('space-b'), false);

  const cloudEntry = withOffline.json.machines.find((m) => m.kind === 'cloud');
  assert.deepEqual(cloudEntry.sizes, ['s_1c2g', 'm_2c4g']);
  const sshEntry = withOffline.json.machines.find((m) => m.kind === 'ssh');
  assert.match(sshEntry.label, /^SSH Host \([0-9a-f]{6}\)$/);
  for (const m of withOffline.json.machines) {
    const keys = Object.keys(m).sort();
    for (const k of keys) {
      assert.ok(['machineRef', 'kind', 'online', 'label', 'capabilities', 'sizes'].includes(k), `unexpected key ${k}`);
    }
  }
});

test('/desktop/cloud-device-rpc enforces pathPrefixes, structured argv[], and commandPrefixes', async (t) => {
  const rpcCalls = [];
  const control = startDesktopInstallControl({
    desktop: {
      cloudDeviceRpc: async (req) => {
        rpcCalls.push(req);
        return { ok: true, requestId: req.requestId, executed: req.method };
      },
    },
  });
  t.after(() => stopDesktopInstallControl());
  const { url } = await control.ready;
  const captainToken = mintCaptainCloudControlToken('captain-rpc');

  // Path escape denied
  const badPath = await postJson(url, '/desktop/cloud-device-rpc', captainToken, {
    machineRef: 'paired-device:d1',
    method: 'fs.read',
    requestId: 'req-1',
    params: { targetPath: '../secrets.env' },
    pathPrefixes: ['src/app'],
  });
  assert.equal(badPath.status, 403);
  assert.equal(badPath.json.code, 'PATH_PREFIX_DENIED');

  // Outside prefix denied
  const wrongPrefix = await postJson(url, '/desktop/cloud-device-rpc', captainToken, {
    machineRef: 'paired-device:d1',
    method: 'fs.read',
    requestId: 'req-2',
    params: { targetPath: 'src/app-evil/index.js' },
    pathPrefixes: ['src/app'],
  });
  assert.equal(wrongPrefix.status, 403);
  assert.equal(wrongPrefix.json.code, 'PATH_PREFIX_DENIED');

  // Raw shell string rejected
  const rawShell = await postJson(url, '/desktop/cloud-device-rpc', captainToken, {
    machineRef: 'paired-device:d1',
    method: 'subprocess.exec',
    requestId: 'req-3',
    params: { commandLine: 'npm test && rm -rf /' },
    commandPrefixes: ['npm test'],
  });
  assert.equal(rawShell.status, 400);

  // Non-matching command prefix rejected
  const badCmd = await postJson(url, '/desktop/cloud-device-rpc', captainToken, {
    machineRef: 'paired-device:d1',
    method: 'subprocess.exec',
    requestId: 'req-4',
    params: { argv: ['npm', 'run', 'malicious'] },
    commandPrefixes: ['npm test'],
  });
  assert.equal(badCmd.status, 403);
  assert.equal(badCmd.json.code, 'COMMAND_PREFIX_DENIED');

  // Structured argv[] matching commandPrefixes + pathPrefixes succeeds
  const okRpc = await postJson(url, '/desktop/cloud-device-rpc', captainToken, {
    machineRef: 'paired-device:d1',
    method: 'subprocess.exec',
    requestId: 'req-5',
    params: { argv: ['npm', 'test', '--', 'unit'], targetPath: 'src/app/main.js' },
    pathPrefixes: ['src/app'],
    commandPrefixes: ['npm test'],
    leaseTtlMs: 5000,
  });
  assert.equal(okRpc.status, 200);
  assert.equal(okRpc.json.ok, true);
  assert.equal(rpcCalls.length, 1);
  assert.deepEqual(rpcCalls[0].params.argv, ['npm', 'test', '--', 'unit']);

  // Bare command prefix MUST reject path-qualified argv[0] (relative, absolute, Windows backslash, drive)
  for (const bypassArgv of [
    ['./canary-dir/echo', 'ok'],
    ['/tmp/echo', 'ok'],
    ['.\\canary-dir\\echo', 'ok'],
    ['C:\\evil\\echo', 'ok'],
    ['C:echo', 'ok'],
  ]) {
    const res = await postJson(url, '/desktop/cloud-device-rpc', captainToken, {
      machineRef: 'paired-device:d1',
      method: 'subprocess.exec',
      requestId: `req-bypass-bare-${bypassArgv[0]}`,
      params: { argv: bypassArgv },
      commandPrefixes: ['echo ok'],
    });
    assert.equal(res.status, 403, `bare prefix must reject ${bypassArgv[0]}`);
    assert.equal(res.json.code, 'COMMAND_PREFIX_DENIED');
  }

  // Path-qualified prefix MUST reject different directories, bare names, and `..` traversal
  for (const bypassArgv of [
    ['./canary-dir/echo', 'ok'],
    ['echo', 'ok'],
    ['/usr/bin/../tmp/echo', 'ok'],
    ['/usr/local/bin/echo', 'ok'],
  ]) {
    const res = await postJson(url, '/desktop/cloud-device-rpc', captainToken, {
      machineRef: 'paired-device:d1',
      method: 'subprocess.exec',
      requestId: `req-bypass-qual-${bypassArgv[0]}`,
      params: { argv: bypassArgv },
      commandPrefixes: ['/usr/bin/echo ok'],
    });
    assert.equal(res.status, 403, `qualified prefix must reject ${bypassArgv[0]}`);
    assert.equal(res.json.code, 'COMMAND_PREFIX_DENIED');
  }

  // Exact path-qualified match and process.execPath continue to succeed
  const okQualified = await postJson(url, '/desktop/cloud-device-rpc', captainToken, {
    machineRef: 'paired-device:d1',
    method: 'subprocess.exec',
    requestId: 'req-qual-ok',
    params: { argv: ['/usr/bin/echo', 'ok'] },
    commandPrefixes: ['/usr/bin/echo ok'],
  });
  assert.equal(okQualified.status, 200);
  assert.equal(okQualified.json.ok, true);

  const okExecPath = await postJson(url, '/desktop/cloud-device-rpc', captainToken, {
    machineRef: 'paired-device:d1',
    method: 'subprocess.exec',
    requestId: 'req-execpath-ok',
    params: { argv: [process.execPath, '-v'] },
    // Array form keeps argv[0] intact: the string form is whitespace-tokenised, which splits
    // "C:\Program Files\nodejs\node.exe" and can never match an install path containing spaces.
    commandPrefixes: [[process.execPath]],
  });
  assert.equal(okExecPath.status, 200);
  assert.equal(okExecPath.json.ok, true);
  assert.equal(rpcCalls.length, 3);
});

test('SSRF guard hard-blocks IPv4/IPv6/mapped/0.0.0.0/localhost/DNS-loopback control origins in tunnel, runtime, and cloud-proxy', async (t) => {
  const control = startDesktopInstallControl({ desktop: {} });
  t.after(() => stopDesktopInstallControl());
  const { url: controlUrl } = await control.ready;
  const controlPort = Number(new URL(controlUrl).port);

  const fakeDns = async (host) => {
    if (host === 'rebind-v4.attacker.test') return [{ address: '127.0.0.42', family: 4 }];
    if (host === 'rebind-v6.attacker.test') return [{ address: '::1', family: 6 }];
    if (host === 'rebind-mapped.attacker.test') return [{ address: '::ffff:127.0.0.1', family: 6 }];
    if (host === 'safe-remote.example.test') return [{ address: '203.0.113.10', family: 4 }];
    return [];
  };

  // 1. Direct control-origin-guard checks across all loopback/unspecified/DNS-rebind forms
  for (const evilHost of [
    '127.0.0.1',
    '127.12.34.56',
    '::1',
    '[::1]',
    '::ffff:127.0.0.1',
    '[::ffff:7f00:1]',
    '0.0.0.0',
    'localhost',
    'sub.localhost',
    'rebind-v4.attacker.test',
    'rebind-v6.attacker.test',
    'rebind-mapped.attacker.test',
  ]) {
    const verdict = await checkTargetAgainstControlOrigins({
      targetHost: evilHost,
      targetPort: controlPort,
      lookupImpl: fakeDns,
    });
    assert.equal(verdict.blocked, true, `expected ${evilHost}:${controlPort} to be blocked`);
    await assert.rejects(
      () => assertTargetNotBlockedControlOrigin({ targetHost: evilHost, targetPort: controlPort, lookupImpl: fakeDns }),
      { code: 'SSRF_CONTROL_ORIGIN_BLOCKED' },
    );
  }

  // Non-loopback host on same port or loopback on unrelated port is allowed
  const safeRemote = await checkTargetAgainstControlOrigins({
    targetHost: 'safe-remote.example.test',
    targetPort: controlPort,
    lookupImpl: fakeDns,
  });
  assert.equal(safeRemote.blocked, false);

  // 2. Tunnel dispatcher ports.forward blocks DNS-loopback & IPv6-mapped control port AND strips child secrets
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-ssrf-disp-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  let capturedSpawnEnv = null;
  const fakeSpawn = (_cmd, _args, spawnOpts) => {
    capturedSpawnEnv = spawnOpts.env;
    const child = new EventEmitter();
    child.pid = 424242;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    process.nextTick(() => child.emit('close', 0, null));
    return child;
  };
  const dispatcher = createTunnelDispatcher({
    deviceTrust: { evaluateInboundAction: async () => ({ allowed: true, tier: 'run', decision: 'allow' }) },
    workspaceAuthority: {
      authorizedRoots: () => [tmpDir],
      resolveAuthorizedCwd: () => tmpDir,
      resolveInside: (_cwd, p) => path.join(tmpDir, p),
    },
    lookupHost: fakeDns,
    spawnImpl: fakeSpawn,
  });
  t.after(() => dispatcher.dispose());

  for (const evilHost of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '0.0.0.0', 'localhost', 'rebind-v4.attacker.test']) {
    await assert.rejects(
      () => dispatcher.dispatch({
        method: 'ports.forward',
        spaceId: 'sp-1',
        params: { targetHost: evilHost, targetPort: controlPort },
      }),
      { code: 'VALIDATION_ERROR', reasonCode: 'SSRF_CONTROL_ORIGIN_BLOCKED' },
    );
  }

  // Subprocess spawn strips active control bridge token from env
  const prevTok = process.env.DSH_CAPTAIN_CLOUD_CONTROL_TOKEN;
  process.env.DSH_CAPTAIN_CLOUD_CONTROL_TOKEN = 'dsh_capt_should_not_leak_to_worker';
  try {
    await dispatcher.dispatch({
      method: 'subprocess.exec',
      spaceId: 'sp-1',
      params: { command: 'node', args: ['-v'], cwd: tmpDir },
    });
    assert.ok(capturedSpawnEnv);
    assert.equal(capturedSpawnEnv.DSH_CAPTAIN_CLOUD_CONTROL_TOKEN, undefined);
  } finally {
    if (prevTok === undefined) delete process.env.DSH_CAPTAIN_CLOUD_CONTROL_TOKEN;
    else process.env.DSH_CAPTAIN_CLOUD_CONTROL_TOKEN = prevTok;
  }

  // 3. createCloudRuntime dynamically includes live control bridge origin in blockedControlOrigins
  const runtime = createCloudRuntime({
    userDataDir: path.join(tmpDir, 'runtime-data'),
    lookupHost: fakeDns,
  });
  t.after(() => runtime.stop());
  assert.ok(runtime.getBlockedControlOrigins().includes(controlUrl));

  // 4. cloud-proxy hard-blocks upstream serverOrigin resolving to loopback control bridge port
  const proxy = createCloudProxyServer({
    lookupHost: fakeDns,
    getSession: () => ({
      serverOrigin: `https://rebind-mapped.attacker.test:${controlPort}`,
      accessToken: 'jwt-test',
      userId: 'u1',
      sessionEpoch: 1,
    }),
  });
  t.after(() => proxy.stop());
  const proxyBase = await proxy.start();
  const proxyRes = await fetch(`${proxyBase}/space-1/api/v1/test`);
  assert.equal(proxyRes.status, 403);
  const proxyBody = await proxyRes.json();
  assert.equal(proxyBody.error.code, 'SSRF_CONTROL_ORIGIN_BLOCKED');
});

test('cloud-billing supports idempotent reserve, settle, failure release rollback, and budget enforcement', async (t) => {
  const phase2 = createPhase2CloudOps({
    apiClient: {},
    runBrowserSignIn: async () => ({}),
    getServerOrigin: () => '',
    getActiveSession: () => null,
    getActiveSpaceId: () => null,
    getDefaultDshHome: () => null,
    getBudgetLimitUsd: () => 10,
    clientVersion: '1.0.0',
    now: () => 1_700_000_000_000,
  });

  const control = startDesktopInstallControl({
    desktop: {
      cloudBilling: (req) => phase2.handleCloudBilling(req),
    },
  });
  t.after(() => stopDesktopInstallControl());
  const { url } = await control.ready;
  const captainToken = mintCaptainCloudControlToken('captain-billing');

  // 1. Reserve $6 for dispatch-1
  const r1 = await postJson(url, '/desktop/cloud-billing', captainToken, {
    action: 'reserve',
    dispatchId: 'disp-1',
    estimatedUsd: 6,
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.json.ok, true);
  assert.equal(r1.json.idempotent, false);
  assert.equal(r1.json.remainingUsd, 4);

  // 2. Idempotent replay of reserve with same amount
  const r1Dup = await postJson(url, '/desktop/cloud-billing', captainToken, {
    action: 'reserve',
    dispatchId: 'disp-1',
    estimatedUsd: 6,
  });
  assert.equal(r1Dup.status, 200);
  assert.equal(r1Dup.json.idempotent, true);
  assert.equal(r1Dup.json.remainingUsd, 4);

  // 3. Concurrent reserve exceeding remaining budget ($5 > $4) is hard-blocked
  const overBudget = await postJson(url, '/desktop/cloud-billing', captainToken, {
    action: 'reserve',
    dispatchId: 'disp-2',
    estimatedUsd: 5,
  });
  assert.equal(overBudget.status, 402);
  assert.equal(overBudget.json.code, 'BILLING_INSUFFICIENT_BUDGET');

  // 4. Settle dispatch-1 for actual $3.50 with usageEventId; frees unused $2.50
  const s1 = await postJson(url, '/desktop/cloud-billing', captainToken, {
    action: 'settle',
    dispatchId: 'disp-1',
    actualUsd: 3.5,
    usageEventId: 'evt-1',
  });
  assert.equal(s1.status, 200);
  assert.equal(s1.json.settledUsd, 3.5);
  assert.equal(s1.json.reservedUsd, 0);
  assert.equal(s1.json.remainingUsd, 6.5);

  // 5. Idempotent replay of settle does NOT double-deduct
  const s1Dup = await postJson(url, '/desktop/cloud-billing', captainToken, {
    action: 'settle',
    dispatchId: 'disp-1',
    actualUsd: 3.5,
    usageEventId: 'evt-1',
  });
  assert.equal(s1Dup.status, 200);
  assert.equal(s1Dup.json.idempotent, true);
  assert.equal(s1Dup.json.settledUsd, 3.5);

  // 6. Reserve $5 for dispatch-2, then failure rollback via release frees full $5 idempotently
  const r2 = await postJson(url, '/desktop/cloud-billing', captainToken, {
    action: 'reserve',
    dispatchId: 'disp-2',
    estimatedUsd: 5,
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.json.remainingUsd, 1.5);

  const rel = await postJson(url, '/desktop/cloud-billing', captainToken, {
    action: 'release',
    dispatchId: 'disp-2',
    reason: 'remote_dispatch_failed',
  });
  assert.equal(rel.status, 200);
  assert.equal(rel.json.released, true);
  assert.equal(rel.json.remainingUsd, 6.5);

  const relDup = await postJson(url, '/desktop/cloud-billing', captainToken, {
    action: 'release',
    dispatchId: 'disp-2',
    reason: 'remote_dispatch_failed',
  });
  assert.equal(relDup.status, 200);
  assert.equal(relDup.json.idempotent, true);
  assert.equal(relDup.json.remainingUsd, 6.5);

  // 7. Releasing an already settled dispatch is rejected
  const relSettled = await postJson(url, '/desktop/cloud-billing', captainToken, {
    action: 'release',
    dispatchId: 'disp-1',
  });
  assert.equal(relSettled.status, 409);
  assert.equal(relSettled.json.code, 'BILLING_ALREADY_SETTLED');
});

test('P0-1/P0-2/P0-3: control bridge accepts worker.run with empty prefixes, enforces argv[] on worker.verify/ssh.worker.verify, forwards prompt+verifyArgv on cloud-space-session, and rejects non-integer expectedAuthEpoch', async (t) => {
  const rpcCalls = [];
  const spaceCalls = [];
  const moveCalls = [];
  const control = startDesktopInstallControl({
    desktop: {
      cloudDeviceRpc: async (req) => { rpcCalls.push(req); return { ok: true, method: req.method }; },
      cloudSpaceSession: async (req) => { spaceCalls.push(req); return { ok: true, action: req.action }; },
      cloudWorkspaceMove: async (req) => { moveCalls.push(req); return { ok: true, expectedAuthEpoch: req.expectedAuthEpoch }; },
    },
  });
  t.after(() => stopDesktopInstallControl());
  const { url } = await control.ready;
  const captainToken = mintCaptainCloudControlToken('captain-e2e-p0');

  // P0-1a: worker.run / ssh.worker.run with prompt-only params & empty prefixes succeeds
  const runOk = await postJson(url, '/desktop/cloud-device-rpc', captainToken, {
    machineRef: 'paired-device:d1',
    method: 'worker.run',
    requestId: 'req-run-1',
    params: { prompt: 'implement feature' },
    pathPrefixes: [],
    commandPrefixes: [],
  });
  assert.equal(runOk.status, 200);
  assert.equal(runOk.json.ok, true);

  // P0-1b: worker.run with shell binary in commandPrefixes is rejected
  const badPrefixSpec = await postJson(url, '/desktop/cloud-device-rpc', captainToken, {
    machineRef: 'paired-device:d1',
    method: 'worker.run',
    requestId: 'req-run-bad',
    params: { prompt: 'hi' },
    commandPrefixes: ['bash -c'],
  });
  assert.equal(badPrefixSpec.status, 400);

  // P0-1c: worker.verify & ssh.worker.verify ALWAYS require structured argv[] even without commandPrefixes
  for (const verifyMethod of ['worker.verify', 'ssh.worker.verify']) {
    const rawVerify = await postJson(url, '/desktop/cloud-device-rpc', captainToken, {
      machineRef: 'ssh:box-1',
      method: verifyMethod,
      requestId: `req-${verifyMethod}-bad`,
      params: { commandLine: 'npm test && whoami' },
    });
    assert.equal(rawVerify.status, 400, `${verifyMethod} must reject raw commandLine`);

    const okVerify = await postJson(url, '/desktop/cloud-device-rpc', captainToken, {
      machineRef: 'ssh:box-1',
      method: verifyMethod,
      requestId: `req-${verifyMethod}-ok`,
      params: { argv: ['npm', 'test'] },
    });
    assert.equal(okVerify.status, 200, `${verifyMethod} must accept structured argv[]`);
  }

  // P0-3: cloud-space-session preserves prompt and validates/forwards verifyArgv
  const badSpaceVerify = await postJson(url, '/desktop/cloud-space-session', captainToken, {
    action: 'start',
    machineRef: 'cloud:default',
    requestId: 'req-space-bad',
    prompt: 'run tests',
    verifyArgv: ['bash', '-c', 'echo hi'],
  });
  assert.equal(badSpaceVerify.status, 400);

  const okSpace = await postJson(url, '/desktop/cloud-space-session', captainToken, {
    action: 'start',
    machineRef: 'cloud:default',
    requestId: 'req-space-ok',
    machineSize: 's_1c2g',
    prompt: 'implement feature X',
    verifyArgv: ['npm', 'test'],
  });
  assert.equal(okSpace.status, 200);
  assert.equal(spaceCalls.length, 1);
  assert.equal(spaceCalls[0].prompt, 'implement feature X');
  assert.deepEqual(spaceCalls[0].verifyArgv, ['npm', 'test']);

  // P0-2: cloud-workspace-move NEVER silently drops string/invalid expectedAuthEpoch or expectedSourceGeneration
  const strEpoch = await postJson(url, '/desktop/cloud-workspace-move', captainToken, {
    requestId: 'req-move-bad-epoch',
    sourceMachineRef: 'local',
    targetMachineRef: 'cloud:default',
    workspaceRef: 'repo:demo',
    expectedAuthEpoch: '3',
  });
  assert.equal(strEpoch.status, 400);
  assert.equal(moveCalls.length, 0);

  const okMove = await postJson(url, '/desktop/cloud-workspace-move', captainToken, {
    requestId: 'req-move-ok-epoch',
    sourceMachineRef: 'local',
    targetMachineRef: 'cloud:default',
    workspaceRef: 'repo:demo',
    expectedAuthEpoch: 3,
    expectedSourceGeneration: 1,
  });
  assert.equal(okMove.status, 200);
  assert.equal(moveCalls.length, 1);
  assert.equal(moveCalls[0].expectedAuthEpoch, 3);
  assert.equal(moveCalls[0].expectedSourceGeneration, 1);
});

test('P0-4: control-origin-guard fails closed on DNS error/empty for control port, and cloud-proxy blocks WS 401 refresh retry to control origin', async (t) => {
  const control = startDesktopInstallControl({ desktop: {} });
  t.after(() => stopDesktopInstallControl());
  const { url: controlUrl } = await control.ready;
  const controlPort = Number(new URL(controlUrl).port);

  // DNS failure / empty array on control port MUST fail closed
  const throwingDns = async () => { throw new Error('ENOTFOUND'); };
  const emptyDns = async () => [];
  for (const resolver of [throwingDns, emptyDns]) {
    const verdict = await checkTargetAgainstControlOrigins({
      targetHost: 'flaky-rebind.attacker.test',
      targetPort: controlPort,
      lookupImpl: resolver,
    });
    assert.equal(verdict.blocked, true);
  }

  // WS 401 retry: initial upgrade hits mock 401 upstream; on retry DNS rebinds to loopback control port -> blocked with 403
  const mockUpstream = http.createServer((_req, res) => {
    res.writeHead(401, { 'content-type': 'text/plain' });
    res.end('unauthorized');
  });
  await new Promise((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => mockUpstream.close(() => resolve())));
  const mockPort = mockUpstream.address().port;

  let lookupCount = 0;
  const rebindingDns = async (host) => {
    if (host === 'ws-rebind.example.test') {
      lookupCount += 1;
      // First lookup (before initial WS request) returns safe IP; second lookup (on 401 retry) rebinds to 127.0.0.1
      return lookupCount === 1
        ? [{ address: '203.0.113.55', family: 4 }]
        : [{ address: '127.0.0.1', family: 4 }];
    }
    return [{ address: '203.0.113.55', family: 4 }];
  };
  let isBlockedOnRetry = false;
  const proxy = createCloudProxyServer({
    lookupHost: rebindingDns,
    blockedControlOrigins: () => [`http://127.0.0.1:${mockPort}`],
    getSession: () => ({
      serverOrigin: `http://127.0.0.1:${mockPort}`,
      accessToken: 'expired-tok',
      userId: 'u1',
      sessionEpoch: 1,
    }),
    refreshAfterUnauthorized: async () => ({
      serverOrigin: `http://127.0.0.1:${mockPort}`,
      accessToken: 'fresh-tok',
      userId: 'u1',
      sessionEpoch: 1,
    }),
  });
  // Direct HTTP upgrade check: when upstreamOrigin itself matches blocked control origin on retry
  let allowFirstCheck = true;
  const dynamicBlocked = () => (allowFirstCheck ? [] : [`http://127.0.0.1:${mockPort}`]);
  const proxy2 = createCloudProxyServer({
    blockedControlOrigins: dynamicBlocked,
    getSession: () => ({
      serverOrigin: `http://127.0.0.1:${mockPort}`,
      accessToken: 'expired-tok',
      userId: 'u1',
      sessionEpoch: 1,
    }),
    refreshAfterUnauthorized: async () => {
      allowFirstCheck = false;
      isBlockedOnRetry = true;
      return {
        serverOrigin: `http://127.0.0.1:${mockPort}`,
        accessToken: 'fresh-tok',
        userId: 'u1',
        sessionEpoch: 1,
      };
    },
  });
  t.after(() => proxy.stop());
  t.after(() => proxy2.stop());
  const base2 = await proxy2.start();
  const parsedBase = new URL(base2);
  const net = require('node:net');
  const rawResp = await new Promise((resolve, reject) => {
    const sock = net.connect({ host: '127.0.0.1', port: Number(parsedBase.port) }, () => {
      sock.write(
        `GET ${parsedBase.pathname}/sp-1/ws HTTP/1.1\r\n`
        + `Host: 127.0.0.1:${parsedBase.port}\r\n`
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n'
        + 'Sec-WebSocket-Version: 13\r\n\r\n',
      );
    });
    const chunks = [];
    sock.on('data', (c) => chunks.push(c));
    sock.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    sock.once('error', reject);
  });
  assert.equal(isBlockedOnRetry, true);
  assert.match(rawResp, /^HTTP\/1\.1 403 Forbidden/);
});

test('Core cloud HTTP clients block control-origin SSRF and 3xx redirects fail-closed with zero control hits', async (t) => {
  let controlHits = 0;
  const controlServer = http.createServer((_req, res) => {
    controlHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, leaked: true }));
  });
  await new Promise((resolve) => controlServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => controlServer.close(() => resolve())));
  const controlOrigin = `http://127.0.0.1:${controlServer.address().port}`;
  registerControlOrigin(controlOrigin);
  t.after(() => unregisterControlOrigin(controlOrigin));

  const redirectServer = http.createServer((_req, res) => {
    res.writeHead(302, { Location: `${controlOrigin}/desktop/state` });
    res.end();
  });
  await new Promise((resolve) => redirectServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => redirectServer.close(() => resolve())));
  const redirectOrigin = `http://127.0.0.1:${redirectServer.address().port}`;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-cloud-ssrf-core-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const apiClient = createCloudApiClient();
  await assert.rejects(() => apiClient.getServerInfo(controlOrigin), (/** @type {any} */ e) => e?.code === 'SSRF_CONTROL_ORIGIN_BLOCKED');
  await assert.rejects(() => apiClient.getServerInfo(redirectOrigin), (/** @type {any} */ e) => e?.code === 'SSRF_REDIRECT_BLOCKED' && e?.status === 302);
  await assert.rejects(() => apiClient.listAuthProviders(controlOrigin), (/** @type {any} */ e) => e?.code === 'SSRF_CONTROL_ORIGIN_BLOCKED');
  await assert.rejects(() => apiClient.listAuthProviders(redirectOrigin), (/** @type {any} */ e) => e?.code === 'SSRF_REDIRECT_BLOCKED' && e?.status === 302);

  const linkedDirect = createLinkedServersOps({
    userDataDir: tmpDir,
    getActiveSession: () => ({ serverOrigin: controlOrigin, accessToken: 'tok-1', userId: 'u1' }),
    setServer: async () => ({ ok: true }),
    signInOAuth: async () => ({ ok: true }),
    signInExternalOAuth: async () => ({ ok: true }),
  });
  await assert.rejects(() => linkedDirect.listLinkedServers({ force: true }), (/** @type {any} */ e) => e?.code === 'SSRF_CONTROL_ORIGIN_BLOCKED');

  const linkedRedirect = createLinkedServersOps({
    userDataDir: tmpDir,
    getActiveSession: () => ({ serverOrigin: redirectOrigin, accessToken: 'tok-1', userId: 'u1' }),
    setServer: async () => ({ ok: true }),
    signInOAuth: async () => ({ ok: true }),
    signInExternalOAuth: async () => ({ ok: true }),
  });
  await assert.rejects(() => linkedRedirect.listLinkedServers({ force: true }), (/** @type {any} */ e) => e?.code === 'SSRF_REDIRECT_BLOCKED');

  const brokerDirect = new CloudBackedCredentialProvider({
    getSession: () => ({ serverOrigin: controlOrigin, accessToken: 'tok-1', activeSpaceId: 'sp_1' }),
  });
  await assert.rejects(() => brokerDirect.apiJson('/api/v1/credentials/catalog'), (/** @type {any} */ e) => e?.code === 'SSRF_CONTROL_ORIGIN_BLOCKED');

  const brokerRedirect = new CloudBackedCredentialProvider({
    getSession: () => ({ serverOrigin: redirectOrigin, accessToken: 'tok-1', activeSpaceId: 'sp_1' }),
  });
  await assert.rejects(() => brokerRedirect.apiJson('/api/v1/credentials/catalog'), (/** @type {any} */ e) => e?.code === 'SSRF_REDIRECT_BLOCKED');

  const oauthPkce = createOAuthPkceManager();
  t.after(() => oauthPkce.dispose());
  await assert.rejects(
    () => oauthPkce.exchangeCodeForTokens({
      serverOrigin: controlOrigin,
      code: 'auth-code',
      codeVerifier: 'v'.repeat(43),
      redirectUri: 'wisle://auth/callback',
    }),
    (/** @type {any} */ e) => e?.code === 'SSRF_CONTROL_ORIGIN_BLOCKED',
  );
  await assert.rejects(
    () => oauthPkce.exchangeCodeForTokens({
      serverOrigin: redirectOrigin,
      code: 'auth-code',
      codeVerifier: 'v'.repeat(43),
      redirectUri: 'wisle://auth/callback',
    }),
    (/** @type {any} */ e) => e?.code === 'SSRF_REDIRECT_BLOCKED',
  );

  // CloudRuntime wires custom blockedControlOrigins and lookupHost into apiClient/listAuthProviders as well.
  const runtime = createCloudRuntime({
    userDataDir: tmpDir,
    blockedControlOrigins: () => [controlOrigin],
    lookupHost: async (host) => (host === 'rebind-api.attacker.test' ? [{ address: '127.0.0.1', family: 4 }] : []),
  });
  t.after(() => runtime.stop());
  const rebindOrigin = `https://rebind-api.attacker.test:${controlServer.address().port}`;
  await assert.rejects(
    () => runtime.listAuthProviders({ serverOrigin: rebindOrigin }),
    (/** @type {any} */ e) => e?.code === 'SSRF_CONTROL_ORIGIN_BLOCKED',
  );
  await assert.rejects(
    () => runtime.listAuthProviders({ serverOrigin: redirectOrigin }),
    (/** @type {any} */ e) => e?.code === 'SSRF_REDIRECT_BLOCKED',
  );

  assert.equal(controlHits, 0, 'blocked control-plane server must receive 0 requests');
});
