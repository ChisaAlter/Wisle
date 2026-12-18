#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { appendFileSync, readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join, resolve } from 'node:path'
import { modules as mutationModules } from './mutation/critical-boundaries.mjs'

const MUTATION_GATED_TESTS = new Set(mutationModules.map((item) => item.test))

/** @returns {string[]} */
function collectGeneratedArtifactWatchPaths() {
  try {
    const registry = JSON.parse(readFileSync(new URL('./generated-artifacts.json', import.meta.url), 'utf8'))
    const paths = []
    for (const entry of Object.values(registry.artifacts ?? {})) {
      paths.push(
        ...entry.rebuild?.inputs ?? [],
        ...entry.rebuild?.outputs ?? [],
        ...entry.hashed?.sources ?? [],
        ...entry.hashed?.artifacts ?? [],
        ...entry.artifacts?.sources ?? [],
        ...entry.artifacts?.paths ?? [],
      )
    }
    return paths
  } catch {
    return []
  }
}

const generatedWatch = collectGeneratedArtifactWatchPaths()

/** @typedef {{ product: boolean, packaging: boolean, harness: boolean, harness_full: boolean, vendor_plugins: boolean, whale_web: boolean, remote: boolean, tools: boolean, motion: boolean, android: boolean }} CiScope */
/** @typedef {keyof CiScope} ScopeKey */
/** @typedef {Map<string, ReadonlySet<string> | readonly string[]> | Record<string, ReadonlySet<string> | readonly string[]>} HarnessConsumerMap */
/** @typedef {{ manual?: boolean, rootDir?: string, harnessConsumers?: HarnessConsumerMap | null }} SelectChecksOptions */

const DEFAULT_ROOT_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)))
const CI_INFRA_RE = /^\.github\/(?:workflows|actions)\//
const PACKAGE_MANIFEST_RE = /^package(-lock)?\.json$/
const MAX_TARGETED_HARNESS_PACKAGES = 6
const MAX_GIT_DIFF_OUTPUT_BYTES = 64 * 1024 * 1024
const DEP_FIELDS = /** @type {const} */ (['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'])

/** @type {{ loaded: boolean, value: Map<string, Set<string>> | null }} */
const defaultHarnessDepsCache = { loaded: false, value: null }

/** @param {string} name */
function isIgnoredWorkspaceDir(name) {
  return name.startsWith('.') || name === 'node_modules'
}

/**
 * @param {string} manifestPath
 * @returns {Record<string, any>}
 */
function readWorkspaceManifest(manifestPath) {
  const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid package manifest: ${manifestPath}`)
  }
  return parsed
}

/**
 * @param {string} harnessDir
 * @returns {{ rel: string, data: Record<string, any> }[]}
 */
function collectWorkspaceManifests(harnessDir) {
  /** @type {{ rel: string, data: Record<string, any> }[]} */
  const manifests = []
  const packagesDir = join(harnessDir, 'packages')
  for (const cat of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!cat.isDirectory() || isIgnoredWorkspaceDir(cat.name)) continue
    const catDir = join(packagesDir, cat.name)
    for (const pkg of readdirSync(catDir, { withFileTypes: true })) {
      if (!pkg.isDirectory() || isIgnoredWorkspaceDir(pkg.name)) continue
      manifests.push({
        rel: `packages/${cat.name}/${pkg.name}`,
        data: readWorkspaceManifest(join(catDir, pkg.name, 'package.json')),
      })
    }
  }
  const appsDir = join(harnessDir, 'apps')
  for (const app of readdirSync(appsDir, { withFileTypes: true })) {
    if (!app.isDirectory() || isIgnoredWorkspaceDir(app.name)) continue
    manifests.push({
      rel: `apps/${app.name}`,
      data: readWorkspaceManifest(join(appsDir, app.name, 'package.json')),
    })
  }
  return manifests
}

/**
 * @param {{ rel: string, data: Record<string, any> }[]} manifests
 * @returns {Map<string, Set<string>>}
 */
function buildReverseDeps(manifests) {
  /** @type {Map<string, string>} */
  const nameToRel = new Map()
  for (const { rel, data } of manifests) {
    if (typeof data.name === 'string' && data.name) nameToRel.set(data.name, rel)
  }
  /** @type {Map<string, Set<string>>} */
  const consumers = new Map()
  for (const { rel, data } of manifests) {
    if (rel.startsWith('packages/bundle/')) continue
    for (const field of DEP_FIELDS) {
      const deps = data[field]
      if (!deps || typeof deps !== 'object' || Array.isArray(deps)) continue
      for (const depName of Object.keys(deps)) {
        const targetRel = nameToRel.get(depName)
        if (!targetRel || targetRel === rel) continue
        let set = consumers.get(targetRel)
        if (!set) {
          set = new Set()
          consumers.set(targetRel, set)
        }
        set.add(rel)
      }
    }
  }
  return consumers
}

/**
 * Read `vendor/deepseek-harness/packages/*\/*\/package.json` and `apps/*\/package.json`
 * to build a reverse-dependency map of non-bundle workspace consumers.
 * Returns `null` (fail closed) if the workspace directory or any manifest cannot be read or parsed.
 * @param {string} [rootDir]
 * @returns {Map<string, Set<string>> | null}
 */
export function loadHarnessReverseDeps(rootDir) {
  const useDefault = rootDir === undefined
  if (useDefault && defaultHarnessDepsCache.loaded) return defaultHarnessDepsCache.value
  const resolvedRoot = useDefault ? DEFAULT_ROOT_DIR : resolve(rootDir)
  /** @type {Map<string, Set<string>> | null} */
  let result = null
  try {
    const manifests = collectWorkspaceManifests(join(resolvedRoot, 'vendor', 'deepseek-harness'))
    if (manifests.length > 0) result = buildReverseDeps(manifests)
  } catch {
    result = null
  }
  if (useDefault) {
    defaultHarnessDepsCache.loaded = true
    defaultHarnessDepsCache.value = result
  }
  return result
}

/**
 * @param {string} pkgRel
 * @param {HarnessConsumerMap | null} harnessConsumers
 * @returns {boolean}
 */
function hasNonBundleConsumer(pkgRel, harnessConsumers) {
  if (harnessConsumers === null) return true
  const entry = harnessConsumers instanceof Map
    ? harnessConsumers.get(pkgRel)
    : Object.hasOwn(harnessConsumers, pkgRel) ? harnessConsumers[pkgRel] : undefined
  if (!entry) return false
  for (const consumer of entry) {
    if (!consumer.startsWith('packages/bundle/')) return true
  }
  return false
}

/** @param {string} path */
function isDeepseekHarnessPath(path) {
  return path.startsWith('vendor/deepseek-harness/')
}

/**
 * @param {string} path
 * @param {HarnessConsumerMap | null} harnessConsumers
 * @returns {string | null}
 */
function extractLeafHarnessPackage(path, harnessConsumers) {
  if (harnessConsumers === null) return null
  const match = /^vendor\/deepseek-harness\/(packages\/(?:client|host)\/[a-z0-9-]+)\//.exec(path)
  if (!match) return null
  return hasNonBundleConsumer(match[1], harnessConsumers) ? null : match[1]
}

/** @param {string} path */
function isVendorPluginPath(path) {
  return /^(vendor\/(?!deepseek-harness\/)[^/]+|dsh-acp)\//.test(path)
}

/** @param {string} path */
function isDshWhalePath(path) {
  return path.startsWith('vendor/dsh-whale/')
}

/** @param {string} path */
function isDesktopChromeWebPath(path) {
  return /^src\/main\/(?:chrome|harness-chrome-inject)/.test(path)
}

/** @param {string} path */
function isRemotePath(path) {
  return path.startsWith('vendor/chisacode-remote/') ||
    path.startsWith('mobile/web/') ||
    /^src\/main\/(?:dshd-|dsh-remote|mobile-web|remote-)/.test(path) ||
    /^src\/shared\/(?:dshd-|lan\.)/.test(path) ||
    /^scripts\/(?:prepare-dshd-remote|bundle-chisacode-mobile-client|link-chisacode-deps|test-remote-ci|lib\/dshd-remote-runtime)/.test(path)
}

/** @param {string} path */
function isAndroidPath(path) {
  return (path.startsWith('mobile/android/') && !/\.md$/i.test(path)) ||
    path === 'scripts/android-version.mjs' ||
    path === 'scripts/prepare-whale-ui.mjs' ||
    path.startsWith('src/whale-ui/')
}

/** @param {string} path */
function isAgentPolicyPath(path) {
  return path === 'AGENTS.md' ||
    path === 'CLAUDE.md' ||
    path === 'GEMINI.md' ||
    path.startsWith('.devin/')
}

/** @param {string} path */
function isIgnoredDocPath(path) {
  if (isAgentPolicyPath(path)) return false
  return /^(docs\/|\.agents\/)/.test(path) ||
    (path.startsWith('.cursor/') && !path.startsWith('.cursor/rules/')) ||
    /^[^/]+\.(md|i18n\.yaml)$/.test(path) ||
    /^\.github\/(ISSUE_TEMPLATE\/|.*\.md$)/.test(path) ||
    /^(vendor\/[^/]+|dsh-acp)\/(docs\/|\.agents\/|\.github\/|[^/]+\.md$)/.test(path)
}

/** @param {string} path */
function isTypecheckSourcePath(path) {
  return /^tsconfig\.check(\.(dom|launcher|pet))?\.json$/.test(path) ||
    (/^(src\/(shared|preload|main|main-launcher|host|launcher|renderer|whale-ui)\/|mobile\/web\/|types\/)/.test(path) && !/\.test\.(js|mjs|cjs)$/.test(path))
}

/** @param {string} path */
function isToolOnlyInfraPath(path) {
  return path === 'knip.json' ||
    path === '.github/zizmor.yml' ||
    path.startsWith('.cursor/rules/') ||
    (path.startsWith('tools/') && !path.startsWith('tools/desktop-qa/')) ||
    path.startsWith('.githooks/') ||
    isAgentPolicyPath(path) ||
    /^\.github\/workflows\/(?:(?:magpie-)?cnb-mirror|fuzz|flaky|desktop-performance|release-android)\.yml$/.test(path) ||
    /^scripts\/(verify-md-links\.mjs|check-regression-guards\.mjs|check-project-guards\.mjs|lib\/(?:gate|cnb-client)\.mjs|publish-release\.mjs|publish-macos-supplement\.mjs|sync-cnb\.mjs|sync-magpie-cnb\.mjs|release-download\.mjs|ci-scope\.mjs)$/.test(path)
}

/** @param {string} path */
function isGeneratedWatchPath(path) {
  return generatedWatch.some((watch) => path === watch || path.startsWith(watch + '/'))
}

/** @param {string} path */
function isHarnessTrigger(path) {
  return isDeepseekHarnessPath(path) ||
    path === 'vendor/harness-upstream.json' ||
    /^src\/shared\/harness-(?:desktop-forks.*|upstream\.js|sync\.js)$/.test(path) ||
    /^src\/(?:preload\/index|main\/(?:dsh|harness-chrome-inject))\.js$/.test(path) ||
    /^scripts\/(?:setup-harness\.js|sync-upstream\.js|check-skip-compose-contract\.js|check-built-shell\.mjs)$/.test(path) ||
    path === '.nvmrc' ||
    path.startsWith('.github/actions/')
}

/** @param {string} path */
function isPackagingPath(path) {
  return PACKAGE_MANIFEST_RE.test(path) ||
    /^(pnpm(-lock\.yaml|-workspace\.yaml)|\.npmrc|electron-builder.*\.yml)$/.test(path) ||
    /^(build\/|assets\/icon)/.test(path) ||
    CI_INFRA_RE.test(path) ||
    path === 'vendor/harness-upstream.json' ||
    path === 'vendor/deepseek-harness/package.json' ||
    path === 'vendor/deepseek-harness/pnpm-lock.yaml' ||
    /^scripts\/(?:after-pack.*|run-electron-builder\.cjs|prepare-.*|build-dsh-whale-client\.mjs|build-window-acrylic\.cjs|build-bg-desktop-host\.cjs|run-packaged-smoke\.mjs|smoke-workspace\.mjs|windows-directory-installer\.cjs|lib\/windows-integrity\.cjs|production-runtime\.js|runtime-archive\.js|runtime-instance-graph\.js|install-harness\.cjs|check-app-asar-qa\.js|check-mac-icon\.js|plugin-build-esbuild\.mjs|check-release-assets\.mjs|setup-harness\.js|check-harness-client-freshness\.mjs)$/.test(path)
}

/**
 * @param {string} path
 * @param {CiScope} scope
 * @param {Set<string>} leafHarnessPackages
 * @param {() => HarnessConsumerMap | null} getHarnessConsumers
 */
function markHarnessTrigger(path, scope, leafHarnessPackages, getHarnessConsumers) {
  scope.harness = true
  const leaf = extractLeafHarnessPackage(path, getHarnessConsumers())
  if (leaf) leafHarnessPackages.add(leaf)
  else scope.harness_full = true
}

/**
 * @param {string} path
 * @param {CiScope} scope
 * @param {Set<string>} leafHarnessPackages
 * @param {() => HarnessConsumerMap | null} getHarnessConsumers
 */
function classifyTestPath(path, scope, leafHarnessPackages, getHarnessConsumers) {
  if (path.startsWith('mobile/android/')) {
    scope.android = true
    return
  }
  if (!path.startsWith('scripts/')) scope.product = true
  if (MUTATION_GATED_TESTS.has(path)) scope.tools = true
  if (isDeepseekHarnessPath(path)) {
    markHarnessTrigger(path, scope, leafHarnessPackages, getHarnessConsumers)
    scope.whale_web = true
  }
  if (isVendorPluginPath(path)) scope.vendor_plugins = true
  if (isDshWhalePath(path) || isDesktopChromeWebPath(path)) scope.whale_web = true
  if (isRemotePath(path)) scope.remote = true
}

/** @param {string} path */
function isMotionPath(path) {
  return /^src\/main\/(native-window-motion|window-|index\.js|chrome-theme|shell-silhouette)/.test(path) ||
    path.startsWith('src/native/') ||
    path === 'scripts/build-window-acrylic.cjs' ||
    PACKAGE_MANIFEST_RE.test(path) ||
    /^vendor\/deepseek-harness\/(?:packages\/client\/(?:web|ui-theme|ui-layout)|apps\/desktop)\//.test(path)
}

/** @param {string} path */
function isVendorProvenancePath(path) {
  return path.startsWith('vendor/')
}

/** @type {readonly { scopes: readonly ScopeKey[], test: (path: string) => boolean }[]} */
const SCOPE_RULES = [
  {
    scopes: ['product'],
    test: (path) => /^(src\/|mobile\/web\/|dsh-acp\/|assets\/|build\/)/.test(path) ||
      /^(pnpm(-lock\.yaml|-workspace\.yaml)|\.npmrc|electron-builder.*\.yml)$/.test(path),
  },
  {
    scopes: ['product', 'tools'],
    test: (path) => /^(eslint\.config\.mjs|eslint-suppressions\.json|\.nvmrc)$/.test(path) ||
      CI_INFRA_RE.test(path) ||
      path.startsWith('scripts/') ||
      path.startsWith('tools/desktop-qa/') ||
      path.startsWith('packages/desktop-sdk/'),
  },
  { scopes: ['android'], test: isAndroidPath },
  { scopes: ['product', 'tools'], test: isVendorProvenancePath },
  {
    scopes: ['product', 'tools', 'motion'],
    test: (path) => PACKAGE_MANIFEST_RE.test(path),
  },
  { scopes: ['packaging'], test: isPackagingPath },
  { scopes: ['vendor_plugins'], test: isVendorPluginPath },
  {
    scopes: ['whale_web'],
    test: (path) => isDshWhalePath(path) ||
      isDesktopChromeWebPath(path) ||
      /^scripts\/(?:build-dsh-whale-client|run-whale-big-fish-qa|qa-header-alignment|lib\/header-alignment-audit)\.mjs$/.test(path),
  },
  { scopes: ['remote'], test: isRemotePath },
  { scopes: ['tools'], test: isGeneratedWatchPath },
  { scopes: ['motion'], test: isMotionPath },
]

/**
 * @param {string} path
 * @param {CiScope} scope
 * @param {Set<string>} leafHarnessPackages
 * @param {() => HarnessConsumerMap | null} getHarnessConsumers
 */
function classifyPath(path, scope, leafHarnessPackages, getHarnessConsumers) {
  if (path.startsWith('scripts/') || path.startsWith('dsh-acp/') || isTypecheckSourcePath(path)) scope.tools = true
  if (isToolOnlyInfraPath(path)) { scope.tools = true; return }
  if (/\.test\.(js|mjs)$/.test(path)) { classifyTestPath(path, scope, leafHarnessPackages, getHarnessConsumers); return }
  if (isHarnessTrigger(path)) markHarnessTrigger(path, scope, leafHarnessPackages, getHarnessConsumers)
  for (const rule of SCOPE_RULES) {
    if (!rule.test(path)) continue
    for (const key of rule.scopes) scope[key] = true
  }
}

/**
 * @param {string[]} paths
 * @param {SelectChecksOptions} [options]
 * @returns {{ scope: CiScope, leafHarnessPackages: Set<string> }}
 */
function analyzePaths(paths, { manual = false, rootDir, harnessConsumers } = {}) {
  const scope = {
    product: manual,
    packaging: manual,
    harness: manual,
    harness_full: manual,
    vendor_plugins: manual,
    whale_web: manual,
    remote: manual,
    tools: manual,
    motion: manual,
    android: manual,
  }
  /** @type {Set<string>} */
  const leafHarnessPackages = new Set()
  let resolvedConsumers = harnessConsumers
  let loadedConsumers = harnessConsumers !== undefined
  const getHarnessConsumers = () => {
    if (!loadedConsumers) {
      resolvedConsumers = loadHarnessReverseDeps(rootDir)
      loadedConsumers = true
    }
    return resolvedConsumers ?? null
  }
  for (const path of paths) {
    if (!isIgnoredDocPath(path)) classifyPath(path, scope, leafHarnessPackages, getHarnessConsumers)
  }
  if (scope.harness) {
    scope.whale_web = true
    if (leafHarnessPackages.size === 0 || leafHarnessPackages.size > MAX_TARGETED_HARNESS_PACKAGES) {
      scope.harness_full = true
    }
  }
  return { scope, leafHarnessPackages }
}

/**
 * @param {string[]} paths
 * @param {SelectChecksOptions} [options]
 * @returns {CiScope}
 */
export function selectChecks(paths, options = {}) {
  return analyzePaths(paths, options).scope
}

/**
 * @param {string[]} paths
 * @param {SelectChecksOptions} [options]
 * @returns {string}
 */
export function selectHarnessTargets(paths, options = {}) {
  const { scope, leafHarnessPackages } = analyzePaths(paths, options)
  if (!scope.harness || scope.harness_full) return ''
  return [...leafHarnessPackages].sort().join(' ')
}

const HARNESS_TARGET_RE = /^packages\/(?:client|host)\/[a-z0-9-]+$/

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
 */
export function versionChanged(baseManifest, headManifest) {
  return JSON.parse(headManifest).version !== JSON.parse(baseManifest).version
}

/**
 * @param {CiScope} scope
 * @param {{ release?: boolean, mainPush?: boolean }} [options]
 */
export function applyEventScope(scope, { release = false, mainPush = false } = {}) {
  const result = { ...scope, release: Boolean(release) }
  if (mainPush && result.product) result.packaging = true
  if (mainPush && result.harness) result.harness_full = true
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

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.includes('--run-targeted-harness')) {
    const targets = parseTargetedHarnessArgs(process.env.HARNESS_TARGETS || '')
    execFileSync(
      process.execPath,
      ['node_modules/pnpm/bin/pnpm.mjs', '--dir', 'vendor/deepseek-harness', 'exec', 'vitest', 'run', '--passWithNoTests', ...targets, '--maxWorkers', '2'],
      { stdio: 'inherit' },
    )
  } else {
    const base = process.env.BASE_SHA
    const manual = process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' || !base || /^0+$/.test(base)
    const paths = manual
      ? []
      : execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', base, 'HEAD'], {
        encoding: 'utf8',
        maxBuffer: MAX_GIT_DIFF_OUTPUT_BYTES,
      }).split('\0').filter(Boolean)
    const mainPush = !manual && process.env.GITHUB_EVENT_NAME === 'push' && process.env.GITHUB_REF === 'refs/heads/main'
    /** @param {string} rev */
    const manifest = (rev) => execFileSync('git', ['show', rev + ':package.json'], { encoding: 'utf8' })
    const release = mainPush && versionChanged(manifest(base), manifest('HEAD'))
    const scope = applyEventScope(selectChecks(paths, { manual }), { release, mainPush })
    const harnessTargets = scope.harness && !scope.harness_full ? selectHarnessTargets(paths, { manual }) : ''
    if (scope.harness && !scope.harness_full && !harnessTargets) scope.harness_full = true
    const output = [...Object.entries(scope), ['harness_targets', harnessTargets]].map(([name, value]) => name + '=' + value).join('\n') + '\n'
    console.log(output.trim())
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output)
  }
}
