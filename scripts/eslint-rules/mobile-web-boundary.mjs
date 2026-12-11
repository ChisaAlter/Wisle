// Mobile web layer boundary & zero-cycle guardrail:
// 1. Enforces the 4-layer acyclic hierarchy in mobile/web/app/:
//      Layer 0 (Core): context, nodes, events, selectors
//      Layer 1 (Shell): chrome, native, navigation, whale-ui, markdown
//      Layer 2 (Features): all other mobile/web/app/*.js modules
//      Layer 3 (Composition Root): mobile/web/app.js
// 2. Detects circular ES module imports across all production files in mobile/web/.
import fs from 'node:fs';
import path from 'node:path';

const MOBILE_WEB_ANCHOR_RE = /(?:^|\/)(mobile\/web\/.*)$/;
const COMMENT_OR_STRING_RE = /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;
const IMPORT_SPEC_RE = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

const LAYER_0_CORE = new Set(['context.js', 'nodes.js', 'events.js', 'selectors.js']);
const LAYER_1_SHELL = new Set(['chrome.js', 'native.js', 'navigation.js', 'whale-ui.js', 'markdown.js']);

/** @type {Map<string, { mtimeMs: number, deps: string[] }>} */
const depCache = new Map();

/**
 * @param {any} node
 * @returns {string | null}
 */
function staticStringValue(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0]?.value?.cooked ?? null;
  }
  return null;
}

/**
 * @param {string} filename
 * @returns {{ webRoot: string, relPath: string } | null}
 */
function mobileWebLocation(filename) {
  const normalized = filename.replace(/\\/g, '/');
  const match = MOBILE_WEB_ANCHOR_RE.exec(normalized);
  if (!match) return null;
  const relWithPrefix = match[1];
  const relPath = relWithPrefix.slice('mobile/web/'.length);
  const webRoot = normalized.slice(0, match.index + match[0].length - relPath.length);
  return { webRoot, relPath };
}

/**
 * @param {string} relPath
 * @returns {number}
 */
function appLayerOf(relPath) {
  if (relPath === 'app.js') return 3;
  if (!relPath.startsWith('app/')) return -1;
  const base = relPath.slice('app/'.length);
  if (base.includes('/')) return -1;
  if (LAYER_0_CORE.has(base)) return 0;
  if (LAYER_1_SHELL.has(base)) return 1;
  return 2;
}

/**
 * @param {string} rawSpecifier
 * @returns {string | null}
 */
function cleanRelativeSpecifier(rawSpecifier) {
  const trimmed = rawSpecifier.trim().replace(/\\/g, '/').split('?')[0];
  if (!trimmed.startsWith('./') && !trimmed.startsWith('../')) return null;
  return trimmed;
}

/**
 * @param {string} absPath
 * @returns {string[]}
 */
function readFileDeps(absPath) {
  let stat;
  try {
    stat = fs.statSync(absPath);
  } catch {
    return [];
  }
  const cached = depCache.get(absPath);
  if (cached && cached.mtimeMs === stat.mtimeMs) return cached.deps;
  const src = fs.readFileSync(absPath, 'utf8');
  const cleaned = src.replace(COMMENT_OR_STRING_RE, (m) => (m.startsWith('/') ? '' : m));
  const deps = new Set();
  const dir = path.dirname(absPath);
  for (const m of cleaned.matchAll(IMPORT_SPEC_RE)) {
    const clean = cleanRelativeSpecifier(m[1] || m[2] || '');
    if (!clean) continue;
    const resolved = path.resolve(dir, clean);
    if (fs.existsSync(resolved)) deps.add(resolved);
  }
  const list = [...deps];
  depCache.set(absPath, { mtimeMs: stat.mtimeMs, deps: list });
  return list;
}

/**
 * Find a path from `startAbs` back to `targetAbs` via cached disk imports.
 * @param {string} startAbs
 * @param {string} targetAbs
 * @returns {string[] | null}
 */
function findPathToTarget(startAbs, targetAbs) {
  if (startAbs === targetAbs) return [startAbs];
  /** @type {Set<string>} */
  const visited = new Set();
  /** @type {Array<{ node: string, trail: string[] }>} */
  const stack = [{ node: startAbs, trail: [startAbs] }];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || visited.has(current.node)) continue;
    visited.add(current.node);
    for (const dep of readFileDeps(current.node)) {
      if (dep === targetAbs) return [...current.trail, targetAbs];
      if (!visited.has(dep)) stack.push({ node: dep, trail: [...current.trail, dep] });
    }
  }
  return null;
}

/**
 * @param {string} webRoot
 * @param {string} absPath
 * @returns {string}
 */
function toWebRelative(webRoot, absPath) {
  const normalizedRoot = path.resolve(webRoot);
  return path.relative(normalizedRoot, absPath).replace(/\\/g, '/');
}

/** @type {import('eslint').Rule.RuleModule} */
export const mobileWebBoundary = {
  meta: {
    type: 'problem',
    docs: {
      description: 'enforce 4-layer hierarchy in mobile/web/app/ and disallow circular ES module imports in mobile/web/',
    },
    schema: [],
    messages: {
      upwardLayer:
        'mobile/web/app/ 禁止逆向跨层依赖：Layer {{srcLayer}} 模块不能导入 Layer {{dstLayer}} 模块（收到 "{{specifier}}"）；请将共享读取下沉到 Layer 0（events.js/selectors.js）或通过事件总线解耦。',
      circularImport:
        'mobile/web/ 禁止循环 ES 模块依赖：{{cycle}}；请通过 app/events.js 事件总线或提取底层共享模块打破环。',
    },
  },
  create(context) {
    const loc = mobileWebLocation(context.filename);
    if (!loc) return {};
    const { webRoot, relPath } = loc;
    const srcLayer = appLayerOf(relPath);
    const srcDirPosix = path.posix.dirname(relPath);
    const srcAbs = path.isAbsolute(context.filename) ? path.resolve(context.filename) : null;

    /**
     * @param {any} reportNode
     * @param {any} sourceNode
     */
    function checkSource(reportNode, sourceNode) {
      const specifier = staticStringValue(sourceNode);
      if (specifier === null) return;
      const clean = cleanRelativeSpecifier(specifier);
      if (!clean) return;

      const dstRel = path.posix.normalize(path.posix.join(srcDirPosix, clean));
      const dstLayer = appLayerOf(dstRel);
      if (srcLayer >= 0 && srcLayer < 3 && dstLayer > srcLayer) {
        context.report({
          node: reportNode,
          messageId: 'upwardLayer',
          data: {
            srcLayer: String(srcLayer),
            dstLayer: String(dstLayer),
            specifier,
          },
        });
        return;
      }

      if (!srcAbs) return;
      const dstAbs = path.resolve(path.dirname(srcAbs), clean);
      if (!fs.existsSync(dstAbs)) return;
      const cycleTrail = findPathToTarget(dstAbs, srcAbs);
      if (cycleTrail) {
        const cycle = [srcAbs, ...cycleTrail].map((p) => toWebRelative(webRoot, p)).join(' -> ');
        context.report({
          node: reportNode,
          messageId: 'circularImport',
          data: { cycle },
        });
      }
    }

    return {
      ImportDeclaration(node) {
        checkSource(node.source, node.source);
      },
      ExportNamedDeclaration(node) {
        if (node.source) checkSource(node.source, node.source);
      },
      ExportAllDeclaration(node) {
        checkSource(node.source, node.source);
      },
      ImportExpression(node) {
        checkSource(node.source, node.source);
      },
    };
  },
};
