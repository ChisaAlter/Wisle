import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import { compareStrings, normalizeRepoPath } from './change-set.mjs'

const IMPORT_SPECIFIER_RE = /(?:from|import|require)\s*\(?['"]([^'"]+)['"]\)?/g
const CORDIS_PROVIDE_RE = /(?:ctx\.provide\s*\(\s*['"]([a-zA-Z0-9_.-]+)['"]|static\s+(?:readonly\s+)?name\s*=\s*['"]([a-zA-Z0-9_.-]+)['"])/g
const CORDIS_INJECT_ARRAY_RE = /(?:export\s+const|static(?:\s+readonly)?)\s+inject\s*=\s*\[([\s\S]*?)\]/g
const CORDIS_INJECT_OBJ_RE = /(?:export\s+const|static(?:\s+readonly)?)\s+inject\s*=\s*\{([\s\S]*?)\}/g
const STRING_LITERAL_RE = /['"]([a-zA-Z0-9_.-]+)['"]/g
const OBJ_KEY_RE = /['"]?([a-zA-Z0-9_.-]+)['"]?\s*:/g
const TYPE_ONLY_LINE_RE = /^\s*(?:import|export)\s+type\b/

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
 * Extract Cordis service provides & injects and runtime vs type-only static import specifiers.
 * @param {string} source
 * @returns {{ provides: string[], injects: string[], runtimeImports: string[], typeImports: string[] }}
 */
export function scanEntrySource(source) {
  /** @type {Set<string>} */
  const provides = new Set()
  /** @type {Set<string>} */
  const injects = new Set()
  /** @type {Set<string>} */
  const runtimeImports = new Set()
  /** @type {Set<string>} */
  const typeImports = new Set()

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
  for (const line of source.split(/\r?\n/)) {
    const isTypeLine = TYPE_ONLY_LINE_RE.test(line)
    for (const m of line.matchAll(IMPORT_SPECIFIER_RE)) {
      if (!m[1]) continue
      if (isTypeLine) typeImports.add(m[1])
      else runtimeImports.add(m[1])
    }
  }

  return {
    provides: [...provides].sort(compareStrings),
    injects: [...injects].sort(compareStrings),
    runtimeImports: [...runtimeImports].sort(compareStrings),
    typeImports: [...typeImports].sort(compareStrings),
  }
}

/**
 * Load tsconfig.base.json paths mapping alias -> target workspace node ID.
 * @param {string} harnessDir
 * @returns {Map<string, string>}
 */
export function loadTsconfigAliasMap(harnessDir) {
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
 * @param {{ nodes: Map<string, unknown>, nameToNode: Map<string, string> }} graph
 * @param {Map<string, string>} aliasMap
 * @returns {string | null}
 */
export function resolveImportToNode(fromRel, entryRel, specifier, graph, aliasMap) {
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
