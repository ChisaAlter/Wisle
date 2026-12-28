'use strict';

const path = require('node:path');
const { ipcMain } = require('electron');
const { createRegisterIpc, unauthorizedError, ipcFailure } = require('../ipc-register');
const {
  PHASE,
  createInitialState,
  reduceBgDesktopState,
  projectSnapshot,
} = require('./state');
const { validateBgDesktopCommand } = require('./protocol');
const { resolveBgDesktopHostPath, createBgDesktopSidecar } = require('./sidecar');
const { BG_DESKTOP_PANEL_IPC, createBgDesktopPanelController } = require('./control-window');

const BG_DESKTOP_HARNESS_CHANGED = 'shell:bg-desktop-state';

/**
 * Register the incoming IPC channels owned by the background desktop panel window.
 * @param {object} options
 * @param {any} options.ipcMain
 * @param {(event: any) => boolean} options.authorize
 * @param {() => Record<string, any>} options.getState
 * @param {(payload: unknown) => Promise<Record<string, any>>} options.command
 * @param {() => void} options.close
 */
function registerBgDesktopPanelIpc(options) {
  const register = createRegisterIpc(options.ipcMain);
  const check = (/** @type {any} */ event) => {
    if (!options.authorize(event)) throw unauthorizedError();
    return 'bg-desktop-panel';
  };

  register({
    channel: BG_DESKTOP_PANEL_IPC.state,
    authorize: check,
    handler: () => options.getState(),
  });
  register({
    channel: BG_DESKTOP_PANEL_IPC.command,
    authorize: check,
    handler: async (/** @type {unknown} */ _event, /** @type {unknown} */ payload) => options.command(payload),
  });
  register({
    channel: BG_DESKTOP_PANEL_IPC.close,
    authorize: check,
    handler: () => {
      options.close();
    },
  });
}

/**
 * Manage the Windows background desktop sidecar, system prechecks, and control panel.
 * @param {object} deps
 * @param {() => Record<string, any>} [deps.loadConfig]
 * @param {() => string} [deps.getUserDataDir]
 * @param {() => any} [deps.getMainWindow]
 * @param {() => any} [deps.getHarnessWebContents]
 * @param {boolean} [deps.isPackaged]
 * @param {string} [deps.resourcesPath]
 * @param {string} [deps.projectRoot]
 * @param {string} [deps.platform]
 * @param {(message: string) => void} [deps.log]
 * @param {any} [deps.sidecarImpl]
 * @param {any} [deps.panelImpl]
 * @param {any} [deps.ipcMainImpl]
 * @param {boolean} [deps.registerPanelIpc]
 */
function createBackgroundDesktopManager(deps = {}) {
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const platform = deps.platform || process.platform;
  const readConfig = /** @type {() => Record<string, any>} */ (deps.loadConfig || (() => ({})));
  const userDataDir = typeof deps.getUserDataDir === 'function' ? deps.getUserDataDir() : '';
  const stateBackupPath = userDataDir ? path.join(userDataDir, 'bg-desktop-state-backup.json') : '';

  const sidecar = deps.sidecarImpl || createBgDesktopSidecar({
    executablePath: resolveBgDesktopHostPath({
      isPackaged: deps.isPackaged,
      resourcesPath: deps.resourcesPath,
      projectRoot: deps.projectRoot,
    }),
    stateBackupPath,
    platform,
  });

  const panel = deps.panelImpl || createBgDesktopPanelController({
    getMainWindow: deps.getMainWindow,
    log,
    getLocale: () => readConfig()?.locale,
  });

  let state = createInitialState({
    platform,
    binaryAvailable: sidecar.isAvailable(),
    enabled: readConfig()?.backgroundDesktopEnabled === true,
  });
  /** @type {ReturnType<typeof sidecar.spawnServe> | null} */
  let activeServe = null;
  let disposed = false;
  /** @type {Promise<unknown>} */
  let opChain = Promise.resolve();

  function broadcast() {
    const snap = projectSnapshot(state);
    panel.sync(snap);
    const wc = deps.getHarnessWebContents?.();
    if (wc && !wc.isDestroyed?.()) {
      wc.send(BG_DESKTOP_HARNESS_CHANGED, snap);
    }
    return snap;
  }

  /** @param {Record<string, any>} action */
  function dispatch(action) {
    state = reduceBgDesktopState(state, action);
    return broadcast();
  }

  /**
   * Serialize stateful sidecar operations so concurrent clicks cannot race.
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  function serialized(fn) {
    const next = opChain.then(fn, fn);
    opChain = next.catch((/** @type {unknown} */ err) => {
      log(`[bg-desktop] operation failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    return next;
  }

  async function runPrecheck() {
    if (!state.supported && state.platform !== 'win32') {
      return projectSnapshot(state);
    }
    const res = await sidecar.precheck();
    if (res.data) {
      dispatch({ type: 'PRECHECK_RESULT', precheck: res.data });
      dispatch({
        type: 'APPEND_EVENT',
        level: 'info',
        code: 'precheck',
        message: res.data.wts_child_sessions_enabled
          ? '环境自检完成：后台桌面已启用。'
          : '环境自检完成：后台桌面尚未启用。',
      });
    } else {
      dispatch({
        type: 'APPEND_EVENT',
        level: 'error',
        code: 'precheck_failed',
        message: res.error || '环境自检失败，请重试。',
      });
    }
    return projectSnapshot(state);
  }

  /** @param {{ allowTsConnections?: boolean, suppressMinimized?: boolean }} opts */
  async function runEnable(opts) {
    if (!state.supported) {
      return ipcFailure('unsupported', state.unsupportedReason, { error: state.unsupportedReason, snapshot: projectSnapshot(state) });
    }
    dispatch({ type: 'PHASE', phase: PHASE.ENABLING, error: '' });
    const res = await sidecar.enable(opts);
    if (res.ok && res.data?.ok === true) {
      dispatch({
        type: 'APPEND_EVENT',
        level: 'info',
        code: 'enable',
        message: '已启用后台桌面；可随时点「还原系统配置」撤销。',
      });
      await runPrecheck();
      dispatch({ type: 'PHASE', phase: activeServe ? state.phase : PHASE.IDLE, error: '' });
      return { ok: true, snapshot: projectSnapshot(state) };
    }
    const cancelled = Boolean(res.data?.cancelled);
    const code = cancelled ? 'enable_cancelled' : 'enable_failed';
    const errMsg = cancelled
      ? '已取消管理员授权，未修改系统设置。'
      : (res.data?.error || res.error || '无法启用后台桌面，请重试。');
    dispatch({
      type: 'PHASE',
      phase: cancelled ? PHASE.IDLE : PHASE.ERROR,
      error: cancelled ? '' : errMsg,
    });
    dispatch({
      type: 'APPEND_EVENT',
      level: cancelled ? 'info' : 'error',
      code,
      message: errMsg,
    });
    return ipcFailure(code, errMsg, { error: errMsg, snapshot: projectSnapshot(state) });
  }

  async function stopActiveServe() {
    if (!activeServe) return;
    const current = activeServe;
    dispatch({ type: 'PHASE', phase: PHASE.STOPPING });
    await current.stop();
    if (activeServe === current) activeServe = null;
    dispatch({ type: 'PHASE', phase: PHASE.IDLE, childSessionId: null });
  }

  async function runRestore() {
    if (!state.supported) {
      return ipcFailure('unsupported', state.unsupportedReason, { error: state.unsupportedReason, snapshot: projectSnapshot(state) });
    }
    await stopActiveServe();
    const res = await sidecar.restore();
    if (res.ok && res.data?.ok === true) {
      dispatch({
        type: 'APPEND_EVENT',
        level: 'info',
        code: 'restore',
        message: '已关闭后台桌面并还原系统配置。',
      });
      await runPrecheck();
      dispatch({ type: 'PHASE', phase: PHASE.IDLE, childSessionId: null, error: '' });
      return { ok: true, snapshot: projectSnapshot(state) };
    }
    const errMsg = res.data?.cancelled
      ? '已取消管理员授权，未还原系统配置。'
      : (res.data?.error || res.error || '无法还原系统配置，请重试。');
    dispatch({
      type: 'APPEND_EVENT',
      level: res.data?.cancelled ? 'info' : 'error',
      code: res.data?.cancelled ? 'restore_cancelled' : 'restore_failed',
      message: errMsg,
    });
    const code = res.data?.cancelled ? 'restore_cancelled' : 'restore_failed';
    return ipcFailure(code, errMsg, { error: errMsg, snapshot: projectSnapshot(state) });
  }

  /** @param {{ authMode: string, windowMode: string }} opts */
  async function runStart(opts) {
    if (disposed) return ipcFailure('disposed', '后台桌面已关闭。', { error: '后台桌面已关闭。', snapshot: projectSnapshot(state) });
    if (!state.supported) {
      return ipcFailure('unsupported', state.unsupportedReason, { error: state.unsupportedReason, snapshot: projectSnapshot(state) });
    }
    if (!state.precheck) {
      await runPrecheck();
    }
    if (state.precheck && !state.precheck.childSessionsEnabled) {
      const msg = '后台桌面尚未启用，请先点「启用后台桌面环境」。';
      dispatch({ type: 'APPEND_EVENT', level: 'warn', code: 'child_disabled', message: msg });
      return ipcFailure('child_disabled', msg, { error: msg, snapshot: projectSnapshot(state) });
    }
    await stopActiveServe();

    dispatch({
      type: 'PHASE',
      phase: PHASE.STARTING,
      authMode: opts.authMode,
      windowMode: opts.windowMode,
      error: '',
    });

    const handle = sidecar.spawnServe({
      authMode: opts.authMode,
      windowMode: opts.windowMode,
      onEvent(/** @type {Record<string, any>} */ event) {
        if (disposed || activeServe !== handle) return;
        dispatch({ type: 'SIDECAR_EVENT', event });
      },
      onStderr(/** @type {string} */ line) {
        log(`[bg-desktop] sidecar stderr: ${line}`);
      },
      onExit(/** @type {number | null} */ code) {
        if (activeServe !== handle) return;
        activeServe = null;
        if (state.phase === PHASE.STARTING || state.phase === PHASE.READY || state.phase === PHASE.STOPPING) {
          const unexpected = code !== 0 && state.phase !== PHASE.STOPPING;
          if (unexpected) log(`[bg-desktop] sidecar exited unexpectedly (code ${String(code)})`);
          dispatch({
            type: 'PHASE',
            phase: unexpected ? PHASE.ERROR : PHASE.IDLE,
            childSessionId: null,
            error: unexpected ? '后台桌面意外退出，请重新启用。' : state.lastError,
          });
        }
      },
    });
    activeServe = handle;
    return { ok: true, snapshot: projectSnapshot(state) };
  }

  /** @param {unknown} payload */
  function executeCommand(payload) {
    const cmd = validateBgDesktopCommand(payload);
    if (cmd.action === 'set_visibility') {
      if (!activeServe) {
        return Promise.resolve(ipcFailure('not_started', '后台桌面尚未启动，请先启动。', {
          error: '后台桌面尚未启动，请先启动。',
          snapshot: projectSnapshot(state),
        }));
      }
      activeServe.send({ cmd: 'set_visibility', mode: cmd.windowMode });
      return Promise.resolve({ ok: true, snapshot: projectSnapshot(state) });
    }
    if (cmd.action === 'focus') {
      if (!activeServe) {
        return Promise.resolve(ipcFailure('not_started', '后台桌面尚未启动，请先启动。', {
          error: '后台桌面尚未启动，请先启动。',
          snapshot: projectSnapshot(state),
        }));
      }
      activeServe.send({ cmd: 'focus' });
      return Promise.resolve({ ok: true, snapshot: projectSnapshot(state) });
    }
    return serialized(async () => {
      switch (cmd.action) {
        case 'precheck':
          return { ok: true, snapshot: await runPrecheck() };
        case 'enable':
          return runEnable({
            allowTsConnections: cmd.allowTsConnections,
            suppressMinimized: cmd.suppressMinimized,
          });
        case 'restore':
          return runRestore();
        case 'start':
          return runStart({
            authMode: String(cmd.authMode || 'credui'),
            windowMode: String(cmd.windowMode || 'pip'),
          });
        case 'stop':
          await stopActiveServe();
          return { ok: true, snapshot: projectSnapshot(state) };
        default:
          return ipcFailure('unknown_action', '不支持此操作，请重试。', { error: '不支持此操作，请重试。', snapshot: projectSnapshot(state) });
      }
    });
  }

  if (deps.registerPanelIpc !== false) {
    registerBgDesktopPanelIpc({
      ipcMain: deps.ipcMainImpl || ipcMain,
      authorize: (event) => panel.ownsEvent(event),
      getState: () => projectSnapshot(state),
      command: (payload) => executeCommand(payload),
      close: () => panel.close(),
    });
  }

  function openPanel() {
    const snap = projectSnapshot(state);
    panel.open(snap);
    if (state.supported && !state.precheck) {
      void serialized(() => runPrecheck());
    }
    return snap;
  }

  /** @param {Record<string, any> | null | undefined} config */
  function syncConfig(config) {
    dispatch({
      type: 'SYNC_ENV',
      platform,
      binaryAvailable: sidecar.isAvailable(),
      enabled: config?.backgroundDesktopEnabled === true,
    });
  }

  function hasActiveSession() {
    return activeServe !== null && (state.phase === PHASE.STARTING || state.phase === PHASE.READY);
  }

  async function dispose() {
    if (disposed) return;
    disposed = true;
    await serialized(async () => {
      await stopActiveServe();
    });
    panel.dispose();
  }

  return {
    snapshot: () => projectSnapshot(state),
    openPanel,
    closePanel: () => panel.close(),
    executeCommand,
    syncConfig,
    hasActiveSession,
    dispose,
  };
}

module.exports = {
  registerBgDesktopPanelIpc,
  createBackgroundDesktopManager,
};
