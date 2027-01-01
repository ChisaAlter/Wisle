import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import {
  sameWindowsPath,
  parseUninstallCommand,
  parseLatestYml,
  assertLatestYmlMatches,
  inspectRuntimeLinks,
  unexpectedParentEntries,
} from './windows-installer-smoke-utils.mjs'
import { readShortcutTargets, regData, regDword, assertWinIntegrity } from './windows-installer-smoke-win.mjs'
import { hashFile, assertNonEmptyFile, isDirectory } from './windows-installer-smoke-report.mjs'

/**
 * Verify latest.yml against independently known package version and exact built setup bytes.
 * @param {{ latestYmlPath: string, artifactName: string, setupSha512: string, setupSize: number, setupFile: string }} spec
 * @param {string} expectedVersion
 */
export function verifySetupMetadata(spec, expectedVersion) {
  const parsed = parseLatestYml(fs.readFileSync(spec.latestYmlPath, 'utf8'))
  assertLatestYmlMatches(parsed, {
    version: expectedVersion,
    artifactName: spec.artifactName,
    sha512: spec.setupSha512,
    size: spec.setupSize,
  })
  return { artifact: path.basename(spec.setupFile), version: parsed.version, size: spec.setupSize, sha512Base64: spec.setupSha512 }
}

/**
 * @param {import('./windows-installer-smoke-win.mjs').WinEnv} winEnv
 * @param {any} spec
 * @param {string} version
 */
function assertRegistryInstalled(winEnv, spec, version) {
  const uninstallerPath = path.join(spec.installDir, spec.uninstallerName)
  assert.ok(sameWindowsPath(regData(winEnv, spec.keys.installKey, 'InstallLocation'), spec.installDir), 'InstallLocation mismatch')
  assert.equal(regData(winEnv, spec.keys.installKey, 'ShortcutName'), spec.shortcutName)
  assert.equal(regData(winEnv, spec.keys.installKey, 'KeepShortcuts'), 'true')
  assert.equal(regData(winEnv, spec.keys.uninstallKey, 'DisplayVersion'), version)
  assert.equal(regData(winEnv, spec.keys.uninstallKey, 'DisplayName'), `${spec.productName} ${version}`)

  const uninstall = parseUninstallCommand(regData(winEnv, spec.keys.uninstallKey, 'UninstallString'))
  assert.ok(sameWindowsPath(uninstall.file, uninstallerPath), `UninstallString file mismatch: ${uninstall.file}`)
  assert.ok(uninstall.args.includes('/currentuser'), `UninstallString args unexpected: ${uninstall.args.join(' ')}`)

  const quiet = parseUninstallCommand(regData(winEnv, spec.keys.uninstallKey, 'QuietUninstallString'))
  assert.ok(sameWindowsPath(quiet.file, uninstallerPath), `QuietUninstallString file mismatch: ${quiet.file}`)
  assert.ok(quiet.args.includes('/S') && quiet.args.includes('/currentuser'), 'QuietUninstallString missing /S or /currentuser')
  assert.equal(quiet.args.includes('--delete-app-data'), false, 'Default uninstall must not delete application data')

  assert.equal(regDword(winEnv, spec.keys.uninstallKey, 'NoModify'), 1)
  assert.equal(regDword(winEnv, spec.keys.uninstallKey, 'NoRepair'), 1)
  assert.ok(regDword(winEnv, spec.keys.uninstallKey, 'EstimatedSize') > 0, 'EstimatedSize must be positive')
}

/**
 * @param {import('./windows-installer-smoke-win.mjs').WinEnv} winEnv
 * @param {any} spec
 */
async function assertShortcuts(winEnv, spec) {
  const expectedTarget = path.join(spec.installDir, spec.exeName)
  const rows = await readShortcutTargets(winEnv, [spec.shortcuts.desktop, spec.shortcuts.startMenu])
  assert.equal(rows.length, 2, 'Expected both desktop and start menu shortcut rows')
  for (const row of rows) {
    assert.equal(row.exists, true, `Shortcut missing: ${row.path}`)
    assert.ok(sameWindowsPath(fs.realpathSync.native(row.targetPath), fs.realpathSync.native(expectedTarget)), `Shortcut target ${row.targetPath} != ${expectedTarget}`)
  }
}

/**
 * @param {any} spec
 * @param {boolean} expectInstalled
 */
export function assertCleanParent(spec, expectInstalled) {
  const entries = fs.readdirSync(spec.parentDir)
  assert.deepEqual(unexpectedParentEntries(entries, spec.installDir, expectInstalled), [], `Unexpected siblings beside ${spec.installDir}`)
  assert.equal(entries.length, expectInstalled ? 1 : 0, `Unexpected parent directory entries: ${entries.join(', ')}`)
}

/**
 * Assert default per-user and per-machine install paths were never written.
 * @param {any} spec
 * @param {string} localAppData
 */
export function assertDefaultInstallPathsAbsent(spec, localAppData) {
  const perUserDefault = path.join(localAppData, 'Programs', spec.shortcutName)
  const perMachineDefault = path.join(process.env.ProgramFiles || 'C:\\Program Files', spec.productName)
  assert.equal(fs.existsSync(perUserDefault), false, `Default per-user install dir must stay unused: ${perUserDefault}`)
  assert.equal(fs.existsSync(perMachineDefault), false, `Default per-machine install dir must stay unused: ${perMachineDefault}`)
}

/**
 * @param {import('./windows-installer-smoke-win.mjs').WinEnv} winEnv
 * @param {any} spec
 * @param {string} version
 * @param {string} localAppData
 */
async function verifyCommonInstalled(winEnv, spec, version, localAppData) {
  const installedExe = path.join(spec.installDir, spec.exeName)
  const uninstallerPath = path.join(spec.installDir, spec.uninstallerName)
  assertNonEmptyFile(installedExe)
  assertWinIntegrity(installedExe)
  assertNonEmptyFile(uninstallerPath, 'landed uninstaller stub')
  assertWinIntegrity(uninstallerPath)
  assertNonEmptyFile(path.join(spec.installDir, 'uninstallerIcon.ico'), 'uninstaller icon')
  assert.equal(fs.existsSync(spec.shortcuts.desktop), true)
  assert.equal(fs.existsSync(spec.shortcuts.startMenu), true)
  await assertShortcuts(winEnv, spec)
  assertRegistryInstalled(winEnv, spec, version)
  assertCleanParent(spec, true)
  assertDefaultInstallPathsAbsent(spec, localAppData)
  return { installedExe, uninstallerPath }
}

/**
 * Verify main desktop NSIS install including install-harness.cjs hook output and runtime links.
 * @param {import('./windows-installer-smoke-win.mjs').WinEnv} winEnv
 * @param {any} spec
 * @param {string} version
 * @param {string} localAppData
 */
export async function verifyDesktopInstalled(winEnv, spec, version, localAppData) {
  const { installedExe, uninstallerPath } = await verifyCommonInstalled(winEnv, spec, version, localAppData)
  assert.equal(hashFile(installedExe), spec.unpackedExeSha256, 'Installed Wisle.exe differs from built win-unpacked binary')
  const asarPath = path.join(spec.installDir, 'resources', 'app.asar')
  assertNonEmptyFile(asarPath, 'installed app.asar')
  assert.equal(hashFile(asarPath), spec.unpackedAsarSha256, 'Installed app.asar differs from built win-unpacked app.asar')

  const resources = path.join(spec.installDir, 'resources')
  const harnessRoot = path.join(resources, 'vendor', 'deepseek-harness')
  assert.equal(fs.existsSync(path.join(resources, 'vendor', 'deepseek-harness.tar')), false, 'Harness tar must be extracted and removed by install-harness.cjs')
  for (const rel of [
    path.join('apps', 'cli', 'lib', 'bin.js'),
    path.join('apps', 'web', 'dist', 'index.html'),
    '.dsh-runtime-links.json',
  ]) {
    assertNonEmptyFile(path.join(harnessRoot, rel), `installed Harness runtime ${rel}`)
  }
  const links = inspectRuntimeLinks(harnessRoot)
  assert.deepEqual(links.errors, [], 'Installed runtime links must resolve inside final install dir')
  assert.ok(links.count > 0, 'Expected at least one runtime dependency junction')

  for (const rel of [
    path.join('runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'),
    path.join('runtime', 'primary-runtime', 'dependencies', 'python', 'python.exe'),
    path.join('runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs'),
    path.join('runtime', 'install-harness.cjs'),
  ]) {
    assertNonEmptyFile(path.join(resources, rel), `installed runtime dependency ${rel}`)
  }
  const skillsDir = path.join(resources, 'runtime', 'office-skills')
  const skillFolders = isDirectory(skillsDir) ? fs.readdirSync(skillsDir) : []
  assert.ok(skillFolders.some(name => fs.existsSync(path.join(skillsDir, name, 'SKILL.md'))), 'Office SKILL.md payload missing')

  return {
    appAsarBytes: fs.statSync(asarPath).size,
    uninstallerBytes: fs.statSync(uninstallerPath).size,
    runtimeLinks: links.count,
    officeSkillCount: skillFolders.length,
  }
}

/**
 * Verify slim launcher NSIS install without Harness runtime payload.
 * @param {import('./windows-installer-smoke-win.mjs').WinEnv} winEnv
 * @param {any} spec
 * @param {string} version
 * @param {string} localAppData
 */
export async function verifyLauncherInstalled(winEnv, spec, version, localAppData) {
  const { installedExe, uninstallerPath } = await verifyCommonInstalled(winEnv, spec, version, localAppData)
  assert.equal(hashFile(installedExe), spec.unpackedExeSha256, 'Installed launcher exe differs from launcher win-unpacked')
  assert.equal(hashFile(path.join(spec.installDir, 'resources', 'app.asar')), spec.unpackedAsarSha256, 'Launcher app.asar mismatch')
  assert.ok(isDirectory(path.join(spec.installDir, 'resources', 'vendor', 'dsh-shared')), 'Launcher vendor/dsh-shared extraResources missing')
  assert.equal(fs.existsSync(path.join(spec.installDir, 'resources', 'runtime', 'install-harness.cjs')), false, 'Launcher must not carry Harness install hook')
  return { uninstallerBytes: fs.statSync(uninstallerPath).size, appAsarBytes: fs.statSync(path.join(spec.installDir, 'resources', 'app.asar')).size }
}
