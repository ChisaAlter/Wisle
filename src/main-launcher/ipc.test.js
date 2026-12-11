'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');

const ipcModulePath = require.resolve('./ipc');

function loadSlimIpc(t, overrides = {}) {
  const createdServices = [];
  const registeredCalls = [];
  const startedDesktop = [];

  const mocks = {
    '../launcher/launcher-service': {
      createLauncherService: (opts) => {
        const svc = { __service: true, opts };
        createdServices.push(opts);
        return svc;
      },
    },
    '../main/ipc-launcher': {
      registerLauncherChannels: (opts) => {
        registeredCalls.push(opts);
      },
      configPayload: overrides.configPayload || (() => ({ ok: true })),
    },
    '../main/config': {
      loadConfig: overrides.loadConfig || (() => ({})),
    },
    '../main/render-mode': {
      getMinimalMode: overrides.getMinimalMode || (() => false),
    },
    '../main/ipc-components': overrides.ipcComponents || {
      register() {},
      contributeStatus: () => ({ components: [] }),
    },
    '../main/ipc-delta': overrides.ipcDelta || {
      register() {},
      contributeStatus: () => null,
    },
    '../launcher/runtime-install': {
      startExternalDesktop: () => {
        startedDesktop.push('started');
        return Promise.resolve({ ok: true });
      },
    },
  };

  const originalLoad = Module._load;
  t.mock.method(Module, '_load', function (request, parent, isMain) {
    if (parent && parent.filename === ipcModulePath && Object.prototype.hasOwnProperty.call(mocks, request)) {
      return mocks[request];
    }
    return originalLoad.call(this, request, parent, isMain);
  });

  delete require.cache[ipcModulePath];
  t.after(() => {
    delete require.cache[ipcModulePath];
  });

  const mod = require(ipcModulePath);
  return { mod, mocks, createdServices, registeredCalls, startedDesktop };
}

test('registerSlimIpc wires createLauncherService, registerLauncherChannels, and optional launcherConfirm', async (t) => {
  const customContributor = () => ({ deltaRecovery: { rollbackIncomplete: true } });
  const launcherConfirm = { ask: async () => true, register() {} };
  const { mod, mocks, createdServices, registeredCalls, startedDesktop } = loadSlimIpc(t);

  mod.registerSlimIpc({ launcherConfirm, statusContributors: [customContributor] });

  assert.equal(createdServices.length, 1);
  assert.equal(registeredCalls.length, 1);

  const svcOpts = createdServices[0];
  assert.equal(svcOpts.harness, null);
  assert.deepEqual(svcOpts.dsh.logs, []);
  assert.deepEqual(svcOpts.dsh.snapshot(), { state: 'external' });
  assert.deepEqual(await svcOpts.startHarness(), { ok: true });
  assert.equal(svcOpts.askLauncherConfirm, launcherConfirm.ask);
  assert.deepEqual(svcOpts.statusContributors, [
    mocks['../main/ipc-components'].contributeStatus,
    mocks['../main/ipc-delta'].contributeStatus,
    customContributor,
  ]);
  assert.deepEqual(await svcOpts.startDesktop(), { ok: true });
  assert.deepEqual(startedDesktop, ['started']);

  const regOpts = registeredCalls[0];
  assert.equal(regOpts.harness, null);
  assert.equal(regOpts.dsh, svcOpts.dsh);
  assert.equal(regOpts.startDesktop, svcOpts.startDesktop);
  assert.equal(await regOpts.recordBootRestart(), undefined);
  assert.equal(regOpts.extraChannels.length, 4);
  assert.equal(regOpts.extraChannels[1], mocks['../main/ipc-components']);
  assert.equal(regOpts.extraChannels[2], mocks['../main/ipc-delta']);
  assert.equal(regOpts.extraChannels[3], launcherConfirm);
});

test('registerSlimIpc omits launcherConfirm when not provided', (t) => {
  const { mod, createdServices, registeredCalls } = loadSlimIpc(t);

  mod.registerSlimIpc();

  assert.equal(createdServices[0].askLauncherConfirm, undefined);
  assert.equal(registeredCalls[0].extraChannels.length, 3);
});

test('renderModeChannel honors config minimalRender and falls back to getMinimalMode or false on error', (t) => {
  let config = { minimalRender: true };
  let minimalModeResult = false;
  let minimalModeThrows = false;

  const { mod, registeredCalls } = loadSlimIpc(t, {
    loadConfig: () => config,
    getMinimalMode: () => {
      if (minimalModeThrows) throw new Error('render-mode unavailable');
      return minimalModeResult;
    },
  });

  mod.registerSlimIpc();
  const renderModeChannel = registeredCalls[0].extraChannels[0];
  const handlers = new Map();
  renderModeChannel.register({
    handle: (channel, listener) => handlers.set(channel, listener),
  });

  const handler = handlers.get('shell:get-render-mode');
  assert.equal(typeof handler, 'function');

  // Config minimalRender === true short-circuits to true.
  minimalModeThrows = true;
  assert.equal(handler(), true);

  // When config.minimalRender is not true, falls back to getMinimalMode().
  config = { minimalRender: false };
  minimalModeThrows = false;
  minimalModeResult = true;
  assert.equal(handler(), true);

  minimalModeResult = false;
  assert.equal(handler(), false);

  // When getMinimalMode() throws, fails closed to false.
  minimalModeThrows = true;
  assert.equal(handler(), false);
});
