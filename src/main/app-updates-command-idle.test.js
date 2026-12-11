'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');

function loadAppUpdatesWithStubs() {
  const originalLoad = Module._load;
  const stubs = {
    electron: {
      app: { getPath: () => '/tmp/wisle-test', isPackaged: true },
    },
    './config': { loadConfig: () => ({}) },
    './update': {
      checkUpdate: async () => ({ status: 'available', latest: '0.4.0', version: '0.4.0', notes: '' }),
      updateDownloadMethods: async () => [{ id: 'full', label: 'Full', description: 'Full' }],
      currentVersion: () => '0.3.17',
    },
    '../shared/release-notes': {
      plainReleaseNotes: () => 'notes',
      releaseNotesTabs: () => [],
    },
    '../launcher/product': { isLauncherPackage: () => false },
    '../launcher/runtime-install': {},
    './launcher-gate': {
      runColdStartGate: () => {},
      createParkedUpdateDrainer: () => ({ drain: () => {} }),
      presentUpdateAsk: () => {},
    },
    './data-import': {
      recoverInterruptedImport: async () => {},
      readImportJournal: () => null,
      journalIsBlocked: () => false,
    },
    './update-attention': {
      UpdateAttention: class { ready() {} clear() {} },
    },
    './update-center/ipc': {
      UpdateCenterWindow: class { open() {} },
    },
    './chrome': { currentTheme: () => ({}), isEffectivelyMaximized: () => false },
    './paths': { rendererFile: (name) => `/tmp/${name}` },
    './window': {
      getMainWindow: () => null,
      getLauncherWindow: () => null,
      sendToLauncher: () => {},
    },
  };
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request in stubs) return stubs[request];
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[require.resolve('./app-updates')];
    return require('./app-updates');
  } finally {
    Module._load = originalLoad;
  }
}

test('gateInstallUpdate and openDesktopUpdate wait for commandManager.idle() before applying updates', async () => {
  const { createUpdateFlow } = loadAppUpdatesWithStubs();
  const events = [];
  let releaseCommandManager;
  const commandManager = {
    idle: () => new Promise((resolve) => {
      events.push('idle:start');
      releaseCommandManager = () => {
        events.push('idle:done');
        resolve();
      };
    }),
  };

  const state = {
    quitting: false,
    stoppingForQuit: false,
    updateCenter: null,
    updateInstalling: false,
    commandManager,
    desktopResources: {
      launcher: {
        installUpdate: async () => {
          events.push(`installUpdate:installing=${state.updateInstalling}`);
          return { launched: true };
        },
      },
    },
  };

  const flow = createUpdateFlow({
    state,
    dsh: { log: () => {} },
    shellOverlays: {},
    shellConfirm: () => ({ focus: () => {}, window: null }),
    confirmDialog: async () => ({ response: 0 }),
    openLauncher: async () => {},
    showForeground: () => {},
    startDesktopFromLauncher: async () => {},
  });

  // 1. gateInstallUpdate must block until commandManager.idle() resolves.
  const gatePromise = flow.gateInstallUpdate(() => {}, { latest: '0.4.0' });
  await Promise.resolve();
  assert.deepEqual(events, ['idle:start']);
  assert.equal(state.updateInstalling, false);
  releaseCommandManager();
  await gatePromise;
  assert.deepEqual(events, ['idle:start', 'idle:done', 'installUpdate:installing=true']);
  assert.equal(state.updateInstalling, false);

  // 2. openDesktopUpdate must also wait for commandManager.idle() before installing.
  events.length = 0;
  const openPromise = flow.openDesktopUpdate();
  // Flush checkUpdate + updateAskOptions + confirmDialog microtasks.
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  assert.deepEqual(events, ['idle:start']);
  releaseCommandManager();
  await openPromise;
  assert.deepEqual(events, ['idle:start', 'idle:done', 'installUpdate:installing=true']);
  assert.equal(state.updateInstalling, false);
});
