'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const importGuard = require('../main/import-guard');
const { DeltaApplyError } = require('../launcher/delta/apply');

const indexModulePath = require.resolve('./index');

function createHarness(t, overrides = {}) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-launcher-index-'));
  const desktopDir = path.join(userDataDir, 'desktop-state');
  fs.mkdirSync(desktopDir, { recursive: true });

  const prevUncaught = process.listeners('uncaughtException');
  const prevRejection = process.listeners('unhandledRejection');

  let resolveReady;
  const readyPromise = overrides.autoReady
    ? Promise.resolve()
    : new Promise((resolve) => { resolveReady = resolve; });

  const dialogCalls = [];
  const confirmAskCalls = [];
  const installRuntimeCalls = [];
  const registerSlimIpcCalls = [];
  const dockIconCalls = [];
  const consoleErrors = [];

  let confirmAnswer = overrides.confirmAnswer !== undefined ? overrides.confirmAnswer : null;
  let dialogResponse = overrides.dialogResponse !== undefined ? overrides.dialogResponse : 0;
  let importJournal = overrides.importJournal !== undefined ? overrides.importJournal : null;
  let readImportJournalError = overrides.readImportJournalError || null;
  let installedInfoValue = overrides.installedInfo !== undefined
    ? overrides.installedInfo
    : { installPath: path.join(userDataDir, 'installed') };
  let recoverImpl = overrides.recoverPendingDeltas || (() => ({ recovered: 0, failed: [] }));
  let installRuntimeImpl = overrides.installRuntime || (async () => ({ status: 'installed' }));

  const fakeWin = {
    isDestroyed: () => false,
    isVisible: () => true,
    hide() {},
    on() {},
  };

  const electronMock = {
    app: {
      commandLine: { appendSwitch() {} },
      setName() {},
      getPath: (name) => (name === 'logs' ? path.join(userDataDir, 'logs') : userDataDir),
      setPath() {},
      isReady: () => true,
      getVersion: () => '0.3.17',
      getLocale: () => 'zh-CN',
      isPackaged: false,
      requestSingleInstanceLock: () => true,
      on() {},
      whenReady: () => readyPromise,
      quit() {},
      exit() {},
    },
    dialog: {
      showMessageBox: async (win, options) => {
        dialogCalls.push({ win, options });
        return { response: dialogResponse };
      },
    },
    Notification: class FakeNotification {
      static isSupported() { return false; }
      show() {}
    },
  };

  const mocks = {
    electron: electronMock,
    '../main/system-notifications': { systemNotificationsSupported: () => false },
    '../shared/product-identity': {
      LAUNCHER_NAME: 'Wisle Launcher',
      LEGACY_LAUNCHER_USER_DATA: 'WhaleIsleLauncher',
      preserveUserDataPath() {},
    },
    '../shared/release-notes': {
      plainReleaseNotes: (notes) => (typeof notes === 'string' ? notes : ''),
    },
    '../main/crash-report': {
      createMainFailureReporter: () => async () => {},
    },
    '../main/window': {
      applyDevDockIcon: (targetApp) => { dockIconCalls.push(targetApp); return true; },
      getLauncherWindow: () => fakeWin,
      prepareLauncher: async () => fakeWin,
      showLauncher: async () => fakeWin,
      sendToLauncher() {},
    },
    '../main/chrome': { watchSystemTheme() {} },
    '../main/config': { loadConfig: () => ({}), saveConfig: () => ({}) },
    '../main/close-behavior': { hideOnClose: () => false },
    '../main/ipc-components': { contributeStatus: () => ({ components: [{ state: 'running' }] }) },
    './tray': { createLauncherTray: () => ({ destroy() {} }) },
    '../launcher/product': { desktopStateDir: () => desktopDir },
    '../shared/dsh-home': {
      setDesktopDshHome: (dir) => dir,
      sanitizePackagedDshHomeEnv: () => ({ dropped: false }),
    },
    '../main/data-import': {
      recoverInterruptedImport: () => ({ recovered: false }),
      readImportJournal: () => {
        if (readImportJournalError) throw readImportJournalError;
        return importJournal;
      },
      journalIsBlocked: (j) => Boolean(j && (j.phase === 'blocked' || j.unreadable === true)),
    },
    '../main/import-guard': importGuard,
    '../launcher/delta/apply': {
      recoverPendingDeltas: (targetDir) => recoverImpl(targetDir),
      DeltaApplyError,
    },
    '../launcher/runtime-install': {
      installedInfo: () => installedInfoValue,
      installRuntime: (opts, onProgress, extra) => {
        installRuntimeCalls.push({ opts, onProgress, extra });
        return installRuntimeImpl(opts, onProgress, extra);
      },
      checkDesktopUpdate: async () => ({ status: 'none' }),
      startExternalDesktop: async () => ({ ok: true }),
    },
    '../main/launcher-gate': {
      runColdStartGate: async () => {},
      createParkedUpdateDrainer: () => ({ drain: async () => ({ drained: false }) }),
      presentUpdateAsk: async () => ({ updateFlowHold: false, installer: false }),
    },
    './ipc': {
      registerSlimIpc: (opts) => {
        registerSlimIpcCalls.push(opts);
      },
    },
    '../launcher/launcher-confirm': {
      createLauncherConfirm: () => ({
        ask: async (payload) => {
          confirmAskCalls.push(payload);
          return confirmAnswer;
        },
        register() {},
      }),
    },
  };

  t.mock.method(console, 'error', (...args) => {
    consoleErrors.push(args.join(' '));
  });

  const originalLoad = Module._load;
  t.mock.method(Module, '_load', function (request, parent, isMain) {
    if (parent && parent.filename === indexModulePath && Object.prototype.hasOwnProperty.call(mocks, request)) {
      return mocks[request];
    }
    return originalLoad.call(this, request, parent, isMain);
  });

  delete require.cache[indexModulePath];
  const mod = require(indexModulePath);

  t.after(() => {
    delete require.cache[indexModulePath];
    for (const fn of process.listeners('uncaughtException')) {
      if (!prevUncaught.includes(fn)) process.off('uncaughtException', fn);
    }
    for (const fn of process.listeners('unhandledRejection')) {
      if (!prevRejection.includes(fn)) process.off('unhandledRejection', fn);
    }
    fs.rmSync(userDataDir, { recursive: true, force: true });
  });

  return {
    mod,
    userDataDir,
    dialogCalls,
    confirmAskCalls,
    installRuntimeCalls,
    registerSlimIpcCalls,
    dockIconCalls,
    consoleErrors,
    resolveReady: () => resolveReady?.(),
    setConfirmAnswer: (v) => { confirmAnswer = v; },
    setDialogResponse: (v) => { dialogResponse = v; },
    setImportJournal: (v) => { importJournal = v; },
    setReadImportJournalError: (v) => { readImportJournalError = v; },
    setInstalledInfo: (v) => { installedInfoValue = v; },
    setRecoverImpl: (fn) => { recoverImpl = fn; },
    setInstallRuntimeImpl: (fn) => { installRuntimeImpl = fn; },
  };
}

test('gateInstallUpdate acquires importGuard during installRuntime and releases after success and rejection', async (t) => {
  const h = createHarness(t);
  let heldDuringInstall = false;
  h.setInstallRuntimeImpl(async () => {
    heldDuringInstall = importGuard.isMaintenanceHeld();
    assert.equal(importGuard.maintenanceOwner()?.kind, 'install');
    return { status: 'installed' };
  });

  assert.equal(importGuard.isMaintenanceHeld(), false);
  const okRes = await h.mod.gateInstallUpdate(() => {}, { tag: 'v0.3.18', route: 'github' });
  assert.deepEqual(okRes, { status: 'installed' });
  assert.equal(heldDuringInstall, true);
  assert.equal(importGuard.isMaintenanceHeld(), false);
  assert.equal(h.installRuntimeCalls.length, 1);
  assert.deepEqual(h.installRuntimeCalls[0].opts, { tag: 'v0.3.18', route: 'github' });

  // Rejection must also release the maintenance lock.
  h.setInstallRuntimeImpl(async () => {
    assert.equal(importGuard.isMaintenanceHeld(), true);
    throw new Error('installer boom');
  });
  await assert.rejects(() => h.mod.gateInstallUpdate(() => {}, { tag: 'v0.3.18' }), /installer boom/);
  assert.equal(importGuard.isMaintenanceHeld(), false);
});

test('supervised component tray status localizes in English and Chinese', (t) => {
  const h = createHarness(t, { autoReady: true });
  assert.equal(h.mod.supervisedComponentsLabel('en'), 'Components running: 1');
  assert.equal(h.mod.supervisedComponentsLabel('zh-CN'), '运行中的组件：1 个');
});

test('gateInstallUpdate refuses concurrent execution when importGuard is held or import journal is blocked', async (t) => {
  const h = createHarness(t);

  // Case 1: importGuard already held by another maintenance task.
  const externalGuard = importGuard.acquireMaintenance('import');
  assert.ok(externalGuard);
  try {
    const busy = await h.mod.gateInstallUpdate(() => {}, { tag: 'v0.3.18' });
    assert.equal(busy.ok, false);
    assert.equal(busy.status, 'error');
    assert.equal(busy.error, 'operation-in-progress');
    assert.equal(h.installRuntimeCalls.length, 0);
  } finally {
    importGuard.releaseMaintenance(externalGuard);
  }
  assert.equal(importGuard.isMaintenanceHeld(), false);

  // Case 2: blocked import journal refuses install without holding lock.
  h.setImportJournal({ phase: 'blocked', pendingTxns: ['txn-1'] });
  const blocked = await h.mod.gateInstallUpdate(() => {}, { tag: 'v0.3.18' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 'error');
  assert.equal(blocked.error, 'import-recovery-blocked');
  assert.deepEqual(blocked.pendingTxns, ['txn-1']);
  assert.equal(h.installRuntimeCalls.length, 0);
  assert.equal(importGuard.isMaintenanceHeld(), false);

  // Case 3: unreadable import journal (readImportJournal throws) fails closed.
  h.setImportJournal(null);
  h.setReadImportJournalError(new Error('EACCES'));
  const unreadable = await h.mod.gateInstallUpdate(() => {}, { tag: 'v0.3.18' });
  assert.equal(unreadable.ok, false);
  assert.equal(unreadable.error, 'import-recovery-blocked');
  assert.equal(h.installRuntimeCalls.length, 0);
  assert.equal(importGuard.isMaintenanceHeld(), false);
});

test('confirmUpdateAsk and confirmUnverified use launcherConfirm bridge and fall back to dialog.showMessageBox on null', async (t) => {
  const h = createHarness(t);

  // Bridge returns boolean -> dialog is not invoked.
  h.setConfirmAnswer(true);
  assert.equal(await h.mod.confirmUpdateAsk({ latest: '0.3.18', notes: 'Bug fixes' }), true);
  assert.equal(await h.mod.confirmUnverified({ tag: 'v0.3.18' }), true);
  assert.equal(h.dialogCalls.length, 0);
  assert.equal(h.confirmAskCalls.length, 2);

  h.setConfirmAnswer(false);
  assert.equal(await h.mod.confirmUpdateAsk({ version: '0.3.18' }), false);
  assert.equal(await h.mod.confirmUnverified({ latest: '0.3.18' }), false);
  assert.equal(h.dialogCalls.length, 0);

  // Bridge returns null -> falls back to native dialog.showMessageBox.
  h.setConfirmAnswer(null);
  h.setDialogResponse(0);
  assert.equal(await h.mod.confirmUpdateAsk({ latest: '0.3.18', notes: 'Notes' }), true);
  assert.equal(await h.mod.confirmUnverified({ tag: 'v0.3.18' }), true);
  assert.equal(h.dialogCalls.length, 2);
  assert.equal(h.dialogCalls[0].options.type, 'question');
  assert.equal(h.dialogCalls[1].options.type, 'warning');

  h.setDialogResponse(1);
  assert.equal(await h.mod.confirmUpdateAsk({ latest: '0.3.18' }), false);
  assert.equal(await h.mod.confirmUnverified({ tag: 'v0.3.18' }), false);
  assert.equal(h.dialogCalls.length, 4);
});

test('startup delta recovery surfaces rollbackIncomplete in status contributor and logs instead of swallowing', async (t) => {
  const retainedStagingDir = path.join(os.tmpdir(), '.dshd-delta-9999-retained');
  const failed = [{
    stagingDir: retainedStagingDir,
    errors: [{ path: 'app.exe', step: 'restore', error: 'EACCES' }],
  }];
  const rollbackErr = new DeltaApplyError(
    'apply-failed',
    'delta recovery incomplete (1 staging dir(s) retained)',
    { rollbackIncomplete: true, failed },
  );
  rollbackErr.rollbackIncomplete = true;

  const h = createHarness(t, {
    autoReady: true,
    recoverPendingDeltas: () => { throw rollbackErr; },
  });

  // Allow the whenReady() microtask chain to finish.
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(h.registerSlimIpcCalls.length, 1);
  assert.equal(h.dockIconCalls.length, 1, 'slim launcher applies dev dock icon during whenReady');
  const contributors = h.registerSlimIpcCalls[0].statusContributors;
  assert.ok(Array.isArray(contributors) && contributors.length === 1);

  const contributed = contributors[0]();
  assert.ok(contributed && contributed.deltaRecovery);
  assert.equal(contributed.deltaRecovery.rollbackIncomplete, true);
  assert.equal(contributed.deltaRecovery.code, 'apply-failed');
  assert.deepEqual(contributed.deltaRecovery.stagingDirs, [retainedStagingDir]);
  assert.deepEqual(contributed.deltaRecovery.failed, failed);
  assert.ok(h.consoleErrors.some((line) => line.includes('rollbackIncomplete') && line.includes(retainedStagingDir)));

  const logFile = path.join(h.userDataDir, 'logs', 'main.log');
  assert.ok(fs.readFileSync(logFile, 'utf8').includes('delta-recover rollbackIncomplete'));

  // A subsequent clean recovery clears the surfaced state.
  h.setRecoverImpl(() => ({ recovered: 1, failed: [] }));
  h.mod.runStartupDeltaRecovery();
  assert.equal(h.mod.contributeDeltaRecoveryStatus(), null);
});
