'use strict';

/**
 * QA / smoke orchestration, extracted from src/main/index.js so the
 * production entry keeps only the qa-gate check and a lazy require of this
 * module. Nothing here runs unless `qaEnv('DSH_SMOKE')` passed the packaged
 * gate (see qa-gate.js).
 *
 * Packaged builds retain only minimal smoke, macOS chrome verification, and
 * `packaged-p0.js` behind `qa-gate.js`. Source-only QA suites live under
 * `tools/desktop-qa/` and are loaded dynamically by `source-qa.js` only when
 * `!app.isPackaged`.
 */

const path = require('path');
const fs = require('fs');
const { app } = require('electron');
const { tryGetDesktopDshHome } = require('../../shared/dsh-home');
const {
  SMOKE_SURFACES,
  SMOKE_BRANCH,
  SMOKE_GIT,
  sleep,
  waitUntil,
  ensureDesktopOverflowMenu,
  inspectSmokeTitlebar,
  buildSmokeTitlebarFields,
  titlebarButtonRect,
  titlebarMenuSnapshot,
  titlebarMenuOpen,
  clickTitlebarButton,
  finalizeTitlebarHitsAfterProbe,
  openActiveSessionForWalk,
  ensureTitlebarReadyForSmokeProbe,
  activateBlankHeroForWorkspaceTools,
} = require('./titlebar-probe');
const { waitForHarnessContents } = require('./client-ready');
const { readLastDesktopStart } = require('../launcher-gate');
const { getLive2dPet } = require('../desktop-live2d');
const { probePtyEcho } = require('./pty-probe');
const { probeThemeBackgrounds } = require('./theme-probe');
const {
  resolveQaFlags,
  prepareSourceQaWorkspace,
  runSourceQaSuites,
} = require('./source-qa');

// 0.1.2-alpha.2 concession: sidebar 280 + surfaces min 360 + center min 640.
const SMOKE_SURFACES_MIN_VIEWPORT = 1280;

const SMOKE_FRAME_WIDTH_JS = `(() => {
  const caption = document.querySelector('[data-dshd-caption="band"]');
  const frame = caption && caption.parentElement;
  const frameW = frame ? Math.round(frame.getBoundingClientRect().width) : 0;
  const rightbar = document.querySelector('[data-rightbar-col]');
  return {
    inner: window.innerWidth,
    frameW,
    collapsed: frame ? frame.hasAttribute('data-rightbar-collapsed') : null,
    surfacesCollapsed: frame ? frame.hasAttribute('data-surfaces-collapsed') : null,
    rightbarWidth: rightbar ? Math.round(rightbar.getBoundingClientRect().width) : 0,
  };
})()`;

const BOOT_SHELL_API_JS = `(() => {
  const api = window.shell;
  return {
    hasBootShellApi: Boolean(
      api
      && typeof api.getState === 'function'
      && typeof api.restart === 'function'
      && typeof api.windowAction === 'function'
    ),
    bootShellApiIsScoped: Boolean(
      api
      && typeof api.writeFile === 'undefined'
      && typeof api.saveConfig === 'undefined'
      && typeof api.ptyCreate === 'undefined'
    ),
  };
})()`;

const HARNESS_SMOKE_JS = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 60 && !document.querySelector('[class*="frame"]'); i += 1) await sleep(250);
  await sleep(2500);
  const frame = document.querySelector('[class*="frame"]');
  const api = window.shell;
  const padClient = () => document.querySelector('style[data-plugin="dsh-pad"]');
  for (let i = 0; i < 40 && !padClient(); i += 1) await sleep(250);
  const padResponse = await fetch('/api/dsh-pad.panels');
  const padBody = await padResponse.json();
  const padUpdate = await fetch('/api/dsh-pad.update').then(response => response.json());
  return {
    padReady: Boolean(padClient()) && padResponse.ok && Array.isArray(padBody.panels)
      && (padBody.panels.length > 0 || !document.querySelector('#dshpad-ball, .dshpad-dock, .dshpad-toolbar'))
      && padUpdate.reason === 'disabled' && padUpdate.canApply === false,
    hasFrame: Boolean(frame),
    gridColumns: frame ? getComputedStyle(frame).gridTemplateColumns : null,
    hasDragStrip: Boolean(document.getElementById('dshd-shell-drag-strip')),
    hasDragMark: Boolean(document.querySelector('[data-dshd-shell-drag]')),
    hasHitMark: Boolean(document.querySelector('[data-dshd-shell-hit]')),
    captionRegion: (() => {
      const caption = document.querySelector('[data-dshd-caption="band"]');
      return caption ? getComputedStyle(caption).webkitAppRegion : null;
    })(),
    hasHarnessShellApi: Boolean(
      api
      && typeof api.getConfig === 'function'
      && typeof api.listDir === 'function'
      && typeof api.ptyCreate === 'function'
      && typeof api.previewOpen === 'function'
    ),
    harnessShellApiIsScoped: Boolean(
      api
      && typeof api.restart === 'undefined'
      && typeof api.cancelRestart === 'undefined'
    ),
  };
})()`;

async function clickClientCenter(wc, x, y) {
  const point = { x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 };
  await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
  await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', ...point });
  await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point });
}

/**
 * Open a titlebar Menu with a single JS click (opening Scheme 2A's overflow
 * command menu first when active-session controls live inside it).
 */
async function openTitlebarMenu(wc, pattern, timeoutMs = 20_000) {
  await ensureDesktopOverflowMenu(wc, true);
  const ready = await waitUntil(async () => {
    const snap = await titlebarMenuSnapshot(wc, pattern);
    return Boolean(snap && snap.found && !snap.disabled);
  }, timeoutMs);
  if (!ready) {
    return { ok: false, snapshot: await titlebarMenuSnapshot(wc, pattern).catch(() => null) };
  }
  if (await titlebarMenuOpen(wc, pattern)) {
    return { ok: true, snapshot: await titlebarMenuSnapshot(wc, pattern) };
  }
  if (!await clickTitlebarButton(wc, pattern)) {
    return { ok: false, snapshot: await titlebarMenuSnapshot(wc, pattern).catch(() => null) };
  }
  const opened = await waitUntil(() => titlebarMenuOpen(wc, pattern), 5_000);
  return {
    ok: Boolean(opened),
    snapshot: await titlebarMenuSnapshot(wc, pattern).catch(() => null),
  };
}

async function pressEscape(wc) {
  const key = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 };
  await wc.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', ...key });
  await wc.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
}

function layoutSmokeHarnessViews(win) {
  if (!win || win.isDestroyed()) {
    return { width: 0, height: 0 };
  }
  win.setSize(1680, 1000);
  win.center();
  const bounds = win.getContentBounds();
  const width = Math.max(bounds.width || 0, 1680);
  const height = Math.max(bounds.height || 0, 1000);
  for (const view of win.contentView.children) {
    try {
      view.setBounds({ x: 0, y: 0, width, height });
    } catch {
      // View may already be gone.
    }
  }
  return { width, height };
}

/** Packaged smoke often lands at ~1024px, where the pin auto-closes surfaces. */
async function ensureSurfacesViewport(win, wc) {
  layoutSmokeHarnessViews(win);
  let wide = await waitUntil(async () => {
    const sample = await wc.executeJavaScript(SMOKE_FRAME_WIDTH_JS);
    return sample && sample.inner >= SMOKE_SURFACES_MIN_VIEWPORT && sample.frameW >= SMOKE_SURFACES_MIN_VIEWPORT;
  }, 3_000);
  if (!wide && win && !win.isDestroyed()) {
    win.maximize();
    layoutSmokeHarnessViews(win);
    wide = await waitUntil(async () => {
      const sample = await wc.executeJavaScript(SMOKE_FRAME_WIDTH_JS);
      return sample && sample.inner >= SMOKE_SURFACES_MIN_VIEWPORT && sample.frameW >= SMOKE_SURFACES_MIN_VIEWPORT;
    }, 3_000);
  }
  if (wide) {
    await wc.executeJavaScript('window.dispatchEvent(new Event(\'resize\'))').catch(() => { /* Resize dispatch is only a settling hint; viewport assertions below still determine success. */ });
    await sleep(400);
    return;
  }
  const sample = await wc.executeJavaScript(SMOKE_FRAME_WIDTH_JS).catch(() => ({}));
  throw new Error(
    `surfaces viewport inner=${sample.inner} frame=${sample.frameW} < ${SMOKE_SURFACES_MIN_VIEWPORT} (sidebar+surfaces+center min)`,
  );
}

/** First-run setup must not intercept desktop entry; never click it away. */
async function firstRunWorkspaceIsClear(wc) {
  return waitUntil(() => wc.executeJavaScript(`(() => {
    const root = document.getElementById('root');
    return Boolean(root && !root.inert) && !document.querySelector('[role="dialog"]');
  })()`), 5_000);
}

/** Blank Hero has no titlebar target until the blank composer creates a session. */
async function prepareBlankHeroForSurfaceProbe(/** @type {any} */ wc, /** @type {boolean | undefined} */ deferBlankHeroWorkspaceTools) {
  // Fresh Desktop Tabs launches use an orphan-free Hero screen. There is no
  // titlebar control to click until the blank composer creates an active
  // session, so activate it before probing surfaces in the plain smoke run.
  // Release QA deliberately defers this mutation because its workspace
  // connection flow creates the session and records that transition itself.
  const blankHero = await wc.executeJavaScript(`(() => (
      Boolean(document.querySelector('[data-dsh-shell-mode-toggle="true"]'))
      && !document.querySelector('[data-workspace-tools]')
      && !document.querySelector('#dshd-shell-titlebar-trailing')
      && !document.querySelector('[data-desktop-header-overflow-btn="true"]')
      && !document.querySelector('[data-desktop-trailing-bar]')
    ))()`).catch(() => false);
  if (!blankHero || deferBlankHeroWorkspaceTools) return true;
  return activateBlankHeroForWorkspaceTools(wc, clickClientCenter);
}

/** Shell landmarks turn a missing surfaces control into an actionable failure. */
async function collectSurfacesToggleDiagnostics(/** @type {any} */ wc) {
  return wc.executeJavaScript(`(() => ({
        phase: document.querySelector('[data-phase]')?.getAttribute('data-phase') || null,
        modeToggle: Boolean(document.querySelector('[data-dsh-shell-mode-toggle="true"]')),
        frame: Boolean(document.querySelector('[data-dsh-frame]')),
        topbar: Boolean(document.querySelector('[data-desktop-topbar]')),
        tabs: Boolean(document.querySelector('[data-desktop-trailing-bar]')),
        composer: Boolean(document.querySelector('[data-composer-card], [data-composer-seat]')),
        buttons: Array.from(document.querySelectorAll('button')).slice(0, 20).map((el) => (el.getAttribute('aria-label') || el.textContent || '').trim()).filter(Boolean),
      }))()`).catch(() => null);
}

/** Deferred release QA owns blank-session creation; plain smoke activates it here. */
async function prepareWorkspaceTitlebarTarget(/** @type {any} */ wc, /** @type {boolean | undefined} */ deferBlankHeroWorkspaceTools) {
  const onBlankHeroWithoutTools = await wc.executeJavaScript(`(() => (
      Boolean(document.querySelector('[data-phase="hero"]'))
      && !document.querySelector('[data-workspace-tools]')
    ))()`).catch(() => false);
  const branchSnap = onBlankHeroWithoutTools
    ? await titlebarMenuSnapshot(wc, SMOKE_BRANCH).catch(() => null)
    : null;
  if (!onBlankHeroWithoutTools || branchSnap?.found) return { deferred: false };
  if (deferBlankHeroWorkspaceTools) return { deferred: true };
  await activateBlankHeroForWorkspaceTools(wc, clickClientCenter);
  return { deferred: false };
}

/** Real-coordinate clicks after surfaces opens. Zero hits fail the smoke. */
async function probeTitlebarHits(wc, /** @type {{ deferBlankHeroWorkspaceTools?: boolean }} */ options = {}) {
  const hits = { surfaces: 0, branch: 0, git: 0 };
  const wasAttached = wc.debugger.isAttached();
  if (!wasAttached) {
    await wc.debugger.attach('1.3');
  }
  try {
    if (!await firstRunWorkspaceIsClear(wc)) {
      return { hits, error: 'onboarding still open' };
    }
    if (!await prepareBlankHeroForSurfaceProbe(wc, options.deferBlankHeroWorkspaceTools)) {
      return { hits, error: 'blank hero session activation failed' };
    }
    const surfaces = await waitUntil(() => titlebarButtonRect(wc, SMOKE_SURFACES), 5_000);
    if (surfaces) {
      await clickClientCenter(wc, surfaces.x, surfaces.y);
    } else if (!await clickTitlebarButton(wc, SMOKE_SURFACES)) {
      const diagnostics = await collectSurfacesToggleDiagnostics(wc);
      return { hits, error: `surfaces toggle missing ${JSON.stringify(diagnostics)}` };
    }
    hits.surfaces += 1;
    // The single visible right panel is the native rightbar; the retired
    // surfaces track must stay dormant at zero width either way.
    const surfacesOpenJs = `(() => {
      const caption = document.querySelector('[data-dshd-caption="band"]');
      const frame = caption && caption.parentElement;
      const rightbar = document.querySelector('[data-rightbar-col]');
      if (!frame || !rightbar) return false;
      if (frame.hasAttribute('data-surfaces-collapsed') === false) return false;
      return !frame.hasAttribute('data-rightbar-collapsed') && rightbar.getBoundingClientRect().width > 0;
    })()`;
    let opened = await waitUntil(() => wc.executeJavaScript(surfacesOpenJs), 10_000);
    if (!opened && surfaces && await clickTitlebarButton(wc, SMOKE_SURFACES)) {
      opened = await waitUntil(() => wc.executeJavaScript(surfacesOpenJs), 10_000);
    }
    if (!opened) {
      const sample = await wc.executeJavaScript(SMOKE_FRAME_WIDTH_JS).catch(() => ({}));
      return {
        hits,
        error: `rightbar did not open inner=${sample.inner} frame=${sample.frameW} collapsed=${sample.collapsed} surfacesCollapsed=${sample.surfacesCollapsed} rightbarWidth=${sample.rightbarWidth}`,
      };
    }

    const target = await prepareWorkspaceTitlebarTarget(wc, options.deferBlankHeroWorkspaceTools);
    if (target.deferred) {
      return { hits, error: null, deferredWorkspaceTools: true };
    }

    return await probeWorkspaceTitlebarMenus(wc, hits);
  } finally {
    if (!wasAttached && wc.debugger.isAttached()) {
      try {
        wc.debugger.detach();
      } catch {
        // Detach is best-effort before process exit.
      }
    }
  }
}

/**
 * Probe Branch and Git workspace menus on the active conversation header.
 * @param {any} wc
 * @param {{ surfaces: number, branch: number, git: number }} hits
 * @returns {Promise<{ hits: { surfaces: number, branch: number, git: number }, error: string | null }>}
 */
async function probeWorkspaceTitlebarMenus(wc, hits) {
  const branchOpen = await openTitlebarMenu(wc, SMOKE_BRANCH);
  if (branchOpen.ok || branchOpen.snapshot?.found) hits.branch += 1;
  if (!branchOpen.ok) {
    return { hits, error: `branch menu did not open ${JSON.stringify(branchOpen.snapshot)}` };
  }
  await pressEscape(wc);
  await waitUntil(async () => !(await titlebarMenuOpen(wc, SMOKE_BRANCH)), 3_000);
  await sleep(200);

  const gitOpen = await openTitlebarMenu(wc, SMOKE_GIT, 10_000);
  if (gitOpen.ok || gitOpen.snapshot?.found) hits.git += 1;
  if (!gitOpen.ok) {
    return { hits, error: `git menu did not open ${JSON.stringify(gitOpen.snapshot)}` };
  }
  await pressEscape(wc);
  await ensureDesktopOverflowMenu(wc, false);
  return { hits, error: null };
}

/**
 * Prepare active titlebar controls (handling post-workspace Hero screens under Scheme 2A),
 * run real-coordinate `probeTitlebarHits`, and restore Desktop Tabs if switched.
 * @param {any} win
 * @param {any} wc
 * @param {(wc: any) => Promise<void>} pressEsc
 * @param {boolean} alreadySwitched
 * @param {{ deferBlankHeroWorkspaceTools?: boolean }} [options]
 */
async function runTitlebarHitsCheck(win, wc, pressEsc, alreadySwitched, options = {}) {
  /** @type {{ hits: { surfaces: number, branch: number, git: number }, error: string | null, deferredWorkspaceTools?: boolean }} */
  let titlebarHits = { hits: { surfaces: 0, branch: 0, git: 0 }, error: 'not-run' };
  let switchedAfterWorkspace = false;
  try {
    await ensureSurfacesViewport(win, wc);
    const ready = await ensureTitlebarReadyForSmokeProbe(wc);
    switchedAfterWorkspace = ready.switchedToClassic;
    titlebarHits = await probeTitlebarHits(wc, options);
  } catch (error) {
    titlebarHits = { hits: { surfaces: 0, branch: 0, git: 0 }, error: String(error) };
  }
  return finalizeTitlebarHitsAfterProbe(
    wc,
    titlebarHits,
    pressEsc,
    alreadySwitched || switchedAfterWorkspace,
  );
}

/**
 * Complete deferred Branch/Git workspace-menu probes after QA creates an active session.
 * @param {any} wc
 * @param {{ hits: { surfaces: number, branch: number, git: number }, error: string | null, deferredWorkspaceTools?: boolean }} titlebarHits
 */
async function completeDeferredWorkspaceTitlebarHits(wc, titlebarHits) {
  if (!titlebarHits?.deferredWorkspaceTools) return titlebarHits;
  const wasAttached = wc.debugger.isAttached();
  if (!wasAttached) {
    await wc.debugger.attach('1.3');
  }
  try {
    for (let i = 0; i < 4; i += 1) {
      const hasDialog = await wc.executeJavaScript(`Boolean(document.querySelector('[role="dialog"]'))`).catch(() => false);
      if (!hasDialog) break;
      await pressEscape(wc).catch(() => { /* Best-effort dialog dismissal before reopening active session. */ });
      await sleep(150);
    }
    await openActiveSessionForWalk(wc, 8_000);
    const completed = await probeWorkspaceTitlebarMenus(wc, titlebarHits.hits);
    return { hits: completed.hits, error: completed.error };
  } catch (error) {
    return { hits: titlebarHits.hits, error: String(error) };
  } finally {
    if (!wasAttached && wc.debugger.isAttached()) {
      try {
        wc.debugger.detach();
      } catch {
        // Detach is best-effort before process exit.
      }
    }
  }
}

/**
 * Attach page-error listeners to the harness WebContents.
 * @param {any} wc
 * @param {string[]} pageErrors
 */
function attachSmokeErrorListeners(wc, pageErrors) {
  wc.on('render-process-gone', (/** @type {any} */ _event, /** @type {any} */ details) => {
    pageErrors.push(`render-process-gone: ${details.reason}`);
  });
  wc.on('console-message', (/** @type {any} */ details) => {
    const message = String(details?.message || '');
    if (message.includes('Uncaught') || /cannot get property ["']sessions["'] without inject/i.test(message)) {
      pageErrors.push(message.slice(0, 500));
    }
  });
  wc.on('did-fail-load', (/** @type {any} */ _event, /** @type {any} */ error) => {
    pageErrors.push(String(error).slice(0, 500));
  });
}

/**
 * Run packaged P0 checks when `DSH_SMOKE_SIBLING` is provided.
 * @param {string} siblingPath
 * @param {{ loadConfig: Function, dsh: any, desktopResources: any }} deps
 */
async function runPackagedP0IfConfigured(siblingPath, deps) {
  if (!siblingPath) return null;
  let packagedP0;
  try {
    const { runPackagedP0 } = require('../packaged-p0');
    const config = deps.loadConfig();
    packagedP0 = await runPackagedP0({
      siblingPath,
      pty: deps.desktopResources && deps.desktopResources.pty,
      fetch,
      host: config.host || deps.dsh.host || '127.0.0.1',
      port: deps.dsh.port || config.port,
      userData: app.getPath('userData'),
      appVersion: app.getVersion(),
      resourcesPath: process.resourcesPath,
      runtimeRoot: require('../paths').harnessRoot(),
      bootLogs: deps.dsh.logs,
    });
  } catch (error) {
    packagedP0 = { ok: false, error: String(error), steps: [] };
  }
  console.log('[DSH_SMOKE_PACKAGED_P0]', JSON.stringify({ ok: packagedP0.ok, steps: packagedP0.steps }));
  return packagedP0;
}

/**
 * @param {any} titlebarHits
 * @param {ReturnType<typeof resolveQaFlags>} flags
 * @returns {boolean}
 */
function isTitlebarSmokeOk(titlebarHits, flags) {
  const requireFullTitlebar = flags.needsReleaseQa
    || flags.needsComposerQa
    || flags.needsAppendixQa
    || flags.needsShellQa
    || flags.needsPersistQa
    || flags.needsRecoveryQa
    || !flags.needsRemoteGateQa;
  if (!requireFullTitlebar) return true;
  const { surfaces, branch, git } = titlebarHits.hits;
  return surfaces > 0 && branch > 0 && git > 0 && titlebarHits.error == null;
}

/**
 * @param {any} result
 * @param {string} ptyStatus
 * @returns {boolean}
 */
function isBaseChromeSmokeOk(result, ptyStatus) {
  const requiredTrue = [
    result.hasFrame,
    result.padReady === true,
    result.hasTitlebar,
    result.hasTerminalToggle,
    result.hasSurfacesToggle,
    result.hasDragStrip !== true,
    result.hasDragMark !== true,
    result.hasHitMark !== true,
    result.captionRegion === 'drag',
    result.hasBootShellApi,
    result.bootShellApiIsScoped,
    result.coveredBootIsUnprivileged,
    result.hasHarnessShellApi,
    result.harnessShellApiIsScoped,
    ptyStatus === 'echoed:ok',
  ];
  return requiredTrue.every(Boolean);
}

/**
 * @param {any} result
 * @param {ReturnType<typeof resolveQaFlags>} flags
 * @returns {boolean}
 */
function isQaSuitesSmokeOk(result, flags) {
  /** @type {Array<[boolean, unknown]>} */
  const checks = [
    [flags.needsThemeSmoke, result.themeSmoke?.ok],
    [flags.needsReleaseQa, result.qa?.ok],
    [flags.needsComposerQa, result.composerOfficialQa?.ok],
    [flags.needsRemoteGateQa, result.remoteGateQa?.ok],
    [flags.needsAppendixQa, result.appendixQa?.ok],
    [flags.needsShellQa, result.shellP0Qa?.ok],
    [flags.needsPersistQa, result.persistQa?.ok],
    [flags.needsRecoveryQa, result.recoveryQa?.ok],
  ];
  return checks.every(([needed, ok]) => !needed || ok === true);
}

/**
 * Evaluate the aggregate smoke verdict across base chrome, PTY, packaged P0, and optional QA suites.
 * @param {any} result
 * @param {any} titlebarHits
 * @param {string} ptyStatus
 * @param {ReturnType<typeof resolveQaFlags>} flags
 * @param {string[]} pageErrors
 * @param {string} siblingPath
 * @param {any} packagedP0
 * @returns {boolean}
 */
function evaluateSmokeVerdict(result, titlebarHits, ptyStatus, flags, pageErrors, siblingPath, packagedP0) {
  const chromeOk = isBaseChromeSmokeOk(result, ptyStatus) && isTitlebarSmokeOk(titlebarHits, flags);
  const qaOk = isQaSuitesSmokeOk(result, flags);
  const macosOk = process.platform !== 'darwin' || !app.isPackaged || result.macosChrome?.ok === true;
  const errorsOk = flags.needsRecoveryQa || pageErrors.length === 0;
  const packagedP0Ok = !siblingPath || packagedP0?.ok === true;
  return chromeOk && qaOk && macosOk && errorsOk && packagedP0Ok;
}

/**
 * Extract the primary pairing URL from a remote snapshot.
 * @param {any} snap
 * @returns {string}
 */
function extractPrimaryPairingUrl(snap) {
  const first = Array.isArray(snap?.urls) ? snap.urls[0] : null;
  if (!first || typeof first !== 'object') return '';
  return String(first.url || first.pairingUrl || '');
}

/**
 * Poll until LAN remote mode exposes a live `#offer=` pairing URL.
 * @param {Function} saveConfig
 * @param {Function} probeRemoteSnapshot
 * @returns {Promise<{ snap: any, pairingUrl: string }>}
 */
async function waitForRemotePhoneHostSnapshot(saveConfig, probeRemoteSnapshot) {
  const deadline = Date.now() + 120_000;
  let snap = null;
  while (Date.now() < deadline) {
    try {
      saveConfig({ remoteEnabled: true, remoteMode: 'lan' });
      snap = await probeRemoteSnapshot();
      const pairing = extractPrimaryPairingUrl(snap);
      if (snap?.listening === true && /#offer=/.test(pairing)) {
        return { snap, pairingUrl: pairing };
      }
    } catch (error) {
      console.log('[DSH_REMOTE_PHONE_HOST] sync wait', String(error));
    }
    await sleep(1_000);
  }
  return { snap, pairingUrl: extractPrimaryPairingUrl(snap) };
}

/**
 * Persist the smoke verdict JSON to `userData/dshd-smoke.json` (best-effort).
 * @param {any} payload
 */
function writeSmokeReportFile(payload) {
  try {
    const logs = Array.isArray(payload.dsh.logs) ? payload.dsh.logs : [];
    fs.writeFileSync(path.join(app.getPath('userData'), 'dshd-smoke.json'), JSON.stringify({
      ok: payload.ok,
      result: payload.result,
      ptyStatus: payload.ptyStatus,
      pageErrors: payload.pageErrors,
      desktopHome: tryGetDesktopDshHome(),
      homeLog: logs.find((/** @type {unknown} */ line) => /Harness \u5bb6\u76ee\u5f55/.test(String(line))) || '',
      electronEnv: {
        DSH_HOME: process.env.DSH_HOME || '',
        DSHD_HOME: process.env.DSHD_HOME || '',
      },
      bootLogs: logs.slice(-80),
      packagedP0: payload.packagedP0,
    }, null, 2));
  } catch {
    // Best-effort: the exit code still carries the verdict.
  }
}

/**
 * Bind the smoke / QA entry points to the live main-process resources.
 * @param {any} deps
 */
function createSmokeRunner(deps) {
  const {
    onMainWindowChange,
    qaEnv,
    qaRemoteMode,
    dsh,
    harness,
    loadConfig,
    saveConfig,
    getHarnessWebContents,
    showMain,
    invokeTrayAction,
    probeRemoteSnapshot,
    setRemoteFromQa,
    getDesktopResources,
    getQuitIntercepted,
    resetQuitIntercepted,
  } = deps;

  // The visible Harness replaces boot.html with an unprivileged data URL.
  // Inspect the actual boot document before that navigation discards it.
  const bootChecks = new WeakMap();
  onMainWindowChange((/** @type {Electron.BrowserWindow | null} */ win) => {
    if (!win) return;
    const contents = win.webContents;
    contents.on('did-finish-load', () => {
      if (!contents.getURL().startsWith('file:') || !new URL(contents.getURL()).pathname.endsWith('/boot.html')) return;
      bootChecks.set(win, contents.executeJavaScript(BOOT_SHELL_API_JS).catch(() => null));
    });
  });

  /** Keep the desktop up with LAN remote on and print a pairing URL for phone QA. */
  async function keepRemotePhoneHost() {
    const { REMOTE_FEATURE_ENABLED } = require('../config');
    if (!REMOTE_FEATURE_ENABLED) {
      console.log('[DSH_REMOTE_PHONE_HOST]', JSON.stringify({ ok: false, reason: 'REMOTE_FEATURE_ENABLED=false' }));
      await app.exit(1);
      return;
    }
    const { listLanAddresses } = require('../../shared/lan');
    const { snap, pairingUrl } = await waitForRemotePhoneHostSnapshot(saveConfig, probeRemoteSnapshot);
    if (!snap || snap.listening !== true || !/#offer=/.test(pairingUrl)) {
      console.log('[DSH_REMOTE_PHONE_HOST]', JSON.stringify({
        ok: false,
        listening: snap?.listening,
        hasOffer: /#offer=/.test(pairingUrl),
      }));
      await app.exit(1);
      return;
    }
    const preferred = String(process.env.DSH_REMOTE_LAN || '').trim();
    const lan = preferred
      || listLanAddresses().find((a) => a.startsWith('192.168.'))
      || listLanAddresses()[0]
      || '127.0.0.1';
    const port = Number(snap.port) || 3180;
    const out = path.join(app.getPath('userData'), 'pairing-url.txt');
    fs.writeFileSync(out, `${pairingUrl}\n`, 'utf8');
    fs.writeFileSync(path.join(app.getPath('userData'), 'pairing-meta.json'), JSON.stringify({
      ok: true, url: pairingUrl, lan, port, listening: true,
    }, null, 2));
    console.log(`[DSH_REMOTE_PHONE_HOST] ${JSON.stringify({ ok: true, url: pairingUrl, file: out })}`);
    console.log(`[PAIRING_URL] ${pairingUrl}`);
  }

  /** One-shot launch smoke: report the assembled chrome and exit with its status. */
  async function runSmoke(win) {
    const desktopResources = getDesktopResources();
    /** @type {string[]} */
    const pageErrors = [];
    const exitSmoke = async (/** @type {number} */ code) => {
      await Promise.allSettled([
        Promise.resolve(desktopResources?.pty?.killAll()),
        Promise.resolve(desktopResources?.preview?.closeAll()),
      ]);
      await Promise.resolve(harness.shutdown()).catch(() => { /* The smoke result owns its failure; continue disposing the pet after shutdown. */ });
      await getLive2dPet()?.dispose();
      app.exit(code);
    };
    let wc;
    try {
      wc = /** @type {Electron.WebContents} */ (await waitForHarnessContents(getHarnessWebContents, win, undefined, () => {
        const start = readLastDesktopStart(app.getPath('userData'));
        return start.ok === false ? start.error || 'desktop start rejected' : null;
      }));
    } catch (error) {
      fs.writeFileSync(path.join(app.getPath('userData'), 'dshd-smoke.json'), JSON.stringify({
        ok: false, error: error instanceof Error ? error.message : String(error), startup: readLastDesktopStart(app.getPath('userData')),
      }, null, 2));
      await exitSmoke(1);
      return;
    }
    attachSmokeErrorListeners(wc, pageErrors);
    try {
      const result = await wc.executeJavaScript(HARNESS_SMOKE_JS);
      const bootShellApi = await bootChecks.get(win);
      result.coveredBootIsUnprivileged = await win.webContents.executeJavaScript(
        `location.protocol === 'data:' && typeof window.shell === 'undefined'`,
      );
      const titlebarState = await inspectSmokeTitlebar(wc);
      Object.assign(result, bootShellApi, buildSmokeTitlebarFields(titlebarState));
      console.log('[DSH_SMOKE]', JSON.stringify({ ...result, pageErrors }));

      const ptyStatus = await probePtyEcho(desktopResources, loadConfig().workspace);
      console.log('[DSH_SMOKE_PTY]', ptyStatus);

      const siblingPath = typeof process.env.DSH_SMOKE_SIBLING === 'string'
        ? process.env.DSH_SMOKE_SIBLING.trim()
        : '';
      const packagedP0 = await runPackagedP0IfConfigured(siblingPath, { loadConfig, dsh, desktopResources });

      const flags = resolveQaFlags(qaEnv, qaRemoteMode);
      const { qaAttached, workspaceConnect } = await prepareSourceQaWorkspace(win, wc, flags, {
        isPackaged: app.isPackaged,
        pressEscape,
        loadConfig,
      });
      if (workspaceConnect) result.workspaceConnect = workspaceConnect;

      let titlebarHits = await runTitlebarHitsCheck(win, wc, pressEscape, titlebarState.switchedFromDesktopHero, {
        deferBlankHeroWorkspaceTools: flags.needsReleaseQa,
      });
      result.titlebarHits = titlebarHits;
      console.log('[DSH_SMOKE_HITS]', JSON.stringify(titlebarHits));

      const { trayQuitRequested } = await runSourceQaSuites(win, wc, result, flags, {
        isPackaged: app.isPackaged,
        userData: app.getPath('userData'),
        pressEscape,
        loadConfig,
        saveConfig,
        showMain,
        invokeTrayAction,
        getQuitIntercepted,
        resetQuitIntercepted,
        probeRemoteSnapshot,
        setRemoteFromQa,
        pageErrors,
        dsh,
        harness,
      });
      if (trayQuitRequested) {
        await exitSmoke(0);
        return;
      }

      if (titlebarHits.deferredWorkspaceTools) {
        titlebarHits = await completeDeferredWorkspaceTitlebarHits(wc, titlebarHits);
        result.titlebarHits = titlebarHits;
        console.log('[DSH_SMOKE_HITS]', JSON.stringify(titlebarHits));
      }

      if (qaAttached && wc.debugger.isAttached()) {
        try {
          wc.debugger.detach();
        } catch {
          // Detach is best-effort before process exit.
        }
      }
      if (flags.needsThemeSmoke) {
        try {
          result.themeSmoke = await probeThemeBackgrounds(wc, { clickClientCenter, pressEscape, firstRunWorkspaceIsClear });
        } catch (error) {
          result.themeSmoke = { ok: false, error: String(error) };
        }
        console.log('[DSH_THEME_SMOKE]', JSON.stringify(result.themeSmoke));
      }
      if (process.platform === 'darwin' && app.isPackaged) {
        result.macosChrome = await require('./macos-chrome').runMacosChromeQa(win, wc, {
          loadConfig, saveConfig, dsh,
        });
        console.log('[DSH_MACOS_CHROME]', JSON.stringify(result.macosChrome));
      }

      const ok = evaluateSmokeVerdict(result, titlebarHits, ptyStatus, flags, pageErrors, siblingPath, packagedP0);
      writeSmokeReportFile({ ok, result, ptyStatus, pageErrors, dsh, packagedP0 });
      await exitSmoke(ok ? 0 : 1);
    } catch (error) {
      console.log('[DSH_SMOKE] failed', String(error));
      await exitSmoke(1);
    }
  }

  return { runSmoke, keepRemotePhoneHost };
}

module.exports = { createSmokeRunner };
