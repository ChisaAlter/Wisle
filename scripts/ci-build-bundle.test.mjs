import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  collectBuildBundlePaths,
  packBuildBundle,
  sha256File,
  toPosixPath,
  unpackBuildBundle,
} from './ci-build-bundle.mjs'

const SCRIPT_PATH = fileURLToPath(new URL('./ci-build-bundle.mjs', import.meta.url))

/**
 * Write a fixture file under `rootDir`.
 * @param {string} rootDir
 * @param {string} relPath
 * @param {string} content
 */
function writeFixture(rootDir, relPath, content = 'ok\n') {
  const full = join(rootDir, relPath)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content, 'utf8')
}

/**
 * Populate a realistic built Harness + Whale UI + Remote workspace tree.
 * @param {string} rootDir
 */
function seedBuiltWorkspace(rootDir) {
  writeFixture(rootDir, 'vendor/deepseek-harness/.dsh-build/state.json', '{"ok":true}\n')
  writeFixture(rootDir, 'vendor/deepseek-harness/apps/cli/lib/bin.js', 'console.log("cli")\n')
  writeFixture(rootDir, 'vendor/deepseek-harness/apps/cli/docs/user/index.md', '# CLI User Docs\n')
  writeFixture(rootDir, 'vendor/deepseek-harness/apps/cli/docs/upgrade-guide/README.md', '# Upgrade Guide\n')
  writeFixture(rootDir, 'vendor/deepseek-harness/apps/desktop/lib/index.js', 'export {}\n')
  writeFixture(rootDir, 'vendor/deepseek-harness/apps/desktop-host/lib/index.js', 'export {}\n')
  writeFixture(rootDir, 'vendor/deepseek-harness/apps/plugin-market-generator/lib/index.js', 'export {}\n')
  writeFixture(rootDir, 'vendor/deepseek-harness/apps/web/dist/index.html', '<html></html>\n')
  writeFixture(rootDir, 'vendor/deepseek-harness/packages/client/ui-chat/src/whale-ui-guide.generated.ts', 'export const GUIDE = ""\n')
  writeFixture(rootDir, 'vendor/deepseek-harness/packages/client/ui-chat/lib/index.js', 'export const chat = 1\n')
  // Checked-in sidebar lib must always be excluded from bundle
  writeFixture(rootDir, 'vendor/deepseek-harness/packages/client/ui-codex-sidebar/lib/index.js', 'export const checkedIn = true\n')
  writeFixture(rootDir, 'vendor/deepseek-harness/packages/host/session/lib/index.js', 'export const session = 1\n')
  writeFixture(rootDir, 'vendor/deepseek-harness/vendor/cordis/lib/index.js', 'export const cordis = 1\n')
  // All 6 depth-2 IM packages under vendor/im/*/lib
  for (const imPkg of ['adapter-lark', 'adapter-qq', 'adapter-telegram', 'core', 'element', 'markdown']) {
    writeFixture(rootDir, `vendor/deepseek-harness/vendor/im/${imPkg}/lib/index.js`, `export const pkg = "${imPkg}"\n`)
  }
  writeFixture(rootDir, 'vendor/deepseek-harness/native/system/packages/landlock/bin/launcher', 'elf\n')
  writeFixture(rootDir, 'vendor/deepseek-harness/native/system/packages/landlock/lib/index.js', 'export const native = 1\n')
  writeFixture(rootDir, 'src/renderer/whale-ui/host.cjs', 'module.exports = { ok: true }\n')
  writeFixture(rootDir, 'mobile/web/whale-ui/viewer.html', '<!doctype html>\n')
  writeFixture(rootDir, 'src/main/preview-guest-preload.bundle.js', '/* bundle */\n')
  // Windows-specific build outputs
  writeFixture(rootDir, 'vendor/deepseek-harness/packages/computer-use/cua-windows/native/bin/win-x64/dsh-cua-windows.exe', 'mz\n')
  writeFixture(rootDir, 'vendor/chisacode-remote/.tmp/desktop-runtime/node_modules/pkg/index.js', 'module.exports = 1\n')
  writeFixture(rootDir, 'mobile/web/chisacode/daemon-client.bundle.js', '/* remote */\n')
}

test('toPosixPath normalizes Windows backslashes and leading ./ cleanly', () => {
  assert.equal(toPosixPath('vendor\\deepseek-harness\\vendor\\im\\core\\lib'), 'vendor/deepseek-harness/vendor/im/core/lib')
  assert.equal(toPosixPath('.\\src\\renderer\\whale-ui'), 'src/renderer/whale-ui')
  assert.equal(toPosixPath('./work/build-bundle/harness-build-linux.tar.gz'), 'work/build-bundle/harness-build-linux.tar.gz')
})

test('collectBuildBundlePaths includes all 6 vendor/im/*/lib packages, apps/cli/docs, excludes ui-codex-sidebar/lib, and separates linux vs windows paths', (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), 'wisle-bundle-collect-'))
  t.after(() => rmSync(rootDir, { recursive: true, force: true }))
  seedBuiltWorkspace(rootDir)

  const linuxPaths = collectBuildBundlePaths(rootDir, 'linux')
  const windowsPaths = collectBuildBundlePaths(rootDir, 'windows')

  for (const p of [...linuxPaths, ...windowsPaths]) {
    assert.equal(p.includes('\\'), false, `collected path must use POSIX forward slashes: ${p}`)
  }

  for (const required of [
    'vendor/deepseek-harness/.dsh-build',
    'vendor/deepseek-harness/apps/cli/docs',
    'vendor/deepseek-harness/apps/cli/lib',
    'vendor/deepseek-harness/apps/desktop/lib',
    'vendor/deepseek-harness/apps/desktop-host/lib',
    'vendor/deepseek-harness/apps/plugin-market-generator/lib',
    'vendor/deepseek-harness/apps/web/dist',
    'vendor/deepseek-harness/packages/client/ui-chat/src/whale-ui-guide.generated.ts',
    'vendor/deepseek-harness/packages/client/ui-chat/lib',
    'vendor/deepseek-harness/packages/host/session/lib',
    'vendor/deepseek-harness/vendor/cordis/lib',
    'vendor/deepseek-harness/vendor/im/adapter-lark/lib',
    'vendor/deepseek-harness/vendor/im/adapter-qq/lib',
    'vendor/deepseek-harness/vendor/im/adapter-telegram/lib',
    'vendor/deepseek-harness/vendor/im/core/lib',
    'vendor/deepseek-harness/vendor/im/element/lib',
    'vendor/deepseek-harness/vendor/im/markdown/lib',
    'vendor/deepseek-harness/native/system/packages/landlock/bin',
    'vendor/deepseek-harness/native/system/packages/landlock/lib',
    'src/renderer/whale-ui',
    'mobile/web/whale-ui',
    'src/main/preview-guest-preload.bundle.js',
  ]) {
    assert.ok(linuxPaths.includes(required), `linux bundle missing ${required}`)
    assert.ok(windowsPaths.includes(required), `windows bundle missing ${required}`)
  }

  assert.equal(
    linuxPaths.includes('vendor/deepseek-harness/packages/client/ui-codex-sidebar/lib'),
    false,
    'checked-in ui-codex-sidebar/lib must be excluded',
  )
  assert.equal(
    windowsPaths.includes('vendor/deepseek-harness/packages/client/ui-codex-sidebar/lib'),
    false,
    'checked-in ui-codex-sidebar/lib must be excluded on windows too',
  )

  for (const winOnly of [
    'vendor/deepseek-harness/packages/computer-use/cua-windows/native/bin',
    'vendor/chisacode-remote/.tmp/desktop-runtime',
    'mobile/web/chisacode',
  ]) {
    assert.equal(linuxPaths.includes(winOnly), false, `linux bundle should not pack windows-only path ${winOnly}`)
    assert.ok(windowsPaths.includes(winOnly), `windows bundle missing ${winOnly}`)
  }
})

test('packBuildBundle fails closed when zero build outputs exist', (t) => {
  const emptyDir = mkdtempSync(join(tmpdir(), 'wisle-bundle-empty-'))
  t.after(() => rmSync(emptyDir, { recursive: true, force: true }))

  assert.throws(
    () => packBuildBundle({ rootDir: emptyDir, flavor: 'linux', outDir: 'work/build-bundle', name: 'empty-linux' }),
    /No linux build outputs found to archive/,
  )
  assert.equal(existsSync(join(emptyDir, 'work/build-bundle/empty-linux.tar.gz')), false)
  assert.equal(existsSync(join(emptyDir, 'work/build-bundle/empty-linux.sha256.json')), false)
})

test('pack -> checksum manifest -> POSIX tar entries -> clean unpack preserves vendor/im/*/lib and apps/cli/docs', (t) => {
  const srcRoot = mkdtempSync(join(tmpdir(), 'wisle-bundle-src-'))
  const dstRoot = mkdtempSync(join(tmpdir(), 'wisle-bundle-dst-'))
  const bundleDir = mkdtempSync(join(tmpdir(), 'wisle-bundle-out-'))
  t.after(() => {
    rmSync(srcRoot, { recursive: true, force: true })
    rmSync(dstRoot, { recursive: true, force: true })
    rmSync(bundleDir, { recursive: true, force: true })
  })

  seedBuiltWorkspace(srcRoot)
  const expectedSha = '0123456789abcdef0123456789abcdef01234567'
  const packed = packBuildBundle({
    rootDir: srcRoot,
    flavor: 'windows',
    outDir: bundleDir,
    name: 'windows-build-x64',
    sourceSha: expectedSha,
  })

  assert.equal(existsSync(packed.archivePath), true)
  assert.equal(existsSync(packed.manifestPath), true)
  assert.equal(packed.manifest.file, 'windows-build-x64.tar.gz')
  assert.equal(packed.manifest.flavor, 'windows')
  assert.equal(packed.manifest.entries, packed.paths.length)
  assert.equal(packed.manifest.sourceSha, expectedSha)
  assert.equal(packed.manifest.sha256, sha256File(packed.archivePath))
  assert.match(packed.manifest.sha256, /^[0-9a-f]{64}$/)

  // Inspect actual tar entries to confirm POSIX forward-slash paths
  const tarList = spawnSync('tar', ['-tzf', packed.archivePath], { encoding: 'utf8' })
  assert.equal(tarList.status, 0, tarList.stderr)
  const tarEntries = tarList.stdout.split(/\r?\n/).filter(Boolean)
  assert.ok(tarEntries.length > 0)
  for (const entry of tarEntries) {
    assert.equal(entry.includes('\\'), false, `tar entry must use POSIX slashes: ${entry}`)
  }
  assert.ok(tarEntries.some((e) => e.endsWith('vendor/deepseek-harness/vendor/im/core/lib/index.js')))
  assert.ok(tarEntries.some((e) => e.endsWith('vendor/deepseek-harness/vendor/im/adapter-lark/lib/index.js')))
  assert.ok(tarEntries.some((e) => e.endsWith('vendor/deepseek-harness/apps/cli/docs/user/index.md')))

  // Unpack into clean destination
  const unpacked = unpackBuildBundle({
    rootDir: dstRoot,
    outDir: bundleDir,
    name: 'windows-build-x64',
    flavor: 'windows',
    expectedSha,
  })
  assert.equal(unpacked.manifest.sha256, packed.manifest.sha256)
  assert.equal(
    readFileSync(join(dstRoot, 'vendor/deepseek-harness/vendor/im/core/lib/index.js'), 'utf8'),
    'export const pkg = "core"\n',
  )
  assert.equal(
    readFileSync(join(dstRoot, 'vendor/deepseek-harness/vendor/im/markdown/lib/index.js'), 'utf8'),
    'export const pkg = "markdown"\n',
  )
  assert.equal(
    readFileSync(join(dstRoot, 'vendor/deepseek-harness/apps/cli/docs/user/index.md'), 'utf8'),
    '# CLI User Docs\n',
  )
  assert.equal(
    readFileSync(join(dstRoot, 'src/renderer/whale-ui/host.cjs'), 'utf8'),
    'module.exports = { ok: true }\n',
  )
  assert.equal(
    readFileSync(join(dstRoot, 'vendor/chisacode-remote/.tmp/desktop-runtime/node_modules/pkg/index.js'), 'utf8'),
    'module.exports = 1\n',
  )
  assert.equal(
    existsSync(join(dstRoot, 'vendor/deepseek-harness/packages/client/ui-codex-sidebar/lib/index.js')),
    false,
    'excluded checked-in sidebar lib must not be extracted',
  )
})

test('unpackBuildBundle rejects tampered archive, mismatched sourceSha, mismatched flavor, and missing manifest before extraction', (t) => {
  const srcRoot = mkdtempSync(join(tmpdir(), 'wisle-bundle-tamper-src-'))
  const dstRoot = mkdtempSync(join(tmpdir(), 'wisle-bundle-tamper-dst-'))
  const bundleDir = mkdtempSync(join(tmpdir(), 'wisle-bundle-tamper-out-'))
  t.after(() => {
    rmSync(srcRoot, { recursive: true, force: true })
    rmSync(dstRoot, { recursive: true, force: true })
    rmSync(bundleDir, { recursive: true, force: true })
  })

  seedBuiltWorkspace(srcRoot)
  const packed = packBuildBundle({
    rootDir: srcRoot,
    flavor: 'linux',
    outDir: bundleDir,
    name: 'harness-build-linux',
    sourceSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  })

  // Wrong sourceSha
  assert.throws(
    () => unpackBuildBundle({
      rootDir: dstRoot,
      outDir: bundleDir,
      name: 'harness-build-linux',
      flavor: 'linux',
      expectedSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    }),
    /sourceSha mismatch/,
  )
  assert.equal(existsSync(join(dstRoot, 'src/renderer/whale-ui/host.cjs')), false)

  // Wrong flavor
  assert.throws(
    () => unpackBuildBundle({
      rootDir: dstRoot,
      outDir: bundleDir,
      name: 'harness-build-linux',
      flavor: 'windows',
      expectedSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    }),
    /flavor mismatch/,
  )

  // Missing manifest
  assert.throws(
    () => unpackBuildBundle({
      rootDir: dstRoot,
      outDir: bundleDir,
      name: 'nonexistent-bundle',
      expectedSha: '',
    }),
    /Missing build bundle manifest/,
  )

  // Tamper archive byte -> SHA-256 rejection before extraction
  const bytes = readFileSync(packed.archivePath)
  bytes[bytes.length - 1] ^= 0xff
  writeFileSync(packed.archivePath, bytes)
  assert.throws(
    () => unpackBuildBundle({
      rootDir: dstRoot,
      outDir: bundleDir,
      name: 'harness-build-linux',
      flavor: 'linux',
      expectedSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    }),
    /SHA-256 mismatch/,
  )
  assert.equal(existsSync(join(dstRoot, 'src/renderer/whale-ui/host.cjs')), false)
})

test('CLI pack and unpack subcommands succeed end-to-end and fail closed on invalid input', (t) => {
  const srcRoot = mkdtempSync(join(tmpdir(), 'wisle-bundle-cli-src-'))
  const dstRoot = mkdtempSync(join(tmpdir(), 'wisle-bundle-cli-dst-'))
  const bundleDir = mkdtempSync(join(tmpdir(), 'wisle-bundle-cli-out-'))
  t.after(() => {
    rmSync(srcRoot, { recursive: true, force: true })
    rmSync(dstRoot, { recursive: true, force: true })
    rmSync(bundleDir, { recursive: true, force: true })
  })

  seedBuiltWorkspace(srcRoot)
  const sha = '1111111111111111111111111111111111111111'
  const packRes = spawnSync(
    process.execPath,
    [SCRIPT_PATH, 'pack', '--flavor', 'linux', '--out-dir', bundleDir, '--name', 'harness-build-linux', '--root', srcRoot],
    { env: { ...process.env, GITHUB_SHA: sha }, encoding: 'utf8' },
  )
  assert.equal(packRes.status, 0, packRes.stderr)
  assert.match(packRes.stdout, /Packed harness-build-linux\.tar\.gz/)

  const unpackRes = spawnSync(
    process.execPath,
    [SCRIPT_PATH, 'unpack', '--flavor', 'linux', '--out-dir', bundleDir, '--name', 'harness-build-linux', '--root', dstRoot],
    { env: { ...process.env, GITHUB_SHA: sha }, encoding: 'utf8' },
  )
  assert.equal(unpackRes.status, 0, unpackRes.stderr)
  assert.match(unpackRes.stdout, /Verified and unpacked harness-build-linux\.tar\.gz/)
  assert.equal(existsSync(join(dstRoot, 'vendor/deepseek-harness/vendor/im/adapter-qq/lib/index.js')), true)
  assert.equal(existsSync(join(dstRoot, 'vendor/deepseek-harness/apps/cli/docs/upgrade-guide/README.md')), true)

  // CLI fails closed on unknown subcommand
  const badRes = spawnSync(process.execPath, [SCRIPT_PATH, 'unknown'], { encoding: 'utf8' })
  assert.notEqual(badRes.status, 0)
  assert.match(badRes.stderr, /Usage: node scripts\/ci-build-bundle\.mjs/)
})
