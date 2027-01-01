import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as ciScopeModule from './ci-scope.mjs'
import {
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
  versionChanged,
} from './ci-scope.mjs'
import { addDependencyEdge, addGraphNode, createEmptyGraph, loadBaseGraphFromGit, unionGraphs } from './ci-planner/repo-graph.mjs'
import { parseGitNameStatusZ, resolveEventIntent } from './ci-planner/change-set.mjs'
import { BUILT_REQUIRED_SPECS, WHALE_UI_REQUIRED_SPECS, WINDOWS_W0_SPECS, classifyTestFile } from './ci-planner/test-inventory.mjs'
import { chunkFilesForArgv, parseVitestJsonReport } from './ci-planner/sharding.mjs'

/**
 * Helper to build a synthetic UnifiedGraph for pure unit tests.
 * @param {{
 *   nodes: { id: string, kind?: 'package' | 'bundle' | 'app' | 'vendor' | 'contract' | 'wisle', npmName?: string }[],
 *   edges?: [string, string, string?][],
 * }} spec
 */
function makeSyntheticGraph({ nodes, edges = [] }) {
  const g = createEmptyGraph()
  for (const n of nodes) {
    addGraphNode(g, { id: n.id, kind: n.kind ?? 'package', npmName: n.npmName })
  }
  for (const [consumer, dep, kind = 'package-dep'] of edges) {
    addDependencyEdge(g, consumer, dep, kind)
  }
  return g
}

test('I-01: identical source, event, base, and policy inputs produce identical plan & digest regardless of path order', () => {
  const pathsA = [
    'vendor/deepseek-harness/packages/client/ui-diff/src/index.ts',
    'src/main/update.js',
    'vendor/deepseek-harness/packages/shell/pwsh-local/src/index.ts',
  ]
  const pathsB = [...pathsA].reverse()

  const plan1 = createPlan({ intent: 'pull_request', baseSha: 'abc1234', headSha: 'def5678' }, { paths: pathsA })
  const plan2 = createPlan({ intent: 'pull_request', baseSha: 'abc1234', headSha: 'def5678' }, { paths: pathsB })

  assert.equal(plan1.planDigest, plan2.planDigest)
  assert.deepEqual(plan1, plan2)
  assert.match(plan1.planDigest, /^[0-9a-f]{64}$/)
})

test('I-02: reverse closure handles chains, cycles, diamonds, and 1-hop devDependencies cleanly', () => {
  const g = makeSyntheticGraph({
    nodes: [
      { id: 'packages/core/a' },
      { id: 'packages/core/b' },
      { id: 'packages/core/c' },
      { id: 'packages/core/d' },
      { id: 'packages/core/cycle-1' },
      { id: 'packages/core/cycle-2' },
      { id: 'packages/core/cycle-consumer' },
      { id: 'packages/core/dev-only-consumer' },
      { id: 'packages/core/downstream-of-dev' },
    ],
    edges: [
      // Diamond: a -> b, a -> c, b -> d, c -> d
      ['packages/core/b', 'packages/core/a', 'package-dep'],
      ['packages/core/c', 'packages/core/a', 'package-dep'],
      ['packages/core/d', 'packages/core/b', 'package-dep'],
      ['packages/core/d', 'packages/core/c', 'package-dep'],
      // Cycle: cycle-1 <-> cycle-2 -> cycle-consumer
      ['packages/core/cycle-2', 'packages/core/cycle-1', 'package-dep'],
      ['packages/core/cycle-1', 'packages/core/cycle-2', 'package-dep'],
      ['packages/core/cycle-consumer', 'packages/core/cycle-2', 'static-import'],
      // Dev-only edge: dev-only-consumer tests `a`, downstream-of-dev depends on dev-only-consumer
      ['packages/core/dev-only-consumer', 'packages/core/a', 'package-dev-dep'],
      ['packages/core/downstream-of-dev', 'packages/core/dev-only-consumer', 'package-dep'],
    ],
  })

  const diamond = computeReverseClosure(g, ['packages/core/a'])
  assert.deepEqual(diamond.affectedPackages, [
    'packages/core/a',
    'packages/core/b',
    'packages/core/c',
    'packages/core/d',
    'packages/core/dev-only-consumer',
  ])
  assert.equal(diamond.affectedPackages.includes('packages/core/downstream-of-dev'), false)

  const cycle = computeReverseClosure(g, ['packages/core/cycle-1'])
  assert.deepEqual(cycle.affectedPackages, [
    'packages/core/cycle-1',
    'packages/core/cycle-2',
    'packages/core/cycle-consumer',
  ])
})

test('I-03: monotonicity — adding changed paths never drops required jobs, packages, contracts, or tests', () => {
  const samplePaths = [
    'docs/features/remote.md',
    'src/main/update.js',
    'vendor/deepseek-harness/packages/client/ui-diff/src/index.ts',
    'vendor/deepseek-harness/packages/shell/pwsh-local/src/index.ts',
    'vendor/deepseek-harness/packages/client/ui-theme/src/styles/design-platform.css',
    'vendor/dsh-whale/src/client/index.tsx',
    'mobile/android/app/build.gradle.kts',
    'scripts/after-pack.js',
  ]

  /** @param {ReturnType<typeof createPlan>} plan */
  const extractSets = (plan) => ({
    linuxJobs: new Set(selectJobs(plan, 'linux').filter((j) => j.required).map((j) => j.id)),
    windowsJobs: new Set(selectJobs(plan, 'windows').filter((j) => j.required).map((j) => j.id)),
    affectedPackages: new Set(plan.affectedPackages),
    assemblyContracts: new Set(plan.assemblyContracts),
    linuxTests: new Set([...plan.shards['linux-source'], ...plan.shards['linux-built']].flatMap((s) => s.testIds)),
    windowsTests: new Set([...plan.shards['windows-source'], ...plan.shards['windows-native']].flatMap((s) => s.testIds)),
  })

  const cachedGraph = buildUnifiedGraph({ rootDir: process.cwd(), scanSource: true })
  const cachedInventory = discoverTestInventory({ rootDir: process.cwd() })

  for (let i = 0; i < samplePaths.length; i += 1) {
    const basePaths = [samplePaths[i]]
    const baseSets = extractSets(createPlan({ intent: 'pull_request' }, { paths: basePaths, graph: cachedGraph, inventory: cachedInventory }))
    for (let j = 0; j < samplePaths.length; j += 1) {
      if (i === j) continue
      const expandedSets = extractSets(createPlan({ intent: 'pull_request' }, { paths: [samplePaths[i], samplePaths[j]], graph: cachedGraph, inventory: cachedInventory }))
      for (const [key, prevSet] of Object.entries(baseSets)) {
        const nextSet = expandedSets[/** @type {keyof typeof expandedSets} */ (key)]
        for (const elem of prevSet) {
          assert.ok(nextSet.has(elem), `Monotonicity violated for ${key}: adding ${samplePaths[j]} to ${samplePaths[i]} dropped ${elem}`)
        }
      }
    }
  }
})

test('I-04: deletions and renames use baseGraph ∪ targetGraph so deleted consumer edges are never lost', () => {
  const baseGraph = makeSyntheticGraph({
    nodes: [
      { id: 'packages/core/shared-util', npmName: '@dsh/shared-util' },
      { id: 'packages/host/consumer-a', npmName: '@dsh/consumer-a' },
      { id: 'packages/bundle/web-app', kind: 'bundle' },
    ],
    edges: [
      ['packages/host/consumer-a', 'packages/core/shared-util', 'package-dep'],
      ['packages/bundle/web-app', 'packages/host/consumer-a', 'package-dep'],
    ],
  })
  // Target graph no longer contains deleted shared-util or its edge!
  const targetGraph = makeSyntheticGraph({
    nodes: [
      { id: 'packages/host/consumer-a', npmName: '@dsh/consumer-a' },
      { id: 'packages/bundle/web-app', kind: 'bundle' },
    ],
    edges: [
      ['packages/bundle/web-app', 'packages/host/consumer-a', 'package-dep'],
    ],
  })

  const merged = unionGraphs(baseGraph, targetGraph)
  const closure = computeReverseClosure(merged, ['packages/core/shared-util'])
  assert.ok(closure.affectedPackages.includes('packages/host/consumer-a'))
  assert.ok(closure.affectedBundles.includes('packages/bundle/web-app'))

  const plan = createPlan(
    { intent: 'pull_request', baseSha: '1111111', headSha: '2222222' },
    {
      changes: [{ status: 'D', path: 'vendor/deepseek-harness/packages/core/shared-util/package.json' }],
      graph: targetGraph,
      baseGraph,
      testIds: [
        'packages/host/consumer-a/tests/consumer.spec.ts',
        'packages/bundle/web-app/tests/web-app.spec.ts',
      ],
    },
  )
  assert.ok(plan.affectedPackages.includes('packages/host/consumer-a'))
  assert.ok(plan.assemblyContracts.includes('packages/bundle/web-app'))
  assert.ok(plan.shards['linux-source'].flatMap((s) => s.testIds).includes('packages/host/consumer-a/tests/consumer.spec.ts'))
  assert.equal(plan.windowsHarnessTier, 'W1')
})

test('I-04 (real git): deleting a shared harness package recovers consumer edges from base commit via git', () => {
  const tmpRepo = mkdtempSync(join(tmpdir(), 'wisle-planner-git-'))
  try {
    const runGit = (args) => execFileSync('git', args, { cwd: tmpRepo, encoding: 'utf8' }).trim()
    runGit(['init'])
    runGit(['config', 'user.email', 'test@wisle.local'])
    runGit(['config', 'user.name', 'Wisle Test'])

    const pkgShared = join(tmpRepo, 'vendor', 'deepseek-harness', 'packages', 'core', 'shared-x')
    const pkgConsumer = join(tmpRepo, 'vendor', 'deepseek-harness', 'packages', 'host', 'consumer-x')
    mkdirSync(join(pkgShared, 'src'), { recursive: true })
    mkdirSync(join(pkgConsumer, 'tests'), { recursive: true })
    writeFileSync(join(pkgShared, 'package.json'), JSON.stringify({ name: '@test/shared-x' }))
    writeFileSync(join(pkgConsumer, 'package.json'), JSON.stringify({ name: '@test/consumer-x', dependencies: { '@test/shared-x': 'workspace:*' } }))
    writeFileSync(join(pkgConsumer, 'tests', 'c.spec.ts'), 'export {}\n')
    runGit(['add', '.'])
    runGit(['commit', '-m', 'base'])
    const baseSha = runGit(['rev-parse', 'HEAD'])

    // Delete shared-x and remove it from consumer-x package.json in HEAD
    rmSync(pkgShared, { recursive: true, force: true })
    writeFileSync(join(pkgConsumer, 'package.json'), JSON.stringify({ name: '@test/consumer-x' }))
    runGit(['add', '-A'])
    runGit(['commit', '-m', 'delete shared-x'])
    const headSha = runGit(['rev-parse', 'HEAD'])

    const baseGraph = loadBaseGraphFromGit({ rootDir: tmpRepo, baseSha })
    assert.equal(baseGraph.broken, false)
    const plan = createPlan({ intent: 'pull_request', baseSha, headSha }, { rootDir: tmpRepo })
    assert.ok(plan.deletedPaths.includes('vendor/deepseek-harness/packages/core/shared-x/package.json'))
    assert.ok(plan.affectedPackages.includes('packages/host/consumer-x'))
    assert.ok(plan.shards['linux-source'].flatMap((s) => s.testIds).includes('packages/host/consumer-x/tests/c.spec.ts'))
  } finally {
    rmSync(tmpRepo, { recursive: true, force: true })
  }
})

test('I-05: fail-closed fallback expands to full relevant platforms INCLUDING Windows without authorizing release', () => {
  const fallbackCases = [
    ['unknown path', { intent: 'pull_request' }, { paths: ['mystery-top-level/foo.bin'] }],
    ['missing base SHA', { intent: 'pull_request', baseSha: '' }, {}],
    ['all-zero base SHA', { intent: 'pull_request', baseSha: '0000000000000000000000000000000000000000' }, {}],
    ['git diff failure', { intent: 'pull_request', baseSha: 'abc1234' }, { gitDiffRunner: () => ({ ok: false, error: 'bad object' }) }],
    ['root lockfile edit', { intent: 'pull_request' }, { paths: ['package-lock.json'] }],
    ['harness vitest config edit', { intent: 'pull_request' }, { paths: ['vendor/deepseek-harness/vitest.config.ts'] }],
    ['harness tsconfig edit', { intent: 'pull_request' }, { paths: ['vendor/deepseek-harness/tsconfig.base.json'] }],
    ['planner self-edit (ci-scope)', { intent: 'pull_request' }, { paths: ['scripts/ci-scope.mjs'] }],
    ['planner self-edit (internal)', { intent: 'pull_request' }, { paths: ['scripts/ci-planner/sharding.mjs'] }],
    ['broken repository graph', { intent: 'pull_request' }, {
      paths: ['vendor/deepseek-harness/packages/client/ui-diff/src/index.ts'],
      graph: { ...createEmptyGraph(), broken: true, errors: ['corrupt_manifest'] },
    }],
  ]

  for (const [label, event, snapshot] of fallbackCases) {
    const plan = createPlan(event, snapshot)
    const out = formatGithubOutputs(plan, 'all')
    assert.equal(plan.fallbackFull, true, `${label} must trigger fallbackFull`)
    assert.ok(plan.fallbackReasons.length > 0, `${label} must record fallbackReasons`)
    assert.equal(plan.windowsHarnessTier, 'W2', `${label} fallback must include Windows W2`)
    assert.equal(plan.planVersion, 3, `${label} must emit planVersion 3`)
    assert.equal(out.run_windows_tools, 'true', `${label} fallback must include Windows tools contracts`)
    assert.equal(out.run_windows_unit, 'true', `${label} fallback must include windows-unit`)
    assert.equal(out.run_windows_electron_qa, 'true', `${label} fallback must include windows-electron-qa`)
    assert.equal(out.run_windows_desktop, 'true', `${label} fallback must include Windows desktop alias`)
    assert.equal(out.run_linux_unit, 'true', `${label} fallback must include linux-unit`)
    assert.equal(out.run_windows_harness, 'true', `${label} fallback must include Windows harness`)
    assert.equal(out.run_harness_source, 'true', `${label} fallback must include Linux harness`)
    assert.equal(out.release_authorized, 'false', `${label} fallback must NEVER authorize formal release`)
  }
})

test('I-06: bundle-only consumers become explicit assembly verification contracts without exploding unrelated packages', () => {
  const g = makeSyntheticGraph({
    nodes: [
      { id: 'packages/client/ui-leaf-only' },
      { id: 'packages/client/ui-unrelated' },
      { id: 'packages/bundle/web-app', kind: 'bundle' },
    ],
    edges: [
      ['packages/bundle/web-app', 'packages/client/ui-leaf-only', 'bundle-patch'],
      ['packages/bundle/web-app', 'packages/client/ui-unrelated', 'bundle-patch'],
    ],
  })

  const plan = createPlan(
    { intent: 'pull_request' },
    {
      paths: ['vendor/deepseek-harness/packages/client/ui-leaf-only/src/index.ts'],
      graph: g,
      testIds: [
        'packages/client/ui-leaf-only/tests/leaf.spec.ts',
        'packages/client/ui-unrelated/tests/unrelated.spec.ts',
        'packages/bundle/web-app/tests/web-app.spec.ts',
      ],
    },
  )

  assert.deepEqual(plan.affectedPackages, ['packages/client/ui-leaf-only'])
  assert.deepEqual(plan.assemblyContracts, ['packages/bundle/web-app'])
  assert.deepEqual(plan.assemblyTestFiles, ['packages/bundle/web-app/tests/web-app.spec.ts'])
  assert.deepEqual(plan.shards['linux-source'].flatMap((s) => s.testIds), ['packages/client/ui-leaf-only/tests/leaf.spec.ts'])
  assert.equal(formatGithubOutputs(plan, 'linux').run_assembly_verify, 'true')
})

test('I-07: Cordis service/inject, dynamic plugin registries, and ui-theme token-mirrors propagate across packages and Wisle products', () => {
  // 1. Real repo Cordis dsh.client.inject & service edges
  const realGraph = buildUnifiedGraph({ rootDir: process.cwd(), scanSource: true })
  assert.equal(realGraph.broken, false)

  // ui-theme -> bounded UI closure (<100 pkgs, <600 Linux files, Windows W0 <20 files)
  // + token-mirrors -> src/shared, mobile/web, src/whale-ui -> android + web + motion + tools
  const themePlan = createPlan(
    { intent: 'pull_request' },
    {
      paths: ['vendor/deepseek-harness/packages/client/ui-theme/src/styles/design-platform.css'],
      graph: realGraph,
    },
  )
  const themeOut = formatGithubOutputs(themePlan, 'all')
  const themeLinuxCount = [...themePlan.shards['linux-source'], ...themePlan.shards['linux-built']].reduce((a, s) => a + s.count, 0)
  const themeWinCount = [...themePlan.shards['windows-source'], ...themePlan.shards['windows-native']].reduce((a, s) => a + s.count, 0)
  assert.ok(themePlan.assemblyContracts.includes('contract:token-mirrors'))
  assert.ok(themePlan.affectedPackages.length > 5 && themePlan.affectedPackages.length < 100, `ui-theme fan-out must stay bounded, got ${themePlan.affectedPackages.length}`)
  assert.ok(themeLinuxCount > 10 && themeLinuxCount < 600, `ui-theme Linux test count must stay bounded, got ${themeLinuxCount}`)
  assert.equal(themePlan.windowsHarnessTier, 'W0', 'pure CSS/theme edit must stay Windows W0 smoke')
  assert.ok(themeWinCount > 0 && themeWinCount < 20, `ui-theme Windows test count must stay <20, got ${themeWinCount}`)
  assert.equal(themeOut.run_tools, 'true')
  assert.equal(themeOut.run_web, 'true')
  assert.equal(themeOut.run_android, 'true')
  assert.equal(themeOut.run_windows_motion, 'true')
  assert.equal(themeOut.run_windows_remote, 'true')

  // 2. Synthetic Cordis service provide <-> inject propagation
  const tmpDir = mkdtempSync(join(tmpdir(), 'wisle-cordis-graph-'))
  try {
    const provDir = join(tmpDir, 'vendor', 'deepseek-harness', 'packages', 'core', 'svc-provider', 'src')
    const consDir = join(tmpDir, 'vendor', 'deepseek-harness', 'packages', 'client', 'svc-consumer', 'src', 'client')
    mkdirSync(provDir, { recursive: true })
    mkdirSync(consDir, { recursive: true })
    writeFileSync(join(tmpDir, 'vendor', 'deepseek-harness', 'packages', 'core', 'svc-provider', 'package.json'), JSON.stringify({ name: '@test/svc-provider' }))
    writeFileSync(join(provDir, 'index.ts'), "export function apply(ctx) { ctx.provide('customTelemetry', {}) }\n")
    writeFileSync(join(tmpDir, 'vendor', 'deepseek-harness', 'packages', 'client', 'svc-consumer', 'package.json'), JSON.stringify({ name: '@test/svc-consumer' }))
    writeFileSync(join(consDir, 'index.ts'), "export const inject = ['customTelemetry']\n")

    const g = buildUnifiedGraph({ rootDir: tmpDir, scanSource: true })
    const closure = computeReverseClosure(g, ['packages/core/svc-provider'])
    assert.ok(closure.affectedPackages.includes('packages/client/svc-consumer'))
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }

  // 3. Dynamic plugin registry change -> client-catalog & desktop-plugin-loading contracts
  const registryPlan = createPlan(
    { intent: 'pull_request' },
    { paths: ['vendor/deepseek-harness/packages/bundle/web-app/cordis.patch.yml'], graph: realGraph },
  )
  assert.ok(registryPlan.assemblyContracts.includes('contract:client-catalog'))
  assert.ok(registryPlan.assemblyContracts.includes('contract:desktop-plugin-loading'))
  assert.ok(registryPlan.assemblyContracts.includes('packages/bundle/web-app'))
})

test('I-08: real repo test inventory classifies every spec with owner, platforms, and empirical requiresBuild boundaries', () => {
  const audit = auditCoverage()
  assert.equal(audit.ok, true, `Coverage audit failed: ${audit.errors.join('; ')}`)
  assert.ok(audit.totalPackages >= 450)
  assert.ok(audit.totalTests >= 3500)

  const inventory = discoverTestInventory()
  const byId = new Map(inventory.map((t) => [t.id, t]))

  // Empirical Phase 1 & Phase 2 audits (#11, #28): 4 built-bundle client specs + native-windows MUST be requiresBuild: true
  assert.ok(BUILT_REQUIRED_SPECS.has('packages/client/ui-trajectory/tests/client-bundle.client.spec.ts'))
  for (const id of BUILT_REQUIRED_SPECS) {
    const desc = byId.get(id)
    assert.ok(desc, `Expected discovered built-required spec: ${id}`)
    assert.equal(desc.requiresBuild, true, `${id} must require build`)
  }
  // linux-execve.spec.ts is Linux-only (must not be scheduled on Windows)
  const linuxExecve = byId.get('packages/subprocess/subprocess-local/tests/linux-execve.spec.ts')
  assert.ok(linuxExecve)
  assert.deepEqual(linuxExecve.platforms, ['linux'])
  assert.equal(linuxExecve.windowsTier, 'none')
  // 2 Whale UI runtime host specs MUST require build + prepare:whale-ui
  for (const id of WHALE_UI_REQUIRED_SPECS) {
    const desc = byId.get(id)
    assert.ok(desc, `Expected discovered Whale UI spec: ${id}`)
    assert.equal(desc.requiresBuild, true)
    assert.equal(desc.requiresWhaleUi, true)
    assert.equal(desc.runtimeClass, 'linux-built')
  }
  // native-windows.spec.ts MUST be windows-native (requiresBuild: true, W0)
  const nativeWin = byId.get('packages/subprocess/subprocess-local/tests/native-windows.spec.ts')
  assert.ok(nativeWin)
  assert.equal(nativeWin.requiresBuild, true)
  assert.equal(nativeWin.runtimeClass, 'windows-native')
  assert.equal(nativeWin.windowsTier, 'W0')
  assert.deepEqual(nativeWin.platforms, ['windows'])

  // Windows PR/main/nightly NEVER runs pure jsdom packages/client/* specs, and fallback_full/nightly
  // schedules ONLY Wisle-shipped suites (~1,400-1,800 Linux, ZERO scripts/*.spec.ts or website/tests/*;
  // Windows W2 schedules only W0 ∪ W1 < 450 files).
  const nightlyPlan = createPlan({ intent: 'nightly' })
  const allNightlyLinux = [...nightlyPlan.shards['linux-source'], ...nightlyPlan.shards['linux-built']].flatMap((s) => s.testIds)
  const allWindowsPlanned = [...nightlyPlan.shards['windows-source'], ...nightlyPlan.shards['windows-native']].flatMap((s) => s.testIds)
  assert.ok(allNightlyLinux.length >= 1400 && allNightlyLinux.length <= 1850, `Expected wisle-shipped Linux count in 1400..1850, got ${allNightlyLinux.length}`)
  assert.equal(allNightlyLinux.some((id) => id.startsWith('scripts/') || id.startsWith('website/')), false, 'upstream-only repo-policy/website specs must not run in Wisle full gates')
  assert.ok(allWindowsPlanned.length >= 150 && allWindowsPlanned.length < 450, `Expected Windows W2 W0∪W1 count in 150..450, got ${allWindowsPlanned.length}`)
  const expectedWindowsW0W1 = inventory.filter((t) => (
    t.scope === 'wisle-shipped'
    && !t.owner.startsWith('packages/bundle/')
    && t.platforms.includes('windows')
    && (t.windowsTier === 'W0' || t.windowsTier === 'W1')
  )).map((t) => t.id).sort()
  assert.deepEqual([...new Set(allWindowsPlanned)].sort(), expectedWindowsW0W1, 'Windows W2 must stay exactly W0 ∪ W1 of wisle-shipped')
  assert.equal(allWindowsPlanned.some((id) => id.startsWith('packages/client/')), false)

  const fallbackPlan = createPlan({ intent: 'pull_request', baseSha: '' })
  const fallbackLinux = [...fallbackPlan.shards['linux-source'], ...fallbackPlan.shards['linux-built']].flatMap((s) => s.testIds)
  const fallbackWin = [...fallbackPlan.shards['windows-source'], ...fallbackPlan.shards['windows-native']].flatMap((s) => s.testIds)
  assert.equal(fallbackPlan.fallbackFull, true)
  assert.equal(fallbackLinux.some((id) => id.startsWith('scripts/') || id.startsWith('website/')), false)
  assert.ok(fallbackWin.length < 450, `fallback Windows W2 must stay <450 files, got ${fallbackWin.length}`)
  assert.deepEqual([...new Set(fallbackWin)].sort(), expectedWindowsW0W1, 'fallback Windows W2 must also stay exactly W0 ∪ W1')
  assert.equal(fallbackWin.some((id) => id.startsWith('packages/client/')), false)

  assert.ok(WINDOWS_TOOLS_CONTRACT_TESTS.preBuild.includes('scripts/lib/windows-integrity.test.mjs'))
  assert.ok(WINDOWS_TOOLS_CONTRACT_TESTS.postBuild.includes('scripts/windows-sandbox-revoke.test.mjs'))
})

test('shipped session-reference specs and composer-control-targets E2E are scheduled without widening context scope or W2 subset policy', () => {
  const sessionRefSpecs = [
    'packages/context/session-reference/tests/loader-composition.spec.ts',
    'packages/context/session-reference/tests/session-reference.spec.ts',
  ]
  const inventory = discoverTestInventory({ rootDir: process.cwd() })
  const byId = new Map(inventory.map((t) => [t.id, t]))

  for (const id of sessionRefSpecs) {
    const desc = byId.get(id)
    assert.ok(desc, `expected discovered session-reference spec: ${id}`)
    assert.equal(desc.owner, 'packages/context/session-reference')
    assert.equal(desc.scope, 'wisle-shipped')
    assert.equal(desc.requiresBuild, false)
    assert.equal(desc.runtimeClass, 'linux-source')
    assert.deepEqual(desc.platforms, ['linux', 'windows'])
    assert.equal(desc.windowsTier, 'W1')
  }

  // Only session-reference joins wisle-shipped from packages/context/*; sibling upstream-only context
  // suites and the non-shipped sqlite/spill suites it composes with must stay out of wisle-shipped shards.
  const mustStayUpstreamOwners = [
    'packages/context/agent-instructions',
    'packages/context/file-reference',
    'packages/context/file-reference-local',
    'packages/context/harness-dev-context',
    'packages/context/latest-reminder',
    'packages/context/tmux-context',
    'packages/context/working-directory-context',
    'packages/session-query/session-query-sqlite',
    'packages/spill/spill-local',
  ]
  const nightlyPlan = createPlan({ intent: 'nightly' })
  const nightlyLinux = new Set([...nightlyPlan.shards['linux-source'], ...nightlyPlan.shards['linux-built']].flatMap((s) => s.testIds))
  const nightlyWin = new Set([...nightlyPlan.shards['windows-source'], ...nightlyPlan.shards['windows-native']].flatMap((s) => s.testIds))
  assert.ok(sessionRefSpecs.every((id) => nightlyLinux.has(id)), 'Nightly linux-source must schedule both session-reference specs')
  assert.ok(sessionRefSpecs.every((id) => nightlyWin.has(id)), 'Nightly Windows W0∪W1 must schedule both session-reference specs')
  for (const owner of mustStayUpstreamOwners) {
    const ownerTests = inventory.filter((t) => t.owner === owner)
    assert.ok(ownerTests.length > 0, `expected inventory entries for ${owner}`)
    for (const t of ownerTests) {
      assert.equal(t.scope, 'upstream-only', `${t.id} must remain upstream-only`)
      assert.equal(nightlyLinux.has(t.id), false, `${t.id} must not enter Nightly Linux wisle-shipped shards`)
      assert.equal(nightlyWin.has(t.id), false, `${t.id} must not enter Nightly Windows shards`)
    }
  }

  // Targeted PR/main edits to session-reference source or tests schedule both on Linux and Windows.
  for (const rel of [
    'vendor/deepseek-harness/packages/context/session-reference/src/index.ts',
    'vendor/deepseek-harness/packages/context/session-reference/tests/session-reference.spec.ts',
  ]) {
    const plan = createPlan({ intent: 'pull_request', baseSha: 'abc1234', headSha: 'def5678' }, { paths: [rel] })
    const linuxIds = new Set(plan.shards['linux-source'].flatMap((s) => s.testIds))
    const winIds = new Set([...plan.shards['windows-source'], ...plan.shards['windows-native']].flatMap((s) => s.testIds))
    const out = formatGithubOutputs(plan, 'all')
    assert.equal(plan.fallbackFull, false, `${rel} must be targeted, not fallbackFull`)
    assert.equal(out.run_harness_source, 'true', `${rel} must enable harness-source`)
    assert.equal(out.run_windows_harness, 'true', `${rel} must enable windows-harness`)
    assert.equal(plan.windowsHarnessTier, 'W1', `${rel} must bump Windows tier to W1`)
    assert.ok(sessionRefSpecs.every((id) => linuxIds.has(id)), `${rel} must schedule both session-reference specs on Linux`)
    assert.ok(sessionRefSpecs.every((id) => winIds.has(id)), `${rel} must schedule both session-reference specs on Windows`)
    assert.ok(winIds.size < 30, `targeted session-reference Windows subset must stay small, got ${winIds.size}`)
  }

  // Targeted edits to composer-control-targets.e2e.ts must enable Core's required web job.
  const webPlan = createPlan(
    { intent: 'pull_request', baseSha: 'abc1234', headSha: 'def5678' },
    { paths: ['vendor/deepseek-harness/apps/web/tests/composer-control-targets.e2e.ts'] },
  )
  assert.equal(webPlan.domains.whaleWeb, true)
  assert.equal(formatGithubOutputs(webPlan, 'linux').run_web, 'true')
  assert.ok(selectJobs(webPlan, 'linux').some((j) => j.id === 'web' && j.required), 'web job must be required for composer-control-targets.e2e.ts changes')
})

test('I-09: deterministic LPT sharding guarantees exact union, disjointness, non-empty matrices, and zero double-sharding', () => {
  const synthetic = Array.from({ length: 25 }, (_, i) => classifyTestFile(`packages/core/mod-${i}/tests/t.spec.ts`, {
    durationWeights: { [`packages/core/mod-${i}/tests/t.spec.ts`]: (i + 1) * 15_000 },
  }))

  const shards1 = shardRuntimeGroup(synthetic, { runtimeClass: 'linux-source', maxShards: 4, targetShardDurationMs: 100_000 })
  const shards2 = shardRuntimeGroup(synthetic, { runtimeClass: 'linux-source', maxShards: 4, targetShardDurationMs: 100_000 })
  assert.deepEqual(shards1, shards2)
  assert.equal(shards1.length, 4)
  assertShardInvariants(synthetic, shards1)

  // Verify LPT balanced durations within tight margin
  const durations = shards1.map((s) => s.estimatedDurationMs)
  const spread = Math.max(...durations) - Math.min(...durations)
  assert.ok(spread <= 150_000, `Expected balanced LPT shard durations, got ${JSON.stringify(durations)}`)

  // Verify empty input produces 0 shards cleanly
  assert.deepEqual(shardRuntimeGroup([], { runtimeClass: 'linux-source' }), [])

  // Verify assertShardInvariants catches overlap and missing tests
  assert.throws(
    () => assertShardInvariants(synthetic, [shards1[0], shards1[0]]),
    /Duplicate test ID across shards/,
  )
  assert.throws(
    () => assertShardInvariants(synthetic, [shards1[0]]),
    /Shard union missing/,
  )

  // Verify discovery mismatch guard rejects substring over-inclusion or missing test IDs
  assert.throws(
    () => assertDiscoveredMatchesPlanned(['a.spec.ts'], ['a.spec.ts', 'a-extra.spec.ts']),
    /Shard discovery mismatch/,
  )
  assert.throws(
    () => assertDiscoveredMatchesPlanned(['a.spec.ts', 'b.spec.ts'], ['a.spec.ts']),
    /Shard discovery mismatch/,
  )

  // Verify runHarnessShard invokes Vitest with exact files and ZERO `--shard` flag
  const tmpRoot = mkdtempSync(join(tmpdir(), 'wisle-shard-runner-'))
  try {
    const specRel = 'packages/core/demo/tests/demo.spec.ts'
    const specAbs = join(tmpRoot, 'vendor', 'deepseek-harness', specRel)
    mkdirSync(join(tmpRoot, 'vendor', 'deepseek-harness', 'packages', 'core', 'demo', 'tests'), { recursive: true })
    writeFileSync(specAbs, 'export {}\n')

    const plan = {
      shards: {
        'linux-source': [{
          id: 'linux-source-1',
          index: 1,
          total: 1,
          runtimeClass: /** @type {const} */ ('linux-source'),
          requiresBuild: false,
          count: 1,
          estimatedDurationMs: 1000,
          files: [specRel],
          testIds: [specRel],
        }],
      },
    }
    /** @type {string[]} */
    let capturedArgs = []
    const reportOut = join(tmpRoot, 'report.json')
    const report = runHarnessShard({
      rootDir: tmpRoot,
      plan,
      shardId: 'linux-source-1',
      reportOut,
      spawnFn: /** @type {any} */ ((_cmd, args) => {
        capturedArgs = [...args]
        return { status: 0 }
      }),
    })
    assert.equal(capturedArgs.includes('--shard'), false, 'must NEVER pass --shard with explicit file list')
    assert.ok(capturedArgs.includes(specRel))
    assert.equal(report.exitCode, 0)
    assert.equal(JSON.parse(readFileSync(reportOut, 'utf8')).shardId, 'linux-source-1')

    // Windows 32KB CreateProcessW argv-overflow guard: >32KB of file paths MUST chunk into <16KB batches
    const hugeFiles = Array.from({ length: 650 }, (_, idx) => {
      const rel = `packages/core/batch-pkg-${String(idx).padStart(4, '0')}/tests/long-suite-name-${idx}.spec.ts`
      const abs = join(tmpRoot, 'vendor', 'deepseek-harness', rel)
      mkdirSync(join(tmpRoot, 'vendor', 'deepseek-harness', `packages/core/batch-pkg-${String(idx).padStart(4, '0')}/tests`), { recursive: true })
      writeFileSync(abs, 'export {}\n')
      return rel
    })
    assert.ok(hugeFiles.join(' ').length > 35_000, 'fixture must exceed Windows 32KB CreateProcessW limit')
    const batches = chunkFilesForArgv(hugeFiles)
    assert.ok(batches.length >= 4)
    assert.deepEqual(batches.flat(), hugeFiles)

    const hugePlan = {
      shards: {
        'windows-source': [{
          id: 'windows-source-1',
          index: 1,
          total: 1,
          runtimeClass: /** @type {const} */ ('windows-source'),
          requiresBuild: false,
          count: hugeFiles.length,
          estimatedDurationMs: 1000,
          files: hugeFiles,
          testIds: hugeFiles,
        }],
      },
    }
    /** @type {string[][]} */
    const spawnedArgvs = []
    const hugeReport = runHarnessShard({
      rootDir: tmpRoot,
      plan: hugePlan,
      shardId: 'windows-source-1',
      spawnFn: /** @type {any} */ ((_cmd, args) => {
        spawnedArgvs.push([...args])
        return { status: 0 }
      }),
    })
    assert.ok(spawnedArgvs.length >= 4, `expected >= 4 argv-safe batches, got ${spawnedArgvs.length}`)
    /** @type {string[]} */
    const seenBatchFiles = []
    for (const argv of spawnedArgvs) {
      assert.equal(argv.includes('--shard'), false)
      assert.ok(argv.join(' ').length < 16_384, `spawned argv exceeded 16KB safety ceiling: ${argv.join(' ').length}`)
      seenBatchFiles.push(...argv.filter((a) => a.endsWith('.spec.ts')))
    }
    assert.deepEqual(seenBatchFiles, hugeFiles)
    assert.equal(hugeReport.exitCode, 0)
    assert.equal(hugeReport.executedTestIds.length, hugeFiles.length)
    assert.equal(hugeReport.batches, spawnedArgvs.length)
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
  }

  // Verify shardTestsByRuntimeClass groups mixed runtime classes cleanly
  const mixed = [
    classifyTestFile('packages/client/ui-diff/tests/a.spec.ts'),
    classifyTestFile('packages/client/ui-react/tests/client-bundle.client.spec.ts'),
    classifyTestFile('packages/subprocess/subprocess-local/tests/native-windows.spec.ts'),
    classifyTestFile('packages/sandbox/sandbox-windows-acl/tests/ffi.spec.ts'),
  ]
  const grouped = shardTestsByRuntimeClass(mixed)
  assert.equal(grouped['linux-source'].length, 1)
  assert.equal(grouped['linux-built'].length, 1)
  assert.equal(grouped['windows-source'].length, 1)
  assert.equal(grouped['windows-native'].length, 1)
})

test('I-10 & I-15: Gate verifier fails on missing/cancelled/failed/unexpected-skip jobs and silent shard skips', () => {
  const plan = createPlan(
    { intent: 'pull_request' },
    { paths: ['vendor/deepseek-harness/packages/client/ui-diff/src/index.ts'] },
  )
  const linuxJobs = selectJobs(plan, 'linux')
  const passingNeeds = Object.fromEntries(
    linuxJobs.map((j) => [j.id, { result: j.required ? 'success' : 'skipped' }]),
  )

  // All required success + plan-allowed skips -> PASS
  const okVerdict = verifyResults(plan, passingNeeds, { platform: 'linux' })
  assert.equal(okVerdict.ok, true)

  // Missing required job -> FAIL
  const missingReq = { ...passingNeeds }
  delete missingReq['harness-source']
  const missingVerdict = verifyResults(plan, missingReq, { platform: 'linux' })
  assert.equal(missingVerdict.ok, false)
  assert.ok(missingVerdict.failures.some((f) => f.includes('harness-source') && f.includes('missing')))

  // Cancelled required job -> FAIL
  const cancelledVerdict = verifyResults(plan, { ...passingNeeds, web: { result: 'cancelled' } }, { platform: 'linux' })
  assert.equal(cancelledVerdict.ok, false)

  // Unexpectedly skipped required job -> FAIL
  const skippedReqVerdict = verifyResults(plan, { ...passingNeeds, 'harness-source': { result: 'skipped' } }, { platform: 'linux' })
  assert.equal(skippedReqVerdict.ok, false)

  // Optional job that failed -> FAIL
  const failedOptVerdict = verifyResults(plan, { ...passingNeeds, android: { result: 'failure' } }, { platform: 'linux' })
  assert.equal(failedOptVerdict.ok, false)

  // Unexpected extra job that failed -> FAIL
  const extraFailVerdict = verifyResults(plan, { ...passingNeeds, rogue: { result: 'failure' } }, { platform: 'linux' })
  assert.equal(extraFailVerdict.ok, false)

  // Missing plan -> FAIL
  assert.equal(verifyResults(null, passingNeeds, { platform: 'linux' }).ok, false)

  // I-10: Legitimate OS-capability skipIf sub-case in a cross-platform non-strict spec PASSES
  const shard = plan.shards['linux-source'][0]
  const legitOsSkipVerdict = verifyResults(plan, passingNeeds, {
    platform: 'linux',
    shardReports: [{
      shardId: shard.id,
      runtimeClass: 'linux-source',
      plannedTestIds: shard.testIds,
      discoveredTestIds: shard.testIds,
      executedTestIds: shard.testIds,
      skippedTests: [{ id: `${shard.testIds[0]}::zsh-only case`, file: shard.testIds[0], reason: 'vitest_skipped' }],
      fileStats: Object.fromEntries(shard.testIds.map((id) => [id, { passed: 4, failed: 0, skipped: id === shard.testIds[0] ? 1 : 0 }])),
      passedCount: 12,
      failedCount: 0,
      skippedCount: 1,
      exitCode: 0,
      durationMs: 100,
    }],
  })
  assert.equal(legitOsSkipVerdict.ok, true)

  // I-10: strictAllSkips mode rejects even non-strict skips unless allowlisted
  const strictAllVerdict = verifyResults(plan, passingNeeds, {
    platform: 'linux',
    strictAllSkips: true,
    shardReports: [{
      shardId: shard.id,
      runtimeClass: 'linux-source',
      plannedTestIds: shard.testIds,
      discoveredTestIds: shard.testIds,
      executedTestIds: shard.testIds,
      skippedTests: [{ id: `${shard.testIds[0]}::renders`, file: shard.testIds[0], reason: 'missing_dist' }],
      passedCount: 1,
      failedCount: 0,
      skippedCount: 1,
      exitCode: 0,
      durationMs: 100,
    }],
  })
  assert.equal(strictAllVerdict.ok, false)
  assert.ok(strictAllVerdict.failures.some((f) => f.includes('unapproved_silent_skip')))

  // I-10: ANY skip in strict-no-skip files (BUILT_REQUIRED_SPECS / WHALE_UI_REQUIRED_SPECS / WINDOWS_W0_SPECS) ALWAYS FAILS
  const builtPlan = createPlan(
    { intent: 'pull_request' },
    { paths: ['vendor/deepseek-harness/packages/client/ui-trajectory/src/index.ts'] },
  )
  const builtNeeds = Object.fromEntries(
    selectJobs(builtPlan, 'linux').map((j) => [j.id, { result: j.required ? 'success' : 'skipped' }]),
  )
  const builtShard = builtPlan.shards['linux-built'][0]
  assert.ok(builtShard && builtShard.testIds.includes('packages/client/ui-trajectory/tests/client-bundle.client.spec.ts'))
  const strictBuiltSkipVerdict = verifyResults(builtPlan, builtNeeds, {
    platform: 'linux',
    shardReports: [
      ...builtPlan.shards['linux-source'].map((s) => ({
        shardId: s.id,
        runtimeClass: s.runtimeClass,
        plannedTestIds: s.testIds,
        discoveredTestIds: s.testIds,
        executedTestIds: s.testIds,
        skippedTests: [],
        passedCount: s.testIds.length,
        failedCount: 0,
        skippedCount: 0,
        exitCode: 0,
        durationMs: 50,
      })),
      {
        shardId: builtShard.id,
        runtimeClass: 'linux-built',
        plannedTestIds: builtShard.testIds,
        discoveredTestIds: builtShard.testIds,
        executedTestIds: builtShard.testIds,
        skippedTests: [{
          id: 'packages/client/ui-trajectory/tests/client-bundle.client.spec.ts::loads built bundle',
          file: 'packages/client/ui-trajectory/tests/client-bundle.client.spec.ts',
          reason: 'vitest_skipped',
        }],
        fileStats: {
          'packages/client/ui-trajectory/tests/client-bundle.client.spec.ts': { passed: 0, failed: 0, skipped: 3 },
        },
        passedCount: 1,
        failedCount: 0,
        skippedCount: 3,
        exitCode: 0,
        durationMs: 50,
      },
    ],
  })
  assert.equal(strictBuiltSkipVerdict.ok, false)
  assert.ok(strictBuiltSkipVerdict.failures.some((f) => f.includes('strict_no_skip_violation')))
  assert.ok(strictBuiltSkipVerdict.failures.some((f) => f.includes('built_file_fully_skipped')))
  assert.ok(WINDOWS_W0_SPECS.has('packages/subprocess/subprocess-local/tests/native-windows.spec.ts'))

  const zeroExecVerdict = verifyResults(plan, passingNeeds, {
    platform: 'linux',
    shardReports: [{
      shardId: shard.id,
      runtimeClass: 'linux-source',
      plannedTestIds: shard.testIds,
      discoveredTestIds: shard.testIds,
      executedTestIds: shard.testIds,
      skippedTests: [],
      passedCount: 0,
      failedCount: 0,
      skippedCount: 0,
      exitCode: 0,
      durationMs: 100,
    }],
  })
  assert.equal(zeroExecVerdict.ok, false)
  assert.ok(zeroExecVerdict.failures.some((f) => f.includes('silent_zero_execution')))
})

test('Section 4.2 regression scenarios + P0-2 event intent separation (pull_request, merge_group, main, nightly, release)', () => {
  // 1. Pure docs -> lightweight plan + stable Gate, no product/harness/web/android/windows-desktop
  const docsPlan = createPlan({ intent: 'pull_request' }, { paths: ['docs/features/remote.md'] })
  const docs = formatGithubOutputs(docsPlan, 'all')
  assert.equal(docsPlan.planVersion, 3)
  assert.equal(docs.plan_version, '3')
  assert.equal(docs.run_harness_source, 'false')
  assert.equal(docs.run_web, 'false')
  assert.equal(docs.run_linux_unit, 'false')
  assert.equal(docs.run_windows_unit, 'false')
  assert.equal(docs.run_windows_electron_qa, 'false')
  assert.equal(docs.run_windows_packaging, 'false')
  assert.equal(docs.run_windows_desktop, 'false')
  assert.equal(docs.windows_harness_tier, 'none')
  assert.equal(docs.linux_source_shards, '[]')

  // 2. Single pure leaf package -> targeted linux-source + bundle assembly contract + W0 smoke (P1-3: NO tools/windows-desktop)
  const leaf = createPlan({ intent: 'pull_request' }, { paths: ['vendor/deepseek-harness/packages/client/ui-diff/src/index.ts'] })
  const leafOut = formatGithubOutputs(leaf, 'all')
  assert.deepEqual(leaf.affectedPackages, ['packages/client/ui-diff'])
  assert.equal(leafOut.run_harness_source, 'true')
  assert.equal(leafOut.run_assembly_verify, 'true')
  assert.equal(leafOut.run_web, 'true')
  assert.equal(leafOut.run_linux_unit, 'false', 'pure Harness leaf UI PR must not trigger linux-unit')
  assert.equal(leafOut.windows_harness_tier, 'W0')
  assert.equal(leafOut.run_windows_harness, 'true')
  assert.equal(leafOut.run_tools, 'false', 'pure Harness leaf UI PR must not trigger tools')
  assert.equal(leafOut.run_workflow_lint, 'false', 'pure Harness leaf UI PR must not trigger workflow-lint')
  assert.equal(leafOut.run_windows_tools, 'false', 'pure Harness leaf UI PR must not trigger windows-tools-contracts')
  assert.equal(leafOut.run_windows_unit, 'false', 'pure Harness leaf UI PR must not trigger windows-unit')
  assert.equal(leafOut.run_windows_electron_qa, 'false', 'pure Harness leaf UI PR must not trigger windows-electron-qa')
  assert.equal(leafOut.run_windows_packaging, 'false', 'pure Harness leaf UI PR must not trigger windows-packaging')
  assert.equal(leafOut.run_windows_desktop, 'false', 'pure Harness leaf UI PR must not trigger windows-desktop alias')
  assert.equal(leafOut.run_android, 'false')

  // 2b. P1-3: Non-harness vendor plugins, provenance manifests, harness pin/lock, and src/** STILL trigger tools + unit + electron-qa
  for (const [label, path] of [
    ['vendor plugin (dsh-whale)', 'vendor/dsh-whale/src/client/index.tsx'],
    ['external vendor tree (dsh-acp)', 'dsh-acp/client/client.js'],
    ['harness upstream pin', 'vendor/harness-upstream.json'],
    ['vendor provenance manifest', 'vendor/provenance.json'],
    ['harness root package.json', 'vendor/deepseek-harness/package.json'],
    ['harness pnpm-lock.yaml', 'vendor/deepseek-harness/pnpm-lock.yaml'],
    ['wisle src/**', 'src/main/update.js'],
  ]) {
    const p = createPlan({ intent: 'pull_request' }, { paths: [path] })
    const o = formatGithubOutputs(p, 'all')
    assert.equal(o.run_tools, 'true', `${label} must trigger tools (provenance/lint/typecheck)`)
    assert.equal(o.run_linux_unit, 'true', `${label} must trigger linux-unit`)
    assert.equal(o.run_build_harness, 'true', `${label} must trigger build-harness`)
    assert.equal(o.run_windows_tools, 'true', `${label} must trigger windows-tools-contracts`)
    assert.equal(o.run_windows_unit, 'true', `${label} must trigger windows-unit`)
    assert.equal(o.run_windows_electron_qa, 'true', `${label} must trigger windows-electron-qa`)
    assert.equal(o.run_windows_desktop, 'true', `${label} must trigger windows-desktop alias`)
  }

  // 3. ui-workspace -> bounded transitive closure (<100 pkgs), bundle assembly, minimal Windows impact (<= 25 files), no spurious Android
  const ws = createPlan({ intent: 'pull_request' }, { paths: ['vendor/deepseek-harness/packages/client/ui-workspace/src/index.ts'] })
  const wsWinTests = [...ws.shards['windows-source'], ...ws.shards['windows-native']].flatMap((s) => s.testIds)
  assert.ok(ws.affectedPackages.length >= 10 && ws.affectedPackages.length < 100, `ui-workspace affected count must stay bounded, got ${ws.affectedPackages.length}`)
  assert.ok(ws.affectedPackages.includes('packages/host/directory-picker-auto'))
  assert.ok(wsWinTests.length > 0 && wsWinTests.length < 25, `ui-workspace Windows test count must stay minimal, got ${wsWinTests.length}`)
  assert.ok(ws.assemblyContracts.includes('packages/bundle/web-app'))
  assert.equal(formatGithubOutputs(ws, 'linux').run_android, 'false')

  // 3b. packages/fs/tool-fs -> stays targeted (~13 pkgs, bounded Windows W1)
  const toolFs = createPlan({ intent: 'pull_request' }, { paths: ['vendor/deepseek-harness/packages/fs/tool-fs/src/index.ts'] })
  const toolFsWinTests = [...toolFs.shards['windows-source'], ...toolFs.shards['windows-native']].flatMap((s) => s.testIds)
  assert.ok(toolFs.affectedPackages.length >= 1 && toolFs.affectedPackages.length < 30, `tool-fs affected count must stay targeted, got ${toolFs.affectedPackages.length}`)
  assert.equal(toolFs.windowsHarnessTier, 'W1')
  assert.ok(toolFsWinTests.length > 0 && toolFsWinTests.length < 60, `tool-fs Windows W1 count must stay bounded, got ${toolFsWinTests.length}`)

  // 4. Windows file lock logic -> source + Windows W1 native tests
  const lockPlan = createPlan({ intent: 'pull_request' }, { paths: ['src/shared/file-lock.js'] })
  assert.equal(lockPlan.windowsHarnessTier, 'W1')
  assert.equal(formatGithubOutputs(lockPlan, 'windows').run_windows_harness, 'true')

  // 5. pwsh executor -> Linux source + Windows W1 PowerShell tests
  const pwshPlan = createPlan({ intent: 'pull_request' }, { paths: ['vendor/deepseek-harness/packages/shell/pwsh-local/src/index.ts'] })
  assert.equal(pwshPlan.windowsHarnessTier, 'W1')
  const pwshWinTests = [...pwshPlan.shards['windows-source'], ...pwshPlan.shards['windows-native']].flatMap((s) => s.testIds)
  assert.ok(pwshWinTests.some((t) => t.startsWith('packages/shell/pwsh-local/')))

  // 6. after-pack / release signing script -> packaging + Windows tools contracts
  const packOut = formatGithubOutputs(createPlan({ intent: 'pull_request' }, { paths: ['scripts/after-pack.js'] }), 'all')
  assert.equal(packOut.run_windows_packaging, 'true')
  assert.equal(packOut.run_windows_tools, 'true')
  assert.equal(packOut.release_authorized, 'false')

  // 7. P0-2: ordinary push:main product change runs incremental verification, NO forced packaging, NO release authority
  const mainPlan = createPlan({ eventName: 'push', ref: 'refs/heads/main' }, { paths: ['src/main/update.js'] })
  const mainOut = formatGithubOutputs(mainPlan, 'all')
  assert.equal(mainPlan.eventIntent, 'main')
  assert.equal(mainOut.run_windows_desktop, 'true')
  assert.equal(mainOut.run_windows_packaging, 'false')
  assert.equal(mainOut.release_authorized, 'false')

  // 8. merge_group maps cleanly to incremental pre-merge validation
  const mgPlan = createPlan({ eventName: 'merge_group' }, { paths: ['src/main/update.js'] })
  assert.equal(mgPlan.eventIntent, 'merge_group')
  assert.equal(mgPlan.releaseAuthorized, false)

  // 9. Explicit release intent authorizes formal release + full coverage
  const relPlan = createPlan({ intent: 'release' })
  const relOut = formatGithubOutputs(relPlan, 'all')
  assert.equal(relPlan.releaseAuthorized, true)
  assert.equal(relOut.release_authorized, 'true')
  assert.equal(relOut.run_windows_packaging, 'true')
  assert.equal(relOut.windows_harness_tier, 'W2')

  // 10. Event intent parser & git rename parsing helpers
  assert.equal(resolveEventIntent({ eventName: 'schedule' }), 'nightly')
  assert.equal(resolveEventIntent({ workflowRef: 'org/repo/.github/workflows/build-release.yml@refs/heads/main' }), 'release')
  const parsedDiff = parseGitNameStatusZ('R100\0packages/a.js\0packages/b.js\0D\0old.js\0M\0keep.js\0')
  assert.deepEqual(parsedDiff, [
    { status: 'R', path: 'packages/b.js', oldPath: 'packages/a.js' },
    { status: 'D', path: 'old.js' },
    { status: 'M', path: 'keep.js' },
  ])
  const cs = createChangeSet({ intent: 'pull_request' }, { changes: parsedDiff })
  assert.deepEqual(cs.deletedPaths, ['old.js'])
  assert.deepEqual(cs.renamedPaths, [{ oldPath: 'packages/a.js', newPath: 'packages/b.js' }])
  assert.ok(resolveImpact(cs, createEmptyGraph()).fallbackFull)
})

test('CLI integration: --plan, --verify-gate (pass & fail-closed), --audit-coverage, and compatibility exports', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'wisle-planner-cli-'))
  try {
    const planFile = join(tmpDir, 'plan.json')
    const ghOutFile = join(tmpDir, 'gh-output.txt')
    const planRun = spawnSync(process.execPath, [
      'scripts/ci-scope.mjs',
      '--plan',
      '--platform', 'linux',
      '--event', 'nightly',
      '--plan-out', planFile,
    ], {
      env: { ...process.env, GITHUB_OUTPUT: ghOutFile },
      encoding: 'utf8',
    })
    assert.equal(planRun.status, 0, planRun.stderr)
    const planJson = JSON.parse(readFileSync(planFile, 'utf8'))
    assert.equal(planJson.eventIntent, 'nightly')
    const outText = readFileSync(ghOutFile, 'utf8')
    assert.match(outText, /^harness_changed=true$/m)
    assert.match(outText, /^release_authorized=false$/m)

    // --verify-gate passes when all required linux jobs succeed
    const allPassNeeds = Object.fromEntries(selectJobs(planJson, 'linux').map((j) => [j.id, { result: 'success' }]))
    const gateOk = spawnSync(process.execPath, [
      'scripts/ci-scope.mjs',
      '--verify-gate',
      '--platform', 'linux',
      '--plan', planFile,
    ], {
      env: { ...process.env, RESULTS: JSON.stringify(allPassNeeds) },
      encoding: 'utf8',
    })
    assert.equal(gateOk.status, 0, gateOk.stderr)

    // --verify-gate fails closed when plan file is missing
    const gateMissingPlan = spawnSync(process.execPath, [
      'scripts/ci-scope.mjs',
      '--verify-gate',
      '--platform', 'linux',
      '--plan', join(tmpDir, 'nonexistent.json'),
    ], {
      env: { ...process.env, RESULTS: JSON.stringify(allPassNeeds) },
      encoding: 'utf8',
    })
    assert.equal(gateMissingPlan.status, 1)

    // --audit-coverage succeeds on live repo
    const auditRun = spawnSync(process.execPath, ['scripts/ci-scope.mjs', '--audit-coverage', '--json'], { encoding: 'utf8' })
    assert.equal(auditRun.status, 0, auditRun.stderr)
    assert.equal(JSON.parse(auditRun.stdout).ok, true)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }

  // RF-6 (P1-6): versionChanged stays exported; dead legacy CiScope helpers are physically deleted
  assert.equal(versionChanged('{"version":"0.3.18"}', '{"version":"0.3.19"}'), true)
  for (const removed of ['computeLegacyScope', 'selectChecks', 'selectHarnessTargets', 'applyReleaseScope', 'applyEventScope', 'parseTargetedHarnessArgs', 'loadHarnessReverseDeps']) {
    assert.equal(Object.hasOwn(ciScopeModule, removed), false, `dead legacy export ${removed} must be deleted from scripts/ci-scope.mjs`)
  }
})

test('P0-2: parseVitestJsonReport normalizes Windows drive casing, 8.3 short paths, and symlink/realpath mismatches to canonical relative IDs', () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'wisle-vitest-path-'))
  try {
    // 1. Windows drive-letter case mismatch: D:\a\Wisle\vendor\deepseek-harness\... vs d:/a/Wisle/vendor/deepseek-harness
    const winJsonPath = join(tmpRoot, 'win-vitest.json')
    const strictSpec = 'packages/client/ui-trajectory/tests/client-bundle.client.spec.ts'
    const smokeSpec = 'packages/subprocess/subprocess-local/tests/native-windows.spec.ts'
    writeFileSync(winJsonPath, JSON.stringify({
      testResults: [
        {
          name: `D:\\a\\Wisle\\vendor\\deepseek-harness\\${strictSpec.replace(/\//g, '\\')}`,
          assertionResults: [
            { status: 'skipped', fullName: 'loads built bundle', title: 'loads built bundle', failureMessages: [] },
          ],
        },
        {
          name: `D:\\a\\Wisle\\vendor\\deepseek-harness\\${smokeSpec.replace(/\//g, '\\')}`,
          assertionResults: [
            { status: 'passed', fullName: 'spawns native helper', title: 'spawns native helper', failureMessages: [] },
          ],
        },
      ],
    }))

    const winParsed = parseVitestJsonReport(winJsonPath, 'd:/a/Wisle/vendor/deepseek-harness', { platform: 'win32' })
    assert.deepEqual(winParsed.executedTestIds, [strictSpec, smokeSpec])
    assert.deepEqual(winParsed.fileStats[strictSpec], { passed: 0, failed: 0, skipped: 1 })
    assert.deepEqual(winParsed.fileStats[smokeSpec], { passed: 1, failed: 0, skipped: 0 })
    assert.equal(winParsed.skippedTests.length, 1)
    assert.equal(winParsed.skippedTests[0].file, strictSpec)
    assert.equal(winParsed.skippedTests[0].id, `${strictSpec}::loads built bundle`)

    // Verify canonical IDs wire straight into Gate I-10 strictNoSkipSet & unexecuted_planned_test checks
    const syntheticWinPlan = {
      planDigest: 'test-win-p0-2',
      jobs: [{
        id: 'windows-harness',
        platform: /** @type {const} */ ('windows'),
        required: true,
        skipAllowed: false,
        reason: 'test',
        needs: [],
        shardIds: ['windows-native-1'],
      }],
      shards: {
        'windows-native': [{
          id: 'windows-native-1',
          requiresBuild: true,
          testIds: [strictSpec, smokeSpec],
        }],
      },
    }
    const skipCaught = verifyResults(syntheticWinPlan, { 'windows-harness': { result: 'success' } }, {
      platform: 'windows',
      shardReports: [{
        shardId: 'windows-native-1',
        runtimeClass: 'windows-native',
        plannedTestIds: [strictSpec, smokeSpec],
        discoveredTestIds: [strictSpec, smokeSpec],
        executedTestIds: winParsed.executedTestIds,
        skippedTests: winParsed.skippedTests,
        fileStats: winParsed.fileStats,
        passedCount: winParsed.passedCount,
        failedCount: winParsed.failedCount,
        skippedCount: winParsed.skippedCount,
        exitCode: 0,
        durationMs: 42,
      }],
    })
    assert.equal(skipCaught.ok, false)
    assert.equal(skipCaught.failures.some((f) => f.includes('unexecuted_planned_test')), false, 'canonical relative IDs must match plannedTestIds')
    assert.ok(skipCaught.failures.some((f) => f.includes(`strict_no_skip_violation:windows-native-1:${strictSpec}`)))
    assert.ok(skipCaught.failures.some((f) => f.includes(`built_file_fully_skipped:windows-native-1:${strictSpec}`)))

    // 2. Windows 8.3 short path mismatch via realpathFn (RUNNER~1 -> runneradmin)
    const shortJsonPath = join(tmpRoot, 'win-short-vitest.json')
    writeFileSync(shortJsonPath, JSON.stringify({
      testResults: [{
        name: 'c:\\Users\\runneradmin\\work\\Wisle\\vendor\\deepseek-harness\\packages\\shell\\pwsh-local\\tests\\program.spec.ts',
        assertionResults: [{ status: 'passed', fullName: 'runs pwsh', title: 'runs pwsh' }],
      }],
    }))
    const shortParsed = parseVitestJsonReport(shortJsonPath, 'C:\\Users\\RUNNER~1\\work\\Wisle\\vendor\\deepseek-harness', {
      platform: 'win32',
      realpathFn: (p) => p.replace('RUNNER~1', 'runneradmin'),
    })
    assert.deepEqual(shortParsed.executedTestIds, ['packages/shell/pwsh-local/tests/program.spec.ts'])

    // 3. Real POSIX symlink / realpath mismatch (mirrors macOS /var vs /private/var)
    if (process.platform !== 'win32') {
      const realWorkspace = join(tmpRoot, 'real-repo')
      const realHarness = join(realWorkspace, 'vendor', 'deepseek-harness')
      const specRel = 'packages/client/ui-diff/tests/diff.spec.ts'
      mkdirSync(join(realHarness, 'packages', 'client', 'ui-diff', 'tests'), { recursive: true })
      writeFileSync(join(realHarness, specRel), 'export {}\n')
      const symlinkWorkspace = join(tmpRoot, 'link-repo')
      symlinkSync(realWorkspace, symlinkWorkspace)
      const symlinkHarness = join(symlinkWorkspace, 'vendor', 'deepseek-harness')

      // Case A: harnessDir is symlink path, Vitest JSON emits realpathSync.native path
      const symJsonA = join(tmpRoot, 'sym-a.vitest.json')
      writeFileSync(symJsonA, JSON.stringify({
        testResults: [{
          name: join(realpathSync(realHarness), specRel),
          assertionResults: [{ status: 'passed', fullName: 'renders diff', title: 'renders diff' }],
        }],
      }))
      const parsedA = parseVitestJsonReport(symJsonA, symlinkHarness)
      assert.deepEqual(parsedA.executedTestIds, [specRel])
      assert.deepEqual(parsedA.fileStats[specRel], { passed: 1, failed: 0, skipped: 0 })

      // Case B: harnessDir is real path, Vitest JSON emits symlink path
      const symJsonB = join(tmpRoot, 'sym-b.vitest.json')
      writeFileSync(symJsonB, JSON.stringify({
        testResults: [{
          name: join(symlinkHarness, specRel),
          assertionResults: [{ status: 'passed', fullName: 'renders diff', title: 'renders diff' }],
        }],
      }))
      const parsedB = parseVitestJsonReport(symJsonB, realpathSync(realHarness))
      assert.deepEqual(parsedB.executedTestIds, [specRel])
    }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
  }
})

test('P1-1: Nightly Gate (--verify-gate --platform nightly) enforces all 10 Nightly jobs, Linux+Windows shard reconciliation, and dispatch-only optional skips', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'wisle-nightly-gate-'))
  try {
    const planFile = join(tmpDir, 'ci-plan.json')
    const reportsDir = join(tmpDir, 'shard-reports')
    const nightlyPlan = createPlan({ intent: 'nightly' }, { maxShards: 2 })
    writeFileSync(planFile, `${JSON.stringify(nightlyPlan, null, 2)}\n`, 'utf8')

    const nightlyJobs = selectJobs(nightlyPlan, 'nightly')
    assert.deepEqual(
      nightlyJobs.map((j) => j.id),
      [
        'plan',
        'linux-build',
        'linux-harness-source',
        'linux-harness-built',
        'harness-assembly',
        'windows-build',
        'windows-harness',
        'linux-desktop',
        'macos-desktop',
        'windows-packaging-smoke',
      ],
    )

    const allNightlyShards = [
      ...nightlyPlan.shards['linux-source'],
      ...nightlyPlan.shards['linux-built'],
      ...nightlyPlan.shards['windows-source'],
      ...nightlyPlan.shards['windows-native'],
    ]
    assert.ok(allNightlyShards.length >= 4, 'nightly plan must contain Linux source/built + Windows shards')

    // Write nested shard reports matching `gh run download --pattern "nightly-shard-report-*"`
    for (const shard of allNightlyShards) {
      const shardDir = join(reportsDir, `nightly-shard-report-${shard.id}`)
      mkdirSync(shardDir, { recursive: true })
      writeFileSync(join(shardDir, `${shard.id}.json`), JSON.stringify({
        shardId: shard.id,
        runtimeClass: shard.runtimeClass,
        plannedTestIds: shard.testIds,
        discoveredTestIds: shard.testIds,
        executedTestIds: shard.testIds,
        skippedTests: [],
        fileStats: Object.fromEntries(shard.testIds.map((id) => [id, { passed: 1, failed: 0, skipped: 0 }])),
        passedCount: shard.testIds.length,
        failedCount: 0,
        skippedCount: 0,
        exitCode: 0,
        durationMs: 100,
      }))
    }

    const allOkResults = Object.fromEntries(nightlyJobs.map((j) => [j.id, { result: 'success' }]))
    const runNightlyGate = (results, extraEnv = {}) => spawnSync(process.execPath, [
      'scripts/ci-scope.mjs',
      '--verify-gate',
      '--platform', 'nightly',
      '--plan', planFile,
      '--reports-dir', reportsDir,
    ], {
      env: { ...process.env, RESULTS: JSON.stringify(results), EVENT_NAME: 'schedule', ...extraEnv },
      encoding: 'utf8',
    })

    // 1. All 10 jobs green + all Linux & Windows shard reports reconciled -> PASS
    const passRes = runNightlyGate(allOkResults)
    assert.equal(passRes.status, 0, passRes.stderr)

    // 2. Missing harness-assembly or failed windows-harness -> FAIL
    const missingAssembly = { ...allOkResults }
    delete missingAssembly['harness-assembly']
    assert.equal(runNightlyGate(missingAssembly).status, 1)
    assert.equal(runNightlyGate({ ...allOkResults, 'windows-harness': { result: 'failure' } }).status, 1)

    // 3. Schedule event rejects skipped macos-desktop -> FAIL
    assert.equal(runNightlyGate({ ...allOkResults, 'macos-desktop': { result: 'skipped' } }).status, 1)

    // 4. workflow_dispatch with INCLUDE_MACOS=false allows skipped macos-desktop -> PASS
    const dispatchOk = runNightlyGate(
      { ...allOkResults, 'macos-desktop': { result: 'skipped' } },
      { EVENT_NAME: 'workflow_dispatch', INCLUDE_LINUX: 'true', INCLUDE_MACOS: 'false', INCLUDE_PACKAGING: 'true' },
    )
    assert.equal(dispatchOk.status, 0, dispatchOk.stderr)

    // 5. workflow_dispatch NEVER allows skipping non-optional jobs like windows-harness -> FAIL
    const dispatchBadSkip = runNightlyGate(
      { ...allOkResults, 'windows-harness': { result: 'skipped' } },
      { EVENT_NAME: 'workflow_dispatch', INCLUDE_LINUX: 'false', INCLUDE_MACOS: 'false', INCLUDE_PACKAGING: 'false' },
    )
    assert.equal(dispatchBadSkip.status, 1)

    // 6. Missing a single shard report fails closed (I-09)
    const droppedShard = allNightlyShards[allNightlyShards.length - 1]
    rmSync(join(reportsDir, `nightly-shard-report-${droppedShard.id}`), { recursive: true, force: true })
    const missingShardRes = runNightlyGate(allOkResults)
    assert.equal(missingShardRes.status, 1)
    assert.match(missingShardRes.stderr, new RegExp(`missing_shard_report:${droppedShard.id}`))
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('I-03 + wisle-shipped scope: PR harness edits preserve subset monotonicity against fallbackFull and exclude upstream-only suites', () => {
  const realGraph = buildUnifiedGraph({ rootDir: process.cwd(), scanSource: true })
  const inventory = discoverTestInventory({ rootDir: process.cwd() })

  const prPlan = createPlan(
    { intent: 'pull_request', baseSha: 'abc1234', headSha: 'def5678' },
    {
      paths: [
        'vendor/deepseek-harness/packages/client/ui-primitives/src/client/markdown/CodeBlock.tsx',
        'vendor/deepseek-harness/packages/session/session-persistence-sqlite/src/index.ts',
      ],
      graph: realGraph,
      inventory,
    },
  )
  const fallbackPlan = createPlan(
    { intent: 'pull_request', baseSha: 'abc1234', headSha: 'def5678' },
    {
      paths: [
        'vendor/deepseek-harness/packages/client/ui-primitives/src/client/markdown/CodeBlock.tsx',
        'vendor/deepseek-harness/packages/session/session-persistence-sqlite/src/index.ts',
        'package-lock.json',
      ],
      graph: realGraph,
      inventory,
    },
  )

  const prLinux = new Set([...prPlan.shards['linux-source'], ...prPlan.shards['linux-built']].flatMap((s) => s.testIds))
  const fbLinux = new Set([...fallbackPlan.shards['linux-source'], ...fallbackPlan.shards['linux-built']].flatMap((s) => s.testIds))
  const prWin = new Set([...prPlan.shards['windows-source'], ...prPlan.shards['windows-native']].flatMap((s) => s.testIds))
  const fbWin = new Set([...fallbackPlan.shards['windows-source'], ...fallbackPlan.shards['windows-native']].flatMap((s) => s.testIds))

  for (const id of prLinux) {
    assert.ok(fbLinux.has(id), `Linux monotonicity violated for ${id}`)
    assert.equal(classifyTestFile(id).scope, 'wisle-shipped', `upstream-only leaked into Linux shard: ${id}`)
  }
  for (const id of prWin) {
    assert.ok(fbWin.has(id), `Windows monotonicity violated for ${id}`)
    assert.equal(classifyTestFile(id).scope, 'wisle-shipped', `upstream-only leaked into Windows shard: ${id}`)
  }
  assert.equal(prLinux.has('packages/session/session-persistence-sqlite/tests/persistence.spec.ts'), false)
  assert.equal(prWin.has('packages/session/session-persistence-sqlite/tests/persistence.spec.ts'), false)
})

test('P0/P1 audit: path blind spots, planVersion 3 job split, workflow self-verification, and manual dispatch packaging', () => {
  const realGraph = buildUnifiedGraph({ rootDir: process.cwd(), scanSource: true })
  const inventory = discoverTestInventory({ rootDir: process.cwd() })
  /** @param {string[]} paths @param {Record<string, unknown>} [event] */
  const planFor = (paths, event = { intent: 'pull_request', baseSha: 'abc1234', headSha: 'def5678' }) => (
    createPlan(event, { paths, graph: realGraph, inventory })
  )

  // 1. launcher-ui source & tsconfig trigger tools + product (linux-unit, windows-unit, windows-electron-qa)
  for (const path of ['src/launcher-ui/src/App.tsx', 'src/launcher-ui/tsconfig.json']) {
    const p = planFor([path])
    const o = formatGithubOutputs(p, 'all')
    assert.equal(p.planVersion, 3)
    assert.equal(p.fallbackFull, false, `${path} should be targeted, not fallbackFull`)
    assert.equal(p.domains.tools, true, `${path} must trigger tools`)
    assert.equal(p.domains.product, true, `${path} must trigger product`)
    assert.equal(o.run_tools, 'true')
    assert.equal(o.run_build_harness, 'true')
    assert.equal(o.run_linux_unit, 'true')
    assert.equal(o.run_windows_build, 'true')
    assert.equal(o.run_windows_unit, 'true')
    assert.equal(o.run_windows_electron_qa, 'true')
    assert.equal(o.run_windows_packaging, 'false')
  }

  // 2. Nested lockfiles trigger fail-closed workspace_config fallbackFull
  for (const lockPath of [
    'src/launcher-ui/pnpm-lock.yaml',
    'src/whale-ui/pnpm-lock.yaml',
    'vendor/dsh-whale/pnpm-lock.yaml',
  ]) {
    const p = planFor([lockPath])
    assert.equal(p.fallbackFull, true, `${lockPath} must trigger fallbackFull`)
    assert.ok(
      p.fallbackReasons.includes(`workspace_config:${lockPath}`),
      `${lockPath} must record workspace_config:${lockPath}, got ${JSON.stringify(p.fallbackReasons)}`,
    )
    assert.equal(p.windowsHarnessTier, 'W2')
    assert.equal(p.releaseAuthorized, false)
  }

  // 2b. harness pnpm-lock.yaml keeps harness_global_config fallbackFull
  const harnessLock = planFor(['vendor/deepseek-harness/pnpm-lock.yaml'])
  assert.equal(harnessLock.fallbackFull, true)
  assert.ok(harnessLock.fallbackReasons.includes('harness_global_config:vendor/deepseek-harness/pnpm-lock.yaml'))

  // 3. Android Gradle catalog & wrapper properties trigger android domain cleanly
  for (const androidPath of [
    'mobile/android/gradle/libs.versions.toml',
    'mobile/android/gradle/wrapper/gradle-wrapper.properties',
  ]) {
    const p = planFor([androidPath])
    const o = formatGithubOutputs(p, 'linux')
    assert.equal(p.fallbackFull, false, `${androidPath} must not trigger fallbackFull`)
    assert.equal(p.domains.android, true, `${androidPath} must trigger android`)
    assert.equal(o.run_android, 'true')
  }

  // 4. account-remote-* triggers remote + high-risk W1 + product + tools
  const accountRemote = planFor(['src/main/account-remote-client.js'])
  assert.equal(accountRemote.domains.remote, true)
  assert.equal(accountRemote.domains.product, true)
  assert.equal(accountRemote.domains.tools, true)
  assert.equal(accountRemote.windowsHarnessTier, 'W1')
  assert.equal(formatGithubOutputs(accountRemote, 'windows').run_windows_remote, 'true')

  // 5. All src/preload/* and src/host/* files act as harness bridges
  for (const bridgePath of [
    'src/preload/preview.js',
    'src/preload/launcher.js',
    'src/host/remote-bridge.js',
  ]) {
    const p = planFor([bridgePath])
    assert.equal(p.domains.harness, true, `${bridgePath} must trigger harness`)
    assert.equal(p.domains.harnessChanged, true, `${bridgePath} must set harnessChanged`)
    assert.equal(p.domains.whaleWeb, true, `${bridgePath} must trigger whaleWeb`)
    assert.ok(p.assemblyContracts.includes('contract:desktop-plugin-loading'))
    assert.ok(p.assemblyContracts.includes('packages/bundle/web-app'))
    assert.equal(p.windowsHarnessTier, 'W1')
  }

  // 6. High-risk Wisle boundaries bump W1 and enable product + tools
  for (const riskPath of [
    'src/main/ipc-authorization.js',
    'src/main/workspace-fs.js',
    'src/main/logical-realpath.js',
    'src/main/local-url.js',
    'src/main/guest-network-policy.js',
    'src/main/qa-gate.js',
    'src/main/cloud-v2/migration/index.js',
    'src/shared/secret.js',
    'src/shared/fs-safe.js',
    'src/shared/env-path.js',
    'src/shared/cloud-config.js',
    'src/main/dsh-win-process.js',
    'src/main/git-exec.js',
    'src/main/pty.js',
    'src/main/ssh-bridge.js',
    'src/main/marketplace-client.js',
    'src/main/update.js',
    'src/launcher/index.js',
    'src/main-launcher/index.js',
    'tools/desktop-qa/smoke.mjs',
    'scripts/qa-header-alignment.mjs',
  ]) {
    const p = planFor([riskPath])
    assert.equal(p.domains.product, true, `${riskPath} must trigger product`)
    assert.equal(p.domains.tools, true, `${riskPath} must trigger tools`)
    assert.equal(p.windowsHarnessTier, 'W1', `${riskPath} must bump Windows tier to W1`)
  }

  // 7. Workflow self-verification: ci-windows.yml and ci-core.yml
  const winWfPlan = planFor(['.github/workflows/ci-windows.yml'])
  const winWfOut = formatGithubOutputs(winWfPlan, 'windows')
  assert.equal(winWfPlan.domains.product, true)
  assert.equal(winWfPlan.domains.windowsTools, true)
  assert.equal(winWfOut.run_windows_build, 'true')
  assert.equal(winWfOut.run_windows_unit, 'true')
  assert.equal(winWfOut.run_windows_electron_qa, 'true')
  assert.equal(winWfOut.run_windows_tools, 'true')
  assert.equal(winWfOut.run_windows_packaging, 'false')

  const coreWfPlan = planFor(['.github/workflows/ci-core.yml'])
  const coreWfOut = formatGithubOutputs(coreWfPlan, 'linux')
  assert.equal(coreWfPlan.domains.tools, true)
  assert.equal(coreWfPlan.domains.product, true)
  assert.equal(coreWfOut.run_tools, 'true')
  assert.equal(coreWfOut.run_linux_unit, 'true')
  assert.equal(coreWfOut.run_build_harness, 'true')

  // 8. workflow_dispatch manual full & CI_INCLUDE_PACKAGING=true
  const manualNoPkg = planFor(['docs/README.md'], { intent: 'pull_request', baseSha: 'abc1234', headSha: 'def5678', manual: true })
  const manualNoPkgOut = formatGithubOutputs(manualNoPkg, 'all')
  assert.equal(manualNoPkg.fallbackFull, true)
  assert.ok(manualNoPkg.fallbackReasons.includes('manual_dispatch'))
  assert.equal(manualNoPkg.domains.packaging, false)
  assert.equal(manualNoPkg.releaseAuthorized, false)
  assert.equal(manualNoPkgOut.run_windows_packaging, 'false')

  const manualWithPkg = planFor(['docs/README.md'], { intent: 'pull_request', baseSha: 'abc1234', headSha: 'def5678', manual: true, includePackaging: true })
  const manualWithPkgOut = formatGithubOutputs(manualWithPkg, 'all')
  assert.equal(manualWithPkg.fallbackFull, true)
  assert.equal(manualWithPkg.domains.packaging, true)
  assert.equal(manualWithPkg.releaseAuthorized, false)
  assert.equal(manualWithPkgOut.run_windows_packaging, 'true')
  assert.notEqual(manualNoPkg.planDigest, manualWithPkg.planDigest, 'includePackaging must affect planDigest deterministically')

  // CLI verification: GITHUB_EVENT_NAME=workflow_dispatch + CI_INCLUDE_PACKAGING=true
  const tmpDir = mkdtempSync(join(tmpdir(), 'wisle-dispatch-cli-'))
  try {
    const planFile = join(tmpDir, 'dispatch-plan.json')
    const ghOut = join(tmpDir, 'dispatch-out.txt')
    const cliRun = spawnSync(process.execPath, [
      'scripts/ci-scope.mjs',
      '--plan',
      '--platform', 'windows',
      '--base', 'abc1234',
      '--plan-out', planFile,
    ], {
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        CI_INCLUDE_PACKAGING: 'true',
        GITHUB_OUTPUT: ghOut,
      },
      encoding: 'utf8',
    })
    assert.equal(cliRun.status, 0, cliRun.stderr)
    const dispatchPlan = JSON.parse(readFileSync(planFile, 'utf8'))
    assert.equal(dispatchPlan.planVersion, 3)
    assert.equal(dispatchPlan.fallbackFull, true)
    assert.ok(dispatchPlan.fallbackReasons.includes('manual_dispatch'))
    assert.equal(dispatchPlan.domains.packaging, true)
    assert.equal(dispatchPlan.releaseAuthorized, false)
    const outText = readFileSync(ghOut, 'utf8')
    assert.match(outText, /^run_windows_unit=true$/m)
    assert.match(outText, /^run_windows_electron_qa=true$/m)
    assert.match(outText, /^run_windows_packaging=true$/m)
    assert.match(outText, /^plan_version=3$/m)

    // --include-packaging bare flag
    const flagPlanFile = join(tmpDir, 'flag-plan.json')
    const flagRun = spawnSync(process.execPath, [
      'scripts/ci-scope.mjs',
      '--plan',
      '--include-packaging',
      '--platform', 'windows',
      '--base', 'abc1234',
      '--plan-out', flagPlanFile,
    ], {
      env: { ...process.env, GITHUB_EVENT_NAME: 'workflow_dispatch', CI_INCLUDE_PACKAGING: '' },
      encoding: 'utf8',
    })
    assert.equal(flagRun.status, 0, flagRun.stderr)
    const flagPlan = JSON.parse(readFileSync(flagPlanFile, 'utf8'))
    assert.equal(flagPlan.domains.packaging, true)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('P2-3: CI trust-root scripts trigger fail-closed full fallback with planner_changed:<path>', () => {
  const realGraph = buildUnifiedGraph({ rootDir: process.cwd(), scanSource: true })
  const inventory = discoverTestInventory({ rootDir: process.cwd() })
  const trustRoots = [
    'scripts/resolve-ci-base-sha.mjs',
    'scripts/run-tests.mjs',
    'scripts/ci-build-bundle.mjs',
  ]
  for (const path of trustRoots) {
    const plan = createPlan({ intent: 'pull_request', baseSha: 'abc1234', headSha: 'def5678' }, {
      paths: [path],
      graph: realGraph,
      inventory,
    })
    assert.equal(plan.fallbackFull, true, `${path} must trigger fallbackFull`)
    assert.ok(
      plan.fallbackReasons.includes(`planner_changed:${path}`),
      `${path} must record planner_changed:${path}, got ${JSON.stringify(plan.fallbackReasons)}`,
    )
    assert.equal(plan.windowsHarnessTier, 'W2', `${path} must expand to Windows W2`)
    assert.equal(plan.releaseAuthorized, false, `${path} must not authorize release`)
  }
})
