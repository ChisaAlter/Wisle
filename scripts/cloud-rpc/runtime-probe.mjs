// Bundled into an isolated runner. No model credentials or user directory.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createEnvironmentRegistry } from '../../src/shared/env-client/environment-registry.js';
import { createTargetRouter } from '../../vendor/dsh-cloud-v2/src/client/target-router.js';
import { SessionManager } from '../../vendor/deepseek-harness/packages/api/session-controller/src/client/sessions/manager.js';
import contract from './rpc-contract.json' with { type: 'json' };

/** @param {any} health */
function verifyRuntime(health) {
  assert.equal(health.spaceId, process.env.WISLE_SPACE_ID);
  if (process.env.WISLE_RPC_IMAGE_TEST === '1') {
    assert.equal(health.engine, 'deepseek-harness', 'Refusing a stub image');
    assert.equal(health.mode, 'cloud_sandbox');
    assert.notEqual(health.uid, 0);
    const manifest = '/opt/wisle/harness/rpc-manifest.json';
    if (existsSync(manifest)) {
      const installed = JSON.parse(readFileSync(manifest, 'utf8'));
      assert.equal(installed.revision, contract.revision);
      assert.deepEqual(health.sessionRpc, {
        ...installed.capabilities,
        ensureBlank: installed.capabilities.ensureBlank || installed.adapters.includes('session/ensureBlank'),
      });
      for (const name of Object.values(contract.required).flat()) assert.ok(installed.methods.includes(name), name);
    } else {
      assert.equal(process.env.WISLE_RPC_LEGACY_IMAGE, '1', 'Missing image RPC manifest');
    }
  }
}

/**
 * @param {string} mode
 * @param {boolean|undefined} supported
 * @param {string[]} used
 */
function verifyCalls(mode, supported, used) {
  if (mode === 'legacy-create' || (mode === 'current' && supported === false)) {
    assert.deepEqual(used, ['/api/session/create']);
  } else if (supported) {
    assert.deepEqual(used, ['/api/session/ensureBlank']);
  } else {
    assert.deepEqual(used, ['/api/session/ensureBlank', '/api/session/create']);
  }
}

async function run() {
  const base = 'http://127.0.0.1:' + (process.env.PORT || '8788');
  const signal = AbortSignal.timeout(90000);
  let health;
  while (!health?.ok) {
    signal.throwIfAborted();
    const res = await fetch(base + '/healthz', { signal }).catch(() => null);
    if (res?.ok) health = await res.json();
    if (!health?.ok) await delay(250);
  }
  verifyRuntime(health);
  assert.ok(process.env.DSH_HOME);
  /** @type {string[]} */
  const sent = [];
  const registry = createEnvironmentRegistry({
    fetchImpl: (url, init) => {
      const path = new URL(String(url)).pathname.replace(/^\/env\/sandbox/, '');
      sent.push(path);
      return fetch(base + path, { ...init, signal });
    },
    createWebSocket: () => new WebSocket(base.replace('http:', 'ws:') + '/api/remote.mux'),
  });
  const target = /** @type {const} */ ({
    targetKey: 'sandbox', kind: 'primary-cloud', transport: 'desktop-ipc',
    connectionId: 'test', providerId: 'test', endpointId: 'test', nodeId: 'sandbox',
    spaceId: health.spaceId, partition: { origin: base, userId: 'test', tenantId: null },
    trustTier: 'test', computeBilling: 'none', modelBilling: 'none', displayName: 'RPC test',
  });
  const client = registry.register({
    targetKey: target.targetKey, targetRef: target, generationId: 1,
    gatewayOrigin: base, gatewayToken: 'isolated',
  });
  const router = createTargetRouter({ registry, bridge: undefined, getState: () => ({ targets: [target] }) });
  /** @param {string} endpoint @param {unknown} request */
  const call = (endpoint, request) => router.call(null, '/api', endpoint, { args: { request } }, signal);
  /** @param {string} endpoint @param {object} args */
  const first = async (endpoint, args) => {
    const stream = client.rpc.open('/api', endpoint, { args }, signal)[Symbol.asyncIterator]();
    try { return (await stream.next()).value; } finally { await stream.return?.(); }
  };
  try {
    for (const mode of ['legacy-create', 'unadvertised', 'current']) {
      const legacy = mode === 'legacy-create';
      if (mode === 'current') client.updateCapabilities(health.sessionRpc ?? {});
      const path = join(realpathSync(process.env.DSH_HOME), 'workspace', randomUUID());
      mkdirSync(path, { recursive: true });
      const created = await call('workspace/create', { path, targetKey: target.targetKey });
      assert.ok(created.ok, created.error?.code);
      const workspaceId = created.value.workspace.workspaceId;
      /** @type {Record<string, (request: unknown) => Promise<unknown>>} */
      const session = { create: request => call('session/create', request) };
      if (!legacy) session.ensureBlank = request => call('session/ensureBlank', request);
      const manager = new SessionManager(/** @type {ConstructorParameters<typeof SessionManager>[0]} */ (/** @type {unknown} */ ({ session })));
      sent.length = 0;
      const request = { workspaceId, operationId: randomUUID() };
      const result = await manager.ensureBlank(request, signal);
      if (!result.ok) throw new Error(result.error.code);
      const id = registry.nativeSessionId(result.value.sessionId);
      assert.ok(id);
      const used = [...sent];
      verifyCalls(mode, health.sessionRpc?.ensureBlank, used);
      if (!legacy && health.sessionRpc?.ensureBlank) {
        const replay = await manager.ensureBlank(request, signal);
        if (!replay.ok) throw new Error(replay.error.code);
        assert.equal(replay.value.sessionId, result.value.sessionId, 'Lost reply created a duplicate session');
      }
      const frame = await first('session/follow', { request: { address: { kind: 'session', sessionId: id } } });
      assert.equal(frame.header.id, id);
      assert.equal(frame.header.cwd, path);
      const workspace = (await first('workspace/follow', {})).value.items.find(/** @param {{path: string}} row */ row => row.path === path);
      assert.deepEqual(workspace.sessionIds, [id]);
      console.log(JSON.stringify({ client: mode, used, verified: true }));
    }
  } finally {
    registry.unregister(target.targetKey);
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
