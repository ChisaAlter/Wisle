'use strict';

const fs = require('node:fs');
const {
  attachRendererConsoleTail,
  RendererConsoleTail,
  RendererMemorySamples,
  collectHangStack,
  rendererMemorySample,
  writeCrashReport,
  desktopErrorState,
} = require('./crash-report');
const { resolveDesktopLocale } = require('./desktop-locale');
const { getActiveDesktopLocale } = require('./desktop-locale-state');
const { attachRecovery, isUnresponsiveReason } = require('./renderer-recovery');

// One hour of five-minute readings shows whether memory climbed before an OOM.
const RENDERER_MEMORY_INTERVAL_MS = 5 * 60 * 1000;
const hangStackSessions = new WeakSet();
// Renderer error-level console lines retained across windows for crash files.
const rendererConsoleTail = new RendererConsoleTail();

/** app.getPath('logs') resolves only after ready; reports defer without it. */
function crashLogDir() {
  try {
    const { app } = require('electron');
    return require('node:path').join(app.getPath('logs'), 'crash');
  } catch {
    return null;
  }
}

/**
 * Persist the diagnostic, then keep only its last lines in the dialog.
 * @param {string} why
 * @param {Electron.WebContents} contents
 * @param {{ stack?: unknown, memory?: unknown }} [diagnostics]
 */
async function writeRendererReport(why, contents, diagnostics = {}) {
  const dir = crashLogDir();
  if (!dir) return undefined;
  const { app } = require('electron');
  return writeCrashReport(dir, {
    source: 'renderer',
    phase: 'running',
    error: desktopErrorState(new Error(why)),
    rendererConsole: rendererConsoleTail.snapshot(),
    rendererStack: diagnostics.stack,
    rendererMemory: diagnostics.memory,
    app: {
      name: 'Wisle',
      version: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      electron: process.versions.electron || '',
      node: process.versions.node || '',
      locale: app.getLocale(),
    },
    time: new Date(),
  });
}

/**
 * Let unresponsive Harness pages report their running JavaScript: Chromium
 * collects the stack only for documents that opt in through Document-Policy,
 * and index.js enables the feature. Only main-frame responses pass through.
 * @param {Electron.Session | null | undefined} session
 */
function allowHangCallStacks(session) {
  if (!session || hangStackSessions.has(session)) return;
  hangStackSessions.add(session);
  session.webRequest.onHeadersReceived(
    { urls: ['http://127.0.0.1/*', 'http://localhost/*'], types: ['mainFrame'] },
    (details, callback) => {
      callback({ responseHeaders: { ...details.responseHeaders, 'Document-Policy': ['include-js-call-stacks-in-crash-reports'] } });
    },
  );
}

/**
 * Build main-process recovery callbacks for the static renderer failure page.
 * Dependencies default to lazy Electron/config lookups so unit tests can inject
 * fakes without booting Electron.
 * @param {{
 *   loadConfig?: () => { locale?: string },
 *   saveConfig?: (patch: Record<string, unknown>) => unknown,
 *   showItemInFolder?: (fullPath: string) => void,
 *   existsSync?: (fullPath: string) => boolean,
 *   relaunch?: () => void,
 *   quit?: () => void,
 *   getAppVersion?: () => string,
 *   now?: () => number,
 * }} [deps]
 */
function createRendererRecoveryHandlers(deps = {}) {
  const loadConfigFn = deps.loadConfig || (() => require('./config').loadConfig());
  const saveConfigFn = deps.saveConfig || ((patch) => require('./config').saveConfig(patch));
  const showItemInFolder = deps.showItemInFolder || ((fullPath) => require('electron').shell.showItemInFolder(fullPath));
  const existsSync = deps.existsSync || fs.existsSync;
  const relaunch = deps.relaunch || (() => require('electron').app.relaunch());
  const quit = deps.quit || (() => require('electron').app.quit());
  const getAppVersion = deps.getAppVersion || (() => {
    try {
      return require('electron').app.getVersion();
    } catch {
      return '';
    }
  });
  const now = deps.now || Date.now;

  const getLocale = () => {
    if (typeof deps.loadConfig === 'function') {
      try {
        return resolveDesktopLocale(loadConfigFn()?.locale === 'en' ? 'en' : 'zh');
      } catch {
        return getActiveDesktopLocale();
      }
    }
    return getActiveDesktopLocale();
  };

  /** @param {string} reportPath */
  const revealReport = (reportPath) => {
    if (!reportPath || typeof reportPath !== 'string' || !existsSync(reportPath)) {
      throw new Error('Diagnostic report is unavailable');
    }
    showItemInFolder(reportPath);
  };

  const restartApp = () => {
    relaunch();
    quit();
  };

  /** @param {{ label?: string, why?: string }} [context] */
  const disablePluginsAndRestart = (context = {}) => {
    const reason = String(context?.why || 'renderer-recovery');
    saveConfigFn({
      pluginRecovery: {
        skipUserPlugins: true,
        reason,
        at: new Date(now()).toISOString(),
        appVersion: getAppVersion(),
      },
    });
    restartApp();
  };

  return {
    getLocale,
    revealReport,
    disablePluginsAndRestart,
    restartApp,
  };
}

/**
 * Attach crash/hang/load-failure recovery and periodic memory sampling to a WebContents.
 * @param {(Electron.WebContents & { __dshdRecoveryAttached?: boolean }) | null | undefined} contents
 * @param {string | ((locale: import('./desktop-locale').DesktopLocale) => string)} label
 */
function attachRendererRecovery(contents, label) {
  if (!contents || contents.__dshdRecoveryAttached) {
    return;
  }
  contents.__dshdRecoveryAttached = true;
  attachRendererConsoleTail(contents, rendererConsoleTail);
  const memory = new RendererMemorySamples();
  const sampleMemory = () => {
    if (contents.isDestroyed()) return;
    const { app } = require('electron');
    memory.record(rendererMemorySample(contents.getOSProcessId(), app.getAppMetrics()));
  };
  const memoryTimer = setInterval(sampleMemory, RENDERER_MEMORY_INTERVAL_MS);
  memoryTimer.unref?.();
  contents.once('destroyed', () => { clearInterval(memoryTimer); });
  const handlers = createRendererRecoveryHandlers();
  // Crash, hang and load failure recover without a dialog: reload, then a
  // failure page inside the surface (renderer-recovery.js).
  attachRecovery(contents, {
    label,
    report: async (why) => {
      sampleMemory();
      const stack = isUnresponsiveReason(why) ? await collectHangStack(contents.mainFrame) : undefined;
      return writeRendererReport(why, contents, { stack, memory: memory.snapshot() });
    },
    ...handlers,
  });
}

module.exports = { allowHangCallStacks, attachRendererRecovery, createRendererRecoveryHandlers };
