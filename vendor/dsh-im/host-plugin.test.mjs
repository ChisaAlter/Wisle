import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createImHostPlugin } from './plugin-src/host/index.mjs';

const PACKAGE_ROOT = path.dirname(fileURLToPath(import.meta.url));
const ALL_CHANNEL_RPCS = [
  '/feishu',
  '/weixin',
  '/dingtalk',
  '/wecom',
  '/qq',
  '/slack',
  '/telegram',
  '/discord',
  '/whatsapp',
  '/office',
];

function createMockHostContext() {
  const rpcHandlers = new Map();
  const effectCleanups = [];
  const injectedDeps = [];
  const webServer = { port: 3080 };
  const credentials = {
    async resolve() { return undefined; },
    async set() {},
    async unset() {},
  };
  const base = {
    webServer,
    credentials,
    connection: {
      rpc: {
        handle(channel, handler, options) {
          rpcHandlers.set(channel, { handler, options });
          return () => {
            if (rpcHandlers.get(channel)?.handler === handler) {
              rpcHandlers.delete(channel);
            }
          };
        },
      },
    },
    get(serviceName) {
      if (serviceName === 'webServer') return webServer;
      if (serviceName === 'credentials') return credentials;
      return undefined;
    },
    extend(properties) {
      return { ...this, ...properties };
    },
    inject(deps) {
      injectedDeps.push(deps);
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') effectCleanups.push(cleanup);
      return cleanup;
    },
    logger() {
      return { error() {}, warn() {}, info() {}, debug() {} };
    },
  };
  return {
    context: base,
    rpcHandlers,
    injectedDeps,
    async dispose() {
      for (const cleanup of effectCleanups.splice(0).reverse()) {
        await cleanup();
      }
    },
  };
}

test('host channels receive webServer from the rc.1 scoped service lookup', async () => {
  const webServer = { port: 3080 };
  const seen = [];
  const applyChannel = async (ctx) => {
    seen.push(ctx.webServer);
  };
  const context = {
    get(name) {
      return name === 'webServer' ? webServer : undefined;
    },
    extend(properties) {
      return { ...this, ...properties };
    },
    inject() {},
    logger() {
      return { error() {} };
    },
  };

  await createImHostPlugin({
    applyFeishu: applyChannel,
    applyWeixin: applyChannel,
    applyDingtalk: applyChannel,
    applyWecom: applyChannel,
    applyQq: applyChannel,
    applySlack: applyChannel,
    applyTelegram: applyChannel,
    applyDiscord: applyChannel,
    applyOffice: applyChannel,
    applyWhatsapp: applyChannel,
  }).apply(context, {});

  assert.equal(seen.length, 10);
  assert.ok(seen.every((value) => value === webServer));
});

test('thin host registers all channel RPCs, single-owner RPC, and outbound tool while loading 0 unconfigured channels', async (t) => {
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-im-thin-empty-'));
  const mock = createMockHostContext();
  t.after(async () => {
    await mock.dispose();
    fs.rmSync(dshHome, { recursive: true, force: true });
  });

  const loaded = [];
  let releaseLoad;
  const loadGate = new Promise((resolve) => { releaseLoad = resolve; });

  await createImHostPlugin({
    loadChannel: async (channelId) => {
      loaded.push(channelId);
      await loadGate;
      return async (ctx) => {
        ctx.connection.rpc.handle(`/${channelId}`, async (endpoint, payload) => ({
          ok: true,
          value: { channelId, endpoint, payload },
        }));
      };
    },
  }).apply(mock.context, { dshHome });

  assert.deepEqual(loaded, [], 'no channel chunk may load when no channel is configured');
  assert.ok(mock.rpcHandlers.has('/dsh-im'), 'single-owner RPC must be registered upfront');
  for (const rpcChannel of ALL_CHANNEL_RPCS) {
    assert.ok(mock.rpcHandlers.has(rpcChannel), `${rpcChannel} discovery/config RPC must be registered upfront`);
  }
  assert.ok(
    mock.injectedDeps.some((deps) => Array.isArray(deps) && deps.includes('tools') && deps.includes('systemPrompt')),
    'shared outbound artifact tool must stay registered in the thin host',
  );

  // Concurrent RPC calls to a dormant channel trigger exactly one dynamic load.
  const whatsappHandler = mock.rpcHandlers.get('/whatsapp').handler;
  const firstCall = whatsappHandler('connection.status', {});
  const secondCall = whatsappHandler('connection.status', {});
  releaseLoad();
  const [r1, r2] = await Promise.all([firstCall, secondCall]);

  assert.deepEqual(loaded, ['whatsapp'], 'only the invoked channel should load once under concurrent RPCs');
  assert.deepEqual(r1, { ok: true, value: { channelId: 'whatsapp', endpoint: 'connection.status', payload: {} } });
  assert.deepEqual(r2, { ok: true, value: { channelId: 'whatsapp', endpoint: 'connection.status', payload: {} } });
});

test('thin host eagerly loads only channels with persisted config and keeps empty channels dormant', async (t) => {
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-im-thin-partial-'));
  const mock = createMockHostContext();
  t.after(async () => {
    await mock.dispose();
    fs.rmSync(dshHome, { recursive: true, force: true });
  });

  const feishuDir = path.join(dshHome, 'integrations', 'dsh-feishu');
  fs.mkdirSync(feishuDir, { recursive: true });
  fs.writeFileSync(path.join(feishuDir, 'config.json'), JSON.stringify({
    version: 2,
    bots: [{ id: 'bot-1', appId: 'cli_test' }],
  }), 'utf8');

  const weixinDir = path.join(dshHome, 'integrations', 'dsh-weixin');
  fs.mkdirSync(weixinDir, { recursive: true });
  fs.writeFileSync(path.join(weixinDir, 'config.json'), JSON.stringify({
    version: 1,
    accounts: [],
  }), 'utf8');

  const loaded = [];
  await createImHostPlugin({
    loadChannel: async (channelId) => {
      loaded.push(channelId);
      return async (ctx) => {
        ctx.connection.rpc.handle(`/${channelId}`, async () => ({ ok: true, value: { channelId } }));
      };
    },
  }).apply(mock.context, { dshHome });

  assert.deepEqual(loaded, ['feishu'], 'only configured feishu channel should load at boot');
  assert.ok(mock.rpcHandlers.has('/feishu'));
  assert.ok(mock.rpcHandlers.has('/weixin'));
  assert.ok(mock.rpcHandlers.has('/whatsapp'));
});

test('built lib/index.js keeps heavy SDKs out of static import graph and lazily activates channels on RPC', async (t) => {
  const libDir = path.join(PACKAGE_ROOT, 'lib');
  const entryFile = path.join(libDir, 'index.js');
  const visited = new Set();
  const queue = [entryFile];
  const heavyPattern = /@larksuiteoapi|@whiskeysockets\/baileys|protobufjs|dingtalk-stream|@tencent-connect\/qqbot|@wecom\/aibot-node-sdk|qrcode|https-proxy-agent/i;

  while (queue.length > 0) {
    const file = queue.shift();
    if (visited.has(file)) continue;
    visited.add(file);
    const source = fs.readFileSync(file, 'utf8');
    assert.equal(
      heavyPattern.test(source),
      false,
      `static import graph file ${path.relative(libDir, file)} must not contain heavy channel SDKs`,
    );
    for (const match of source.matchAll(/\bfrom\s*["'](\.[^"']+)["']/g)) {
      queue.push(path.resolve(path.dirname(file), match[1]));
    }
  }

  const staticBytes = [...visited].reduce((sum, file) => sum + fs.statSync(file).size, 0);
  assert.ok(staticBytes < 350_000, `expected thin host static graph < 350KB, got ${staticBytes} bytes`);

  // End-to-end built bundle test: cold apply with empty dshHome + on-demand RPC activation.
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-im-built-lazy-'));
  const mock = createMockHostContext();
  t.after(async () => {
    await mock.dispose();
    fs.rmSync(dshHome, { recursive: true, force: true });
  });

  const built = await import(pathToFileURL(entryFile).href);
  await built.apply(mock.context, { dshHome });
  assert.ok(mock.rpcHandlers.has('/dsh-im'));
  for (const rpcChannel of ALL_CHANNEL_RPCS) {
    assert.ok(mock.rpcHandlers.has(rpcChannel), `built host must expose ${rpcChannel}`);
  }

  for (const rpcChannel of ALL_CHANNEL_RPCS) {
    const handler = mock.rpcHandlers.get(rpcChannel).handler;
    const cancelled = await handler('connection.status', {}, AbortSignal.abort());
    assert.equal(cancelled.error.code, 'cancelled', rpcChannel);
    assert.deepEqual(cancelled.error.details, {}, rpcChannel);
    const invalid = await handler('unknown.endpoint', {});
    assert.equal(invalid.ok, false, rpcChannel);
    assert.equal(typeof invalid.error.message, 'string', rpcChannel);
    assert.ok(invalid.error.details && !Array.isArray(invalid.error.details), rpcChannel);
  }
  const telegramStatus = await mock.rpcHandlers.get('/telegram').handler('connection.status', {});
  assert.equal(telegramStatus.ok, true);
  assert.deepEqual(telegramStatus.value.bots, []);
});
