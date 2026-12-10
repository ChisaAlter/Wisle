import test from 'node:test';
import assert from 'node:assert/strict';
import {
  INTERNAL_SECRETS_KEY,
  storeInternalSecrets,
} from '../../dsh-shared/lib/internal-secret.mjs';
import { apply as applyHostPlugin } from '../lib/index.js';
import {
  registerCloudCredentialDecorator,
  resolveCredentialControlConfig,
  sanitizeCloudCredentialRecord,
} from '../lib/cloud-credential-decorator.js';

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function createFakeCredsCtx(credentials) {
  const injectedDeps = [];
  const effects = [];
  const ctx = {
    credentials,
    provide: () => undefined,
    effect(fn, label) {
      const cleanup = fn();
      effects.push({ label, cleanup });
      return cleanup;
    },
    inject(deps, cb) {
      injectedDeps.push(deps);
      return cb(ctx);
    },
  };
  return { ctx, injectedDeps, effects };
}

test('cloud-credential-decorator stays completely inactive without desktop install url and token', () => {
  assert.equal(resolveCredentialControlConfig({ env: {} }), null);
  assert.equal(resolveCredentialControlConfig({ env: { DSH_DESKTOP_INSTALL_URL: 'http://127.0.0.1:9999' } }), null);

  const originalResolve = async () => ({ value: 'sk-local', source: 'local' });
  const base = { resolve: originalResolve };
  const { ctx, injectedDeps } = createFakeCredsCtx(base);
  const handle = registerCloudCredentialDecorator(ctx, { env: {} });
  assert.equal(handle.active, false);
  assert.equal(injectedDeps.length, 0);
  assert.equal(base.resolve, originalResolve);
  handle.dispose();
});

test('sanitizeCloudCredentialRecord strips refresh credentials and enforces >300_000ms TTL safety margin', () => {
  const nowMs = 1_700_000_000_000;
  const sanitized = sanitizeCloudCredentialRecord({
    record: {
      kind: 'grant',
      payload: {
        type: 'oauth',
        access: 'atk-safe',
        refresh: 'rtk-must-strip',
        refreshToken: 'rtk-must-strip-2',
        refresh_token: 'rtk-must-strip-3',
        clientSecret: 'sec-must-strip',
        client_secret: 'sec-must-strip-2',
        expires: nowMs + 600_000,
        accountId: 'acc-1',
      },
    },
  }, () => nowMs);

  assert.deepEqual(sanitized, {
    kind: 'grant',
    payload: {
      type: 'oauth',
      access: 'atk-safe',
      expires: nowMs + 600_000,
      accountId: 'acc-1',
    },
  });
  assert.equal(Object.hasOwn(sanitized.payload, 'refresh'), false);
  assert.equal(Object.hasOwn(sanitized.payload, 'refreshToken'), false);
  assert.equal(Object.hasOwn(sanitized.payload, 'refresh_token'), false);
  assert.equal(Object.hasOwn(sanitized.payload, 'clientSecret'), false);
  assert.equal(Object.hasOwn(sanitized.payload, 'client_secret'), false);

  assert.throws(
    () => sanitizeCloudCredentialRecord({
      record: {
        kind: 'grant',
        payload: { type: 'oauth', access: 'atk-short', expires: nowMs + 300_000 },
      },
    }, () => nowMs),
    (err) => err?.code === 'CREDENTIAL_TTL_TOO_SHORT',
  );

  assert.throws(
    () => sanitizeCloudCredentialRecord({
      authKind: 'oauth',
      expires: nowMs + 900_000,
    }, () => nowMs),
    (err) => err?.code === 'CREDENTIAL_INVALID',
  );
});

test('cloud-credential-decorator intercepts read calls, falls back on miss/outage, keeps write methods untouched, and restores original methods', async () => {
  let nowMs = 1_700_000_000_000;
  const writeLog = [];

  class LocalCredentials {
    async resolve(ref) { return { value: `local:${ref}`, source: 'local-file' }; }
    async describe(ref) { return { configured: true, source: 'local-file', writable: true, masked: ref }; }
    async readRecord(key) { return { kind: 'api-key', key: `local-key:${key}` }; }
    async listRecords() { return [{ key: 'local:only', kind: 'api-key' }, { key: 'shared:key', kind: 'api-key' }]; }
    async set(ref, value) { writeLog.push(['set', ref, value]); return true; }
    async unset(ref) { writeLog.push(['unset', ref]); return true; }
    async modifyRecord(key, fn) { writeLog.push(['modifyRecord', key, typeof fn]); return 'modified'; }
    async deleteRecord(key) { writeLog.push(['deleteRecord', key]); return true; }
  }

  const base = new LocalCredentials();
  const origSet = base.set;
  const origUnset = base.unset;
  const origModify = base.modifyRecord;
  const origDelete = base.deleteRecord;

  const requests = [];
  let mode = 'normal';
  const fetchImpl = async (url, init) => {
    requests.push({ url, init, body: JSON.parse(init.body) });
    if (mode === 'network-down') {
      throw new Error('control socket closed');
    }
    const { action, ref, key } = JSON.parse(init.body);
    if (action === 'resolve-ref' && ref === 'api_key:anthropic') {
      return jsonResponse({ ok: true, hit: true, value: 'sk-cloud-ant', source: 'cloud-sync' });
    }
    if (action === 'describe-ref' && ref === 'api_key:anthropic') {
      return jsonResponse({ ok: true, hit: true, info: { configured: true, source: 'cloud-sync', writable: false, masked: 'sk-...ant' } });
    }
    if (action === 'read-record' && key === 'oauth:openai') {
      return jsonResponse({
        ok: true,
        hit: true,
        record: {
          kind: 'grant',
          payload: {
            type: 'oauth',
            access: 'atk-cloud',
            refresh: 'rtk-never-expose',
            refreshToken: 'rtk-never-expose-2',
            expires: nowMs + 900_000,
          },
        },
      });
    }
    if (action === 'list-records') {
      return jsonResponse({
        ok: true,
        hit: true,
        records: [
          { key: 'shared:key', kind: 'grant' },
          { key: 'cloud:new', kind: 'api-key' },
        ],
      });
    }
    return jsonResponse({ ok: true, hit: false });
  };

  const { ctx, effects } = createFakeCredsCtx(base);
  const handle = registerCloudCredentialDecorator(ctx, {
    env: {
      DSH_DESKTOP_INSTALL_URL: 'http://127.0.0.1:43120/',
      DSH_DESKTOP_INSTALL_TOKEN: 'secret-token-1',
    },
    fetchImpl,
    now: () => nowMs,
  });
  assert.equal(handle.active, true);

  // Mode A cloud hits
  assert.deepEqual(await base.resolve('api_key:anthropic'), { value: 'sk-cloud-ant', source: 'cloud-sync' });
  assert.equal(requests[0].url, 'http://127.0.0.1:43120/desktop/cloud-credentials');
  assert.equal(requests[0].init.headers.Authorization, 'Bearer secret-token-1');

  assert.deepEqual(await base.describe('api_key:anthropic'), {
    configured: true,
    source: 'cloud-sync',
    writable: false,
    masked: 'sk-...ant',
  });

  const rec = await base.readRecord('oauth:openai');
  assert.deepEqual(rec, {
    kind: 'grant',
    payload: { type: 'oauth', access: 'atk-cloud', expires: nowMs + 900_000 },
  });

  const listed = await base.listRecords();
  assert.deepEqual(listed, [
    { key: 'local:only', kind: 'api-key' },
    { key: 'shared:key', kind: 'grant' },
    { key: 'cloud:new', kind: 'api-key' },
  ]);

  // Misses fall through to native base cleanly
  assert.deepEqual(await base.resolve('api_key:local-only'), { value: 'local:api_key:local-only', source: 'local-file' });
  assert.deepEqual(await base.readRecord('local-key-1'), { kind: 'api-key', key: 'local-key:local-key-1' });

  // Non-strict channel outage falls back cleanly after lookup cache TTL elapses
  nowMs += 6_000;
  mode = 'network-down';
  assert.deepEqual(await base.resolve('api_key:anthropic'), { value: 'local:api_key:anthropic', source: 'local-file' });

  // Write methods remain identical references and operate untouched on base
  assert.equal(base.set, origSet);
  assert.equal(base.unset, origUnset);
  assert.equal(base.modifyRecord, origModify);
  assert.equal(base.deleteRecord, origDelete);
  await base.set('ref1', 'val1');
  await base.unset('ref1');
  await base.modifyRecord('k1', () => ({}));
  await base.deleteRecord('k1');
  assert.equal(writeLog.length, 4);

  // Disposing restores prototype lookup cleanly and ceases network calls
  mode = 'normal';
  const countBeforeDispose = requests.length;
  assert.equal(effects.length, 1);
  effects[0].cleanup();
  assert.equal(Object.getOwnPropertyDescriptor(base, 'resolve'), undefined);
  assert.equal(base.resolve, LocalCredentials.prototype.resolve);
  assert.deepEqual(await base.resolve('api_key:anthropic'), { value: 'local:api_key:anthropic', source: 'local-file' });
  assert.equal(requests.length, countBeforeDispose);
});

test('cloud-credential-decorator throws in strict mode on outage and restores own property descriptors on host apply', async () => {
  const customResolve = async (ref) => ({ value: `own:${ref}`, source: 'own' });
  const credObj = {
    resolve: customResolve,
    describe: async () => ({ configured: true, source: 'own', writable: true }),
    readRecord: async () => undefined,
    listRecords: async () => [],
  };
  const { ctx } = createFakeCredsCtx(credObj);
  const handle = registerCloudCredentialDecorator(ctx, {
    env: {
      DSH_DESKTOP_INSTALL_URL: 'http://127.0.0.1:43120',
      DSH_DESKTOP_INSTALL_TOKEN: 'tok-strict',
      WISLE_CLOUD_CREDENTIALS_STRICT: '1',
    },
    fetchImpl: async () => {
      throw new Error('control down');
    },
  });
  await assert.rejects(
    () => credObj.resolve('api_key:openai'),
    (err) => err?.code === 'CREDENTIAL_CHANNEL_UNAVAILABLE',
  );
  handle.dispose();
  assert.equal(credObj.resolve, customResolve);
  assert.deepEqual(await credObj.resolve('api_key:openai'), { value: 'own:api_key:openai', source: 'own' });

  // Verify process.env.DSH_DESKTOP_INSTALL_TOKEN never falls back when internalSecret store is empty,
  // and apply(ctx) in lib/index.js activates via storeInternalSecrets(...) instead.
  const prevUrl = process.env.DSH_DESKTOP_INSTALL_URL;
  const prevEnvToken = process.env.DSH_DESKTOP_INSTALL_TOKEN;
  const prevIsolated = process.env.WISLE_RUNNER_ISOLATED;
  const prevSecretsStore = globalThis[INTERNAL_SECRETS_KEY];

  process.env.DSH_DESKTOP_INSTALL_URL = 'http://127.0.0.1:43999';
  process.env.DSH_DESKTOP_INSTALL_TOKEN = 'env-token-must-not-be-read';
  delete process.env.WISLE_RUNNER_ISOLATED;
  try {
    storeInternalSecrets([]);
    assert.equal(resolveCredentialControlConfig(), null);
    assert.equal(resolveCredentialControlConfig({ env: process.env }), null);
    const leakedCtx = createFakeCredsCtx({
      resolve: customResolve,
      describe: credObj.describe,
      readRecord: credObj.readRecord,
      listRecords: credObj.listRecords,
    });
    const deniedHandle = registerCloudCredentialDecorator(leakedCtx.ctx);
    assert.equal(deniedHandle.active, false);
    assert.equal(leakedCtx.injectedDeps.length, 0);
    assert.equal(leakedCtx.ctx.credentials.resolve, customResolve);

    delete process.env.DSH_DESKTOP_INSTALL_TOKEN;
    storeInternalSecrets([['DSH_DESKTOP_INSTALL_TOKEN', 'tok-apply']]);
    const appCtx = createFakeCredsCtx({
      resolve: customResolve,
      describe: credObj.describe,
      readRecord: credObj.readRecord,
      listRecords: credObj.listRecords,
    });
    applyHostPlugin(appCtx.ctx);
    assert.deepEqual(appCtx.injectedDeps, [['credentials']]);
    assert.notEqual(appCtx.ctx.credentials.resolve, customResolve);
    appCtx.effects.forEach((e) => e.cleanup?.());
    assert.equal(appCtx.ctx.credentials.resolve, customResolve);
  } finally {
    if (prevUrl === undefined) delete process.env.DSH_DESKTOP_INSTALL_URL;
    else process.env.DSH_DESKTOP_INSTALL_URL = prevUrl;
    if (prevEnvToken === undefined) delete process.env.DSH_DESKTOP_INSTALL_TOKEN;
    else process.env.DSH_DESKTOP_INSTALL_TOKEN = prevEnvToken;
    if (prevIsolated === undefined) delete process.env.WISLE_RUNNER_ISOLATED;
    else process.env.WISLE_RUNNER_ISOLATED = prevIsolated;
    if (prevSecretsStore === undefined) delete globalThis[INTERNAL_SECRETS_KEY];
    else globalThis[INTERNAL_SECRETS_KEY] = prevSecretsStore;
  }
});

test('cloud-credential-decorator caches hit/miss outcomes within TTL, coalesces concurrent requests, and clears cache on dispose', async () => {
  let nowMs = 1_700_000_000_000;
  let fetchCount = 0;
  /** @type {Array<{ action: string, ref?: string, key?: string }>} */
  const bodies = [];

  const base = {
    resolve: async (ref) => ({ value: `local:${ref}`, source: 'local-file' }),
    describe: async (ref) => ({ configured: true, source: 'local-file', writable: true, masked: ref }),
    readRecord: async (key) => ({ kind: 'api-key', key: `local-rec:${key}` }),
    listRecords: async () => [{ key: 'local:only', kind: 'api-key' }],
  };

  const fetchImpl = async (_url, init) => {
    fetchCount += 1;
    const body = JSON.parse(init.body);
    bodies.push(body);
    await new Promise((r) => setTimeout(r, 15));
    if (body.action === 'resolve-ref' && body.ref === 'CLOUD_KEY') {
      return jsonResponse({ ok: true, hit: true, value: 'sk-cloud', source: 'cloud-sync' });
    }
    if (body.action === 'describe-ref' && body.ref === 'CLOUD_KEY') {
      return jsonResponse({ ok: true, hit: true, info: { configured: true, source: 'cloud-sync', writable: false, masked: 'sk-***' } });
    }
    if (body.action === 'read-record' && body.key === 'llm-pi-ai/deepseek') {
      return jsonResponse({ ok: true, hit: true, record: { kind: 'api-key', key: 'sk-ds' } });
    }
    if (body.action === 'list-records') {
      return jsonResponse({ ok: true, hit: true, records: [{ key: 'cloud:ds', kind: 'api-key' }] });
    }
    return jsonResponse({ ok: true, hit: false });
  };

  const { ctx } = createFakeCredsCtx(base);
  const handle = registerCloudCredentialDecorator(ctx, {
    env: {
      DSH_DESKTOP_INSTALL_URL: 'http://127.0.0.1:43120',
      DSH_DESKTOP_INSTALL_TOKEN: 'tok-cache',
    },
    fetchImpl,
    now: () => nowMs,
    cacheTtlMs: 5_000,
  });

  // 1. Concurrent identical requests coalesce into a single loopback POST per distinct key.
  const [r1, r2, r3, m1, m2] = await Promise.all([
    base.resolve('CLOUD_KEY'),
    base.resolve('CLOUD_KEY'),
    base.resolve('CLOUD_KEY'),
    base.resolve('LOCAL_ONLY'),
    base.resolve('LOCAL_ONLY'),
  ]);
  assert.deepEqual(r1, { value: 'sk-cloud', source: 'cloud-sync' });
  assert.deepEqual(r2, { value: 'sk-cloud', source: 'cloud-sync' });
  assert.deepEqual(r3, { value: 'sk-cloud', source: 'cloud-sync' });
  assert.deepEqual(m1, { value: 'local:LOCAL_ONLY', source: 'local-file' });
  assert.deepEqual(m2, { value: 'local:LOCAL_ONLY', source: 'local-file' });
  assert.equal(fetchCount, 2, 'concurrent identical requests must coalesce');

  // 2. Repeated positive and negative lookups within 5s TTL trigger 0 additional loopback POSTs.
  nowMs += 4_000;
  for (let i = 0; i < 10; i += 1) {
    assert.deepEqual(await base.resolve('CLOUD_KEY'), { value: 'sk-cloud', source: 'cloud-sync' });
    assert.deepEqual(await base.resolve('LOCAL_ONLY'), { value: 'local:LOCAL_ONLY', source: 'local-file' });
  }
  assert.equal(fetchCount, 2, 'positive and negative hits must reuse decorator TTL cache');

  // describe, readRecord, and listRecords also cache hits and misses.
  assert.equal((await base.describe('CLOUD_KEY')).source, 'cloud-sync');
  assert.equal((await base.describe('CLOUD_KEY')).source, 'cloud-sync');
  assert.equal((await base.describe('LOCAL_ONLY')).source, 'local-file');
  assert.equal((await base.describe('LOCAL_ONLY')).source, 'local-file');
  assert.equal((await base.readRecord('llm-pi-ai/deepseek')).key, 'sk-ds');
  assert.equal((await base.readRecord('llm-pi-ai/deepseek')).key, 'sk-ds');
  assert.equal((await base.readRecord('llm-pi-ai/local-only')).key, 'local-rec:llm-pi-ai/local-only');
  assert.equal((await base.readRecord('llm-pi-ai/local-only')).key, 'local-rec:llm-pi-ai/local-only');
  assert.equal((await base.listRecords()).length, 2);
  assert.equal((await base.listRecords()).length, 2);
  assert.equal(fetchCount, 7);

  // 3. After TTL expires, next lookup hits loopback again.
  nowMs += 5_001;
  assert.deepEqual(await base.resolve('CLOUD_KEY'), { value: 'sk-cloud', source: 'cloud-sync' });
  assert.equal(fetchCount, 8);

  // 4. Disposing clears cache and restores original methods; re-registering starts with an empty cache.
  handle.dispose();
  assert.deepEqual(await base.resolve('CLOUD_KEY'), { value: 'local:CLOUD_KEY', source: 'local-file' });
  assert.equal(fetchCount, 8);

  const handle2 = registerCloudCredentialDecorator(ctx, {
    env: {
      DSH_DESKTOP_INSTALL_URL: 'http://127.0.0.1:43120',
      DSH_DESKTOP_INSTALL_TOKEN: 'tok-cache',
    },
    fetchImpl,
    now: () => nowMs,
    cacheTtlMs: 5_000,
  });
  assert.deepEqual(await base.resolve('CLOUD_KEY'), { value: 'sk-cloud', source: 'cloud-sync' });
  assert.equal(fetchCount, 9);
  handle2.dispose();
});

test('cloud-credential-decorator re-validates OAuth 5-min TTL on cached readRecord hits and never caches unavailable outcomes', async () => {
  let nowMs = 1_700_000_000_000;
  let oauthFetchCount = 0;
  let outageFetchCount = 0;
  let channelDown = true;

  const base = {
    resolve: async (ref) => ({ value: `local:${ref}`, source: 'local-file' }),
    describe: async () => ({ configured: false, source: 'local-file', writable: true }),
    readRecord: async () => undefined,
    listRecords: async () => [],
  };

  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.action === 'read-record' && body.key === 'llm-pi-ai/openai-codex') {
      oauthFetchCount += 1;
      return jsonResponse({
        ok: true,
        hit: true,
        record: {
          kind: 'grant',
          payload: {
            type: 'oauth',
            access: `atk-${oauthFetchCount}`,
            refresh: 'must-never-be-cached',
            refreshToken: 'must-never-be-cached-2',
            clientSecret: 'must-never-be-cached-3',
            // First token has 5m + 2s remaining; second token has 15m remaining.
            expires: oauthFetchCount === 1 ? nowMs + 302_000 : nowMs + 900_000,
          },
        },
      });
    }
    if (body.action === 'resolve-ref' && body.ref === 'FLAKY_KEY') {
      outageFetchCount += 1;
      if (channelDown) {
        throw new Error('temporary outage');
      }
      return jsonResponse({ ok: true, hit: true, value: 'sk-recovered', source: 'cloud-sync' });
    }
    return jsonResponse({ ok: true, hit: false });
  };

  const { ctx } = createFakeCredsCtx(base);
  const handle = registerCloudCredentialDecorator(ctx, {
    env: {
      DSH_DESKTOP_INSTALL_URL: 'http://127.0.0.1:43120',
      DSH_DESKTOP_INSTALL_TOKEN: 'tok-oauth',
    },
    fetchImpl,
    now: () => nowMs,
    cacheTtlMs: 5_000,
  });

  // First OAuth read succeeds and strips forbidden keys.
  const first = await base.readRecord('llm-pi-ai/openai-codex');
  assert.equal(first.payload.access, 'atk-1');
  assert.equal('refresh' in first.payload, false);
  assert.equal('refreshToken' in first.payload, false);
  assert.equal('clientSecret' in first.payload, false);
  assert.equal(oauthFetchCount, 1);

  // 1s later: remaining TTL is 301s (> 300s) and within 5s cache TTL -> serves cached grant.
  nowMs += 1_000;
  const cached = await base.readRecord('llm-pi-ai/openai-codex');
  assert.equal(cached.payload.access, 'atk-1');
  assert.equal(oauthFetchCount, 1);

  // 2s later (3s total, STILL within 5s cache TTL): remaining TTL is 299s (<= 300s)!
  // Must evict cached grant immediately and re-fetch a fresh token.
  nowMs += 2_000;
  const refreshed = await base.readRecord('llm-pi-ai/openai-codex');
  assert.equal(refreshed.payload.access, 'atk-2');
  assert.equal(oauthFetchCount, 2);

  // Non-strict unavailable outcome must NOT be cached: recovery is immediate on next call.
  assert.deepEqual(await base.resolve('FLAKY_KEY'), { value: 'local:FLAKY_KEY', source: 'local-file' });
  assert.equal(outageFetchCount, 1);
  channelDown = false;
  assert.deepEqual(await base.resolve('FLAKY_KEY'), { value: 'sk-recovered', source: 'cloud-sync' });
  assert.equal(outageFetchCount, 2);
  handle.dispose();

  // Strict mode unavailable outcome must ALSO NOT be cached.
  channelDown = true;
  outageFetchCount = 0;
  const strictHandle = registerCloudCredentialDecorator(ctx, {
    env: {
      DSH_DESKTOP_INSTALL_URL: 'http://127.0.0.1:43120',
      DSH_DESKTOP_INSTALL_TOKEN: 'tok-strict',
      WISLE_CLOUD_CREDENTIALS_STRICT: '1',
    },
    fetchImpl,
    now: () => nowMs,
    cacheTtlMs: 5_000,
  });
  await assert.rejects(
    () => base.resolve('FLAKY_KEY'),
    (err) => err?.code === 'CREDENTIAL_CHANNEL_UNAVAILABLE',
  );
  assert.equal(outageFetchCount, 1);
  channelDown = false;
  assert.deepEqual(await base.resolve('FLAKY_KEY'), { value: 'sk-recovered', source: 'cloud-sync' });
  assert.equal(outageFetchCount, 2);
  strictHandle.dispose();
});

test('cloud-credential-decorator executes local listRecords and cloud list-records concurrently via Promise.all', async () => {
  let localStarted = false;
  let cloudStarted = false;
  let bothInFlightAtOnce = false;
  /** @type {() => void} */
  let releaseLocal = () => {};
  /** @type {() => void} */
  let releaseCloud = () => {};

  const localGate = new Promise((resolve) => { releaseLocal = resolve; });
  const cloudGate = new Promise((resolve) => { releaseCloud = resolve; });

  const base = {
    resolve: async () => undefined,
    describe: async () => undefined,
    readRecord: async () => undefined,
    listRecords: async () => {
      localStarted = true;
      if (cloudStarted) {
        bothInFlightAtOnce = true;
        releaseLocal();
        releaseCloud();
      }
      await localGate;
      return [{ key: 'local:one', kind: 'api-key' }];
    },
  };

  const fetchImpl = async () => {
    cloudStarted = true;
    if (localStarted) {
      bothInFlightAtOnce = true;
      releaseLocal();
      releaseCloud();
    }
    await cloudGate;
    return jsonResponse({ ok: true, hit: true, records: [{ key: 'cloud:two', kind: 'grant' }] });
  };

  const { ctx } = createFakeCredsCtx(base);
  const handle = registerCloudCredentialDecorator(ctx, {
    env: {
      DSH_DESKTOP_INSTALL_URL: 'http://127.0.0.1:43120',
      DSH_DESKTOP_INSTALL_TOKEN: 'tok-par',
    },
    fetchImpl,
  });

  const merged = await base.listRecords();
  assert.equal(bothInFlightAtOnce, true, 'local listRecords and cloud query must run concurrently');
  assert.deepEqual(merged, [
    { key: 'local:one', kind: 'api-key' },
    { key: 'cloud:two', kind: 'grant' },
  ]);
  handle.dispose();
});
