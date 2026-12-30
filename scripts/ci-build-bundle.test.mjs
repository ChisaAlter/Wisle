import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  collectBuildBundlePaths,
  computeBuildInputDigest,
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
  writeFixture(rootDir, 'src/renderer/launcher-ui/launcher-app.js', 'console.log("launcher")\n')
  writeFixture(rootDir, 'src/renderer/launcher-ui/launcher-app.css', 'body {}\n')
  writeFixture(rootDir, 'src/renderer/launcher-ui/build.json', '{"version":1}\n')
  writeFixture(rootDir, 'mobile/web/whale-ui/viewer.html', '<!doctype html>\n')
  writeFixture(rootDir, 'src/main/preview-guest-preload.bundle.js', '/* bundle */\n')
  // prepare:dshd-remote build outputs (server stack + mobile client bundle)
  for (const pkg of ['highlight', 'relay', 'protocol', 'client', 'server', 'cli']) {
    writeFixture(rootDir, `vendor/chisacode-remote/packages/${pkg}/dist/index.js`, `export const pkg = "${pkg}"\n`)
  }
  writeFixture(rootDir, 'mobile/web/chisacode/daemon-client.bundle.js', '/* remote */\n')
  writeFixture(rootDir, 'mobile/web/chisacode/daemon-client.bundle.js.map', '{"version":3}\n')
  // Tracked source files under mobile/web/chisacode must never be packed or overwritten
  writeFixture(rootDir, 'mobile/web/chisacode/session.js', 'export const trackedSource = true\n')
  writeFixture(rootDir, 'mobile/web/chisacode/session.test.js', '/* tracked test */\n')
  // Windows-specific build outputs
  writeFixture(rootDir, 'vendor/deepseek-harness/packages/computer-use/cua-windows/native/bin/win-x64/dsh-cua-windows.exe', 'mz\n')
  writeFixture(rootDir, 'vendor/chisacode-remote/.tmp/desktop-runtime/node_modules/pkg/index.js', 'module.exports = 1\n')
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
    'src/renderer/launcher-ui',
    'mobile/web/whale-ui',
    'mobile/web/chisacode/daemon-client.bundle.js',
    'mobile/web/chisacode/daemon-client.bundle.js.map',
    'src/main/preview-guest-preload.bundle.js',
    'vendor/chisacode-remote/packages/highlight/dist',
    'vendor/chisacode-remote/packages/relay/dist',
    'vendor/chisacode-remote/packages/protocol/dist',
    'vendor/chisacode-remote/packages/client/dist',
    'vendor/chisacode-remote/packages/server/dist',
    'vendor/chisacode-remote/packages/cli/dist',
  ]) {
    assert.ok(linuxPaths.includes(required), `linux bundle missing ${required}`)
    assert.ok(windowsPaths.includes(required), `windows bundle missing ${required}`)
  }

  assert.equal(
    linuxPaths.includes('mobile/web/chisacode'),
    false,
    'mobile/web/chisacode directory must not be packed wholesale',
  )
  assert.equal(
    linuxPaths.includes('mobile/web/chisacode/session.js'),
    false,
    'tracked mobile/web/chisacode/session.js must not be packed',
  )
  assert.equal(
    windowsPaths.includes('mobile/web/chisacode'),
    false,
    'mobile/web/chisacode directory must not be packed wholesale on windows too',
  )
  assert.equal(
    windowsPaths.includes('mobile/web/chisacode/session.js'),
    false,
    'tracked mobile/web/chisacode/session.js must not be packed on windows too',
  )

  rmSync(join(rootDir, 'mobile/web/chisacode/daemon-client.bundle.js.map'))
  const withoutMap = collectBuildBundlePaths(rootDir, 'linux')
  assert.equal(withoutMap.includes('mobile/web/chisacode/daemon-client.bundle.js'), true)
  assert.equal(withoutMap.includes('mobile/web/chisacode/daemon-client.bundle.js.map'), false)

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
    readFileSync(join(dstRoot, 'src/renderer/launcher-ui/launcher-app.js'), 'utf8'),
    'console.log("launcher")\n',
  )
  assert.equal(
    readFileSync(join(dstRoot, 'vendor/chisacode-remote/packages/server/dist/index.js'), 'utf8'),
    'export const pkg = "server"\n',
  )
  assert.equal(
    readFileSync(join(dstRoot, 'vendor/chisacode-remote/.tmp/desktop-runtime/node_modules/pkg/index.js'), 'utf8'),
    'module.exports = 1\n',
  )
  assert.equal(
    readFileSync(join(dstRoot, 'mobile/web/chisacode/daemon-client.bundle.js'), 'utf8'),
    '/* remote */\n',
  )
  assert.equal(
    readFileSync(join(dstRoot, 'mobile/web/chisacode/daemon-client.bundle.js.map'), 'utf8'),
    '{"version":3}\n',
  )
  assert.equal(
    existsSync(join(dstRoot, 'mobile/web/chisacode/session.js')),
    false,
    'tracked chisacode source file must not be extracted from bundle',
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

test('changing daemon dependency assembly invalidates the Windows build bundle input digest', (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), 'wisle-daemon-digest-'))
  t.after(() => rmSync(rootDir, { recursive: true, force: true }))
  const script = 'scripts/lib/dshd-remote-runtime.mjs'
  writeFixture(rootDir, script, 'export const copyNestedModules = true\n')
  const before = computeBuildInputDigest(rootDir, 'windows')
  writeFixture(rootDir, script, 'export const copyNestedModules = false\n')
  assert.notEqual(computeBuildInputDigest(rootDir, 'windows'), before)
})

test('computeBuildInputDigest is deterministic, flavor-sensitive, ignores excluded dirs, and reacts to build inputs', (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), 'wisle-bundle-digest-'))
  t.after(() => rmSync(rootDir, { recursive: true, force: true }))

  writeFixture(rootDir, '.nvmrc', '22\n')
  writeFixture(rootDir, '.npmrc', 'engine-strict=true\n')
  writeFixture(rootDir, '.github/actions/setup-whale/action.yml', 'name: setup-whale\n')
  writeFixture(rootDir, 'package-lock.json', '{"lockfileVersion":3}\n')
  writeFixture(rootDir, 'vendor/harness-upstream.json', '{"commit":"abc"}\n')
  writeFixture(rootDir, 'vendor/deepseek-harness/package.json', '{"name":"dsh"}\n')
  writeFixture(rootDir, 'vendor/deepseek-harness/tsconfig.base.json', '{}\n')
  writeFixture(rootDir, 'vendor/deepseek-harness/packages/core/src/index.ts', 'export const a = 1\n')
  writeFixture(rootDir, 'vendor/deepseek-harness/packages/client/ui-codex-sidebar/lib/index.js', 'export const s = 1\n')
  writeFixture(rootDir, 'src/shared/dsh-webui-tokens.css', ':root { --x: 1; }\n')
  writeFixture(rootDir, 'src/main/preview-guest-preload.js', '// preload\n')
  writeFixture(rootDir, 'src/whale-ui/src/index.ts', 'export const w = 1\n')
  writeFixture(rootDir, 'src/launcher-ui/src/App.tsx', 'export function App() { return null }\n')
  writeFixture(rootDir, 'src/native/helper.c', 'int main() { return 0; }\n')
  writeFixture(rootDir, 'vendor/chisacode-remote/packages/server/src/index.ts', 'export const r = 1\n')
  writeFixture(rootDir, 'scripts/prepare-launcher-ui.mjs', '// script\n')
  writeFixture(rootDir, 'scripts/whale-ui-dependencies.mjs', '// deps\n')
  writeFixture(rootDir, 'scripts/bundle-chisacode-mobile-client.mjs', '// bundle\n')

  const linux1 = computeBuildInputDigest(rootDir, 'linux')
  const linux2 = computeBuildInputDigest(rootDir, 'linux')
  const win1 = computeBuildInputDigest(rootDir, 'windows')

  assert.match(linux1, /^[0-9a-f]{64}$/)
  assert.equal(linux1, linux2, 'digest must be deterministic across repeated calls')
  assert.notEqual(linux1, win1, 'digest must differ between linux and windows flavors')

  // Excluded build outputs / caches / tests must NOT change the digest
  writeFixture(rootDir, 'vendor/deepseek-harness/apps/cli/docs/gen.md', '# Generated\n')
  writeFixture(rootDir, 'vendor/deepseek-harness/packages/core/lib/index.js', 'compiled\n')
  writeFixture(rootDir, 'vendor/deepseek-harness/packages/core/dist/index.js', 'dist\n')
  writeFixture(rootDir, 'vendor/deepseek-harness/.dsh-build/state.json', '{}')
  writeFixture(rootDir, 'mobile/web/chisacode/daemon-client.bundle.js', '/* generated */\n')
  writeFixture(rootDir, 'mobile/web/chisacode/daemon-client.bundle.js.map', '{"version":3}\n')
  writeFixture(rootDir, 'src/whale-ui/node_modules/pkg/index.js', 'ignored\n')
  writeFixture(rootDir, 'src/launcher-ui/__tests__/App.test.tsx', 'ignored\n')
  writeFixture(rootDir, 'src/launcher-ui/node_modules/vite/index.js', 'ignored\n')
  writeFixture(rootDir, 'vendor/chisacode-remote/.tmp/desktop-runtime/x.js', 'ignored\n')
  writeFixture(rootDir, 'vendor/chisacode-remote/packages/server/dist/index.js', 'ignored\n')
  writeFixture(rootDir, 'vendor/chisacode-remote/node_modules/ts/index.js', 'ignored\n')
  assert.equal(computeBuildInputDigest(rootDir, 'linux'), linux1)

  // Editing any included source or config file must change the digest
  writeFixture(rootDir, 'src/shared/dsh-webui-tokens.css', ':root { --x: 2; }\n')
  const linuxAfterTokens = computeBuildInputDigest(rootDir, 'linux')
  assert.notEqual(linuxAfterTokens, linux1, 'digest must change when dsh-webui-tokens.css changes')

  writeFixture(rootDir, '.nvmrc', '24\n')
  const linuxAfterNvmrc = computeBuildInputDigest(rootDir, 'linux')
  assert.notEqual(linuxAfterNvmrc, linuxAfterTokens, 'digest must change when .nvmrc changes')

  writeFixture(rootDir, 'vendor/deepseek-harness/packages/client/ui-codex-sidebar/lib/index.js', 'export const s = 2\n')
  const linuxAfterSidebar = computeBuildInputDigest(rootDir, 'linux')
  assert.notEqual(linuxAfterSidebar, linuxAfterNvmrc, 'digest must change when ui-codex-sidebar/lib/index.js changes')

  writeFixture(rootDir, 'src/launcher-ui/src/App.tsx', 'export function App() { return "v2" }\n')
  const linuxAfterLauncher = computeBuildInputDigest(rootDir, 'linux')
  assert.notEqual(linuxAfterLauncher, linuxAfterSidebar)

  // CLI input-digest prints the exact raw 64-char hex digest
  const cliRes = spawnSync(
    process.execPath,
    [SCRIPT_PATH, 'input-digest', '--flavor', 'linux', '--root', rootDir],
    { encoding: 'utf8' },
  )
  assert.equal(cliRes.status, 0, cliRes.stderr)
  assert.equal(cliRes.stdout.trim(), linuxAfterLauncher)
})

test('pack/unpack --input-digest allows different sourceSha on match and rejects mismatch, missing, or tampered archive', (t) => {
  const srcRoot = mkdtempSync(join(tmpdir(), 'wisle-bundle-idigest-src-'))
  const dstRoot = mkdtempSync(join(tmpdir(), 'wisle-bundle-idigest-dst-'))
  const bundleDir = mkdtempSync(join(tmpdir(), 'wisle-bundle-idigest-out-'))
  t.after(() => {
    rmSync(srcRoot, { recursive: true, force: true })
    rmSync(dstRoot, { recursive: true, force: true })
    rmSync(bundleDir, { recursive: true, force: true })
  })

  seedBuiltWorkspace(srcRoot)
  writeFixture(srcRoot, 'src/launcher-ui/src/App.tsx', 'export const v = 1\n')
  const digest = computeBuildInputDigest(srcRoot, 'windows')
  const buildSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  const newerSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

  const packRes = spawnSync(
    process.execPath,
    [
      SCRIPT_PATH,
      'pack',
      '--flavor',
      'windows',
      '--out-dir',
      bundleDir,
      '--name',
      'windows-build-x64',
      '--root',
      srcRoot,
      '--source-sha',
      buildSha,
      '--input-digest',
      digest,
    ],
    { encoding: 'utf8' },
  )
  assert.equal(packRes.status, 0, packRes.stderr)

  const manifest = JSON.parse(readFileSync(join(bundleDir, 'windows-build-x64.sha256.json'), 'utf8'))
  assert.equal(manifest.inputDigest, digest)
  assert.equal(manifest.sourceSha, buildSha)

  // Matching --input-digest succeeds even when GITHUB_SHA differs from manifest.sourceSha
  const unpackRes = spawnSync(
    process.execPath,
    [
      SCRIPT_PATH,
      'unpack',
      '--flavor',
      'windows',
      '--out-dir',
      bundleDir,
      '--name',
      'windows-build-x64',
      '--root',
      dstRoot,
      '--input-digest',
      digest,
    ],
    { env: { ...process.env, GITHUB_SHA: newerSha }, encoding: 'utf8' },
  )
  assert.equal(unpackRes.status, 0, unpackRes.stderr)
  assert.equal(existsSync(join(dstRoot, 'src/renderer/launcher-ui/launcher-app.js')), true)

  // Mismatched --input-digest is rejected before extraction
  const badDst = mkdtempSync(join(tmpdir(), 'wisle-bundle-idigest-bad-'))
  t.after(() => rmSync(badDst, { recursive: true, force: true }))
  assert.throws(
    () => unpackBuildBundle({
      rootDir: badDst,
      outDir: bundleDir,
      name: 'windows-build-x64',
      flavor: 'windows',
      expectedSha: buildSha,
      expectedInputDigest: '0'.repeat(64),
    }),
    /inputDigest mismatch/,
  )
  assert.equal(existsSync(join(badDst, 'src/renderer/launcher-ui/launcher-app.js')), false)

  // Malformed expectedInputDigest is rejected fail-closed
  assert.throws(
    () => unpackBuildBundle({
      rootDir: badDst,
      outDir: bundleDir,
      name: 'windows-build-x64',
      flavor: 'windows',
      expectedInputDigest: 'not-a-sha256',
    }),
    /Invalid expected inputDigest/,
  )

  // Omitting --input-digest keeps strict sourceSha checking
  assert.throws(
    () => unpackBuildBundle({
      rootDir: badDst,
      outDir: bundleDir,
      name: 'windows-build-x64',
      flavor: 'windows',
      expectedSha: newerSha,
    }),
    /sourceSha mismatch/,
  )

  // Legacy manifest without inputDigest fails closed when expectedInputDigest is supplied
  const legacyBundleDir = mkdtempSync(join(tmpdir(), 'wisle-bundle-legacy-'))
  t.after(() => rmSync(legacyBundleDir, { recursive: true, force: true }))
  const legacyPacked = packBuildBundle({
    rootDir: srcRoot,
    flavor: 'windows',
    outDir: legacyBundleDir,
    name: 'legacy-win',
    sourceSha: buildSha,
  })
  assert.equal(legacyPacked.manifest.inputDigest, undefined)
  assert.throws(
    () => unpackBuildBundle({
      rootDir: badDst,
      outDir: legacyBundleDir,
      name: 'legacy-win',
      flavor: 'windows',
      expectedInputDigest: digest,
    }),
    /inputDigest mismatch/,
  )

  // Tampered archive is rejected even when inputDigest matches
  const archiveBytes = readFileSync(join(bundleDir, 'windows-build-x64.tar.gz'))
  archiveBytes[archiveBytes.length - 1] ^= 0xff
  writeFileSync(join(bundleDir, 'windows-build-x64.tar.gz'), archiveBytes)
  assert.throws(
    () => unpackBuildBundle({
      rootDir: badDst,
      outDir: bundleDir,
      name: 'windows-build-x64',
      flavor: 'windows',
      expectedInputDigest: digest,
    }),
    /SHA-256 mismatch/,
  )
})
