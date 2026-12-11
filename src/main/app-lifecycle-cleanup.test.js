'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('cleanupDesktopResources awaits async pty.killAll() before returning', async () => {
  let resolveKill;
  let killResolved = false;
  const ptyKillPromise = new Promise((resolve) => {
    resolveKill = () => {
      killResolved = true;
      resolve();
    };
  });
  let previewClosed = false;
  let logsFlushed = false;

  const module = { exports: {} };
  const stubs = {
    electron: { app: { exit() {}, on() {} }, dialog: {} },
    './config': { loadConfig: () => ({}), saveConfig: () => {} },
    './close-behavior': { hideOnClose: () => false },
    './window': {
      getMainWindow: () => null,
      sendToLauncher: () => {},
      closeLauncherWindow: () => {},
      getHarnessWebContents: () => null,
    },
    './launcher-gate': {
      shouldCloseLauncherAfterDesktopStart: () => false,
      writeLastDesktopStart: () => {},
      recordLastDesktopStart: () => {},
      kernelLogTail: () => [],
    },
    './data-import': { readImportJournal: () => null, journalIsBlocked: () => false },
    './import-guard': {},
    './desktop-reload': { createReloadWithCleanup: () => async () => {} },
    './task-protection': { createTaskProtection: () => ({}), installTaskProtection: () => {} },
    './task-control-peer': { createTaskControlPeer: () => ({}) },
    './closing-overlay': { showClosingOverlay: () => {} },
    './desktop-live2d': { getLive2dPet: () => null },
    './desktop-install-control': { stopDesktopInstallControl: async () => {} },
    '../shared/launcher-bridges': {
      flushBootLogs: async () => {
        logsFlushed = true;
      },
    },
  };

  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'app-lifecycle.js'), 'utf8'), {
    require: (id) => stubs[id] || {},
    module,
    exports: module.exports,
    __dirname,
    __filename: path.join(__dirname, 'app-lifecycle.js'),
    process,
    console,
    setTimeout,
    clearTimeout,
    Promise,
  });

  const { cleanupDesktopResources } = module.exports.createAppLifecycle({
    state: {
      desktopResources: {
        pty: { killAll: () => ptyKillPromise },
        preview: { closeAll: async () => { previewClosed = true; } },
      },
    },
    dsh: { state: 'idle', snapshot: () => ({ state: 'idle' }), log: () => {} },
    harness: {},
    quitApp: () => {},
    openLauncher: async () => {},
    confirmTaskStop: async () => true,
  });

  let finished = false;
  const pending = cleanupDesktopResources().then(() => { finished = true; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(killResolved, false);
  assert.equal(finished, false, 'cleanupDesktopResources must wait for pty.killAll()');
  assert.equal(previewClosed, false, 'preview cleanup runs after awaited pty.killAll()');

  resolveKill();
  await pending;
  assert.equal(killResolved, true);
  assert.equal(previewClosed, true);
  assert.equal(logsFlushed, true);
});

test('cleanupDesktopResources stops workspace watcher only when stoppingForQuit or stopWatchers is set', async () => {
  const module = { exports: {} };
  const stubs = {
    electron: { app: { exit() {}, on() {} }, dialog: {} },
    './config': { loadConfig: () => ({}), saveConfig: () => {} },
    './close-behavior': { hideOnClose: () => false },
    './window': {
      getMainWindow: () => null,
      sendToLauncher: () => {},
      closeLauncherWindow: () => {},
      getHarnessWebContents: () => null,
    },
    './launcher-gate': {
      shouldCloseLauncherAfterDesktopStart: () => false,
      writeLastDesktopStart: () => {},
      recordLastDesktopStart: () => {},
      kernelLogTail: () => [],
    },
    './data-import': { readImportJournal: () => null, journalIsBlocked: () => false },
    './import-guard': {},
    './desktop-reload': { createReloadWithCleanup: () => async () => {} },
    './task-protection': { createTaskProtection: () => ({}), installTaskProtection: () => {} },
    './task-control-peer': { createTaskControlPeer: () => ({}) },
    './closing-overlay': { showClosingOverlay: () => {} },
    './desktop-live2d': { getLive2dPet: () => null },
    './desktop-install-control': { stopDesktopInstallControl: async () => {} },
    '../shared/launcher-bridges': { flushBootLogs: async () => {} },
    './dsh': { harnessRoot: () => '' },
    './git-workspace-watch': { startGitWorkspaceWatch: () => () => {} },
    './workspace-authority': { invalidateWorkspaceAuthorities: () => {} },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'app-lifecycle.js'), 'utf8'), {
    require: (id) => stubs[id] || {},
    module,
    exports: module.exports,
    __dirname,
    __filename: path.join(__dirname, 'app-lifecycle.js'),
    process,
    console,
    setTimeout,
    clearTimeout,
    Promise,
  });

  let watchStops = 0;
  const state = {
    stoppingForQuit: false,
    desktopResources: {
      pty: { killAll: async () => {} },
      preview: { closeAll: async () => {} },
      stopWorkspaceWatch: () => { watchStops++; },
    },
  };
  const { cleanupDesktopResources } = module.exports.createAppLifecycle({
    state,
    dsh: { state: 'idle', snapshot: () => ({ state: 'idle' }), log: () => {} },
    harness: {},
    quitApp: () => {},
    openLauncher: async () => {},
    confirmTaskStop: async () => true,
  });

  await cleanupDesktopResources();
  assert.equal(watchStops, 0, 'restart cleanup must preserve git workspace watcher');

  await cleanupDesktopResources({ stopWatchers: true });
  assert.equal(watchStops, 1, 'explicit stopWatchers must release workspace watcher');

  state.stoppingForQuit = true;
  state.desktopResources.stopWorkspaceWatch = () => { watchStops++; };
  await cleanupDesktopResources();
  assert.equal(watchStops, 2, 'quit cleanup must release workspace watcher');
});

test('cleanupDesktopResources closes platformView on restart and disposes it on quit', async () => {
  const module = { exports: {} };
  const stubs = {
    electron: { app: { exit() {}, on() {} }, dialog: {} },
    './config': { loadConfig: () => ({}), saveConfig: () => {} },
    './close-behavior': { hideOnClose: () => false },
    './window': {
      getMainWindow: () => null,
      sendToLauncher: () => {},
      closeLauncherWindow: () => {},
      getHarnessWebContents: () => null,
    },
    './launcher-gate': {
      shouldCloseLauncherAfterDesktopStart: () => false,
      writeLastDesktopStart: () => {},
      recordLastDesktopStart: () => {},
      kernelLogTail: () => [],
    },
    './data-import': { readImportJournal: () => null, journalIsBlocked: () => false },
    './import-guard': {},
    './desktop-reload': { createReloadWithCleanup: () => async () => {} },
    './task-protection': { createTaskProtection: () => ({}), installTaskProtection: () => {} },
    './task-control-peer': { createTaskControlPeer: () => ({}) },
    './closing-overlay': { showClosingOverlay: () => {} },
    './desktop-live2d': { getLive2dPet: () => null },
    './desktop-install-control': { stopDesktopInstallControl: async () => {} },
    '../shared/launcher-bridges': { flushBootLogs: async () => {} },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'app-lifecycle.js'), 'utf8'), {
    require: (id) => stubs[id] || {},
    module,
    exports: module.exports,
    __dirname,
    __filename: path.join(__dirname, 'app-lifecycle.js'),
    process,
    console,
    setTimeout,
    clearTimeout,
    Promise,
  });

  let closed = 0;
  let disposed = 0;
  const state = {
    stoppingForQuit: false,
    platformView: {
      close: () => { closed += 1; },
      dispose: async () => { disposed += 1; },
    },
  };
  const { cleanupDesktopResources } = module.exports.createAppLifecycle({
    state,
    dsh: { state: 'idle', snapshot: () => ({ state: 'idle' }), log: () => {} },
    harness: {},
    quitApp: () => {},
    openLauncher: async () => {},
    confirmTaskStop: async () => true,
  });

  await cleanupDesktopResources();
  assert.equal(closed, 1, 'harness restart/reload cleanup must close active platformView');
  assert.equal(disposed, 0);

  state.stoppingForQuit = true;
  await cleanupDesktopResources();
  assert.equal(disposed, 1, 'quit cleanup must dispose platformView');
});

test('app-lifecycle aggregates tunnelPool.inFlightRpcs into shellWork and wires admission pause', () => {
  const module = { exports: {} };
  let capturedTaskProtectionOpts = null;
  const stubs = {
    electron: { app: { exit() {}, on() {} }, dialog: {} },
    './config': { loadConfig: () => ({}), saveConfig: () => {} },
    './close-behavior': { hideOnClose: () => false },
    './window': {
      getMainWindow: () => null,
      sendToLauncher: () => {},
      closeLauncherWindow: () => {},
      getHarnessWebContents: () => null,
    },
    './launcher-gate': {
      shouldCloseLauncherAfterDesktopStart: () => false,
      writeLastDesktopStart: () => {},
      recordLastDesktopStart: () => {},
      kernelLogTail: () => [],
    },
    './data-import': { readImportJournal: () => null, journalIsBlocked: () => false },
    './import-guard': {},
    './desktop-reload': { createReloadWithCleanup: () => async () => {} },
    './task-protection': {
      createTaskProtection: (opts) => { capturedTaskProtectionOpts = opts; return {}; },
      installTaskProtection: () => {},
    },
    './task-control-peer': { createTaskControlPeer: () => ({}) },
    './closing-overlay': { showClosingOverlay: () => {} },
    './desktop-live2d': { getLive2dPet: () => null },
    './desktop-install-control': { stopDesktopInstallControl: async () => {} },
    './workspace-authority': { invalidateWorkspaceAuthorities: () => {} },
    '../shared/launcher-bridges': { flushBootLogs: async () => {} },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'app-lifecycle.js'), 'utf8'), {
    require: (id) => stubs[id] || {},
    module,
    exports: module.exports,
    __dirname,
    __filename: path.join(__dirname, 'app-lifecycle.js'),
    process,
    console,
    setTimeout,
    clearTimeout,
    Promise,
  });

  const pauseHistory = [];
  const state = {
    cloudRuntime: {
      activeShellWork: () => [{ kind: 'cloud-rpc', id: 'rpc-1', method: 'fs.write' }],
      tunnelPool: {
        getState: () => ({
          partitions: [
            { inFlightRpcs: 2 },
            { inFlightRpcs: 1 },
          ],
        }),
      },
      setAdmissionPaused: (locked) => pauseHistory.push(locked),
    },
  };
  module.exports.createAppLifecycle({
    state,
    dsh: { state: 'idle', snapshot: () => ({ state: 'idle' }), log: () => {} },
    harness: {},
    quitApp: () => {},
    openLauncher: async () => {},
    confirmTaskStop: async () => true,
  });

  assert.ok(capturedTaskProtectionOpts);
  const work = JSON.parse(JSON.stringify(capturedTaskProtectionOpts.shellWork()));
  assert.deepEqual(work, [
    { kind: 'cloud-rpc', id: 'tunnel-in-flight-rpcs', count: 2 },
    { kind: 'cloud-rpc', id: 'rpc-1', method: 'fs.write' },
  ]);

  capturedTaskProtectionOpts.onAdmissionLockChange(true);
  capturedTaskProtectionOpts.onAdmissionLockChange(false);
  assert.deepEqual(pauseHistory, [true, false]);
});
