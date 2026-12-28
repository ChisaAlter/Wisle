import { modules as mutationModules } from '../mutation/critical-boundaries.mjs'
import { compareStrings, normalizeRepoPath } from './change-set.mjs'
import { computeReverseClosure } from './repo-graph.mjs'
import { isWindowsNativeArea } from './test-inventory.mjs'

/** @typedef {import('./change-set.mjs').ChangeSet} ChangeSet */
/** @typedef {import('./repo-graph.mjs').UnifiedGraph} UnifiedGraph */
/** @typedef {import('./test-inventory.mjs').WindowsTier} WindowsTier */
/**
 * @typedef {{
 *   product: boolean,
 *   tools: boolean,
 *   workflowLint: boolean,
 *   packaging: boolean,
 *   harness: boolean,
 *   harnessChanged: boolean,
 *   vendorPlugins: boolean,
 *   whaleWeb: boolean,
 *   remote: boolean,
 *   motion: boolean,
 *   android: boolean,
 *   windowsTools: boolean,
 * }} ImpactDomains
 */
/**
 * @typedef {{
 *   directPackages: string[],
 *   affectedPackages: string[],
 *   assemblyContracts: string[],
 *   affectedContracts: string[],
 *   affectedWisleNodes: string[],
 *   domains: ImpactDomains,
 *   windowsHarnessTier: WindowsTier,
 *   fallbackFull: boolean,
 *   fallbackReasons: string[],
 *   releaseAuthorized: boolean,
 *   reasons: { target: string, reason: string }[],
 * }} ImpactResolution
 */

const MUTATION_GATED_TESTS = new Set(mutationModules.map((item) => item.test))
const TIER_ORDER = /** @type {const} */ ({ none: 0, W0: 1, W1: 2, W2: 3 })

const PACKAGE_MANIFEST_RE = /^package(-lock)?\.json$/
const LOCK_OR_WORKSPACE_RE = /^(?:package(-lock)?\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.nvmrc|\.npmrc|src\/(?:launcher-ui|whale-ui)\/pnpm-lock\.yaml|vendor\/(?!deepseek-harness\/)[^/]+\/(?:package-lock\.json|pnpm-lock\.yaml))$/
const HARNESS_GLOBAL_CONFIG_RE = /^vendor\/deepseek-harness\/(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|tsconfig[^/]*\.json|vitest[^/]*\.ts|scripts\/test-[^/]+\.ts)$/
const PLANNER_SELF_RE = /^scripts\/(?:ci-scope\.mjs|ci-planner\/.+|resolve-ci-base-sha\.mjs|run-tests\.mjs|ci-build-bundle\.mjs)$/
const WORKFLOW_FILE_RE = /^\.github\/workflows\/.+\.ya?ml$/
const ACTION_FILE_RE = /^\.github\/actions\/.+/
const NON_PRODUCT_WORKFLOW_RE = /^\.github\/workflows\/(?:(?:magpie-)?cnb-mirror|fuzz|flaky|desktop-performance|release-android)\.yml$/
const RELEASE_WORKFLOW_RE = /^\.github\/workflows\/(?:build-release|release|release-macos-diagnostic)\.yml$/
const TOOL_ONLY_SCRIPT_RE = /^scripts\/(?:verify-md-links\.mjs|check-regression-guards\.mjs|check-project-guards\.mjs|lib\/(?:gate|cnb-client)\.mjs|sync-cnb\.mjs|sync-magpie-cnb\.mjs|release-download\.mjs|pre-commit\.mjs|pre-push\.mjs|install-hooks\.mjs)$/
const WINDOWS_TOOL_SCRIPT_RE = /^scripts\/(?:lib\/windows-integrity\.|windows-directory-installer\.|windows-sandbox-revoke\.|bundled-pnpm\.|measure-package-footprint\.|after-pack\.|run-electron-builder\.|build-window-acrylic\.|build-bg-desktop-host\.|install-harness\.|check-generated\.|typecheck\.)/
const PACKAGING_SCRIPT_RE = /^scripts\/(?:after-pack.*|run-electron-builder\.cjs|prepare-.*|build-dsh-whale-client\.mjs|build-window-acrylic\.cjs|build-bg-desktop-host\.cjs|run-packaged-smoke\.mjs|smoke-workspace\.mjs|windows-directory-installer\.cjs|lib\/windows-integrity\.cjs|lib\/release-candidate\.mjs|publish-release\.mjs|publish-macos-supplement\.mjs|refresh-signed-release-meta\.mjs|production-runtime\.js|runtime-archive\.js|runtime-instance-graph\.js|install-harness\.cjs|check-app-asar-qa\.js|check-mac-icon\.js|plugin-build-esbuild\.mjs|check-release-assets\.mjs|setup-harness\.js|check-harness-client-freshness\.mjs)$/
const HARNESS_BRIDGE_RE = /^(?:vendor\/harness-upstream\.json|src\/shared\/harness-(?:desktop-forks.*|upstream\.js|sync\.js)|src\/(?:preload|host)\/.*|src\/main\/(?:dsh|harness-chrome-inject)\.js|scripts\/(?:setup-harness\.js|sync-upstream\.js|check-skip-compose-contract\.js|check-built-shell\.mjs))$/
const REMOTE_PATH_RE = /^(?:vendor\/chisacode-remote\/|mobile\/web\/|src\/main\/(?:account-remote|dshd-|dsh-remote|mobile-web|remote-)|src\/shared\/(?:dshd-|lan\.)|scripts\/(?:prepare-dshd-remote|bundle-chisacode-mobile-client|link-chisacode-deps|test-remote-ci|lib\/dshd-remote-runtime))/
const MOTION_PATH_RE = /^(?:src\/main\/(?:native-window-motion|window-|index\.js|chrome-theme|shell-silhouette)|src\/native\/|scripts\/build-window-acrylic\.cjs|vendor\/deepseek-harness\/(?:packages\/client\/(?:web|ui-theme|ui-layout)|apps\/desktop)\/)/
const WINDOWS_NATIVE_WISLE_RE = /^(?:src\/shared\/(?:file-lock|process-tree|dsh-install-anchor)\.js|src\/native\/|src\/main\/(?:wisle-desktop-host|dsh-cli-runner|parent-lifeline))/
const HIGH_RISK_WISLE_RE = /^(?:src\/main\/(?:ipc-authorization|workspace-|logical-realpath|local-url|guest-network-policy|qa-gate|cloud-v2\/|account-remote|dsh-win-process|git-exec|pty|ssh-bridge|marketplace-|update)|src\/shared\/(?:secret|fs-safe|env-path|env-contract\/|env-client\/|cloud-)|src\/(?:launcher|main-launcher)\/|tools\/desktop-qa\/|scripts\/qa-)/
const TYPECHECK_SOURCE_RE = /^(?:tsconfig\.check(?:\.(?:dom|launcher|pet))?\.json|(?:src\/(?:shared|preload|main|main-launcher|host|launcher|launcher-ui|renderer|whale-ui)\/|mobile\/web\/|types\/).+)$/
const DYNAMIC_PLUGIN_REGISTRY_RE = /^(?:src\/shared\/harness-desktop-forks.*\.js|vendor\/deepseek-harness\/packages\/(?:bundle\/[^/]+\/(?:cordis\.patch\.yml|presets\/.+\.yml)|boot\/plugin-manager\/|client\/modules\/|extensions\/cordis-client-runner\/))/
const VENDOR_TOP_LEVEL_FILE_RE = /^vendor\/[^/]+$/

/** @param {WindowsTier} a @param {WindowsTier} b @returns {WindowsTier} */
function maxTier(a, b) {
  return TIER_ORDER[a] >= TIER_ORDER[b] ? a : b
}

/** @param {string} path */
function isAgentPolicyPath(path) {
  return path === 'AGENTS.md'
    || path === 'CLAUDE.md'
    || path === 'GEMINI.md'
    || path.startsWith('.devin/')
}

/** @param {string} path */
function isIgnoredDocPath(path) {
  if (isAgentPolicyPath(path)) return false
  return /^(?:docs\/|\.agents\/)/.test(path)
    || (path.startsWith('.cursor/') && !path.startsWith('.cursor/rules/'))
    || /^[^/]+\.(?:md|i18n\.yaml)$/.test(path)
    || /^\.github\/(?:ISSUE_TEMPLATE\/|.*\.md$)/.test(path)
    || /^(?:vendor\/[^/]+|dsh-acp)\/(?:docs\/|\.agents\/|\.github\/|[^/]+\.md$)/.test(path)
}

/** @param {string} path */
function extractHarnessNodeId(path) {
  const pkg = /^vendor\/deepseek-harness\/(packages\/[^/]+\/[^/]+)\//.exec(path)
  if (pkg) return pkg[1]
  const app = /^vendor\/deepseek-harness\/(apps\/[^/]+)\//.exec(path)
  if (app) return app[1]
  const vim = /^vendor\/deepseek-harness\/(vendor\/im\/[^/]+)\//.exec(path)
  if (vim) return vim[1]
  const vend = /^vendor\/deepseek-harness\/(vendor\/[^/]+)\//.exec(path)
  if (vend) return vend[1]
  return null
}

/** @param {string} path */
function isVendorPluginPath(path) {
  return /^(?:vendor\/(?!deepseek-harness\/)[^/]+|dsh-acp)\//.test(path)
}

/** @param {string} path */
function isAndroidPath(path) {
  return (path.startsWith('mobile/android/') && !/\.md$/i.test(path))
    || path === 'scripts/android-version.mjs'
    || path === 'scripts/prepare-whale-ui.mjs'
    || path.startsWith('src/whale-ui/')
}

/** @param {string} path @param {string[]} watchPaths */
function isGeneratedWatchPath(path, watchPaths) {
  return watchPaths.some((watch) => path === watch || path.startsWith(`${watch}/`))
}

/** @param {string} path */
function isKnownRepoPath(path) {
  return /^(?:src\/|scripts\/|mobile\/|vendor\/|dsh-acp\/|packages\/|tools\/|assets\/|build\/|types\/|\.github\/|\.githooks\/|\.cursor\/|\.devin\/)/.test(path)
    || /^(?:package(?:-lock)?\.json|pnpm-(?:lock|workspace)\.yaml|\.npmrc|\.nvmrc|\.gitattributes|\.gitignore|eslint\.config\.mjs|eslint-suppressions\.json|knip\.json|tsconfig(?:\.[^/]+)?\.json|electron-builder.*\.yml|LICENSE|NOTICE)$/.test(path)
    || isAgentPolicyPath(path)
}

/** @returns {ImpactDomains} */
function createEmptyDomains() {
  return {
    product: false,
    tools: false,
    workflowLint: false,
    packaging: false,
    harness: false,
    harnessChanged: false,
    vendorPlugins: false,
    whaleWeb: false,
    remote: false,
    motion: false,
    android: false,
    windowsTools: false,
  }
}

/**
 * Check whether a changed path triggers fail-closed full platform fallback (I-05).
 * @param {string} path
 * @returns {string | null}
 */
function detectPathFallbackReason(path) {
  if (PLANNER_SELF_RE.test(path)) return `planner_changed:${path}`
  if (LOCK_OR_WORKSPACE_RE.test(path)) return `workspace_config:${path}`
  if (HARNESS_GLOBAL_CONFIG_RE.test(path)) return `harness_global_config:${path}`
  if (ACTION_FILE_RE.test(path) && !path.endsWith('.md') && !/\.test\.(?:js|mjs)$/.test(path)) {
    return `composite_action:${path}`
  }
  if (!isKnownRepoPath(path)) return `unknown_path:${path}`
  return null
}

/**
 * @typedef {{
 *   domains: ImpactDomains,
 *   seedNodes: Set<string>,
 *   assemblyContracts: Set<string>,
 *   fallbackReasons: Set<string>,
 *   reasons: { target: string, reason: string }[],
 *   bumpWindowsTier: (tier: WindowsTier) => void,
 * }} PathClassifyContext
 */

/**
 * Classify `scripts/*` paths into tools, Windows tools, packaging, and product domains.
 * @param {string} path
 * @param {PathClassifyContext} ctx
 */
function classifyScriptPath(path, ctx) {
  ctx.domains.tools = true
  if (WINDOWS_TOOL_SCRIPT_RE.test(path)) ctx.domains.windowsTools = true
  if (PACKAGING_SCRIPT_RE.test(path)) {
    ctx.domains.packaging = true
    ctx.domains.product = true
    ctx.domains.windowsTools = true
  }
  if (!TOOL_ONLY_SCRIPT_RE.test(path) && !/\.test\.(?:js|mjs)$/.test(path)) {
    ctx.domains.product = true
  }
}

/**
 * Classify CI workflow and composite action paths, including workflow self-verification.
 * @param {string} path
 * @param {PathClassifyContext} ctx
 */
function classifyWorkflowAndActionPath(path, ctx) {
  ctx.domains.workflowLint = true
  ctx.domains.tools = true
  if (RELEASE_WORKFLOW_RE.test(path)) ctx.domains.packaging = true
  if (WORKFLOW_FILE_RE.test(path) && !NON_PRODUCT_WORKFLOW_RE.test(path)) {
    ctx.domains.windowsTools = true
  }
  if (path === '.github/workflows/ci-windows.yml') {
    ctx.domains.product = true
    ctx.domains.windowsTools = true
  }
  if (path === '.github/workflows/ci-core.yml') {
    ctx.domains.tools = true
    ctx.domains.product = true
  }
}

/**
 * Classify CI workflow, hook, policy, script, and typecheck/generated watch paths.
 * @param {string} path
 * @param {UnifiedGraph} graph
 * @param {PathClassifyContext} ctx
 */
function classifyInfraAndScriptPath(path, graph, ctx) {
  if (path === '.github/zizmor.yml' || WORKFLOW_FILE_RE.test(path) || ACTION_FILE_RE.test(path)) {
    classifyWorkflowAndActionPath(path, ctx)
  }
  if (path.startsWith('.githooks/') || path === 'knip.json' || path === '.gitattributes' || path.startsWith('.cursor/rules/') || isAgentPolicyPath(path)) {
    ctx.domains.tools = true
  }
  if (path.startsWith('scripts/')) classifyScriptPath(path, ctx)
  if (MUTATION_GATED_TESTS.has(path) || isGeneratedWatchPath(path, graph.generatedWatchPaths)) {
    ctx.domains.tools = true
  }
  if (path === 'scripts/generate-token-mirrors.mjs' || path === 'scripts/token-mirrors.config.json') {
    ctx.seedNodes.add('contract:token-mirrors')
  }
  if (TYPECHECK_SOURCE_RE.test(path) && !/\.test\.(?:js|mjs|cjs)$/.test(path)) {
    ctx.domains.tools = true
  }
}

/**
 * Classify Wisle product, packaging, plugin, web, remote, motion, and Android paths.
 * @param {string} path
 * @param {PathClassifyContext} ctx
 */
function classifyProductAndSurfacePath(path, ctx) {
  if (/^(?:src\/|mobile\/web\/|dsh-acp\/|assets\/|build\/|packages\/desktop-sdk\/|tools\/desktop-qa\/|electron-builder.*\.yml)/.test(path)) {
    ctx.domains.product = true
  }
  if (/^(?:electron-builder.*\.yml|build\/|assets\/icon)/.test(path)) {
    ctx.domains.packaging = true
  }
  if (/^(?:eslint\.config\.mjs|eslint-suppressions\.json)$/.test(path) || isVendorPluginPath(path) || VENDOR_TOP_LEVEL_FILE_RE.test(path)) {
    ctx.domains.product = true
    ctx.domains.tools = true
  }
  if (isVendorPluginPath(path)) ctx.domains.vendorPlugins = true
  if (path.startsWith('vendor/dsh-whale/') || /^src\/main\/(?:chrome|harness-chrome-inject)/.test(path) || /^scripts\/(?:build-dsh-whale-client|run-whale-big-fish-qa|qa-header-alignment|lib\/header-alignment-audit)\.mjs$/.test(path)) {
    ctx.domains.whaleWeb = true
  }
  if (REMOTE_PATH_RE.test(path)) ctx.domains.remote = true
  if (MOTION_PATH_RE.test(path)) ctx.domains.motion = true
  if (isAndroidPath(path)) ctx.domains.android = true
  if (WINDOWS_NATIVE_WISLE_RE.test(path)) ctx.bumpWindowsTier('W1')
  if (HIGH_RISK_WISLE_RE.test(path)) {
    ctx.domains.product = true
    ctx.domains.tools = true
    ctx.bumpWindowsTier('W1')
  }
}

/**
 * Classify DeepSeek Harness, dynamic plugin registry, and Wisle-to-Harness bridge paths.
 * @param {string} path
 * @param {PathClassifyContext} ctx
 */
function classifyHarnessPath(path, ctx) {
  if (DYNAMIC_PLUGIN_REGISTRY_RE.test(path)) {
    ctx.seedNodes.add('contract:client-catalog')
    ctx.seedNodes.add('contract:desktop-plugin-loading')
    ctx.assemblyContracts.add('contract:client-catalog')
    ctx.assemblyContracts.add('contract:desktop-plugin-loading')
    ctx.domains.harness = true
    ctx.domains.harnessChanged = true
    ctx.domains.whaleWeb = true
  }
  if (HARNESS_BRIDGE_RE.test(path)) {
    ctx.domains.harness = true
    ctx.domains.harnessChanged = true
    ctx.domains.whaleWeb = true
    ctx.assemblyContracts.add('contract:desktop-plugin-loading')
    ctx.assemblyContracts.add('packages/bundle/web-app')
    ctx.bumpWindowsTier('W1')
    ctx.reasons.push({ target: 'harness', reason: `wisle_bridge:${path}` })
  }
  if (!path.startsWith('vendor/deepseek-harness/')) return
  ctx.domains.harness = true
  ctx.domains.harnessChanged = true
  const nodeId = extractHarnessNodeId(path)
  if (!nodeId) {
    if (!HARNESS_GLOBAL_CONFIG_RE.test(path)) ctx.fallbackReasons.add(`harness_unscoped_path:${path}`)
    return
  }
  ctx.seedNodes.add(nodeId)
  if (isWindowsNativeArea(nodeId, path.slice('vendor/deepseek-harness/'.length))) ctx.bumpWindowsTier('W1')
  if (nodeId.startsWith('packages/bundle/')) {
    ctx.assemblyContracts.add(nodeId)
    ctx.domains.whaleWeb = true
  }
}

/**
 * Classify a single normalized path into domain toggles, seed nodes, and Windows tier hints.
 * @param {string} path
 * @param {UnifiedGraph} graph
 * @param {PathClassifyContext} ctx
 */
function classifySinglePath(path, graph, ctx) {
  if (isIgnoredDocPath(path)) return
  const fallbackReason = detectPathFallbackReason(path)
  if (fallbackReason) {
    ctx.fallbackReasons.add(fallbackReason)
    ctx.reasons.push({ target: 'fallback', reason: fallbackReason })
  }
  classifyInfraAndScriptPath(path, graph, ctx)
  classifyProductAndSurfacePath(path, ctx)
  classifyHarnessPath(path, ctx)
}

/**
 * Propagate graph closure results (packages, bundles, contracts, Wisle nodes) into domains and tiers.
 * @param {ReturnType<typeof computeReverseClosure>} closure
 * @param {ImpactDomains} domains
 * @param {Set<string>} assemblyContracts
 * @param {(tier: WindowsTier) => void} bumpWindowsTier
 */
function applyClosureEffects(closure, domains, assemblyContracts, bumpWindowsTier) {
  for (const bundle of closure.affectedBundles) {
    assemblyContracts.add(bundle)
    if (bundle === 'packages/bundle/web-app') domains.whaleWeb = true
  }
  for (const contract of closure.affectedContracts) {
    assemblyContracts.add(contract)
    if (contract === 'contract:token-mirrors') {
      domains.tools = true
      domains.whaleWeb = true
      domains.motion = true
    }
    if (contract === 'contract:client-catalog' || contract === 'contract:desktop-plugin-loading') {
      domains.whaleWeb = true
    }
  }
  for (const wn of closure.affectedWisleNodes) {
    if (wn === 'wisle:shared') {
      domains.product = true
      domains.tools = true
    } else if (wn === 'wisle:mobile-web') {
      domains.product = true
      domains.remote = true
    } else if (wn === 'wisle:whale-ui') {
      domains.product = true
      domains.tools = true
      domains.whaleWeb = true
    } else if (wn === 'wisle:android') {
      domains.android = true
    }
  }
  for (const pkg of closure.affectedPackages) {
    if (isWindowsNativeArea(pkg)) bumpWindowsTier('W1')
    if (pkg.startsWith('packages/client/') || pkg === 'apps/web') domains.whaleWeb = true
    if (pkg === 'packages/client/ui-theme' || pkg === 'packages/client/ui-layout' || pkg === 'packages/client/web' || pkg === 'apps/desktop') {
      domains.motion = true
    }
  }
}

/**
 * Expand domains & tier to full relevant platform coverage (INCLUDING Windows, I-05).
 * Never sets `releaseAuthorized` (only explicit `release` intent authorizes release).
 * @param {ImpactDomains} domains
 * @param {Set<string>} assemblyContracts
 * @param {UnifiedGraph} graph
 */
function applyFullExpansion(domains, assemblyContracts, graph) {
  domains.product = true
  domains.tools = true
  domains.workflowLint = true
  domains.harness = true
  domains.harnessChanged = true
  domains.vendorPlugins = true
  domains.whaleWeb = true
  domains.remote = true
  domains.motion = true
  domains.android = true
  domains.windowsTools = true
  assemblyContracts.add('contract:client-catalog')
  assemblyContracts.add('contract:desktop-plugin-loading')
  for (const [id, node] of graph.nodes) {
    if (node.kind === 'bundle') assemblyContracts.add(id)
  }
}

/**
 * Compute full unified impact resolution from ChangeSet + UnifiedGraph.
 * @param {ChangeSet} changeSet
 * @param {UnifiedGraph} graph
 * @returns {ImpactResolution}
 */
export function resolveImpact(changeSet, graph) {
  const domains = createEmptyDomains()
  /** @type {Set<string>} */
  const seedNodes = new Set()
  /** @type {Set<string>} */
  const assemblyContracts = new Set()
  /** @type {Set<string>} */
  const fallbackReasons = new Set(changeSet.fallbackReasons)
  /** @type {{ target: string, reason: string }[]} */
  const reasons = []
  /** @type {WindowsTier} */
  let windowsHarnessTier = 'none'
  /** @param {WindowsTier} tier */
  const bumpWindowsTier = (tier) => {
    windowsHarnessTier = maxTier(windowsHarnessTier, tier)
  }

  if (graph.broken) {
    fallbackReasons.add('broken_graph')
    for (const err of graph.errors) reasons.push({ target: 'fallback', reason: err })
  }

  for (const rawPath of changeSet.paths) {
    const path = normalizeRepoPath(rawPath)
    if (!path) continue
    classifySinglePath(path, graph, {
      domains,
      seedNodes,
      assemblyContracts,
      fallbackReasons,
      reasons,
      bumpWindowsTier,
    })
  }

  // Deletions/renames of harness package manifests or shared packages add compatibility check contracts
  for (const deleted of changeSet.deletedPaths) {
    const nodeId = extractHarnessNodeId(deleted)
    if (nodeId) {
      seedNodes.add(nodeId)
      assemblyContracts.add('contract:client-catalog')
    }
  }

  const closure = computeReverseClosure(graph, seedNodes)
  applyClosureEffects(closure, domains, assemblyContracts, bumpWindowsTier)

  const isNightly = changeSet.eventIntent === 'nightly'
  const isRelease = changeSet.eventIntent === 'release'
  const fallbackFull = fallbackReasons.size > 0

  if (fallbackFull || isNightly || isRelease) {
    applyFullExpansion(domains, assemblyContracts, graph)
    if (isNightly || isRelease) domains.packaging = true
    bumpWindowsTier('W2')
  } else if (domains.product || domains.harness || closure.affectedPackages.length > 0) {
    bumpWindowsTier('W0')
  }
  if (changeSet.includePackaging) {
    domains.packaging = true
  }

  // Note P0-2: ordinary `push:main` runs incremental verification (NO forced packaging, NO release authority)
  const releaseAuthorized = isRelease

  const directPackages = [...seedNodes]
    .filter((id) => !id.startsWith('contract:') && !id.startsWith('wisle:'))
    .sort(compareStrings)

  return {
    directPackages,
    affectedPackages: closure.affectedPackages,
    assemblyContracts: [...assemblyContracts].sort(compareStrings),
    affectedContracts: closure.affectedContracts,
    affectedWisleNodes: closure.affectedWisleNodes,
    domains,
    windowsHarnessTier,
    fallbackFull,
    fallbackReasons: [...fallbackReasons].sort(compareStrings),
    releaseAuthorized,
    reasons,
  }
}
