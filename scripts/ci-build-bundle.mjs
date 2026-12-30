#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/** @typedef {'linux' | 'windows'} BundleFlavor */
/**
 * @typedef {{
 *   schemaVersion: number,
 *   file: string,
 *   sha256: string,
 *   entries: number,
 *   flavor: BundleFlavor,
 *   sourceSha: string,
 *   inputDigest?: string,
 *   os: string,
 *   arch: string,
 * }} BuildBundleManifest
 */

const VALID_FLAVORS = new Set(['linux', 'windows'])
const SAFE_BASENAME_RE = /^[A-Za-z0-9._-]+$/
const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const TSCONFIG_JSON_RE = /^tsconfig.*\.json$/
const EXCLUDED_HARNESS_LIBS = new Set([
  'vendor/deepseek-harness/packages/client/ui-codex-sidebar/lib',
])

const COMMON_EXACT_PATHS = [
  'vendor/deepseek-harness/.dsh-build',
  'vendor/deepseek-harness/apps/cli/docs',
  'vendor/deepseek-harness/apps/web/dist',
  'vendor/deepseek-harness/packages/client/ui-chat/src/whale-ui-guide.generated.ts',
  'src/renderer/whale-ui',
  'src/renderer/launcher-ui',
  'mobile/web/whale-ui',
  'mobile/web/chisacode/daemon-client.bundle.js',
  'mobile/web/chisacode/daemon-client.bundle.js.map',
  'src/main/preview-guest-preload.bundle.js',
]

const WINDOWS_EXTRA_EXACT_PATHS = [
  'vendor/chisacode-remote/.tmp/desktop-runtime',
]

const INPUT_DIGEST_EXACT_FILES = [
  '.nvmrc',
  '.npmrc',
  '.github/actions/setup-whale/action.yml',
  'package-lock.json',
  'vendor/harness-upstream.json',
  'vendor/deepseek-harness/package.json',
  'vendor/deepseek-harness/pnpm-lock.yaml',
  'vendor/deepseek-harness/pnpm-workspace.yaml',
  'vendor/deepseek-harness/tsdown.config.ts',
  'src/shared/dsh-webui-tokens.css',
  'src/main/preview-guest-preload.js',
  'scripts/setup-harness.js',
  'scripts/prepare-whale-ui.mjs',
  'scripts/whale-ui-dependencies.mjs',
  'scripts/prepare-launcher-ui.mjs',
  'scripts/prepare-preview-guest-preload.cjs',
  'scripts/prepare-dshd-remote.mjs',
  'scripts/lib/dshd-remote-runtime.mjs',
  'scripts/bundle-chisacode-mobile-client.mjs',
  'scripts/ci-build-bundle.mjs',
]

const INPUT_DIGEST_EXCLUDED_PATHS = new Set([
  'vendor/deepseek-harness/apps/cli/docs',
  'mobile/web/chisacode/daemon-client.bundle.js',
  'mobile/web/chisacode/daemon-client.bundle.js.map',
])

const HARNESS_INPUT_EXCLUDES = new Set(['lib', 'dist', '.dsh-build', 'node_modules', '.git'])
const WHALE_UI_INPUT_EXCLUDES = new Set(['node_modules', '.git'])
const LAUNCHER_UI_INPUT_EXCLUDES = new Set(['node_modules', '__tests__', '.git'])
const REMOTE_INPUT_EXCLUDES = new Set(['node_modules', '.tmp', 'dist', '.git'])
const NATIVE_INPUT_EXCLUDES = new Set(['.git'])

/** @type {readonly { dir: string, excludes: ReadonlySet<string> }[]} */
const INPUT_DIGEST_DIRS = [
  { dir: 'vendor/deepseek-harness/packages', excludes: HARNESS_INPUT_EXCLUDES },
  { dir: 'vendor/deepseek-harness/packages/client/ui-codex-sidebar/lib', excludes: WHALE_UI_INPUT_EXCLUDES },
  { dir: 'vendor/deepseek-harness/vendor', excludes: HARNESS_INPUT_EXCLUDES },
  { dir: 'vendor/deepseek-harness/apps', excludes: HARNESS_INPUT_EXCLUDES },
  { dir: 'vendor/deepseek-harness/native/system', excludes: HARNESS_INPUT_EXCLUDES },
  { dir: 'vendor/deepseek-harness/scripts', excludes: HARNESS_INPUT_EXCLUDES },
  { dir: 'src/whale-ui', excludes: WHALE_UI_INPUT_EXCLUDES },
  { dir: 'src/launcher-ui', excludes: LAUNCHER_UI_INPUT_EXCLUDES },
  { dir: 'src/native', excludes: NATIVE_INPUT_EXCLUDES },
  { dir: 'vendor/chisacode-remote', excludes: REMOTE_INPUT_EXCLUDES },
]

/**
 * Convert any OS path string to clean POSIX forward-slash form.
 * @param {string} rawPath
 * @returns {string}
 */
export function toPosixPath(rawPath) {
  return String(rawPath || '').replace(/\\/g, '/').replace(/^\.\//, '')
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareCodeUnit(a, b) {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

/**
 * Validate flavor string.
 * @param {string | undefined} flavor
 * @returns {BundleFlavor}
 */
function assertFlavor(flavor) {
  if (!flavor || !VALID_FLAVORS.has(flavor)) {
    throw new Error(`Invalid --flavor ${JSON.stringify(flavor)}; expected "linux" or "windows"`)
  }
  return /** @type {BundleFlavor} */ (flavor)
}

/**
 * Validate bundle basename (no path separators or traversal).
 * @param {string | undefined} name
 * @returns {string}
 */
function assertBundleName(name) {
  const raw = String(name || '').trim()
  const normalized = raw.endsWith('.tar.gz') ? raw.slice(0, -'.tar.gz'.length) : raw
  if (!normalized || normalized === '.' || normalized === '..' || !SAFE_BASENAME_RE.test(normalized)) {
    throw new Error(`Invalid bundle --name ${JSON.stringify(name)}`)
  }
  return normalized
}

/**
 * Compute SHA-256 hex digest of a file using bounded synchronous chunk reads.
 * @param {string} filePath
 * @returns {string}
 */
export function sha256File(filePath) {
  const hash = createHash('sha256')
  const fd = openSync(filePath, 'r')
  const buf = Buffer.allocUnsafe(1024 * 1024)
  try {
    for (;;) {
      const bytesRead = readSync(fd, buf, 0, buf.length, null)
      if (bytesRead <= 0) break
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead))
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

/**
 * Walk `baseRel` down `depth` non-dot/non-node_modules directory levels and add matching `leafNames`.
 * @param {string} rootDir
 * @param {string} baseRel
 * @param {number} depth
 * @param {readonly string[]} leafNames
 * @param {Set<string>} outSet
 * @param {ReadonlySet<string>} [exclude]
 */
function collectGlob(rootDir, baseRel, depth, leafNames, outSet, exclude = new Set()) {
  const absBase = join(rootDir, baseRel)
  if (!existsSync(absBase)) return

  /**
   * @param {string} relDir
   * @param {number} rem
   */
  const walk = (relDir, rem) => {
    const absDir = join(rootDir, relDir)
    const entries = readdirSync(absDir, { withFileTypes: true })
      .sort((a, b) => compareCodeUnit(a.name, b.name))
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name.startsWith('.')) continue
      const nextRel = `${relDir}/${entry.name}`
      if (rem === 1) {
        for (const leaf of leafNames) {
          const candidate = toPosixPath(`${nextRel}/${leaf}`)
          if (!exclude.has(candidate) && existsSync(join(rootDir, candidate))) {
            outSet.add(candidate)
          }
        }
      } else {
        walk(nextRel, rem - 1)
      }
    }
  }

  walk(toPosixPath(baseRel), depth)
}

/**
 * Collect all built Harness, Whale UI, and platform-specific output paths relative to `rootDir`.
 * Always returns sorted, deduplicated POSIX forward-slash paths.
 * @param {string} rootDir
 * @param {BundleFlavor} flavor
 * @returns {string[]}
 */
export function collectBuildBundlePaths(rootDir, flavor) {
  const resolvedFlavor = assertFlavor(flavor)
  const resolvedRoot = resolve(rootDir)
  /** @type {Set<string>} */
  const collected = new Set()

  /** @param {string} relPath */
  const addIfExists = (relPath) => {
    const posixRel = toPosixPath(relPath)
    if (existsSync(join(resolvedRoot, posixRel))) {
      collected.add(posixRel)
    }
  }

  for (const relPath of COMMON_EXACT_PATHS) addIfExists(relPath)

  collectGlob(resolvedRoot, 'vendor/deepseek-harness/apps', 1, ['lib'], collected)
  collectGlob(resolvedRoot, 'vendor/deepseek-harness/packages', 2, ['lib'], collected, EXCLUDED_HARNESS_LIBS)
  collectGlob(resolvedRoot, 'vendor/deepseek-harness/vendor', 1, ['lib'], collected)
  collectGlob(resolvedRoot, 'vendor/deepseek-harness/vendor/im', 1, ['lib'], collected)
  collectGlob(resolvedRoot, 'vendor/deepseek-harness/native/system/packages', 1, ['bin', 'lib'], collected)
  collectGlob(resolvedRoot, 'vendor/chisacode-remote/packages', 1, ['dist'], collected)

  if (resolvedFlavor === 'windows') {
    collectGlob(resolvedRoot, 'vendor/deepseek-harness/packages/computer-use', 1, ['native/bin'], collected)
    for (const relPath of WINDOWS_EXTRA_EXACT_PATHS) addIfExists(relPath)
  }

  return [...collected].sort(compareCodeUnit)
}

/**
 * Format a path argument for `tar` using POSIX forward slashes and avoiding Windows drive-letter
 * ambiguity (`C:` being parsed as a remote host by GNU tar) whenever `targetPath` shares the drive
 * of `cwdDir`.
 * @param {string} cwdDir
 * @param {string} targetPath
 * @returns {string}
 */
function formatTarArgPath(cwdDir, targetPath) {
  const rel = toPosixPath(relative(cwdDir, targetPath))
  if (rel && !/^[A-Za-z]:/.test(rel)) return rel
  return toPosixPath(resolve(targetPath))
}

/**
 * Run `tar` synchronously and fail closed on error or non-zero exit.
 * @param {string[]} args
 * @param {{ cwd: string, captureStdout?: boolean }} options
 * @returns {string}
 */
function runTar(args, { cwd, captureStdout = false }) {
  const res = spawnSync('tar', args, {
    cwd,
    encoding: 'utf8',
    stdio: captureStdout ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    maxBuffer: 64 * 1024 * 1024,
  })
  if (res.error) {
    throw new Error(`Failed to execute tar (${args.join(' ')}): ${res.error.message}`)
  }
  if (res.status !== 0) {
    const detail = captureStdout ? String(res.stderr || res.stdout || '').trim() : ''
    throw new Error(`tar exited with code ${res.status} (${args.join(' ')})${detail ? `: ${detail}` : ''}`)
  }
  return captureStdout ? String(res.stdout || '') : ''
}

/**
 * Reject archives containing absolute paths, drive letters, backslashes, or `..` traversal segments.
 * @param {string} tarArchiveArg
 * @param {string} cwd
 */
function assertSafeTarEntries(tarArchiveArg, cwd) {
  const listing = runTar(['-tzf', tarArchiveArg], { cwd, captureStdout: true })
  const entries = listing.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  if (entries.length === 0) {
    throw new Error(`Build bundle archive contains zero entries: ${tarArchiveArg}`)
  }
  for (const entry of entries) {
    if (entry.includes('\\') || entry.startsWith('/') || /^[A-Za-z]:/.test(entry)) {
      throw new Error(`Unsafe tar archive entry path: ${entry}`)
    }
    const segments = entry.split('/')
    if (segments.includes('..')) {
      throw new Error(`Path traversal detected in tar archive entry: ${entry}`)
    }
  }
}

/**
 * Recursively collect regular file paths under `baseRel` relative to `rootDir`,
 * skipping excluded directory names. Missing directories are ignored cleanly.
 * @param {string} rootDir
 * @param {string} baseRel
 * @param {ReadonlySet<string>} excludeDirs
 * @param {Set<string>} outSet
 */
function collectInputFiles(rootDir, baseRel, excludeDirs, outSet) {
  const absBase = join(rootDir, baseRel)
  if (!existsSync(absBase)) return

  /** @param {string} relDir */
  const walk = (relDir) => {
    const entries = readdirSync(join(rootDir, relDir), { withFileTypes: true })
      .sort((a, b) => compareCodeUnit(a.name, b.name))
    for (const entry of entries) {
      if (excludeDirs.has(entry.name)) continue
      const nextRel = toPosixPath(`${relDir}/${entry.name}`)
      if (INPUT_DIGEST_EXCLUDED_PATHS.has(nextRel)) continue
      if (entry.isDirectory()) {
        walk(nextRel)
      } else if (entry.isFile()) {
        outSet.add(nextRel)
      }
    }
  }

  walk(toPosixPath(baseRel))
}

/**
 * Compute a deterministic SHA-256 hex digest over build-affecting inputs and
 * bundle flavor so cached bundles from earlier commits with identical build
 * inputs can be safely validated and reused.
 * @param {string} rootDir
 * @param {BundleFlavor} flavor
 * @returns {string}
 */
export function computeBuildInputDigest(rootDir, flavor) {
  const resolvedFlavor = assertFlavor(flavor)
  const resolvedRoot = resolve(rootDir)
  /** @type {Set<string>} */
  const files = new Set()

  for (const relPath of INPUT_DIGEST_EXACT_FILES) {
    const posixRel = toPosixPath(relPath)
    if (existsSync(join(resolvedRoot, posixRel))) {
      files.add(posixRel)
    }
  }

  const harnessRoot = join(resolvedRoot, 'vendor/deepseek-harness')
  if (existsSync(harnessRoot)) {
    const entries = readdirSync(harnessRoot, { withFileTypes: true })
      .sort((a, b) => compareCodeUnit(a.name, b.name))
    for (const entry of entries) {
      if (entry.isFile() && TSCONFIG_JSON_RE.test(entry.name)) {
        files.add(toPosixPath(`vendor/deepseek-harness/${entry.name}`))
      }
    }
  }

  for (const { dir, excludes } of INPUT_DIGEST_DIRS) {
    collectInputFiles(resolvedRoot, dir, excludes, files)
  }

  const sortedFiles = [...files].sort(compareCodeUnit)
  const hash = createHash('sha256')
  hash.update(`flavor:${resolvedFlavor}\0`)
  for (const relPath of sortedFiles) {
    const content = readFileSync(join(resolvedRoot, relPath))
    hash.update(`file:${relPath}\0${content.length}\0`)
    hash.update(content)
    hash.update('\0')
  }
  return hash.digest('hex')
}

/**
 * Validate an optional SHA-256 hex digest string.
 * @param {unknown} raw
 * @param {string} label
 * @returns {string}
 */
function assertOptionalSha256(raw, label) {
  if (raw === undefined || raw === null || raw === '') return ''
  if (typeof raw !== 'string' || !SHA256_HEX_RE.test(raw)) {
    throw new Error(`Invalid ${label}: ${JSON.stringify(raw)}`)
  }
  return raw
}

/**
 * Pack built outputs into `<outDir>/<name>.tar.gz` and write `<outDir>/<name>.sha256.json`.
 * Fails closed if zero build outputs are collected.
 * @param {{
 *   rootDir?: string,
 *   flavor: BundleFlavor,
 *   outDir?: string,
 *   name: string,
 *   sourceSha?: string,
 *   inputDigest?: string,
 *   os?: string,
 *   arch?: string,
 * }} options
 * @returns {{ archivePath: string, manifestPath: string, manifest: BuildBundleManifest, paths: string[] }}
 */
export function packBuildBundle({
  rootDir = process.cwd(),
  flavor,
  outDir = 'work/build-bundle',
  name,
  sourceSha = process.env.GITHUB_SHA || '',
  inputDigest = '',
  os = process.env.RUNNER_OS || process.platform,
  arch = process.env.RUNNER_ARCH || process.arch,
}) {
  const resolvedFlavor = assertFlavor(flavor)
  const bundleName = assertBundleName(name)
  const normalizedInputDigest = assertOptionalSha256(inputDigest, 'build bundle inputDigest')
  const resolvedRoot = resolve(rootDir)
  const resolvedOutDir = resolve(resolvedRoot, outDir)
  const paths = collectBuildBundlePaths(resolvedRoot, resolvedFlavor)

  if (paths.length === 0) {
    throw new Error(`No ${resolvedFlavor} build outputs found to archive under ${resolvedRoot}`)
  }

  mkdirSync(resolvedOutDir, { recursive: true })
  const archiveFile = `${bundleName}.tar.gz`
  const archivePath = join(resolvedOutDir, archiveFile)
  const manifestPath = join(resolvedOutDir, `${bundleName}.sha256.json`)
  const listPath = join(resolvedOutDir, `.${bundleName}.files.txt`)

  writeFileSync(listPath, `${paths.join('\n')}\n`, 'utf8')
  try {
    const tarArchiveArg = formatTarArgPath(resolvedRoot, archivePath)
    const tarListArg = formatTarArgPath(resolvedRoot, listPath)
    runTar(['-czf', tarArchiveArg, '-T', tarListArg], { cwd: resolvedRoot })
  } finally {
    rmSync(listPath, { force: true })
  }

  const sha256 = sha256File(archivePath)
  /** @type {BuildBundleManifest} */
  const manifest = {
    schemaVersion: 1,
    file: archiveFile,
    sha256,
    entries: paths.length,
    flavor: resolvedFlavor,
    sourceSha: String(sourceSha || ''),
    ...(normalizedInputDigest ? { inputDigest: normalizedInputDigest } : {}),
    os: String(os || ''),
    arch: String(arch || ''),
  }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  return { archivePath, manifestPath, manifest, paths }
}

/**
 * Validate manifest `file` field against path traversal and expected bundle name.
 * @param {unknown} rawFile
 * @param {string | undefined} expectedName
 * @returns {string}
 */
function validateManifestFile(rawFile, expectedName) {
  const file = typeof rawFile === 'string' ? rawFile : ''
  const unsafe = !file || file.includes('/') || file.includes('\\') || file.includes('..') || !file.endsWith('.tar.gz')
  if (unsafe) {
    throw new Error(`Invalid build bundle manifest file field: ${JSON.stringify(rawFile)}`)
  }
  if (expectedName && file !== `${expectedName}.tar.gz`) {
    throw new Error(`Build bundle manifest file mismatch: expected ${expectedName}.tar.gz, got ${file}`)
  }
  return file
}

/**
 * Validate manifest digest, entry count, flavor, optional inputDigest, and sourceSha.
 * When `expectedInputDigest` is supplied, it becomes the freshness gate and `sourceSha`
 * is allowed to differ so cached bundles from earlier commits remain reusable.
 * @param {Record<string, unknown>} m
 * @param {{ expectedFlavor?: BundleFlavor, expectedSha?: string, expectedInputDigest?: string }} checks
 * @returns {{ sha256: string, entries: number, flavor: BundleFlavor, sourceSha: string, inputDigest: string }}
 */
function validateManifestIntegrity(m, { expectedFlavor, expectedSha, expectedInputDigest }) {
  const sha256 = typeof m.sha256 === 'string' ? m.sha256 : ''
  if (!SHA256_HEX_RE.test(sha256)) {
    throw new Error(`Invalid build bundle manifest sha256: ${JSON.stringify(m.sha256)}`)
  }
  const entries = typeof m.entries === 'number' ? m.entries : 0
  if (!Number.isInteger(entries) || entries <= 0) {
    throw new Error(`Invalid build bundle manifest entries count: ${JSON.stringify(m.entries)}`)
  }
  const flavor = assertFlavor(typeof m.flavor === 'string' ? m.flavor : undefined)
  if (expectedFlavor && flavor !== expectedFlavor) {
    throw new Error(`Build bundle flavor mismatch: expected ${expectedFlavor}, got ${flavor}`)
  }
  const inputDigest = assertOptionalSha256(m.inputDigest, 'build bundle manifest inputDigest')
  const sourceSha = typeof m.sourceSha === 'string' ? m.sourceSha : ''
  if (expectedInputDigest) {
    if (!inputDigest || inputDigest !== expectedInputDigest) {
      throw new Error(
        `Build bundle inputDigest mismatch: expected ${expectedInputDigest}, got ${inputDigest || '(empty)'}`,
      )
    }
  } else if (expectedSha && sourceSha !== expectedSha) {
    throw new Error(`Build bundle sourceSha mismatch: expected ${expectedSha}, got ${sourceSha || '(empty)'}`)
  }
  return { sha256, entries, flavor, sourceSha, inputDigest }
}

/**
 * Validate manifest structure, expected flavor/inputDigest/sourceSha, and archive SHA-256.
 * @param {unknown} raw
 * @param {{ expectedName?: string, expectedFlavor?: BundleFlavor, expectedSha?: string, expectedInputDigest?: string }} checks
 * @returns {BuildBundleManifest}
 */
function validateManifest(raw, { expectedName, expectedFlavor, expectedSha, expectedInputDigest }) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid build bundle manifest: expected JSON object')
  }
  const m = /** @type {Record<string, unknown>} */ (raw)
  const file = validateManifestFile(m.file, expectedName)
  const { sha256, entries, flavor, sourceSha, inputDigest } = validateManifestIntegrity(m, {
    expectedFlavor,
    expectedSha,
    expectedInputDigest,
  })
  return {
    schemaVersion: Number(m.schemaVersion || 1),
    file,
    sha256,
    entries,
    flavor,
    sourceSha,
    ...(inputDigest ? { inputDigest } : {}),
    os: typeof m.os === 'string' ? m.os : '',
    arch: typeof m.arch === 'string' ? m.arch : '',
  }
}

/**
 * Strictly verify `<outDir>/<name>.sha256.json` + archive SHA-256 + tar path safety, then extract
 * cleanly into `rootDir`.
 * @param {{
 *   rootDir?: string,
 *   outDir?: string,
 *   name: string,
 *   flavor?: BundleFlavor,
 *   expectedSha?: string,
 *   expectedInputDigest?: string,
 * }} options
 * @returns {{ archivePath: string, manifestPath: string, manifest: BuildBundleManifest }}
 */
export function unpackBuildBundle({
  rootDir = process.cwd(),
  outDir = 'work/build-bundle',
  name,
  flavor,
  expectedSha = process.env.GITHUB_SHA || '',
  expectedInputDigest = '',
}) {
  const bundleName = assertBundleName(name)
  const expectedFlavor = flavor ? assertFlavor(flavor) : undefined
  const normalizedExpectedInputDigest = assertOptionalSha256(expectedInputDigest, 'expected inputDigest')
  const resolvedRoot = resolve(rootDir)
  const resolvedOutDir = resolve(resolvedRoot, outDir)
  const manifestPath = join(resolvedOutDir, `${bundleName}.sha256.json`)

  if (!existsSync(manifestPath)) {
    throw new Error(`Missing build bundle manifest: ${manifestPath}`)
  }
  const manifest = validateManifest(JSON.parse(readFileSync(manifestPath, 'utf8')), {
    expectedName: bundleName,
    expectedFlavor,
    expectedSha: String(expectedSha || ''),
    expectedInputDigest: normalizedExpectedInputDigest,
  })

  const archivePath = join(resolvedOutDir, manifest.file)
  if (!existsSync(archivePath)) {
    throw new Error(`Missing build bundle archive: ${archivePath}`)
  }

  const actualSha256 = sha256File(archivePath)
  if (actualSha256 !== manifest.sha256) {
    throw new Error(`Build bundle SHA-256 mismatch for ${manifest.file}: expected ${manifest.sha256}, got ${actualSha256}`)
  }

  const tarArchiveArg = formatTarArgPath(resolvedRoot, archivePath)
  assertSafeTarEntries(tarArchiveArg, resolvedRoot)
  mkdirSync(resolvedRoot, { recursive: true })
  runTar(['-xzf', tarArchiveArg], { cwd: resolvedRoot })

  return { archivePath, manifestPath, manifest }
}

/**
 * Parse CLI flags (`--flag value` or `--flag=value`).
 * @param {string[]} argv
 * @returns {Record<string, string>}
 */
function parseFlags(argv) {
  /** @type {Record<string, string>} */
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) continue
    const eqIdx = arg.indexOf('=')
    if (eqIdx >= 0) {
      flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1)
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      flags[arg.slice(2)] = argv[i + 1]
      i += 1
    } else {
      flags[arg.slice(2)] = 'true'
    }
  }
  return flags
}

/**
 * Run the CLI entrypoint.
 * @param {string[]} argv
 */
function runCli(argv) {
  const [command, ...rest] = argv
  const flags = parseFlags(rest)
  const outDir = flags['out-dir'] || flags.dir || 'work/build-bundle'
  const rootDir = flags.root || process.cwd()

  if (command === 'input-digest') {
    const flavor = assertFlavor(flags.flavor)
    const digest = computeBuildInputDigest(rootDir, flavor)
    console.log(digest)
    return
  }

  if (command === 'pack') {
    const flavor = assertFlavor(flags.flavor)
    const name = assertBundleName(flags.name)
    const res = packBuildBundle({
      rootDir,
      flavor,
      outDir,
      name,
      sourceSha: flags['source-sha'] ?? process.env.GITHUB_SHA ?? '',
      inputDigest: flags['input-digest'] ?? '',
    })
    console.log(
      `Packed ${res.manifest.file} (${res.manifest.flavor}, ${res.manifest.entries} entries, sha256=${res.manifest.sha256.slice(0, 12)}...)`,
    )
    return
  }

  if (command === 'unpack') {
    const name = assertBundleName(flags.name)
    const flavor = flags.flavor ? assertFlavor(flags.flavor) : undefined
    const res = unpackBuildBundle({
      rootDir,
      outDir,
      name,
      flavor,
      expectedSha: flags['expected-sha'] ?? process.env.GITHUB_SHA ?? '',
      expectedInputDigest: flags['input-digest'] ?? '',
    })
    console.log(
      `Verified and unpacked ${res.manifest.file} (${res.manifest.flavor}, ${res.manifest.entries} entries, sha256=${res.manifest.sha256.slice(0, 12)}...)`,
    )
    return
  }

  throw new Error(
    'Usage: node scripts/ci-build-bundle.mjs <pack|unpack|input-digest> --flavor <linux|windows> [--name <basename>] [--input-digest <hex>] [--out-dir <dir>] [--root <dir>]',
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    runCli(process.argv.slice(2))
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exitCode = 1
  }
}
