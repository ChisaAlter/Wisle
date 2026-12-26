#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createChangeSet } from './ci-planner/change-set.mjs'
import { buildUnifiedGraph, computeReverseClosure } from './ci-planner/repo-graph.mjs'
import { resolveImpact } from './ci-planner/impact-resolver.mjs'
import { discoverTestInventory, WINDOWS_TOOLS_CONTRACT_TESTS } from './ci-planner/test-inventory.mjs'
import {
  assertDiscoveredMatchesPlanned,
  assertShardInvariants,
  runHarnessShard,
  shardRuntimeGroup,
  shardTestsByRuntimeClass,
} from './ci-planner/sharding.mjs'
import { auditCoverage, createPlan, formatGithubOutputs, selectJobs, verifyResults } from './ci-planner/index.mjs'

const DEFAULT_ROOT_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)))

/**
 * @param {string} baseManifest
 * @param {string} headManifest
 * @returns {boolean}
 */
export function versionChanged(baseManifest, headManifest) {
  return JSON.parse(headManifest).version !== JSON.parse(baseManifest).version
}

/**
 * Parse a CLI platform option into a valid `TargetPlatform`.
 * @param {string | undefined} raw
 * @returns {import('./ci-planner/gate-verifier.mjs').TargetPlatform}
 */
function parseTargetPlatform(raw) {
  if (raw === 'linux' || raw === 'windows' || raw === 'nightly') return raw
  return 'all'
}

/**
 * Read a CLI flag value (`--flag value` or `--flag=value`) with env fallback.
 * @param {string[]} argv
 * @param {string} flagName
 * @param {string} [envName]
 * @returns {string | undefined}
 */
function readOption(argv, flagName, envName) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === flagName && i + 1 < argv.length) return argv[i + 1]
    if (arg.startsWith(`${flagName}=`)) return arg.slice(flagName.length + 1)
  }
  return envName ? process.env[envName] : undefined
}

/**
 * Read a boolean CLI flag (`--flag`, `--flag=true`, `--flag=false`) with env fallback.
 * @param {string[]} argv
 * @param {string} flagName
 * @param {string} [envName]
 * @returns {boolean}
 */
function readBooleanOption(argv, flagName, envName) {
  for (const arg of argv) {
    if (arg === flagName) return true
    if (arg.startsWith(`${flagName}=`)) {
      return arg.slice(flagName.length + 1).trim().toLowerCase() === 'true'
    }
  }
  return envName ? String(process.env[envName] || '').trim().toLowerCase() === 'true' : false
}

/**
 * Run `--plan` CLI command and emit `$GITHUB_OUTPUT` + optional `--plan-out` JSON file.
 * @param {string[]} argv
 */
function runPlanCli(argv) {
  const platform = parseTargetPlatform(readOption(argv, '--platform', 'CI_PLATFORM'))
  const intent = readOption(argv, '--event', 'CI_EVENT_INTENT')
  const baseSha = readOption(argv, '--base', 'BASE_SHA')
  const headSha = readOption(argv, '--head', 'HEAD_SHA') || 'HEAD'
  const planOut = readOption(argv, '--plan-out', 'CI_PLAN_OUT')
  const maxShardsRaw = readOption(argv, '--max-shards', 'CI_MAX_SHARDS')
  const maxShards = maxShardsRaw ? Number.parseInt(maxShardsRaw, 10) : undefined
  const includePackaging = readBooleanOption(argv, '--include-packaging', 'CI_INCLUDE_PACKAGING')

  const plan = createPlan({
    intent,
    eventName: process.env.GITHUB_EVENT_NAME,
    ref: process.env.GITHUB_REF,
    workflowRef: process.env.GITHUB_WORKFLOW_REF,
    baseSha,
    headSha,
    manual: process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' && !intent,
    includePackaging,
  }, {
    rootDir: DEFAULT_ROOT_DIR,
    maxShards: Number.isFinite(maxShards) ? maxShards : undefined,
  })

  if (planOut) {
    const absOut = resolve(planOut)
    mkdirSync(dirname(absOut), { recursive: true })
    writeFileSync(absOut, `${JSON.stringify(plan, null, 2)}\n`, 'utf8')
  }

  const outputs = formatGithubOutputs(plan, platform)
  const outputBlock = `${Object.entries(outputs).map(([k, v]) => `${k}=${v}`).join('\n')}\n`

  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, outputBlock, 'utf8')
  }

  if (argv.includes('--json')) {
    console.log(JSON.stringify(plan, null, 2))
  } else {
    console.log(outputBlock.trim())
  }
}

/**
 * Run `--run-harness-shard` CLI command.
 * @param {string[]} argv
 */
function runShardCli(argv) {
  const planPath = readOption(argv, '--plan', 'CI_PLAN_PATH')
  const shardId = readOption(argv, '--shard-id', 'CI_SHARD_ID')
  const reportOut = readOption(argv, '--report-out', 'CI_REPORT_OUT')
  const maxWorkersRaw = readOption(argv, '--max-workers', 'CI_MAX_WORKERS')
  const maxWorkers = maxWorkersRaw ? Number.parseInt(maxWorkersRaw, 10) : 2

  if (!planPath || !existsSync(planPath)) {
    throw new Error(`Missing plan file for --run-harness-shard: ${planPath || '(unset)'}`)
  }
  if (!shardId) {
    throw new Error('Missing --shard-id / CI_SHARD_ID for --run-harness-shard')
  }

  const plan = JSON.parse(readFileSync(planPath, 'utf8'))
  const report = runHarnessShard({
    rootDir: DEFAULT_ROOT_DIR,
    plan,
    shardId,
    reportOut,
    maxWorkers: Number.isFinite(maxWorkers) && maxWorkers > 0 ? maxWorkers : 2,
  })
  if (report.exitCode !== 0) {
    process.exitCode = report.exitCode
  }
}

/**
 * Run `--run-assembly-contracts` CLI command to execute planned `packages/bundle/*` assembly specs (I-06).
 * @param {string[]} argv
 */
function runAssemblyContractsCli(argv) {
  const planPath = readOption(argv, '--plan', 'CI_PLAN_PATH')
  const maxWorkersRaw = readOption(argv, '--max-workers', 'CI_MAX_WORKERS')
  const maxWorkers = maxWorkersRaw ? Number.parseInt(maxWorkersRaw, 10) : 2

  if (!planPath || !existsSync(planPath)) {
    throw new Error(`Missing plan file for --run-assembly-contracts: ${planPath || '(unset)'}`)
  }
  const plan = JSON.parse(readFileSync(planPath, 'utf8'))
  const files = Array.isArray(plan.assemblyTestFiles) ? plan.assemblyTestFiles : []
  if (files.length === 0) {
    console.log('No bundle assembly spec files required for this plan.')
    return
  }

  const harnessDir = join(DEFAULT_ROOT_DIR, 'vendor', 'deepseek-harness')
  const pnpmBin = join(DEFAULT_ROOT_DIR, 'node_modules', 'pnpm', 'bin', 'pnpm.mjs')
  const res = spawnSync(
    process.execPath,
    [pnpmBin, '--dir', harnessDir, 'exec', 'vitest', 'run', '--maxWorkers', String(maxWorkers), ...files],
    { cwd: DEFAULT_ROOT_DIR, stdio: 'inherit' },
  )
  if ((res.status ?? 1) !== 0) {
    process.exitCode = res.status ?? 1
  }
}

/**
 * Load shard execution reports from a directory (supports both flat and nested `gh run download` layouts).
 * Returns `undefined` only when no reports directory was specified; returns `[]` if specified but missing
 * so Gate verification fails closed when shards were required.
 * @param {string | undefined} reportsDir
 * @returns {import('./ci-planner/sharding.mjs').ShardExecutionReport[] | undefined}
 */
function loadShardReportsDir(reportsDir) {
  if (!reportsDir) return undefined
  if (!existsSync(reportsDir)) return []
  /** @type {import('./ci-planner/sharding.mjs').ShardExecutionReport[]} */
  const reports = []
  /** @param {string} dir */
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile() && entry.name.endsWith('.json') && !entry.name.endsWith('.vitest.json')) {
        reports.push(JSON.parse(readFileSync(full, 'utf8')))
      }
    }
  }
  walk(reportsDir)
  return reports
}

/**
 * Resolve explicitly disabled optional Nightly jobs under `workflow_dispatch`.
 * @param {string[]} argv
 * @param {import('./ci-planner/gate-verifier.mjs').TargetPlatform} platform
 * @returns {string[]}
 */
function resolveNightlyOptionalJobs(argv, platform) {
  if (platform !== 'nightly') return []
  const eventName = readOption(argv, '--event-name', 'EVENT_NAME') || process.env.GITHUB_EVENT_NAME || ''
  if (eventName !== 'workflow_dispatch') return []
  /** @type {string[]} */
  const optional = []
  if (process.env.INCLUDE_LINUX === 'false') optional.push('linux-desktop')
  if (process.env.INCLUDE_MACOS === 'false') optional.push('macos-desktop')
  if (process.env.INCLUDE_PACKAGING === 'false') optional.push('windows-packaging-smoke')
  return optional
}

/**
 * Run `--verify-gate` CLI command (strict I-15 fail-closed Gate verification).
 * @param {string[]} argv
 */
function runVerifyGateCli(argv) {
  const platform = parseTargetPlatform(readOption(argv, '--platform', 'CI_PLATFORM'))
  const planPath = readOption(argv, '--plan', 'CI_PLAN_PATH')
  const resultsRaw = readOption(argv, '--results-json', 'RESULTS')
  const reportsDir = readOption(argv, '--reports-dir', 'CI_REPORTS_DIR')

  if (!resultsRaw) {
    console.error('Gate verification failed: missing RESULTS / --results-json')
    process.exitCode = 1
    return
  }
  const results = JSON.parse(resultsRaw)
  if (!planPath || !existsSync(planPath)) {
    console.error(`Gate verification failed (fail-closed): plan artifact missing at ${planPath || '(unset)'}`)
    process.exitCode = 1
    return
  }

  const plan = JSON.parse(readFileSync(planPath, 'utf8'))
  const shardReports = loadShardReportsDir(reportsDir)
  const optionalJobs = resolveNightlyOptionalJobs(argv, platform)
  const verdict = verifyResults(plan, results, { platform, shardReports, optionalJobs })

  for (const item of verdict.checkedJobs) {
    console.log(`${item.id}: ${item.actual} (required=${item.required}, ok=${item.ok}) - ${item.message}`)
  }
  if (!verdict.ok) {
    console.error('Gate verification FAILED:')
    for (const failure of verdict.failures) console.error(`  - ${failure}`)
    process.exitCode = 1
  }
}

/**
 * Run `--audit-coverage` CLI command for Nightly coverage & invariant auditing.
 * @param {string[]} argv
 */
function runAuditCoverageCli(argv) {
  const result = auditCoverage({ rootDir: DEFAULT_ROOT_DIR })
  if (argv.includes('--json')) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    console.log(`packages=${result.totalPackages} tests=${result.totalTests} ok=${result.ok}`)
    console.log(`runtimeClasses=${JSON.stringify(result.byRuntimeClass)}`)
    for (const err of result.errors) console.error(`  - ${err}`)
  }
  if (!result.ok) process.exitCode = 1
}

export {
  WINDOWS_TOOLS_CONTRACT_TESTS,
  assertDiscoveredMatchesPlanned,
  assertShardInvariants,
  auditCoverage,
  buildUnifiedGraph,
  computeReverseClosure,
  createChangeSet,
  createPlan,
  discoverTestInventory,
  formatGithubOutputs,
  resolveImpact,
  runHarnessShard,
  selectJobs,
  shardRuntimeGroup,
  shardTestsByRuntimeClass,
  verifyResults,
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2)
  if (argv.includes('--run-harness-shard')) {
    runShardCli(argv)
  } else if (argv.includes('--run-assembly-contracts')) {
    runAssemblyContractsCli(argv)
  } else if (argv.includes('--verify-gate')) {
    runVerifyGateCli(argv)
  } else if (argv.includes('--audit-coverage')) {
    runAuditCoverageCli(argv)
  } else {
    runPlanCli(argv)
  }
}
