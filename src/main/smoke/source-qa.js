'use strict';

/**
 * Dynamic loader and runner for source-only desktop QA suites living under
 * `tools/desktop-qa/`. These modules are excluded from `app.asar` and only
 * load during unpackaged source runs (`!app.isPackaged`).
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  SMOKE_SURFACES,
  SMOKE_TERMINAL,
  clickTitlebarButton,
} = require('./titlebar-probe');

const SOURCE_QA_ROOT = path.resolve(__dirname, '..', '..', '..', 'tools', 'desktop-qa');

/**
 * Resolve the absolute directory path of a source-only desktop QA suite.
 * @param {string} suiteName
 * @returns {string}
 */
function resolveSourceQaSuitePath(suiteName) {
  return path.join(SOURCE_QA_ROOT, 'suites', suiteName);
}

/**
 * Dynamically load a source-only QA suite from `tools/desktop-qa/suites/<name>`.
 * Fails cleanly when invoked inside a packaged app.
 * @param {string} suiteName
 * @param {{ isPackaged: boolean }} options
 * @returns {any}
 */
function loadSourceQaSuite(suiteName, { isPackaged }) {
  if (isPackaged) {
    throw new Error(
      `Source-only QA suite "${suiteName}" is not available in packaged builds (tools/desktop-qa is excluded from app.asar).`,
    );
  }
  const suitePath = resolveSourceQaSuitePath(suiteName);
  if (!fs.existsSync(suitePath)) {
    throw new Error(`Source-only QA suite "${suiteName}" not found at ${suitePath}.`);
  }
  return require(suitePath);
}

/**
 * Dynamically load the shared desktop QA core from `tools/desktop-qa/core`.
 * @param {{ isPackaged: boolean }} options
 * @returns {any}
 */
function loadSourceQaCore({ isPackaged }) {
  if (isPackaged) {
    throw new Error(
      'Source-only QA core is not available in packaged builds (tools/desktop-qa is excluded from app.asar).',
    );
  }
  const corePath = path.join(SOURCE_QA_ROOT, 'core');
  if (!fs.existsSync(corePath)) {
    throw new Error(`Source-only QA core not found at ${corePath}.`);
  }
  return require(corePath);
}

/**
 * Resolve all QA mode flags through the qa-gate helpers.
 * @param {(name: string) => boolean} qaEnv
 * @param {(() => 'full' | 'cold' | null) | undefined} qaRemoteMode
 */
function resolveQaFlags(qaEnv, qaRemoteMode) {
  const needsComposerQa = qaEnv('DSH_QA_COMPOSER');
  const remoteGateMode = typeof qaRemoteMode === 'function' ? qaRemoteMode() : (qaEnv('DSH_QA_REMOTE') ? 'full' : null);
  const needsRemoteGateQa = remoteGateMode != null;
  const needsReleaseQa = qaEnv('DSH_QA');
  const needsAppendixQa = qaEnv('DSH_QA_APPENDIX');
  const needsShellQa = qaEnv('DSH_QA_SHELL');
  const needsPersistQa = qaEnv('DSH_QA_PERSIST');
  const needsRecoveryQa = qaEnv('DSH_QA_RECOVERY');
  const needsThemeSmoke = qaEnv('DSH_THEME_SMOKE');
  const needsWorkspaceConnect = needsReleaseQa
    || needsComposerQa
    || needsRemoteGateQa
    || needsAppendixQa
    || needsShellQa
    || needsPersistQa;
  const needsAnySourceQa = needsWorkspaceConnect || needsRecoveryQa;
  return {
    needsComposerQa,
    remoteGateMode,
    needsRemoteGateQa,
    needsReleaseQa,
    needsAppendixQa,
    needsShellQa,
    needsPersistQa,
    needsRecoveryQa,
    needsThemeSmoke,
    needsWorkspaceConnect,
    needsAnySourceQa,
  };
}

/**
 * Capture a best-effort screenshot to `userData/<filename>`.
 * @param {any} wc
 * @param {string} userData
 * @param {string} filename
 */
async function captureQaScreenshot(wc, userData, filename) {
  try {
    const png = await wc.capturePage();
    fs.writeFileSync(path.join(userData, filename), png.toPNG());
  } catch {
    // Screenshot is evidence, not the verdict.
  }
}

/**
 * Connect the configured workspace before source-only QA suites run.
 * @param {any} win
 * @param {any} wc
 * @param {ReturnType<typeof resolveQaFlags>} flags
 * @param {{ isPackaged: boolean, pressEscape: Function, loadConfig: Function }} deps
 * @returns {Promise<{ qaAttached: boolean, workspaceConnect: any[] | null }>}
 */
async function prepareSourceQaWorkspace(win, wc, flags, deps) {
  if (!flags.needsWorkspaceConnect) {
    return { qaAttached: false, workspaceConnect: null };
  }
  let qaAttached = false;
  if (!wc.debugger.isAttached()) {
    await wc.debugger.attach('1.3');
    qaAttached = true;
  }
  if (!win.isDestroyed()) {
    win.setSize(1680, 1000);
    win.center();
  }
  /** @type {any[]} */
  const connectSteps = [];
  try {
    if (process.platform === 'darwin') {
      // The directory picker needs a painted, resized view before it can
      // focus its path editor, including when AppKit occludes the window.
      await require('./macos-chrome').waitForChromiumFrame(wc, 'workspace initial paint', Date.now() + 12_000);
    }
    const { connectConfiguredWorkspace } = loadSourceQaSuite('release-ui', { isPackaged: deps.isPackaged });
    const { makeRecorder } = loadSourceQaCore({ isPackaged: deps.isPackaged });
    await connectConfiguredWorkspace(wc, {
      pressEscape: deps.pressEscape,
      workspacePath: deps.loadConfig().workspace,
    }, makeRecorder(connectSteps, { tag: '[DSH_QA]' }));
  } catch (error) {
    connectSteps.push({
      name: 'workspace.connected',
      ok: false,
      detail: String(error).slice(0, 400),
    });
  }
  return { qaAttached, workspaceConnect: connectSteps };
}

/**
 * @param {any} wc
 * @param {any} result
 * @param {any} deps
 */
async function runComposerSuite(wc, result, deps) {
  try {
    const { runComposerOfficialQa } = loadSourceQaSuite('composer-official', { isPackaged: deps.isPackaged });
    result.composerOfficialQa = await runComposerOfficialQa(wc, {
      pressEscape: deps.pressEscape,
      clickTitlebarButton,
      surfacesPattern: SMOKE_SURFACES,
      terminalPattern: SMOKE_TERMINAL,
      workspacePath: deps.loadConfig().workspace,
      workspaceConnected: Array.isArray(result.workspaceConnect)
        && result.workspaceConnect.some((/** @type {any} */ step) => step.name === 'workspace.connected' && step.ok),
      pageErrors: deps.pageErrors,
      probeRemote: deps.probeRemoteSnapshot,
    });
  } catch (error) {
    result.composerOfficialQa = {
      ok: false,
      error: String(error),
      steps: [],
      failed: ['composer-official-threw'],
    };
  }
  console.log('[DSH_QA_COMPOSER]', JSON.stringify(result.composerOfficialQa));
  await captureQaScreenshot(wc, deps.userData, 'dshd-composer-qa.png');
}

/**
 * @param {any} wc
 * @param {any} result
 * @param {'full' | 'cold'} remoteGateMode
 * @param {any} deps
 */
async function runRemoteGateSuite(wc, result, remoteGateMode, deps) {
  try {
    const { runRemoteGateQa } = loadSourceQaSuite('remote-gate', { isPackaged: deps.isPackaged });
    result.remoteGateQa = await runRemoteGateQa(wc, {
      pressEscape: deps.pressEscape,
      probeRemote: deps.probeRemoteSnapshot,
      setRemote: deps.setRemoteFromQa,
    }, { mode: remoteGateMode });
  } catch (error) {
    result.remoteGateQa = {
      ok: false,
      error: String(error),
      steps: [],
      failed: ['remote-gate-threw'],
    };
  }
  console.log('[DSH_QA_REMOTE]', JSON.stringify(result.remoteGateQa));
  await captureQaScreenshot(wc, deps.userData, 'dshd-remote-gate-qa.png');
}

/**
 * @param {any} wc
 * @param {any} result
 * @param {any} deps
 */
async function runAppendixSuite(wc, result, deps) {
  try {
    const { runAppendixAQa } = loadSourceQaSuite('appendix-a', { isPackaged: deps.isPackaged });
    result.appendixQa = await runAppendixAQa(wc, {
      workspacePath: deps.loadConfig().workspace,
      workspaceConnected: Array.isArray(result.workspaceConnect)
        && result.workspaceConnect.some((/** @type {any} */ step) => step.name === 'workspace.connected' && step.ok),
    });
  } catch (error) {
    result.appendixQa = {
      ok: false,
      error: String(error),
      steps: [],
      failed: ['appendix-threw'],
    };
  }
  console.log('[DSH_QA_APPENDIX]', JSON.stringify({
    ok: result.appendixQa?.ok,
    failed: result.appendixQa?.failed,
    steps: (result.appendixQa?.steps || []).map((/** @type {any} */ step) => ({
      name: step.name,
      ok: step.ok,
      detail: String(step.detail || '').slice(0, 240),
    })),
  }));
  await captureQaScreenshot(wc, deps.userData, 'dshd-appendix-qa.png');
}

/**
 * @param {any} wc
 * @param {any} result
 * @param {any} deps
 */
async function runReleaseSuite(wc, result, deps) {
  try {
    const { runReleaseUiWalk } = loadSourceQaSuite('release-ui', { isPackaged: deps.isPackaged });
    result.qa = await runReleaseUiWalk(wc, {
      pressEscape: deps.pressEscape,
      clickTitlebarButton,
      surfacesPattern: SMOKE_SURFACES,
      terminalPattern: SMOKE_TERMINAL,
      workspacePath: deps.loadConfig().workspace,
      skipWorkspaceConnect: Array.isArray(result.workspaceConnect)
        && result.workspaceConnect.some((/** @type {any} */ step) => step.name === 'workspace.connected' && step.ok),
      probeRemote: deps.probeRemoteSnapshot,
    });
  } catch (error) {
    result.qa = { ok: false, error: String(error), steps: [], failed: ['walk-threw'] };
  }
  console.log('[DSH_QA]', JSON.stringify(result.qa));
  await captureQaScreenshot(wc, deps.userData, 'dshd-qa.png');
}

/**
 * Run shell P0, persist, and recovery QA suites as requested by flags.
 * @param {any} win
 * @param {any} wc
 * @param {any} result
 * @param {ReturnType<typeof resolveQaFlags>} flags
 * @param {any} deps
 * @returns {Promise<{ trayQuitRequested: boolean }>}
 */
async function runShellSuites(win, wc, result, flags, deps) {
  if (flags.needsShellQa) {
    try {
      const { runShellP0Qa } = loadSourceQaSuite('shell-p0', { isPackaged: deps.isPackaged });
      result.shellP0Qa = await runShellP0Qa(wc, {
        win,
        saveConfig: deps.saveConfig,
        loadConfig: deps.loadConfig,
        showMain: deps.showMain,
        invokeTrayAction: deps.invokeTrayAction,
        getQuitIntercepted: deps.getQuitIntercepted,
        resetQuitIntercepted: deps.resetQuitIntercepted,
        pressEscape: deps.pressEscape,
        dsh: deps.dsh,
        harness: deps.harness,
      });
    } catch (error) {
      result.shellP0Qa = { ok: false, error: String(error), steps: [], failed: ['shell-p0-threw'] };
    }
    console.log('[DSH_QA_SHELL]', JSON.stringify({
      ok: result.shellP0Qa?.ok,
      failed: result.shellP0Qa?.failed,
      trayQuitRequested: result.shellP0Qa?.trayQuitRequested === true,
      steps: (result.shellP0Qa?.steps || []).map((/** @type {any} */ step) => ({
        name: step.name,
        ok: step.ok,
        detail: String(step.detail || '').slice(0, 200),
      })),
    }));
    if (result.shellP0Qa?.trayQuitRequested) {
      return { trayQuitRequested: true };
    }
  }
  if (flags.needsPersistQa) {
    try {
      const { runPersistQa } = loadSourceQaSuite('shell-p0', { isPackaged: deps.isPackaged });
      result.persistQa = await runPersistQa(wc, {
        loadConfig: deps.loadConfig,
        workspacePath: deps.loadConfig().workspace,
      });
    } catch (error) {
      result.persistQa = { ok: false, error: String(error), steps: [], failed: ['persist-threw'] };
    }
    console.log('[DSH_QA_PERSIST]', JSON.stringify(result.persistQa));
  }
  if (flags.needsRecoveryQa) {
    try {
      const { runRecoveryQa } = loadSourceQaSuite('shell-p0', { isPackaged: deps.isPackaged });
      result.recoveryQa = await runRecoveryQa({
        win,
        dsh: deps.dsh,
        harness: deps.harness,
        saveConfig: deps.saveConfig,
      });
    } catch (error) {
      result.recoveryQa = { ok: false, error: String(error), steps: [], failed: ['recovery-threw'] };
    }
    console.log('[DSH_QA_RECOVERY]', JSON.stringify(result.recoveryQa));
  }
  return { trayQuitRequested: false };
}

/**
 * Execute all enabled source-only QA suites in order.
 * @param {any} win
 * @param {any} wc
 * @param {any} result
 * @param {ReturnType<typeof resolveQaFlags>} flags
 * @param {any} deps
 * @returns {Promise<{ trayQuitRequested: boolean }>}
 */
async function runSourceQaSuites(win, wc, result, flags, deps) {
  if (flags.needsComposerQa) await runComposerSuite(wc, result, deps);
  if (flags.needsRemoteGateQa && flags.remoteGateMode) {
    await runRemoteGateSuite(wc, result, flags.remoteGateMode, deps);
  }
  if (flags.needsAppendixQa) await runAppendixSuite(wc, result, deps);
  if (flags.needsReleaseQa) await runReleaseSuite(wc, result, deps);
  return runShellSuites(win, wc, result, flags, deps);
}

module.exports = {
  SOURCE_QA_ROOT,
  resolveSourceQaSuitePath,
  loadSourceQaSuite,
  loadSourceQaCore,
  resolveQaFlags,
  prepareSourceQaWorkspace,
  runSourceQaSuites,
};
