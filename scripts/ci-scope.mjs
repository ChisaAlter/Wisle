#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createChangeSet } from './ci-planner/change-set.mjs'
import { buildUnifiedGraph, computeReverseClosure, createEmptyGraph, addDependencyEdge, addGraphNode } from './ci-planner/repo-graph.mjs'
import { isIgnoredDocPath, resolveImpact } from './ci-planner/impact-resolver.mjs'
import { discoverTestInventory, WINDOWS_TOOLS_CONTRACT_TESTS } from './ci-planner/test-inventory.mjs'
import {
  assertDiscoveredMatchesPlanned,
  assertShardInvariants,
  runHarnessShard,
  shardRuntimeGroup,
  shardTestsByRuntimeClass,
} from './ci-planner/sharding.mjs'
import { auditCoverage, createPlan, formatGithubOutputs, selectJobs, verifyResults } from './ci-planner/index.mjs'

/** @typedef {{ product: boolean, packaging: boolean, harness: boolean, harness_full: boolean, vendor_plugins: boolean, whale_web: boolean, remote: boolean, tools: boolean, motion: boolean, android: boolean }} CiScope */
/** @typedef {Map<string, ReadonlySet<string> | readonly string[]> | Record<string, ReadonlySet<string> | readonly string[]>} HarnessConsumerMap */
/** @typedef {{ manual?: boolean, rootDir?: string, harnessConsumers?: HarnessConsumerMap | null }} SelectChecksOptions */

const DEFAULT_ROOT_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)))
const MAX_TARGETED_HARNESS_PACKAGES = 6
const HARNESS_TARGET_RE = /^packages\/(?:client|host)\/[a-z0-9-]+$/

/** @type {{ loaded: boolean, value: Map<string, Set<string>> | null }} */
const defaultHarnessDepsCache = { loaded: false, value: null }

/**
 * Load non-bundle reverse dependencies of `vendor/deepseek-harness` workspace packages.
 * Returns `null` (fail closed) if the workspace or any manifest cannot be read or parsed.
 * @param {string} [rootDir]
 * @returns {Map<string, Set<string>> | null}
 */
export function loadHarnessReverseDeps(rootDir) {
  const useDefault = rootDir === undefined
  if (useDefault && defaultHarnessDepsCache.loaded) return defaultHarnessDepsCache.value
  const resolvedRoot = useDefault ? DEFAULT_ROOT_DIR : resolve(rootDir)
  const graph = buildUnifiedGraph({ rootDir: resolvedRoot, scanSource: false })
  /** @type {Map<string, Set<string>> | null} */
  let result = null
  if (!graph.broken) {
    result = new Map()
    for (const [dep, consumers] of graph.reverseDeps) {
      if (dep.startsWith('contract:') || dep.startsWith('wisle:') || dep.startsWith('packages/bundle/')) continue
      /** @type {Set<string>} */
      const filtered = new Set()
      for (const consumer of consumers) {
        if (consumer.startsWith('packages/bundle/') || consumer.startsWith('contract:') || consumer.startsWith('wisle:')) continue
        filtered.add(consumer)
      }
      if (filtered.size > 0) result.set(dep, filtered)
    }
  }
  if (useDefault) {
    defaultHarnessDepsCache.loaded = true
    defaultHarnessDepsCache.value = result
  }
  return result
}

/**
 * Build a minimal UnifiedGraph from an injected `HarnessConsumerMap` (for legacy callers/tests).
 * @param {HarnessConsumerMap | null} harnessConsumers
 * @returns {import('./ci-planner/repo-graph.mjs').UnifiedGraph}
 */
function graphFromInjectedConsumers(harnessConsumers) {
  const graph = createEmptyGraph()
  if (harnessConsumers === null) {
    graph.broken = true
    graph.errors.push('injected_null_consumers')
    return graph
  }
  const entries = harnessConsumers instanceof Map
    ? [...harnessConsumers.entries()]
    : Object.entries(harnessConsumers)
  for (const [dep, consumers] of entries) {
    addGraphNode(graph, { id: dep, kind: dep.startsWith('packages/bundle/') ? 'bundle' : 'package' })
    for (const consumer of consumers) {
      addGraphNode(graph, { id: consumer, kind: consumer.startsWith('packages/bundle/') ? 'bundle' : 'package' })
      addDependencyEdge(graph, consumer, dep, 'injected')
    }
  }
  return graph
}

/**
 * Legacy compatibility helper translating unified impact analysis to `CiScope` booleans.
 * Prefer `createPlan(event, snapshot)` for all new workflows and tooling.
 * @param {string[]} paths
 * @param {SelectChecksOptions} [options]
 * @returns {{ scope: CiScope, targetedPackages: string[] }}
 */
function computeLegacyScope(paths, { manual = false, rootDir, harnessConsumers } = {}) {
  if (manual) {
    return {
      scope: {
        product: true,
        packaging: true,
        harness: true,
        harness_full: true,
        vendor_plugins: true,
        whale_web: true,
        remote: true,
        tools: true,
        motion: true,
        android: true,
      },
      targetedPackages: [],
    }
  }

  const graph = harnessConsumers !== undefined
    ? graphFromInjectedConsumers(harnessConsumers)
    : buildUnifiedGraph({ rootDir: rootDir ? resolve(rootDir) : DEFAULT_ROOT_DIR, scanSource: false })

  const changeSet = createChangeSet({ intent: 'pull_request' }, { paths })
  const impact = resolveImpact(changeSet, graph)
  const affectedClientOrHost = impact.affectedPackages.filter((pkg) => HARNESS_TARGET_RE.test(pkg))
  const hasOnlyTargetedLeaves = impact.domains.harness
    && !impact.fallbackFull
    && affectedClientOrHost.length > 0
    && affectedClientOrHost.length === impact.affectedPackages.length
    && affectedClientOrHost.length <= MAX_TARGETED_HARNESS_PACKAGES
    && impact.directPackages.every((pkg) => HARNESS_TARGET_RE.test(pkg))
    && paths.every((p) => isIgnoredDocPath(p) || p.startsWith('vendor/deepseek-harness/packages/client/') || p.startsWith('vendor/deepseek-harness/packages/host/') || !p.startsWith('vendor/deepseek-harness/'))

  const harnessFull = impact.domains.harness && !hasOnlyTargetedLeaves
  return {
    scope: {
      product: impact.domains.product,
      packaging: impact.domains.packaging,
      harness: impact.domains.harness,
      harness_full: harnessFull,
      vendor_plugins: impact.domains.vendorPlugins,
      whale_web: impact.domains.whaleWeb || impact.domains.harness,
      remote: impact.domains.remote,
      tools: impact.domains.tools,
      motion: impact.domains.motion,
      android: impact.domains.android,
    },
    targetedPackages: hasOnlyTargetedLeaves ? affectedClientOrHost : [],
  }
}

/**
 * @param {string[]} paths
 * @param {SelectChecksOptions} [options]
 * @returns {CiScope}
 */
export function selectChecks(paths, options = {}) {
  return computeLegacyScope(paths, options).scope
}

/**
 * @param {string[]} paths
 * @param {SelectChecksOptions} [options]
 * @returns {string}
 */
export function selectHarnessTargets(paths, options = {}) {
  const { scope, targetedPackages } = computeLegacyScope(paths, options)
  if (!scope.harness || scope.harness_full) return ''
  return targetedPackages.join(' ')
}

/**
 * @param {string} raw
 * @returns {string[]}
 */
export function parseTargetedHarnessArgs(raw) {
  const targets = String(raw || '').trim().split(/\s+/).filter(Boolean)
  if (!targets.length) throw new Error('Expected at least one targeted harness package')
  return targets.map((target) => {
    if (!HARNESS_TARGET_RE.test(target)) throw new Error(`Invalid harness target: ${target}`)
    return `${target}/`
  })
}

/**
 * @param {string} baseManifest
 * @param {string} headManifest
 * @returns {boolean}
 */
export function versionChanged(baseManifest, headManifest) {
  return JSON.parse(headManifest).version !== JSON.parse(baseManifest).version
}

/**
 * Explicit event-scope projection (legacy compatibility; P0-2: ordinary `mainPush` no longer forces packaging/harness_full in new `createPlan`).
 * @param {CiScope} scope
 * @param {{ release?: boolean, mainPush?: boolean }} [options]
 */
export function applyEventScope(scope, { release = false } = {}) {
  const result = { ...scope, release: Boolean(release) }
  if (result.release) {
    result.packaging = true
    result.harness = true
    result.harness_full = true
    result.vendor_plugins = true
    result.whale_web = true
    result.remote = true
    result.motion = true
  }
  return result
}

/**
 * @param {CiScope} scope
 * @param {boolean} release
 */
export function applyReleaseScope(scope, release) {
  return applyEventScope(scope, { release })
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
 * Run `--plan` CLI command and emit `$GITHUB_OUTPUT` + optional `--plan-out` JSON file.
 * @param {string[]} argv
 */
function runPlanCli(argv) {
  const platformRaw = readOption(argv, '--platform', 'CI_PLATFORM') || 'all'
  const platform = platformRaw === 'linux' || platformRaw === 'windows' ? platformRaw : 'all'
  const intent = readOption(argv, '--event', 'CI_EVENT_INTENT')
  const baseSha = readOption(argv, '--base', 'BASE_SHA')
  const headSha = readOption(argv, '--head', 'HEAD_SHA') || 'HEAD'
  const planOut = readOption(argv, '--plan-out', 'CI_PLAN_OUT')
  const maxShardsRaw = readOption(argv, '--max-shards', 'CI_MAX_SHARDS')
  const maxShards = maxShardsRaw ? Number.parseInt(maxShardsRaw, 10) : undefined

  const plan = createPlan({
    intent,
    eventName: process.env.GITHUB_EVENT_NAME,
    ref: process.env.GITHUB_REF,
    workflowRef: process.env.GITHUB_WORKFLOW_REF,
    baseSha,
    headSha,
    manual: process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' && !intent,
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
 * Load optional shard execution reports from a directory.
 * @param {string | undefined} reportsDir
 * @returns {import('./ci-planner/sharding.mjs').ShardExecutionReport[] | undefined}
 */
function loadShardReportsDir(reportsDir) {
  if (!reportsDir || !existsSync(reportsDir)) return undefined
  /** @type {import('./ci-planner/sharding.mjs').ShardExecutionReport[]} */
  const reports = []
  for (const name of readdirSync(reportsDir)) {
    if (!name.endsWith('.json') || name.endsWith('.vitest.json')) continue
    reports.push(JSON.parse(readFileSync(join(reportsDir, name), 'utf8')))
  }
  return reports
}

/**
 * Run `--verify-gate` CLI command (strict I-15 fail-closed Gate verification).
 * @param {string[]} argv
 */
function runVerifyGateCli(argv) {
  const platformRaw = readOption(argv, '--platform', 'CI_PLATFORM') || 'all'
  const platform = platformRaw === 'linux' || platformRaw === 'windows' ? platformRaw : 'all'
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
  const verdict = verifyResults(plan, results, { platform, shardReports })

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
  if (argv.includes('--run-targeted-harness')) {
    const targets = parseTargetedHarnessArgs(process.env.HARNESS_TARGETS || '')
    execFileSync(
      process.execPath,
      ['node_modules/pnpm/bin/pnpm.mjs', '--dir', 'vendor/deepseek-harness', 'exec', 'vitest', 'run', '--passWithNoTests', ...targets, '--maxWorkers', '2'],
      { stdio: 'inherit' },
    )
  } else if (argv.includes('--run-harness-shard')) {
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
