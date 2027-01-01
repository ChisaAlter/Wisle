import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { atomicWriteFileSync, createUniqueDir, removeTreeSync } from '../src/shared/fs-safe.js'
import { verifySetupMetadata } from './lib/windows-installer-smoke-verify.mjs'

const requireCryptoHash = (algorithm, data, encoding) => crypto.createHash(algorithm).update(data).digest(encoding)
import {
  nsisRegistryKeys,
  normalizeWindowsPath,
  sameWindowsPath,
  parseRegValue,
  parseRegDword,
  parseUninstallCommand,
  expandArtifactName,
  extractYamlTopLevelScalar,
  extractYamlSectionScalar,
  parseLatestYml,
  assertLatestYmlMatches,
  buildSilentInstallArgs,
  parseTapSummary,
  assertFullTapPass,
  inspectRuntimeLinks,
  unexpectedParentEntries,
  inspectLauncherMainLog,
  hasPeAuthenticodeCertificate,
} from './lib/windows-installer-smoke-utils.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const launcherYml = fs.readFileSync(path.join(root, 'electron-builder.launcher.yml'), 'utf8').replaceAll('\r\n', '\n')
const linkType = process.platform === 'win32' ? 'junction' : 'dir'

test('nsisRegistryKeys derive exact electron-builder uninstall and install keys', () => {
  assert.deepEqual(nsisRegistryKeys('ai.deepseek.harness.gui'), {
    appGuid: 'af06f756-1ee7-5ac6-b2cf-3660f49f133c',
    installKey: 'HKCU\\Software\\af06f756-1ee7-5ac6-b2cf-3660f49f133c',
    uninstallKey: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\af06f756-1ee7-5ac6-b2cf-3660f49f133c',
  })
  const launcher = nsisRegistryKeys('ai.deepseek.harness.launcher')
  assert.equal(launcher.appGuid, '8f0037e4-153a-5b46-8581-b721f59fa600')
  assert.notEqual(launcher.uninstallKey, nsisRegistryKeys('ai.deepseek.harness.gui').uninstallKey)
})

test('windows path comparison is case, slash, and trailing-separator insensitive', () => {
  assert.equal(normalizeWindowsPath('C:/Users/Runner/App/'), 'c:\\users\\runner\\app')
  assert.equal(sameWindowsPath('c:\\Users\\Runner\\App', 'C:\\Users\\runner\\app\\'), true)
  assert.equal(sameWindowsPath('C:\\Users\\Runner\\App', 'C:\\Users\\Runner\\Other'), false)
  assert.equal(sameWindowsPath('', ''), false)
})

test('reg query output and REG_DWORD parsing handle values and missing entries', () => {
  const sample = [
    '',
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\af06f756-1ee7-5ac6-b2cf-3660f49f133c',
    '    DisplayName    REG_SZ    Wisle 0.3.19',
    '    QuietUninstallString    REG_SZ    "C:\\Temp Dir\\Wisle\\Uninstall Wisle.exe" /currentuser /S',
    '    EstimatedSize    REG_DWORD    0x002c0000',
    '',
  ].join('\r\n')
  assert.deepEqual(parseRegValue(sample, 'DisplayName'), { type: 'REG_SZ', data: 'Wisle 0.3.19' })
  assert.deepEqual(parseRegValue(sample, 'QuietUninstallString'), {
    type: 'REG_SZ',
    data: '"C:\\Temp Dir\\Wisle\\Uninstall Wisle.exe" /currentuser /S',
  })
  assert.equal(parseRegDword(parseRegValue(sample, 'EstimatedSize')?.data || ''), 0x002c0000)
  assert.equal(parseRegValue(sample, 'MissingValue'), null)
  assert.throws(() => parseRegDword('not-a-dword'), /Invalid REG_DWORD/)
})

test('uninstaller command lines parse quoted paths with spaces and flags', () => {
  assert.deepEqual(
    parseUninstallCommand('"C:\\Apps\\Wisle App\\Uninstall Wisle.exe" /currentuser /S'),
    { file: 'C:\\Apps\\Wisle App\\Uninstall Wisle.exe', args: ['/currentuser', '/S'] },
  )
  assert.deepEqual(
    parseUninstallCommand('C:\\Apps\\W.exe "arg with space" plain'),
    { file: 'C:\\Apps\\W.exe', args: ['arg with space', 'plain'] },
  )
  assert.throws(() => parseUninstallCommand('"C:\\broken'), /Unterminated quoted uninstaller path/)
  assert.throws(() => parseUninstallCommand('   '), /Empty uninstall command line/)
})

test('official launcher and desktop electron-builder configs provide NSIS scripts and targets', () => {
  assert.equal(pkg.scripts['dist:launcher'], 'node scripts/run-electron-builder.cjs --win --publish never -c electron-builder.launcher.yml')
  assert.equal(pkg.scripts['smoke:packaged'], 'node scripts/run-packaged-smoke.mjs')
  assert.equal(pkg.scripts['dist:launcher'].includes('--dir'), false)
  assert.equal(pkg.build.nsis['delete-app-data-on-uninstall'], undefined)
  assert.equal(pkg.build.nsis.deleteAppDataOnUninstall, undefined)
  assert.equal(expandArtifactName(pkg.build.nsis.artifactName, pkg.version), `Wisle-Setup-${pkg.version}.exe`)
  assert.equal(pkg.build.appId, 'ai.deepseek.harness.gui')
  assert.equal(pkg.build.nsis.shortcutName, 'Wisle')
  assert.equal(extractYamlTopLevelScalar(launcherYml, 'appId'), 'ai.deepseek.harness.launcher')
  assert.equal(extractYamlTopLevelScalar(launcherYml, 'productName'), 'Wisle Launcher')
  assert.equal(extractYamlSectionScalar(launcherYml, 'nsis', 'shortcutName'), 'Wisle Launcher')
  const launcherArtifact = extractYamlSectionScalar(launcherYml, 'nsis', 'artifactName') || ''
  assert.equal(expandArtifactName(launcherArtifact, pkg.version), `Wisle-Launcher-Setup-${pkg.version}.exe`)
  assert.match(launcherYml, /win:\n[\s\S]*?target:\n\s+- target: nsis/)
  assert.equal(extractYamlSectionScalar(launcherYml, 'nsis', 'include'), 'build/installer.nsh')
  assert.equal(extractYamlSectionScalar(launcherYml, 'nsis', 'oneClick'), 'false')

  const crlf = launcherYml.replaceAll('\n', '\r\n')
  assert.equal(extractYamlTopLevelScalar(crlf, 'appId'), 'ai.deepseek.harness.launcher')
  assert.equal(extractYamlSectionScalar(crlf, 'nsis', 'shortcutName'), 'Wisle Launcher')
  assert.equal(extractYamlSectionScalar(crlf, 'nsis', 'include'), 'build/installer.nsh')
  const crlfLatest = parseLatestYml('version: 1.2.3\r\nfiles:\r\n  - url: App-Setup-1.2.3.exe\r\n    sha512: abc=\r\n    size: 42\r\npath: App-Setup-1.2.3.exe\r\nsha512: abc=\r\n')
  assert.equal(crlfLatest.size, null)
  assert.equal(crlfLatest.files[0]?.size, 42)
})

test('latest.yml parser verifies exact version, filename, sha512, size, and files entry', () => {
  const sha512 = 'AbCdEf+/0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ=='
  const yamlText = [
    'version: 0.3.20',
    'files:',
    '  - url: Wisle-Setup-0.3.20.exe',
    `    sha512: ${sha512}`,
    '    size: 654321098',
    'path: Wisle-Setup-0.3.20.exe',
    `sha512: ${sha512}`,
    "releaseDate: '2027-01-01T02:00:00.000Z'",
    '',
  ].join('\n')
  const parsed = parseLatestYml(yamlText)
  const expected = { version: '0.3.20', artifactName: 'Wisle-Setup-0.3.20.exe', sha512, size: 654321098 }
  assert.deepEqual(parsed, {
    version: '0.3.20',
    path: 'Wisle-Setup-0.3.20.exe',
    sha512,
    size: null,
    files: [{ url: 'Wisle-Setup-0.3.20.exe', sha512, size: 654321098 }],
  })
  assert.doesNotThrow(() => assertLatestYmlMatches(parsed, expected))
  assert.doesNotThrow(() => assertLatestYmlMatches({ ...parsed, size: 654321098 }, expected))
  assert.throws(() => assertLatestYmlMatches(parsed, { ...expected, version: '0.3.21' }), /version=0\.3\.20 expected=0\.3\.21/)
  assert.throws(() => assertLatestYmlMatches({ ...parsed, size: 1 }, expected), /size=1 expected=654321098/)
  assert.throws(() => assertLatestYmlMatches(parsed, { ...expected, size: 1 }), /files\[\] entry missing/)
  assert.throws(() => assertLatestYmlMatches(parsed, { ...expected, sha512: 'other' }), /sha512 mismatch/)
  assert.throws(
    () => assertLatestYmlMatches({ ...parsed, files: [] }, expected),
    /files\[\] entry missing exact url\/sha512\/size match/,
  )
})

test('silent install argv puts unquoted /D= last and rejects unsafe target paths', () => {
  const target = 'C:\\Users\\runneradmin\\AppData\\Local\\Temp\\nsis-smoke\\Wisle App'
  const args = buildSilentInstallArgs(target)
  assert.deepEqual(args, ['/S', '/currentuser', `/D=${target}`])
  assert.equal(args.at(-1), `/D=${target}`)
  assert.throws(() => buildSilentInstallArgs('relative\\path'), /absolute Windows path/)
  assert.throws(() => buildSilentInstallArgs('C:\\bad"quote'), /absolute Windows path/)
})

test('TAP summary parsing enforces full execution without failures or skips', () => {
  const tap = '1..8\n# tests 8\n# suites 0\n# pass 8\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n'
  const summary = parseTapSummary(tap)
  assert.deepEqual(summary, { tests: 8, pass: 8, fail: 0, skipped: 0 })
  assert.doesNotThrow(() => assertFullTapPass(summary, 8))
  assert.throws(() => assertFullTapPass({ ...summary, pass: 3, skipped: 5, tests: 8 }, 8), /skipped=5/)
  assert.throws(() => assertFullTapPass({ ...summary, fail: 1, pass: 7 }, 8), /fail=1/)
  assert.throws(() => assertFullTapPass(summary, 10), /expected>=10/)
})

test('runtime link inspector validates live junctions resolve inside installed runtime', (t) => {
  const tempParent = createUniqueDir(os.tmpdir(), 'wisle-link-unit-')
  t.after(() => removeTreeSync(tempParent))
  const runtimeRoot = path.join(tempParent, 'deepseek-harness')
  const pkgDir = path.join(runtimeRoot, 'packages', 'dep')
  fs.mkdirSync(pkgDir, { recursive: true })
  fs.writeFileSync(path.join(pkgDir, 'index.js'), 'module.exports = 1\n')
  fs.mkdirSync(path.join(runtimeRoot, 'node_modules'), { recursive: true })
  const linkPath = path.join(runtimeRoot, 'node_modules', 'dep')
  const manifestPath = path.join(runtimeRoot, '.dsh-runtime-links.json')
  const writeManifest = () => atomicWriteFileSync(manifestPath, JSON.stringify({
    version: 1,
    links: [{ path: 'node_modules/dep', target: 'packages/dep' }],
  }))
  writeManifest()

  assert.deepEqual(inspectRuntimeLinks(runtimeRoot), {
    count: 1,
    errors: ['runtime link missing: node_modules/dep'],
  })
  fs.symlinkSync(pkgDir, linkPath, linkType)
  assert.deepEqual(inspectRuntimeLinks(runtimeRoot), { count: 1, errors: [] })

  fs.unlinkSync(linkPath)
  fs.mkdirSync(linkPath)
  const nonLink = inspectRuntimeLinks(runtimeRoot)
  assert.ok(nonLink.errors.some(e => /not a junction\/symlink/.test(e)), JSON.stringify(nonLink))

  removeTreeSync(linkPath)
  const outside = path.join(tempParent, 'outside')
  fs.mkdirSync(outside)
  fs.symlinkSync(outside, linkPath, linkType)
  const escaped = inspectRuntimeLinks(runtimeRoot)
  assert.ok(escaped.errors.some(e => /escapes installed runtime root/.test(e)), JSON.stringify(escaped))

  removeTreeSync(linkPath)
  const missing = inspectRuntimeLinks(runtimeRoot)
  assert.ok(missing.errors.some(e => /runtime link missing/.test(e)), JSON.stringify(missing))
})

test('transaction leftover and launcher log health helpers catch incomplete states', () => {
  assert.deepEqual(unexpectedParentEntries(['Wisle App'], 'C:\\p\\Wisle App', true), [])
  assert.deepEqual(unexpectedParentEntries(['Wisle App', 'Wisle App.old-{x}'], 'C:\\p\\Wisle App', true), ['Wisle App.old-{x}'])
  assert.deepEqual(unexpectedParentEntries(['Wisle App.old-{x}.rollback.txt'], 'C:\\p\\Wisle App', true), [
    'Wisle App.old-{x}.rollback.txt',
  ])
  assert.deepEqual(unexpectedParentEntries([], 'C:\\p\\Wisle App', false), [])
  assert.deepEqual(unexpectedParentEntries(['Wisle App.uninstall-{x}'], 'C:\\p\\Wisle App', false), ['Wisle App.uninstall-{x}'])

  assert.equal(inspectLauncherMainLog('whenReady\nlauncher-prepared\ngate-done\n').ok, true)
  assert.equal(inspectLauncherMainLog('launcher-prepared\n').ok, false)
  assert.equal(inspectLauncherMainLog('launcher-prepared\ngate-done\nuncaughtException: boom').ok, false)
  assert.equal(inspectLauncherMainLog('launcher-prepared\ngate-done\nwhenReady chain failed: x').ok, false)
})

test('verifySetupMetadata checks latest.yml version against independent package version', (t) => {
  const tempParent = createUniqueDir(os.tmpdir(), 'wisle-meta-unit-')
  t.after(() => removeTreeSync(tempParent))
  const artifactName = 'Wisle-Setup-9.9.9.exe'
  const setupFile = path.join(tempParent, artifactName)
  const bytes = Buffer.from('dummy installer bytes for metadata verification')
  atomicWriteFileSync(setupFile, bytes)
  const sha512 = requireCryptoHash('sha512', bytes, 'base64')
  const size = bytes.length
  const writeLatest = (version) => atomicWriteFileSync(path.join(tempParent, 'latest.yml'), [
    `version: ${version}`,
    'files:',
    `  - url: ${artifactName}`,
    `    sha512: ${sha512}`,
    `    size: ${size}`,
    `path: ${artifactName}`,
    `sha512: ${sha512}`,
    '',
  ].join('\n'))
  const spec = { latestYmlPath: path.join(tempParent, 'latest.yml'), artifactName, setupSha512: sha512, setupSize: size, setupFile }
  writeLatest('9.9.9')
  assert.equal(verifySetupMetadata(spec, '9.9.9').version, '9.9.9')
  writeLatest('9.9.8')
  assert.throws(() => verifySetupMetadata(spec, '9.9.9'), /version=9\.9\.8 expected=9\.9\.9/)
})

test('hasPeAuthenticodeCertificate detects empty vs populated PE security directory', (t) => {
  const tempParent = createUniqueDir(os.tmpdir(), 'wisle-pe-unit-')
  t.after(() => removeTreeSync(tempParent))
  const makePe = (certOffset, certSize, magic = 0x20b) => {
    const buf = Buffer.alloc(2048)
    buf.writeUInt16LE(0x5a4d, 0)
    buf.writeUInt32LE(0x80, 0x3c)
    buf.write('PE\0\0', 0x80, 'ascii')
    buf.writeUInt16LE(magic, 0x80 + 24)
    const securityOffset = 0x80 + 24 + (magic === 0x20b ? 112 : 96) + 32
    buf.writeUInt32LE(certOffset, securityOffset)
    buf.writeUInt32LE(certSize, securityOffset + 4)
    const file = path.join(tempParent, `pe-${magic}-${certOffset}-${certSize}.bin`)
    atomicWriteFileSync(file, buf)
    return file
  }
  assert.deepEqual(hasPeAuthenticodeCertificate(makePe(0, 0)), { hasCertificate: false, certificateOffset: 0, certificateSize: 0 })
  assert.equal(hasPeAuthenticodeCertificate(makePe(0x400, 0x200)).hasCertificate, true)
  assert.equal(hasPeAuthenticodeCertificate(makePe(0x400, 0x200, 0x10b)).hasCertificate, true)
  const bad = path.join(tempParent, 'not-pe.bin')
  atomicWriteFileSync(bad, Buffer.alloc(1024))
  assert.throws(() => hasPeAuthenticodeCertificate(bad), /Not a PE \(MZ\) binary/)
})
