import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compareStrings, createChangeSet } from './change-set.mjs'
import { buildUnifiedGraph, loadBaseGraphFromGit, unionGraphs } from './repo-graph.mjs'
import { resolveImpact } from './impact-resolver.mjs'
import { discoverTestInventory, WINDOWS_TOOLS_CONTRACT_TESTS } from './test-inventory.mjs'
import { assertShardInvariants, shardRuntimeGroup, shardTestsByRuntimeClass, toMatrixEntries } from './sharding.mjs'
import { selectJobs, verifyResults } from './gate-verifier.mjs'

/** @typedef {import('./change-set.mjs').PlannerEventInput} PlannerEventInput */
/** @typedef {import('./change-set.mjs').ChangeSet} ChangeSet */
/** @typedef {import('./repo-graph.mjs').UnifiedGraph} UnifiedGraph */
/** @typedef {import('./impact-resolver.mjs').ImpactResolution} ImpactResolution */
/** @typedef {import('./test-inventory.mjs').TestDescriptor} TestDescriptor */
/** @typedef {import('./sharding.mjs').ShardPlan} ShardPlan */
/** @typedef {import('./gate-verifier.mjs').JobPlan} JobPlan */
/** @typedef {import('./gate-verifier.mjs').TargetPlatform} TargetPlatform */

const PLAN_VERSION = 3
const DEFAULT_ROOT_DIR = resolve(fileURLToPath(new URL('../..', import.meta.url)))

/**
 * Determine whether a Windows-supported test should be included under the planned W0/W1/W2 tier.
 * @param {TestDescriptor} test
 * @param {import('./test-inventory.mjs').WindowsTier} tier
 * @param {boolean} inAffected
 * @returns {boolean}
 */
function shouldRunOnWindows(test, tier, inAffected) {
  if (!test.platforms.includes('windows')) return false
  if (test.scope !== 'wisle-shipped') return false
  if (tier === 'W2') {
    const inW2Native = test.windowsTier === 'W0' || test.windowsTier === 'W1'
    return inW2Native || (test.windowsTier === 'W1' && inAffected)
  }
  if (tier === 'W1') return test.windowsTier === 'W0' || (test.windowsTier === 'W1' && inAffected)
  if (tier === 'W0') return test.windowsTier === 'W0'
  return false
}

/**
 * Select Linux and Windows test subsets from the discovered inventory based on ImpactResolution.
 * Guarantees strict monotonicity: wider impact / higher tier is always a superset of narrower impact (I-03).
 * Never schedules pure jsdom `packages/client/*` on Windows PR/main (only W0/W1 native areas on PR/main).
 * @param {readonly TestDescriptor[]} inventory
 * @param {ImpactResolution} impact
 * @param {ChangeSet} changeSet
 * @returns {{ linuxTests: TestDescriptor[], windowsTests: TestDescriptor[], assemblyTests: TestDescriptor[] }}
 */
function selectPlannedTests(inventory, impact, changeSet) {
  const affectedPkgSet = new Set(impact.affectedPackages)
  const assemblySet = new Set(impact.assemblyContracts)
  const isFullLinux = impact.fallbackFull || changeSet.eventIntent === 'nightly' || changeSet.eventIntent === 'release'

  /** @type {TestDescriptor[]} */
  const linuxTests = []
  /** @type {TestDescriptor[]} */
  const windowsTests = []
  /** @type {TestDescriptor[]} */
  const assemblyTests = []

  for (const test of inventory) {
    if (test.owner.startsWith('packages/bundle/')) {
      if (test.scope === 'wisle-shipped' && (isFullLinux || assemblySet.has(test.owner))) {
        assemblyTests.push(test)
      }
      continue
    }

    const inAffected = affectedPkgSet.has(test.owner)
    const runOnLinux = test.platforms.includes('linux')
      && test.scope === 'wisle-shipped'
      && (isFullLinux || (impact.domains.harness && inAffected))
    if (runOnLinux) linuxTests.push(test)
    if (shouldRunOnWindows(test, impact.windowsHarnessTier, inAffected)) windowsTests.push(test)
  }

  return { linuxTests, windowsTests, assemblyTests }
}

/**
 * Build Linux (`ci-core.yml`) JobPlans.
 * @param {ImpactResolution} impact
 * @param {{ linuxSourceShards: ShardPlan[], linuxBuiltShards: ShardPlan[], assemblyTests: TestDescriptor[] }} state
 * @returns {JobPlan[]}
 */
function buildLinuxJobPlans(impact, { linuxSourceShards, linuxBuiltShards, assemblyTests }) {
  const runTools = impact.domains.tools
  const runWorkflowLint = impact.domains.workflowLint || impact.domains.tools
  const runHarnessSource = linuxSourceShards.length > 0
  const runHarnessBuilt = linuxBuiltShards.length > 0
  const runAssembly = impact.assemblyContracts.length > 0 || assemblyTests.length > 0 || impact.domains.harness
  const runWeb = impact.domains.whaleWeb
  const runLinuxUnit = impact.domains.product || impact.domains.vendorPlugins || impact.domains.remote
  const runBuildHarness = runHarnessBuilt || runAssembly || runWeb || runLinuxUnit
  const runAndroid = impact.domains.android

  return [
    { id: 'plan', platform: 'linux', required: true, skipAllowed: false, reason: 'always required', needs: [] },
    { id: 'tools', platform: 'linux', required: runTools, skipAllowed: !runTools, reason: runTools ? 'tools/lint/typecheck/generated affected' : 'no tool-gated paths affected', needs: ['plan'] },
    { id: 'workflow-lint', platform: 'linux', required: runWorkflowLint, skipAllowed: !runWorkflowLint, reason: runWorkflowLint ? 'workflow or tools changed' : 'no workflow/tool paths changed', needs: ['plan'] },
    { id: 'build-harness', platform: 'linux', required: runBuildHarness, skipAllowed: !runBuildHarness, reason: runBuildHarness ? 'built harness/whale-ui required by downstream jobs' : 'no built harness consumers', needs: ['plan'] },
    { id: 'harness-source', platform: 'linux', required: runHarnessSource, skipAllowed: !runHarnessSource, reason: runHarnessSource ? `${linuxSourceShards.length} source shard(s)` : 'no linux-source tests affected', needs: ['plan'], shardIds: linuxSourceShards.map((s) => s.id) },
    { id: 'harness-built', platform: 'linux', required: runHarnessBuilt, skipAllowed: !runHarnessBuilt, reason: runHarnessBuilt ? `${linuxBuiltShards.length} built shard(s)` : 'no linux-built tests affected', needs: ['plan', 'build-harness'], shardIds: linuxBuiltShards.map((s) => s.id) },
    { id: 'harness-assembly', platform: 'linux', required: runAssembly, skipAllowed: !runAssembly, reason: runAssembly ? `assembly contracts: ${impact.assemblyContracts.join(', ') || 'harness'}` : 'no assembly contracts affected', needs: ['plan', 'build-harness'] },
    { id: 'web', platform: 'linux', required: runWeb, skipAllowed: !runWeb, reason: runWeb ? 'web/theme/layout/desktop-chrome affected' : 'no web surfaces affected', needs: ['plan', 'build-harness'] },
    { id: 'linux-unit', platform: 'linux', required: runLinuxUnit, skipAllowed: !runLinuxUnit, reason: runLinuxUnit ? 'product/plugins/remote unit tests affected' : 'no product/plugin/remote paths affected', needs: ['plan', 'build-harness'] },
    { id: 'android', platform: 'linux', required: runAndroid, skipAllowed: !runAndroid, reason: runAndroid ? 'android or whale-ui/token-mirrors affected' : 'no android paths affected', needs: ['plan'] },
  ]
}

/**
 * Build Windows (`ci-windows.yml`) JobPlans.
 * @param {ImpactResolution} impact
 * @param {ShardPlan[]} windowsHarnessShards
 * @returns {JobPlan[]}
 */
function buildWindowsJobPlans(impact, windowsHarnessShards) {
  const runWindowsTools = impact.domains.windowsTools || impact.domains.tools
  const runWindowsDesktop = impact.domains.product || impact.domains.vendorPlugins || impact.domains.remote || impact.domains.motion || impact.domains.packaging
  const runWindowsPackaging = impact.domains.packaging
  const runWindowsHarness = windowsHarnessShards.length > 0
  const windowsHarnessNeedsBuild = windowsHarnessShards.some((s) => s.requiresBuild)
  const runWindowsBuild = runWindowsDesktop || windowsHarnessNeedsBuild || runWindowsPackaging

  return [
    { id: 'plan', platform: 'windows', required: true, skipAllowed: false, reason: 'always required', needs: [] },
    { id: 'windows-tools-contracts', platform: 'windows', required: runWindowsTools, skipAllowed: !runWindowsTools, reason: runWindowsTools ? 'Windows script contracts affected' : 'no Windows tool scripts affected', needs: ['plan'] },
    { id: 'windows-build', platform: 'windows', required: runWindowsBuild, skipAllowed: !runWindowsBuild, reason: runWindowsBuild ? 'Windows harness/whale-ui build required' : 'no Windows build consumers', needs: ['plan'] },
    { id: 'windows-harness', platform: 'windows', required: runWindowsHarness, skipAllowed: !runWindowsHarness, reason: runWindowsHarness ? `${impact.windowsHarnessTier}: ${windowsHarnessShards.length} shard(s)` : 'no Windows harness tests affected', needs: runWindowsBuild ? ['plan', 'windows-build'] : ['plan'], shardIds: windowsHarnessShards.map((s) => s.id) },
    { id: 'windows-unit', platform: 'windows', required: runWindowsDesktop, skipAllowed: !runWindowsDesktop, reason: runWindowsDesktop ? 'desktop/product/plugins/remote/motion/packaging unit tests affected' : 'no desktop product paths affected', needs: ['plan', 'windows-build'] },
    { id: 'windows-electron-qa', platform: 'windows', required: runWindowsDesktop, skipAllowed: !runWindowsDesktop, reason: runWindowsDesktop ? 'desktop/product/plugins/remote/motion/packaging Electron QA affected' : 'no desktop product paths affected', needs: ['plan', 'windows-build'] },
    { id: 'windows-packaging', platform: 'windows', required: runWindowsPackaging, skipAllowed: !runWindowsPackaging, reason: runWindowsPackaging ? 'packaging/installer/launcher smoke affected' : 'no packaging paths affected', needs: ['plan', 'windows-build'] },
  ]
}

/**
 * Build Nightly (`ci-nightly.yml`) JobPlans reconciling all Linux & Windows shards plus desktop/packaging checks.
 * @param {ImpactResolution} impact
 * @param {{
 *   linuxSourceShards: ShardPlan[],
 *   linuxBuiltShards: ShardPlan[],
 *   windowsHarnessShards: ShardPlan[],
 *   assemblyTests: TestDescriptor[],
 * }} shardState
 * @returns {JobPlan[]}
 */
function buildNightlyJobPlans(impact, { linuxSourceShards, linuxBuiltShards, windowsHarnessShards, assemblyTests }) {
  const runLinuxSource = linuxSourceShards.length > 0
  const runLinuxBuilt = linuxBuiltShards.length > 0
  const runAssembly = impact.assemblyContracts.length > 0 || assemblyTests.length > 0 || impact.domains.harness
  const runWindowsHarness = windowsHarnessShards.length > 0

  return [
    { id: 'plan', platform: 'nightly', required: true, skipAllowed: false, reason: 'always required (includes --audit-coverage)', needs: [] },
    { id: 'linux-build', platform: 'nightly', required: true, skipAllowed: false, reason: 'nightly full Linux harness/whale-ui build', needs: ['plan'] },
    { id: 'linux-harness-source', platform: 'nightly', required: runLinuxSource, skipAllowed: !runLinuxSource, reason: runLinuxSource ? `${linuxSourceShards.length} nightly Linux source shard(s)` : 'no linux-source tests planned', needs: ['plan'], shardIds: linuxSourceShards.map((s) => s.id) },
    { id: 'linux-harness-built', platform: 'nightly', required: runLinuxBuilt, skipAllowed: !runLinuxBuilt, reason: runLinuxBuilt ? `${linuxBuiltShards.length} nightly Linux built shard(s)` : 'no linux-built tests planned', needs: ['plan', 'linux-build'], shardIds: linuxBuiltShards.map((s) => s.id) },
    { id: 'harness-assembly', platform: 'nightly', required: runAssembly, skipAllowed: !runAssembly, reason: runAssembly ? `assembly contracts: ${impact.assemblyContracts.join(', ') || 'harness'}` : 'no assembly contracts affected', needs: ['plan', 'linux-build'] },
    { id: 'windows-build', platform: 'nightly', required: true, skipAllowed: false, reason: 'nightly full Windows harness/whale-ui build', needs: ['plan'] },
    { id: 'windows-harness', platform: 'nightly', required: runWindowsHarness, skipAllowed: !runWindowsHarness, reason: runWindowsHarness ? `${impact.windowsHarnessTier}: ${windowsHarnessShards.length} nightly Windows shard(s)` : 'no Windows harness tests planned', needs: ['plan', 'windows-build'], shardIds: windowsHarnessShards.map((s) => s.id) },
    { id: 'linux-desktop', platform: 'nightly', required: true, skipAllowed: false, reason: 'nightly Linux desktop compatibility verification', needs: ['plan', 'linux-build'] },
    { id: 'macos-desktop', platform: 'nightly', required: true, skipAllowed: false, reason: 'nightly macOS desktop compatibility verification', needs: ['plan'] },
    { id: 'windows-packaging-smoke', platform: 'nightly', required: true, skipAllowed: false, reason: 'nightly Windows installer and launcher packaging smoke', needs: ['plan', 'windows-build'] },
  ]
}

/**
 * Build the explicit JobPlan list for both `ci-core.yml` (linux) and `ci-windows.yml` (windows).
 * @param {ImpactResolution} impact
 * @param {{
 *   linuxSourceShards: ShardPlan[],
 *   linuxBuiltShards: ShardPlan[],
 *   windowsHarnessShards: ShardPlan[],
 *   assemblyTests: TestDescriptor[],
 * }} shardState
 * @returns {JobPlan[]}
 */
function buildJobPlans(impact, shardState) {
  return [
    ...buildLinuxJobPlans(impact, shardState),
    ...buildWindowsJobPlans(impact, shardState.windowsHarnessShards),
  ]
}

/**
 * Compute deterministic SHA-256 plan digest (I-01).
 * @param {Record<string, unknown>} payload
 * @returns {string}
 */
function computePlanDigest(payload) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

/**
 * Create a complete, deterministic, auditable ValidationPlan for a repository event & snapshot.
 * @param {PlannerEventInput} [event]
 * @param {{
 *   rootDir?: string,
 *   paths?: readonly string[],
 *   changes?: readonly import('./change-set.mjs').ChangeEntry[],
 *   graph?: UnifiedGraph,
 *   baseGraph?: UnifiedGraph,
 *   inventory?: readonly TestDescriptor[],
 *   testIds?: readonly string[],
 *   durationWeights?: Record<string, number>,
 *   maxShards?: number,
 *   targetShardDurationMs?: number,
 *   scanSource?: boolean,
 *   gitDiffRunner?: (opts: { rootDir: string, baseSha: string, headSha: string }) => { ok: true, entries: import('./change-set.mjs').ChangeEntry[] } | { ok: false, error: string },
 *   loadBaseGraphFn?: (opts: { rootDir: string, baseSha: string }) => UnifiedGraph,
 * }} [snapshot]
 */
export function createPlan(event = {}, snapshot = {}) {
  const rootDir = resolve(snapshot.rootDir || DEFAULT_ROOT_DIR)
  const changeSet = createChangeSet(event, {
    rootDir,
    paths: snapshot.paths,
    changes: snapshot.changes,
    gitDiffRunner: snapshot.gitDiffRunner,
  })

  const targetGraph = snapshot.graph ?? buildUnifiedGraph({ rootDir, scanSource: snapshot.scanSource ?? true })
  const hasDeletionsOrRenames = changeSet.deletedPaths.length > 0 || changeSet.renamedPaths.length > 0
  let unifiedGraph = targetGraph

  if (snapshot.baseGraph) {
    unifiedGraph = unionGraphs(snapshot.baseGraph, targetGraph)
  } else if (hasDeletionsOrRenames && changeSet.baseSha) {
    const touchesHarness = [...changeSet.deletedPaths, ...changeSet.renamedPaths.map((r) => r.oldPath)]
      .some((p) => p.startsWith('vendor/deepseek-harness/'))
    if (touchesHarness) {
      const loader = snapshot.loadBaseGraphFn ?? loadBaseGraphFromGit
      const baseGraph = loader({ rootDir, baseSha: changeSet.baseSha })
      unifiedGraph = unionGraphs(baseGraph, targetGraph)
    }
  }

  const impact = resolveImpact(changeSet, unifiedGraph)
  const inventory = snapshot.inventory
    ? [...snapshot.inventory].sort((a, b) => compareStrings(a.id, b.id))
    : discoverTestInventory({
      rootDir,
      testIds: snapshot.testIds,
      durationWeights: snapshot.durationWeights,
    })

  const { linuxTests, windowsTests, assemblyTests } = selectPlannedTests(inventory, impact, changeSet)

  const defaultMaxShards = changeSet.eventIntent === 'nightly' ? 6 : 4
  const maxShards = snapshot.maxShards ?? defaultMaxShards
  const shardOpts = {
    maxShards,
    targetShardDurationMs: snapshot.targetShardDurationMs,
  }

  // Split Linux tests into linux-source vs linux-built
  const linuxSourceTests = linuxTests.filter((t) => !t.requiresBuild)
  const linuxBuiltTests = linuxTests.filter((t) => t.requiresBuild)
  const linuxSourceShards = shardRuntimeGroup(linuxSourceTests, { ...shardOpts, runtimeClass: 'linux-source' })
  const linuxBuiltShards = shardRuntimeGroup(linuxBuiltTests, { ...shardOpts, runtimeClass: 'linux-built' })

  // Split Windows tests into windows-source vs windows-native (requiresBuild)
  const windowsSourceTests = windowsTests.filter((t) => !t.requiresBuild)
  const windowsNativeTests = windowsTests.filter((t) => t.requiresBuild)
  const windowsSourceShards = shardRuntimeGroup(windowsSourceTests, { ...shardOpts, runtimeClass: 'windows-source' })
  const windowsNativeShards = shardRuntimeGroup(windowsNativeTests, { ...shardOpts, runtimeClass: 'windows-native' })
  const windowsHarnessShards = [...windowsSourceShards, ...windowsNativeShards]

  const shardState = {
    linuxSourceShards,
    linuxBuiltShards,
    windowsHarnessShards,
    assemblyTests,
  }
  const jobs = buildJobPlans(impact, shardState)
  const nightlyJobs = buildNightlyJobPlans(impact, shardState)

  const canonicalBody = {
    planVersion: PLAN_VERSION,
    eventIntent: changeSet.eventIntent,
    baseSha: changeSet.baseSha,
    headSha: changeSet.headSha,
    paths: changeSet.paths,
    deletedPaths: changeSet.deletedPaths,
    renamedPaths: changeSet.renamedPaths,
    includePackaging: Boolean(changeSet.includePackaging),
    fallbackFull: impact.fallbackFull,
    fallbackReasons: impact.fallbackReasons,
    releaseAuthorized: impact.releaseAuthorized,
    domains: impact.domains,
    windowsHarnessTier: impact.windowsHarnessTier,
    directPackages: impact.directPackages,
    affectedPackages: impact.affectedPackages,
    assemblyContracts: impact.assemblyContracts,
    assemblyTestFiles: assemblyTests.map((t) => t.id).sort(compareStrings),
    windowsToolsTests: WINDOWS_TOOLS_CONTRACT_TESTS,
    shards: {
      'linux-source': linuxSourceShards,
      'linux-built': linuxBuiltShards,
      'windows-source': windowsSourceShards,
      'windows-native': windowsNativeShards,
    },
    jobs,
    nightlyJobs,
  }

  return {
    ...canonicalBody,
    planDigest: computePlanDigest(canonicalBody),
    reasons: impact.reasons,
  }
}

/**
 * Format a ValidationPlan into exact single-line `$GITHUB_OUTPUT` key-value pairs
 * matching the contract agreed with `@workflows` (#9 & #13).
 * @param {ReturnType<typeof createPlan>} plan
 * @param {TargetPlatform} [platform]
 * @returns {Record<string, string>}
 */
export function formatGithubOutputs(plan, platform = 'all') {
  const linuxSourceShards = plan.shards['linux-source']
  const linuxBuiltShards = plan.shards['linux-built']
  const windowsHarnessShards = [...plan.shards['windows-source'], ...plan.shards['windows-native']]

  const linuxJobs = selectJobs(plan, 'linux')
  const windowsJobs = selectJobs(plan, 'windows')
  const platformJobs = selectJobs(plan, platform)

  /** @param {JobPlan[]} list @param {string} id */
  const jobRequired = (list, id) => list.some((j) => j.id === id && j.required)
  const windowsHarnessNeedsBuild = windowsHarnessShards.some((s) => s.requiresBuild)
  const runWindowsUnit = jobRequired(windowsJobs, 'windows-unit')
  const runWindowsElectronQa = jobRequired(windowsJobs, 'windows-electron-qa')
  const runWindowsPackaging = jobRequired(windowsJobs, 'windows-packaging')

  return {
    plan_version: String(plan.planVersion),
    event_intent: plan.eventIntent,
    platform,
    plan_digest: plan.planDigest,
    fallback_full: String(plan.fallbackFull),
    fallback_reasons: plan.fallbackReasons.join(','),
    release_authorized: String(plan.releaseAuthorized),
    harness_changed: String(plan.domains.harnessChanged),
    run_tools: String(jobRequired(linuxJobs, 'tools')),
    run_workflow_lint: String(jobRequired(linuxJobs, 'workflow-lint')),
    run_build_harness: String(jobRequired(linuxJobs, 'build-harness')),
    run_harness_source: String(linuxSourceShards.length > 0),
    run_harness_built: String(linuxBuiltShards.length > 0),
    run_assembly_verify: String(jobRequired(linuxJobs, 'harness-assembly')),
    run_web: String(jobRequired(linuxJobs, 'web')),
    run_linux_unit: String(jobRequired(linuxJobs, 'linux-unit')),
    run_android: String(jobRequired(linuxJobs, 'android')),
    run_windows_tools: String(jobRequired(windowsJobs, 'windows-tools-contracts')),
    run_windows_build: String(jobRequired(windowsJobs, 'windows-build')),
    run_windows_harness: String(windowsHarnessShards.length > 0),
    windows_harness_needs_build: String(windowsHarnessNeedsBuild),
    windows_harness_tier: plan.windowsHarnessTier,
    run_windows_unit: String(runWindowsUnit),
    run_windows_electron_qa: String(runWindowsElectronQa),
    run_windows_packaging: String(runWindowsPackaging),
    // Compatibility alias kept equal to run_windows_unit for legacy workflow consumers.
    run_windows_desktop: String(runWindowsUnit),
    run_windows_plugins: String(plan.domains.vendorPlugins || plan.releaseAuthorized),
    run_windows_remote: String(plan.domains.remote),
    run_windows_motion: String(plan.domains.motion),
    run_nightly_full: String(plan.eventIntent === 'nightly'),
    linux_source_shards: JSON.stringify(toMatrixEntries(linuxSourceShards)),
    linux_built_shards: JSON.stringify(toMatrixEntries(linuxBuiltShards)),
    windows_harness_shards: JSON.stringify(toMatrixEntries(windowsHarnessShards)),
    required_jobs: JSON.stringify([...new Set(platformJobs.filter((j) => j.required).map((j) => j.id))]),
    allowed_skipped_jobs: JSON.stringify([...new Set(platformJobs.filter((j) => !j.required && j.skipAllowed).map((j) => j.id))]),
  }
}

/**
 * Nightly coverage & impact-analysis audit (I-08, I-09):
 * verifies graph health, every discovered test has valid owner + platforms + runtimeClass,
 * and full-matrix sharding satisfies union equivalence & disjointness.
 * @param {{ rootDir?: string, maxShards?: number }} [options]
 */
export function auditCoverage({ rootDir = DEFAULT_ROOT_DIR, maxShards = 6 } = {}) {
  const graph = buildUnifiedGraph({ rootDir, scanSource: true })
  const inventory = discoverTestInventory({ rootDir })
  /** @type {string[]} */
  const errors = []

  if (graph.broken) {
    errors.push(...graph.errors.map((e) => `graph:${e}`))
  }
  if (inventory.length === 0) {
    errors.push('inventory_empty')
  }

  /** @type {string[]} */
  const unknownOwners = []
  /** @type {string[]} */
  const emptyPlatforms = []
  for (const test of inventory) {
    if (!test.owner || test.owner === 'unknown') unknownOwners.push(test.id)
    if (!test.platforms.length) emptyPlatforms.push(test.id)
  }
  if (unknownOwners.length) errors.push(`unknown_owners:${unknownOwners.slice(0, 5).join(',')}`)
  if (emptyPlatforms.length) errors.push(`empty_platforms:${emptyPlatforms.slice(0, 5).join(',')}`)

  const sharded = shardTestsByRuntimeClass(inventory, { maxShards })
  for (const [rc, shards] of Object.entries(sharded)) {
    const subset = inventory.filter((t) => t.runtimeClass === rc)
    try {
      assertShardInvariants(subset, shards)
    } catch (err) {
      errors.push(`shard_invariant:${rc}:${err instanceof Error ? err.message : String(err)}`)
    }
  }

  return {
    ok: errors.length === 0,
    totalPackages: [...graph.nodes.values()].filter((n) => n.kind !== 'contract' && n.kind !== 'wisle').length,
    totalTests: inventory.length,
    byRuntimeClass: {
      'linux-source': inventory.filter((t) => t.runtimeClass === 'linux-source').length,
      'linux-built': inventory.filter((t) => t.runtimeClass === 'linux-built').length,
      'windows-source': inventory.filter((t) => t.runtimeClass === 'windows-source').length,
      'windows-native': inventory.filter((t) => t.runtimeClass === 'windows-native').length,
    },
    errors,
  }
}

export { selectJobs, verifyResults }
