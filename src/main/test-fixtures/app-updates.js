'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

// Exercise both launcher entry points with the real module and translations,
// without replacing the process-wide module loader or cache.
function createTestUpdateFlow(deps = {}, overrides = {}) {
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
    ...overrides,
  };
  const filename = path.join(__dirname, '..', 'app-updates.js');
  const fromApp = createRequire(filename);
  const app = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module: app,
    __dirname: path.dirname(filename),
    require: name => Object.hasOwn(stubs, name) ? stubs[name] : fromApp(name),
    setTimeout,
  }, { filename });
  return app.exports.createUpdateFlow({
    state: {},
    dsh: { log() {} },
    shellOverlays: {},
    shellConfirm: () => ({ focus() {}, window: null }),
    confirmDialog: async () => ({ response: 0 }),
    openLauncher: async () => {},
    showForeground() {},
    startDesktopFromLauncher: async () => {},
    ...deps,
  });
}

module.exports = { createTestUpdateFlow };
