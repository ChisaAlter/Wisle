#!/usr/bin/env node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { atomicWriteFileSync, createUniqueDir, removeTreeSync, safeRemoveSync } from '../src/shared/fs-safe.js'
import { killProcessTree } from '../src/shared/process-tree.js'
import { electronSpawnEnv } from './smoke-workspace.mjs'
import {
  nsisRegistryKeys,
  sameWindowsPath,
  parseUninstallCommand,
  expandArtifactName,
  extractYamlTopLevelScalar,
  extractYamlSectionScalar,
  buildSilentInstallArgs,
  hasPeAuthenticodeCertificate,
  parseTapSummary,
  assertFullTapPass,
  inspectLauncherMainLog,
} from './lib/windows-installer-smoke-utils.mjs'
import {
  createWinEnv,
  runLogged,
  startTrackedProcess,
  waitForProcessExit,
  getShellFolders,
  queryProcessWindow,
  closeMainWindow,
  listProcessesReferencing,
  regKeyExists,
  regData,
  regDeleteTree,
  holdFileWithoutDeleteShare,
} from './lib/windows-installer-smoke-win.mjs'
import {
  verifySetupMetadata,
  verifyDesktopInstalled,
  verifyLauncherInstalled,
  assertCleanParent,
  assertDefaultInstallPathsAbsent,
} from './lib/windows-installer-smoke-verify.mjs'
import {
  sleep,
  hashFile,
  assertNonEmptyFile,
  isDirectory,
  listFilesBySuffix,
  writeReports,
  runStep,
  pollUntil,
} from './lib/windows-installer-smoke-report.mjs'

const require = createRequire(import.meta.url)
const { LEGACY_DESKTOP_USER_DATA, LEGACY_LAUNCHER_USER_DATA } = /** @type {{ LEGACY_DESKTOP_USER_DATA: string, LEGACY_LAUNCHER_USER_DATA: string }} */ (
  require('../src/shared/product-identity.js')
)

const root = fileURLToPath(new URL('..', import.meta.url))
const INSTALL_TIMEOUT_MS = 30 * 60_000
const SMOKE_TIMEOUT_MS = 20 * 60_000
const UNINSTALL_TIMEOUT_MS = 10 * 60_000
const LOCK_ROLLBACK_EXIT_CODE = 2

/**
 * @typedef {{
 *   label: string, productName: string, appId: string, shortcutName: string,
 *   artifactName: string, exeName: string, uninstallerName: string,
 *   setupFile: string, setupSize: number, setupSha512: string, setupSha256: string,
 *   blockmapPath: string, latestYmlPath: string, unpackedExe: string, unpackedAsar: string,
 *   unpackedExeSha256: string, unpackedAsarSha256: string, installDir: string, parentDir: string,
 *   keys: { appGuid: string, installKey: string, uninstallKey: string },
 *   shortcuts: { desktop: string, startMenu: string },
 * }} ProductSpec
 * @typedef {ReturnType<typeof createWinEnv>} WinEnv
 */

/**
 * Build one product's immutable build-time metadata and expected installed paths.
 * @param {string} scratchRoot
 * @param {{ desktop: string, programs: string }} folders
 */
function buildProductSpecs(scratchRoot, folders) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  const launcherYml = fs.readFileSync(path.join(root, 'electron-builder.launcher.yml'), 'utf8')
  const version = String(pkg.version)

  const mainArtifact = expandArtifactName(pkg.build.nsis.artifactName, version)
  const mainInstallDir = path.join(scratchRoot, 'main-parent', 'Wisle App')
  const mainSetup = path.join(root, 'dist', mainArtifact)
  assertNonEmptyFile(mainSetup)
  assertNonEmptyFile(mainSetup + '.blockmap')
  const mainUnpackedExe = path.join(root, 'dist', 'win-unpacked', `${pkg.build.productName}.exe`)
  const mainUnpackedAsar = path.join(root, 'dist', 'win-unpacked', 'resources', 'app.asar')

  const launcherAppId = extractYamlTopLevelScalar(launcherYml, 'appId') || ''
  const launcherProduct = extractYamlTopLevelScalar(launcherYml, 'productName') || ''
  const launcherShortcut = extractYamlSectionScalar(launcherYml, 'nsis', 'shortcutName') || ''
  const launcherArtifact = expandArtifactName(extractYamlSectionScalar(launcherYml, 'nsis', 'artifactName') || '', version)
  const launcherInstallDir = path.join(scratchRoot, 'launcher-parent', 'Wisle Launcher App')
  const launcherSetup = path.join(root, 'dist-launcher', launcherArtifact)
  assertNonEmptyFile(launcherSetup)
  assertNonEmptyFile(launcherSetup + '.blockmap')
  const launcherUnpackedExe = path.join(root, 'dist-launcher', 'win-unpacked', `${launcherProduct}.exe`)
  const launcherUnpackedAsar = path.join(root, 'dist-launcher', 'win-unpacked', 'resources', 'app.asar')

  /** @type {ProductSpec} */
  const main = {
    label: 'main',
    productName: String(pkg.build.productName),
    appId: String(pkg.build.appId),
    shortcutName: String(pkg.build.nsis.shortcutName),
    artifactName: mainArtifact,
    exeName: `${pkg.build.productName}.exe`,
    uninstallerName: `Uninstall ${pkg.build.productName}.exe`,
    setupFile: mainSetup,
    setupSize: fs.statSync(mainSetup).size,
    setupSha512: hashFile(mainSetup, 'sha512', 'base64'),
    setupSha256: hashFile(mainSetup),
    blockmapPath: `${mainSetup}.blockmap`,
    latestYmlPath: path.join(root, 'dist', 'latest.yml'),
    unpackedExe: mainUnpackedExe,
    unpackedAsar: mainUnpackedAsar,
    unpackedExeSha256: hashFile(mainUnpackedExe),
    unpackedAsarSha256: hashFile(mainUnpackedAsar),
    installDir: mainInstallDir,
    parentDir: path.dirname(mainInstallDir),
    keys: nsisRegistryKeys(String(pkg.build.appId)),
    shortcuts: {
      desktop: path.join(folders.desktop, `${pkg.build.nsis.shortcutName}.lnk`),
      startMenu: path.join(folders.programs, `${pkg.build.nsis.shortcutName}.lnk`),
    },
  }

  /** @type {ProductSpec} */
  const launcher = {
    label: 'launcher',
    productName: launcherProduct,
    appId: launcherAppId,
    shortcutName: launcherShortcut,
    artifactName: launcherArtifact,
    exeName: `${launcherProduct}.exe`,
    uninstallerName: `Uninstall ${launcherProduct}.exe`,
    setupFile: launcherSetup,
    setupSize: fs.statSync(launcherSetup).size,
    setupSha512: hashFile(launcherSetup, 'sha512', 'base64'),
    setupSha256: hashFile(launcherSetup),
    blockmapPath: `${launcherSetup}.blockmap`,
    latestYmlPath: path.join(root, 'dist-launcher', 'latest.yml'),
    unpackedExe: launcherUnpackedExe,
    unpackedAsar: launcherUnpackedAsar,
    unpackedExeSha256: hashFile(launcherUnpackedExe),
    unpackedAsarSha256: hashFile(launcherUnpackedAsar),
    installDir: launcherInstallDir,
    parentDir: path.dirname(launcherInstallDir),
    keys: nsisRegistryKeys(launcherAppId),
    shortcuts: {
      desktop: path.join(folders.desktop, `${launcherShortcut}.lnk`),
      startMenu: path.join(folders.programs, `${launcherShortcut}.lnk`),
    },
  }
  return { pkg, main, launcher }
}

/**
 * Run existing smoke:packaged runner against the installed executable (assertions unchanged).
 * @param {WinEnv} winEnv
 * @param {ProductSpec} spec
 * @param {string} label
 */
async function runInstalledPackagedSmoke(winEnv, spec, label) {
  const installedExe = path.join(spec.installDir, spec.exeName)
  const env = /** @type {NodeJS.ProcessEnv} */ (electronSpawnEnv({
    DSH_SMOKE: '1',
    DSHD_ALLOW_PACKAGED_QA: '1',
    DSH_SMOKE_EXE: installedExe,
    DSH_SMOKE_TIMEOUT_MS: '600000',
  }))
  delete env.DSH_SMOKE_KEEP
  const outcome = await runLogged(winEnv, label, process.execPath, ['scripts/run-packaged-smoke.mjs'], {
    cwd: root,
    env,
    timeoutMs: SMOKE_TIMEOUT_MS,
  })
  assert.ok(!outcome.timedOut && outcome.code === 0, `Installed smoke failed (exit=${outcome.code}, timedOut=${outcome.timedOut}, log=${outcome.logFile}): ${outcome.tail.slice(-2000)}`)
  assert.equal(fs.existsSync(path.join(spec.installDir, 'resources', 'vendor', 'deepseek-harness.tar')), false)
  return { logFile: path.relative(root, outcome.logFile), installedExe }
}

/**
 * Run an NSIS setup silently to a specific isolated `/D=` directory.
 * @param {WinEnv} winEnv
 * @param {ProductSpec} spec
 * @param {string} label
 * @param {number} [expectedExit]
 */
async function runSilentInstall(winEnv, spec, label, expectedExit = 0) {
  const procs = await listProcessesReferencing(winEnv, spec.installDir)
  assert.deepEqual(procs, [], `Processes still referencing ${spec.installDir} before install`)
  // NSIS GetDParameter slices the raw command-line tail after `/D=` (StdUtils.GetAllParameters),
  // so pass `/D=` verbatim without Node wrapping it in quotes.
  const outcome = await runLogged(winEnv, label, spec.setupFile, buildSilentInstallArgs(spec.installDir), {
    cwd: spec.parentDir,
    timeoutMs: INSTALL_TIMEOUT_MS,
    windowsVerbatimArguments: true,
  })
  assert.ok(!outcome.timedOut, `${label} timed out: ${outcome.logFile}`)
  assert.equal(outcome.code, expectedExit, `${label} expected exit ${expectedExit}, got ${outcome.code}. log=${outcome.logFile} tail=${outcome.tail.slice(-2000)}`)
  return { exitCode: outcome.code, logFile: path.relative(root, outcome.logFile) }
}

/**
 * Run an installed uninstaller via QuietUninstallString and wait for real cleanup completion.
 * @param {WinEnv} winEnv
 * @param {ProductSpec} spec
 * @param {string} label
 * @param {string} localAppData
 */
async function runSilentUninstall(winEnv, spec, label, localAppData) {
  const quiet = parseUninstallCommand(regData(winEnv, spec.keys.uninstallKey, 'QuietUninstallString'))
  assert.ok(sameWindowsPath(quiet.file, path.join(spec.installDir, spec.uninstallerName)))
  assert.equal(quiet.args.includes('--delete-app-data'), false)
  const launched = await runLogged(winEnv, label, quiet.file, quiet.args, {
    cwd: spec.parentDir,
    timeoutMs: UNINSTALL_TIMEOUT_MS,
  })
  assert.ok(!launched.timedOut && launched.code === 0, `Uninstaller launch failed: code=${launched.code} log=${launched.logFile}`)

  let stableRounds = 0
  await pollUntil(`${spec.label} uninstall cleanup`, UNINSTALL_TIMEOUT_MS, 2000, async () => {
    const procs = await listProcessesReferencing(winEnv, spec.installDir)
    const clean = !regKeyExists(winEnv, spec.keys.uninstallKey)
      && !regKeyExists(winEnv, spec.keys.installKey)
      && !fs.existsSync(spec.installDir)
      && !fs.existsSync(spec.shortcuts.desktop)
      && !fs.existsSync(spec.shortcuts.startMenu)
      && procs.length === 0
    stableRounds = clean ? stableRounds + 1 : 0
    return {
      ok: stableRounds >= 3,
      detail: { stableRounds, installDirExists: fs.existsSync(spec.installDir), matchingProcesses: procs },
    }
  })

  assert.equal(fs.existsSync(spec.installDir), false, `Install directory not removed: ${spec.installDir}`)
  assertCleanParent(spec, false)
  assertDefaultInstallPathsAbsent(spec, localAppData)
  return { exitCode: 0, installDirRemoved: true, registryCleaned: true, shortcutsRemoved: true }
}

/**
 * Launcher GUI smoke: isolated userData, visible window, log health, clean WM_CLOSE exit 0.
 * @param {WinEnv} winEnv
 * @param {ProductSpec} launcher
 * @param {string} scratchRoot
 */
async function runLauncherWindowSmoke(winEnv, launcher, scratchRoot) {
  const exe = path.join(launcher.installDir, launcher.exeName)
  const userDataDir = path.join(scratchRoot, 'launcher-user-data')
  fs.mkdirSync(userDataDir, { recursive: true })
  atomicWriteFileSync(path.join(userDataDir, 'config.json'), JSON.stringify({
    autoStartDesktop: false,
    askOnUpdate: false,
    quitAfterStart: false,
    closeToTray: false,
    openAtLogin: false,
    openDevTools: false,
    locale: 'en-US',
    starPrompt: { starredAt: '', dismissedForever: true, snoozedUntil: '' },
  }, null, 2))

  const tracked = startTrackedProcess(winEnv, 'launcher-gui', exe, [`--user-data-dir=${userDataDir}`, '--no-first-run'], {
    cwd: scratchRoot,
    env: electronSpawnEnv({}),
    timeoutMs: 8 * 60_000,
    windowsHide: false,
  })
  try {
    const observed = await pollUntil('launcher visible window and gate completion', 180_000, 2000, async () => {
      if (tracked.child.exitCode !== null || tracked.child.signalCode !== null) {
        throw new Error(`Launcher exited early (code=${tracked.child.exitCode}, signal=${tracked.child.signalCode}): ${tracked.getTail().slice(-1500)}`)
      }
      if (!tracked.child.pid) throw new Error('Launcher child PID missing')
      const winInfo = await queryProcessWindow(winEnv, tracked.child.pid)
      const mainLogPath = path.join(userDataDir, 'logs', 'main.log')
      const mainLog = fs.existsSync(mainLogPath) ? fs.readFileSync(mainLogPath, 'utf8') : ''
      const logHealth = inspectLauncherMainLog(mainLog)
      const hasWindow = winInfo.running && Number(winInfo.mainWindowHandle) !== 0 && winInfo.mainWindowTitle.trim().length > 0
      return { ok: Boolean(hasWindow && logHealth.ok), detail: { winInfo, logProblems: logHealth.problems } }
    })
    assert.match(observed.winInfo.mainWindowTitle, /wisle launcher/i, `Unexpected launcher window title: ${observed.winInfo.mainWindowTitle}`)

    await sleep(5000)
    assert.equal(tracked.child.exitCode, null, `Launcher exited during post-start grace window: ${tracked.child.exitCode}`)
    assert.equal(inspectLauncherMainLog(fs.readFileSync(path.join(userDataDir, 'logs', 'main.log'), 'utf8')).ok, true)
    assert.deepEqual(listFilesBySuffix(userDataDir, '.dmp'), [], 'Launcher must not write crash dumps')

    const closed = await closeMainWindow(winEnv, Number(tracked.child.pid))
    assert.equal(closed.sent, true, 'CloseMainWindow did not deliver WM_CLOSE')
    const exitOutcome = await waitForProcessExit(tracked, 60_000)
    assert.ok(!exitOutcome.timedOut && exitOutcome.code === 0 && !exitOutcome.signal, `Launcher did not exit cleanly with code 0: ${JSON.stringify(exitOutcome)} tail=${exitOutcome.tail.slice(-1000)}`)
    return {
      windowTitle: observed.winInfo.mainWindowTitle,
      mainWindowHandle: String(observed.winInfo.mainWindowHandle),
      cleanExitCode: exitOutcome.code,
      logFile: path.relative(root, tracked.logFile),
    }
  } finally {
    if (tracked.child.exitCode === null && tracked.child.pid) {
      await killProcessTree(tracked.child.pid).catch(() => false)
    }
  }
}

/**
 * Best-effort registry and shortcut cleanup after a failed run (never used to satisfy assertions).
 * @param {WinEnv} winEnv
 * @param {ProductSpec[]} specs
 * @param {Record<string, unknown>[]} notes
 * @param {boolean} baselineClean
 */
function cleanupRegistryAndShortcuts(winEnv, specs, notes, baselineClean) {
  if (!baselineClean) {
    notes.push({ registryCleanupSkipped: 'clean baseline was not established before failure' })
    return
  }
  for (const spec of specs) {
    for (const entry of [{ kind: 'install', key: spec.keys.installKey }, { kind: 'uninstall', key: spec.keys.uninstallKey }]) {
      if (regKeyExists(winEnv, entry.key)) {
        notes.push({ safetyNetRegistryDelete: `${spec.label}-${entry.kind}`, key: entry.key, removed: regDeleteTree(winEnv, entry.key) })
      }
      assert.equal(regKeyExists(winEnv, entry.key), false, `Registry key must be absent after uninstall/cleanup: ${entry.key}`)
    }
    for (const lnk of [spec.shortcuts.desktop, spec.shortcuts.startMenu]) {
      if (fs.existsSync(lnk)) {
        safeRemoveSync(lnk)
        notes.push({ safetyNetShortcutRemoved: lnk })
      }
    }
  }
  const protocolKey = 'HKCU\\Software\\Classes\\wisle'
  if (regKeyExists(winEnv, protocolKey)) {
    regDeleteTree(winEnv, protocolKey)
    notes.push({ removedRuntimeProtocolKey: protocolKey })
  }
  assert.equal(regKeyExists(winEnv, protocolKey), false, `Runtime protocol test key must be removed: ${protocolKey}`)
}

/**
 * Clean non-scratch runner side effects (installer store cache and launcher roaming state).
 * @param {{ installerCacheDir: string, installerCacheFile: string, installerCacheExistedBefore: boolean, launcherDesktopState: string, launcherLegacyData: string, desktopStateExistedBefore: boolean, launcherLegacyExistedBefore: boolean, mainAppDataDir: string, mainAppDataExistedBefore: boolean, launcherAppDataDir: string, launcherAppDataExistedBefore: boolean }} options
 * @param {Record<string, unknown>[]} notes
 */
function cleanupSharedState(options, notes) {
  if (!options.installerCacheExistedBefore && fs.existsSync(options.installerCacheFile)) {
    safeRemoveSync(options.installerCacheFile)
    notes.push({ removedInstallerStoreCacheCopy: options.installerCacheFile })
  }
  if (isDirectory(options.installerCacheDir) && fs.readdirSync(options.installerCacheDir).length === 0) {
    try { fs.rmdirSync(options.installerCacheDir) } catch { /* Non-fatal empty dir cleanup. */ }
  }
  for (const item of [
    { dir: options.launcherDesktopState, existedBefore: options.desktopStateExistedBefore, label: 'launcherDesktopState' },
    { dir: options.launcherLegacyData, existedBefore: options.launcherLegacyExistedBefore, label: 'launcherLegacyData' },
    { dir: options.mainAppDataDir, existedBefore: options.mainAppDataExistedBefore, label: 'mainAppDataDir' },
    { dir: options.launcherAppDataDir, existedBefore: options.launcherAppDataExistedBefore, label: 'launcherAppDataDir' },
  ]) {
    if (!item.existedBefore && isDirectory(item.dir)) {
      removeTreeSync(item.dir, { maxRetries: 3, retryDelay: 500 })
      notes.push({ removedTestCreatedDataDir: item.label, dir: item.dir })
    }
  }
}

/**
 * Execute the full installer smoke suite on Windows.
 */
async function main() {
  assert.equal(process.platform, 'win32', 'run-windows-installer-smoke.mjs requires a Windows host')
  assert.equal(process.arch, 'x64', 'Expected x64 Windows host')

  const evidenceDir = path.join(root, 'work', 'windows-installer-smoke')
  fs.mkdirSync(evidenceDir, { recursive: true })
  const winEnv = createWinEnv(path.join(evidenceDir, 'logs'))
  fs.mkdirSync(winEnv.logDir, { recursive: true })

  const folders = await getShellFolders(winEnv)
  assert.ok(folders.desktop && folders.programs && folders.roamingAppData && folders.localAppData, 'Shell folders must resolve')
  const localAppData = String(folders.localAppData)
  // Resolve 8.3 short path components (GitHub Windows TEMP uses RUNNER~1) to canonical long paths.
  const tempBase = fs.realpathSync.native(os.tmpdir())
  const scratchRoot = createUniqueDir(tempBase, 'wisle-nsis-smoke-')
  assert.ok(scratchRoot.toLowerCase().startsWith(tempBase.toLowerCase() + path.sep), 'Scratch root must stay under runner temp')

  const { pkg, main, launcher } = buildProductSpecs(scratchRoot, folders)
  const version = String(pkg.version)
  /** @type {{ ok: boolean, startedAt: string, finishedAt: string | null, steps: Array<Record<string, unknown>>, environment: Record<string, unknown>, [key: string]: any }} */
  const report = {
    schemaVersion: 1,
    ok: false,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    version,
    commit: process.env.WISLE_SMOKE_HEAD_SHA || process.env.GITHUB_SHA || 'unknown',
    mergeCommit: process.env.GITHUB_SHA || 'unknown',
    eventName: process.env.GITHUB_EVENT_NAME || 'local',
    runner: process.env.RUNNER_NAME || os.hostname(),
    config: {
      mainBuildScript: pkg.scripts.dist,
      launcherBuildScript: pkg.scripts['dist:launcher'],
      installerInclude: 'build/installer.nsh',
      signingPolicy: 'unsigned (unchanged; asserting NotSigned Authenticode status)',
      launcherDistribution: 'build-release.yml windows-release uploads only dist/Wisle-Setup-*.exe(.blockmap) and dist/latest.yml (Wisle-windows-x64); launcher NSIS is an official electron-builder.launcher.yml + dist:launcher target verified here for packaging/install health, not separately distributed by formal candidates.',
    },
    environment: /** @type {Record<string, unknown>} */ ({
      scratchRoot,
      shellFolders: folders,
      node: process.version,
      mainInstallDir: main.installDir,
      launcherInstallDir: launcher.installDir,
      mainRegistry: main.keys,
      launcherRegistry: launcher.keys,
    }),
    steps: [],
  }
  writeReports(evidenceDir, report)

  const installerCacheDir = path.join(localAppData, `${String(pkg.name).toLowerCase()}-updater`)
  const mainAppDataDir = path.join(folders.roamingAppData, main.productName)
  const launcherAppDataDir = path.join(folders.roamingAppData, launcher.productName)
  const cleanupOptions = {
    installerCacheDir,
    installerCacheFile: path.join(installerCacheDir, 'installer.exe'),
    installerCacheExistedBefore: fs.existsSync(path.join(installerCacheDir, 'installer.exe')),
    launcherDesktopState: path.join(folders.roamingAppData, LEGACY_DESKTOP_USER_DATA),
    launcherLegacyData: path.join(folders.roamingAppData, LEGACY_LAUNCHER_USER_DATA),
    desktopStateExistedBefore: fs.existsSync(path.join(folders.roamingAppData, LEGACY_DESKTOP_USER_DATA)),
    launcherLegacyExistedBefore: fs.existsSync(path.join(folders.roamingAppData, LEGACY_LAUNCHER_USER_DATA)),
    mainAppDataDir,
    mainAppDataExistedBefore: fs.existsSync(mainAppDataDir),
    launcherAppDataDir,
    launcherAppDataExistedBefore: fs.existsSync(launcherAppDataDir),
    scratchRoot,
  }
  const mainAppDataSentinel = path.join(mainAppDataDir, 'uninstall-preservation-sentinel.txt')
  const launcherAppDataSentinel = path.join(launcherAppDataDir, 'uninstall-preservation-sentinel.txt')
  report.environment.appDataDirectories = { mainAppDataDir, launcherAppDataDir }
  const unpackedMainExeSha = hashFile(main.unpackedExe)
  let baselineClean = false

  try {
    await runStep(report, evidenceDir, 'preflight-build-artifacts-metadata-and-clean-baseline', async () => {
      const mainMeta = verifySetupMetadata(main, version)
      const launcherMeta = verifySetupMetadata(launcher, version)
      assertNonEmptyFile(main.unpackedAsar)
      assertNonEmptyFile(path.join(path.dirname(main.unpackedExe), 'resources', 'vendor', 'deepseek-harness.tar'))
      assertNonEmptyFile(launcher.unpackedAsar)
      const signatures = [main.setupFile, launcher.setupFile].map(file => ({ file: path.basename(file), ...hasPeAuthenticodeCertificate(file) }))
      for (const sig of signatures) assert.equal(sig.hasCertificate, false, `Expected unsigned PE without Authenticode table per signing_policy=unsigned: ${sig.file}`)
      assert.equal(regKeyExists(winEnv, 'HKCU\\Software\\Classes\\wisle'), false, 'Pre-existing HKCU wisle protocol class key')
      for (const spec of [main, launcher]) {
        assert.equal(regKeyExists(winEnv, spec.keys.installKey), false, `Pre-existing install key: ${spec.keys.installKey}`)
        assert.equal(regKeyExists(winEnv, spec.keys.uninstallKey), false, `Pre-existing uninstall key: ${spec.keys.uninstallKey}`)
        assert.equal(fs.existsSync(spec.shortcuts.desktop), false, `Pre-existing desktop shortcut: ${spec.shortcuts.desktop}`)
        assert.equal(fs.existsSync(spec.shortcuts.startMenu), false, `Pre-existing start menu shortcut: ${spec.shortcuts.startMenu}`)
        assertDefaultInstallPathsAbsent(spec, localAppData)
      }
      assert.equal(cleanupOptions.mainAppDataExistedBefore, false, `Pre-existing app-data dir must stay untouched: ${mainAppDataDir}`)
      assert.equal(cleanupOptions.launcherAppDataExistedBefore, false, `Pre-existing app-data dir must stay untouched: ${launcherAppDataDir}`)
      fs.mkdirSync(main.parentDir, { recursive: true })
      fs.mkdirSync(launcher.parentDir, { recursive: true })
      fs.mkdirSync(mainAppDataDir, { recursive: true })
      atomicWriteFileSync(mainAppDataSentinel, 'main APPDATA data must survive default /S uninstall\n')
      fs.mkdirSync(launcherAppDataDir, { recursive: true })
      atomicWriteFileSync(launcherAppDataSentinel, 'launcher APPDATA data must survive default /S uninstall\n')
      baselineClean = true
      return { main: mainMeta, launcher: launcherMeta, peSignatureTables: signatures, appDataSentinelsSeeded: true }
    })

    await runStep(report, evidenceDir, 'existing-directory-transaction-and-rollback-fixtures', async () => {
      const outcome = await runLogged(winEnv, 'directory-installer-fixtures', process.execPath, [
        '--test', '--test-reporter=tap', 'scripts/windows-directory-installer.test.mjs',
      ], { cwd: root, timeoutMs: 15 * 60_000 })
      assert.ok(!outcome.timedOut && outcome.code === 0, `Fixture tests failed: ${outcome.tail.slice(-3000)}`)
      const summary = parseTapSummary(fs.readFileSync(outcome.logFile, 'utf8'))
      assertFullTapPass(summary, 8)
      return { summary, logFile: path.relative(root, outcome.logFile) }
    })

    await runStep(report, evidenceDir, 'main-nsis-silent-install-and-payload-integrity', async () => {
      const run = await runSilentInstall(winEnv, main, 'main-install-1', 0)
      const verified = await verifyDesktopInstalled(winEnv, main, version, localAppData)
      assert.equal(fs.existsSync(cleanupOptions.installerCacheFile), true, 'electron-builder installer store cache copy should exist after install')
      assert.equal(hashFile(cleanupOptions.installerCacheFile), main.setupSha256, 'Installer store cache copy must equal setup exe bytes')
      return { ...run, ...verified }
    })

    await runStep(report, evidenceDir, 'main-installed-smoke-packaged-1', async () => {
      const result = await runInstalledPackagedSmoke(winEnv, main, 'main-smoke-1')
      const after = await verifyDesktopInstalled(winEnv, main, version, localAppData)
      return { ...result, ...after }
    })

    await runStep(report, evidenceDir, 'main-locked-file-upgrade-rollback-real-installer', async () => {
      const lockFile = path.join(main.installDir, 'lock-probe.txt')
      const lockContent = 'locked sentinel held during real NSIS overwrite attempt\n'
      atomicWriteFileSync(lockFile, lockContent)
      const release = holdFileWithoutDeleteShare(lockFile)
      let run
      try {
        run = await runSilentInstall(winEnv, main, 'main-locked-rollback-install', LOCK_ROLLBACK_EXIT_CODE)
      } finally {
        release()
      }
      assert.equal(fs.readFileSync(lockFile, 'utf8'), lockContent, 'Locked file content must survive failed upgrade')
      assert.equal(hashFile(path.join(main.installDir, main.exeName)), unpackedMainExeSha, 'Previous Wisle.exe must be preserved after rollback')
      const verified = await verifyDesktopInstalled(winEnv, main, version, localAppData)
      return { ...run, ...verified, lockPreserved: true }
    })

    await runStep(report, evidenceDir, 'main-same-directory-overwrite-after-rollback', async () => {
      assert.equal(fs.existsSync(path.join(main.installDir, 'lock-probe.txt')), true)
      const run = await runSilentInstall(winEnv, main, 'main-overwrite-install', 0)
      assert.equal(fs.existsSync(path.join(main.installDir, 'lock-probe.txt')), false, 'Non-package stale file must be removed by clean directory promotion')
      const verified = await verifyDesktopInstalled(winEnv, main, version, localAppData)
      return { ...run, ...verified, staleNonPackageFileRemoved: true }
    })

    await runStep(report, evidenceDir, 'main-installed-smoke-packaged-after-overwrite', async () => {
      return runInstalledPackagedSmoke(winEnv, main, 'main-smoke-2')
    })

    await runStep(report, evidenceDir, 'launcher-nsis-silent-install-and-overwrite', async () => {
      const first = await runSilentInstall(winEnv, launcher, 'launcher-install-1', 0)
      const verified1 = await verifyLauncherInstalled(winEnv, launcher, version, localAppData)
      const staleMarker = path.join(launcher.installDir, 'stale-launcher-file.txt')
      atomicWriteFileSync(staleMarker, 'must be removed by overwrite promotion')
      const second = await runSilentInstall(winEnv, launcher, 'launcher-overwrite-install', 0)
      assert.equal(fs.existsSync(staleMarker), false)
      const verified2 = await verifyLauncherInstalled(winEnv, launcher, version, localAppData)
      await verifyDesktopInstalled(winEnv, main, version, localAppData)
      return { firstExit: first.exitCode, overwriteExit: second.exitCode, launcherV1: verified1, launcherV2: verified2 }
    })

    await runStep(report, evidenceDir, 'launcher-installed-gui-smoke-clean-exit-and-desktop-isolation', async () => {
      const smoke = await runLauncherWindowSmoke(winEnv, launcher, scratchRoot)
      assert.deepEqual(await listProcessesReferencing(winEnv, main.installDir), [], 'Launcher with autoStartDesktop=false must not start Wisle.exe')
      await verifyDesktopInstalled(winEnv, main, version, localAppData)
      await verifyLauncherInstalled(winEnv, launcher, version, localAppData)
      return { ...smoke, desktopNotAutoStarted: true }
    })

    await runStep(report, evidenceDir, 'launcher-silent-uninstall-cleans-registry-shortcuts-files', async () => {
      const uninstall = await runSilentUninstall(winEnv, launcher, 'launcher-uninstall', localAppData)
      assert.equal(fs.readFileSync(launcherAppDataSentinel, 'utf8'), 'launcher APPDATA data must survive default /S uninstall\n')
      assert.equal(fs.readFileSync(mainAppDataSentinel, 'utf8'), 'main APPDATA data must survive default /S uninstall\n')
      await verifyDesktopInstalled(winEnv, main, version, localAppData)
      return { ...uninstall, externalUserDataPreserved: true, mainDesktopStillIntact: true }
    })

    await runStep(report, evidenceDir, 'main-silent-uninstall-cleans-registry-shortcuts-files', async () => {
      const uninstall = await runSilentUninstall(winEnv, main, 'main-uninstall', localAppData)
      assert.equal(fs.readFileSync(mainAppDataSentinel, 'utf8'), 'main APPDATA data must survive default /S uninstall\n')
      assert.equal(fs.readFileSync(launcherAppDataSentinel, 'utf8'), 'launcher APPDATA data must survive default /S uninstall\n')
      assert.deepEqual(fs.readdirSync(main.parentDir), [])
      assert.deepEqual(fs.readdirSync(launcher.parentDir), [])
      return { ...uninstall, externalUserDataPreserved: true }
    })

    await runStep(report, evidenceDir, 'build-output-immutability-verification', async () => {
      assert.equal(hashFile(main.setupFile), main.setupSha256)
      assert.equal(hashFile(launcher.setupFile), launcher.setupSha256)
      verifySetupMetadata(main, version)
      verifySetupMetadata(launcher, version)
      return { setupInstallersUntouchedByInstallUninstall: true }
    })

    report.ok = true
  } finally {
    report.finishedAt = new Date().toISOString()
    /** @type {Record<string, unknown>[]} */
    const notes = []
    for (const child of [...winEnv.activeChildren]) {
      if (child.exitCode === null && child.pid) await killProcessTree(child.pid).catch(() => false)
    }
    for (const spec of [main, launcher]) {
      const procs = await listProcessesReferencing(winEnv, spec.installDir).catch(() => [])
      for (const proc of procs) await killProcessTree(proc.processId).catch(() => false)
    }
    cleanupRegistryAndShortcuts(winEnv, [main, launcher], notes, baselineClean)
    cleanupSharedState(cleanupOptions, notes)
    if (isDirectory(cleanupOptions.scratchRoot)) {
      removeTreeSync(cleanupOptions.scratchRoot, { maxRetries: 5, retryDelay: 500 })
    }
    report.environment.cleanupNotes = notes
    report.environment.scratchRootRemoved = !fs.existsSync(cleanupOptions.scratchRoot)
    writeReports(evidenceDir, report)
    console.log(`\n=== [installer-smoke] ${report.ok ? 'ALL PASSED' : 'FAILED'} — report: ${path.join(evidenceDir, 'report.json')} ===`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack || error.message : String(error))
    process.exitCode = 1
  })
}
