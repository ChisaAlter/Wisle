import { compareStrings } from './change-set.mjs'
import { BUILT_REQUIRED_SPECS, WHALE_UI_REQUIRED_SPECS, WINDOWS_W0_SPECS } from './test-inventory.mjs'

/** @typedef {'linux' | 'windows' | 'nightly' | 'all'} TargetPlatform */
/** @typedef {'success' | 'failure' | 'cancelled' | 'skipped' | string} JobResultStatus */
/**
 * @typedef {{
 *   id: string,
 *   platform: 'linux' | 'windows' | 'nightly',
 *   required: boolean,
 *   skipAllowed: boolean,
 *   reason: string,
 *   needs: string[],
 *   shardIds?: string[],
 * }} JobPlan
 */
/**
 * @typedef {{
 *   ok: boolean,
 *   platform: TargetPlatform,
 *   planDigest: string,
 *   checkedJobs: { id: string, required: boolean, skipAllowed: boolean, actual: string, ok: boolean, message: string }[],
 *   failures: string[],
 * }} GateVerificationResult
 */

const NIGHTLY_DISPATCH_OPTIONAL_JOBS = new Set([
  'linux-desktop',
  'macos-desktop',
  'windows-packaging-smoke',
])

/**
 * Derive canonical Nightly (`ci-nightly.yml`) JobPlans from shard/job metadata when
 * `plan.nightlyJobs` is not already pre-populated on a synthetic plan object.
 * @param {{ jobs: JobPlan[], shards?: Record<string, { id: string }[]> }} plan
 * @returns {JobPlan[]}
 */
function deriveNightlyJobs(plan) {
  const linuxSourceIds = (plan.shards?.['linux-source'] ?? []).map((s) => s.id)
  const linuxBuiltIds = (plan.shards?.['linux-built'] ?? []).map((s) => s.id)
  const windowsIds = [
    ...(plan.shards?.['windows-source'] ?? []),
    ...(plan.shards?.['windows-native'] ?? []),
  ].map((s) => s.id)
  const assemblyRequired = plan.jobs.some((j) => j.id === 'harness-assembly' && j.required)

  return [
    { id: 'plan', platform: 'nightly', required: true, skipAllowed: false, reason: 'always required (includes --audit-coverage)', needs: [] },
    { id: 'linux-build', platform: 'nightly', required: true, skipAllowed: false, reason: 'nightly full Linux harness/whale-ui build', needs: ['plan'] },
    { id: 'linux-harness-source', platform: 'nightly', required: linuxSourceIds.length > 0, skipAllowed: linuxSourceIds.length === 0, reason: linuxSourceIds.length > 0 ? `${linuxSourceIds.length} nightly Linux source shard(s)` : 'no linux-source tests planned', needs: ['plan'], shardIds: linuxSourceIds },
    { id: 'linux-harness-built', platform: 'nightly', required: linuxBuiltIds.length > 0, skipAllowed: linuxBuiltIds.length === 0, reason: linuxBuiltIds.length > 0 ? `${linuxBuiltIds.length} nightly Linux built shard(s)` : 'no linux-built tests planned', needs: ['plan', 'linux-build'], shardIds: linuxBuiltIds },
    { id: 'harness-assembly', platform: 'nightly', required: assemblyRequired, skipAllowed: !assemblyRequired, reason: assemblyRequired ? 'nightly harness assembly verification' : 'no assembly contracts affected', needs: ['plan', 'linux-build'] },
    { id: 'windows-build', platform: 'nightly', required: true, skipAllowed: false, reason: 'nightly full Windows harness/whale-ui build', needs: ['plan'] },
    { id: 'windows-harness', platform: 'nightly', required: windowsIds.length > 0, skipAllowed: windowsIds.length === 0, reason: windowsIds.length > 0 ? `${windowsIds.length} nightly Windows shard(s)` : 'no Windows harness tests planned', needs: ['plan', 'windows-build'], shardIds: windowsIds },
    { id: 'linux-desktop', platform: 'nightly', required: true, skipAllowed: false, reason: 'nightly Linux desktop compatibility verification', needs: ['plan', 'linux-build'] },
    { id: 'macos-desktop', platform: 'nightly', required: true, skipAllowed: false, reason: 'nightly macOS desktop compatibility verification', needs: ['plan'] },
    { id: 'windows-packaging-smoke', platform: 'nightly', required: true, skipAllowed: false, reason: 'nightly Windows installer and launcher packaging smoke', needs: ['plan', 'windows-build'] },
  ]
}

/**
 * Select the ordered JobPlan list for a specific platform workflow (`linux` = ci-core.yml,
 * `windows` = ci-windows.yml, `nightly` = ci-nightly.yml, or `all`).
 * @param {{ jobs: JobPlan[], nightlyJobs?: JobPlan[], shards?: Record<string, { id: string }[]> }} plan
 * @param {TargetPlatform} [platform]
 * @returns {JobPlan[]}
 */
export function selectJobs(plan, platform = 'all') {
  if (!plan || !Array.isArray(plan.jobs)) {
    throw new Error('Invalid ValidationPlan: missing jobs array')
  }
  if (platform === 'all') return [...plan.jobs]
  if (platform === 'nightly') {
    return Array.isArray(plan.nightlyJobs) && plan.nightlyJobs.length > 0
      ? [...plan.nightlyJobs]
      : deriveNightlyJobs(plan)
  }
  if (platform !== 'linux' && platform !== 'windows') {
    throw new Error(`Invalid platform selector: ${String(platform)}`)
  }
  return plan.jobs.filter((job) => job.platform === platform)
}

/**
 * Normalize GitHub Actions `needs` JSON or array/record execution reports into a jobId -> status map.
 * @param {Record<string, { result?: string } | string> | { id: string, result: string }[] | null | undefined} executionReports
 * @returns {Map<string, string>}
 */
function normalizeExecutionReports(executionReports) {
  /** @type {Map<string, string>} */
  const map = new Map()
  if (!executionReports) return map
  if (Array.isArray(executionReports)) {
    for (const item of executionReports) {
      if (item && typeof item.id === 'string') {
        map.set(item.id, String(item.result || 'missing'))
      }
    }
    return map
  }
  if (typeof executionReports === 'object') {
    for (const [id, entry] of Object.entries(executionReports)) {
      if (typeof entry === 'string') {
        map.set(id, entry)
      } else if (entry && typeof entry === 'object') {
        map.set(id, String(entry.result || 'missing'))
      }
    }
  }
  return map
}

/**
 * Extract the test file path from a skipped test entry (`skip.file` or `file::title`).
 * @param {{ id: string, file?: string }} skip
 * @returns {string}
 */
function extractSkippedFile(skip) {
  if (skip.file) return skip.file
  const sepIdx = skip.id.indexOf('::')
  return sepIdx >= 0 ? skip.id.slice(0, sepIdx) : skip.id
}

/**
 * Evaluate skip & zero-execution invariants (I-10) for a single shard execution report.
 * Always fails on:
 * - Zero passed tests in a non-empty shard (`silent_zero_execution`)
 * - Any skip in strict-no-skip files (built-required, Whale UI host, W0 Windows smoke, or caller-specified)
 * - Any planned file in a `requiresBuild: true` shard with `passed === 0 && skipped > 0`
 * - Any skip when `strictAllSkips` is enabled (unless explicitly matched by `allowedSkipPatterns`)
 * @param {string} shardId
 * @param {{ id: string, testIds: string[], requiresBuild?: boolean } | undefined} plannedShard
 * @param {import('./sharding.mjs').ShardExecutionReport} report
 * @param {{ strictNoSkipSet: Set<string>, allowedSkipPatterns: readonly string[], strictAllSkips: boolean }} policy
 * @returns {string[]}
 */
function checkSingleShardSkips(shardId, plannedShard, report, { strictNoSkipSet, allowedSkipPatterns, strictAllSkips }) {
  /** @type {string[]} */
  const failures = []
  if (report.passedCount === 0 && report.plannedTestIds.length > 0) {
    failures.push(`silent_zero_execution:${shardId}`)
  }

  /** @param {{ id: string, reason: string }} skip */
  const isAllowed = (skip) => allowedSkipPatterns.some((pat) => skip.id.includes(pat) || skip.reason.includes(pat))
  for (const skip of report.skippedTests ?? []) {
    if (isAllowed(skip)) continue
    const file = extractSkippedFile(skip)
    if (strictNoSkipSet.has(file)) {
      failures.push(`strict_no_skip_violation:${shardId}:${skip.id}`)
    } else if (strictAllSkips) {
      failures.push(`unapproved_silent_skip:${shardId}:${skip.id}`)
    }
  }

  if (plannedShard?.requiresBuild && report.fileStats) {
    for (const tid of plannedShard.testIds) {
      const stats = report.fileStats[tid]
      if (stats && stats.passed === 0 && stats.skipped > 0) {
        failures.push(`built_file_fully_skipped:${shardId}:${tid}`)
      }
    }
  }
  return failures
}

/**
 * Reconcile optional shard execution reports against planned shards & test IDs (I-09, I-10).
 * @param {readonly JobPlan[]} jobs
 * @param {{ shards?: Record<string, { id: string, testIds: string[], requiresBuild?: boolean }[]> }} plan
 * @param {readonly import('./sharding.mjs').ShardExecutionReport[]} shardReports
 * @param {{
 *   allowedSkipPatterns: readonly string[],
 *   strictNoSkipFiles: readonly string[],
 *   strictAllSkips: boolean,
 * }} options
 * @returns {string[]}
 */
function verifyShardReports(jobs, plan, shardReports, { allowedSkipPatterns, strictNoSkipFiles, strictAllSkips }) {
  /** @type {string[]} */
  const failures = []
  /** @type {Map<string, { id: string, testIds: string[], requiresBuild?: boolean }>} */
  const plannedShardMap = new Map()
  for (const list of Object.values(plan.shards ?? {})) {
    for (const shard of list) plannedShardMap.set(shard.id, shard)
  }

  const strictNoSkipSet = new Set([
    ...BUILT_REQUIRED_SPECS,
    ...WHALE_UI_REQUIRED_SPECS,
    ...WINDOWS_W0_SPECS,
    ...strictNoSkipFiles,
  ])

  const requiredShardIds = jobs
    .filter((job) => job.required && Array.isArray(job.shardIds))
    .flatMap((job) => job.shardIds ?? [])
    .sort(compareStrings)

  /** @type {Map<string, import('./sharding.mjs').ShardExecutionReport>} */
  const reportById = new Map()
  for (const report of shardReports) reportById.set(report.shardId, report)

  /** @type {Set<string>} */
  const expectedAllTests = new Set()
  /** @type {Set<string>} */
  const executedAllTests = new Set()

  for (const shardId of requiredShardIds) {
    const plannedShard = plannedShardMap.get(shardId)
    if (plannedShard) {
      for (const tid of plannedShard.testIds) expectedAllTests.add(tid)
    }
    const report = reportById.get(shardId)
    if (!report) {
      failures.push(`missing_shard_report:${shardId}`)
      continue
    }
    if (report.exitCode !== 0 || report.failedCount > 0) {
      failures.push(`failed_shard:${shardId}:exit=${report.exitCode}:failed=${report.failedCount}`)
    }
    for (const tid of report.executedTestIds) executedAllTests.add(tid)
    failures.push(...checkSingleShardSkips(shardId, plannedShard, report, {
      strictNoSkipSet,
      allowedSkipPatterns,
      strictAllSkips,
    }))
  }

  for (const tid of expectedAllTests) {
    if (!executedAllTests.has(tid)) {
      failures.push(`unexecuted_planned_test:${tid}`)
    }
  }

  return failures
}

/**
 * Evaluate a single planned job against its reported execution status.
 * @param {JobPlan} job
 * @param {string} actual
 * @returns {{ id: string, required: boolean, skipAllowed: boolean, actual: string, ok: boolean, message: string }}
 */
function evaluateSingleJob(job, actual) {
  if (job.required) {
    const ok = actual === 'success'
    return {
      id: job.id,
      required: true,
      skipAllowed: job.skipAllowed,
      actual,
      ok,
      message: ok ? 'ok' : `required job '${job.id}' expected 'success', got '${actual}'`,
    }
  }
  const ok = actual === 'success' || (job.skipAllowed && actual === 'skipped')
  return {
    id: job.id,
    required: false,
    skipAllowed: job.skipAllowed,
    actual,
    ok,
    message: ok ? (actual === 'skipped' ? 'plan-allowed skip' : 'ok') : `optional job '${job.id}' cannot pass with status '${actual}'`,
  }
}

/**
 * Strictly verify CI job execution reports against a ValidationPlan (I-15, I-09, I-10).
 * - Missing, failed, cancelled, or unexpectedly skipped required jobs MUST fail.
 * - Only explicitly plan-allowed skipped jobs (`skipAllowed: true`) may be `skipped`.
 * - Any extra/unknown job that failed or was cancelled also fails the gate.
 * @param {{ planDigest?: string, jobs: JobPlan[], nightlyJobs?: JobPlan[], shards?: Record<string, { id: string, testIds: string[], requiresBuild?: boolean }[]> } | null | undefined} plan
 * @param {Record<string, { result?: string } | string> | { id: string, result: string }[] | null | undefined} executionReports
 * @param {{
 *   platform?: TargetPlatform,
 *   shardReports?: readonly import('./sharding.mjs').ShardExecutionReport[],
 *   optionalJobs?: Iterable<string>,
 *   allowedSkipPatterns?: readonly string[],
 *   strictNoSkipFiles?: readonly string[],
 *   strictAllSkips?: boolean,
 * }} [options]
 * @returns {GateVerificationResult}
 */
export function verifyResults(plan, executionReports, {
  platform = 'all',
  shardReports,
  optionalJobs = [],
  allowedSkipPatterns = [],
  strictNoSkipFiles = [],
  strictAllSkips = false,
} = {}) {
  if (!plan || !Array.isArray(plan.jobs)) {
    return { ok: false, platform, planDigest: '', checkedJobs: [], failures: ['missing_or_invalid_plan'] }
  }

  const optionalSet = platform === 'nightly'
    ? new Set([...optionalJobs].filter((id) => NIGHTLY_DISPATCH_OPTIONAL_JOBS.has(id)))
    : new Set()

  const expectedJobs = selectJobs(plan, platform).map((job) => (
    optionalSet.has(job.id)
      ? { ...job, required: false, skipAllowed: true }
      : job
  ))
  const reports = normalizeExecutionReports(executionReports)
  /** @type {GateVerificationResult['checkedJobs']} */
  const checkedJobs = []
  /** @type {string[]} */
  const failures = []
  /** @type {Set<string>} */
  const knownJobIds = new Set()

  for (const job of expectedJobs) {
    knownJobIds.add(job.id)
    const entry = evaluateSingleJob(job, reports.get(job.id) ?? 'missing')
    checkedJobs.push(entry)
    if (!entry.ok) failures.push(entry.message)
  }

  for (const [id, status] of reports) {
    if (!knownJobIds.has(id) && status !== 'success' && status !== 'skipped') {
      failures.push(`unexpected job '${id}' ended with '${status}'`)
    }
  }

  if (Array.isArray(shardReports)) {
    failures.push(...verifyShardReports(expectedJobs, plan, shardReports, {
      allowedSkipPatterns,
      strictNoSkipFiles,
      strictAllSkips,
    }))
  }

  return {
    ok: failures.length === 0,
    platform,
    planDigest: plan.planDigest || '',
    checkedJobs,
    failures,
  }
}
