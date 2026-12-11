'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const { PHASE } = require('./state');

function withElectronStub(fn) {
  const electronPath = require.resolve('electron');
  const previous = require.cache[electronPath];
  const handlers = new Map();
  require.cache[electronPath] = {
    id: electronPath,
    filename: electronPath,
    loaded: true,
    exports: {
      ipcMain: {
        handle(ch, cb) { handlers.set(`invoke:${ch}`, cb); },
        on(ch, cb) { handlers.set(`send:${ch}`, cb); },
        removeHandler() {},
      },
      BrowserWindow: class {},
      nativeTheme: { on() {}, removeListener() {}, themeSource: 'system', shouldUseDarkColors: false },
      app: { getPath: () => '.', isPackaged: false },
    },
  };
  try {
    return fn(handlers);
  } finally {
    if (previous) require.cache[electronPath] = previous;
    else delete require.cache[electronPath];
  }
}

test('createBackgroundDesktopManager orchestrates precheck, enable, serve events, visibility, and dispose', async () => {
  await withElectronStub(async () => {
    const { createBackgroundDesktopManager } = require('./index');

    const sentSidecarCmds = [];
    let stopCalls = 0;
    /** @type {any} */
    let activeCallbacks = null;
    const panelSyncs = [];
    const harnessSends = [];

    const fakeSidecar = {
      isAvailable: () => true,
      async precheck() {
        return {
          ok: true,
          exitCode: 0,
          data: {
            os_version: '10.0.26200',
            os_build: 26200,
            product_type_name: 'PRODUCT_PROFESSIONAL',
            sl_child_max_sessions: 1,
            wts_child_sessions_enabled: false,
            term_service: { state_name: 'STOPPED', start_type_name: 'DEMAND_START' },
            logon: { auth_package: 'CloudAP', sam_name: 'AYASE\\48818' },
            registry: { DevicePasswordLessBuildVersion: 2 },
            password_likely_required_reasons: ['DevicePasswordLessBuildVersion=2'],
          },
        };
      },
      async enable(opts) {
        assert.equal(opts.suppressMinimized, true);
        fakeSidecar.precheck = async () => ({
          ok: true,
          exitCode: 0,
          data: {
            os_version: '10.0.26200',
            os_build: 26200,
            product_type_name: 'PRODUCT_PROFESSIONAL',
            sl_child_max_sessions: 1,
            wts_child_sessions_enabled: true,
            term_service: { state_name: 'RUNNING', start_type_name: 'DEMAND_START' },
            logon: { auth_package: 'CloudAP', sam_name: 'AYASE\\48818' },
            registry: { DevicePasswordLessBuildVersion: 2 },
            password_likely_required_reasons: ['DevicePasswordLessBuildVersion=2'],
          },
        });
        return { ok: true, exitCode: 0, data: { ok: true, action: 'enable' } };
      },
      async restore() {
        return { ok: true, exitCode: 0, data: { ok: true, action: 'restore' } };
      },
      spawnServe(spec) {
        activeCallbacks = spec;
        return {
          pid: 4242,
          send(cmd) {
            sentSidecarCmds.push(cmd);
            if (cmd.cmd === 'set_visibility') {
              spec.onEvent({ event: 'visibility_changed', mode: cmd.mode });
            }
            return true;
          },
          async stop() {
            stopCalls += 1;
            spec.onEvent({ event: 'disconnected', disc_reason: 2, extended_reason: 0, description: '' });
            spec.onExit(0, null);
            return true;
          },
        };
      },
    };

    const fakePanel = {
      opened: 0,
      disposed: false,
      open(snap) { this.opened += 1; panelSyncs.push(snap); },
      close() {},
      sync(snap) { panelSyncs.push(snap); },
      ownsEvent: () => true,
      dispose() { this.disposed = true; },
    };

    const fakeHarnessWc = {
      isDestroyed: () => false,
      send(channel, payload) { harnessSends.push([channel, payload]); },
    };

    const panelIpcHandlers = new Map();
    const fakeIpc = {
      handle(ch, cb) { panelIpcHandlers.set(`invoke:${ch}`, cb); },
      on(ch, cb) { panelIpcHandlers.set(`send:${ch}`, cb); },
    };

    const mgr = createBackgroundDesktopManager({
      platform: 'win32',
      sidecarImpl: fakeSidecar,
      panelImpl: fakePanel,
      ipcMainImpl: fakeIpc,
      getHarnessWebContents: () => fakeHarnessWc,
    });
    assert.ok(panelIpcHandlers.has('invoke:shell:bg-desktop-panel-state'));
    assert.ok(panelIpcHandlers.has('invoke:shell:bg-desktop-panel-command'));
    assert.ok(panelIpcHandlers.has('send:shell:bg-desktop-panel-close'));

    // Cannot start while child sessions are disabled.
    const pre = await mgr.executeCommand({ action: 'precheck' });
    assert.equal(pre.snapshot.precheck?.childSessionsEnabled, false);
    const blocked = await mgr.executeCommand({ action: 'start' });
    assert.equal(blocked.ok, false);
    assert.match(blocked.error || '', /启用/);

    // Enable environment, then start session.
    const en = await mgr.executeCommand({ action: 'enable', suppressMinimized: true });
    assert.equal(en.ok, true);
    assert.equal(en.snapshot.precheck?.childSessionsEnabled, true);

    const started = await mgr.executeCommand({ action: 'start', authMode: 'credui', windowMode: 'pip' });
    assert.equal(started.ok, true);
    assert.equal(mgr.hasActiveSession(), true);

    activeCallbacks.onEvent({ event: 'connecting' });
    activeCallbacks.onEvent({ event: 'login_complete', child_session_id: 4 });
    assert.equal(mgr.snapshot().phase, PHASE.READY);
    assert.equal(mgr.snapshot().childSessionId, 4);

    const vis = await mgr.executeCommand({ action: 'set_visibility', windowMode: 'hidden' });
    assert.equal(vis.ok, true);
    assert.deepEqual(sentSidecarCmds, [{ cmd: 'set_visibility', mode: 'hidden' }]);
    assert.equal(mgr.snapshot().windowMode, 'hidden');

    await mgr.dispose();
    assert.equal(stopCalls, 1);
    assert.equal(fakePanel.disposed, true);
    assert.equal(mgr.hasActiveSession(), false);
    assert.ok(harnessSends.length > 0);
  });
});

test('createBackgroundDesktopManager handles UAC cancellation gracefully without entering error phase', async () => {
  await withElectronStub(async () => {
    const { createBackgroundDesktopManager } = require('./index');
    const fakeIpc = { handle() {}, on() {} };
    const mgr = createBackgroundDesktopManager({
      platform: 'win32',
      sidecarImpl: {
        isAvailable: () => true,
        precheck: async () => ({ ok: true, exitCode: 0, data: { sl_child_max_sessions: 1 } }),
        enable: async () => ({ ok: false, exitCode: 1, data: { ok: false, cancelled: true } }),
        restore: async () => ({ ok: true, exitCode: 0, data: { ok: true } }),
        spawnServe: () => ({ pid: 1, send: () => false, stop: async () => true }),
      },
      panelImpl: { open() {}, close() {}, sync() {}, ownsEvent: () => true, dispose() {} },
      ipcMainImpl: fakeIpc,
    });

    const res = await mgr.executeCommand({ action: 'enable' });
    assert.equal(res.ok, false);
    assert.equal(res.snapshot.phase, PHASE.IDLE);
    assert.equal(res.snapshot.lastError, '');
  });
});

test('bg-desktop panel IPC enforces authorization and executes all 3 channels', async () => {
  await withElectronStub(async () => {
    const { createBackgroundDesktopManager } = require('./index');
    const { BG_DESKTOP_PANEL_IPC } = require('./control-window');

    const handlers = new Map();
    const fakeIpc = {
      handle(ch, cb) { handlers.set(`invoke:${ch}`, cb); },
      on(ch, cb) { handlers.set(`send:${ch}`, cb); },
    };

    let closeCalls = 0;
    let precheckCalls = 0;
    const authorizedEvent = { sender: { id: 'panel' }, senderFrame: { url: 'file:///panel' } };
    const unauthorizedEvent = { sender: { id: 'other' }, senderFrame: { url: 'https://evil.example/' } };

    const mgr = createBackgroundDesktopManager({
      platform: 'win32',
      ipcMainImpl: fakeIpc,
      sidecarImpl: {
        isAvailable: () => true,
        precheck: async () => {
          precheckCalls += 1;
          return { ok: true, exitCode: 0, data: { sl_child_max_sessions: 1, wts_child_sessions_enabled: true } };
        },
        enable: async () => ({ ok: true, exitCode: 0, data: { ok: true } }),
        restore: async () => ({ ok: true, exitCode: 0, data: { ok: true } }),
        spawnServe: () => ({ pid: 1, send: () => true, stop: async () => true }),
      },
      panelImpl: {
        open() {},
        close() { closeCalls += 1; },
        sync() {},
        ownsEvent: (event) => event === authorizedEvent,
        dispose() {},
      },
    });

    const stateHandler = handlers.get(`invoke:${BG_DESKTOP_PANEL_IPC.state}`);
    const commandHandler = handlers.get(`invoke:${BG_DESKTOP_PANEL_IPC.command}`);
    const closeHandler = handlers.get(`send:${BG_DESKTOP_PANEL_IPC.close}`);

    assert.ok(stateHandler && commandHandler && closeHandler);

    // Authorized execution on all 3 channels.
    const snap = stateHandler(authorizedEvent);
    assert.equal(snap.phase, PHASE.IDLE);
    const cmdRes = await commandHandler(authorizedEvent, { action: 'precheck' });
    assert.equal(cmdRes.ok, true);
    assert.equal(precheckCalls, 1);
    closeHandler(authorizedEvent);
    assert.equal(closeCalls, 1);

    // Fail-closed rejection on all 3 channels.
    assert.throws(
      () => stateHandler(unauthorizedEvent),
      (err) => err.code === 'ERR_DSH_IPC_SENDER',
    );
    await assert.rejects(
      () => commandHandler(unauthorizedEvent, { action: 'precheck' }),
      (err) => err.code === 'ERR_DSH_IPC_SENDER',
    );
    assert.doesNotThrow(() => closeHandler(unauthorizedEvent));
    assert.equal(precheckCalls, 1);
    assert.equal(closeCalls, 1);

    await mgr.dispose();
  });
});

test('bg-desktop control-window ownsEvent rejects null/undefined senderFrame, subframes, wrong/destroyed webContents, and foreign URLs', async () => {
  await withElectronStub(async () => {
    const { registerBgDesktopPanelIpc } = require('./index');
    const { BG_DESKTOP_PANEL_IPC, createBgDesktopPanelController } = require('./control-window');

    const htmlPath = path.join(__dirname, '..', '..', 'renderer', 'bg-desktop-panel.html');
    const htmlUrl = pathToFileURL(htmlPath).href;

    /** @type {any} */
    let createdWin = null;
    class FakePanelWindow extends EventEmitter {
      constructor() {
        super();
        this.destroyed = false;
        this.webContents = Object.assign(new EventEmitter(), {
          mainFrame: { url: htmlUrl },
          destroyed: false,
          isDestroyed() { return this.destroyed; },
          getURL: () => htmlUrl,
          send() {},
          setWindowOpenHandler() {},
        });
        createdWin = this;
      }
      isDestroyed() { return this.destroyed; }
      isMinimized() { return false; }
      restore() {}
      show() {}
      focus() {}
      close() { this.destroyed = true; }
      destroy() { this.destroyed = true; }
      loadFile() { return Promise.resolve(); }
    }

    const panel = createBgDesktopPanelController({
      BrowserWindowImpl: /** @type {any} */ (FakePanelWindow),
      htmlPath,
      getTheme: () => ({ scheme: 'dark' }),
    });

    const handlers = new Map();
    registerBgDesktopPanelIpc({
      ipcMain: {
        handle(ch, cb) { handlers.set(`invoke:${ch}`, cb); },
        on(ch, cb) { handlers.set(`send:${ch}`, cb); },
      },
      authorize: (event) => panel.ownsEvent(event),
      getState: () => ({ phase: PHASE.IDLE }),
      command: async () => ({ ok: true }),
      close: () => panel.close(),
    });

    const stateHandler = handlers.get(`invoke:${BG_DESKTOP_PANEL_IPC.state}`);

    // Before panel.open(), ownsEvent rejects.
    assert.throws(
      () => stateHandler({ sender: {}, senderFrame: { url: htmlUrl } }),
      (err) => err.code === 'ERR_DSH_IPC_SENDER',
    );

    panel.open({ phase: PHASE.IDLE });
    assert.ok(createdWin);
    const wc = createdWin.webContents;

    // Authorized mainFrame with packaged bg-desktop-panel.html succeeds.
    assert.deepEqual(stateHandler({ sender: wc, senderFrame: wc.mainFrame }), { phase: PHASE.IDLE });

    // Null/undefined senderFrame rejected (no fallback to sender.getURL).
    assert.throws(
      () => stateHandler({ sender: wc, senderFrame: null }),
      (err) => err.code === 'ERR_DSH_IPC_SENDER',
    );
    assert.throws(
      () => stateHandler({ sender: wc, senderFrame: undefined }),
      (err) => err.code === 'ERR_DSH_IPC_SENDER',
    );

    // Subframe rejected.
    assert.throws(
      () => stateHandler({ sender: wc, senderFrame: { url: htmlUrl } }),
      (err) => err.code === 'ERR_DSH_IPC_SENDER',
    );

    // Wrong webContents rejected.
    const otherFrame = { url: htmlUrl };
    assert.throws(
      () => stateHandler({ sender: { mainFrame: otherFrame, isDestroyed: () => false }, senderFrame: otherFrame }),
      (err) => err.code === 'ERR_DSH_IPC_SENDER',
    );

    // Foreign URL rejected.
    wc.mainFrame.url = 'https://attacker.example/bg-desktop-panel.html';
    assert.throws(
      () => stateHandler({ sender: wc, senderFrame: wc.mainFrame }),
      (err) => err.code === 'ERR_DSH_IPC_SENDER',
    );
    wc.mainFrame.url = htmlUrl;

    // Destroyed webContents rejected.
    wc.destroyed = true;
    assert.throws(
      () => stateHandler({ sender: wc, senderFrame: wc.mainFrame }),
      (err) => err.code === 'ERR_DSH_IPC_SENDER',
    );
    wc.destroyed = false;

    panel.dispose();
  });
});
