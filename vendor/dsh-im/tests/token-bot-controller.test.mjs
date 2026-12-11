import assert from 'node:assert/strict';
import test from 'node:test';

import { TokenBotController } from '../src/channels/shared/token-bot-controller.mjs';

function makeControllerFixture({
  initialConfigs = [],
  initialTokens = {},
  inspectToken = async (token) => ({ platformId: `plat-${token}`, name: `Bot ${token}`, username: `u_${token}` }),
  saveError = null,
  startErrorsByBotId = new Map(),
} = {}) {
  const configs = new Map(initialConfigs.map((c) => [c.botId, { ...c }]));
  const creds = new Map(Object.entries(initialTokens));
  const warnings = [];
  const started = [];
  const stopped = [];

  const credentials = {
    resolve: async (ref) => (creds.has(ref) ? { value: creds.get(ref) } : undefined),
    set: async (ref, val) => { creds.set(ref, val); },
    unset: async (ref) => { creds.delete(ref); },
  };

  const configStore = {
    list: () => [...configs.values()],
    get: (botId) => configs.get(botId) ?? null,
    getByPlatformId: (platformId) => [...configs.values()].find((c) => c.platformId === platformId) ?? null,
    save: async (cfg) => {
      if (saveError) throw saveError;
      configs.set(cfg.botId, { ...cfg });
      return cfg;
    },
    remove: async (botId) => { configs.delete(botId); },
  };

  const controller = new TokenBotController({
    descriptor: { key: 'telegram', label: 'Telegram', connectionLabel: '长轮询' },
    credentials,
    configStore,
    inspectToken,
    deriveIdentity: (platformId) => ({ botId: `bot-${platformId}`, tokenRef: `ref-${platformId}` }),
    maskPlatformId: (id) => `***${String(id).slice(-4)}`,
    createRuntime: async ({ botId, token }) => {
      const runtime = {
        status: {
          ready: false,
          connectionState: 'offline',
          harnessReachable: false,
          messagesReceived: 0,
          messagesReplied: 0,
        },
        start: async () => {
          started.push({ botId, token });
          const err = startErrorsByBotId.get(botId);
          if (err) throw err;
          runtime.status = {
            ...runtime.status,
            ready: true,
            connectionState: 'connected',
            harnessReachable: true,
          };
        },
        stop: async () => {
          stopped.push(botId);
          runtime.status.ready = false;
          runtime.status.connectionState = 'offline';
        },
      };
      return runtime;
    },
    logger: { warn: (...args) => warnings.push(args) },
  });

  return { controller, configs, creds, warnings, started, stopped };
}

test('TokenBotController.initialize reports missing credentials and isolates runtime startup errors per bot', async () => {
  const fx = makeControllerFixture({
    initialConfigs: [
      { botId: 'bot-missing', platformId: 'p1', tokenRef: 'ref-missing', name: 'Missing', username: 'm' },
      { botId: 'bot-fail', platformId: 'p2', tokenRef: 'ref-fail', name: 'Failing', username: 'f' },
      { botId: 'bot-ok', platformId: 'p3', tokenRef: 'ref-ok', name: 'Healthy', username: 'ok' },
    ],
    initialTokens: {
      'ref-fail': 'tok-fail',
      'ref-ok': 'tok-ok',
    },
    startErrorsByBotId: new Map([['bot-fail', new Error('socket_timeout')]]),
  });

  const status = await fx.controller.initialize();
  assert.equal(status.state, 'degraded');
  assert.deepEqual(status.totals, { configured: 3, connected: 1 });

  const byId = new Map(status.bots.map((b) => [b.botId, b]));
  assert.equal(byId.get('bot-missing').state, 'error');
  assert.equal(byId.get('bot-missing').error.code, 'missing-token');

  assert.equal(byId.get('bot-fail').state, 'error');
  assert.equal(byId.get('bot-fail').error.code, 'connection-failed');
  assert.equal(fx.stopped.includes('bot-fail'), true);
  assert.equal(fx.warnings.length, 1);

  assert.equal(byId.get('bot-ok').state, 'connected');
  assert.equal(byId.get('bot-ok').connected, true);
  assert.equal(byId.get('bot-ok').error, null);

  await fx.controller.close();
});

test('TokenBotController.bindCredentials rolls back credentials on config save failure and isolates runtime startup errors', async () => {
  // 1. Rollback restores previous credential when configStore.save fails on existing bot
  const fxExisting = makeControllerFixture({
    initialConfigs: [
      { botId: 'bot-plat-new', platformId: 'plat-new', tokenRef: 'ref-plat-new', name: 'Old', username: 'old' },
    ],
    initialTokens: { 'ref-plat-new': 'old-secret-token' },
    inspectToken: async () => ({ platformId: 'plat-new', name: 'New', username: 'new' }),
    saveError: new Error('disk_full'),
  });
  await assert.rejects(() => fxExisting.controller.bindCredentials({ token: 'new-secret-token' }), /disk_full/);
  assert.equal(fxExisting.creds.get('ref-plat-new'), 'old-secret-token');

  // 2. Rollback unsets credential when configStore.save fails for brand-new bot
  const fxNew = makeControllerFixture({
    inspectToken: async () => ({ platformId: 'plat-fresh', name: 'Fresh', username: 'fresh' }),
    saveError: new Error('write_denied'),
  });
  await assert.rejects(() => fxNew.controller.bindCredentials({ token: 'fresh-token' }), /write_denied/);
  assert.equal(fxNew.creds.has('ref-plat-fresh'), false);

  // 3. Runtime startup error after save is isolated: config persists and status reports connection-failed
  const fxStartErr = makeControllerFixture({
    inspectToken: async () => ({ platformId: 'plat-err', name: 'Flaky', username: 'flaky' }),
    startErrorsByBotId: new Map([['bot-plat-err', new Error('handshake_failed')]]),
  });
  const afterBind = await fxStartErr.controller.bindCredentials({ token: 'tok-flaky' });
  assert.equal(fxStartErr.configs.has('bot-plat-err'), true);
  assert.equal(fxStartErr.creds.get('ref-plat-err'), 'tok-flaky');
  assert.equal(afterBind.bots[0].state, 'error');
  assert.equal(afterBind.bots[0].error.code, 'connection-failed');

  // 4. Happy-path bind + invalid token rejection
  const fxOk = makeControllerFixture();
  await assert.rejects(() => fxOk.controller.bindCredentials({ token: '   ' }), TypeError);
  const okStatus = await fxOk.controller.bindCredentials({ token: 'good' });
  assert.equal(okStatus.state, 'connected');
  assert.equal(okStatus.totals.connected, 1);
  await fxOk.controller.close();
  await assert.rejects(() => fxOk.controller.bindCredentials({ token: 'after-close' }), /closed/);
});
