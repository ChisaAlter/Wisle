import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { compareStrings, normalizeRepoPath } from './change-set.mjs'

/** @typedef {'linux' | 'windows'} CiPlatform */
/** @typedef {'W0' | 'W1' | 'W2' | 'none'} WindowsTier */
/** @typedef {'linux-source' | 'linux-built' | 'windows-source' | 'windows-native'} RuntimeClass */
/** @typedef {'wisle-shipped' | 'upstream-only'} TestScope */
/**
 * @typedef {{
 *   id: string,
 *   project: 'thread-safe' | 'process-bound',
 *   path: string,
 *   owner: string,
 *   scope: TestScope,
 *   platforms: CiPlatform[],
 *   requiresBuild: boolean,
 *   requiresWhaleUi: boolean,
 *   windowsTier: WindowsTier,
 *   runtimeClass: RuntimeClass,
 *   estimatedDurationMs: number,
 * }} TestDescriptor
 */

/**
 * Empirical Windows-only and dual-branch script tests verified in Phase 1 baseline audit (#11).
 * `preBuild` run immediately in `windows-tools-contracts`; `postBuild` require `windows-build`
 * (`sandbox-windows-acl/lib/index.js`) so no assertion silently skips.
 */
export const WINDOWS_TOOLS_CONTRACT_TESTS = Object.freeze({
  preBuild: Object.freeze([
    'scripts/lib/windows-integrity.test.mjs',
    'scripts/windows-directory-installer.test.mjs',
    'scripts/bundled-pnpm.test.mjs',
    'scripts/measure-package-footprint.test.mjs',
    'scripts/after-pack.test.mjs',
  ]),
  postBuild: Object.freeze([
    'scripts/windows-sandbox-revoke.test.mjs',
  ]),
})

// Exact mirror of `vendor/deepseek-harness/vitest.config.ts#processBoundTests`.
const PROCESS_BOUND_TESTS = new Set([
  'packages/session/session-persistence-jsonl/tests/jsonl.spec.ts',
  'packages/subagent/subagent-acp/tests/subagent-acp.spec.ts',
  'packages/subprocess/subprocess-local/tests/process-exit.spec.ts',
  'packages/subprocess/subprocess-local/tests/spawn.spec.ts',
  'packages/context/time-context/tests/time-context.spec.ts',
  'packages/llm/llm-pi-ai/tests/adapter.spec.ts',
  'packages/boot/app-boot/tests/app-boot.spec.ts',
  'packages/workflow/workflow-ptc/tests/workflow-ptc.spec.ts',
  'packages/ptc-runtime/ptc-runtime-node/tests/imports.spec.ts',
])

// Mirror of `vendor/deepseek-harness/vitest.config.ts#windowsUnsupportedPackages` & `windowsUnsupportedTests`.
const WINDOWS_UNSUPPORTED_PACKAGE_PREFIXES = [
  'packages/shell/bash-local/',
  'packages/shell/bash-sandbox/',
  'packages/shell/tool-bash/',
  'packages/experimental/hook-protocol/',
  'packages/experimental/hooks-claude-code/',
  'packages/experimental/hooks-codex/',
  'packages/terminal/terminal-bash/',
  'packages/sandbox/sandbox-local/',
  'packages/experimental/sandbox-policy-git/',
  'packages/ssh/',
  'packages/experimental/exec-host/',
  'packages/experimental/exec-host-local/',
  'packages/experimental/exec-host-ssh-config/',
  'packages/experimental/tool-exec-host/',
  'packages/subprocess/subprocess/tests/',
]

const WINDOWS_UNSUPPORTED_EXACT_TESTS = new Set([
  'packages/subprocess/subprocess-local/tests/local.spec.ts',
  'packages/subprocess/subprocess-local/tests/process-inspector.spec.ts',
  'packages/subprocess/subprocess-local/tests/spawn.spec.ts',
  'packages/subprocess/subprocess-local/tests/terminal.spec.ts',
  'packages/experimental/webworker-runtime/tests/node/path-diff.spec.ts',
  'packages/experimental/webworker-runtime/tests/node/shim-diff.spec.ts',
  'packages/experimental/webworker-runtime/tests/node/child-process.spec.ts',
  'packages/fs/fs-exec-host/tests/exec-host.spec.ts',
  'packages/fs/tool-fs/tests/exec-host.spec.ts',
  'packages/fs/tool-fs-search/tests/exec-host.spec.ts',
  'packages/subprocess/subprocess-local/tests/linux-execve.spec.ts',
  'packages/experimental/webworker-runtime/tests/node/fs-watch-stream.spec.ts',
  'packages/experimental/webworker-runtime/tests/node/sandbox-stack.spec.ts',
])

const EXEC_HOST_SSH_WINDOWS_ALLOWED = new Set([
  'windows-launch.spec.ts',
  'runtime-platform.spec.ts',
  'node-runtime.spec.ts',
])

// Empirical `requiresBuild: true` specs from Phase 1 & Phase 2 audits (#11, #28) — running these unbuilt causes silent skips (I-10/I-11).
export const BUILT_REQUIRED_SPECS = new Set([
  'packages/client/ui-react/tests/client-bundle.client.spec.ts',
  'packages/client/ui-sidebar-documentpreview/tests/document-preview-license-bundle.client.spec.ts',
  'packages/client/ui-sidebar-terminal/tests/bundle-split.client.spec.ts',
  'packages/client/ui-trajectory/tests/client-bundle.client.spec.ts',
  'packages/subprocess/subprocess-local/tests/native-windows.spec.ts',
])

// Empirical Whale UI runtime host specs (P0-3) — require `npm run prepare:whale-ui`.
export const WHALE_UI_REQUIRED_SPECS = new Set([
  'packages/client/ui-chat/tests/whale-ui.host.spec.ts',
  'packages/client/ui-chat/tests/whale-ui-guide.host.spec.ts',
])

// Windows-only specs (koffi Win32 bindings / Windows native ACLs & inspector).
const WINDOWS_ONLY_PREFIXES = [
  'packages/sandbox/sandbox-windows-acl/',
  'packages/computer-use/cua-windows/',
]

const WINDOWS_ONLY_EXACT_TESTS = new Set([
  'packages/subprocess/subprocess-local/tests/native-windows.spec.ts',
  'packages/subprocess/subprocess-local/tests/windows-inspector.spec.ts',
])

// W0: Always-on Windows core smoke when product or harness is touched.
export const WINDOWS_W0_SPECS = new Set([
  'packages/subprocess/subprocess-local/tests/native-windows.spec.ts',
  'packages/subprocess/subprocess-local/tests/windows-inspector.spec.ts',
  'packages/sandbox/sandbox-windows-acl/tests/path-boundary.spec.ts',
  'packages/sandbox/sandbox-windows-acl/tests/workspace-sid.spec.ts',
  'packages/shell/pwsh-local/tests/program.spec.ts',
  'packages/boot/app-boot/tests/desktop-pad.spec.ts',
])

// W1: Windows native behavior domains (affected-only on PR/main).
const WINDOWS_W1_OWNER_PREFIXES = [
  'packages/host/',
  'packages/subprocess/subprocess-local',
  'packages/sandbox/sandbox-windows-acl',
  'packages/fs/',
  'packages/workspace/',
  'packages/shell/pwsh-',
  'packages/shell/tool-pwsh',
  'packages/shell/shell-env',
  'packages/session/',
  'packages/computer-use/cua-windows',
  // Shipped session-reference composition (Wisle-forked search + real Loader/JSONL/SQLite/spill
  // composition): upstream vitest.config.ts runs it on Windows and its fs/session dependencies
  // are already W1. Only its own specs join W1 (session-query-sqlite / spill-local stay upstream-only).
  'packages/context/session-reference',
]

const WINDOWS_W1_EXACT_SPECS = new Set([
  'packages/boot/app-boot/tests/desktop-market.spec.ts',
  'packages/boot/app-boot/tests/desktop-pad.spec.ts',
])

// Wisle-shipped Harness coverage boundary: 100% of legacy `test.yml#windows-harness` suites
// plus all W0/W1 Windows-native areas & bundle assembly contracts. Upstream-only DSH repo-policy
// specs (`scripts/*.spec.ts`, `website/tests/*`, unshipped experimental/vendor suites) remain
// discovered for `--audit-coverage` (I-08) without polluting Wisle fallback/nightly gates.
const WISLE_SHIPPED_OWNER_PREFIXES = [
  'packages/client/',
  'packages/host/',
  'packages/llm/',
  'packages/fs/',
  'packages/workspace/',
  'packages/session/',
  'packages/shell/pwsh-',
  'packages/shell/tool-pwsh',
  'packages/shell/shell-env',
  'packages/bundle/',
]

const WISLE_SHIPPED_EXACT_OWNERS = new Set([
  'packages/extensions/cordis-client-runner',
  'packages/experimental/agent-team-profile',
  'packages/core/agent-loop',
  'packages/core/session',
  'packages/core/tools',
  'packages/api/session-controller',
  'packages/api/workspace-controller',
  'packages/subagent/subagent',
  'packages/subagent/tool-subagent',
  'packages/subagent/tool-subagent-control',
  'packages/subagent/subagent-dsh-sdk',
  'packages/compaction/compaction-basic',
  'packages/compaction/compaction-image-offload',
  'packages/compaction/compaction-tool-result-pruner',
  'packages/spill/spill-policy',
  'packages/plan/plan-mode',
  'packages/todo/tool-todo',
  'packages/mcp/mcp-client',
  'packages/lsp/lsp',
  'packages/lsp/lsp-stdio',
  'packages/lsp/tool-lsp',
  'packages/team/tool-agent-team',
  'packages/context/session-reference',
  'packages/context/time-context',
  'packages/skill/skill-filesystem',
  'packages/subprocess/subprocess-local',
  'packages/sandbox/sandbox-windows-acl',
])

const WISLE_SHIPPED_EXACT_SPECS = new Set([
  'packages/experimental/client-ui-forge/tests/mount.client.spec.ts',
  'packages/boot/app-boot/tests/desktop-market.spec.ts',
  'packages/boot/app-boot/tests/desktop-pad.spec.ts',
])

// Upstream suites intentionally excluded from Wisle's shipped fallback/nightly gates:
// - `sandbox-windows-acl/{acl,runner,diagnose-script}.spec.ts`: require non-elevated Windows
//   accounts (GitHub `windows-latest` runs elevated as Admin; legacy `test.yml` explicitly ran
//   only the other 8 runner-compatible specs).
// - `packages/bundle/web-app/tests/cua-platform.spec.ts`: upstream CUA patch expectation;
//   Wisle verifies desktop bundle composition via `check-skip-compose-contract.js` + `check-built-shell.mjs`.
// - `session-persistence-sqlite`, `session-format-v3-to-v4`, `tool-pwsh`, `tool-pwsh-persistent`,
//   `fs-exec-host`: unshipped upstream suites outside Wisle's desktop test surface (still tracked
//   in `--audit-coverage` as `upstream-only` for I-08).
const WISLE_SHIPPED_EXCLUDED_OWNERS = new Set([
  'packages/session/session-persistence-sqlite',
  'packages/session/session-format-v3-to-v4',
  'packages/shell/tool-pwsh',
  'packages/shell/tool-pwsh-persistent',
  'packages/fs/fs-exec-host',
])

const WISLE_SHIPPED_EXCLUDED_SPECS = new Set([
  'packages/bundle/web-app/tests/cua-platform.spec.ts',
  'packages/sandbox/sandbox-windows-acl/tests/acl.spec.ts',
  'packages/sandbox/sandbox-windows-acl/tests/runner.spec.ts',
  'packages/sandbox/sandbox-windows-acl/tests/diagnose-script.spec.ts',
])

/**
 * Classify whether a Harness test belongs to Wisle's shipped coverage or upstream-only policy/unshipped suites.
 * @param {string} id
 * @param {string} owner
 * @returns {TestScope}
 */
function resolveTestScope(id, owner) {
  if (WISLE_SHIPPED_EXCLUDED_SPECS.has(id) || WISLE_SHIPPED_EXCLUDED_OWNERS.has(owner)) return 'upstream-only'
  if (WISLE_SHIPPED_EXACT_SPECS.has(id) || WISLE_SHIPPED_EXACT_OWNERS.has(owner)) return 'wisle-shipped'
  if (WISLE_SHIPPED_OWNER_PREFIXES.some((prefix) => owner === prefix || owner.startsWith(prefix))) {
    return 'wisle-shipped'
  }
  return 'upstream-only'
}

/** @param {string} id */
function isWindowsUnsupportedTest(id) {
  if (WINDOWS_UNSUPPORTED_EXACT_TESTS.has(id)) return true
  if (id.startsWith('packages/experimental/exec-host-ssh/tests/')) {
    const base = id.slice(id.lastIndexOf('/') + 1)
    return !EXEC_HOST_SSH_WINDOWS_ALLOWED.has(base)
  }
  return WINDOWS_UNSUPPORTED_PACKAGE_PREFIXES.some((prefix) => id.startsWith(prefix))
}

/** @param {string} id */
function isWindowsOnlyTest(id) {
  if (WINDOWS_ONLY_EXACT_TESTS.has(id)) return true
  return WINDOWS_ONLY_PREFIXES.some((prefix) => id.startsWith(prefix))
}

/**
 * Determine canonical owner package/area for a test file ID inside `vendor/deepseek-harness`.
 * @param {string} id
 * @returns {string}
 */
export function resolveTestOwner(id) {
  const pkgMatch = /^(packages\/[^/]+\/[^/]+)\//.exec(id)
  if (pkgMatch) return pkgMatch[1]
  const appMatch = /^(apps\/[^/]+)\//.exec(id)
  if (appMatch) return appMatch[1]
  const vendorImMatch = /^(vendor\/im\/[^/]+)\//.exec(id)
  if (vendorImMatch) return vendorImMatch[1]
  const vendorMatch = /^(vendor\/[^/]+)\//.exec(id)
  if (vendorMatch) return vendorMatch[1]
  if (id.startsWith('scripts/')) return 'scripts'
  if (id.startsWith('website/')) return 'website'
  return 'unknown'
}

/**
 * Check whether an owner or test ID belongs to the W1 Windows-native behavior boundary.
 * @param {string} owner
 * @param {string} [id]
 * @returns {boolean}
 */
export function isWindowsNativeArea(owner, id = '') {
  if (id && WINDOWS_W1_EXACT_SPECS.has(id)) return true
  return WINDOWS_W1_OWNER_PREFIXES.some((prefix) => owner === prefix || owner.startsWith(prefix))
}

/**
 * Resolve supported CI platforms for a test ID.
 * @param {string} id
 * @returns {CiPlatform[]}
 */
function resolveTestPlatforms(id) {
  if (isWindowsOnlyTest(id)) return ['windows']
  if (isWindowsUnsupportedTest(id)) return ['linux']
  return ['linux', 'windows']
}

/**
 * Resolve Windows tier (W0/W1/W2/none) for a test file.
 * @param {string} id
 * @param {string} owner
 * @param {CiPlatform[]} platforms
 * @returns {WindowsTier}
 */
function resolveWindowsTier(id, owner, platforms) {
  if (!platforms.includes('windows')) return 'none'
  if (WINDOWS_W0_SPECS.has(id)) return 'W0'
  if (isWindowsNativeArea(owner, id)) return 'W1'
  return 'W2'
}

/**
 * Resolve execution runtime class for a test file.
 * @param {CiPlatform[]} platforms
 * @param {boolean} requiresBuild
 * @returns {RuntimeClass}
 */
function resolveRuntimeClass(platforms, requiresBuild) {
  if (platforms.length === 1 && platforms[0] === 'windows') {
    return requiresBuild ? 'windows-native' : 'windows-source'
  }
  return requiresBuild ? 'linux-built' : 'linux-source'
}

/**
 * Estimate deterministic duration weight in ms for LPT sharding.
 * @param {string} id
 * @param {'thread-safe' | 'process-bound'} project
 * @param {Record<string, number>} durationWeights
 * @param {number} fileBytes
 * @returns {number}
 */
function estimateTestDurationMs(id, project, durationWeights, fileBytes) {
  const pinnedWeight = durationWeights[id]
  if (typeof pinnedWeight === 'number' && pinnedWeight > 0) return pinnedWeight
  const isClientUi = id.endsWith('.client.spec.ts') || id.endsWith('.tsx')
  const heuristicBase = project === 'process-bound' ? 6000 : isClientUi ? 2200 : 1400
  const sizeBonus = fileBytes > 0 ? Math.min(10000, Math.round(fileBytes / 6)) : 0
  return heuristicBase + sizeBonus
}

/**
 * Classify a single harness test file ID into its full TestDescriptor.
 * @param {string} rawId
 * @param {{ durationWeights?: Record<string, number>, fileBytes?: number }} [options]
 * @returns {TestDescriptor}
 */
export function classifyTestFile(rawId, { durationWeights = {}, fileBytes = 0 } = {}) {
  const id = normalizeRepoPath(rawId)
  const owner = resolveTestOwner(id)
  const scope = resolveTestScope(id, owner)
  const project = PROCESS_BOUND_TESTS.has(id) ? 'process-bound' : 'thread-safe'
  const requiresWhaleUi = WHALE_UI_REQUIRED_SPECS.has(id)
  const requiresBuild = BUILT_REQUIRED_SPECS.has(id) || requiresWhaleUi || owner.startsWith('packages/bundle/')
  const platforms = resolveTestPlatforms(id)
  const windowsTier = resolveWindowsTier(id, owner, platforms)
  const runtimeClass = resolveRuntimeClass(platforms, requiresBuild)
  const estimatedDurationMs = estimateTestDurationMs(id, project, durationWeights, fileBytes)

  return {
    id,
    project,
    path: `vendor/deepseek-harness/${id}`,
    owner,
    scope,
    platforms,
    requiresBuild,
    requiresWhaleUi,
    windowsTier,
    runtimeClass,
    estimatedDurationMs,
  }
}

/**
 * Recursively collect matching `*.spec.ts` / `*.spec.tsx` files under `dir`.
 * @param {string} dir
 * @param {string} harnessDir
 * @param {string[]} out
 */
function walkSpecs(dir, harnessDir, out) {
  if (!existsSync(dir)) return
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name.startsWith('.') || ent.name === 'lib' || ent.name === 'dist') continue
    const full = join(dir, ent.name)
    if (ent.isDirectory()) {
      walkSpecs(full, harnessDir, out)
    } else if (/\.spec\.tsx?$/.test(ent.name)) {
      out.push(normalizeRepoPath(relative(harnessDir, full)))
    }
  }
}

/**
 * Check whether a relative file path matches `vitest.config.ts#testIncludes`.
 * @param {string} id
 * @returns {boolean}
 */
function matchesVitestIncludes(id) {
  return /^packages\/[^/]+\/[^/]+\/tests\/.*\.spec\.tsx?$/.test(id)
    || /^vendor\/[^/]+\/tests\/.*\.spec\.tsx?$/.test(id)
    || /^vendor\/im\/[^/]+\/tests\/.*\.spec\.tsx?$/.test(id)
    || /^apps\/[^/]+\/tests\/.*\.spec\.tsx?$/.test(id)
    || /^scripts\/.*\.spec\.ts$/.test(id)
    || /^website\/tests\/.*\.spec\.ts$/.test(id)
}

/**
 * Discover all Vitest test descriptors in `vendor/deepseek-harness` (or from an explicit test ID list).
 * @param {{
 *   rootDir?: string,
 *   testIds?: readonly string[],
 *   durationWeights?: Record<string, number>,
 * }} [options]
 * @returns {TestDescriptor[]}
 */
export function discoverTestInventory({ rootDir, testIds, durationWeights = {} } = {}) {
  if (Array.isArray(testIds)) {
    return [...new Set(testIds.map(normalizeRepoPath).filter(Boolean))]
      .sort(compareStrings)
      .map((id) => classifyTestFile(id, { durationWeights }))
  }

  const harnessDir = join(resolve(rootDir || process.cwd()), 'vendor', 'deepseek-harness')
  if (!existsSync(harnessDir)) return []

  /** @type {string[]} */
  const rawIds = []
  for (const top of ['packages', 'vendor', 'apps', 'scripts', 'website']) {
    walkSpecs(join(harnessDir, top), harnessDir, rawIds)
  }

  return [...new Set(rawIds.filter(matchesVitestIncludes))]
    .sort(compareStrings)
    .map((id) => {
      let fileBytes = 0
      try {
        fileBytes = statSync(join(harnessDir, id)).size
      } catch {
        fileBytes = 0
      }
      return classifyTestFile(id, { durationWeights, fileBytes })
    })
}
