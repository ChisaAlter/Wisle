import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { compareStrings, normalizeRepoPath } from './change-set.mjs'

/** @typedef {import('./test-inventory.mjs').TestDescriptor} TestDescriptor */
/** @typedef {import('./test-inventory.mjs').RuntimeClass} RuntimeClass */
/**
 * @typedef {{
 *   id: string,
 *   index: number,
 *   total: number,
 *   runtimeClass: RuntimeClass,
 *   requiresBuild: boolean,
 *   count: number,
 *   estimatedDurationMs: number,
 *   files: string[],
 *   testIds: string[],
 * }} ShardPlan
 */
/**
 * @typedef {{
 *   id: string,
 *   index: number,
 *   total: number,
 *   runtimeClass: RuntimeClass,
 *   requiresBuild: boolean,
 *   count: number,
 *   estimatedDurationMs: number,
 * }} ShardMatrixEntry
 */
/**
 * @typedef {{ passed: number, failed: number, skipped: number }} FileAssertionStats
 */
/**
 * @typedef {{
 *   shardId: string,
 *   runtimeClass: RuntimeClass,
 *   plannedTestIds: string[],
 *   discoveredTestIds: string[],
 *   executedTestIds: string[],
 *   skippedTests: { id: string, file?: string, reason: string }[],
 *   fileStats?: Record<string, FileAssertionStats>,
 *   passedCount: number,
 *   failedCount: number,
 *   skippedCount: number,
 *   batches?: number,
 *   exitCode: number,
 *   durationMs: number,
 * }} ShardExecutionReport
 */

const DEFAULT_TARGET_SHARD_DURATION_MS = 180_000
const DEFAULT_MAX_SHARDS = 4
const DEFAULT_MAX_BATCH_CHARS = 12_000
const DEFAULT_MAX_BATCH_FILES = 150

/**
 * Validate shard mathematical invariants (I-09):
 * 1. `∪ shards == planned` (exact equivalence, no missing or extra test IDs)
 * 2. pairwise disjoint (`shard[i] ∩ shard[j] == ∅`)
 * 3. every shard is non-empty when `planned.length > 0`
 * @param {readonly TestDescriptor[]} plannedTests
 * @param {readonly ShardPlan[]} shards
 */
export function assertShardInvariants(plannedTests, shards) {
  const expectedIds = new Set(plannedTests.map((t) => t.id))
  if (expectedIds.size !== plannedTests.length) {
    throw new Error('Duplicate test IDs found in planned test list before sharding')
  }
  if (expectedIds.size === 0) {
    if (shards.length !== 0) {
      throw new Error(`Expected 0 shards for empty test set, got ${shards.length}`)
    }
    return
  }
  if (shards.length === 0) {
    throw new Error(`Expected >= 1 shard for ${expectedIds.size} planned tests, got 0`)
  }
  /** @type {Set<string>} */
  const seen = new Set()
  for (const shard of shards) {
    if (shard.files.length === 0) {
      throw new Error(`Shard ${shard.id} must not be empty`)
    }
    for (const testId of shard.testIds) {
      if (seen.has(testId)) {
        throw new Error(`Duplicate test ID across shards (not disjoint): ${testId}`)
      }
      if (!expectedIds.has(testId)) {
        throw new Error(`Unexpected test ID in shard ${shard.id}: ${testId}`)
      }
      seen.add(testId)
    }
  }
  if (seen.size !== expectedIds.size) {
    const missing = [...expectedIds].filter((id) => !seen.has(id)).slice(0, 5)
    throw new Error(`Shard union missing ${expectedIds.size - seen.size} planned test(s): ${missing.join(', ')}`)
  }
}

/**
 * Deterministically partition a single runtime-class test list using
 * Longest-Processing-Time-First (LPT) balancing with lexicographic tie-breaking.
 * @param {readonly TestDescriptor[]} tests
 * @param {{
 *   runtimeClass: RuntimeClass,
 *   maxShards?: number,
 *   targetShardDurationMs?: number,
 * }} options
 * @returns {ShardPlan[]}
 */
export function shardRuntimeGroup(tests, {
  runtimeClass,
  maxShards = DEFAULT_MAX_SHARDS,
  targetShardDurationMs = DEFAULT_TARGET_SHARD_DURATION_MS,
}) {
  if (tests.length === 0) return []
  const clampedMax = Math.max(1, Math.floor(maxShards))
  const clampedTarget = Math.max(1, Math.floor(targetShardDurationMs))
  const totalDurationMs = tests.reduce((acc, t) => acc + Math.max(1, t.estimatedDurationMs), 0)
  const shardCount = Math.min(clampedMax, tests.length, Math.max(1, Math.ceil(totalDurationMs / clampedTarget)))

  // LPT order: longest estimated duration first, tie-break deterministically by ID
  const sorted = [...tests].sort((a, b) => (b.estimatedDurationMs - a.estimatedDurationMs) || compareStrings(a.id, b.id))

  /** @type {{ items: TestDescriptor[], durationMs: number }[]} */
  const buckets = Array.from({ length: shardCount }, () => ({ items: [], durationMs: 0 }))

  for (const item of sorted) {
    let bestIdx = 0
    for (let i = 1; i < buckets.length; i += 1) {
      if (buckets[i].durationMs < buckets[bestIdx].durationMs) {
        bestIdx = i
      }
    }
    buckets[bestIdx].items.push(item)
    buckets[bestIdx].durationMs += Math.max(1, item.estimatedDurationMs)
  }

  /** @type {ShardPlan[]} */
  const shards = buckets.map((bucket, idx) => {
    const orderedItems = [...bucket.items].sort((a, b) => compareStrings(a.id, b.id))
    const files = orderedItems.map((t) => t.id)
    const requiresBuild = orderedItems.some((t) => t.requiresBuild)
    return {
      id: `${runtimeClass}-${idx + 1}`,
      index: idx + 1,
      total: buckets.length,
      runtimeClass,
      requiresBuild,
      count: files.length,
      estimatedDurationMs: bucket.durationMs,
      files,
      testIds: files,
    }
  })

  assertShardInvariants(tests, shards)
  return shards
}

/**
 * Group tests by runtime class and produce deterministic shards for every class.
 * @param {readonly TestDescriptor[]} tests
 * @param {{ maxShards?: number, targetShardDurationMs?: number }} [options]
 * @returns {{
 *   'linux-source': ShardPlan[],
 *   'linux-built': ShardPlan[],
 *   'windows-source': ShardPlan[],
 *   'windows-native': ShardPlan[],
 * }}
 */
export function shardTestsByRuntimeClass(tests, options = {}) {
  /** @type {Record<RuntimeClass, TestDescriptor[]>} */
  const grouped = {
    'linux-source': [],
    'linux-built': [],
    'windows-source': [],
    'windows-native': [],
  }
  for (const item of tests) {
    grouped[item.runtimeClass].push(item)
  }
  return {
    'linux-source': shardRuntimeGroup(grouped['linux-source'], { ...options, runtimeClass: 'linux-source' }),
    'linux-built': shardRuntimeGroup(grouped['linux-built'], { ...options, runtimeClass: 'linux-built' }),
    'windows-source': shardRuntimeGroup(grouped['windows-source'], { ...options, runtimeClass: 'windows-source' }),
    'windows-native': shardRuntimeGroup(grouped['windows-native'], { ...options, runtimeClass: 'windows-native' }),
  }
}

/**
 * Strip heavy file lists to produce compact GitHub Actions matrix objects.
 * @param {readonly ShardPlan[]} shards
 * @returns {ShardMatrixEntry[]}
 */
export function toMatrixEntries(shards) {
  return shards.map(({ id, index, total, runtimeClass, requiresBuild, count, estimatedDurationMs }) => ({
    id,
    index,
    total,
    runtimeClass,
    requiresBuild,
    count,
    estimatedDurationMs,
  }))
}

/**
 * Assert discovered test IDs match planned shard test IDs exactly (preventing
 * Vitest substring filter over-inclusion or silent omissions, I-09).
 * @param {readonly string[]} plannedIds
 * @param {readonly string[]} discoveredIds
 */
export function assertDiscoveredMatchesPlanned(plannedIds, discoveredIds) {
  const planned = new Set(plannedIds.map(normalizeRepoPath))
  const discovered = new Set(discoveredIds.map(normalizeRepoPath))
  const missing = [...planned].filter((id) => !discovered.has(id)).sort(compareStrings)
  const extra = [...discovered].filter((id) => !planned.has(id)).sort(compareStrings)
  if (missing.length > 0 || extra.length > 0) {
    const parts = []
    if (missing.length) parts.push(`missing=[${missing.slice(0, 5).join(', ')}]`)
    if (extra.length) parts.push(`extra=[${extra.slice(0, 5).join(', ')}]`)
    throw new Error(`Shard discovery mismatch against plan: ${parts.join(' ')}`)
  }
}

/**
 * Find a shard by ID across all shard lists in a ValidationPlan.
 * @param {{ shards?: Record<string, ShardPlan[]> }} plan
 * @param {string} shardId
 * @returns {ShardPlan | null}
 */
function findShardInPlan(plan, shardId) {
  for (const list of Object.values(plan.shards ?? {})) {
    if (!Array.isArray(list)) continue
    const found = list.find((s) => s.id === shardId)
    if (found) return found
  }
  return null
}

/**
 * Split file paths into argv-safe batches staying well below Windows's 32KB `CreateProcessW` limit.
 * @param {readonly string[]} files
 * @param {{ maxChars?: number, maxFiles?: number }} [options]
 * @returns {string[][]}
 */
export function chunkFilesForArgv(files, {
  maxChars = DEFAULT_MAX_BATCH_CHARS,
  maxFiles = DEFAULT_MAX_BATCH_FILES,
} = {}) {
  /** @type {string[][]} */
  const batches = []
  /** @type {string[]} */
  let current = []
  let currentChars = 0

  for (const file of files) {
    const cost = file.length + 1
    const exceeds = current.length > 0 && (current.length >= maxFiles || currentChars + cost > maxChars)
    if (exceeds) {
      batches.push(current)
      current = []
      currentChars = 0
    }
    current.push(file)
    currentChars += cost
  }
  if (current.length > 0) batches.push(current)
  return batches
}

/**
 * Accumulate assertion outcomes for a single Vitest suite into the parsed summary.
 * @param {string} rel
 * @param {any[]} assertions
 * @param {{
 *   skippedTests: { id: string, file: string, reason: string }[],
 *   fileStats: Record<string, FileAssertionStats>,
 *   passedCount: number,
 *   failedCount: number,
 *   skippedCount: number,
 * }} acc
 */
function accumulateSuiteAssertions(rel, assertions, acc) {
  const stats = rel ? (acc.fileStats[rel] ??= { passed: 0, failed: 0, skipped: 0 }) : null
  for (const assertion of assertions) {
    if (assertion.status === 'passed') {
      acc.passedCount += 1
      if (stats) stats.passed += 1
    } else if (assertion.status === 'failed') {
      acc.failedCount += 1
      if (stats) stats.failed += 1
    } else if (assertion.status === 'skipped' || assertion.status === 'pending') {
      acc.skippedCount += 1
      if (stats) stats.skipped += 1
      acc.skippedTests.push({
        id: `${rel}::${assertion.fullName || assertion.title || 'unknown'}`,
        file: rel,
        reason: String(assertion.failureMessages?.[0] || 'vitest_skipped'),
      })
    }
  }
}

const WINDOWS_DRIVE_RE = /^[A-Za-z]:\//
const NATIVE_REALPATH = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync

/**
 * Normalize a filesystem path to POSIX slashes without trailing slashes, preserving
 * leading `/` or Windows drive prefix (`D:/`) for accurate prefix matching.
 * @param {string} rawPath
 * @returns {string}
 */
function normalizeFsPath(rawPath) {
  return String(rawPath || '').trim().replace(/\\/g, '/').replace(/\/+$/, '')
}

/**
 * Resolve a filesystem path via `realpathFn` safely, returning `null` if unavailable.
 * @param {string} targetPath
 * @param {(p: string) => string} realpathFn
 * @returns {string | null}
 */
function tryRealpath(targetPath, realpathFn) {
  if (!targetPath) return null
  try {
    return normalizeFsPath(realpathFn(targetPath))
  } catch {
    return null
  }
}

/**
 * Collect candidate normalized prefixes for `harnessDir` across `resolve` and `realpathSync.native`
 * so Windows drive-letter casing, 8.3 short paths (`RUNNER~1`), and macOS `/var` -> `/private/var`
 * symlinks always strip cleanly.
 * @param {string} harnessDir
 * @param {{ platform: string, realpathFn: (p: string) => string }} options
 * @returns {string[]}
 */
function collectHarnessPrefixes(harnessDir, { platform, realpathFn }) {
  /** @type {Set<string>} */
  const prefixes = new Set()
  const rawNorm = normalizeFsPath(harnessDir)
  if (rawNorm) prefixes.add(rawNorm)

  const isWinDrive = WINDOWS_DRIVE_RE.test(rawNorm)
  if (!isWinDrive) {
    const resolved = normalizeFsPath(resolve(harnessDir))
    if (resolved) prefixes.add(resolved)
    const realFromRaw = tryRealpath(harnessDir, realpathFn)
    if (realFromRaw) prefixes.add(realFromRaw)
    const realFromResolved = tryRealpath(resolved, realpathFn)
    if (realFromResolved) prefixes.add(realFromResolved)
  } else if (platform === 'win32' || process.platform === 'win32') {
    const realFromWin = tryRealpath(harnessDir, realpathFn)
    if (realFromWin) prefixes.add(realFromWin)
  }

  return [...prefixes].sort((a, b) => b.length - a.length || compareStrings(a, b))
}

/**
 * Strip the matching harness directory prefix from a Vitest suite file name to produce
 * a canonical repo-relative POSIX test ID (e.g. `packages/...`).
 * @param {string} rawSuiteName
 * @param {readonly string[]} prefixes
 * @param {{ platform: string, realpathFn: (p: string) => string }} options
 * @returns {string}
 */
function toHarnessRelativeTestId(rawSuiteName, prefixes, { platform, realpathFn }) {
  const rawNorm = normalizeFsPath(rawSuiteName)
  if (!rawNorm) return ''

  /** @type {string[]} */
  const candidates = [rawNorm]
  const canRealpathSuite = !WINDOWS_DRIVE_RE.test(rawNorm) || process.platform === 'win32'
  if (canRealpathSuite) {
    const realSuite = tryRealpath(rawSuiteName, realpathFn)
    if (realSuite && realSuite !== rawNorm) candidates.push(realSuite)
  }

  for (const candidate of candidates) {
    const candidateIsWin = WINDOWS_DRIVE_RE.test(candidate)
    const candidateLower = candidate.toLowerCase()
    for (const prefix of prefixes) {
      const caseInsensitive = platform === 'win32' || candidateIsWin || WINDOWS_DRIVE_RE.test(prefix)
      const matched = caseInsensitive
        ? candidateLower.startsWith(`${prefix.toLowerCase()}/`)
        : candidate.startsWith(`${prefix}/`)
      if (matched) {
        return normalizeRepoPath(candidate.slice(prefix.length + 1))
      }
    }
  }

  return normalizeRepoPath(rawNorm)
}

/**
 * Parse Vitest JSON report file (if generated) to extract executed/skipped test stats and per-file counts.
 * @param {string} jsonPath
 * @param {string} harnessDir
 * @param {{ platform?: string, realpathFn?: (p: string) => string }} [options]
 * @returns {{
 *   executedTestIds: string[],
 *   skippedTests: { id: string, file: string, reason: string }[],
 *   fileStats: Record<string, FileAssertionStats>,
 *   passedCount: number,
 *   failedCount: number,
 *   skippedCount: number,
 * }}
 */
export function parseVitestJsonReport(jsonPath, harnessDir, {
  platform = process.platform,
  realpathFn = NATIVE_REALPATH,
} = {}) {
  if (!existsSync(jsonPath)) {
    return { executedTestIds: [], skippedTests: [], fileStats: {}, passedCount: 0, failedCount: 0, skippedCount: 0 }
  }
  const parsed = JSON.parse(readFileSync(jsonPath, 'utf8'))
  const prefixes = collectHarnessPrefixes(harnessDir, { platform, realpathFn })
  /** @type {Set<string>} */
  const executed = new Set()
  const acc = {
    skippedTests: /** @type {{ id: string, file: string, reason: string }[]} */ ([]),
    fileStats: /** @type {Record<string, FileAssertionStats>} */ ({}),
    passedCount: 0,
    failedCount: 0,
    skippedCount: 0,
  }

  for (const suite of parsed.testResults ?? []) {
    const rel = toHarnessRelativeTestId(suite.name || '', prefixes, { platform, realpathFn })
    if (rel) executed.add(rel)
    accumulateSuiteAssertions(rel, suite.assertionResults ?? [], acc)
  }
  return {
    executedTestIds: [...executed].sort(compareStrings),
    ...acc,
  }
}

/**
 * Merge a single batch execution outcome into accumulated shard stats.
 * @param {{
 *   executedSet: Set<string>,
 *   skippedTests: { id: string, file?: string, reason: string }[],
 *   fileStats: Record<string, FileAssertionStats>,
 *   passedCount: number,
 *   failedCount: number,
 *   skippedCount: number,
 *   exitCode: number,
 * }} acc
 * @param {string[]} batchFiles
 * @param {number} batchExit
 * @param {string | null} vitestJsonOut
 * @param {string} harnessDir
 */
function mergeBatchResult(acc, batchFiles, batchExit, vitestJsonOut, harnessDir) {
  if (batchExit !== 0 && acc.exitCode === 0) acc.exitCode = batchExit
  if (vitestJsonOut && existsSync(resolve(vitestJsonOut))) {
    const parsed = parseVitestJsonReport(resolve(vitestJsonOut), harnessDir)
    for (const id of parsed.executedTestIds) acc.executedSet.add(id)
    acc.skippedTests.push(...parsed.skippedTests)
    for (const [file, stats] of Object.entries(parsed.fileStats)) {
      const target = acc.fileStats[file] ??= { passed: 0, failed: 0, skipped: 0 }
      target.passed += stats.passed
      target.failed += stats.failed
      target.skipped += stats.skipped
    }
    acc.passedCount += parsed.passedCount
    acc.failedCount += parsed.failedCount
    acc.skippedCount += parsed.skippedCount
    return
  }
  if (batchExit === 0) {
    for (const file of batchFiles) {
      acc.executedSet.add(file)
      const target = acc.fileStats[file] ??= { passed: 0, failed: 0, skipped: 0 }
      target.passed += 1
    }
    acc.passedCount += batchFiles.length
  } else {
    acc.failedCount += 1
  }
}

/**
 * Execute an exact planned Harness shard WITHOUT Vitest `--shard` (zero double-sharding).
 * Chunks files into argv-safe batches (< 16KB per spawn) to stay safely below Windows's 32KB CreateProcessW limit.
 * Verifies file existence, optional Vitest discovery parity, and writes a merged shard report JSON.
 * @param {{
 *   rootDir: string,
 *   plan: { shards?: Record<string, ShardPlan[]> },
 *   shardId: string,
 *   reportOut?: string,
 *   maxWorkers?: number,
 *   maxBatchChars?: number,
 *   maxBatchFiles?: number,
 *   spawnFn?: typeof spawnSync,
 *   discoverFn?: (files: string[]) => string[],
 * }} options
 * @returns {ShardExecutionReport}
 */
export function runHarnessShard({
  rootDir,
  plan,
  shardId,
  reportOut,
  maxWorkers = 2,
  maxBatchChars = DEFAULT_MAX_BATCH_CHARS,
  maxBatchFiles = DEFAULT_MAX_BATCH_FILES,
  spawnFn = spawnSync,
  discoverFn,
}) {
  const shard = findShardInPlan(plan, shardId)
  if (!shard) throw new Error(`Shard ID not found in plan: ${shardId}`)
  const resolvedRoot = resolve(rootDir)
  const harnessDir = join(resolvedRoot, 'vendor', 'deepseek-harness')

  const missingFiles = shard.files.filter((file) => !existsSync(join(harnessDir, file)))
  if (missingFiles.length > 0) {
    throw new Error(`Planned shard ${shardId} references missing test file(s): ${missingFiles.slice(0, 5).join(', ')}`)
  }

  const discoveredTestIds = discoverFn ? discoverFn(shard.files) : [...shard.files]
  assertDiscoveredMatchesPlanned(shard.testIds, discoveredTestIds)

  const pnpmBin = join(resolvedRoot, 'node_modules', 'pnpm', 'bin', 'pnpm.mjs')
  const batches = chunkFilesForArgv(shard.files, { maxChars: maxBatchChars, maxFiles: maxBatchFiles })
  const acc = {
    executedSet: /** @type {Set<string>} */ (new Set()),
    skippedTests: /** @type {{ id: string, file?: string, reason: string }[]} */ ([]),
    fileStats: /** @type {Record<string, FileAssertionStats>} */ ({}),
    passedCount: 0,
    failedCount: 0,
    skippedCount: 0,
    exitCode: 0,
  }

  const startedAt = Date.now()
  for (let i = 0; i < batches.length; i += 1) {
    const batchFiles = batches[i]
    const vitestJsonOut = reportOut ? `${reportOut}.batch-${i + 1}.vitest.json` : null
    if (vitestJsonOut) mkdirSync(dirname(resolve(vitestJsonOut)), { recursive: true })
    const args = [
      pnpmBin,
      '--dir',
      harnessDir,
      'exec',
      'vitest',
      'run',
      '--maxWorkers',
      String(maxWorkers),
      ...(vitestJsonOut ? ['--reporter=default', '--reporter=json', `--outputFile.json=${resolve(vitestJsonOut)}`] : []),
      ...batchFiles,
    ]
    if (args.includes('--shard')) {
      throw new Error('Internal invariant violation: --shard must never be combined with explicit shard file lists')
    }
    const res = spawnFn(process.execPath, args, {
      cwd: resolvedRoot,
      stdio: 'inherit',
      env: {
        ...process.env,
        DSH_COVERAGE_TEST_TIMEOUT_MS: process.env.DSH_COVERAGE_TEST_TIMEOUT_MS || '15000',
      },
    })
    mergeBatchResult(acc, batchFiles, res.status ?? 1, vitestJsonOut, harnessDir)
  }

  /** @type {ShardExecutionReport} */
  const report = {
    shardId: shard.id,
    runtimeClass: shard.runtimeClass,
    plannedTestIds: [...shard.testIds],
    discoveredTestIds: [...discoveredTestIds].sort(compareStrings),
    executedTestIds: [...acc.executedSet].sort(compareStrings),
    skippedTests: acc.skippedTests,
    fileStats: acc.fileStats,
    passedCount: acc.passedCount,
    failedCount: acc.failedCount,
    skippedCount: acc.skippedCount,
    batches: batches.length,
    exitCode: acc.exitCode,
    durationMs: Date.now() - startedAt,
  }

  if (reportOut) {
    const outPath = resolve(reportOut)
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  }

  return report
}
