// Zero-dependency cross-layer cycle detector (Tarjan SCC) and ratchet staleness guard
// for scripts/layer-boundary-baseline.json.
import { join, posix } from 'node:path';
import { existsSync, statSync } from 'node:fs';
import { fail, walk, rel, read } from './gate.mjs';

const LAYER_SCAN_DIRS = ['src', 'mobile/web'];
const LAYER_NAMES = [
  'src/main-launcher',
  'src/shared',
  'src/launcher',
  'src/main',
  'src/preload',
  'src/renderer',
  'src/host',
  'mobile/web',
];
const LAYER_IGNORE_FILE_RE = /(?:^|\/)(?:[^/]+\.(?:test|spec|fixture)\.(?:js|mjs|cjs)|[^/]+-test-kit\.cjs|[^/]+\.child\.cjs)$/i;
const LAYER_IMPORT_RE = /(?:require(?:\.resolve)?\s*\(\s*['"`]([^'"`]+)['"`]\s*\)|(?:import|export)\s+(?:[^;'"`]*?\s+from\s+)?['"`]([^'"`]+)['"`]|import\s*\(\s*['"`]([^'"`]+)['"`]\s*\))/g;
const RESOLVE_EXTS = ['', '.js', '.cjs', '.mjs', '/index.js', '/index.cjs', '/index.mjs'];

/** @param {string} r */
function isIgnoredAsset(r) {
  return r.includes('/node_modules/')
    || r.startsWith('src/native/')
    || r.startsWith('src/whale-ui/')
    || r.startsWith('src/renderer/openui/')
    || r.startsWith('src/renderer/whale-ui/')
    || r.startsWith('src/renderer/pet-live2d/ort/')
    || r === 'src/renderer/welcome/welcome.js'
    || r === 'src/renderer/pet-live2d/anime4k.js'
    || r.endsWith('.bundle.js')
    || r.endsWith('.min.js');
}

/** @param {string} relPath */
function layerOfRelPath(relPath) {
  const lower = relPath.toLowerCase();
  for (const layer of LAYER_NAMES) {
    if (lower.startsWith(`${layer}/`)) return layer;
  }
  return null;
}

/**
 * Strip JS line/block comments without altering string or template literals.
 * @param {string} code
 */
function stripJsComments(code) {
  let out = '';
  let i = 0;
  while (i < code.length) {
    const c = code[i];
    const next = code[i + 1];
    if (c === '"' || c === '\'' || c === '`') {
      const quote = c;
      out += c;
      i += 1;
      while (i < code.length) {
        const ch = code[i];
        out += ch;
        i += 1;
        if (ch === '\\' && i < code.length) {
          out += code[i];
          i += 1;
          continue;
        }
        if (ch === quote) break;
      }
      continue;
    }
    if (c === '/' && next === '/') {
      while (i < code.length && code[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && next === '*') {
      i += 2;
      while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

/**
 * @param {string} root
 * @returns {Map<string, Set<string>>}
 */
function buildProductionImportGraph(root) {
  /** @type {string[]} */
  const files = [];
  for (const dir of LAYER_SCAN_DIRS) {
    for (const full of walk(join(root, dir))) {
      const r = rel(root, full);
      if (isIgnoredAsset(r)) continue;
      if (!/\.(?:js|mjs|cjs)$/.test(r) || LAYER_IGNORE_FILE_RE.test(r)) continue;
      if (!layerOfRelPath(r)) continue;
      files.push(r);
    }
  }
  const fileSet = new Set(files);
  /** @type {Map<string, Set<string>>} */
  const graph = new Map();

  /**
   * @param {string} fromRel
   * @param {string} spec
   */
  const resolveRel = (fromRel, spec) => {
    if (!spec.startsWith('.')) return null;
    const base = posix.normalize(posix.join(posix.dirname(fromRel), spec.replace(/\\/g, '/')));
    for (const ext of RESOLVE_EXTS) {
      const cand = base + ext;
      if (fileSet.has(cand)) return cand;
      const abs = join(root, cand);
      if (existsSync(abs) && statSync(abs).isFile()) return cand;
    }
    return null;
  };

  for (const f of files.sort()) {
    /** @type {Set<string>} */
    const deps = new Set();
    const text = stripJsComments(read(join(root, f)));
    LAYER_IMPORT_RE.lastIndex = 0;
    for (const match of text.matchAll(LAYER_IMPORT_RE)) {
      const spec = match[1] || match[2] || match[3];
      if (!spec || !spec.startsWith('.')) continue;
      const target = resolveRel(f, spec);
      if (target) deps.add(target);
    }
    graph.set(f, deps);
  }
  return graph;
}

/**
 * Tarjan's strongly connected components algorithm.
 * @param {Map<string, Set<string>>} graph
 * @returns {string[][]}
 */
function findStronglyConnectedComponents(graph) {
  let nextIndex = 0;
  /** @type {Map<string, number>} */
  const index = new Map();
  /** @type {Map<string, number>} */
  const lowlink = new Map();
  /** @type {Set<string>} */
  const onStack = new Set();
  /** @type {string[]} */
  const stack = [];
  /** @type {string[][]} */
  const components = [];

  /** @param {string} v */
  function strongConnect(v) {
    index.set(v, nextIndex);
    lowlink.set(v, nextIndex);
    nextIndex += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of graph.get(v) || []) {
      if (!graph.has(w)) continue;
      if (!index.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(/** @type {number} */ (lowlink.get(v)), /** @type {number} */ (lowlink.get(w))));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(/** @type {number} */ (lowlink.get(v)), /** @type {number} */ (index.get(w))));
      }
    }

    if (lowlink.get(v) === index.get(v)) {
      /** @type {string[]} */
      const comp = [];
      for (;;) {
        const w = /** @type {string} */ (stack.pop());
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      if (comp.length > 1) components.push(comp.sort());
    }
  }

  for (const node of graph.keys()) {
    if (!index.has(node)) strongConnect(node);
  }
  return components;
}

/**
 * @param {string} root
 * @param {string[]} violations
 */
export function checkCrossLayerCyclesAndRatchet(root, violations) {
  const graph = buildProductionImportGraph(root);
  for (const comp of findStronglyConnectedComponents(graph)) {
    const layers = [...new Set(comp.map(layerOfRelPath).filter(Boolean))].sort();
    if (layers.length > 1) {
      fail(
        violations,
        comp[0],
        `cross-layer dependency cycle across [${layers.join(', ')}]: ${comp.join(' <-> ')}`,
      );
    }
  }

  const baselinePath = join(root, 'scripts/layer-boundary-baseline.json');
  if (!existsSync(baselinePath)) return;
  let baseline;
  try {
    baseline = JSON.parse(read(baselinePath));
  } catch (error) {
    fail(violations, 'scripts/layer-boundary-baseline.json', `invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  const allowedEdges = baseline?.allowedEdges;
  if (!allowedEdges || typeof allowedEdges !== 'object') {
    fail(violations, 'scripts/layer-boundary-baseline.json', 'missing allowedEdges object');
    return;
  }
  for (const [from, targets] of Object.entries(allowedEdges)) {
    if (!Array.isArray(targets)) continue;
    const deps = graph.get(from);
    for (const target of targets) {
      if (!deps || !deps.has(target)) {
        fail(
          violations,
          'scripts/layer-boundary-baseline.json',
          `stale layer-boundary allowlist entry "${from} -> ${target}" no longer exists in code; remove it to tighten the ratchet`,
        );
      }
    }
  }
}
