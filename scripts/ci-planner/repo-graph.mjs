import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, posix, resolve } from 'node:path'
import { compareStrings, normalizeRepoPath } from './change-set.mjs'

/** @typedef {'package' | 'bundle' | 'app' | 'vendor' | 'contract' | 'wisle'} GraphNodeKind */
/**
 * @typedef {{
 *   id: string,
 *   kind: GraphNodeKind,
 *   npmName?: string,
 *   dshClientInject?: string[],
 *   cordisProvides?: string[],
 *   cordisInjects?: string[],
 * }} GraphNode
 */
/**
 * @typedef {{
 *   nodes: Map<string, GraphNode>,
 *   nameToNode: Map<string, string>,
 *   forwardDeps: Map<string, Set<string>>,
 *   reverseDeps: Map<string, Set<string>>,
 *   edgeKinds: Map<string, Map<string, Set<string>>>,
 *   generatedWatchPaths: string[],
 *   generatedArtifacts: Map<string, { inputs: string[], outputs: string[] }>,
 *   broken: boolean,
 *   errors: string[],
 * }} UnifiedGraph
 */
/**
 * @typedef {{
 *   affectedPackages: string[],
 *   affectedBundles: string[],
 *   affectedContracts: string[],
 *   affectedWisleNodes: string[],
 *   traversalEdges: { from: string, to: string, kinds: string[] }[],
 * }} ReverseClosureResult
 */

const RUNTIME_DEP_FIELDS = /** @type {const} */ (['dependencies', 'peerDependencies', 'optionalDependencies'])
const ENTRY_CANDIDATES = /** @type {const} */ (['src/index.ts', 'src/client/index.ts', 'src/host/index.ts'])
const IMPORT_SPECIFIER_RE = /(?:from|import|require)\s*\(?['"]([^'"]+)['"]\)?/g
const CORDIS_PROVIDE_RE = /(?:ctx\.provide\s*\(\s*['"]([a-zA-Z0-9_.-]+)['"]|static\s+(?:readonly\s+)?name\s*=\s*['"]([a-zA-Z0-9_.-]+)['"])/g
const CORDIS_INJECT_ARRAY_RE = /(?:export\s+const|static(?:\s+readonly)?)\s+inject\s*=\s*\[([\s\S]*?)\]/g
const CORDIS_INJECT_OBJ_RE = /(?:export\s+const|static(?:\s+readonly)?)\s+inject\s*=\s*\{([\s\S]*?)\}/g
const STRING_LITERAL_RE = /['"]([a-zA-Z0-9_.-]+)['"]/g
const OBJ_KEY_RE = /['"]?([a-zA-Z0-9_.-]+)['"]?\s*:/g
const PATCH_PLUGIN_NAME_RE = /(@deepseek-ai\/[a-z0-9-]+|dsh-[a-z0-9-]+)/g

/** @param {string} name */
function isIgnoredDir(name) {
  return name.startsWith('.') || name === 'node_modules' || name === 'lib' || name === 'dist'
}

/** @returns {UnifiedGraph} */
export function createEmptyGraph() {
  return {
    nodes: new Map(),
    nameToNode: new Map(),
    forwardDeps: new Map(),
    reverseDeps: new Map(),
    edgeKinds: new Map(),
    generatedWatchPaths: [],
    generatedArtifacts: new Map(),
    broken: false,
    errors: [],
  }
}

/**
 * Add or merge a node into the unified graph.
 * @param {UnifiedGraph} graph
 * @param {GraphNode} node
 */
export function addGraphNode(graph, node) {
  const existing = graph.nodes.get(node.id)
  if (!existing) {
    graph.nodes.set(node.id, { ...node })
  } else {
    if (node.npmName && !existing.npmName) existing.npmName = node.npmName
    if (node.dshClientInject?.length) {
      existing.dshClientInject = [...new Set([...(existing.dshClientInject || []), ...node.dshClientInject])].sort(compareStrings)
    }
    if (node.cordisProvides?.length) {
      existing.cordisProvides = [...new Set([...(existing.cordisProvides || []), ...node.cordisProvides])].sort(compareStrings)
    }
    if (node.cordisInjects?.length) {
      existing.cordisInjects = [...new Set([...(existing.cordisInjects || []), ...node.cordisInjects])].sort(compareStrings)
    }
  }
  if (node.npmName) graph.nameToNode.set(node.npmName, node.id)
}

/** @param {UnifiedGraph} graph @param {string} consumer @param {string} dependency @param {string} kind */
export function addDependencyEdge(graph, consumer, dependency, kind) {
  if (!consumer || !dependency || consumer === dependency) return
  const fwd = graph.forwardDeps.get(consumer) ?? new Set()
  fwd.add(dependency)
  graph.forwardDeps.set(consumer, fwd)
  const rev = graph.reverseDeps.get(dependency) ?? new Set()
  rev.add(consumer)
  graph.reverseDeps.set(dependency, rev)
  const depEdgeMap = graph.edgeKinds.get(dependency) ?? new Map()
  const kinds = depEdgeMap.get(consumer) ?? new Set()
  kinds.add(kind)
  depEdgeMap.set(consumer, kinds)
  graph.edgeKinds.set(dependency, depEdgeMap)
}

/**
 * Strip single-line and block comments from JSONC text while preserving strings.
 * @param {string} text
 * @returns {string}
 */
function stripJsoncComments(text) {
  let out = ''
  let inStr = false
  let esc = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    const next = text[i + 1]
    if (inStr) {
      out += ch
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') {
      inStr = true
      out += ch
      continue
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1
      out += '\n'
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1
      i += 1
      continue
    }
    out += ch
  }
  return out.replace(/,\s*([}\]])/g, '$1')
}

/**
 * Parse a package.json safely, returning null on invalid JSON or non-object.
 * @param {string} raw
 * @returns {Record<string, any> | null}
 */
function parseManifestJson(raw) {
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed
  } catch {
    return null
  }
}

/**
 * Classify workspace package path into GraphNodeKind.
 * @param {string} rel
 * @returns {GraphNodeKind}
 */
function classifyHarnessNodeKind(rel) {
  if (rel.startsWith('packages/bundle/')) return 'bundle'
  if (rel.startsWith('apps/')) return 'app'
  if (rel.startsWith('vendor/')) return 'vendor'
  return 'package'
}

/**
 * Collect all workspace manifests under `vendor/deepseek-harness`.
 * @param {string} harnessDir
 * @returns {{ manifests: { rel: string, data: Record<string, any> }[], errors: string[] }}
 */
function collectHarnessManifests(harnessDir) {
  /** @type {{ rel: string, data: Record<string, any> }[]} */
  const manifests = []
  /** @type {string[]} */
  const errors = []

  const packagesDir = join(harnessDir, 'packages')
  if (!existsSync(packagesDir)) {
    return { manifests, errors: [`missing_dir:${packagesDir}`] }
  }

  /**
   * @param {string} containerDir
   * @param {string} prefix
   * @param {boolean} nested
   */
  const scanContainer = (containerDir, prefix, nested) => {
    if (!existsSync(containerDir)) return
    for (const ent of readdirSync(containerDir, { withFileTypes: true })) {
      if (!ent.isDirectory() || isIgnoredDir(ent.name)) continue
      const childDir = join(containerDir, ent.name)
      const directManifest = join(childDir, 'package.json')
      if (existsSync(directManifest)) {
        const parsed = parseManifestJson(readFileSync(directManifest, 'utf8'))
        if (!parsed) errors.push(`invalid_manifest:${prefix}/${ent.name}/package.json`)
        else manifests.push({ rel: `${prefix}/${ent.name}`, data: parsed })
        continue
      }
      if (!nested) continue
      for (const sub of readdirSync(childDir, { withFileTypes: true })) {
        if (!sub.isDirectory() || isIgnoredDir(sub.name)) continue
        const subManifest = join(childDir, sub.name, 'package.json')
        if (!existsSync(subManifest)) continue
        const parsed = parseManifestJson(readFileSync(subManifest, 'utf8'))
        if (!parsed) errors.push(`invalid_manifest:${prefix}/${ent.name}/${sub.name}/package.json`)
        else manifests.push({ rel: `${prefix}/${ent.name}/${sub.name}`, data: parsed })
      }
    }
  }

  scanContainer(packagesDir, 'packages', true)
  scanContainer(join(harnessDir, 'apps'), 'apps', false)
  scanContainer(join(harnessDir, 'vendor'), 'vendor', true)

  manifests.sort((a, b) => compareStrings(a.rel, b.rel))
  return { manifests, errors }
}

/**
 * Extract Cordis service provides & injects and static import specifiers from entry source text.
 * @param {string} source
 * @returns {{ provides: string[], injects: string[], imports: string[] }}
 */
function scanEntrySource(source) {
  /** @type {Set<string>} */
  const provides = new Set()
  /** @type {Set<string>} */
  const injects = new Set()
  /** @type {Set<string>} */
  const imports = new Set()

  for (const m of source.matchAll(CORDIS_PROVIDE_RE)) {
    const svc = m[1] || m[2]
    if (svc) provides.add(svc)
  }
  for (const m of source.matchAll(CORDIS_INJECT_ARRAY_RE)) {
    for (const lit of m[1].matchAll(STRING_LITERAL_RE)) {
      if (lit[1]) injects.add(lit[1].split('.')[0])
    }
  }
  for (const m of source.matchAll(CORDIS_INJECT_OBJ_RE)) {
    for (const key of m[1].matchAll(OBJ_KEY_RE)) {
      if (key[1]) injects.add(key[1].split('.')[0])
    }
  }
  for (const m of source.matchAll(IMPORT_SPECIFIER_RE)) {
    if (m[1]) imports.add(m[1])
  }

  return {
    provides: [...provides].sort(compareStrings),
    injects: [...injects].sort(compareStrings),
    imports: [...imports].sort(compareStrings),
  }
}

/**
 * Load tsconfig.base.json paths mapping alias -> target workspace node ID.
 * @param {string} harnessDir
 * @returns {Map<string, string>}
 */
function loadTsconfigAliasMap(harnessDir) {
  /** @type {Map<string, string>} */
  const aliasToNode = new Map()
  const tsconfigPath = join(harnessDir, 'tsconfig.base.json')
  if (!existsSync(tsconfigPath)) return aliasToNode
  try {
    const raw = readFileSync(tsconfigPath, 'utf8')
    const parsed = JSON.parse(stripJsoncComments(raw))
    const pathsObj = parsed?.compilerOptions?.paths
    if (!pathsObj || typeof pathsObj !== 'object') return aliasToNode
    for (const [alias, targets] of Object.entries(pathsObj)) {
      if (!Array.isArray(targets) || !targets.length) continue
      const target = normalizeRepoPath(String(targets[0] || ''))
      const pkgMatch = /^(packages\/[^/]+\/[^/]+|apps\/[^/]+|vendor\/im\/[^/]+|vendor\/[^/]+)(?:\/|$)/.exec(target)
      if (!pkgMatch) continue
      const cleanAlias = alias.replace(/\/\*$/, '')
      aliasToNode.set(cleanAlias, pkgMatch[1])
    }
  } catch {
    // Non-fatal here; tsconfig changes themselves trigger fail-closed fallback in impact-resolver.
  }
  return aliasToNode
}

/**
 * Resolve an import specifier from a workspace package to a target workspace node ID if local.
 * @param {string} fromRel
 * @param {string} entryRel
 * @param {string} specifier
 * @param {UnifiedGraph} graph
 * @param {Map<string, string>} aliasMap
 * @returns {string | null}
 */
function resolveImportToNode(fromRel, entryRel, specifier, graph, aliasMap) {
  if (specifier.startsWith('.')) {
    const resolved = posix.normalize(posix.join(dirname(`${fromRel}/${entryRel}`), specifier))
    const match = /^(packages\/[^/]+\/[^/]+|apps\/[^/]+|vendor\/im\/[^/]+|vendor\/[^/]+)(?:\/|$)/.exec(resolved)
    return match && graph.nodes.has(match[1]) ? match[1] : null
  }
  const direct = graph.nameToNode.get(specifier) || aliasMap.get(specifier)
  if (direct) return direct
  const parts = specifier.split('/')
  const pkgName = specifier.startsWith('@') && parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0]
  return graph.nameToNode.get(pkgName) || aliasMap.get(pkgName) || null
}

/**
 * Register manifest nodes in the unified graph.
 * @param {UnifiedGraph} graph
 * @param {{ rel: string, data: Record<string, any> }[]} manifests
 */
function registerManifestNodes(graph, manifests) {
  for (const { rel, data } of manifests) {
    const rawInject = Array.isArray(data.dsh?.client?.inject) ? data.dsh.client.inject : []
    const dshInject = rawInject.filter((/** @type {unknown} */ item) => typeof item === 'string')
    addGraphNode(graph, {
      id: rel,
      kind: classifyHarnessNodeKind(rel),
      npmName: typeof data.name === 'string' && data.name ? data.name : undefined,
      dshClientInject: dshInject,
    })
  }
}

/**
 * Wire runtime and dev dependency edges for a single manifest.
 * @param {UnifiedGraph} graph
 * @param {string} rel
 * @param {Record<string, any>} data
 */
function wireSingleManifestDeps(graph, rel, data) {
  for (const field of RUNTIME_DEP_FIELDS) {
    const deps = data[field]
    if (!deps || typeof deps !== 'object' || Array.isArray(deps)) continue
    for (const depName of Object.keys(deps)) {
      const target = graph.nameToNode.get(depName)
      if (target) addDependencyEdge(graph, rel, target, 'package-dep')
    }
  }
  const devDeps = data.devDependencies
  if (devDeps && typeof devDeps === 'object' && !Array.isArray(devDeps)) {
    for (const depName of Object.keys(devDeps)) {
      const target = graph.nameToNode.get(depName)
      if (target) addDependencyEdge(graph, rel, target, 'package-dev-dep')
    }
  }
}

/**
 * Wire `dsh.client.inject` and `dsh.client.external` edges for a single manifest.
 * @param {UnifiedGraph} graph
 * @param {string} rel
 * @param {Record<string, any>} data
 */
function wireClientManifestRefs(graph, rel, data) {
  const clientMeta = data.dsh?.client
  if (!clientMeta || typeof clientMeta !== 'object') return
  const refs = [
    ...(Array.isArray(clientMeta.inject) ? clientMeta.inject : []),
    ...(Array.isArray(clientMeta.external) ? clientMeta.external : []),
  ]
  for (const rawRef of refs) {
    if (typeof rawRef !== 'string') continue
    const parts = rawRef.split('/')
    const pkgName = rawRef.startsWith('@') && parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0]
    const target = graph.nameToNode.get(rawRef) || graph.nameToNode.get(pkgName)
    if (target) addDependencyEdge(graph, rel, target, 'cordis-manifest')
  }
}

/**
 * Register package.json dependencies and dsh.client.inject/external edges.
 * @param {UnifiedGraph} graph
 * @param {{ rel: string, data: Record<string, any> }[]} manifests
 */
function wireManifestEdges(graph, manifests) {
  registerManifestNodes(graph, manifests)
  for (const { rel, data } of manifests) {
    wireSingleManifestDeps(graph, rel, data)
    wireClientManifestRefs(graph, rel, data)
  }
}

/**
 * Scan package entry files for static cross-package imports and Cordis service provide/inject edges.
 * @param {UnifiedGraph} graph
 * @param {string} harnessDir
 * @param {{ rel: string, data: Record<string, any> }[]} manifests
 */
function wireSourceAndCordisEdges(graph, harnessDir, manifests) {
  const aliasMap = loadTsconfigAliasMap(harnessDir)
  /** @type {Map<string, Set<string>>} */
  const serviceProviders = new Map()
  /** @type {Map<string, Set<string>>} */
  const serviceConsumers = new Map()

  for (const { rel } of manifests) {
    for (const entryRel of ENTRY_CANDIDATES) {
      const entryPath = join(harnessDir, rel, entryRel)
      if (!existsSync(entryPath)) continue
      const scanned = scanEntrySource(readFileSync(entryPath, 'utf8'))
      const node = graph.nodes.get(rel)
      if (node && (scanned.provides.length || scanned.injects.length)) {
        addGraphNode(graph, {
          id: rel,
          kind: node.kind,
          cordisProvides: scanned.provides,
          cordisInjects: scanned.injects,
        })
      }
      for (const svc of scanned.provides) {
        let providers = serviceProviders.get(svc)
        if (!providers) {
          providers = new Set()
          serviceProviders.set(svc, providers)
        }
        providers.add(rel)
      }
      for (const svc of scanned.injects) {
        let consumers = serviceConsumers.get(svc)
        if (!consumers) {
          consumers = new Set()
          serviceConsumers.set(svc, consumers)
        }
        consumers.add(rel)
      }
      for (const spec of scanned.imports) {
        const target = resolveImportToNode(rel, entryRel, spec, graph, aliasMap)
        if (target) addDependencyEdge(graph, rel, target, 'static-import')
      }
    }
  }

  for (const [svc, consumers] of serviceConsumers) {
    const providers = serviceProviders.get(svc)
    if (!providers) continue
    for (const consumer of consumers) {
      for (const provider of providers) {
        addDependencyEdge(graph, consumer, provider, `cordis-service:${svc}`)
      }
    }
  }
}

/**
 * Wire bundle `cordis.patch.yml` and `presets/*.patch.yml` plugin registrations into the graph.
 * @param {UnifiedGraph} graph
 * @param {string} harnessDir
 */
function wireBundlePatchEdges(graph, harnessDir) {
  const bundleRoot = join(harnessDir, 'packages', 'bundle')
  if (!existsSync(bundleRoot)) return
  for (const ent of readdirSync(bundleRoot, { withFileTypes: true })) {
    if (!ent.isDirectory() || isIgnoredDir(ent.name)) continue
    const bundleRel = `packages/bundle/${ent.name}`
    const bundleDir = join(bundleRoot, ent.name)
    /** @type {string[]} */
    const patchFiles = []
    const rootPatch = join(bundleDir, 'cordis.patch.yml')
    if (existsSync(rootPatch)) patchFiles.push(rootPatch)
    const presetsDir = join(bundleDir, 'presets')
    if (existsSync(presetsDir)) {
      for (const pf of readdirSync(presetsDir)) {
        if (pf.endsWith('.yml') || pf.endsWith('.yaml')) patchFiles.push(join(presetsDir, pf))
      }
    }
    for (const pf of patchFiles) {
      const content = readFileSync(pf, 'utf8')
      for (const match of content.matchAll(PATCH_PLUGIN_NAME_RE)) {
        const target = graph.nameToNode.get(match[1])
        if (target) addDependencyEdge(graph, bundleRel, target, 'bundle-patch')
      }
    }
  }
}

/**
 * Wire static token-mirror and client-catalog virtual contract edges.
 * @param {UnifiedGraph} graph
 */
function wireTokenMirrorAndCatalogContracts(graph) {
  const virtualNodes = /** @type {const} */ ([
    { id: 'contract:token-mirrors', kind: 'contract' },
    { id: 'contract:client-catalog', kind: 'contract' },
    { id: 'contract:desktop-plugin-loading', kind: 'contract' },
    { id: 'wisle:shared', kind: 'wisle' },
    { id: 'wisle:mobile-web', kind: 'wisle' },
    { id: 'wisle:whale-ui', kind: 'wisle' },
    { id: 'wisle:android', kind: 'wisle' },
  ])
  for (const node of virtualNodes) addGraphNode(graph, node)

  addDependencyEdge(graph, 'contract:token-mirrors', 'packages/client/ui-theme', 'token-mirror')
  addDependencyEdge(graph, 'wisle:shared', 'contract:token-mirrors', 'token-mirror')
  addDependencyEdge(graph, 'wisle:mobile-web', 'contract:token-mirrors', 'token-mirror')
  addDependencyEdge(graph, 'wisle:whale-ui', 'contract:token-mirrors', 'token-mirror')
  addDependencyEdge(graph, 'wisle:android', 'wisle:whale-ui', 'whale-ui-consumer')

  for (const [nodeId, node] of graph.nodes) {
    if (node.dshClientInject) {
      addDependencyEdge(graph, 'contract:client-catalog', nodeId, 'client-catalog')
    }
  }
}

/**
 * Normalize a list of unknown values to non-empty repo paths.
 * @param {unknown[]} lists
 * @returns {string[]}
 */
function flattenRepoPaths(lists) {
  /** @type {string[]} */
  const out = []
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    for (const item of list) {
      const p = normalizeRepoPath(String(item || ''))
      if (p) out.push(p)
    }
  }
  return out
}

/**
 * Extract inputs/outputs/consumers for a single generated-artifacts registry entry.
 * @param {Record<string, any>} entry
 * @returns {{ inputs: string[], outputs: string[], consumers: string[] }}
 */
function extractGeneratedEntryPaths(entry) {
  const inputs = flattenRepoPaths([entry?.rebuild?.inputs, entry?.hashed?.sources, entry?.artifacts?.sources])
  const outputs = flattenRepoPaths([entry?.rebuild?.outputs, entry?.hashed?.artifacts, entry?.artifacts?.paths])
  const consumers = Array.isArray(entry?.consumers)
    ? entry.consumers.filter((/** @type {unknown} */ item) => typeof item === 'string' && item.trim())
    : []
  return { inputs, outputs, consumers }
}

/**
 * Parse `scripts/generated-artifacts.json` into watch paths and consumer edges.
 * @param {UnifiedGraph} graph
 * @param {string} rootDir
 */
function wireGeneratedArtifactContracts(graph, rootDir) {
  const registryPath = join(rootDir, 'scripts', 'generated-artifacts.json')
  if (!existsSync(registryPath)) return
  const registry = parseManifestJson(readFileSync(registryPath, 'utf8'))
  if (!registry) {
    graph.broken = true
    graph.errors.push('invalid_generated_artifacts_registry')
    return
  }
  /** @type {Set<string>} */
  const watchSet = new Set()
  const consumerNodeMap = new Map([
    ['src/shared', 'wisle:shared'],
    ['mobile/web', 'wisle:mobile-web'],
    ['src/whale-ui', 'wisle:whale-ui'],
  ])
  for (const [key, entry] of Object.entries(registry.artifacts ?? {})) {
    const { inputs, outputs, consumers } = extractGeneratedEntryPaths(entry)
    graph.generatedArtifacts.set(key, { inputs, outputs })
    for (const p of [...inputs, ...outputs]) watchSet.add(p)
    for (const consumer of consumers) {
      const target = consumerNodeMap.get(consumer)
      if (target) addDependencyEdge(graph, target, 'contract:token-mirrors', 'generated-consumer')
    }
  }
  graph.generatedWatchPaths = [...watchSet].sort(compareStrings)
}

/**
 * Wire Wisle-level generated artifacts, token mirrors (`ui-theme` -> shared/mobile/whale-ui/android),
 * and desktop fork composition contracts into the unified graph.
 * @param {UnifiedGraph} graph
 * @param {string} rootDir
 */
function wireWisleContracts(graph, rootDir) {
  wireTokenMirrorAndCatalogContracts(graph)
  wireGeneratedArtifactContracts(graph, rootDir)

  const forksPath = join(rootDir, 'src', 'shared', 'harness-desktop-forks.js')
  if (!existsSync(forksPath)) return
  const content = readFileSync(forksPath, 'utf8')
  for (const match of content.matchAll(PATCH_PLUGIN_NAME_RE)) {
    const target = graph.nameToNode.get(match[1])
    if (target) addDependencyEdge(graph, 'contract:desktop-plugin-loading', target, 'desktop-fork')
  }
}

/**
 * Build the Unified Repository Graph from a workspace directory on disk.
 * @param {{ rootDir: string, scanSource?: boolean }} options
 * @returns {UnifiedGraph}
 */
export function buildUnifiedGraph({ rootDir, scanSource = true }) {
  const resolvedRoot = resolve(rootDir)
  const graph = createEmptyGraph()
  const harnessDir = join(resolvedRoot, 'vendor', 'deepseek-harness')

  const { manifests, errors } = collectHarnessManifests(harnessDir)
  if (errors.length > 0 || manifests.length === 0) {
    graph.broken = true
    graph.errors.push(...(errors.length ? errors : ['empty_harness_workspace']))
    return graph
  }

  wireManifestEdges(graph, manifests)
  if (scanSource) {
    wireSourceAndCordisEdges(graph, harnessDir, manifests)
  }
  wireBundlePatchEdges(graph, harnessDir)
  wireWisleContracts(graph, resolvedRoot)
  return graph
}

/**
 * Load a historical base graph from git at `<baseSha>` so deleted/renamed packages
 * retain their consumer edges (I-04).
 * @param {{ rootDir: string, baseSha: string }} options
 * @returns {UnifiedGraph}
 */
export function loadBaseGraphFromGit({ rootDir, baseSha }) {
  const graph = createEmptyGraph()
  const resolvedRoot = resolve(rootDir)
  try {
    const treeOut = execFileSync(
      'git',
      ['ls-tree', '-r', '--name-only', baseSha, '--', 'vendor/deepseek-harness/packages', 'vendor/deepseek-harness/apps', 'vendor/deepseek-harness/vendor'],
      { cwd: resolvedRoot, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
    )
    const manifestFiles = treeOut
      .split(/\r?\n/)
      .filter((line) => /^vendor\/deepseek-harness\/(?:packages\/[^/]+\/[^/]+|apps\/[^/]+|vendor\/im\/[^/]+|vendor\/[^/]+)\/package\.json$/.test(line))
      .sort(compareStrings)

    if (manifestFiles.length === 0) {
      graph.broken = true
      graph.errors.push('base_graph_empty')
      return graph
    }

    /** @type {{ rel: string, data: Record<string, any> }[]} */
    const manifests = []
    for (const file of manifestFiles) {
      const raw = execFileSync('git', ['show', `${baseSha}:${file}`], {
        cwd: resolvedRoot,
        encoding: 'utf8',
        maxBuffer: 8 * 1024 * 1024,
      })
      const parsed = parseManifestJson(raw)
      if (!parsed) {
        graph.broken = true
        graph.errors.push(`invalid_base_manifest:${file}`)
        return graph
      }
      const rel = file.slice('vendor/deepseek-harness/'.length, -'/package.json'.length)
      manifests.push({ rel, data: parsed })
    }
    wireManifestEdges(graph, manifests)
    return graph
  } catch (err) {
    graph.broken = true
    graph.errors.push(`base_graph_unavailable:${err instanceof Error ? err.message : String(err)}`)
    return graph
  }
}

/**
 * Merge two graphs via set union (`baseGraph ∪ targetGraph`) so deletions/renames
 * never lose historical consumer edges (I-04).
 * @param {UnifiedGraph} baseGraph
 * @param {UnifiedGraph} targetGraph
 * @returns {UnifiedGraph}
 */
export function unionGraphs(baseGraph, targetGraph) {
  const merged = createEmptyGraph()
  merged.broken = baseGraph.broken || targetGraph.broken
  merged.errors = [...new Set([...baseGraph.errors, ...targetGraph.errors])].sort(compareStrings)

  for (const src of [baseGraph, targetGraph]) {
    for (const node of src.nodes.values()) addGraphNode(merged, node)
    for (const [dep, consumers] of src.reverseDeps) {
      for (const consumer of consumers) {
        const kinds = src.edgeKinds.get(dep)?.get(consumer)
        if (kinds && kinds.size > 0) {
          for (const kind of kinds) addDependencyEdge(merged, consumer, dep, kind)
        } else {
          addDependencyEdge(merged, consumer, dep, 'union')
        }
      }
    }
    for (const [k, v] of src.generatedArtifacts) merged.generatedArtifacts.set(k, v)
  }

  merged.generatedWatchPaths = [
    ...new Set([...baseGraph.generatedWatchPaths, ...targetGraph.generatedWatchPaths]),
  ].sort(compareStrings)

  return merged
}

/**
 * Compute `affected = changed ∪ reverseClosure(changed)` on the unified graph.
 * Bundles (`packages/bundle/*`) are recorded as explicit assembly verification contracts
 * rather than dropped or exploded across unrelated sibling packages (I-06).
 * Handles chains, cycles, and diamond dependencies deterministically (I-02).
 * @param {UnifiedGraph} graph
 * @param {Iterable<string>} seedNodes
 * @returns {ReverseClosureResult}
 */
export function computeReverseClosure(graph, seedNodes) {
  /** @type {Set<string>} */
  const expanded = new Set()
  /** @type {string[]} */
  const queue = []
  /** @type {Set<string>} */
  const affectedPackages = new Set()
  /** @type {Set<string>} */
  const affectedBundles = new Set()
  /** @type {Set<string>} */
  const affectedContracts = new Set()
  /** @type {Set<string>} */
  const affectedWisleNodes = new Set()
  /** @type {{ from: string, to: string, kinds: string[] }[]} */
  const traversalEdges = []

  /** @param {string} nodeId */
  const classifyIntoResult = (nodeId) => {
    const node = graph.nodes.get(nodeId)
    const kind = node?.kind ?? (nodeId.startsWith('packages/bundle/') ? 'bundle' : nodeId.startsWith('contract:') ? 'contract' : nodeId.startsWith('wisle:') ? 'wisle' : 'package')
    if (kind === 'bundle') affectedBundles.add(nodeId)
    else if (kind === 'contract') affectedContracts.add(nodeId)
    else if (kind === 'wisle') affectedWisleNodes.add(nodeId)
    else affectedPackages.add(nodeId)
  }

  /** @type {Set<string>} */
  const directSeeds = new Set()
  for (const seed of [...seedNodes].sort(compareStrings)) {
    directSeeds.add(seed)
    classifyIntoResult(seed)
    if (!expanded.has(seed)) {
      expanded.add(seed)
      queue.push(seed)
    }
  }

  while (queue.length > 0) {
    const current = /** @type {string} */ (queue.shift())
    const currentKind = graph.nodes.get(current)?.kind
    // Bundle nodes become assembly verification contracts; do not fan back out into unrelated packages
    if (currentKind === 'bundle') continue

    const consumers = graph.reverseDeps.get(current)
    if (!consumers) continue
    for (const consumer of [...consumers].sort(compareStrings)) {
      const kinds = [...(graph.edgeKinds.get(current)?.get(consumer) ?? ['dep'])].sort(compareStrings)
      // Token-mirror generation depends on ui-theme's own CSS source, not unrelated transitive deps of ui-theme
      const isDirectOnlyTokenMirror = kinds.every((k) => k === 'token-mirror')
        && !directSeeds.has(current)
        && currentKind !== 'contract'
        && currentKind !== 'wisle'
      if (isDirectOnlyTokenMirror) continue
      traversalEdges.push({ from: current, to: consumer, kinds })
      classifyIntoResult(consumer)
      // Dev-only edges (`package-dev-dep`) mark the consumer's tests affected (1-hop),
      // without falsely propagating into downstream consumers of that package's runtime API.
      const hasTransitiveEdge = kinds.some((k) => k !== 'package-dev-dep')
      if (!hasTransitiveEdge) continue
      if (expanded.has(consumer)) continue
      expanded.add(consumer)
      queue.push(consumer)
    }
  }

  return {
    affectedPackages: [...affectedPackages].sort(compareStrings),
    affectedBundles: [...affectedBundles].sort(compareStrings),
    affectedContracts: [...affectedContracts].sort(compareStrings),
    affectedWisleNodes: [...affectedWisleNodes].sort(compareStrings),
    traversalEdges,
  }
}
